# Copyright (c) Microsoft Corporation.
# Licensed under the MIT License.

"""SocrataDataLoader — datasets on Socrata open-data portals, read through SODA 2.1.

Each published dataset is one catalog leaf, addressed by its four-by-four id
(``erm2-nwe9``). Column selection, filters, ordering and row limits are pushed to
the portal as SoQL; grouping and aggregates of structured queries run locally in
DuckDB over the filtered rows, so a result never depends on SoQL's aggregate
semantics. Column names are the dataset's API field names, which is what SoQL
accepts in ``$select``, ``$where`` and ``$order``.
"""

from __future__ import annotations

import json
import logging
import re
import time
import urllib.parse
from dataclasses import dataclass
from datetime import datetime, timezone
from typing import Any

import pandas as pd
import pyarrow as pa
import requests

from data_formulator.data_loader import probe_utils
from data_formulator.data_loader.external_data_loader import MAX_IMPORT_ROWS, ExternalDataLoader
from data_formulator.data_loader.query_runtime import check_cancelled
from data_formulator.security.sanitize import sanitize_error_message

logger = logging.getLogger(__name__)

_DISCOVERY_API = "https://api.us.socrata.com/api/catalog/v1"
_REQUEST_TIMEOUT_SECONDS = 120
_PAGE_SIZE = 20_000          # SODA caps $limit at 50,000; 20k keeps one page cheap to parse
_CATALOG_PAGE_SIZE = 100
_CATALOG_MAX_DATASETS = 2_000
_MAX_RETRIES = 3
_AGGREGATE_SCAN_ROWS = 200_000
_DATASET_ID_RE = re.compile(r"^[a-z0-9]{4}-[a-z0-9]{4}$")

_NUMBER_TYPES = {"number", "money", "percent", "double", "integer"}
_DATE_TYPES = {"calendar_date", "date", "datetime", "timestamp"}
_BOOL_TYPES = {"checkbox", "boolean"}
_POINT_TYPES = {"point", "location", "polygon", "multipolygon", "line"}
_COMPARISONS = {"EQ": "=", "NEQ": "!=", "GT": ">", "GTE": ">=", "LT": "<", "LTE": "<="}


def normalize_portal_domain(value: Any) -> str:
    """Return the host name of a Socrata portal, or raise ``ValueError``.

    Accepts ``data.cityofnewyork.us`` and ``https://data.cityofnewyork.us/``; a
    scheme, port, credentials or path are rejected rather than silently dropped,
    because the host is what every request is built from.
    """
    text = str(value or "").strip()
    if not text:
        raise ValueError("Enter the portal domain, e.g. data.cityofnewyork.us")
    if "://" not in text:
        text = "https://" + text
    parsed = urllib.parse.urlparse(text)
    host = (parsed.hostname or "").lower()
    if (parsed.scheme != "https" or parsed.username or parsed.password
            or parsed.port not in (None, 443) or parsed.path not in ("", "/")
            or "." not in host):
        raise ValueError("Enter a portal domain such as data.cityofnewyork.us, without a path or a port.")
    return host


def _kind(data_type: Any) -> str:
    text = str(data_type or "").strip().lower()
    if text in _NUMBER_TYPES:
        return "number"
    if text in _DATE_TYPES:
        return "datetime"
    if text in _BOOL_TYPES:
        return "bool"
    if text in _POINT_TYPES:
        return "point"
    return "text"


def _soql_literal(value: Any, column: "_Column") -> str:
    """Render a filter value for SoQL. Column values arrive as JSON scalars."""
    if value is None:
        raise ValueError(f"Filter {column.name!r} with IS NULL instead of comparing to null.")
    if isinstance(value, bool):
        return "true" if value else "false"
    if column.kind == "number":
        try:
            return str(int(value)) if float(value).is_integer() else repr(float(value))
        except (TypeError, ValueError) as exc:
            raise ValueError(f"Filter {column.name!r} expects a number, not {value!r}.") from exc
    return "'" + str(value).replace("'", "''") + "'"


