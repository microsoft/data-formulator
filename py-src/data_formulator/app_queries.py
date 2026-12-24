"""Data queries from dashboard apps (design-docs/59).

Apps run untrusted, agent-written code in a sandboxed frame. The host forwards
two kinds of query here, after checking them against the app's manifest:

- ``run_app_sql``: read-only DuckDB SQL over the app's declared workspace tables.
  The statement is validated (one SELECT; only declared tables and the query's
  own CTEs; no table functions) and run on a locked connection that can read
  only those tables' parquet files.
- ``run_app_source_query``: a live, bounded query against a connected source,
  in the data-loading query shape (structured fields or native text the
  connector accepts).
"""

from __future__ import annotations

import json
import threading
from typing import Any

import duckdb

from data_formulator.datalake.parquet_utils import df_to_safe_records


def _app_records(frame) -> list[dict[str, Any]]:
    """Rows for an app. A date column (every value at midnight, as DuckDB's DATE arrives in pandas) is written
    as "YYYY-MM-DD" rather than a midnight timestamp, so charts and labels read it as the date it is."""
    dated = frame.copy(deep=False)
    for column in dated.select_dtypes(include=["datetime", "datetimetz"]).columns:
        values = dated[column]
        present = values.dropna()
        if len(present) and (present == present.dt.normalize()).all():
            dated[column] = values.dt.strftime("%Y-%m-%d").where(values.notna(), None)
    return df_to_safe_records(dated)

DEFAULT_ROWS = 5_000
MAX_ROWS = 50_000
MAX_PARAMS = 100
MAX_SQL_CHARS = 20_000
QUERY_TIMEOUT_SECONDS = 60


def _row_limit(limit: Any) -> int:
    if limit is None:
        return DEFAULT_ROWS
    if isinstance(limit, bool) or not isinstance(limit, int) or not 1 <= limit <= MAX_ROWS:
        raise ValueError(f"limit must be an integer from 1 to {MAX_ROWS}")
    return limit


def _walk(node: Any, visit) -> None:
    if isinstance(node, dict):
        visit(node)
        for value in node.values():
            _walk(value, visit)
    elif isinstance(node, list):
        for value in node:
            _walk(value, visit)


def validate_app_sql(sql: Any, tables: list[str]) -> str:
    """Check app SQL reads only the declared tables; return it without a trailing semicolon."""
    return _check_app_sql(sql, tables)[0]


def _check_app_sql(sql: Any, tables: list[str]) -> tuple[str, set[str], list[str]]:
    """``validate_app_sql``, plus the declared tables (lower-cased) the statement reads and its
    filterable columns (``filterable_columns``)."""
    if not isinstance(sql, str) or not sql.strip():
        raise ValueError("sql must be a non-empty SELECT statement")
    if len(sql) > MAX_SQL_CHARS:
        raise ValueError(f"sql must be at most {MAX_SQL_CHARS:,} characters")
    try:
        statements = duckdb.extract_statements(sql)
    except duckdb.Error as error:
        raise ValueError(f"SQL syntax error: {error}") from error
    if len(statements) != 1 or statements[0].type != duckdb.StatementType.SELECT:
        raise ValueError("Apps can run exactly one SELECT statement")
    serialized = duckdb.connect(":memory:").execute("SELECT json_serialize_sql(?)", [sql]).fetchone()[0]
    tree = json.loads(serialized)
    if tree.get("error"):
        raise ValueError(f"SQL could not be checked: {tree.get('error_message', 'unknown error')}")

    ctes: set[str] = set()
    references: list[dict[str, Any]] = []
    functions: list[str] = []

    def visit(node: dict[str, Any]) -> None:
        if isinstance(node.get("cte_map"), dict):
            ctes.update(str(entry.get("key", "")).lower() for entry in node["cte_map"].get("map", []))
        if node.get("type") == "BASE_TABLE":
            references.append(node)
        elif node.get("type") == "TABLE_FUNCTION":
            function = node.get("function") or {}
            functions.append(str(function.get("function_name") or "table function"))

    _walk(tree, visit)
    if functions:
        names = sorted(set(functions))
        hint = "; to split a list column, use unnest(...) in the SELECT list instead" if "unnest" in names else ""
        raise ValueError(f"Apps cannot call table functions ({', '.join(names)}) in FROM; query the declared tables by name{hint}")
    declared = {name.lower() for name in tables}
    read: set[str] = set()
    for reference in references:
        name = str(reference.get("table_name", ""))
        if reference.get("catalog_name") or reference.get("schema_name"):
            raise ValueError(f"Refer to tables by name only, not {reference.get('schema_name')}.{name}")
        if name.lower() not in declared and name.lower() not in ctes:
            raise ValueError(f"Table {name!r} is not declared in the app manifest. Declared: {', '.join(tables) or 'none'}")
        if name.lower() in declared:
            read.add(name.lower())
    return sql.strip().rstrip(";").strip(), read, filterable_columns(tree)


_AGGREGATES: set[str] | None = None


