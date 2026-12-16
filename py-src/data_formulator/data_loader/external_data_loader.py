from abc import ABC, abstractmethod
from dataclasses import dataclass, field
from importlib.resources import files
from typing import Any, Callable, Mapping, TYPE_CHECKING
import pandas as pd
import pyarrow as pa
import logging

from data_formulator.datalake.table_names import sanitize_external_loader_table_name

MAX_IMPORT_ROWS = 2_000_000


def bound_preview_rows(rows: list[dict[str, Any]], value_limit: int) -> tuple[list[dict[str, Any]], bool]:
    truncated = False
    remaining = value_limit

    def bound(value: Any, depth: int = 0) -> Any:
        nonlocal truncated, remaining
        if isinstance(value, str):
            available = max(0, remaining)
            remaining -= len(value)
            if len(value) > available:
                truncated = True
                return value[:available] + "..."
            return value
        if isinstance(value, (dict, list)):
            if depth >= 3 or remaining <= 0:
                truncated = True
                return "..."
            if isinstance(value, dict):
                truncated |= len(value) > 20
                result = {}
                for key, item in list(value.items())[:20]:
                    remaining -= len(str(key))
                    if remaining <= 0:
                        truncated = True
                        break
                    result[key] = bound(item, depth + 1)
                return result
            truncated |= len(value) > 10
            items = []
            for item in value[:10]:
                if remaining <= 0:
                    truncated = True
                    break
                items.append(bound(item, depth + 1))
            return items
        remaining -= len(str(value))
        return value

    bounded = []
    for row in rows:
        result = {}
        for name, value in row.items():
            remaining = value_limit
            result[name] = bound(value)
        bounded.append(result)
    return bounded, truncated


def apply_import_projection(
    table: pa.Table,
    import_options: dict[str, Any] | None,
) -> pa.Table:
    """Apply and validate the shared load-query projection after source fetch."""
    columns = (import_options or {}).get("columns")
    if not columns:
        return table
    if not isinstance(columns, list) or not all(isinstance(column, str) for column in columns):
        raise ValueError("columns must be a list of column names")
    missing = [column for column in columns if column not in table.column_names]
    if missing:
        raise ValueError(f"Unknown projected columns: {', '.join(missing)}")
    return table.select(columns)

if TYPE_CHECKING:
    from data_formulator.datalake.workspace import Workspace
    from data_formulator.datalake.workspace_metadata import TableMetadata

logger = logging.getLogger(__name__)


def _concise_identity(value: str) -> str:
    """Reduce a connection param to the part a human recognises.

    URLs collapse to their host (``https://x.kusto.windows.net/`` -> ``x.kusto.windows.net``)
    and home directories to ``~`` so identities stay short and screenshot-safe.
    """
    trimmed = value.strip().rstrip("/\\")
    if not trimmed:
        return ""
    if "://" in trimmed:
        from urllib.parse import urlparse
        host = urlparse(trimmed).netloc
        if host:
            return host
    if trimmed.startswith(("/", "~")) or (len(trimmed) > 2 and trimmed[1] == ":"):
        from pathlib import Path
        try:
            home = str(Path.home())
            if trimmed.startswith(home):
                return "~" + trimmed[len(home):]
        except Exception:
            pass
    return trimmed


@dataclass(frozen=True)
class CatalogCachePolicy:
    listing_ttl_seconds: int | None = 21_600
    metadata_ttl_seconds: int | None = 86_400
    refresh_cost: str = "expensive"
    automatic_refresh: str = "never"
    automatic_refresh_kind: str = "listing"
    minimum_retry_seconds: int = 300

    def __post_init__(self) -> None:
        if self.refresh_cost not in {"local", "free", "cheap", "moderate", "expensive"}:
            raise ValueError(f"Unsupported catalog refresh cost: {self.refresh_cost}")
        if self.automatic_refresh not in {"always", "while_connected", "never"}:
            raise ValueError(f"Unsupported automatic catalog refresh mode: {self.automatic_refresh}")
        if self.automatic_refresh_kind not in {"listing", "full"}:
            raise ValueError(f"Unsupported automatic catalog refresh kind: {self.automatic_refresh_kind}")


class SourceTableMissing(LookupError):
    """The source confirmed the table no longer exists, so catalog entries naming it are stale.

    Raise it only on positive evidence (e.g. the source answers "not found" for this table
    while the connection works); the message is shown to users and agents.
    """


class ConnectorParamError(ValueError):
    """Raised when required connector parameters are missing or empty."""

    def __init__(self, missing: list[str], loader_name: str = ""):
        self.missing = missing
        self.loader_name = loader_name
        names = ", ".join(missing)
        super().__init__(f"Missing required parameter(s): {names}")


def reject_credentials_path_in_hosted_mode(params: dict[str, Any]) -> None:
    """Refuse a user-supplied ``credentials_path`` outside local mode.

    The path names a file on the server's filesystem. In a hosted
    (multi-user) deployment, accepting it would let any user who can
    create a connector make the server read arbitrary service-account
    JSON files it can reach, and probe which paths exist. Hosted
    deployments should authenticate as the server itself (application
    default credentials / workload identity) instead. This mirrors the
    local_folder loader, which is local-mode only for the same reason.
    """
    if not params.get("credentials_path"):
        return
    from data_formulator.auth.identity import is_local_mode

    if not is_local_mode():
        raise ValueError(
            "credentials_path is not available in hosted (multi-user) mode: "
            "it would read a file from the server's filesystem. Use "
            "application default credentials (the server's own identity) "
            "for hosted deployments, or run in local mode."
        )


def reject_aws_profile_in_hosted_mode(params: dict[str, Any]) -> None:
    """Refuse a user-supplied ``aws_profile`` outside local mode.

    The profile name selects credentials from the server process's own
    ``~/.aws/credentials`` and ``~/.aws/config``, including SSO profiles.
    In a hosted (multi-user) deployment, accepting it would let any user
    who can create a connector run queries as any AWS identity configured
    for the server, and probe which profiles exist. Hosted deployments
    should authenticate with credentials issued for the individual user.
    """
    if not params.get("aws_profile"):
        return
    from data_formulator.auth.identity import is_local_mode

    if not is_local_mode():
        raise ValueError(
            "aws_profile is not available in hosted (multi-user) mode: "
            "it would select credentials from the server's own AWS "
            "configuration. Supply per-user AWS credentials, or run "
            "in local mode."
        )


