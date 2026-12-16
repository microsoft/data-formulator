import json
import logging
import threading
from typing import Any, Callable

import pyarrow as pa
import pymysql

from data_formulator.data_loader.external_data_loader import (
    CatalogNode,
    ExternalDataLoader,
    MAX_IMPORT_ROWS,
    build_source_filter_where_clause_inline,
    build_where_clause_inline,
    _esc_id,
    _esc_str,
)
from data_formulator.data_loader import probe_utils
from data_formulator.datalake.parquet_utils import df_to_safe_records

logger = logging.getLogger(__name__)


class MySQLDataLoader(ExternalDataLoader):
    DISPLAY_NAME = "MySQL"
    DESCRIPTION = "Connect to a MySQL database server to query tables with SQL."

    @staticmethod
    def list_params() -> list[dict[str, Any]]:
        params_list = [
            {"name": "user", "type": "string", "required": True, "default": "root", "tier": "auth", "description": "MySQL username"}, 
            {"name": "password", "type": "string", "required": False, "default": "", "sensitive": True, "tier": "auth", "description": "leave blank for no password"}, 
            {"name": "host", "type": "string", "required": True, "default": "localhost", "tier": "connection", "description": "server address"}, 
            {"name": "port", "type": "int", "required": False, "default": 3306, "tier": "connection", "advanced": True, "description": "server port"},
            {"name": "database", "type": "string", "required": False, "default": "", "tier": "filter", "description": "Database name (leave empty to browse all databases)"}
        ]
        return params_list

    @classmethod
    def auth_paths(cls) -> list[dict[str, Any]]:
        return [{
            "id": "password",
            "label": "Username and password",
            "description": "Connect with a MySQL user. Password may be blank.",
            "fields": ["user", "password"],
            "required_fields": ["user"],
            "kind": "credentials",
            "default": True,
        }]

    AUTH_GUIDE = "mysql.md"
    QUERY_EXECUTION = "server_query"

    def __init__(self, params: dict[str, Any]):
        self.params = params

        self.host = self.params.get("host", "")
        self.user = self.params.get("user", "")
        self.password = self.params.get("password", "")
        self.database = self.params.get("database", "")

        if not self.host:
            raise ValueError("MySQL host is required")
        if not self.user:
            raise ValueError("MySQL user is required")

        port = self.params.get("port", "")
        if isinstance(port, str):
            self.port = int(port) if port else 3306
        elif not port:
            self.port = 3306
        else:
            self.port = int(port)
        
        # Build pymysql connection
        # Use 127.0.0.1 when host is localhost to force IPv4 TCP and avoid IPv6 ::1 connection issues.
        host_for_conn = "127.0.0.1" if (self.host or "").strip().lower() == "localhost" else self.host
        
        self._sanitized_url = f"mysql://{self.user}:***@{self.host}:{self.port}/{self.database or '(all)'}"
        
        # Connect — database is optional (can be None for server-level browsing)
        connect_kwargs: dict[str, Any] = {
            "host": host_for_conn,
            "user": self.user,
            "password": self.password or "",
            "port": self.port,
        }
        if self.database:
            connect_kwargs["database"] = self.database
        
        try:
            self._conn = pymysql.connect(**connect_kwargs)
        except Exception as e:
            logger.error(f"Failed to connect to MySQL ({self._sanitized_url}): {e}")
            raise ValueError(f"Failed to connect to MySQL on host '{self.host}': {e}") from e
        self._connect_kwargs = connect_kwargs
        self._lock = threading.Lock()
        logger.info(f"Successfully connected to MySQL: {self._sanitized_url}")

    def _get_conn(self) -> pymysql.connections.Connection:
        """Return a live connection, reconnecting if the previous one was lost."""
        try:
            self._conn.ping(reconnect=True)
        except Exception:
            self._conn = pymysql.connect(**self._connect_kwargs)
        return self._conn

    # MySQL types that may need special handling
    _GEOMETRY_TYPES = {'geometry', 'point', 'linestring', 'polygon',
                           'multipoint', 'multilinestring', 'multipolygon',
                           'geometrycollection'}
    _OTHER_UNSUPPORTED = {'bit', 'blob', 'tinyblob', 'mediumblob', 'longblob', 'binary', 'varbinary'}
    _UNSUPPORTED_TYPES = _GEOMETRY_TYPES | _OTHER_UNSUPPORTED

    def _read_sql(self, query: str) -> pa.Table:
        """Execute a query and return results as a PyArrow Table (no pandas).
        
        Caller must hold self._lock if thread safety is needed.
        """
        conn = self._get_conn()
        cur = conn.cursor()
        try:
            # Force a fresh REPEATABLE READ snapshot on every read so rows
            # committed by other sessions after this loader was first
            # instantiated are visible without restarting the process.
            try:
                conn.commit()
            except Exception:
                pass
            cur.execute(query)
            if cur.description is None:
                return pa.table({})
            columns = [desc[0] for desc in cur.description]
            rows = cur.fetchall()
            if not rows:
                return pa.table({col: pa.array([], type=pa.null()) for col in columns})
            col_data = {col: [row[i] for row in rows] for i, col in enumerate(columns)}
            return pa.table(col_data)
        finally:
            cur.close()

    def _safe_select_list(self, schema: str, table_name: str) -> str:
        """Build a SELECT column list that converts unsupported types to text.
        Uses ST_AsText() for geometry types, CAST(... AS CHAR) for others.
        Returns '*' if no unsupported columns are found."""
        try:
            # MySQL string literals treat backslash as an escape unless
            # NO_BACKSLASH_ESCAPES is set, and _esc_str only doubles
            # quotes: a value ending in a backslash would escape the
            # closing quote and break out of the literal. Escape
            # backslashes first (BUG_FINDINGS #11 follow-up).
            safe_schema = _esc_str(schema.replace("\\", "\\\\"))
            safe_table = _esc_str(table_name.replace("\\", "\\\\"))
            columns_query = f"""
                SELECT COLUMN_NAME, DATA_TYPE
                FROM information_schema.columns
                WHERE TABLE_SCHEMA = '{safe_schema}' AND TABLE_NAME = '{safe_table}'
                ORDER BY ORDINAL_POSITION
            """
            cols_arrow = self._read_sql(columns_query)
            cols_df = cols_arrow.to_pandas()
            has_unsupported = any(r['DATA_TYPE'].lower() in self._UNSUPPORTED_TYPES for _, r in cols_df.iterrows())
            if not has_unsupported:
                return "*"
            parts = []
            for _, r in cols_df.iterrows():
                col, dtype = r['COLUMN_NAME'], r['DATA_TYPE'].lower()
                # Column names come from the server and are data, not
                # syntax: double any embedded backtick so a crafted
                # column name cannot break out of the quoted identifier.
                quoted_col = f"`{col.replace('`', '``')}`"
                if dtype in self._GEOMETRY_TYPES:
                    parts.append(f"ST_AsText({quoted_col}) AS {quoted_col}")
                elif dtype in self._OTHER_UNSUPPORTED:
                    parts.append(f"CAST({quoted_col} AS CHAR) AS {quoted_col}")
                else:
                    parts.append(quoted_col)
            return ', '.join(parts)
        except Exception:
            return "*"

    def fetch_data_as_arrow(
        self,
        source_table: str,
        import_options: dict[str, Any] | None = None,
    ) -> pa.Table:
        """
        Fetch data from MySQL as a PyArrow Table.
        """
        with self._lock:
            return self._fetch_data_as_arrow(source_table, import_options)

    def _fetch_data_as_arrow(
        self,
        source_table: str,
        import_options: dict[str, Any] | None = None,
    ) -> pa.Table:
        opts = import_options or {}
        size = min(opts.get("size", MAX_IMPORT_ROWS), MAX_IMPORT_ROWS)
        sort_columns = opts.get("sort_columns")
        sort_order = opts.get("sort_order", "asc")
        conditions = opts.get("conditions", [])
        source_filters = opts.get("source_filters", [])

        if not source_table:
            raise ValueError("source_table must be provided")
        
        # Handle table names and build safe column list. Each dotted
        # segment is quoted as an identifier (the structured path's
        # approach in _structured_target); interpolating the raw value
        # let a caller-supplied source_table inject SQL into the FROM
        # clause (BUG_FINDINGS #11).
        if '.' in source_table:
            parts = source_table.split('.', 1)
            db_name = parts[0].strip('`')
            table_name = parts[1].strip('`')
            col_list = self._safe_select_list(db_name, table_name)
            relation = (
                f"{probe_utils.quote_ident(db_name, probe_utils.MYSQL)}."
                f"{probe_utils.quote_ident(table_name, probe_utils.MYSQL)}"
            )
            base_query = f"SELECT {col_list} FROM {relation}"
        else:
            table_name = source_table.strip('`')
            col_list = self._safe_select_list(self.database, table_name)
            relation = probe_utils.quote_ident(table_name, probe_utils.MYSQL)
            base_query = f"SELECT {col_list} FROM {relation}"
        
        # Add WHERE clause from source filters, falling back to legacy conditions.
        where_clause = build_source_filter_where_clause_inline(
            source_filters, quote_char='`', dialect="mysql"
        ) or build_where_clause_inline(conditions, quote_char='`')
        if where_clause:
            base_query = f"{base_query} {where_clause}"
        
        # Add ORDER BY if sort columns specified
        order_by_clause = ""
        if sort_columns and len(sort_columns) > 0:
            order_direction = "DESC" if sort_order == 'desc' else "ASC"
            sanitized_cols = [f'{_esc_id(col, "`")} {order_direction}' for col in sort_columns]
            order_by_clause = f" ORDER BY {', '.join(sanitized_cols)}"
        
        query = f"{base_query}{order_by_clause} LIMIT {int(size)}"
        
        logger.info(f"Executing MySQL query: {query[:200]}...")
        
        arrow_table = self._read_sql(query)
        
        logger.info(f"Fetched {arrow_table.num_rows} rows from MySQL")
        
        return arrow_table

    def _structured_target(self, source_table: str) -> tuple[str, Callable[[str], pa.Table]]:
        """Quoted relation and lock-guarded executor for compiled structured SQL."""
        dialect = probe_utils.MYSQL
        if "." in source_table:
            db, tbl = source_table.split(".", 1)
            relation = (
                f"{probe_utils.quote_ident(db.strip('`'), dialect)}."
                f"{probe_utils.quote_ident(tbl.strip('`'), dialect)}"
            )
        elif self.database:
            relation = (
                f"{probe_utils.quote_ident(self.database, dialect)}."
                f"{probe_utils.quote_ident(source_table.strip('`'), dialect)}"
            )
        else:
            relation = probe_utils.quote_ident(source_table.strip("`"), dialect)

        def _execute(sql: str) -> pa.Table:
            with self._lock:
                return self._read_sql(sql)

        return relation, _execute

    def query_data_as_arrow(self, source_table: str, query: dict[str, Any], limit: int) -> pa.Table:
        """Run a structured filter/group/aggregate load on MySQL."""
        if not source_table:
            raise ValueError("source_table must be provided")
        relation, execute = self._structured_target(source_table)
        return probe_utils.query_via_native_sql(
            query, limit, relation=relation, dialect=probe_utils.MYSQL, execute=execute,
        )

    def probe(self, path: list[str], query: dict[str, Any]) -> dict[str, Any]:
        """Compile the SPJQ to MySQL and run it server-side."""
        if not path:
            return {"error": "probe requires a non-empty table path"}
        try:
            relation, execute = self._structured_target(".".join(str(p) for p in path))
        except ValueError as exc:
            return {"error": f"invalid table identifier: {exc}"}
        return probe_utils.probe_via_native_sql(
            query, relation=relation, dialect=probe_utils.MYSQL, execute=execute,
        )

    def list_tables(self, table_filter: str | None = None) -> list[dict[str, Any]]:
        """List available tables from MySQL database."""
        with self._lock:
            return self._list_tables(table_filter)
    
    def _list_tables(self, table_filter: str | None = None) -> list[dict[str, Any]]:
        """List tables from MySQL database(s) within pinned scope.

        Only queries information_schema in batch; does NOT run per-table
        SELECT * LIMIT or COUNT(*) to keep catalog browsing fast.
        """
        try:
            if self.database:
                db_filter = f"TABLE_SCHEMA = '{_esc_str(self.database)}'"
            else:
                db_filter = "TABLE_SCHEMA NOT IN ('information_schema', 'mysql', 'performance_schema', 'sys')"

            # Fetch tables with TABLE_COMMENT
            tables_query = f"""
                SELECT TABLE_SCHEMA, TABLE_NAME, TABLE_COMMENT
                FROM information_schema.tables 
                WHERE {db_filter}
                AND TABLE_TYPE = 'BASE TABLE'
            """
            tables_arrow = self._read_sql(tables_query)
            tables_df = tables_arrow.to_pandas()

            if tables_df.empty:
                return []

            # Batch-fetch columns with COLUMN_COMMENT
            columns_query = f"""
                SELECT TABLE_SCHEMA, TABLE_NAME, COLUMN_NAME, DATA_TYPE, COLUMN_COMMENT
                FROM information_schema.columns
                WHERE {db_filter}
                ORDER BY TABLE_SCHEMA, TABLE_NAME, ORDINAL_POSITION
            """
            cols_arrow = self._read_sql(columns_query)
            cols_df = cols_arrow.to_pandas()

            col_map: dict[str, list[dict]] = {}
            for _, cr in cols_df.iterrows():
                key = f"{cr['TABLE_SCHEMA']}.{cr['TABLE_NAME']}"
                entry: dict[str, Any] = {
                    "name": cr["COLUMN_NAME"],
                    "type": cr["DATA_TYPE"],
                }
                comment = cr.get("COLUMN_COMMENT")
                if comment and str(comment).strip():
                    entry["description"] = str(comment).strip()
                col_map.setdefault(key, []).append(entry)

            results = []
            for _, row in tables_df.iterrows():
                schema = row['TABLE_SCHEMA']
                table_name = row['TABLE_NAME']

                if table_filter and table_filter.lower() not in table_name.lower():
                    continue

                full_table_name = f"{schema}.{table_name}"
                columns = col_map.get(full_table_name, [])
                metadata: dict[str, Any] = {"columns": columns}
                table_comment = row.get("TABLE_COMMENT")
                if table_comment and str(table_comment).strip():
                    metadata["description"] = str(table_comment).strip()
                results.append({
                    "name": full_table_name,
                    "path": [schema, table_name],
                    "metadata": metadata,
                })

            return results

        except Exception as e:
            logger.error(f"Error listing tables: {e}")
            return []

    def search_catalog(self, query: str, limit: int = 100) -> dict:
        """Search database/table names without fetching columns, samples, or counts."""
        text = (query or "").strip()
        if not text:
            return {"tree": [], "truncated": False}

        max_results = max(1, int(limit or 100))
        pattern = f"%{_esc_str(text.lower())}%"

        rows = None
        with self._lock:
            try:
                if self.database:
                    db_filter = f"TABLE_SCHEMA = '{_esc_str(self.database)}'"
                else:
                    db_filter = "TABLE_SCHEMA NOT IN ('information_schema', 'mysql', 'performance_schema', 'sys')"
                tables_query = f"""
                    SELECT TABLE_SCHEMA, TABLE_NAME
                    FROM information_schema.tables
                    WHERE {db_filter}
                      AND TABLE_TYPE = 'BASE TABLE'
                      AND (
                        LOWER(TABLE_SCHEMA) LIKE '{pattern}'
                        OR LOWER(TABLE_NAME) LIKE '{pattern}'
                      )
                    ORDER BY TABLE_SCHEMA, TABLE_NAME
                    LIMIT {max_results + 1}
                """
                rows = self._read_sql(tables_query).to_pandas()
            except Exception as exc:
                logger.warning("MySQL catalog search failed: %s", type(exc).__name__)
        if rows is None:
            return {"tree": [], "truncated": False}

        entries = []
        for _, row in rows.iterrows():
            db = row["TABLE_SCHEMA"]
            table_name = row["TABLE_NAME"]
            full_source = f"{db}.{table_name}"
            entries.append({
                "name": full_source,
                "path": [db, table_name],
                "metadata": {"_source_name": full_source},
            })

        truncated = len(entries) > max_results
        return {
            "tree": self._tables_to_catalog_tree(entries[:max_results]),
            "truncated": truncated,
        }

    # -- Catalog tree API --------------------------------------------------

    @staticmethod
    def catalog_hierarchy() -> list[dict[str, str]]:
        return [
            {"key": "database", "label": "Database"},
            {"key": "table", "label": "Table"},
        ]

    def ls(self, path: list[str] | None = None, filter: str | None = None) -> list[CatalogNode]:
        path = path or []
        eff = self.effective_hierarchy()

        if len(path) >= len(eff):
            return []

        level_key = eff[len(path)]["key"]

        if level_key == "database":
            query = """
                SELECT SCHEMA_NAME
                FROM information_schema.schemata
                WHERE SCHEMA_NAME NOT IN ('information_schema', 'mysql', 'performance_schema', 'sys')
                ORDER BY SCHEMA_NAME
            """
            rows = self._read_sql(query).to_pandas()
            nodes = []
            for _, r in rows.iterrows():
                name = r["SCHEMA_NAME"]
                if filter and filter.lower() not in name.lower():
                    continue
                nodes.append(CatalogNode(
                    name=name, node_type="namespace", path=path + [name],
                ))
            return nodes

        if level_key == "table":
            pinned = self.pinned_scope()
            db = pinned.get("database") or (path[0] if path else None)
            if not db:
                return []
            query = f"""
                SELECT TABLE_NAME
                FROM information_schema.tables
                WHERE TABLE_SCHEMA = '{_esc_str(db)}' AND TABLE_TYPE = 'BASE TABLE'
                ORDER BY TABLE_NAME
            """
            rows = self._read_sql(query).to_pandas()
            nodes = []
            for _, r in rows.iterrows():
                name = r["TABLE_NAME"]
                if filter and filter.lower() not in name.lower():
                    continue
                full_source = f"{db}.{name}"
                nodes.append(CatalogNode(
                    name=name, node_type="table", path=path + [name],
                    metadata={"_source_name": full_source},
                ))
            return nodes

        return []

    def get_metadata(self, path: list[str]) -> dict[str, Any]:
        if not path:
            return {}
        pinned = self.pinned_scope()
        remaining = list(path)
        db = pinned.get("database")
        if not db:
            if not remaining:
                return {}
            db = remaining.pop(0)
        if not remaining:
            return {}
        table_name = remaining[0]
        try:
            cols_query = f"""
                SELECT COLUMN_NAME, DATA_TYPE, COLUMN_COMMENT
                FROM information_schema.columns
                WHERE TABLE_SCHEMA = '{_esc_str(db)}' AND TABLE_NAME = '{_esc_str(table_name)}'
                ORDER BY ORDINAL_POSITION
            """
            cols_df = self._read_sql(cols_query).to_pandas()
            columns = []
            for _, r in cols_df.iterrows():
                entry: dict[str, Any] = {"name": r["COLUMN_NAME"], "type": r["DATA_TYPE"]}
                comment = r.get("COLUMN_COMMENT")
                if comment and str(comment).strip():
                    entry["description"] = str(comment).strip()
                columns.append(entry)

            # Table comment
            table_description = None
            try:
                tc_query = f"""
                    SELECT TABLE_COMMENT
                    FROM information_schema.tables
                    WHERE TABLE_SCHEMA = '{_esc_str(db)}'
                      AND TABLE_NAME = '{_esc_str(table_name)}'
                """
                tc_df = self._read_sql(tc_query).to_pandas()
                if not tc_df.empty:
                    tc = tc_df["TABLE_COMMENT"].iloc[0]
                    if tc and str(tc).strip():
                        table_description = str(tc).strip()
            except Exception:
                pass

            count_df = self._read_sql(
                f"SELECT COUNT(*) AS cnt FROM {_esc_id(db, '`')}.{_esc_id(table_name, '`')}"
            ).to_pandas()
            row_count = int(count_df["cnt"].iloc[0])
            col_list = self._safe_select_list(db, table_name)
            sample_df = self._read_sql(
                f"SELECT {col_list} FROM {_esc_id(db, '`')}.{_esc_id(table_name, '`')} LIMIT 5"
            ).to_pandas()
            sample_rows = df_to_safe_records(sample_df)
            result: dict[str, Any] = {
                "row_count": row_count,
                "columns": columns,
                "sample_rows": sample_rows,
            }
            if table_description:
                result["description"] = table_description
            return result
        except Exception as e:
            logger.warning(f"get_metadata failed for {path}: {e}")
            return {}

    def test_connection(self) -> bool:
        with self._lock:
            try:
                self._read_sql("SELECT 1")
                return True
            except Exception:
                return False