def _aggregate_names() -> set[str]:
    global _AGGREGATES
    if _AGGREGATES is None:
        rows = duckdb.connect(":memory:").execute(
            "SELECT DISTINCT lower(function_name) FROM duckdb_functions() WHERE function_type = 'aggregate'").fetchall()
        _AGGREGATES = {row[0] for row in rows}
    return _AGGREGATES


def filterable_columns(tree: dict[str, Any]) -> list[str]:
    """Output columns a filter can narrow after the query as well as before it (design-docs/81).

    Keeping the result rows whose column ``c`` is in a set gives the same rows as running the query on
    the table narrowed the same way, when ``c`` passes a table column through unchanged and the query
    neither ranks, limits, nor looks across rows: one table, no LIMIT, window function, subquery, QUALIFY,
    CTE, grouping sets, or sample, and with aggregates only per group of which ``c`` is a key. A linked chart
    then follows a clause on ``c`` in place, as a Flint update, instead of querying again. Conservative:
    anything else has none.
    """
    statements = tree.get("statements") or []
    node = statements[0].get("node") if len(statements) == 1 else None
    if not isinstance(node, dict) or node.get("type") != "SELECT_NODE":
        return []
    if (node.get("cte_map") or {}).get("map") or node.get("qualify") or node.get("sample"):
        return []
    if any(modifier.get("type") in ("LIMIT_MODIFIER", "LIMIT_PERCENT_MODIFIER") for modifier in node.get("modifiers") or []):
        return []
    source = node.get("from_table") or {}
    if source.get("type") != "BASE_TABLE" or len(node.get("group_sets") or []) > 1:
        return []
    found = {"window": False, "aggregate": False}
    aggregates = _aggregate_names()

    def visit(item: dict[str, Any]) -> None:
        # A subquery reads the table again, narrowed too when the filter runs before the query.
        if item.get("class") in ("WINDOW", "SUBQUERY"):
            found["window"] = True
        elif item.get("class") == "FUNCTION" and str(item.get("function_name", "")).lower() in aggregates:
            found["aggregate"] = True

    select = node.get("select_list") or []
    _walk([select, node.get("having"), node.get("where_clause")], visit)
    if found["window"]:
        return []
    groups = node.get("group_expressions") or []
    if found["aggregate"] and not groups:
        return []
    names = {"", str(source.get("alias") or ""), str(source.get("table_name") or "")}

    def passed_through(item: Any) -> str | None:
        """The table column an output item is, unchanged (a column reference), if it is one."""
        if not isinstance(item, dict) or item.get("class") != "COLUMN_REF":
            return None
        path = item.get("column_names") or []
        if len(path) == 1 or (len(path) == 2 and path[0] in names):
            return str(path[-1])
        return None

    grouped: set[str] = set()
    for group in groups:
        position = _integer_constant(group)
        if position is not None:
            index = position - 1
            column = passed_through(select[index]) if 0 <= index < len(select) else None
        else:
            column = passed_through(group)
        if column:
            grouped.add(column)
    columns = []
    for item in select:
        column = passed_through(item)
        output = str(item.get("alias") or column or "") if isinstance(item, dict) else ""
        if column and output == column and (not groups or column in grouped):
            columns.append(column)
    return columns


def _integer_constant(node: Any) -> int | None:
    """An integer literal's value (GROUP BY 1), as DuckDB 2.x serializes it ({"literal": {"kind", "text"}})."""
    if not isinstance(node, dict) or node.get("class") != "CONSTANT":
        return None
    literal = node.get("literal") or {}
    text = str(literal.get("text", ""))
    return int(text) if literal.get("kind") == "INTEGER" and text.lstrip("-").isdigit() else None


def _scalar_params(params: Any) -> list[Any]:
    if params is None:
        return []
    if not isinstance(params, list) or len(params) > MAX_PARAMS:
        raise ValueError(f"params must be a list of at most {MAX_PARAMS} values")
    for value in params:
        if value is not None and not isinstance(value, (str, int, float, bool)):
            raise ValueError("params must be strings, numbers, booleans, or null")
    return params