def _merge_source_metadata(
    table_metadata: "TableMetadata",
    source_meta: dict[str, Any],
) -> None:
    """Merge source-system metadata into a persisted ``TableMetadata``.

    Updates the object **in place**:

    * ``table_metadata.description`` ← ``source_meta["description"]`` if present.
    * Each column's ``description`` ← matching column entry in
      ``source_meta["columns"]`` if present.
    """
    if "description" in source_meta:
        table_metadata.description = source_meta["description"] or None

    src_cols = {c["name"]: c for c in source_meta.get("columns", [])}
    if not src_cols or not table_metadata.columns:
        return

    for col in table_metadata.columns:
        src = src_cols.get(col.name)
        if src and "description" in src:
            col.description = src["description"] or None

# Sensitive parameter names that should be excluded from stored metadata
SENSITIVE_PARAMS = {'password', 'api_key', 'secret', 'token', 'access_token', 'refresh_token', 'access_key', 'secret_key'}

# Valid operators for filter conditions (prevents SQL injection via operator field)
_VALID_OPERATORS = frozenset({
    '=', '!=', '<>', '>', '<', '>=', '<=',
    'LIKE', 'NOT LIKE', 'ILIKE', 'IN', 'NOT IN',
    'BETWEEN', 'IS NULL', 'IS NOT NULL',
})

_SOURCE_FILTER_OPERATOR_MAP = {
    "EQ": "=",
    "NEQ": "!=",
    "GT": ">",
    "GTE": ">=",
    "LT": "<",
    "LTE": "<=",
    "LIKE": "LIKE",
    "ILIKE": "ILIKE",
    "IN": "IN",
    "NOT_IN": "NOT IN",
    "IS_NULL": "IS NULL",
    "IS_NOT_NULL": "IS NOT NULL",
    "BETWEEN": "BETWEEN",
}

# Identifier-name validation: reject characters that could indicate SQL injection
# even after quote-doubling (semicolons, comment markers, null bytes).
import re
_DANGEROUS_IDENT_RE = re.compile(r'[;\x00]|--|/\*')


def _esc_id(name: str, quote_char: str) -> str:
    """Quote a SQL identifier, escaping embedded quote characters.

    E.g. ``_esc_id('col`name', '`')`` → `` `col``name` ``
    Rejects names with semicolons, null bytes, or SQL comment sequences.
    """
    if not name or _DANGEROUS_IDENT_RE.search(name):
        raise ValueError(f"Invalid identifier: {name!r}")
    escaped = name.replace(quote_char, quote_char * 2)
    return f"{quote_char}{escaped}{quote_char}"


def _esc_str(value: str) -> str:
    """Escape a string literal for SQL single-quote interpolation.

    Doubles single-quotes and strips null bytes.
    """
    return value.replace('\x00', '').replace("'", "''")


def build_where_clause(
    conditions: list[dict[str, Any]],
    quote_char: str = '`',
) -> tuple[str, list[Any]]:
    """Build a WHERE clause from structured filter conditions.

    Each condition is a dict with:
        - column (str): column name
        - operator (str): one of _VALID_OPERATORS
        - value: single value, list (IN/NOT IN), or [lo, hi] (BETWEEN)

    Returns (clause_str, params) where clause_str is like
    "WHERE `col1` > ? AND `col2` IN (?, ?)" and params is the flat list of
    bind values.  Returns ("", []) if conditions is empty.

    The caller is responsible for using parameterized execution with the
    returned params list.  For loaders that use string interpolation (e.g.
    ADBC), use :func:`build_where_clause_inline` instead.
    """
    if not conditions:
        return "", []

    parts: list[str] = []
    params: list[Any] = []
    for cond in conditions:
        col = cond.get("column", "")
        op = (cond.get("operator") or "").upper().strip()
        val = cond.get("value")

        if not col or op not in _VALID_OPERATORS:
            continue

        try:
            qcol = _esc_id(col, quote_char)
        except ValueError:
            continue

        if op in ("IS NULL", "IS NOT NULL"):
            parts.append(f"{qcol} {op}")
        elif op in ("IN", "NOT IN"):
            vals = val if isinstance(val, (list, tuple)) else [val]
            placeholders = ", ".join("?" for _ in vals)
            parts.append(f"{qcol} {op} ({placeholders})")
            params.extend(vals)
        elif op == "BETWEEN":
            if isinstance(val, (list, tuple)) and len(val) == 2:
                parts.append(f"{qcol} BETWEEN ? AND ?")
                params.extend(val)
        else:
            parts.append(f"{qcol} {op} ?")
            params.append(val)

    if not parts:
        return "", []
    return "WHERE " + " AND ".join(parts), params


def build_where_clause_inline(
    conditions: list[dict[str, Any]],
    quote_char: str = '`',
) -> str:
    """Build a WHERE clause with values inlined (for ADBC drivers that don't
    support parameterized queries).

    Values are escaped: strings are single-quoted with internal quotes doubled;
    numbers are passed as-is; None becomes NULL.
    """
    if not conditions:
        return ""

    def _lit(v: Any) -> str:
        if v is None:
            return "NULL"
        if isinstance(v, bool):
            return "TRUE" if v else "FALSE"
        if isinstance(v, (int, float)):
            return str(v)
        s = str(v).replace('\x00', '').replace("'", "''")
        return f"'{s}'"

    def _contains_lit(v: Any) -> str:
        s = str(v).replace('\x00', '').replace("'", "''")
        return f"'%{s}%'"

    parts: list[str] = []
    for cond in conditions:
        col = cond.get("column", "")
        op = (cond.get("operator") or "").upper().strip()
        val = cond.get("value")

        if not col or op not in _VALID_OPERATORS:
            continue

        try:
            qcol = _esc_id(col, quote_char)
        except ValueError:
            continue

        if op in ("IS NULL", "IS NOT NULL"):
            parts.append(f"{qcol} {op}")
        elif op in ("IN", "NOT IN"):
            vals = val if isinstance(val, (list, tuple)) else [val]
            parts.append(f"{qcol} {op} ({', '.join(_lit(v) for v in vals)})")
        elif op == "BETWEEN":
            if isinstance(val, (list, tuple)) and len(val) == 2:
                parts.append(f"{qcol} BETWEEN {_lit(val[0])} AND {_lit(val[1])}")
        else:
            parts.append(f"{qcol} {op} {_lit(val)}")

    if not parts:
        return ""
    return "WHERE " + " AND ".join(parts)


