"""Shared building blocks for the connector ``probe`` capability (design 37).

A probe is a bounded, single-table SPJQ read (Select–Project–Aggregate, *no
join*) the data-loading agent runs to size a slice and pick real filter values.
Every loader implements its **own** ``probe`` using its backend's native query
API — Postgres/MySQL/MSSQL/BigQuery compile SQL, Kusto compiles KQL, Mongo
builds an aggregation pipeline, file/object sources read the files into DuckDB.

This module holds only the *reusable* pieces so a loader can one-line the common
path instead of reimplementing it:

* :func:`compile_probe_sql` — SPJQ query object → a single SQL SELECT, dialect
  aware (quoting + ``LIMIT``/``TOP``). Shared by every SQL backend **and** the
  DuckDB read-and-compute path.
* :func:`probe_via_native_sql` — the whole SQL-family path in one call: clamp,
  compile, run the loader's native executor, shape the result (exact).
* :func:`run_probe_on_duckdb` — the file/object path: read the source into
  DuckDB and compute there.
* :func:`shape_probe_payload` — turn a result table into the wire payload,
  row-cap aware.

Backends whose native language isn't SQL (Kusto, Mongo) build their own query
with a small local compiler and finish with :func:`shape_probe_payload`.
"""

from __future__ import annotations

import logging
import re
from dataclasses import dataclass
from typing import Any, Callable, TYPE_CHECKING

import pyarrow as pa

if TYPE_CHECKING:
    from data_formulator.data_loader.external_data_loader import ExternalDataLoader

logger = logging.getLogger(__name__)

# --- Memory for file-scan queries -------------------------------------------
# Remote and local file sources run their queries in DuckDB inside the app.
# Each query gets a share of physical memory: half of it, split across the
# concurrent query workers, kept between 512 MB and 4 GB. DF_QUERY_MEMORY_LIMIT_MB
# overrides it. Operators that can spill (sorts, aggregates, joins) use a temp
# directory instead of failing; a result larger than the budget still fails.
_MIN_QUERY_MEMORY_MB = 512
_MAX_QUERY_MEMORY_MB = 4096


