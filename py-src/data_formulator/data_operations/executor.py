from __future__ import annotations

import logging
import json
import hashlib
from contextlib import nullcontext
from pathlib import PurePosixPath
from urllib.parse import urlsplit, quote
from datetime import datetime, timezone
from dataclasses import dataclass
from typing import Callable

import pyarrow as pa
from data_formulator.data_loader.query_runtime import check_cancelled, execute_source_query, independent_query_workers
from data_formulator.parallel_reads import loader_read, ordered_reads

from data_formulator.datalake.parquet_utils import sanitize_table_name
from data_formulator.data_loader.external_data_loader import (
    ExternalDataLoader,
    _merge_source_metadata,
    apply_import_projection,
)

from .models import (
    ConnectorQueryStep,
    DataOperation,
    DataOperationStatus,
    FailedOperationStep,
    OperationError,
    LoadQuery,
)


logger = logging.getLogger(__name__)
MAX_AGGREGATE_ROWS = 10_000


LoaderResolver = Callable[[str], ExternalDataLoader]


def execute_aggregate_query(loader, source_table: str, query: LoadQuery) -> pa.Table:
    if query.native is not None:
        loader.check_native_query(query.native)
    if query.limit is not None and query.limit > MAX_AGGREGATE_ROWS:
        raise ValueError(f"Aggregate result limit must not exceed {MAX_AGGREGATE_ROWS}")
    result_limit = query.limit or MAX_AGGREGATE_ROWS
    table = execute_source_query(
        loader, "query_data_as_arrow", source_table=source_table,
        query=query.to_dict(), limit=result_limit + 1,
    )
    if not isinstance(table, pa.Table):
        raise TypeError("Connector query must return pyarrow.Table")
    if table.num_rows > result_limit and query.limit is None:
        raise ValueError("Query result exceeds 10000 rows. Narrow the query or request an explicit result limit.")
    return table.slice(0, result_limit)


def _semantic_column_descriptions(fields: list[dict], output_names: list[str]) -> list[dict]:
    """Describe loaded semantic columns with their role and declared aggregation.

    Workspace column descriptions are how later turns learn that a loaded value
    is, e.g., a distinct count that must not be summed across rows.
    """
    by_name = {field.get("name"): field for field in fields if isinstance(field, dict)}
    described = []
    for name in output_names:
        base, grain = name, None
        if name not in by_name and name.endswith(")") and " (" in name:
            base, grain = name[:-1].rsplit(" (", 1)
        field = by_name.get(base)
        if field is None:
            continue
        role = field.get("role")
        label = ("Measure" + (f" ({field['aggregation']})" if field.get("aggregation") else "") if role == "measure"
                 else f"Time dimension{f' ({grain})' if grain else ''}" if role == "time_dimension" else "Dimension")
        text = field.get("description") or ""
        described.append({"name": name, "description": f"{label}: {text}" if text else label})
    return described


def _load_failure_message(display_name: str, exc: Exception, info=None) -> str:
    """Why a step failed, in the source's words when it gave them, so the agent and user can act on it."""
    if "out of memory" in str(exc).lower():
        return (f"{display_name} could not be loaded: the source query ran out of memory. "
                "Load fewer rows or columns, or aggregate in the query.")
    if info is None:
        return f"{display_name} could not be loaded."
    return f"{display_name} could not be loaded: {info.reason if info.reason and not info.table_state else info.message}"


@dataclass(frozen=True)
class _FetchedTable:
    table: pa.Table
    semantic: bool
    aggregate: bool
    import_options: dict
    loader_type: str
    loader_params: dict
    source_meta: dict | None


@dataclass(frozen=True)
class DataOperationExecutionResult:
    result_table_ids: tuple[str, ...]
    failed_steps: tuple[FailedOperationStep, ...] = ()
    result_references: tuple[dict, ...] = ()