def build_source_filter_where_clause_inline(
    source_filters: list[dict[str, Any]] | None,
    quote_char: str = '`',
    dialect: str = "ansi",
) -> str:
    """Build a SQL WHERE clause from frontend ``source_filters``.

    ``source_filters`` use a source-agnostic operator vocabulary (``EQ``,
    ``NEQ``, ``GTE``, ``ILIKE``, ...). SQL loaders should compile that contract
    to their own dialect here instead of making the frontend emit dialect SQL.
    """
    if not source_filters:
        return ""

    def _lit(v: Any) -> str:
        if v is None:
            return "NULL"
        if isinstance(v, bool):
            return "TRUE" if v else "FALSE"
        if isinstance(v, (int, float)):
            return str(v)
        s = str(v).replace('\x00', '').replace("'", "''")
        return f"'{s}'"

    def _contains_lit(v: Any) -> str:
        s = str(v).replace('\x00', '').replace("'", "''")
        return f"'%{s}%'"

    parts: list[str] = []
    for sf in source_filters:
        if not isinstance(sf, dict):
            continue
        col = sf.get("column", "")
        source_op = (sf.get("operator") or "").upper().strip()
        op = _SOURCE_FILTER_OPERATOR_MAP.get(source_op)
        val = sf.get("value")

        if not col or not op:
            continue

        try:
            qcol = _esc_id(col, quote_char)
        except ValueError:
            continue

        if op in ("IS NULL", "IS NOT NULL"):
            parts.append(f"{qcol} {op}")
        elif op in ("IN", "NOT IN"):
            vals = val if isinstance(val, (list, tuple)) else [val]
            if not vals:
                continue
            parts.append(f"{qcol} {op} ({', '.join(_lit(v) for v in vals)})")
        elif op == "BETWEEN":
            if isinstance(val, (list, tuple)) and len(val) == 2:
                parts.append(f"{qcol} BETWEEN {_lit(val[0])} AND {_lit(val[1])}")
        elif op == "ILIKE" and dialect.lower() == "mysql":
            parts.append(f"LOWER({qcol}) LIKE LOWER({_contains_lit(val)})")
        elif op == "ILIKE":
            parts.append(f"{qcol} ILIKE {_contains_lit(val)}")
        else:
            parts.append(f"{qcol} {op} {_lit(val)}")

    if not parts:
        return ""
    return "WHERE " + " AND ".join(parts)


def sanitize_table_name(name_as: str) -> str:
    """Backward-compatible alias; see :func:`sanitize_external_loader_table_name`."""
    return sanitize_external_loader_table_name(name_as)


# ---------------------------------------------------------------------------
# Catalog tree model
# ---------------------------------------------------------------------------

SOURCE_METADATA_OK = "ok"
SOURCE_METADATA_PARTIAL = "partial"
SOURCE_METADATA_UNAVAILABLE = "unavailable"

# Sync-aware status values (set explicitly by sync_catalog_metadata)
SOURCE_METADATA_SYNCED = "synced"
SOURCE_METADATA_NOT_SYNCED = "not_synced"


def infer_source_metadata_status(metadata: dict[str, Any] | None) -> str:
    """Infer ``source_metadata_status`` from a catalog node's metadata dict.

    Returns ``"synced"`` when column metadata is present, ``"partial"``
    when only table-level metadata is available or the column list is known
    to be empty, and ``"unavailable"`` otherwise. Loaders may override the
    status by setting ``source_metadata_status`` explicitly.
    """
    if not metadata:
        return SOURCE_METADATA_UNAVAILABLE
    if "source_metadata_status" in metadata:
        return metadata["source_metadata_status"]
    has_table_desc = bool(metadata.get("description"))
    if "columns" in metadata:
        columns = metadata.get("columns") or []
        if columns:
            return SOURCE_METADATA_SYNCED
        return SOURCE_METADATA_PARTIAL
    if has_table_desc:
        return SOURCE_METADATA_PARTIAL
    return SOURCE_METADATA_UNAVAILABLE


@dataclass
class CatalogNode:
    """A node in the data source's catalog tree.

    Three kinds of node:

    * ``"namespace"`` — expandable container (database, schema, bucket, …).
      The hierarchy's ``label`` tells the UI what to call it.
    * ``"table"`` — importable leaf (table, file, dataset, …).
    * ``"table_group"`` — a loadable bundle of related tables with optional
      shared filters (e.g. a BI dashboard).  Rendered as a non-expandable
      leaf in the tree; member tables are listed in ``metadata["tables"]``.

    The *level name* (e.g. "Database", "Schema") comes from
    :meth:`ExternalDataLoader.catalog_hierarchy`, not from the node itself.
    """

    name: str                        # Display name ("public", "users", …)
    node_type: str                   # "namespace" or "table"
    path: list[str]                  # Full path from root: ["mydb", "public", "users"]
    metadata: dict[str, Any] | None = field(default=None)  # row_count, columns, …


