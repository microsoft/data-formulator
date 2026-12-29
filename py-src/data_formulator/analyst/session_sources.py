"""Connected-source catalogs as read-only items under ``sources://`` (design-docs/66, 74).

``sources://<source_id>/<catalog path…>``: one folder per connected source, then the catalog's own path
segments (a ``/`` inside a segment is written ``%2F``). A table's file is its metadata view: columns one
per line, so ``read_file`` offset/limit page them and ``search`` finds them; relationships; cached sample
rows; and the ``source_id`` / ``table_key`` that ``probe_data`` and ``propose_data_operation`` take.

Broad searches read the cache only. Named listings and searches check the namespace clock;
reading a known table checks its own inspection clock without enumerating the source.
"""

from __future__ import annotations

from data_formulator.analyst import names
from data_formulator.datalake.catalog_cache import CatalogSnapshot, inspection_fresh, load_catalog_snapshot
from data_formulator.datalake.catalog_refresh import catalog_refreshing, inspect_catalog_table
from data_formulator.data_loader.external_data_loader import CatalogCachePolicy
from data_formulator.error_handler import stream_step
import fnmatch
import json
import logging
from dataclasses import dataclass
from functools import cached_property
from pathlib import Path
from typing import Any

logger = logging.getLogger(__name__)

ROOT = names.SOURCES
SEARCH_LINES_PER_TABLE = 3      # matching lines shown per catalog table
DEFAULT_SEARCH_TABLES = 10      # catalog tables shown when the search did not name sources/
VIEW_SAMPLE_ROWS = 5
PREVIEW_CHARS = 400             # the columns line of a catalog search hit
SOURCE_EXAMPLES = 8             # top-level names shown per source in the sources:// listing


def escape(segment: Any) -> str:
    return str(segment).replace("%", "%25").replace("/", "%2F")


def unescape(segment: str) -> str:
    return segment.replace("%2F", "/").replace("%25", "%")


@dataclass
class CatalogTable:
    source_id: str
    segments: list[str]
    node: dict[str, Any]

    @property
    def path(self) -> str:
        return ROOT + escape(self.source_id) + "/" + "/".join(escape(segment) for segment in self.segments)

    @property
    def metadata(self) -> dict[str, Any]:
        return self.node.get("metadata") or {}

    @property
    def table_key(self) -> str:
        return str(self.node.get("table_key") or self.node.get("name") or "")

    @property
    def name(self) -> str:
        return str(self.node.get("name") or (self.segments[-1] if self.segments else self.table_key))


def _column_line(column: dict[str, Any]) -> str:
    from data_formulator.agents.context import _format_catalog_column
    return _format_catalog_column(column).strip().removeprefix("- ")