@dataclass(frozen=True)
class _Column:
    name: str
    label: str
    source_type: str
    kind: str
    description: str = ""


class SocrataDataLoader(ExternalDataLoader):
    DISPLAY_NAME = "Socrata Open Data"
    DESCRIPTION = "Load published datasets from a Socrata open-data portal such as data.cityofnewyork.us."
    AUTH_GUIDE = "socrata.md"
    QUERY_EXECUTION = "server_query"
    IDENTITY_PARAMS = ("domain",)

    @staticmethod
    def list_params() -> list[dict[str, Any]]:
        return [
            {"name": "domain", "type": "string", "required": True, "tier": "connection",
             "description": "Portal domain, e.g. data.cityofnewyork.us"},
            {"name": "app_token", "type": "string", "required": False, "sensitive": True, "tier": "auth",
             "description": "Optional Socrata app token; raises the request quota"},
            {"name": "dataset_id", "type": "string", "required": False, "tier": "filter",
             "description": "Open one dataset by its four-by-four id, e.g. erm2-nwe9 "
                            "(leave empty to list every dataset on the portal)"},
        ]

    @staticmethod
    def catalog_hierarchy() -> list[dict[str, str]]:
        return [{"key": "table", "label": "Dataset"}]

    @classmethod
    def query_capabilities(cls) -> dict[str, Any]:
        return {
            **super().query_capabilities(),
            "guidance": (
                "Socrata applies column selection, filters, ordering and row limits on the portal. Grouping and "
                f"aggregates in structured queries run in the app over the filtered rows (at most "
                f"{_AGGREGATE_SCAN_ROWS:,} rows), so filter first. Column names are the dataset's API field names; "
                "their human labels appear in the column descriptions."
            ),
        }

    def __init__(self, params: dict[str, Any]):
        self.params = params
        self.domain = normalize_portal_domain(params.get("domain"))
        self.app_token = str(params.get("app_token") or "").strip()
        self.dataset_id = str(params.get("dataset_id") or "").strip().lower()
        self._session = requests.Session()
        self._session.headers.update({"Accept": "application/json"})
        if self.app_token:
            self._session.headers["X-App-Token"] = self.app_token
        self._datasets: dict[str, tuple[list[_Column], dict[str, Any]]] = {}

    # -- HTTP -----------------------------------------------------------------

    def _request(self, url: str, params: dict[str, Any] | None = None) -> Any:
        response = None
        for attempt in range(_MAX_RETRIES + 1):
            check_cancelled()
            response = self._session.get(url, params=params, timeout=_REQUEST_TIMEOUT_SECONDS)
            if response.status_code in (429, 503) and attempt < _MAX_RETRIES:
                try:
                    delay = float(response.headers.get("Retry-After") or 2 ** attempt)
                except (TypeError, ValueError):
                    delay = 2 ** attempt
                time.sleep(min(delay, 30))
                continue
            break
        try:
            payload = response.json()
        except ValueError:
            payload = None
        if response.status_code >= 400:
            raise ValueError(sanitize_error_message(self._error_text(response.status_code, payload)))
        return payload

    def _error_text(self, status: int, payload: Any) -> str:
        detail = ""
        if isinstance(payload, dict):
            detail = str(payload.get("message") or payload.get("errorCode") or "")
        if status == 401:
            return f"Socrata rejected the app token (401) on {self.domain}. {detail}".strip()
        if status == 403:
            return (f"Socrata denied access (403) on {self.domain}: {detail or 'this dataset is not public'}. "
                    "Only published datasets can be read.").strip()
        if status == 404:
            return (f"Socrata has no such dataset or endpoint on {self.domain} (404): {detail or 'not found'}. "
                    "Check the portal domain and the dataset id.").strip()
        if status in (429, 503):
            return (f"Socrata throttled the request ({status}) on {self.domain}: {detail or 'rate limit'}. "
                    "Wait a moment, narrow the query, or add an app token.").strip()
        if status == 400:
            return f"Socrata rejected the query (400): {detail or 'malformed SoQL'}".strip()
        return f"Socrata request failed ({status}) on {self.domain}: {detail or 'unknown error'}"

    # -- Catalog --------------------------------------------------------------

    def test_connection(self) -> bool:
        self._catalog_page(0, 1)
        return True

    def _catalog_page(self, offset: int, limit: int, query: str | None = None) -> dict[str, Any]:
        params: dict[str, Any] = {"domains": self.domain, "limit": limit, "offset": offset, "only": "datasets"}
        if query:
            params["q"] = query
        payload = self._request(_DISCOVERY_API, params)
        if not isinstance(payload, dict):
            raise ValueError(f"The Socrata discovery API returned an unexpected response for {self.domain}.")
        return payload

    def list_tables(self, table_filter: str | None = None) -> list[dict[str, Any]]:
        needle = (table_filter or "").strip()
        tables: list[dict[str, Any]] = []
        offset = 0
        while True:
            payload = self._catalog_page(offset, _CATALOG_PAGE_SIZE, needle or None)
            results = payload.get("results") or []
            for item in results:
                resource = item.get("resource") if isinstance(item, dict) else None
                if not isinstance(resource, dict):
                    continue
                dataset_id = str(resource.get("id") or "").strip().lower()
                if not dataset_id or (self.dataset_id and dataset_id != self.dataset_id):
                    continue
                metadata: dict[str, Any] = {"dataset_id": dataset_id}
                name = str(resource.get("name") or dataset_id).strip()
                if name and name != dataset_id:
                    metadata["display_name"] = name
                description = str(resource.get("description") or "").strip()
                if description:
                    metadata["description"] = description
                updated = resource.get("updatedAt") or resource.get("data_updated_at")
                if updated:
                    metadata["updated_at"] = str(updated)
                tables.append({"name": dataset_id, "table_key": dataset_id,
                               "path": [dataset_id], "metadata": metadata})
            offset += len(results)
            total = payload.get("resultSetSize")
            if (not results or offset >= _CATALOG_MAX_DATASETS
                    or (isinstance(total, int) and offset >= total)):
                return tables

    def _normalize_dataset_id(self, value: Any) -> str:
        dataset_id = str(value or "").strip().lower()
        if not _DATASET_ID_RE.match(dataset_id):
            raise ValueError(f"{value!r} is not a Socrata dataset id (four-by-four, e.g. 'erm2-nwe9').")
        if self.dataset_id and dataset_id != self.dataset_id:
            raise ValueError(f"This connection is limited to dataset {self.dataset_id!r}.")
        return dataset_id

    def _dataset(self, value: Any) -> tuple[list[_Column], dict[str, Any]]:
        dataset_id = self._normalize_dataset_id(value)
        if dataset_id in self._datasets:
            return self._datasets[dataset_id]
        url = f"https://{self.domain}/api/views/{urllib.parse.quote(dataset_id, safe='')}.json"
        payload = self._request(url)
        raw_columns = payload.get("columns") if isinstance(payload, dict) else None
        if not raw_columns:
            raise ValueError(f"Socrata returned no columns for dataset {dataset_id!r} on {self.domain}.")
        columns = []
        for item in raw_columns:
            field = str((item or {}).get("fieldName") or "").strip()
            if not field:
                continue
            data_type = str(item.get("dataTypeName") or "text").strip()
            columns.append(_Column(
                name=field,
                label=str(item.get("name") or field).strip(),
                source_type=data_type,
                kind=_kind(data_type),
                description=str(item.get("description") or "").strip(),
            ))
        if not columns:
            raise ValueError(f"Dataset {dataset_id!r} has no readable columns.")
        info: dict[str, Any] = {
            "dataset_id": dataset_id,
            "name": str(payload.get("name") or dataset_id).strip(),
            "description": str(payload.get("description") or "").strip(),
        }
        updated = payload.get("rowsUpdatedAt")
        if isinstance(updated, (int, float)):
            info["updated_at"] = datetime.fromtimestamp(float(updated), tz=timezone.utc).isoformat()
        self._datasets[dataset_id] = (columns, info)
        return columns, info

    def get_metadata(self, path: list[str]) -> dict[str, Any]:
        if not path:
            return {}
        columns, info = self._dataset(path[-1])
        description = ": ".join(filter(None, [info["name"], info["description"]]))
        metadata: dict[str, Any] = {
            "dataset_id": info["dataset_id"],
            "columns": [
                {"name": column.name, "type": column.source_type, "is_dttm": column.kind == "datetime",
                 "description": column.description or column.label}
                for column in columns
            ],
        }
        if description:
            metadata["description"] = description
        if info.get("updated_at"):
            metadata["updated_at"] = info["updated_at"]
        return metadata

    def get_column_types(self, source_table: str) -> dict[str, Any]:
        metadata = self.get_metadata([source_table])
        result: dict[str, Any] = {"columns": metadata.get("columns", [])}
        if metadata.get("description"):
            result["description"] = metadata["description"]
        return result

    # -- Rows -----------------------------------------------------------------

    def _get_rows(self, dataset_id: str, params: dict[str, Any], limit: int) -> list[dict[str, Any]]:
        url = f"https://{self.domain}/resource/{urllib.parse.quote(dataset_id, safe='')}.json"
        rows: list[dict[str, Any]] = []
        offset = 0
        while len(rows) < limit:
            page_size = min(_PAGE_SIZE, limit - len(rows))
            payload = self._request(url, {**params, "$limit": page_size, "$offset": offset})
            if not isinstance(payload, list):
                raise ValueError(f"Socrata returned an unexpected row payload for dataset {dataset_id!r}.")
            rows.extend(row for row in payload if isinstance(row, dict))
            if len(payload) < page_size:
                break
            offset += len(payload)
            self._report_progress(f"Loaded {len(rows):,} rows from {dataset_id}…")
        return rows[:limit]

    @staticmethod
    def _value(row: dict[str, Any], column: _Column) -> Any:
        raw = row.get(column.name)
        if raw is None:
            return None
        if column.kind == "point":
            if isinstance(raw, dict):
                latitude, longitude = raw.get("latitude"), raw.get("longitude")
                if latitude is not None and longitude is not None:
                    return f"{latitude}, {longitude}"
            return json.dumps(raw, sort_keys=True) if isinstance(raw, (dict, list)) else str(raw)
        if isinstance(raw, (dict, list)):
            return json.dumps(raw, sort_keys=True)
        return raw

    @staticmethod
    def _column_array(values: list[Any], kind: str) -> pa.Array:
        if kind == "datetime":
            stamps = pd.to_datetime(pd.Series(values, dtype="object"), errors="coerce", utc=True,
                                    format="mixed").dt.tz_localize(None)
            return pa.array(stamps, type=pa.timestamp("us"), from_pandas=True)
        if kind == "bool":
            def as_bool(value: Any) -> bool | None:
                if value is None:
                    return None
                if isinstance(value, str):
                    return value.strip().lower() in ("true", "1", "yes")
                return bool(value)
            return pa.array([as_bool(value) for value in values], type=pa.bool_())
        if kind == "number":
            numbers = pd.to_numeric(pd.Series(values, dtype="object"), errors="coerce")
            present = numbers.dropna()
            if len(present) and all(float(value).is_integer() for value in present):
                return pa.array(numbers.astype("Int64"), type=pa.int64(), from_pandas=True)
            return pa.array(numbers.astype("float64"), type=pa.float64(), from_pandas=True)
        return pa.array([None if value is None else str(value) for value in values], type=pa.string())

    def _rows_to_arrow(self, rows: list[dict[str, Any]], columns: list[_Column]) -> pa.Table:
        return pa.table({
            column.name: self._column_array([self._value(row, column) for row in rows], column.kind)
            for column in columns
        })

    def fetch_data_as_arrow(self, source_table: str, import_options: dict[str, Any] | None = None) -> pa.Table:
        options = import_options or {}
        dataset_id = self._normalize_dataset_id(source_table)
        columns, _ = self._dataset(dataset_id)
        by_name = {column.name: column for column in columns}
        size = options.get("size")
        limit = min(size, MAX_IMPORT_ROWS) if isinstance(size, int) and size > 0 else MAX_IMPORT_ROWS
        selected = [str(name) for name in options.get("columns") or []]
        unknown = [name for name in selected if name not in by_name]
        if unknown:
            raise ValueError(f"Unknown column(s) {unknown} for dataset {dataset_id!r}.")
        fields = [by_name[name] for name in dict.fromkeys(selected)] or columns
        params: dict[str, Any] = {}
        if selected:
            params["$select"] = ",".join(field.name for field in fields)
        where = self._compile_filters(by_name, [
            {"column": item.get("column"), "op": item.get("operator") or item.get("op"), "value": item.get("value")}
            for item in options.get("source_filters") or []
        ])
        if where:
            params["$where"] = where
        order = []
        for name in options.get("sort_columns") or []:
            if str(name) not in by_name:
                raise ValueError(f"Unknown sort column {name!r} for dataset {dataset_id!r}.")
            order.append(f"{name} {'DESC' if str(options.get('sort_order') or 'asc').lower() == 'desc' else 'ASC'}")
        if order:
            params["$order"] = ", ".join(order)
        logger.info("Fetching Socrata dataset %s from %s (limit %d)", dataset_id, self.domain, limit)
        rows = self._get_rows(dataset_id, params, limit)
        return self._rows_to_arrow(rows, fields)

    # -- Structured queries ---------------------------------------------------

    def _local_query(self, source_table: str, query: dict[str, Any], limit: int,
                     scan_rows: int) -> tuple[pa.Table, bool]:
        """Push filters to the portal, then project/group/aggregate the rows in DuckDB."""
        import duckdb

        dataset_id = self._normalize_dataset_id(source_table)
        columns, _ = self._dataset(dataset_id)
        known = {column.name for column in columns}
        filters = query.get("filters") or []
        grouped = bool(query.get("group_by") or query.get("aggregates"))
        needed = [*(query.get("columns") or []), *(query.get("group_by") or []),
                  *(agg.get("column") for agg in query.get("aggregates") or [] if isinstance(agg, dict)),
                  *(item.get("column") for item in query.get("order_by") or [] if isinstance(item, dict))]
        selected = [name for name in dict.fromkeys(needed) if name in known]
        unknown = [name for name in (query.get("columns") or []) + (query.get("group_by") or []) if name not in known]
        if unknown:
            raise ValueError(f"Unknown columns {unknown} for dataset {dataset_id!r}.")
        if not selected:
            selected = [columns[0].name] if grouped else [column.name for column in columns]
        options: dict[str, Any] = {
            "columns": selected,
            "source_filters": [{"column": item.get("column"), "operator": item.get("op") or item.get("operator"),
                                "value": item.get("value")} for item in filters],
        }
        sortable = [item for item in query.get("order_by") or [] if isinstance(item, dict)]
        pushable = (not grouped and len({str(item.get("dir", "asc")).lower() for item in sortable}) <= 1
                    and all(item.get("column") in known for item in sortable))
        if pushable:
            options["size"] = limit
            if sortable:
                options["sort_columns"] = [item["column"] for item in sortable]
                options["sort_order"] = str(sortable[0].get("dir", "asc")).lower()
        else:
            options["size"] = scan_rows + 1
        arrow = self.fetch_data_as_arrow(dataset_id, options)
        capped = not pushable and arrow.num_rows > scan_rows
        if capped:
            arrow = arrow.slice(0, scan_rows)
        # The portal already applied the filters exactly; re-filtering locally would re-check labels.
        local = {**query, "filters": []}
        sql = probe_utils.compile_probe_sql(local, limit, relation="t", dialect=probe_utils.DUCKDB, strict=True)
        with duckdb.connect(config=probe_utils.duckdb_query_config()) as connection:
            connection.register("t", arrow)
            return connection.execute(sql).fetch_arrow_table(), capped

    def query_data_as_arrow(self, source_table: str, query: dict[str, Any], limit: int) -> pa.Table:
        if isinstance(limit, bool) or not isinstance(limit, int) or limit < 1:
            raise ValueError("Structured query limit must be a positive integer.")
        result, capped = self._local_query(source_table, query, limit, _AGGREGATE_SCAN_ROWS)
        if capped:
            raise ValueError(f"More than {_AGGREGATE_SCAN_ROWS:,} rows match; add filters or select fewer rows "
                             "so the aggregate can be computed.")
        return result

    def probe(self, path: list[str], query: dict[str, Any]) -> dict[str, Any]:
        if not path:
            return {"error": "probe requires a non-empty table path"}
        query = query or {}
        out_limit = probe_utils.clamp_probe_limit(query.get("limit"))
        try:
            table, capped = self._local_query(path[-1], query, out_limit, probe_utils.PROBE_SCAN_ROWS)
        except (ValueError, requests.RequestException) as exc:
            return {"error": f"probe failed: {exc}"}
        note = (f"computed over the first {probe_utils.PROBE_SCAN_ROWS:,} matching rows only (approximate)"
                if capped else None)
        return probe_utils.shape_probe_payload(table, out_limit, exact=not capped, extra_note=note)

    # -- SoQL -----------------------------------------------------------------

    def _compile_filters(self, by_name: dict[str, _Column], items: list[dict[str, Any]]) -> str:
        clauses: list[str] = []
        for item in items:
            name = str(item.get("column") or "")
            column = by_name.get(name)
            if column is None:
                raise ValueError(f"Unknown filter column {name!r}; use one of the dataset's field names.")
            op = str(item.get("op") or "").strip().upper().replace(" ", "_")
            value = item.get("value")
            if op in {"IS_NULL", "ISNULL"}:
                clauses.append(f"{name} IS NULL")
                continue
            if op in {"IS_NOT_NULL", "ISNOTNULL"}:
                clauses.append(f"{name} IS NOT NULL")
                continue
            if op in {"IN", "NOT_IN"}:
                values = list(value) if isinstance(value, (list, tuple)) else [value]
                if not values:
                    raise ValueError(f"Filter {name!r} with IN needs at least one value.")
                literals = ", ".join(_soql_literal(entry, column) for entry in values)
                clauses.append(f"{name} {'NOT IN' if op == 'NOT_IN' else 'IN'} ({literals})")
                continue
            if op in {"LIKE", "ILIKE"}:
                pattern = str(value or "")
                if op == "ILIKE":
                    # SoQL LIKE is case-sensitive, so lower both sides for ILIKE.
                    clauses.append(f"lower({name}) LIKE {_soql_literal(pattern.lower(), column)}")
                else:
                    clauses.append(f"{name} LIKE {_soql_literal(pattern, column)}")
                continue
            if op not in _COMPARISONS:
                raise ValueError(f"Unsupported filter operator {op!r} on {name!r}; "
                                 "use EQ, NEQ, GT, GTE, LT, LTE, IN, NOT IN, LIKE or IS NULL.")
            clauses.append(f"{name} {_COMPARISONS[op]} {_soql_literal(value, column)}")
        return " AND ".join(clauses)