def run_app_sql(
    workspace: Any, tables: Any, sql: Any, params: Any = None, limit: Any = None, selection: Any = None,
) -> dict[str, Any]:
    """Run validated app SQL over the declared workspace tables; return rows and truncation.

    ``selection`` (filters in the sample-table vocabulary: ``in`` / ``range``) is the app's linked
    selection: each declared table is seen through it, narrowed by the clauses on columns it has, so the
    app's SQL follows the selection without naming it. ``unlinked_fields`` lists the selection's fields
    that no table the statement reads has.
    """
    from data_formulator.data_loader.probe_utils import query_memory_limit_mb
    from data_formulator.routes.tables import _build_filter_where_duckdb, _column_type_map

    if not isinstance(tables, list) or not tables or not all(isinstance(name, str) and name for name in tables):
        raise ValueError("tables must list the app's declared workspace tables")
    statement, read, filterable = _check_app_sql(sql, tables)
    values = _scalar_params(params)
    rows = _row_limit(limit)
    clauses = _selection_clauses(selection)
    files = {name: workspace.local_parquet_file(name) for name in dict.fromkeys(tables)}

    connection = duckdb.connect(":memory:")
    timer = threading.Timer(QUERY_TIMEOUT_SECONDS, connection.interrupt)
    linked: set[str] = set()
    try:
        connection.execute(f"SET memory_limit = '{query_memory_limit_mb()}MB'")
        connection.execute("SET threads = 2")
        connection.execute("SET allowed_paths = ?", [[str(path) for path in files.values()]])
        connection.execute("SET enable_external_access = false")
        connection.execute("SET lock_configuration = true")
        for name, path in files.items():
            quoted_name = '"' + name.replace('"', '""') + '"'
            quoted_path = str(path).replace("'", "''")
            source = f"read_parquet('{quoted_path}')"
            where = ""
            if clauses:
                schema = connection.execute(f"DESCRIBE SELECT * FROM {source}").fetchall()
                columns = [str(column[0]) for column in schema]
                where = _build_filter_where_duckdb(
                    clauses, columns, _column_type_map([{"name": column[0], "type": column[1]} for column in schema]),
                )
                if name.lower() in read:
                    linked.update(clause["field"] for clause in clauses if clause["field"] in columns)
            connection.execute(f"CREATE VIEW {quoted_name} AS SELECT * FROM {source}{where}")
        timer.start()
        try:
            frame = connection.execute(f"SELECT * FROM ({statement}) AS app_query LIMIT {rows + 1}", values).fetchdf()
        except duckdb.InterruptException as error:
            raise ValueError(f"The query took longer than {QUERY_TIMEOUT_SECONDS} seconds; narrow or aggregate it") from error
        except duckdb.Error as error:
            raise ValueError(str(error).split("\n")[0]) from error
    finally:
        timer.cancel()
        connection.close()
    truncated = len(frame) > rows
    frame = frame.head(rows)
    result = {"rows": _app_records(frame), "columns": list(frame.columns), "truncated": truncated}
    unlinked = sorted({clause["field"] for clause in clauses} - linked)
    if unlinked:
        result["unlinked_fields"] = unlinked
    if filterable:
        result["filterable_columns"] = filterable
    return result


MAX_SELECTION_CLAUSES = 50


def _selection_clauses(selection: Any) -> list[dict[str, Any]]:
    """An app's selection as filters (``in`` / ``range`` on a field); anything else is an app bug."""
    if selection is None:
        return []
    if not isinstance(selection, list) or len(selection) > MAX_SELECTION_CLAUSES:
        raise ValueError(f"selection must be a list of at most {MAX_SELECTION_CLAUSES} filters")
    clauses = []
    for clause in selection:
        if not isinstance(clause, dict) or not isinstance(clause.get("field"), str) or not clause["field"] \
                or clause.get("op") not in ("in", "range"):
            raise ValueError('Each selection filter needs a field and an op of "in" or "range"')
        clauses.append(clause)
    return clauses


def run_app_source_query(workspace: Any, connector_id: Any, table_key: Any, query: Any, limit: Any = None) -> dict[str, Any]:
    """Run a bounded live query against a connected source; return rows and truncation."""
    import pyarrow as pa

    from data_formulator.data_connector import resolve_live_loader
    from data_formulator.data_loader.external_data_loader import apply_import_projection
    from data_formulator.data_loader.query_runtime import execute_source_query
    from data_formulator.data_operations.discovery import DataDiscoveryService
    from data_formulator.data_operations.models import LoadQuery

    if not isinstance(connector_id, str) or not connector_id or not isinstance(table_key, str) or not table_key:
        raise ValueError("A source query needs the connected source and table")
    if query is not None and not isinstance(query, dict):
        raise ValueError("query must be an object")
    parsed = LoadQuery.from_dict(query or {})
    rows = _row_limit(parsed.limit if parsed.limit is not None else limit)
    resolved = DataDiscoveryService(workspace).resolve_load_table(connector_id, table_key)
    if resolved is None:
        raise ValueError(f"Table {table_key!r} is not in the catalog of source {connector_id!r}")
    loader = resolve_live_loader(connector_id)
    source_table = resolved["source_table"]
    semantic = loader.query_model(source_table) == "semantic"
    if parsed.native is not None:
        loader.check_native_query(parsed.native)
    if parsed.group_by or parsed.aggregates or parsed.native is not None or semantic:
        table = execute_source_query(loader, "query_data_as_arrow", source_table=source_table,
                                     query=parsed.to_dict(), limit=rows + 1)
    else:
        options: dict[str, Any] = {"size": rows + 1}
        if parsed.filters:
            options["source_filters"] = [item.to_dict() for item in parsed.filters]
        if parsed.columns:
            options["columns"] = list(parsed.columns)
        if parsed.order_by:
            options["sort_columns"] = [item.column for item in parsed.order_by]
            options["sort_order"] = parsed.order_by[0].direction
        table = apply_import_projection(execute_source_query(
            loader, "fetch_data_as_arrow", source_table=source_table, import_options=options), options)
    if not isinstance(table, pa.Table):
        raise TypeError("Connector query must return a table")
    truncated = table.num_rows > rows
    frame = table.slice(0, rows).to_pandas()
    return {"rows": _app_records(frame), "columns": list(frame.columns), "truncated": truncated}