def _physical_memory_mb() -> int | None:
    import os
    import sys
    try:
        if sys.platform == "win32":
            import ctypes

            class MemoryStatus(ctypes.Structure):
                _fields_ = [("length", ctypes.c_ulong), ("load", ctypes.c_ulong),
                            ("total_physical", ctypes.c_ulonglong), ("available_physical", ctypes.c_ulonglong),
                            ("total_page_file", ctypes.c_ulonglong), ("available_page_file", ctypes.c_ulonglong),
                            ("total_virtual", ctypes.c_ulonglong), ("available_virtual", ctypes.c_ulonglong),
                            ("available_extended_virtual", ctypes.c_ulonglong)]
            status = MemoryStatus()
            status.length = ctypes.sizeof(MemoryStatus)
            if not ctypes.windll.kernel32.GlobalMemoryStatusEx(ctypes.byref(status)):
                return None
            return int(status.total_physical // (1024 * 1024))
        return int(os.sysconf("SC_PAGE_SIZE") * os.sysconf("SC_PHYS_PAGES") // (1024 * 1024))
    except (AttributeError, OSError, ValueError):
        return None


def query_memory_limit_mb() -> int:
    """The memory budget of one file-scan query, in MB."""
    import os
    override = os.environ.get("DF_QUERY_MEMORY_LIMIT_MB", "").strip()
    if override:
        try:
            return max(64, int(override))
        except ValueError:
            logger.warning("Ignoring invalid DF_QUERY_MEMORY_LIMIT_MB=%r", override)
    total = _physical_memory_mb()
    if not total:
        return _MIN_QUERY_MEMORY_MB
    try:
        workers = max(1, int(os.environ.get("DF_QUERY_MAX_WORKERS", "2")))
    except ValueError:
        workers = 2
    return max(_MIN_QUERY_MEMORY_MB, min(_MAX_QUERY_MEMORY_MB, total // 2 // workers))


def duckdb_query_config() -> dict[str, Any]:
    """DuckDB settings for an in-app file-scan query: its memory budget and a place to spill."""
    import os
    import tempfile
    spill = os.path.join(tempfile.gettempdir(), "data-formulator-query-spill")
    os.makedirs(spill, exist_ok=True)
    return {"memory_limit": f"{query_memory_limit_mb()}MB", "temp_directory": spill}

# --- Row caps (design 37 §4.2) ---------------------------------------------
# Hard cap on rows a single probe returns to the agent. Deliberately small:
# probe results become input tokens on the next turn, so we never dump a large
# table into the model's context. Bulk data goes via the load path, not probe.
PROBE_MAX_ROWS = 500
# Default output rows when a probe omits an explicit limit.
PROBE_DEFAULT_ROWS = 100
# Upper bound on rows the DuckDB read-and-compute path scans from the source.
# For file sources this is set large enough to read the whole file (exact);
# for a thin sample fallback it bounds the sample (approximate).
PROBE_SCAN_ROWS = 100_000

# Aggregate operators the probe vocabulary accepts (design 37 §4.2).
_PROBE_AGG_OPS = frozenset({"count", "count_distinct", "sum", "avg", "min", "max"})

# Source-agnostic filter vocabulary (design 13) → SQL operators. Probe filters
# arrive as ``{column, op, value}`` in this vocabulary; unknown ops are dropped.
_FILTER_OP_TO_SQL = {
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

# Reject identifiers that could carry injection even after quote-doubling.
_DANGEROUS_IDENT_RE = re.compile(r"[;\x00]|--|/\*")


# ---------------------------------------------------------------------------
# SQL dialects
# ---------------------------------------------------------------------------

@dataclass(frozen=True)
class SqlDialect:
    """How a SQL backend differs when compiling a probe.

    ``open_quote``/``close_quote`` bracket an identifier (``"``/``"`` for ANSI,
    ``` `` ```/``` `` ``` for MySQL, ``[``/``]`` for SQL Server). ``limit_style``
    is ``"suffix"`` for ``… LIMIT N`` or ``"top"`` for ``SELECT TOP N …``.
    ``ilike`` is ``"native"`` when the backend has an ``ILIKE`` operator, else
    ``"lower_like"`` to emulate it with ``LOWER(col) LIKE LOWER(val)``.
    ``true_literal``/``false_literal`` spell a boolean (T-SQL has only ``BIT``,
    compared with ``1`` and ``0``).
    ``backslash_escapes`` is set when the backend reads ``\\`` in a string as an
    escape. ``unicode_prefix`` marks a string with non-ASCII text (``N'…'``).
    """

    name: str = "ansi"
    open_quote: str = '"'
    close_quote: str = '"'
    limit_style: str = "suffix"  # "suffix" | "top"
    ilike: str = "native"        # "native" | "lower_like"
    true_literal: str = "TRUE"
    false_literal: str = "FALSE"
    backslash_escapes: bool = False
    unicode_prefix: str = ""


ANSI = SqlDialect(name="ansi")
DUCKDB = SqlDialect(name="duckdb")
POSTGRES = SqlDialect(name="postgres")
MYSQL = SqlDialect(name="mysql", open_quote="`", close_quote="`", ilike="lower_like")
CLICKHOUSE = SqlDialect(name="clickhouse", open_quote="`", close_quote="`")
MSSQL = SqlDialect(
    name="mssql", open_quote="[", close_quote="]",
    limit_style="top", ilike="lower_like", unicode_prefix="N",
    true_literal="1", false_literal="0",
)
BIGQUERY = SqlDialect(
    name="bigquery", open_quote="`", close_quote="`", ilike="lower_like",
    backslash_escapes=True,
)
DATABRICKS = SqlDialect(
    name="databricks", open_quote="`", close_quote="`", backslash_escapes=True,
)
ATHENA = SqlDialect(name="athena", ilike="lower_like")  # Trino: "…" quoting, LIMIT
SNOWFLAKE = SqlDialect(name="snowflake")  # "…" quoting, LIMIT, native ILIKE


# ---------------------------------------------------------------------------
# Small shared helpers
# ---------------------------------------------------------------------------

def clamp_probe_limit(limit: Any) -> int:
    """Clamp a probe ``limit`` into ``[1, PROBE_MAX_ROWS]`` with a default."""
    try:
        n = int(limit)
    except (TypeError, ValueError):
        n = PROBE_DEFAULT_ROWS
    if n <= 0:
        n = PROBE_DEFAULT_ROWS
    return min(n, PROBE_MAX_ROWS)


def quote_ident(name: str, dialect: SqlDialect = ANSI) -> str:
    """Quote a SQL identifier for ``dialect``, escaping the close-quote char.

    Works for symmetric quotes (``"col"`` → ``"col"``, embedded ``"`` doubled)
    and bracket quoting (``[col]``, embedded ``]`` doubled). Rejects names with
    semicolons, null bytes, or SQL comment sequences.
    """
    if not name or _DANGEROUS_IDENT_RE.search(name):
        raise ValueError(f"Invalid identifier: {name!r}")
    escaped = name.replace(dialect.close_quote, dialect.close_quote * 2)
    return f"{dialect.open_quote}{escaped}{dialect.close_quote}"


def probe_filters_to_source_filters(
    filters: list[dict[str, Any]] | None,
) -> list[dict[str, Any]]:
    """Normalise probe ``filters`` (``{column, op, value}``) into the
    ``source_filters`` shape (``{column, operator, value}``) understood by
    loader ``fetch_data_as_arrow`` implementations. Unknown ops are dropped.
    """
    out: list[dict[str, Any]] = []
    for f in filters or []:
        if not isinstance(f, dict):
            continue
        col = f.get("column")
        op = (f.get("op") or f.get("operator") or "").upper().strip()
        if not col or op not in _FILTER_OP_TO_SQL:
            continue
        out.append({"column": col, "operator": op, "value": f.get("value")})
    return out


def _quote_text(text: str, dialect: SqlDialect) -> str:
    """Quote ``text`` as a SQL string, escaped the way ``dialect`` reads it."""
    text = text.replace("\x00", "")
    if dialect.backslash_escapes:
        # A backslash backend (e.g. BigQuery) rejects a raw line break inside a
        # single-quoted literal, so escape the backslash and quote, then the
        # line breaks and tab, leaving a valid one-line literal.
        text = (
            text.replace("\\", "\\\\")
            .replace("'", "\\'")
            .replace("\n", "\\n")
            .replace("\r", "\\r")
            .replace("\t", "\\t")
        )
        return f"'{text}'"
    prefix = "" if text.isascii() else dialect.unicode_prefix
    text = text.replace("'", "''")
    return f"{prefix}'{text}'"


def _lit(v: Any, dialect: SqlDialect) -> str:
    """Escape a value as a SQL literal (single-quoted, injection-safe)."""
    if v is None:
        return "NULL"
    if isinstance(v, bool):
        return dialect.true_literal if v else dialect.false_literal
    if isinstance(v, (int, float)):
        return str(v)
    return _quote_text(str(v), dialect)


def _contains_lit(v: Any, dialect: SqlDialect) -> str:
    """Escape a value as a ``%value%`` LIKE literal."""
    return _quote_text(f"%{v}%", dialect)


def _compile_where(filters: list[dict[str, Any]], dialect: SqlDialect,
                   string_columns: tuple[str, ...] = (), *, strict: bool = False) -> str:
    """Compile probe ``filters`` into a dialect-aware ``WHERE`` clause.

    Probes skip filters they cannot compile. ``strict`` (durable loads) raises
    instead, so a dropped filter can never widen a result that claims a scope.
    """
    def skip(reason: str) -> None:
        if strict:
            raise ValueError(reason)

    parts: list[str] = []
    for f in filters or []:
        if not isinstance(f, dict):
            skip("each filter must be an object")
            continue
        col = f.get("column")
        op = _FILTER_OP_TO_SQL.get((f.get("op") or "").upper().strip())
        if not col or op is None:
            skip(f"unsupported filter: {f!r}")
            continue
        try:
            qcol = quote_ident(str(col), dialect)
        except ValueError:
            if strict:
                raise
            continue
        val = f.get("value")

        if op in ("IS NULL", "IS NOT NULL"):
            parts.append(f"{qcol} {op}")
        elif op in ("IN", "NOT IN"):
            vals = val if isinstance(val, (list, tuple)) else [val]
            if not vals:
                skip(f"{op} filter on {col!r} requires at least one value")
                continue
            parts.append(f"{qcol} {op} ({', '.join(_lit(v, dialect) for v in vals)})")
            if (dialect == DUCKDB and op == "IN" and col in string_columns
                    and len(vals) > 1 and all(isinstance(value, str) for value in vals)):
                parts.append(f"list_contains([{', '.join(_lit(value, dialect) for value in vals)}], {qcol})")
        elif op == "BETWEEN":
            if isinstance(val, (list, tuple)) and len(val) == 2:
                parts.append(f"{qcol} BETWEEN {_lit(val[0], dialect)} AND {_lit(val[1], dialect)}")
            else:
                skip(f"BETWEEN filter on {col!r} requires a [low, high] value")
        elif op == "ILIKE" and dialect.ilike == "lower_like":
            parts.append(f"LOWER({qcol}) LIKE LOWER({_contains_lit(val, dialect)})")
        elif op == "ILIKE" and dialect == DUCKDB:
            # DuckDB has no ILIKE for dates or numbers; a text match there means their text form.
            parts.append(f"CAST({qcol} AS VARCHAR) ILIKE {_contains_lit(val, dialect)}")
        elif op == "ILIKE":
            parts.append(f"{qcol} ILIKE {_contains_lit(val, dialect)}")
        else:
            parts.append(f"{qcol} {op} {_lit(val, dialect)}")

    if not parts:
        return ""
    return "WHERE " + " AND ".join(parts)


# ---------------------------------------------------------------------------
# SQL compiler (shared by every SQL backend and the DuckDB path)
# ---------------------------------------------------------------------------

def preview_file(register_source: Callable, source: str, import_options: dict[str, Any] | None = None,
                 *, purpose: str = "ui") -> dict[str, Any]:
    import duckdb
    from data_formulator.data_loader.external_data_loader import ExternalDataLoader

    options = dict(import_options or {})
    options["size"] = min(max(1, int(options.get("size") or 50)), 5 if purpose == "agent" else 50)
    query = query_from_import_options(options)
    with duckdb.connect(config=duckdb_query_config()) as connection:
        relation = register_source(connection, source, preview=True)
        available_columns = relation.columns
        selected = query["columns"] or available_columns
        query["columns"] = selected[:20]
        sql = compile_probe_sql(query, options["size"], dialect=DUCKDB)
        table = connection.sql(sql).to_arrow_table()
    result = ExternalDataLoader.format_preview(
        table, options, purpose=purpose, columns_omitted=max(0, len(selected) - 20),
        schema_source="footer" if source.lower().endswith(".parquet") else "inferred",
    )
    result["inspection"]["schema_complete"] = source.lower().endswith(".parquet")
    result["inspection"]["may_scan_full_source"] = bool(options.get("source_filters") or options.get("sort_columns"))
    return result


def register_file_scan(connection, source: str, *, preview: bool = False):
    from glob import escape
    import duckdb

    extension = source.lower().rsplit(".", 1)[-1]
    path = escape(source)
    if extension == "parquet":
        relation = connection.read_parquet(path, hive_partitioning=False)
    elif extension in ("csv", "tsv"):
        delimiter = "\t" if extension == "tsv" else ","
        encoding = "utf-8"
        local_source = "://" not in source
        if local_source:
            with open(source, "rb") as source_file:
                prefix = source_file.read(4)
            if prefix.startswith((b"\xff\xfe", b"\xfe\xff")):
                encoding = "utf-16"
        if encoding == "utf-8":
            try:
                relation = connection.read_csv(
                    path, header=True, sep=delimiter, hive_partitioning=False,
                    **({"sample_size": 2048} if preview else {}),
                )
            except duckdb.InvalidInputException as error:
                if not local_source or "not utf-8 encoded" not in str(error):
                    raise
                encoding = "cp1252"
        if encoding != "utf-8":
            import pyarrow.csv as arrow_csv

            reader = arrow_csv.open_csv(source, read_options=arrow_csv.ReadOptions(encoding=encoding),
                                        parse_options=arrow_csv.ParseOptions(delimiter=delimiter, newlines_in_values=True))
            relation = connection.from_arrow(reader)
    elif extension in ("json", "jsonl"):
        relation = connection.read_json(
            path, format="newline_delimited" if extension == "jsonl" else "auto",
            records="true", hive_partitioning=False,
            **({"sample_size": 256} if preview else {}),
        )
    else:
        raise ValueError(f"Unsupported file type: {source}")
    relation.create_view("t")
    return relation


def query_from_import_options(options: dict[str, Any]) -> dict[str, Any]:
    source_filters = options.get("source_filters") or []
    normalized = probe_filters_to_source_filters(source_filters)
    if len(normalized) != len(source_filters):
        raise ValueError("Unsupported source filter operator")
    return {
        "columns": options.get("columns") or [],
        "filters": [{"column": item["column"], "op": item["operator"], "value": item.get("value")}
                    for item in normalized],
        "order_by": [{"column": column, "dir": options.get("sort_order", "asc")}
                     for column in options.get("sort_columns") or []],
    }


def source_filters_where(options: dict[str, Any], dialect: SqlDialect) -> str:
    """Compile an import's ``source_filters`` into a ``WHERE`` clause, or ``""``.

    Raises ``ValueError`` on a filter it cannot compile, so an import never
    loads more rows than its filters allow.
    """
    return _compile_where(query_from_import_options(options)["filters"], dialect, strict=True)


def compile_probe_sql(
    query: dict[str, Any],
    out_limit: int,
    *,
    relation: str = "t",
    dialect: SqlDialect = ANSI,
    string_columns: tuple[str, ...] = (),
    strict: bool = False,
) -> str:
    """Compile a probe SPJQ ``query`` (design 37 §4.2) into a single SELECT.

    ``relation`` is the already-qualified/quoted table expression (or a DuckDB
    ``read_parquet(...)`` scan). Only bare columns and a fixed set of aggregate
    ops are emitted — never raw expressions. Filters are always applied here so
    the result is correct regardless of what a loader pushed down. Raises
    ``ValueError`` on an invalid aggregate op. ``strict`` also raises on any
    filter or ordering it cannot compile (see :func:`_compile_where`).

    ``string_columns`` supplies verified VARCHAR fields for an additional exact
    DuckDB membership predicate. Keep IN for statistics pruning; list_contains
    also filters inside Parquet scans where IN alone may be only optional.
    """
    columns = query.get("columns") or []
    group_by = query.get("group_by") or []
    aggregates = query.get("aggregates") or []
    order_by = query.get("order_by") or []
    filters = query.get("filters") or []

    def q(name: Any) -> str:
        return quote_ident(str(name), dialect)

    select_parts: list[str] = [q(g) for g in group_by]

    for agg in aggregates:
        if not isinstance(agg, dict):
            continue
        op = (agg.get("op") or "").lower().strip()
        if op not in _PROBE_AGG_OPS:
            raise ValueError(f"unsupported aggregate op: {op!r}")
        col = agg.get("column")
        alias = agg.get("as") or (f"{op}_{col}" if col else op)
        qalias = q(alias)
        if op == "count" and not col:
            expr = "count(*)"
        elif op == "count_distinct":
            if not col:
                raise ValueError("count_distinct requires a column")
            expr = f"count(DISTINCT {q(col)})"
        elif op == "count":
            expr = f"count({q(col)})"
        else:
            if not col:
                raise ValueError(f"aggregate {op} requires a column")
            expr = f"{op}({q(col)})"
        select_parts.append(f"{expr} AS {qalias}")

    if not select_parts:
        select_parts = [q(c) for c in columns] if columns else ["*"]

    select_list = ", ".join(select_parts)
    if dialect.limit_style == "top":
        sql = f"SELECT TOP {int(out_limit)} {select_list} FROM {relation}"
    else:
        sql = f"SELECT {select_list} FROM {relation}"

    where = _compile_where(filters, dialect, string_columns, strict=strict)
    if where:
        sql += f" {where}"

    if group_by:
        sql += " GROUP BY " + ", ".join(q(g) for g in group_by)

    order_parts: list[str] = []
    for o in order_by:
        if not isinstance(o, dict) or not o.get("column"):
            if strict:
                raise ValueError(f"unsupported order_by entry: {o!r}")
            continue
        col = o["column"]
        direction = "DESC" if str(o.get("dir", "")).lower() == "desc" else "ASC"
        order_parts.append(f"{q(col)} {direction}")
    if order_parts:
        sql += " ORDER BY " + ", ".join(order_parts)

    if dialect.limit_style != "top":
        sql += f" LIMIT {int(out_limit)}"
    return sql


# ---------------------------------------------------------------------------
# Result shaping
# ---------------------------------------------------------------------------

def shape_probe_payload(
    result: pa.Table,
    out_limit: int,
    *,
    exact: bool,
    extra_note: str | None = None,
) -> dict[str, Any]:
    """Shape a probe result table into the wire payload (row-cap aware)."""
    rows = result.to_pylist()
    note_bits: list[str] = []
    if extra_note:
        note_bits.append(extra_note)
    if len(rows) >= out_limit:
        note_bits.append(f"output capped at {out_limit} rows")
    return {
        "rows": rows,
        "columns": list(result.column_names),
        "row_count": len(rows),
        "exact": exact,
        "compiled_note": "; ".join(note_bits) or None,
    }


# ---------------------------------------------------------------------------
# One-line shared paths
# ---------------------------------------------------------------------------

def probe_via_native_sql(
    query: dict[str, Any],
    *,
    relation: str,
    dialect: SqlDialect,
    execute: Callable[[str], pa.Table],
) -> dict[str, Any]:
    """Run a probe by compiling to SQL and executing on the source engine.

    ``relation`` is the already-qualified/quoted table expression, ``execute``
    runs a SQL string against the loader's native connection and returns Arrow.
    The source does the filtering/grouping/aggregation over the whole table, so
    the result is exact. Returns the wire payload or ``{error}``.
    """
    q = query or {}
    out_limit = clamp_probe_limit(q.get("limit"))
    try:
        sql = compile_probe_sql(q, out_limit, relation=relation, dialect=dialect)
    except ValueError as exc:
        return {"error": f"invalid probe query: {exc}"}
    try:
        result = execute(sql)
    except Exception as exc:
        logger.debug("probe sql failed: %s", sql, exc_info=True)
        return {"error": f"probe failed: {exc}"}
    return shape_probe_payload(result, out_limit, exact=True)


def query_via_native_sql(
    query: dict[str, Any],
    limit: int,
    *,
    relation: str,
    dialect: SqlDialect,
    execute: Callable[[str], pa.Table],
) -> pa.Table:
    """Run a durable structured load (filter/group/aggregate) on a SQL source.

    The loader-side half of ``query_data_as_arrow`` for SQL backends: the same
    compiler as probes, but ``limit`` is the caller's (the executor passes one
    row past its cap to detect overflow) and every filter must compile. Only
    the structured vocabulary is accepted; raw native SQL is never executed.
    """
    q = query or {}
    if q.get("native") is not None:
        raise ValueError("Native query text is not supported by this connector.")
    if isinstance(limit, bool) or not isinstance(limit, int) or limit < 1:
        raise ValueError("Structured query limit must be a positive integer.")
    sql = compile_probe_sql(q, limit, relation=relation, dialect=dialect, strict=True)
    logger.info("Executing structured %s query against %s", dialect.name, relation)
    return execute(sql)


def run_probe_on_duckdb(
    loader: "ExternalDataLoader",
    path: list[str],
    query: dict[str, Any],
    *,
    source_table: str | None = None,
    scan_size: int = PROBE_SCAN_ROWS,
) -> dict[str, Any]:
    """Read the source data into DuckDB and compute the probe there.

    The native operation for a file/object source *is* reading the file, so this
    fetches up to ``scan_size`` rows via ``loader.fetch_data_as_arrow`` (pushing
    filters down when the loader supports them), registers the Arrow table in
    DuckDB and runs the compiled SPJQ. For file sources ``scan_size`` is large
    enough to read the whole file (exact); as a thin sample fallback it bounds
    the sample (``exact=false`` when the cap is hit). Correctness never depends
    on filter pushdown: the WHERE is always re-applied in DuckDB.

    ``source_table`` overrides the identifier passed to ``fetch_data_as_arrow``
    when a loader joins its ``path`` differently than dotted segments.
    """
    import duckdb

    if not path:
        return {"error": "probe requires a non-empty table path"}
    q = query or {}
    if source_table is None:
        source_table = ".".join(str(p) for p in path if p not in (None, ""))
    out_limit = clamp_probe_limit(q.get("limit"))

    import_options: dict[str, Any] = {"size": scan_size}
    src_filters = probe_filters_to_source_filters(q.get("filters"))
    if src_filters:
        import_options["source_filters"] = src_filters

    try:
        arrow = loader.fetch_data_as_arrow(source_table, import_options)
    except Exception as exc:
        logger.debug("probe fetch failed for %s", source_table, exc_info=True)
        return {"error": f"probe fetch failed: {exc}"}

    scanned = arrow.num_rows
    capped = scanned >= scan_size

    try:
        sql = compile_probe_sql(q, out_limit, relation="t", dialect=DUCKDB)
    except ValueError as exc:
        return {"error": f"invalid probe query: {exc}"}

    try:
        con = duckdb.connect()
        try:
            con.register("t", arrow)
            result = con.sql(sql).to_arrow_table()
        finally:
            con.close()
    except Exception as exc:
        logger.debug("probe compute failed: %s", sql, exc_info=True)
        return {"error": f"probe compute failed: {exc}"}

    note = None
    if capped:
        note = (
            f"scanned first {scanned} source rows only; "
            "result computed over that sample (approximate)"
        )
    return shape_probe_payload(result, out_limit, exact=not capped, extra_note=note)