class DataOperationExecutor:
    def __init__(
        self,
        workspace,
        loader_resolver: LoaderResolver | None = None,
        *,
        external_references: list[dict] | None = None,
    ):
        self._workspace = workspace
        self._loader_resolver = loader_resolver or self._resolve_live_loader
        self._external_references = external_references or []

    def execute(self, operation: DataOperation) -> DataOperationExecutionResult:
        if operation.status != DataOperationStatus.RUNNING:
            raise ValueError(f"Data operation is not running: {operation.id}")
        if operation.selected_plan_id is None:
            raise ValueError("Running data operation requires selected_plan_id")
        plan = next(
            item for item in operation.plans
            if item.id == operation.selected_plan_id
        )

        published = self._find_published_results(operation.id, plan.plan_hash)
        used_names = set(self._workspace.list_tables())
        result_table_ids: list[str] = []
        result_references: list[dict] = []
        known_sources = {(item.get("connectorId"), item.get("tableKey")) for item in self._external_references}
        for name in used_names:
            metadata = self._workspace.get_table_metadata(name)
            provenance = (metadata.import_options or {}).get("data_operation", {}) if metadata else {}
            if provenance.get("operation_id") != operation.id:
                known_sources.add((provenance.get("source_id"), provenance.get("table_key")))
                origin = metadata.imported_from or {} if metadata else {}
                known_sources.add((origin.get("source_id"), origin.get("table_key")))
        failed_steps: list[FailedOperationStep] = []
        read_sources: set[str] = set()
        existing_sources = known_sources.copy()

        def fetch(index: int) -> tuple[dict | None, _FetchedTable | None, Exception | None]:
            step = plan.steps[index]
            reference = None
            try:
                concrete = bool(step.materialize or step.query.to_dict())
                if not concrete or (step.source_id, step.table_key) not in existing_sources:
                    reference = self._virtual_reference(step)
                if index in published or (reference is not None and not concrete):
                    return reference, None, None
                with loader_read(self._loader_resolver(step.source_id)) as loader:
                    return reference, self._fetch_connector_query(loader, step), None
            except Exception as exc:
                # Keep the source reference even when materializing its query failed.
                return reference, None, exc

        def reads():
            with independent_query_workers() if len(plan.steps) > 1 else nullcontext():
                yield from ordered_reads(fetch, range(len(plan.steps)))

        for step_index, (reference, fetched, error) in enumerate(reads()):
            check_cancelled()
            step = plan.steps[step_index]
            table_name = self._allocate_table_name(self._requested_table_name(step), used_names)
            used_names.add(table_name)
            source_key = (step.source_id, step.table_key)
            try:
                if reference is not None:
                    if source_key not in known_sources:
                        result_references.append(reference)
                        known_sources.add(source_key)
                    if not (step.materialize or step.query.to_dict()):
                        if not any(item["id"] == reference["id"] for item in result_references):
                            existing = next((item for item in self._external_references if item.get("id") == reference["id"]), reference)
                            result_references.append(existing)
                        continue
                if error is not None:
                    raise error
                if step_index in published:
                    result_table_ids.append(published[step_index])
                    continue
                assert fetched is not None
                result_table_ids.append(self._publish_connector_query(
                    table_name,
                    step,
                    fetched,
                    operation_id=operation.id,
                    plan_hash=plan.plan_hash,
                    step_index=step_index,
                ))
                self._note_table_outcome(step)
                read_sources.add(step.source_id)
            except Exception as exc:
                logger.exception(
                    "Data operation %s failed to load step %d (%s)",
                    operation.id,
                    step_index,
                    step.display_name,
                )
                from data_formulator.data_loader.connector_errors import classify_connector_error
                info = classify_connector_error(exc, operation="import")
                validation = isinstance(exc, (ValueError, NotImplementedError))
                message = str(exc) if validation else _load_failure_message(step.display_name, exc, info)
                if info.table_state and (not validation or info.table_state == "schema"):
                    changed = self._note_table_outcome(step, info.table_state, info.reason)
                    if info.table_state == "missing":
                        if changed:
                            message += " It was removed from the catalog."
                        # A reference to a table that no longer exists cannot open.
                        result_references = [item for item in result_references
                                             if (item.get("connectorId"), item.get("tableKey")) != source_key]
                    elif changed and info.table_state == "schema":
                        message += " Cached columns were invalidated; read the table schema again."
                failed_steps.append(FailedOperationStep(
                    step_index=step_index,
                    display_name=step.display_name,
                    error=OperationError(
                        code="connector_error",
                        message=message,
                    ),
                ))
        # Start background work only after the plan has finished using its loaders.
        from data_formulator.datalake.catalog_refresh import revalidate_after_read
        for source_id in read_sources:
            revalidate_after_read(self._workspace, source_id)
        for reference in result_references:
            for table_id in result_table_ids:
                metadata = self._workspace.get_table_metadata(table_id)
                provenance = (metadata.import_options or {}).get("data_operation", {})
                if (provenance.get("source_id"), provenance.get("table_key")) == (reference["connectorId"], reference["tableKey"]):
                    reference["capturedAt"] = metadata.created_at.isoformat()
                    break
        return DataOperationExecutionResult(
            tuple(result_table_ids),
            tuple(failed_steps),
            tuple(result_references),
        )

    def _note_table_outcome(self, step: ConnectorQueryStep, table_state: str = "", reason: str = "") -> int:
        user_home = getattr(self._workspace, "user_home", None)
        if not user_home:
            return 0
        from data_formulator.datalake.catalog_cache import note_table_outcome
        return note_table_outcome(user_home, step.source_id, step.table_key, table_state=table_state, reason=reason)

    def _virtual_reference(self, step: ConnectorQueryStep) -> dict | None:
        concrete_query = bool(step.materialize or step.query.to_dict())
        from data_formulator.configuration import effective_limit
        from .discovery import DataDiscoveryService

        resolved = DataDiscoveryService(self._workspace).resolve_load_table(step.source_id, step.table_key)
        metadata = (resolved or {}).get("metadata") or {}
        sizes = {}
        for key in ("row_count", "original_size_bytes", "size_bytes", "file_size"):
            try:
                value = float(metadata.get(key))
                if value >= 0 and value < float("inf"):
                    sizes[key] = value
            except (TypeError, ValueError):
                pass
        if not concrete_query and metadata.get("query_model") != "semantic" and not (
                sizes.get("row_count", 0) > effective_limit("external_table_max_rows")
                or any(sizes.get(key, 0) > effective_limit("external_table_max_bytes")
                       for key in ("original_size_bytes", "size_bytes", "file_size"))):
            return None
        safe = "~()*!.'-"
        return {
            "kind": "external-table-reference",
            "id": f"external:{quote(step.source_id, safe=safe)}:{quote(step.table_key, safe=safe)}",
            "connectorId": step.source_id,
            "tableKey": step.table_key,
            "sourceTable": {"id": step.source_table, "name": step.source_table_name or step.source_table},
            "displayName": (resolved or {}).get("display_name") or step.source_table_name or step.source_table,
            "capturedAt": datetime.now(timezone.utc).isoformat(),
            **({"queryModel": "semantic"} if metadata.get("query_model") == "semantic" else {}),
            "summary": {
                "description": metadata.get("source_description") or metadata.get("description"),
                "columns": metadata.get("columns") or [],
                **({"relationships": metadata["relationships"]} if metadata.get("relationships") else {}),
                "rowCount": sizes.get("row_count"),
                "sizeBytes": next((sizes[key] for key in ("original_size_bytes", "size_bytes", "file_size") if key in sizes), None),
            },
        }

    def _fetch_connector_query(
        self,
        loader: ExternalDataLoader,
        step: ConnectorQueryStep,
    ) -> _FetchedTable:
        semantic = loader.query_model(step.source_table) == "semantic"
        import_options = self._build_import_options(step, semantic=semantic)
        aggregate_query = bool(step.query.group_by or step.query.aggregates or step.query.native or semantic)
        if aggregate_query:
            table = execute_aggregate_query(loader, step.source_table, step.query)
        else:
            table = execute_source_query(
                loader, "fetch_data_as_arrow",
                source_table=step.source_table,
                import_options=import_options,
            )
        if not isinstance(table, pa.Table):
            raise TypeError("Connector query must return pyarrow.Table")
        table = apply_import_projection(table, import_options)
        if step.query.limit is not None and table.num_rows > step.query.limit:
            table = table.slice(0, step.query.limit)

        check_cancelled()
        try:
            source_meta = {} if aggregate_query and not semantic else loader.get_column_types(step.source_table)
        except Exception:
            logger.debug("Metadata enrichment skipped for %s", step.display_name, exc_info=True)
            source_meta = None
        return _FetchedTable(table, semantic, aggregate_query, import_options, loader.__class__.__name__,
                             loader.get_safe_params(), source_meta)

    def _publish_connector_query(
        self,
        table_name: str,
        step: ConnectorQueryStep,
        fetched: _FetchedTable,
        *,
        operation_id: str,
        plan_hash: str,
        step_index: int,
    ) -> str:
        table, import_options = fetched.table, fetched.import_options
        semantic, aggregate_query = fetched.semantic, fetched.aggregate
        metadata = self._workspace.write_parquet_from_arrow(
            table,
            table_name,
            source_info={
                "loader_type": fetched.loader_type,
                "loader_params": fetched.loader_params,
                "source_table": step.source_table,
                "import_options": {
                **import_options,
                "data_operation": {
                    "operation_id": operation_id,
                    "plan_hash": plan_hash,
                    "step_index": step_index,
                    "source_id": step.source_id,
                    "table_key": step.table_key,
                    **self._native_lineage(step, semantic),
                },
            },
            },
        )
        # Parity with ExternalDataLoader.ingest_to_workspace: without this the
        # published table carries no source description or column descriptions.
        try:
            source_meta = fetched.source_meta
            if source_meta and semantic:
                source_meta = {**source_meta, "columns": _semantic_column_descriptions(
                    source_meta.get("columns") or [], [column.name for column in metadata.columns or []])}
            if source_meta:
                _merge_source_metadata(metadata, source_meta)
                self._workspace.add_table_metadata(metadata)
        except Exception:
            logger.debug("Metadata enrichment skipped for %s", table_name, exc_info=True)
        scope = {
            "source_id": step.source_id,
            "table_key": step.table_key,
            "filters": import_options.get("source_filters", []),
            "columns": import_options.get("columns", "all"),
            "order_by": [{"column": item.column, "direction": item.direction} for item in step.query.order_by],
            "requested_limit": step.query.limit,
            "loaded_row_count": table.num_rows,
                **({"query": step.query.to_dict(), "coverage": (
                    "query_defined" if step.query.native else "semantic_query" if semantic
                    else "requested_limit" if step.query.limit else "complete_aggregate_result")}
                    if aggregate_query else {}),
        }
        scope_description = (
            f"Workspace table: {step.display_name}. Import scope: "
            + json.dumps(scope, ensure_ascii=False, default=str)
            + ". Coverage is subject to connector limits; loaded row count is not a source total."
        )
        metadata.description = "\n\n".join(part for part in (metadata.description, scope_description) if part)
        self._workspace.add_table_metadata(metadata)
        return metadata.name

    def _find_published_results(
        self,
        operation_id: str,
        plan_hash: str,
    ) -> dict[int, str]:
        matches: dict[int, str] = {}
        for table_name in self._workspace.list_tables():
            metadata = self._workspace.get_table_metadata(table_name)
            provenance = (
                metadata.import_options.get("data_operation")
                if metadata is not None and isinstance(metadata.import_options, dict)
                else None
            )
            if not isinstance(provenance, dict):
                continue
            if (
                provenance.get("operation_id") == operation_id
                and provenance.get("plan_hash") == plan_hash
                and isinstance(provenance.get("step_index"), int)
            ):
                matches[provenance["step_index"]] = table_name
        return matches

    @staticmethod
    def _native_lineage(step: ConnectorQueryStep, semantic: bool) -> dict:
        # Semantic native queries can only reach their own model; others rely on the agent's declared reads.
        if not step.query.native or semantic:
            return {}
        reads = step.query.native.get("reads") or ()
        if len(set(reads)) == 1 and reads[0] in {step.source_table, step.table_key, step.source_table_name}:
            return {"lineage": "declared"}
        return {"lineage_verified": False}

    @staticmethod
    def _build_import_options(step: ConnectorQueryStep, *, semantic: bool = False) -> dict:
        options: dict = {}
        if step.query.group_by or step.query.aggregates or step.query.native or semantic:
            options["structured_query"] = step.query.to_dict()
        if step.query.limit is not None:
            options["size"] = step.query.limit
        if step.query.filters:
            options["source_filters"] = [item.to_dict() for item in step.query.filters]
        if step.query.columns:
            options["columns"] = list(step.query.columns)
        if step.query.order_by:
            options["sort_columns"] = [item.column for item in step.query.order_by]
            options["sort_order"] = step.query.order_by[0].direction
        return options

    @staticmethod
    def _requested_table_name(step: ConnectorQueryStep) -> str:
        source = step.source_table_name or step.source_table
        path = PurePosixPath(urlsplit(source).path if "://" in source else source)
        file_source = path.suffix.lower() in {".csv", ".tsv", ".parquet", ".json", ".jsonl", ".xlsx"}
        basename = path.stem if file_source else path.name
        label = step.display_name.strip()
        if not file_source and "/" not in source:
            return label
        generic_names = {sanitize_table_name(value) for value in (source, step.source_table, basename, path.name)}
        if sanitize_table_name(label) in generic_names:
            hints = []
            for predicate in step.query.filters[:2]:
                value = predicate.to_dict()
                hints.append("_".join(str(part) for part in (
                    value["column"], value["operator"],
                    json.dumps(value.get("value"), ensure_ascii=False, default=str),
                )))
            if step.query.limit is not None:
                hints.append(f"first_{step.query.limit}")
            if hints:
                label = "_".join(hints)
            else:
                return basename
        basename = sanitize_table_name(basename)
        if len(basename) > 32:
            digest = hashlib.sha256(basename.encode("utf-8")).hexdigest()[:6]
            basename = f"{basename[:25].rstrip('_')}_{digest}"
        return f"{basename}__{label}"

    @staticmethod
    def _allocate_table_name(requested_name: str, used: set[str]) -> str:
        base = sanitize_table_name(requested_name)
        if len(base) > 80:
            digest = hashlib.sha256(requested_name.encode("utf-8")).hexdigest()[:8]
            base = f"{base[:71].rstrip('_')}_{digest}"
        candidate = base
        suffix = 2
        while candidate in used:
            ending = f"_{suffix}"
            candidate = f"{base[:80 - len(ending)]}{ending}"
            suffix += 1
        return candidate

    @staticmethod
    def _resolve_live_loader(source_id: str) -> ExternalDataLoader:
        from data_formulator.data_connector import resolve_live_loader

        return resolve_live_loader(source_id)