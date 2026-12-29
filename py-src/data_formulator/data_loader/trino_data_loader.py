# Copyright (c) Microsoft Corporation.
# Licensed under the MIT License.

from __future__ import annotations

import logging
from typing import Any
from urllib.parse import urlsplit

import pyarrow as pa
from trino.auth import BasicAuthentication
from trino.dbapi import connect

from data_formulator.data_loader import probe_utils
from data_formulator.data_loader.external_data_loader import (
    MAX_IMPORT_ROWS,
    SOURCE_METADATA_PARTIAL,
    SOURCE_METADATA_SYNCED,
    CatalogNode,
    ExternalDataLoader,
    _esc_str,
    build_source_filter_where_clause_inline,
    build_where_clause_inline,
)

logger = logging.getLogger(__name__)


def _as_bool(value: Any, default: bool = True) -> bool:
    if value is None or value == "":
        return default
    if isinstance(value, bool):
        return value
    if isinstance(value, str):
        return value.strip().lower() not in {"0", "false", "no", "off"}
    return bool(value)


def _parse_qualified_identifier(value: str) -> tuple[str, str, str]:
    """Parse a three-part Trino identifier, including quoted names with dots."""
    if not isinstance(value, str) or not value.strip():
        raise ValueError(
            "source_table must be a qualified catalog.schema.table identifier"
        )

    parts: list[str] = []
    index = 0
    text = value.strip()
    while index < len(text):
        while index < len(text) and text[index].isspace():
            index += 1
        if index >= len(text):
            break

        if text[index] == '"':
            index += 1
            chars: list[str] = []
            while index < len(text):
                char = text[index]
                if char == '"':
                    if index + 1 < len(text) and text[index + 1] == '"':
                        chars.append('"')
                        index += 2
                        continue
                    index += 1
                    break
                chars.append(char)
                index += 1
            else:
                raise ValueError(
                    "source_table contains an unterminated quoted identifier"
                )
            part = "".join(chars)
        else:
            start = index
            while index < len(text) and text[index] != ".":
                index += 1
            part = text[start:index].strip()

        if not part:
            raise ValueError("source_table contains an empty identifier")
        parts.append(part)

        while index < len(text) and text[index].isspace():
            index += 1
        if index < len(text):
            if text[index] != ".":
                raise ValueError("source_table must contain only catalog.schema.table")
            index += 1
            if index >= len(text):
                raise ValueError("source_table contains an empty identifier")

    if len(parts) != 3:
        raise ValueError("source_table must contain exactly catalog.schema.table")
    return parts[0], parts[1], parts[2]