class ExternalDataLoader(ABC):
    """
    Abstract base class for external data loaders.
    
    Data loaders fetch data from external sources (databases, cloud storage, etc.)
    and store data as parquet files in the workspace. DuckDB is not used for storage;
    it is only the computation engine elsewhere in the application.
    
    Ingest flow: External Source → PyArrow Table → Parquet (workspace).
    
    - `fetch_data_as_arrow()`: each loader must implement; fetches data as PyArrow Table.
    - `ingest_to_workspace()`: fetches via Arrow and writes parquet to the given workspace.
    """

    # Optional progress sink. When set (by the connector route serving a
    # catalog request), loaders may report high-level progress messages via
    # ``_report_progress`` — e.g. "Querying database ContosoSales (3/8)…" —
    # so the frontend can show what's happening alongside the spinner.
    # Loaders that don't report progress simply never call the helper.
    progress_callback: Callable[[str], None] | None = None
    CATALOG_CACHE_POLICY = CatalogCachePolicy()

    @classmethod
    def catalog_cache_policy(cls) -> CatalogCachePolicy:
        """Describe catalog freshness and safe automatic refresh behavior."""
        return cls.CATALOG_CACHE_POLICY

    def _report_progress(self, message: str) -> None:
        """Emit a high-level progress message if a sink is attached.

        Safe to call unconditionally: no-op when no callback is set, and
        callback failures are swallowed so progress reporting can never break
        the underlying operation.
        """
        cb = self.progress_callback
        if cb is None:
            return
        try:
            cb(message)
        except Exception:
            logger.debug("progress_callback raised; ignoring", exc_info=True)

    def get_safe_params(self) -> dict[str, Any]:
        """
        Get connection parameters with sensitive values removed.
        
        Uses the ``sensitive`` flag from :meth:`list_params` as the primary
        source of truth, falling back to the ``SENSITIVE_PARAMS`` name set
        for params not declared in ``list_params``.
        
        Returns:
            Dictionary of parameters safe to store in metadata
        """
        if not hasattr(self, 'params'):
            return {}
        
        # Build set of sensitive names from list_params declarations
        declared_sensitive = {
            p["name"] for p in self.list_params()
            if p.get("sensitive") or p.get("type") == "password"
        }
        
        return {
            k: v for k, v in self.params.items()
            if k not in declared_sensitive and k.lower() not in SENSITIVE_PARAMS
        }
    
    @abstractmethod
    def fetch_data_as_arrow(
        self,
        source_table: str,
        import_options: dict[str, Any] | None = None,
    ) -> pa.Table:
        """
        Fetch data from the external source as a PyArrow Table.
        
        This is the primary method for data fetching. Arrow is the result format,
        not a required scan engine: loaders may execute at the source, use native
        DuckDB file scans, or read directly with Arrow. A full row import still
        decodes and materializes data; it is not a byte-for-byte file copy.
        Only source_table is supported (no raw query strings) to avoid security
        and dialect diversity issues across loaders.
        
        Args:
            source_table: Full table name (or table identifier) to fetch from
            import_options: Optional dict controlling what/how data is fetched:
                - size (int): Maximum number of rows to fetch (capped by MAX_IMPORT_ROWS)
                - columns (list[str]): Column selection / projection
                - sort_columns (list[str]): Columns to sort by before limiting
                - sort_order (str): 'asc' or 'desc'
                - filters (list[dict]): Standard SPJ filters
                - source_filters (dict): Source-defined filters (BI tools)
            
        Returns:
            PyArrow Table with the fetched data
            
        Raises:
            ValueError: If source_table is not provided
        """
        pass
    
    def fetch_data_as_dataframe(
        self,
        source_table: str,
        import_options: dict[str, Any] | None = None,
    ) -> pd.DataFrame:
        """
        Fetch data from the external source as a pandas DataFrame.
        
        This method converts the Arrow table to pandas. For better performance,
        prefer using `fetch_data_as_arrow()` directly when possible.
        """
        arrow_table = self.fetch_data_as_arrow(
            source_table=source_table,
            import_options=import_options,
        )
        arrow_table = apply_import_projection(arrow_table, import_options)
        return arrow_table.to_pandas()
    
    def ingest_to_workspace(
        self,
        workspace: "Workspace",
        table_name: str,
        source_table: str,
        import_options: dict[str, Any] | None = None,
        source_metadata: dict[str, Any] | None = None,
    ) -> "TableMetadata":
        """
        Fetch data from external source and store as parquet in workspace.
        
        Uses PyArrow for efficient data transfer: External Source → Arrow → Parquet.
        This avoids pandas conversion overhead entirely.
        
        After writing the parquet file, performs a best-effort metadata
        enrichment: merges table/column descriptions into the persisted
        ``TableMetadata``.  Prefers ``source_metadata`` supplied by the caller
        (served from the synced catalog cache) and only falls back to a live
        ``get_column_types()`` fetch when none is provided — so a load doesn't
        pay an extra metadata round-trip for data the catalog already has.
        Metadata failures never block the import.
        
        Args:
            workspace: The workspace to store data in
            table_name: Name for the table in the workspace
            source_table: Full table name to fetch from
            import_options: See fetch_data_as_arrow for details.
            source_metadata: Optional pre-fetched source metadata
                (``{"columns": [...], "description": str}``), typically read
                from the catalog cache to avoid a live round-trip.
            
        Returns:
            TableMetadata for the created parquet file
        """
        arrow_table = self.fetch_data_as_arrow(
            source_table=source_table,
            import_options=import_options,
        )

        source_info = {
            "loader_type": self.__class__.__name__,
            "loader_params": self.get_safe_params(),
            "source_table": source_table,
            "import_options": import_options,
        }

        table_metadata = workspace.write_parquet_from_arrow(
            table=arrow_table,
            table_name=table_name,
            source_info=source_info,
        )

        # Best-effort metadata enrichment. Prefer caller-supplied metadata
        # (from the synced catalog cache); only hit the source live when the
        # catalog had nothing for this table.
        try:
            source_meta = source_metadata or self.get_column_types(source_table)
            if source_meta:
                _merge_source_metadata(table_metadata, source_meta)
                workspace.add_table_metadata(table_metadata)
        except Exception as e:
            logger.debug(
                "Metadata enrichment skipped for %s: %s",
                table_name, type(e).__name__,
            )

        logger.info(
            "Ingested %d rows from %s to workspace as %s.parquet",
            arrow_table.num_rows, self.__class__.__name__, table_name,
        )

        return table_metadata

    @staticmethod
    @abstractmethod
    def list_params() -> list[dict[str, Any]]:
        """Return list of parameters needed to configure this data loader."""
        pass

    @classmethod
    def validate_params(
        cls,
        params: dict[str, Any],
        *,
        skip_auth_tier: bool = False,
    ) -> None:
        """Validate params against ``list_params()`` declarations.

        Raises ``ConnectorParamError`` listing all missing required parameters.
        When *skip_auth_tier* is True, parameters with ``tier="auth"`` are
        not checked (useful for SSO/token flows where auth comes externally).
        """
        # Apply declared defaults before validation. Historically defaults were
        # only placeholders in the frontend, which made required fields such as
        # MySQL's default user fail unless the user retyped them.
        effective = {
            pdef["name"]: pdef["default"]
            for pdef in cls.list_params()
            if "default" in pdef
        }
        effective.update(params)
        for name, value in effective.items():
            params.setdefault(name, value)

        paths = [] if skip_auth_tier else cls.auth_paths()
        selected_path = str(effective.get("_auth_path") or "").strip()
        if paths:
            if not selected_path:
                selected_path = cls.infer_auth_path(effective)
                effective["_auth_path"] = selected_path
                params.setdefault("_auth_path", selected_path)
            path = next((item for item in paths if item.get("id") == selected_path), None)
            if path is None:
                raise ConnectorParamError(["_auth_path"], cls.__name__)
        else:
            path = None

        missing: list[str] = []
        for pdef in cls.list_params():
            name = pdef.get("name", "")
            if not pdef.get("required"):
                continue
            if (skip_auth_tier or path is not None) and pdef.get("tier") == "auth":
                continue
            val = effective.get(name)
            if val is None or (isinstance(val, str) and not val.strip()):
                missing.append(name)
        if path is not None:
            for name in path.get("required_fields", []):
                val = effective.get(name)
                if val is None or (isinstance(val, str) and not val.strip()):
                    missing.append(name)
        if missing:
            raise ConnectorParamError(list(dict.fromkeys(missing)), cls.__name__)

    @classmethod
    def auth_paths(cls) -> list[dict[str, Any]]:
        """Declare mutually exclusive authentication paths for the form.

        The compatibility adapter exposes existing auth-tier fields as one
        credentials path. Loaders with alternatives should override this.
        """
        auth_fields = [
            pdef["name"]
            for pdef in cls.list_params()
            if pdef.get("tier") == "auth"
        ]
        if not auth_fields:
            return []
        return [{
            "id": "credentials",
            "label": "Credentials",
            "description": "Enter credentials for this data source.",
            "fields": auth_fields,
            "required_fields": [
                pdef["name"]
                for pdef in cls.list_params()
                if pdef.get("tier") == "auth" and pdef.get("required")
            ],
            "kind": "credentials",
            "default": True,
        }]

    @classmethod
    def infer_auth_path(cls, params: dict[str, Any]) -> str:
        """Choose a path for legacy callers that do not send ``_auth_path``."""
        paths = cls.auth_paths()
        return next(
            (str(path["id"]) for path in paths if path.get("default")),
            str(paths[0]["id"]) if paths else "",
        )

    @classmethod
    def discover_param_options(
        cls,
        param_name: str,
        params: dict[str, Any],
    ) -> list[str]:
        """Discover selectable parameter values after an explicit request.

        Loaders may override this for fields whose options require a live,
        lightweight service call. Discovery is never run automatically.
        """
        raise NotImplementedError(
            f"{cls.__name__} does not support options for {param_name}"
        )

    AUTH_GUIDE: str | None = None

    @classmethod
    def auth_instructions(cls) -> str:
        """Return the loader's packaged Markdown connection guide."""
        if not cls.AUTH_GUIDE:
            return ""
        guide = files("data_formulator.data_loader.guides").joinpath(cls.AUTH_GUIDE)
        return guide.read_text(encoding="utf-8").strip()

    #: Human-friendly UI label.  When ``None``, the ``/api/data-loaders``
    #: endpoint falls back to title-casing the registry key.  Override on
    #: the subclass to fix awkward casing (``"SQLite"``, ``"BigQuery"``,
    #: ``"MySQL"`` instead of the default ``"Sqlite"`` / ``"Bigquery"`` /
    #: ``"Mysql"``).
    DISPLAY_NAME: str | None = None

    #: One-line, human-readable summary of what this connector is for.
    #: Surfaced to the data-loading agent by ``list_connectors`` so it can
    #: reason about which source a user means.  When ``None``, callers fall
    #: back to ``DISPLAY_NAME``.  This is NOT the verbose ``auth_instructions``.
    DESCRIPTION: str | None = None

    QUERY_EXECUTION: str = "unknown"

    @classmethod
    def query_capabilities(cls) -> dict[str, Any]:
        guidance = {
            "remote_file_scan": (
                "Queries read remote files into the application; filters and aggregates are not "
                "executed by a database at the source. CSV/JSON filtering, aggregation, and sorting "
                "may transfer and scan the entire file even with a small result limit. "
                "Parquet may reduce reads, but do not assume predicate or limit pushdown. "
                "Reuse cached schema and samples and relevant loaded data before probing. "
                "When the needed raw-row scope is known, load it once and compute locally instead "
                "of probing then loading the same source. Probe only when its result is needed; "
                "a bounded result is not a bounded scan."
            ),
            "server_query": (
                "Structured queries execute on the source engine, which can apply filters and "
                "aggregations before returning rows. Query cost still depends on coverage, "
                "indexes, and the source engine; a result limit does not guarantee a cheap query."
            ),
            "local_file_scan": (
                "Queries scan files in the application rather than a source database. "
                "Reuse cached metadata and loaded data; small result limits do not bound scan cost."
            ),
            "semantic_query": (
                "A semantic layer computes governed measures. Select dimensions and measures in "
                "query.columns at the final analysis grain; the model groups by the selected "
                "dimensions. Do not recreate measures from raw columns. To change grain, query again."
            ),
        }
        capabilities = {
            "execution_model": cls.QUERY_EXECUTION,
            "aggregate_loading": "supported" if cls.query_data_as_arrow is not ExternalDataLoader.query_data_as_arrow else "unsupported",
            "native_query_languages": [],
            "guidance": guidance.get(cls.QUERY_EXECUTION,
                "Query execution cost is unknown. Do not assume server-side pushdown or a cheap probe."),
        }
        if cls.QUERY_EXECUTION in ("remote_file_scan", "local_file_scan"):
            from data_formulator.data_loader.probe_utils import query_memory_limit_mb
            budget = query_memory_limit_mb()
            capabilities["memory_budget_mb"] = budget
            capabilities["guidance"] += (
                f" Each query runs in about {budget} MB of memory in the application. Sorts and aggregates can "
                "spill to disk, but the loaded result must fit: long text columns over many rows are the usual "
                "cause of running out. Select only the columns you need, filter rows, or aggregate in the query; "
                "if a load runs out of memory, narrow it rather than retrying the same scope."
            )
        return capabilities

    #: Params naming *which* instance of this source a connector points at
    #: (cluster, host, bucket…), most significant first.  When ``None`` the
    #: identity is derived from the required, non-advanced connection params,
    #: which is right for most loaders; override where that picks up routing
    #: detail rather than identity (Databricks' ``http_path``, S3's region).
    IDENTITY_PARAMS: tuple[str, ...] | None = None

    @classmethod
    def identity_params(cls) -> list[str]:
        """Return the param names that identify this connector's instance."""
        if cls.IDENTITY_PARAMS is not None:
            return list(cls.IDENTITY_PARAMS)
        return [
            p["name"] for p in cls.list_params()
            if p.get("tier") == "connection"
            and p.get("required")
            and not p.get("advanced")
            and not p.get("sensitive")
        ][:2]

    @classmethod
    def connection_identity(cls, params: dict[str, Any]) -> str:
        """Render the connection's identity, e.g. ``"mycluster.kusto.windows.net · sales"``.

        Returns an empty string when no identifying param has a value, which
        is the normal case for loaders that take no connection params at all.
        """
        parts: list[str] = []
        for name in cls.identity_params():
            value = params.get(name)
            if value is None:
                continue
            concise = _concise_identity(str(value))
            if concise and concise not in parts:
                parts.append(concise)
        return " · ".join(parts)

    @staticmethod
    def delegated_login_config() -> dict[str, Any] | None:
        """Return config for delegated (popup-based) token login, or None.

        When a loader supports logging in via the external system's own
        login page (e.g. Superset's token bridge), return a dict with:

        * ``"login_url"`` — URL to open in a popup.
        * ``"label"`` — button label shown in the UI (e.g. "Login via Superset").

        The popup is expected to post a ``df-sso-auth`` message back via
        ``postMessage`` containing ``access_token``, ``refresh_token``,
        and ``user``.

        Returns ``None`` by default (not supported).
        """
        return None

    @abstractmethod
    def __init__(self, params: dict[str, Any]):
        """
        Initialize the data loader.

        Args:
            params: Configuration parameters for the loader (e.g. host, credentials).
        """
        pass

    @abstractmethod
    def list_tables(self, table_filter: str | None = None) -> list[dict[str, Any]]:
        """List all accessible tables within the current pinned scope.

        This is the **flat / eager** complement to :meth:`ls`:

        * ``list_tables()`` returns *every* importable table the user can
          reach given the connection params (pinned scope).  Simple and
          complete, but potentially slow for large catalogs.
        * ``ls(path)`` returns one level of the hierarchy at a time
          (lazy).  Better UX for large catalogs, but requires the loader
          to implement hierarchical browsing.

        Both methods coexist permanently — ``list_tables`` is not legacy.
        The default ``ls()`` falls back to ``list_tables()`` for loaders
        that haven't implemented hierarchical browsing yet.

        Returns:
            List of dicts, each with:

            * ``name`` — the table identifier used for import
              (e.g. ``"public.users"``).
            * ``metadata`` — dict with ``row_count``, ``columns``,
              ``sample_rows``, and optionally ``display_name``: a
              human-readable title for sources whose ``name`` is an
              opaque id (e.g. a Socrata dataset id).  The catalog shows
              and searches it in place of ``name``, which stays the id.
            * ``path`` *(optional)* — explicit hierarchy path as a list
              of segments (e.g. ``["public", "users"]``).  When present,
              :meth:`list_tables_tree` uses it directly to build the
              tree instead of splitting ``name`` on dots.
        """
        pass

    # ------------------------------------------------------------------ #
    # Catalog tree API                                                    #
    # ------------------------------------------------------------------ #
    #                                                                      #
    # Every data source has a natural hierarchy whose leaf nodes are        #
    # importable tables (or files / datasets).  ``catalog_hierarchy()``    #
    # declares the *full* hierarchy; ``ls(path)`` lazily lists one level.  #
    #                                                                      #
    # ``list_tables()`` is the flat/eager alternative — it returns every   #
    # table in the pinned scope in one shot.  Both coexist permanently.    #
    #                                                                      #
    # **Scope pinning** — when a connection param matches a hierarchy      #
    # level key (e.g. the user provides ``database="analytics"``), that    #
    # level is *pinned* and hidden from browsing.  The helper              #
    # ``effective_hierarchy()`` computes the browsable levels.             #
    # ------------------------------------------------------------------ #

    @staticmethod
    def catalog_hierarchy() -> list[dict[str, str]]:
        """Declare the *full* hierarchy of this data source.

        Returns an ordered list from root to leaf.  Each entry:

        * ``"key"``  — internal identifier, matches a param name in
          ``list_params()`` when the level is pinnable (e.g. ``"database"``).
        * ``"label"`` — user-facing display name (e.g. ``"Database"``).

        The **last** entry is always the importable leaf (table / file /
        dataset).

        Examples::

            MySQL:      [{"key":"database","label":"Database"},
                         {"key":"table","label":"Table"}]
            PostgreSQL: [{"key":"database","label":"Database"},
                         {"key":"schema","label":"Schema"},
                         {"key":"table","label":"Table"}]
            BigQuery:   [{"key":"project","label":"Project"},
                         {"key":"dataset","label":"Dataset"},
                         {"key":"table","label":"Table"}]
            S3:         [{"key":"bucket","label":"Bucket"},
                         {"key":"object","label":"File"}]

        Default (flat): ``[{"key":"table","label":"Table"}]``.
        """
        return [{"key": "table", "label": "Table"}]

    def effective_hierarchy(self) -> list[dict[str, str]]:
        """Return the *browsable* hierarchy — full hierarchy minus pinned levels.

        A level is **pinned** when:

        1. Its ``key`` appears in the loader's ``list_params()`` with
           ``scope_level=True`` (or when ``key`` matches a param name), AND
        2. The user provided a non-empty value for that param at connect time.

        The pinned value is used transparently by ``ls()`` so the user never
        has to browse that level.

        Example — PostgreSQL with ``database="prod"`` provided::

            full:      database → schema → table
            effective: schema → table       (database is pinned to "prod")

        Example — PostgreSQL with *no* ``database`` provided::

            full:      database → schema → table
            effective: database → schema → table   (all levels browsable)
        """
        params = getattr(self, "params", {}) or {}
        full = self.catalog_hierarchy()
        return [
            level for level in full
            if not params.get(level["key"])  # empty / missing → browsable
        ]

    def pinned_scope(self) -> dict[str, str]:
        """Return ``{level_key: value}`` for every pinned hierarchy level.

        These are the levels that were fixed at connection time and are
        hidden from tree browsing.
        """
        params = getattr(self, "params", {}) or {}
        return {
            level["key"]: params[level["key"]]
            for level in self.catalog_hierarchy()
            if params.get(level["key"])
        }

    def ls(
        self,
        path: list[str] | None = None,
        filter: str | None = None,
    ) -> list[CatalogNode]:
        """List children at a catalog path (like ``ls`` in a filesystem).

        This is the **lazy / hierarchical** complement to :meth:`list_tables`.
        It returns one level of the catalog at a time, which is better for
        large catalogs but requires the loader to implement hierarchical
        browsing.

        ``path`` is relative to the **effective** (unpinned) hierarchy.

        * ``path=[]`` — list nodes at the first *browsable* level.
        * ``path=["public"]`` — expand that node one level deeper.
        * The length of ``path`` must be ``< len(effective_hierarchy())``.

        The default implementation falls back to :meth:`list_tables` at the
        root level.  Subclasses should override for true hierarchical
        browsing.

        Args:
            path: List of names, one per effective hierarchy level.
            filter: Optional substring filter on node names.

        Returns:
            :class:`CatalogNode` objects representing children.
        """
        if path:
            return []
        tables = self.list_tables(table_filter=filter)
        return [
            CatalogNode(
                name=t["name"],
                node_type="table",
                path=[t["name"]],
                metadata=t.get("metadata"),
            )
            for t in tables
        ]

    def get_column_values(
        self,
        source_table: str,
        column_name: str,
        keyword: str = "",
        limit: int = 50,
        offset: int = 0,
    ) -> dict[str, Any]:
        """Return distinct values for a column (used for smart filter inputs).

        Subclasses may override to provide richer results (e.g. via native
        Superset APIs).  The default returns an empty list, signalling that
        the frontend should fall back to a free-text input.

        Returns ``{"options": [{"label": str, "value": ...}], "has_more": bool}``.
        """
        return {"options": [], "has_more": False}

    def preview_data(self, source_table: str, import_options: dict[str, Any] | None = None,
                     *, purpose: str = "ui") -> dict[str, Any]:
        """Return bounded examples and optional inspection facts, without extra metadata queries.

        File loaders override this to project before scanning. Other loaders keep
        their native fetch semantics; output limits do not bound source I/O.
        """
        options = dict(import_options or {})
        options["size"] = min(max(1, int(options.get("size") or 50)), 5 if purpose == "agent" else 50)
        table = self.fetch_data_as_arrow(source_table, options)
        table = apply_import_projection(table, options)
        result = self.format_preview(table, options, purpose=purpose)
        result["total_row_count"] = getattr(self, "_last_total_rows", None)
        result["inspection"]["row_count_status"] = "exact" if result["total_row_count"] is not None else "unknown"
        return result

    @staticmethod
    def format_preview(table: pa.Table, options: dict[str, Any], *, purpose: str = "ui",
                       columns_omitted: int = 0, schema_source: str = "source") -> dict[str, Any]:
        from data_formulator.datalake.parquet_utils import df_to_safe_records, normalize_dtype_to_app_type

        row_limit = min(max(1, int(options.get("size") or 50)), 5 if purpose == "agent" else 50)
        value_limit = 200 if purpose == "agent" else 1000
        columns_omitted += max(0, table.num_columns - 20)
        table = table.select(table.column_names[:20]).slice(0, row_limit)
        frame = table.to_pandas()
        rows, truncated = bound_preview_rows(df_to_safe_records(frame), value_limit)
        return {
            "columns": [{"name": name, "type": normalize_dtype_to_app_type(str(frame[name].dtype)),
                         "source_type": str(table.schema.field(name).type)} for name in frame.columns],
            "rows": rows, "row_count": len(rows), "total_row_count": None,
            "inspection": {
                "schema_source": schema_source, "row_count_status": "unknown", "sample_status": "loaded",
                "sample_method": "ordered" if options.get("sort_columns") else "source_head",
                "filtered": bool(options.get("source_filters")), "row_limit": row_limit,
                "columns_omitted": columns_omitted, "values_truncated": truncated,
            },
        }

    def get_metadata(self, path: list[str]) -> dict[str, Any]:
        """Get detailed metadata for a single catalog node.

        For a table: inexpensive columns/types and optional row count/sample rows.
        Missing samples are not empty tables; missing counts are not zero.
        Default: finds the node via ``ls`` and returns its metadata dict.
        """
        if not path:
            return {}
        nodes = self.ls(path[:-1], filter=path[-1])
        for n in nodes:
            if n.name == path[-1]:
                return n.metadata or {}
        return {}

    def get_column_types(self, source_table: str) -> dict[str, Any]:
        """Return source-level column type info for a table.

        Returns ``{"columns": [{"name": str, "type": str, "is_dttm": bool}, ...],
        "description": str | None}``.
        The ``type`` is the *original* source type (e.g. ``TIMESTAMP``,
        ``VARCHAR``, ``BOOLEAN``) — not pandas dtype — so the frontend can
        choose the correct filter widget.

        Default: tries ``get_metadata(path)`` where *path* is derived by
        splitting ``source_table`` on ``"."``.  SQL-based loaders that
        already implement ``get_metadata`` with ``information_schema``
        queries get this for free.
        """
        try:
            path = source_table.split(".")
            meta = self.get_metadata(path)
            if meta and "columns" in meta:
                result: dict[str, Any] = {"columns": meta["columns"]}
                if meta.get("description"):
                    result["description"] = meta["description"]
                return result
        except Exception:
            pass
        return {}

    def query_data_as_arrow(self, source_table: str, query: dict[str, Any], limit: int) -> pa.Table:
        """Materialize a structured query without probe preview caps or sampled aggregation."""
        raise NotImplementedError("Aggregate loading is not supported for this connector")

    def query_model(self, source_table: str) -> str:
        """Return ``"semantic"`` for leaves whose columns are dimensions and measures."""
        return "relational"

    def validate_native_query(self, language: str, text: str) -> None:
        """Reject native query text this connector must not run; loaders override per language."""
        raise ValueError("Native queries are not supported by this connector.")

    def check_native_query(self, native: Any) -> None:
        """Require an advertised language, then apply the loader's own validation."""
        if not isinstance(native, Mapping) or not isinstance(native.get("text"), str):
            raise ValueError("Native query must be an object with language and text.")
        language = native.get("language")
        if language not in self.query_capabilities().get("native_query_languages", []):
            raise ValueError("Native query language is not supported by this connector.")
        self.validate_native_query(language, native["text"])

    # -- Agent probing (design 37) ---------------------------------------

    def probe(self, path: list[str], query: dict[str, Any]) -> dict[str, Any]:
        """Run a bounded single-table SPJQ read (design 37 §4.2).

        The ``query`` object supports ``filters`` (source-agnostic ``EQ/NEQ/…``
        vocabulary), ``columns`` (projection), ``group_by``, ``aggregates``
        (``count/count_distinct/sum/avg/min/max``), ``order_by`` and ``limit``.
        Count / distinct / sample / aggregate are all degenerate shapes of this
        one object.

        Native-first: each loader overrides this and runs the probe the way its
        backend does it best, one-lining the shared helpers in
        :mod:`data_formulator.data_loader.probe_utils` — SQL backends call
        ``probe_via_native_sql`` (compile → run on the source engine), file /
        object sources call ``run_probe_on_duckdb`` (read the files into DuckDB),
        and non-SQL backends (Kusto, Mongo) compile their own native query and
        finish with ``shape_probe_payload``. The base class has no generic way to
        do any of these, so it reports probe as unsupported rather than silently
        pulling a local copy and guessing.

        Returns ``{rows, columns, row_count, exact, compiled_note}`` — or
        ``{error}``. ``exact=false`` marks a sampled answer.
        """
        return {"error": "probe is not supported for this source"}

    def _tables_to_catalog_tree(self, tables: list[dict[str, Any]]) -> list[dict]:
        """Build a nested catalog tree from ``list_tables``-style entries."""
        # Every tree builder funnels through here, including the loader
        # overrides of ``list_tables_tree``/``search_catalog`` that never call
        # the base implementations.  Enforcing the ``table_key`` contract in
        # the normalisation step keeps it true for all of them at once.
        self.ensure_table_keys(tables)

        eff = self.effective_hierarchy()
        num_ns = len(eff) - 1  # namespace levels before the leaf

        # Normalise each entry into a (path_segments, original_name, metadata) tuple.
        # If the path has more segments than the effective hierarchy depth,
        # strip leading segments (they correspond to pinned levels the
        # loader included).  If it matches or is shorter, use as-is.
        eff_depth = len(eff)  # expected number of segments (namespace levels + leaf)

        entries: list[tuple[list[str], str, dict | None]] = []
        for t in tables:
            orig_name: str = t["name"]
            meta = t.get("metadata")
            # Propagate table_key into metadata so the frontend can use it
            table_key = t.get("table_key")
            if table_key:
                meta = {**(meta or {}), "table_key": table_key}
            if "path" in t and isinstance(t["path"], list) and t["path"]:
                segments = list(t["path"])
                # Strip leading segments if path is longer than effective hierarchy
                if len(segments) > eff_depth:
                    segments = segments[len(segments) - eff_depth:]
            else:
                # Fallback: split dotted name to fill num_ns namespace levels + leaf
                segments = orig_name.split(".", maxsplit=num_ns) if num_ns > 0 else [orig_name]
            entries.append((segments, orig_name, meta))

        # Build tree by grouping on successive path segments.
        def _build(items: list[tuple[list[str], str, dict | None]], depth: int, prefix: list[str]) -> list[dict]:
            if depth >= num_ns:
                # Leaf level — use last segment as the table name
                result = []
                for segs, orig, meta in items:
                    merged = {**(meta or {}), "_source_name": orig}
                    if "source_metadata_status" not in merged:
                        merged["source_metadata_status"] = infer_source_metadata_status(meta)
                    result.append({
                        "name": segs[-1] if segs else orig,
                        "node_type": "table",
                        "path": prefix + [segs[-1] if segs else orig],
                        "metadata": merged,
                    })
                return result

            # Group by first path segment
            from collections import OrderedDict
            groups: OrderedDict[str, list[tuple[list[str], str, dict | None]]] = OrderedDict()
            ungrouped: list[tuple[list[str], str, dict | None]] = []

            for segs, orig, meta in items:
                if len(segs) > 1:
                    ns = segs[0]
                    rest = segs[1:]
                    groups.setdefault(ns, []).append((rest, orig, meta))
                else:
                    ungrouped.append((segs, orig, meta))

            nodes: list[dict] = []
            for ns, children in groups.items():
                ns_path = prefix + [ns]
                nodes.append({
                    "name": ns,
                    "node_type": "namespace",
                    "path": ns_path,
                    "metadata": None,
                    "children": _build(children, depth + 1, ns_path),
                })
            for segs, orig, meta in ungrouped:
                leaf_name = segs[0] if segs else orig
                merged = {**(meta or {}), "_source_name": orig}
                if "source_metadata_status" not in merged:
                    merged["source_metadata_status"] = infer_source_metadata_status(meta)
                nodes.append({
                    "name": leaf_name,
                    "node_type": "table",
                    "path": prefix + [leaf_name],
                    "metadata": merged,
                })
            return nodes

        tree = _build(entries, 0, [])
        return tree

    def list_tables_tree(self, table_filter: str | None = None) -> dict:
        """Build a nested tree from :meth:`list_tables` results.

        Returns ``{"hierarchy": [...], "effective_hierarchy": [...],
        "tree": [...]}``.  Each table entry keeps the full metadata
        (columns, sample_rows, row_count) from ``list_tables()`` plus
        ``_source_name`` (the original name used for import).

        If a table entry includes an explicit ``path`` list, it is used
        directly to place the table in the tree.  Otherwise the ``name``
        is split on ``"."`` as a fallback.
        """
        tree = self._tables_to_catalog_tree(self.list_tables(table_filter=table_filter))

        return {
            "hierarchy": self.catalog_hierarchy(),
            "effective_hierarchy": self.effective_hierarchy(),
            "tree": tree,
        }

    def search_catalog(self, query: str, limit: int = 100) -> dict:
        """Return lightweight catalog search results as a tree.

        The default implementation reuses ``list_tables(table_filter=...)`` for
        compatibility. Large or special loaders should override this to avoid
        fetching columns, samples, or counts for search-only results.
        """
        text = (query or "").strip()
        if not text:
            return {"tree": [], "truncated": False}

        max_results = max(1, int(limit or 100))
        tables = self.list_tables(table_filter=text)
        truncated = len(tables) > max_results
        return {
            "tree": self._tables_to_catalog_tree(tables[:max_results]),
            "truncated": truncated,
        }

    def sync_catalog_metadata(
        self, table_filter: str | None = None,
    ) -> list[dict[str, Any]]:
        """Full metadata sync for catalog cache.

        Default implementation: returns ``list_tables()`` results as-is.
        SQL-based loaders (PostgreSQL, MySQL, etc.) already include full
        column info from ``information_schema`` in ``list_tables()``, so the
        default is sufficient.

        Override this method only when ``list_tables()`` is intentionally
        lightweight and per-table detail requires additional API calls
        (e.g. Superset).

        Each returned table record **must** contain a ``table_key`` field —
        see :meth:`ensure_table_keys` for the contract.
        """
        tables = self.list_tables(table_filter)
        self.ensure_table_keys(tables)
        for t in tables:
            meta = t.get("metadata")
            if meta and "source_metadata_status" not in meta:
                meta["source_metadata_status"] = SOURCE_METADATA_SYNCED
        return tables

    @staticmethod
    def ensure_table_keys(tables: list[dict[str, Any]]) -> None:
        """Ensure every table record has a ``table_key`` field.

        If a record lacks ``table_key``, falls back to
        ``metadata["_source_name"]`` → ``name``.  Warns on records where
        an explicit key is missing so loader authors notice and fix it.
        """
        for t in tables:
            if t.get("table_key"):
                continue
            meta = t.get("metadata") or {}
            fallback = meta.get("_source_name") or t.get("name", "")
            if fallback:
                t["table_key"] = fallback
            else:
                logger.warning("Table record missing table_key and name: %s", t)

    def test_connection(self) -> bool:
        """Validate the connection is alive.

        Default: tries a lightweight ``list_tables`` call.
        Subclasses should override with something cheaper
        (e.g. ``SELECT 1``).
        """
        try:
            self.list_tables(table_filter="__ping__")
            return True
        except Exception:
            return False

    @staticmethod
    def auth_mode() -> str:
        """Return ``'connection'`` (default) or ``'token'``.

        Legacy interface kept for backward compatibility.
        New loaders should implement :meth:`auth_config` instead.
        """
        return "connection"

    @staticmethod
    def auth_config() -> dict:
        """Declare how this loader authenticates with its target system.

        The :class:`~data_formulator.auth.token_store.TokenStore` reads this
        to determine which credential strategies to attempt.

        Supported modes and required keys:

        ``mode="credentials"`` (default)
            Static username/password via Vault.

        ``mode="sso_exchange"``
            SSO token → target system token, backend-to-backend.
            Required: ``exchange_url``.
            Optional: ``token_url``, ``login_url`` (popup fallback), ``timeout``.

        ``mode="delegated"``
            Popup window → target system login → postMessage back.
            Required: ``login_url``.
            Optional: ``token_url``.

        ``mode="oauth2"``
            Independent OAuth2 flow (different IdP).
            Required: ``authorize_url``, ``token_url``.
            Optional: ``scopes``, ``client_id_env``, ``client_secret_env``.

        Common optional keys:
            ``display_name``: human-readable name.
            ``supports_refresh``: whether refresh_token is available.
        """
        return {"mode": "credentials"}

    @staticmethod
    def rate_limit() -> dict | None:
        """Optional rate-limit hints.  ``None`` = no limit."""
        return None