class Sources:
    """The ``sources/`` folder for one tool call (``workspace.user_home`` holds the catalog cache)."""

    def __init__(self, workspace: Any, layer: Any = None, *, enabled: bool = True):
        self.user_home = getattr(workspace, "user_home", None)
        self.layer = layer
        # Callers without sources to show may turn it off.
        self.enabled = enabled
        self._catalogs: dict[str, list[CatalogTable]] = {}
        self._snapshots: dict[str, CatalogSnapshot | None] = {}
        self._policies: dict[str, CatalogCachePolicy] = {}
        self._names: dict[str, str | None] = {}
        self._refreshed: set[str] = set()
        self._errors: dict[str, str] = {}
        self._ids: list[str] | None = None

    @property
    def available(self) -> bool:
        return self.enabled and bool(self.user_home)

    # -- sources ---------------------------------------------------------------

    @cached_property
    def _connected(self) -> set[str]:
        from data_formulator.data_connector import list_available_connector_ids
        return set(list_available_connector_ids(connect=False))

    def _policy(self, source_id: str) -> CatalogCachePolicy:
        if source_id not in self._policies:
            from data_formulator.data_connector import _resolve_connector_with_key
            from data_formulator.errors import AppError
            try:
                _, connector = _resolve_connector_with_key({"connector_id": source_id})
                self._names[source_id] = getattr(connector, "_display_name", None)
                policy = connector._loader_class.catalog_cache_policy()
            except (AppError, AttributeError):
                # Offline workspaces can have a catalog without a registered loader.
                policy = CatalogCachePolicy()
            self._policies[source_id] = policy
        return self._policies[source_id]

    def _snapshot(self, source_id: str) -> CatalogSnapshot | None:
        if source_id not in self._snapshots:
            policy = self._policy(source_id)
            self._snapshots[source_id] = load_catalog_snapshot(
                self.user_home, source_id, listing_ttl_seconds=policy.listing_ttl_seconds,
                metadata_ttl_seconds=policy.metadata_ttl_seconds)
        return self._snapshots[source_id]

    def index_entry(self, source_id: str) -> str:
        if not self.available:
            return source_id
        snapshot = self._snapshot(source_id)
        status = self._status(snapshot)
        if catalog_refreshing(self.user_home, source_id):
            status += ", refreshing"
        if snapshot is None:
            return f"{source_id} ({status})"
        count = len(snapshot.tables)
        return (f"{source_id} ({count} {'table' if count == 1 else 'tables'}, indexed "
                f"{snapshot.listing_refreshed_at or 'unknown'}, {status})")

    @staticmethod
    def _status(snapshot: CatalogSnapshot | None) -> str:
        if snapshot is None:
            return "not indexed"
        if snapshot.refresh_status == "failed":
            return "last refresh failed"
        if snapshot.listing_freshness != "fresh":
            return f"listing {snapshot.listing_freshness}"
        if snapshot.refresh_status == "partial":
            return "partial listing"
        return "fresh"

    def source_ids(self, *, connected: bool = False) -> list[str]:
        """Cached, enabled and discoverable sources; with ``connected``, also connected sources not cached yet."""
        if not self.available:
            return []
        if self._ids is None:
            from flask import has_request_context
            from data_formulator.data_operations.discovery import _source_is_discoverable
            from data_formulator.datalake.catalog_cache import list_cached_sources
            from data_formulator.datalake.connector_preferences import connector_is_enabled
            # The request inventory already checks identity, visibility and preferences.
            # Avoid deserializing every catalog just to check a single source.
            if has_request_context():
                self._ids = sorted(self._connected)
                return list(self._ids)
            cached = list_cached_sources(self.user_home)
            self._ids = sorted(source_id for source_id in cached
                               if connector_is_enabled(self.user_home, source_id) and _source_is_discoverable(source_id))
        ids = list(self._ids)
        if connected:
            ids += sorted(self._connected - set(ids))
        return ids

    def display_name(self, source_id: str) -> str | None:
        self._policy(source_id)
        name = self._names.get(source_id)
        return name if name and name != source_id else None

    def refresh(self, source_ids: list[str]) -> None:
        """Apply each named source's listing policy once per tool call."""
        from data_formulator.datalake.catalog_refresh import ensure_catalog_freshness
        for source_id in source_ids:
            if source_id in self._refreshed or not self.available:
                continue
            if source_id not in self.source_ids(connected=True):
                continue
            self._refreshed.add(source_id)
            try:
                cached = self._snapshot(source_id) is not None
                if not cached:
                    from data_formulator.data_connector import resolve_live_loader
                    resolve_live_loader(source_id)
                with stream_step("indexing", self.display_name(source_id) or source_id):
                    snapshot = ensure_catalog_freshness(
                        Path(self.user_home), source_id, reconnect_if_stale=cached and source_id in self._connected,
                        wait=True)
            except TimeoutError:
                self._errors[source_id] = "namespace refresh timed out; using cached information"
                continue
            except Exception:
                logger.debug("catalog refresh failed for %s", source_id, exc_info=True)
                self._errors[source_id] = "namespace refresh failed; using cached information"
                continue
            self._snapshots[source_id] = snapshot
            if snapshot is None:
                self._errors[source_id] = "no index available after refresh"
            if snapshot is not None and self._ids is not None and source_id not in self._ids:
                self._ids.append(source_id)
                self._ids.sort()
            self._catalogs.pop(source_id, None)

    def refresh_named(self, paths: list[str]) -> None:
        """Only a specific source path opts into namespace refresh."""
        named: list[str] = []
        for path in paths:
            path = names.canonical(path)
            if not path.startswith(ROOT):
                continue
            first = path[len(ROOT):].split("/", 1)[0]
            if first and not any(char in first for char in "*?["):
                named.append(unescape(first))
        self.refresh(list(dict.fromkeys(named)))

    def catalog(self, source_id: str) -> list[CatalogTable]:
        if source_id not in self._catalogs:
            snapshot = self._snapshot(source_id)
            tables = []
            for node in (snapshot.tables if snapshot else []):
                segments = [str(segment) for segment in node.get("path") or []] or [str(node.get("name") or "")]
                if segments[-1]:
                    tables.append(CatalogTable(source_id, segments, node))
            self._catalogs[source_id] = tables
        return self._catalogs[source_id]

    def _parse(self, path: str) -> tuple[str, list[str]]:
        parts = [part for part in path[len(ROOT):].split("/")]
        if not parts or not parts[0]:
            return "", []
        return unescape(parts[0]), [unescape(part) for part in parts[1:] if part != ""]

    def table(self, path: str) -> CatalogTable | None:
        source_id, segments = self._parse(path)
        if source_id not in self.source_ids():
            return None
        return next((table for table in self.catalog(source_id) if table.segments == segments), None)

    # -- list ------------------------------------------------------------------

    def list(self, target: str) -> list[dict[str, Any]]:
        """One level under ``target`` (a folder path), or every table matching a glob."""
        self.refresh_named([target])
        if any(char in target for char in "*?["):
            return [self._table_item(table) for source_id in self.source_ids()
                    for table in self.catalog(source_id) if fnmatch.fnmatch(table.path, target)]
        table = self.table(target.rstrip("/"))
        if table is not None:
            return [self._table_item(table)]
        source_id, segments = self._parse(target)
        if not source_id:
            return [self._source_item(source_id) for source_id in self.source_ids(connected=True)]
        if source_id not in self.source_ids():
            return []
        folders: dict[str, int] = {}
        items: list[dict[str, Any]] = []
        depth = len(segments)
        for table in self.catalog(source_id):
            if table.segments[:depth] != segments or len(table.segments) <= depth:
                continue
            if len(table.segments) == depth + 1:
                items.append(self._table_item(table))
            else:
                folders[table.segments[depth]] = folders.get(table.segments[depth], 0) + 1
        prefix = ROOT + "/".join(escape(part) for part in [source_id, *segments]) + "/"
        return [{"path": prefix + escape(name) + "/", "kind": "folder",
                 "detail": f"{count:,} {'table' if count == 1 else 'tables'}"}
                for name, count in sorted(folders.items(), key=lambda item: item[0].lower())] + items

    def _source_item(self, source_id: str) -> dict[str, Any]:
        snapshot = self._snapshot(source_id)
        tables = self.catalog(source_id) if source_id in self.source_ids() else []
        name = self.display_name(source_id)
        examples: list[str] = []
        if tables:
            top = len({table.segments[0] for table in tables if len(table.segments) > 1})
            detail = (f"{len(tables):,} {'table' if len(tables) == 1 else 'tables'}"
                      + (f" in {top} top-level {'folder' if top == 1 else 'folders'}" if top else ""))
            names = list(dict.fromkeys(table.segments[0] + ("/" if len(table.segments) > 1 else "") for table in tables))
            examples = names[:SOURCE_EXAMPLES] + ([f"… {len(names) - SOURCE_EXAMPLES} more"]
                                                  if len(names) > SOURCE_EXAMPLES else [])
        else:
            detail = "0 tables" if snapshot else "not indexed; list this source or use refresh_catalog"
        return {"path": ROOT + escape(source_id) + "/", **({"name": name} if name else {}), "kind": "source",
                "catalog_status": self._status(snapshot),
                "refreshing": catalog_refreshing(self.user_home, source_id),
                **({"indexed_at": snapshot.listing_refreshed_at} if snapshot else {}),
                "detail": detail, **({"top_level": examples} if examples else {})}

    def _table_item(self, table: CatalogTable) -> dict[str, Any]:
        metadata = table.metadata
        parts = []
        columns = metadata.get("columns") or []
        if columns:
            parts.append(f"{len(columns)} {'field' if metadata.get('query_model') == 'semantic' else 'column'}"
                         f"{'' if len(columns) == 1 else 's'}")
        if metadata.get("row_count") is not None:
            try:
                parts.append(f"{int(metadata['row_count']):,} rows")
            except (TypeError, ValueError):
                pass
        if metadata.get("query_model") == "semantic":
            parts.append("semantic model")
        if metadata.get("read_error"):
            parts.append("last read failed")
        item: dict[str, Any] = {"path": table.path, "kind": "source table"}
        if table.name != table.segments[-1]:
            item["name"] = table.name
        if parts:
            item["detail"] = " · ".join(parts)
        return item

    # -- read ------------------------------------------------------------------

    def view(self, path: str) -> str:
        """A table's metadata view; raises ``FileNotFoundError``, or ``ValueError`` for a folder."""
        table = self.table(path)
        if table is None:
            self.refresh_named([path])
            table = self.table(path)
        if table is None:
            source_id, segments = self._parse(path)
            if source_id in self.source_ids() and any(
                    candidate.segments[:len(segments)] == segments for candidate in self.catalog(source_id)):
                raise ValueError(f"{path} is a folder; list it with list_files.")
            raise FileNotFoundError(path)
        return self._render(table)

    def _render(self, table: CatalogTable) -> str:
        from data_formulator.data_connector import get_query_capabilities
        metadata = dict(table.metadata)
        ttl = self._policy(table.source_id).metadata_ttl_seconds
        status = f"cached (inspected {table.node.get('inspected_at')})"
        if metadata.get("artifact_kind") == "file":
            status = "file listing"
        elif not inspection_fresh(table.node, ttl):
            from data_formulator.data_loader.connector_errors import classify_connector_error
            try:
                with stream_step("indexing", table.name):
                    table.node = inspect_catalog_table(self.user_home, table.source_id, table.node, ttl)
                metadata = table.metadata
                status = f"inspected {table.node['inspected_at']}"
            except Exception as exc:
                reason = classify_connector_error(exc, operation="catalog").message
                status = f"unverified (inspection failed: {reason}); cached details may be stale"
        source_name = self.display_name(table.source_id)
        lines = [f"# {table.name}",
                 f"Table in {source_name + ' (' + table.source_id + ')' if source_name else table.source_id}"
                 f" at {' > '.join(table.segments)}",
                 f"source_id: {table.source_id}",
                 f"table_key: {table.table_key}",
                 f"metadata: {status}"]
        if note := self.coverage_note([table.path]):
            lines.append(note)
        for field in ("schema", "database", "row_count"):
            if metadata.get(field) is not None:
                lines.append(f"{field}: {metadata[field]}")
        for line in self._in_session(table):
            lines.append(line)
        read_error = metadata.get("read_error") or {}
        if read_error:
            lines.append(f"Last read failed ({read_error.get('at', 'unknown time')}): "
                         f"{read_error.get('message') or 'unknown reason'}")
        description = metadata.get("description") or metadata.get("source_description") or ""
        if description:
            lines += ["", "Description: " + " ".join(str(description).split())]
        inspection = metadata.get("inspection") or {}
        details = {key: inspection[key] for key in (
            "schema_source", "schema_complete", "row_count_status", "sample_status", "sample_method", "filtered",
            "row_limit", "columns_omitted", "values_truncated") if key in inspection}
        if details:
            lines.append("Inspection: " + json.dumps(details, ensure_ascii=False, default=str))
        if inspection.get("schema_source") == "inferred":
            lines.append("Schema inferred from a bounded sample; later records may differ.")
        if inspection.get("row_count_status") == "unknown":
            lines.append("Row count not collected.")

        columns = metadata.get("columns") or []
        if metadata.get("query_model") == "semantic":
            roles = [column.get("role") for column in columns]
            lines += ["", f"Semantic model: {roles.count('measure')} measures, {roles.count('dimension')} dimensions, "
                          f"{roles.count('time_dimension')} time dimensions. Select dimensions and measures in "
                          "probe_data query.columns; the model groups by the selected dimensions."]
        lines += ["", f"Columns ({len(columns)}):" if columns else "Columns: not available in the catalog."]
        lines += [f"- {_column_line(column)}" for column in columns]
        relationships = metadata.get("relationships") or []
        if relationships:
            lines += ["", f"Relationships ({len(relationships)}):"]
            lines += ["- " + json.dumps(relationship, ensure_ascii=False, default=str) for relationship in relationships]
        sample = metadata.get("sample_rows")
        if sample:
            lines += ["", "Sample rows (cached; not necessarily representative):"]
            lines += [json.dumps(row, ensure_ascii=False, default=str)[:400] for row in sample[:VIEW_SAMPLE_ROWS]]
        capabilities = get_query_capabilities(table.source_id)
        lines += ["", "To query it: probe_data with this source_id and table_key for values or coverage; "
                      "propose_data_operation to load it into the session.",
                  "query_capabilities: " + json.dumps(capabilities, ensure_ascii=False, default=str)]
        return "\n".join(lines) + "\n"

    def _in_session(self, table: CatalogTable) -> list[str]:
        layer = self.layer
        if layer is None:
            return []
        found = []
        for reference in getattr(layer, "references", []) or []:
            if reference.get("connectorId") == table.source_id and reference.get("tableKey") == table.table_key:
                found.append(f"In this session: {names.reference(reference['id'])} (cached reference)")
        return found

    # -- search ----------------------------------------------------------------

    def coverage_note(self, paths: list[str]) -> str:
        """A miss only covers the catalog versions actually searched."""
        scopes = [names.canonical(path)[len(ROOT):].split("/", 1)[0] for path in paths
                  if isinstance(path, str) and names.root_of(path) == "sources"]
        gaps = []
        for source_id in self.source_ids(connected=True):
            if scopes and not any(not scope or fnmatch.fnmatch(escape(source_id), scope) for scope in scopes):
                continue
            snapshot = self._snapshot(source_id)
            status = self._errors.get(source_id) or self._status(snapshot)
            if catalog_refreshing(self.user_home, source_id):
                status += ", refreshing"
            if status != "fresh":
                gaps.append(f"{source_id} ({status})")
        if not gaps:
            return ""
        more = f", +{len(gaps) - 12} more" if len(gaps) > 12 else ""
        return "Catalog coverage may be incomplete: " + ", ".join(gaps[:12]) + more + "."

    def search_sections(self, matcher: Any, scopes: list[str], max_results: int) -> tuple[list[Any], int]:
        """Catalog tables whose name, description or columns match: (sections, tables not shown)."""
        from data_formulator.analyst.session_fs import Section, _selected
        named = [names.canonical(scope) for scope in scopes if isinstance(scope, str) and names.root_of(scope) == "sources"]
        if named:
            self.refresh_named(named)
        found = []
        for source_id in self.source_ids():
            if named and not any(fnmatch.fnmatch(escape(source_id), scope[len(ROOT):].split("/", 1)[0] or "*")
                                 for scope in named):
                continue
            for table in self.catalog(source_id):
                if named and not _selected(table.path, named):
                    continue
                section = self._section(table, matcher, Section)
                if section is not None:
                    found.append(section)
        found.sort(key=lambda section: section.order)
        cap = max_results if named else DEFAULT_SEARCH_TABLES
        return found[:cap], max(len(found) - cap, 0)

    def _section(self, table: CatalogTable, matcher: Any, section_class: Any) -> Any:
        metadata = table.metadata
        matched_in: list[str] = []
        name_hit = (matcher.matches(table.name) or matcher.matches(" ".join(table.segments))
                    or (metadata.get("display_name") and matcher.matches(str(metadata["display_name"]))))
        if name_hit:
            matched_in.append("name")
        lines: list[tuple[str, str]] = []
        description = " ".join(str(metadata.get("description") or metadata.get("source_description") or "").split())
        if description and matcher.matches(description):
            matched_in.append("description")
            lines.append(("description", description))
        column_hits = [column for column in metadata.get("columns") or [] if matcher.matches(_column_line(column))]
        if column_hits:
            matched_in.append(f"{len(column_hits)} {'column' if len(column_hits) == 1 else 'columns'}")
            lines += [("column", _column_line(column)) for column in column_hits]
        if not matched_in:
            return None
        source_name = self.display_name(table.source_id)
        detail = self._table_item(table).get("detail")
        title = " ".join(str(metadata.get("display_name") or table.name).split())
        header = (f"## {table.path}" + (f' "{title}"' if title != table.segments[-1] else "")
                  + f" — table in {source_name or table.source_id}" + (f", {detail}" if detail else ""))
        # Matched in already counts every hit; a few lines are shown, the rest is one read_file away.
        shown = lines[:SEARCH_LINES_PER_TABLE]
        # What the next step needs without reading the table: its identity and columns.
        columns = metadata.get("columns") or []
        preview = f"source_id {table.source_id} · table_key {table.table_key}"
        if columns:
            names = ", ".join(f"{column.get('name')} {column.get('type') or column.get('role') or ''}".strip()
                              for column in columns)
            preview += f" · columns: {names[:PREVIEW_CHARS]}" + ("…" if len(names) > PREVIEW_CHARS else "")
        return section_class(table.path, header, (7, 0 if name_hit else 1, len(lines)), count=len(shown),
                             matched_in=matched_in, lines=shown, note=preview)