class TrinoDataLoader(ExternalDataLoader):
    """Read-only connector for catalogs, schemas, and tables exposed by Trino."""

    DISPLAY_NAME = "Trino"
    DESCRIPTION = "Query tables across Trino catalogs with SQL."
    AUTH_GUIDE = "trino.md"

    @staticmethod
    def list_params() -> list[dict[str, Any]]:
        return [
            {
                "name": "host",
                "type": "string",
                "required": True,
                "default": "",
                "tier": "connection",
                "description": "Trino coordinator hostname or URL",
            },
            {
                "name": "port",
                "type": "number",
                "required": False,
                "default": None,
                "tier": "connection",
                "description": "Optional coordinator port (defaults to 443 for HTTPS or 8080 for HTTP)",
            },
            {
                "name": "user",
                "type": "string",
                "required": True,
                "default": "",
                "tier": "auth",
                "description": "Trino session username",
            },
            {
                "name": "password",
                "type": "password",
                "required": False,
                "default": "",
                "sensitive": True,
                "tier": "auth",
                "description": "Optional password for Basic authentication; requires HTTPS",
            },
            {
                "name": "http_scheme",
                "type": "string",
                "required": False,
                "default": "https",
                "tier": "connection",
                "advanced": True,
                "description": "Transport protocol: https or http (password authentication requires HTTPS)",
            },
            {
                "name": "verify",
                "type": "boolean",
                "required": False,
                "default": True,
                "tier": "connection",
                "advanced": True,
                "description": "Verify the coordinator TLS certificate",
            },
            {
                "name": "tls_ca_path",
                "type": "string",
                "required": False,
                "default": "",
                "tier": "connection",
                "advanced": True,
                "description": "Optional CA certificate path for a private or self-signed coordinator certificate",
            },
            {
                "name": "catalog",
                "type": "string",
                "required": False,
                "default": "",
                "tier": "filter",
                "description": "Optional catalog to pin; leave empty to browse all catalogs",
            },
            {
                "name": "schema",
                "type": "string",
                "required": False,
                "default": "",
                "tier": "filter",
                "description": "Optional schema to pin within the selected catalog",
            },
            {
                "name": "request_timeout",
                "type": "number",
                "required": False,
                "default": 30,
                "tier": "connection",
                "advanced": True,
                "description": "HTTP request timeout in seconds",
            },
        ]

    @staticmethod
    def catalog_hierarchy() -> list[dict[str, str]]:
        return [
            {"key": "catalog", "label": "Catalog"},
            {"key": "schema", "label": "Schema"},
            {"key": "table", "label": "Table"},
        ]

    def __init__(self, params: dict[str, Any]):
        self.params = params or {}
        self.host = str(self.params.get("host") or "").strip()
        self.user = str(self.params.get("user") or "").strip()
        self.password = str(self.params.get("password") or "")
        self.catalog = str(self.params.get("catalog") or "").strip()
        self.schema = str(self.params.get("schema") or "").strip()
        self.tls_ca_path = str(self.params.get("tls_ca_path") or "").strip()
        self.verify = self.tls_ca_path or _as_bool(
            self.params.get("verify"), default=True
        )

        if not self.host:
            raise ValueError("Trino host is required")
        if not self.user:
            raise ValueError("Trino user is required")

        parsed_host = urlsplit(self.host if "://" in self.host else f"//{self.host}")
        if parsed_host.username or parsed_host.password:
            raise ValueError(
                "Do not embed Trino credentials in the host; use the user and password fields"
            )
        if parsed_host.query or parsed_host.fragment or not parsed_host.hostname:
            raise ValueError(
                "Trino host must be a hostname or coordinator URL without query parameters"
            )
        if not parsed_host.scheme and parsed_host.path not in {"", "/"}:
            raise ValueError(
                "A Trino host path prefix requires an explicit http:// or https:// scheme"
            )
        try:
            host_port = parsed_host.port
        except ValueError:
            raise ValueError("Trino host URL contains an invalid port") from None

        requested_scheme = (
            str(self.params.get("http_scheme") or "https").strip().lower()
        )
        self.http_scheme = (
            parsed_host.scheme.lower() if parsed_host.scheme else requested_scheme
        )
        if self.http_scheme not in {"http", "https"}:
            raise ValueError("Trino http_scheme must be either 'http' or 'https'")

        raw_port = self.params.get("port")
        if host_port is not None:
            raw_port = host_port
        elif raw_port is None or raw_port == "":
            raw_port = 443 if self.http_scheme == "https" else 8080
        if isinstance(raw_port, bool):
            raise TypeError("Trino port must be an integer between 1 and 65535")
        if isinstance(raw_port, float) and not raw_port.is_integer():
            raise ValueError("Trino port must be an integer between 1 and 65535")
        try:
            self.port = int(raw_port)
        except (TypeError, ValueError):
            raise ValueError(
                "Trino port must be an integer between 1 and 65535"
            ) from None
        if not 1 <= self.port <= 65535:
            raise ValueError("Trino port must be an integer between 1 and 65535")

        raw_timeout = self.params.get("request_timeout")
        if raw_timeout is None or raw_timeout == "":
            raw_timeout = 30
        if isinstance(raw_timeout, bool):
            raise TypeError("Trino request_timeout must be a positive integer")
        if isinstance(raw_timeout, float) and not raw_timeout.is_integer():
            raise ValueError("Trino request_timeout must be a positive integer")
        try:
            self.request_timeout = int(raw_timeout)
        except (TypeError, ValueError):
            raise ValueError(
                "Trino request_timeout must be a positive integer"
            ) from None
        if self.request_timeout <= 0:
            raise ValueError("Trino request_timeout must be a positive integer")

        auth = BasicAuthentication(self.user, self.password) if self.password else None
        try:
            self._conn = connect(
                host=self.host,
                port=self.port,
                user=self.user,
                catalog=self.catalog or None,
                schema=self.schema or None,
                auth=auth,
                http_scheme=self.http_scheme,
                verify=self.verify,
                request_timeout=self.request_timeout,
            )
        except Exception as exc:  # noqa: BLE001 - Trino auth and transport plugins expose varied errors.
            message = str(exc)
            if self.password:
                message = message.replace(self.password, "***")
            raise ValueError(
                f"Failed to connect to Trino at {self.host}:{self.port}: {message}"
            ) from None

    @staticmethod
    def _quote_identifier(value: str) -> str:
        return probe_utils.quote_ident(value, probe_utils.TRINO)

    @classmethod
    def _format_source_table(cls, parts: tuple[str, str, str] | list[str]) -> str:
        return ".".join(cls._quote_identifier(part) for part in parts)

    def _resolve_path(self, path: list[str]) -> tuple[str, str, str]:
        remaining = list(path or [])
        catalog = self.catalog
        schema = self.schema

        if catalog:
            if remaining and remaining[0] == catalog:
                remaining.pop(0)
        elif remaining:
            catalog = str(remaining.pop(0))

        if schema:
            if remaining and remaining[0] == schema:
                remaining.pop(0)
        elif remaining:
            schema = str(remaining.pop(0))

        if not remaining:
            raise ValueError("A table name is required")
        table = str(remaining.pop(0))
        if remaining or not catalog or not schema or not table:
            raise ValueError("Expected a catalog, schema, and table path")
        return catalog, schema, table

    def _read_sql(self, query: str) -> pa.Table:
        cursor = self._conn.cursor()
        try:
            cursor.execute(query)
            description = cursor.description or []
            columns = [
                column.name if hasattr(column, "name") else column[0]
                for column in description
            ]
            rows = cursor.fetchall()
            if not columns:
                return pa.table({})
            if not rows:
                return pa.table(
                    {name: pa.array([], type=pa.null()) for name in columns}
                )
            return pa.Table.from_pylist([dict(zip(columns, row)) for row in rows])
        finally:
            cursor.close()

    @staticmethod
    def _first_column_values(table: pa.Table) -> list[str]:
        if not table.column_names:
            return []
        return [
            str(value) for value in table.column(0).to_pylist() if value is not None
        ]

    @staticmethod
    def _page(items: list[Any], limit: int | None, offset: int) -> list[Any]:
        try:
            start = max(0, int(offset))
            count = None if limit is None else max(0, int(limit))
        except (TypeError, ValueError):
            raise ValueError("Catalog pagination values must be integers") from None
        return items[start:] if count is None else items[start : start + count]

    def test_connection(self) -> bool:
        try:
            self._read_sql("SELECT 1")
            return True
        except Exception:  # noqa: BLE001 - health checks must handle driver and transport failures.
            return False

    def close(self) -> None:
        try:
            self._conn.close()
        except Exception as exc:  # noqa: BLE001 - cleanup must not mask the caller's error.
            logger.debug("Error closing Trino connection: %s", type(exc).__name__)

    def fetch_data_as_arrow(
        self,
        source_table: str,
        import_options: dict[str, Any] | None = None,
    ) -> pa.Table:
        if not source_table:
            raise ValueError("source_table must be provided")
        catalog, schema, table = _parse_qualified_identifier(source_table)
        if self.catalog and catalog != self.catalog:
            raise ValueError("source_table is outside the pinned Trino catalog")
        if self.schema and schema != self.schema:
            raise ValueError("source_table is outside the pinned Trino schema")

        opts = import_options or {}
        raw_size = opts.get("size")
        if raw_size is None:
            raw_size = MAX_IMPORT_ROWS
        if isinstance(raw_size, bool):
            raise TypeError("size must be a non-negative integer")
        if isinstance(raw_size, float) and not raw_size.is_integer():
            raise ValueError("size must be a non-negative integer")
        try:
            size = int(raw_size)
        except (TypeError, ValueError):
            raise ValueError("size must be a non-negative integer") from None
        if size < 0:
            raise ValueError("size must be a non-negative integer")
        size = min(size, MAX_IMPORT_ROWS)

        columns = opts.get("columns")
        if columns is not None:
            if not isinstance(columns, (list, tuple)) or any(
                not isinstance(c, str) or not c for c in columns
            ):
                raise ValueError("columns must be a list of non-empty column names")
            select_list = (
                ", ".join(self._quote_identifier(column) for column in columns) or "*"
            )
        else:
            select_list = "*"

        relation = self._format_source_table((catalog, schema, table))
        where_clauses = [
            clause.removeprefix("WHERE ").strip()
            for clause in (
                build_source_filter_where_clause_inline(
                    opts.get("source_filters") or [], quote_char='"', dialect="trino"
                ),
                build_where_clause_inline(opts.get("conditions") or [], quote_char='"'),
            )
            if clause
        ]
        where_clause = (
            "WHERE " + " AND ".join(f"({clause})" for clause in where_clauses)
            if where_clauses
            else ""
        )

        sort_columns = opts.get("sort_columns") or []
        order_clause = ""
        if sort_columns:
            if not isinstance(sort_columns, (list, tuple)) or any(
                not isinstance(c, str) or not c for c in sort_columns
            ):
                raise ValueError(
                    "sort_columns must be a list of non-empty column names"
                )
            sort_order = str(opts.get("sort_order", "asc")).lower()
            if sort_order not in {"asc", "desc"}:
                raise ValueError("sort_order must be either 'asc' or 'desc'")
            direction = "DESC" if sort_order == "desc" else "ASC"
            order_clause = " ORDER BY " + ", ".join(
                f"{self._quote_identifier(column)} {direction}"
                for column in sort_columns
            )

        query = f"SELECT {select_list} FROM {relation}"
        if where_clause:
            query += f" {where_clause}"
        query += f"{order_clause} LIMIT {size}"
        logger.info("Fetching up to %d rows from Trino table %s", size, relation)
        return self._read_sql(query)

    def probe(self, path: list[str], query: dict[str, Any]) -> dict[str, Any]:
        try:
            parts = self._resolve_path(path)
            relation = self._format_source_table(parts)
        except ValueError as exc:
            return {"error": f"invalid Trino table path: {exc}"}
        return probe_utils.probe_via_native_sql(
            query,
            relation=relation,
            dialect=probe_utils.TRINO,
            execute=self._read_sql,
        )

    def list_tables(self, table_filter: str | None = None) -> list[dict[str, Any]]:
        scope = ""
        if self.catalog:
            scope += f" AND table_cat = '{_esc_str(self.catalog)}'"
        if self.schema:
            scope += f" AND table_schem = '{_esc_str(self.schema)}'"

        tables = self._read_sql(
            "SELECT table_cat, table_schem, table_name, table_type, remarks "
            "FROM system.jdbc.tables "
            f"WHERE table_type IN ('TABLE', 'VIEW'){scope} "
            "ORDER BY table_cat, table_schem, table_name"
        ).to_pylist()
        columns = self._read_sql(
            "SELECT table_cat, table_schem, table_name, column_name, type_name, remarks "
            "FROM system.jdbc.columns WHERE 1 = 1"
            f"{scope} ORDER BY table_cat, table_schem, table_name, ordinal_position"
        ).to_pylist()

        column_map: dict[tuple[str, str, str], list[dict[str, Any]]] = {}
        for row in columns:
            key = (
                str(row.get("table_cat") or ""),
                str(row.get("table_schem") or ""),
                str(row.get("table_name") or ""),
            )
            entry: dict[str, Any] = {
                "name": row.get("column_name"),
                "type": row.get("type_name"),
            }
            if row.get("remarks"):
                entry["description"] = str(row["remarks"]).strip()
            column_map.setdefault(key, []).append(entry)

        results: list[dict[str, Any]] = []
        for row in tables:
            catalog = str(row.get("table_cat") or self.catalog or "")
            schema = str(row.get("table_schem") or self.schema or "")
            table = str(row.get("table_name") or "")
            if not catalog or not schema or not table:
                continue
            source_name = self._format_source_table((catalog, schema, table))
            if table_filter and table_filter.casefold() not in source_name.casefold():
                continue
            table_columns = column_map.get((catalog, schema, table), [])
            metadata: dict[str, Any] = {
                "columns": table_columns,
                "source_metadata_status": SOURCE_METADATA_SYNCED
                if table_columns
                else SOURCE_METADATA_PARTIAL,
            }
            if row.get("remarks"):
                metadata["description"] = str(row["remarks"]).strip()
            if row.get("table_type"):
                metadata["table_type"] = str(row["table_type"])
            results.append(
                {
                    "name": source_name,
                    "path": [catalog, schema, table],
                    "metadata": metadata,
                }
            )
        return results

    def ls(
        self,
        path: list[str] | None = None,
        filter: str | None = None,
        limit: int | None = None,
        offset: int = 0,
    ) -> list[CatalogNode]:
        path = list(path or [])
        hierarchy = self.effective_hierarchy()
        if len(path) >= len(hierarchy):
            return []

        level_key = hierarchy[len(path)]["key"]
        if level_key == "catalog":
            names = self._first_column_values(self._read_sql("SHOW CATALOGS"))
            nodes = [
                CatalogNode(name=name, node_type="namespace", path=path + [name])
                for name in names
            ]
        elif level_key == "schema":
            catalog = self.catalog or (path[0] if path else "")
            if not catalog:
                return []
            query = f"SHOW SCHEMAS FROM {self._quote_identifier(catalog)}"
            names = self._first_column_values(self._read_sql(query))
            nodes = [
                CatalogNode(name=name, node_type="namespace", path=path + [name])
                for name in names
            ]
        elif level_key == "table":
            parts = list(path)
            catalog = self.catalog
            schema = self.schema
            if catalog:
                if parts and parts[0] == catalog:
                    parts.pop(0)
            elif parts:
                catalog = parts.pop(0)
            if schema:
                if parts and parts[0] == schema:
                    parts.pop(0)
            elif parts:
                schema = parts.pop(0)
            if not catalog or not schema:
                return []
            query = (
                "SHOW TABLES FROM "
                f"{self._quote_identifier(catalog)}.{self._quote_identifier(schema)}"
            )
            names = self._first_column_values(self._read_sql(query))
            nodes = [
                CatalogNode(
                    name=name,
                    node_type="table",
                    path=path + [name],
                    metadata={
                        "_source_name": self._format_source_table(
                            (catalog, schema, name)
                        )
                    },
                )
                for name in names
            ]
        else:
            return []

        if filter:
            nodes = [
                node for node in nodes if filter.casefold() in node.name.casefold()
            ]
        return self._page(nodes, limit, offset)

    def get_metadata(self, path: list[str]) -> dict[str, Any]:
        try:
            catalog, schema, table = self._resolve_path(path)
            relation = self._format_source_table((catalog, schema, table))
            rows = self._read_sql(f"DESCRIBE {relation}").to_pylist()
        except Exception as exc:  # noqa: BLE001 - metadata enrichment is best-effort.
            logger.warning(
                "Could not read Trino metadata for %s: %s", path, type(exc).__name__
            )
            return {}

        columns: list[dict[str, Any]] = []
        for row in rows:
            name = row.get("Column") or row.get("column")
            if not name:
                continue
            entry: dict[str, Any] = {
                "name": str(name),
                "type": row.get("Type") or row.get("type"),
            }
            description = row.get("Comment") or row.get("comment")
            if description:
                entry["description"] = str(description).strip()
            columns.append(entry)
        return {
            "columns": columns,
            "source_metadata_status": SOURCE_METADATA_SYNCED
            if columns
            else SOURCE_METADATA_PARTIAL,
        }

    def get_column_types(self, source_table: str) -> dict[str, Any]:
        try:
            return self.get_metadata(list(_parse_qualified_identifier(source_table)))
        except ValueError:
            return {}
