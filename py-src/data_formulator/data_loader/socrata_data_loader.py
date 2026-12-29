# Copyright (c) Microsoft Corporation.
# Licensed under the MIT License.

"""SocrataDataLoader — datasets on Socrata open-data portals, read through SODA 2.1.

Each published dataset is one catalog leaf, addressed by its four-by-four id
(``erm2-nwe9``). A structured query (columns, filters, grouping, aggregates,
ordering, limit) compiles to one SoQL request, so the portal computes the
result over the whole dataset. Column names are the dataset's API field names,
which is what SoQL accepts in ``$select``, ``$where``, ``$group`` and ``$order``.
"""

from __future__ import annotations

import json
import logging
import math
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
from data_formulator.data_loader.external_data_loader import MAX_IMPORT_ROWS, ExternalDataLoader, PartialListing
from data_formulator.data_loader.safe_http import get_following_safe_redirects
from data_formulator.data_loader.query_runtime import check_cancelled
from data_formulator.security.sanitize import sanitize_error_message

logger = logging.getLogger(__name__)

_REQUEST_TIMEOUT_SECONDS = 120
_PAGE_SIZE = 20_000          # SODA caps $limit at 50,000; 20k keeps one page cheap to parse
_CATALOG_PAGE_SIZE = 500
_CATALOG_MAX_DATASETS = 5_000
_MAX_RETRIES = 3
_DATASET_ID_RE = re.compile(r"^[a-z0-9]{4}-[a-z0-9]{4}$")

_NUMBER_TYPES = {"number", "money", "percent", "double", "integer"}
_DATE_TYPES = {"calendar_date", "date", "datetime", "timestamp"}
_BOOL_TYPES = {"checkbox", "boolean"}
_POINT_TYPES = {"point", "location", "polygon", "multipolygon", "line"}
_COMPARISONS = {"EQ": "=", "NEQ": "!=", "GT": ">", "GTE": ">=", "LT": "<", "LTE": "<="}
_AGGREGATES = {"count", "count_distinct", "sum", "avg", "min", "max"}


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
            or parsed.query or parsed.fragment
            or "." not in host):
        raise ValueError("Enter a portal domain such as data.cityofnewyork.us, without a path or a port.")
    return host


def _ident(name: str) -> str:
    """Quote a field name for SoQL; backticks also allow ``:@computed_region_…`` columns."""
    if "`" in name:
        raise ValueError(f"Unsupported column name {name!r}.")
    return f"`{name}`"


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
        if isinstance(value, int):
            # Exact path: routing a large int through float() would
            # silently round it before it reaches the SoQL literal.
            return str(value)
        try:
            number = float(value)
        except (TypeError, ValueError) as exc:
            raise ValueError(f"Filter {column.name!r} expects a number, not {value!r}.") from exc
        if not math.isfinite(number):
            raise ValueError(f"Filter {column.name!r} expects a finite number, not {value!r}.")
        return str(int(number)) if number.is_integer() else repr(number)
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
                "Socrata runs column selection, filters, grouping, aggregates (count, count_distinct, sum, avg, "
                "min, max), ordering and row limits on the portal as SoQL, so results cover the whole dataset. "
                "Grouped queries over very large datasets can time out on the portal; filter first, for example "
                "to a date range. Column names are the dataset's API field names; their human labels appear in "
                "the column descriptions."
            ),
        }

    def __init__(self, params: dict[str, Any]):
        self.params = params
        self.domain = normalize_portal_domain(params.get("domain"))
        self.app_token = str(params.get("app_token") or "").strip()
        self.dataset_id = str(params.get("dataset_id") or "").strip().lower()
        self._session = requests.Session()
        self._session.headers.update({"Accept": "application/json"})
        # The app token is sent per request (see _request), never as a session header that redirects would carry.
        self._datasets: dict[str, tuple[list[_Column], dict[str, Any]]] = {}

    # -- HTTP -----------------------------------------------------------------

    def _request(self, url: str, params: dict[str, Any] | None = None) -> Any:
        response = None
        for attempt in range(_MAX_RETRIES + 1):
            check_cancelled()
            try:
                response = get_following_safe_redirects(
                    self._session, url, params=params, timeout=_REQUEST_TIMEOUT_SECONDS,
                    credential_headers={"X-App-Token": self.app_token} if self.app_token else None,
                    credential_host=self.domain,
                )
            except requests.Timeout as exc:
                raise ValueError(f"Socrata did not answer within {_REQUEST_TIMEOUT_SECONDS} seconds on {self.domain}. "
                                 "Add filters (for example a date range) or select fewer rows.") from exc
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
        if status == 429:
            return (f"Socrata throttled the request (429) on {self.domain}: {detail or 'rate limit'}. "
                    "Wait a moment, narrow the query, or add an app token.").strip()
        if status == 503:
            # Socrata also answers 503 when a query times out or a function does not fit a column's type.
            return (f"Socrata could not run the query (503) on {self.domain}: {detail or 'service unavailable'}. "
                    "A large dataset may need filters (for example a date range), or an operation may not fit "
                    "the column's type; without an app token this can also be throttling.").strip()
        if status == 400:
            return f"Socrata rejected the query (400): {detail or 'malformed SoQL'}".strip()
        return f"Socrata request failed ({status}) on {self.domain}: {detail or 'unknown error'}"

    # -- Catalog --------------------------------------------------------------

    def test_connection(self) -> bool:
        if self.dataset_id:
            # Validate the pinned dataset itself, like the CKAN loader does;
            # a catalog probe alone would pass a nonexistent dataset id.
            self._dataset(self.dataset_id)
        else:
            self._catalog_page(0, 1)
        return True

    def _catalog_page(self, offset: int, limit: int, query: str | None = None) -> dict[str, Any]:
        # The portal's own catalog: the US-wide one misses some portals (Seattle) and every EU one, and
        # without domains/search_context a portal also lists datasets federated from other portals.
        params: dict[str, Any] = {"domains": self.domain, "search_context": self.domain,
                                  "limit": limit, "offset": offset, "only": "datasets"}
        if query:
            params["q"] = query
        payload = self._request(f"https://{self.domain}/api/catalog/v1", params)
        if not isinstance(payload, dict):
            raise ValueError(f"{self.domain} did not return a Socrata catalog; check the portal domain.")
        return payload

    def list_namespace(self, table_filter: str | None = None) -> list[dict[str, Any]]:
        if self.dataset_id:
            self._datasets.pop(self.dataset_id, None)
        return self.list_tables(table_filter)

    def list_tables(self, table_filter: str | None = None) -> list[dict[str, Any]]:
        needle = (table_filter or "").strip()
        if self.dataset_id:
            # Fetch a pinned dataset directly: the catalog scan stops at _CATALOG_MAX_DATASETS.
            _columns, info = self._dataset(self.dataset_id)
            metadata: dict[str, Any] = {"dataset_id": self.dataset_id}
            if info["name"] and info["name"] != self.dataset_id:
                metadata["display_name"] = info["name"]
            if info["description"]:
                metadata["description"] = info["description"]
            if info.get("updated_at"):
                metadata["updated_at"] = info["updated_at"]
            if needle:
                haystack = " ".join([self.dataset_id, info["name"], info["description"]]).lower()
                if needle.lower() not in haystack:
                    return []
            return [{"name": self.dataset_id, "table_key": self.dataset_id,
                     "path": [self.dataset_id], "metadata": metadata}]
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
            if offset >= _CATALOG_MAX_DATASETS and (not isinstance(total, int) or offset < total):
                return PartialListing(tables)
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

    def inspect_table(self, table: dict[str, Any]) -> dict[str, Any]:
        self._datasets.pop(table["table_key"], None)
        return super().inspect_table(table)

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
    def _value(row: dict[str, Any], key: str, kind: str) -> Any:
        raw = row.get(key)
        if raw is None:
            return None
        if kind == "point":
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
        if kind in ("number", "integer", "float"):
            numbers = pd.to_numeric(pd.Series(values, dtype="object"), errors="coerce")
            present = numbers.dropna()
            if kind == "integer" or (kind == "number" and len(present)
                                     and all(float(value).is_integer() for value in present)):
                return pa.array(numbers.astype("Int64"), type=pa.int64(), from_pandas=True)
            return pa.array(numbers.astype("float64"), type=pa.float64(), from_pandas=True)
        return pa.array([None if value is None else str(value) for value in values], type=pa.string())

    def _rows_to_arrow(self, rows: list[dict[str, Any]], outputs: list[tuple[str, str, str]]) -> pa.Table:
        return pa.table({
            name: self._column_array([self._value(row, key, kind) for row in rows], kind)
            for name, key, kind in outputs
        })

    def fetch_data_as_arrow(self, source_table: str, import_options: dict[str, Any] | None = None) -> pa.Table:
        options = import_options or {}
        size = options.get("size")
        limit = min(size, MAX_IMPORT_ROWS) if isinstance(size, int) and size > 0 else MAX_IMPORT_ROWS
        query = options.get("structured_query")
        if query is None:
            query = probe_utils.query_from_import_options(options)
        return self.query_data_as_arrow(source_table, query, limit)

    # -- Structured queries ---------------------------------------------------

    def query_data_as_arrow(self, source_table: str, query: dict[str, Any], limit: int) -> pa.Table:
        if isinstance(limit, bool) or not isinstance(limit, int) or limit < 1:
            raise ValueError("Structured query limit must be a positive integer.")
        query = query or {}
        if query.get("native") is not None:
            self.check_native_query(query["native"])
        dataset_id = self._normalize_dataset_id(source_table)
        params, outputs = self._compile_query(dataset_id, query, limit)
        logger.info("Querying Socrata dataset %s on %s (limit %d)", dataset_id, self.domain, limit)
        return self._rows_to_arrow(self._get_rows(dataset_id, params, limit), outputs)

    def probe(self, path: list[str], query: dict[str, Any]) -> dict[str, Any]:
        if not path:
            return {"error": "probe requires a non-empty table path"}
        query = query or {}
        out_limit = probe_utils.clamp_probe_limit(query.get("limit"))
        try:
            table = self.query_data_as_arrow(path[-1], query, out_limit)
        except (ValueError, requests.RequestException) as exc:
            return {"error": f"probe failed: {exc}"}
        return probe_utils.shape_probe_payload(table, out_limit, exact=True)

    # -- SoQL -----------------------------------------------------------------

    def _compile_query(self, dataset_id: str, query: dict[str, Any],
                       limit: int) -> tuple[dict[str, Any], list[tuple[str, str, str]]]:
        """Compile a structured query to SoQL parameters and its (result name, row key, kind) outputs."""
        columns, _ = self._dataset(dataset_id)
        by_name = {column.name: column for column in columns}

        def known(name: Any, role: str) -> _Column:
            column = by_name.get(str(name or ""))
            if column is None:
                raise ValueError(f"Unknown {role} column {name!r} for dataset {dataset_id!r}; "
                                 "use the dataset's field names.")
            return column

        selected = [known(name, "selected") for name in dict.fromkeys(query.get("columns") or [])]
        group_by = [known(name, "group_by") for name in dict.fromkeys(query.get("group_by") or [])]
        aggregates = query.get("aggregates") or []
        params: dict[str, Any] = {}
        if group_by or aggregates:
            select = [_ident(column.name) for column in group_by]
            outputs = [(column.name, column.name, column.kind) for column in group_by]
            orderable = {column.name: _ident(column.name) for column in group_by}
            for index, aggregate in enumerate(aggregates):
                if not isinstance(aggregate, dict):
                    raise ValueError("Each aggregate must be an object with op and column.")
                op = str(aggregate.get("op") or "").strip().lower()
                if op not in _AGGREGATES:
                    raise ValueError(f"Unsupported aggregate {op!r}; use count, count_distinct, sum, avg, min or max.")
                column = known(aggregate["column"], "aggregate") if aggregate.get("column") else None
                if column is None and op != "count":
                    raise ValueError(f"Aggregate {op} needs a column.")
                if op in ("sum", "avg") and column.kind != "number":
                    raise ValueError(f"{op} needs a number column; {column.name!r} is {column.source_type}.")
                if column is None:
                    expression = "count(*)"
                elif op == "count_distinct":
                    expression = f"count(distinct {_ident(column.name)})"
                else:
                    expression = f"{op}({_ident(column.name)})"
                # SoQL aliases must be plain identifiers, so results are renamed after the request.
                alias = f"agg_{index}"
                select.append(f"{expression} AS {alias}")
                name = str(aggregate.get("as") or (f"{op}_{column.name}" if column else op))
                kind = "integer" if op in ("count", "count_distinct") else "float" if op == "avg" else column.kind
                outputs.append((name, alias, kind))
                orderable[name] = alias
            params["$select"] = ", ".join(select)
            if group_by:
                params["$group"] = ", ".join(_ident(column.name) for column in group_by)
            ties = [f"{_ident(column.name)} ASC" for column in group_by]
        else:
            if selected:
                params["$select"] = ", ".join(_ident(column.name) for column in selected)
            outputs = [(column.name, column.name, column.kind) for column in selected or columns]
            orderable = {column.name: _ident(column.name) for column in columns}
            ties = [":id ASC"]
        names = [name for name, _, _ in outputs]
        if len(set(names)) != len(names):
            raise ValueError("Each result column needs its own name; set `as` on the aggregates.")
        where = self._compile_filters(by_name, query.get("filters") or [])
        if where:
            params["$where"] = where
        order = []
        for item in query.get("order_by") or []:
            name = str(item.get("column") or "") if isinstance(item, dict) else ""
            if name not in orderable:
                raise ValueError(f"Cannot order by {name or item!r}: use a "
                                 f"{'grouped column or aggregate' if group_by or aggregates else 'dataset column'}.")
            order.append(f"{orderable[name]} {'DESC' if str(item.get('dir') or 'asc').lower() == 'desc' else 'ASC'}")
        if limit > _PAGE_SIZE:
            # Paging with $offset needs a total order, or pages can skip or repeat rows.
            order += [tie for tie in ties if tie.split(" ")[0] not in {entry.split(" ")[0] for entry in order}]
        if order:
            params["$order"] = ", ".join(order)
        return params, outputs

    def _compile_filters(self, by_name: dict[str, _Column], items: list[dict[str, Any]]) -> str:
        clauses: list[str] = []
        for item in items:
            name = str(item.get("column") or "")
            column = by_name.get(name)
            if column is None:
                raise ValueError(f"Unknown filter column {name!r}; use one of the dataset's field names.")
            field = _ident(name)
            op = str(item.get("op") or item.get("operator") or "").strip().upper().replace(" ", "_")
            value = item.get("value")
            if op in {"IS_NULL", "ISNULL"}:
                clauses.append(f"{field} IS NULL")
                continue
            if op in {"IS_NOT_NULL", "ISNOTNULL"}:
                clauses.append(f"{field} IS NOT NULL")
                continue
            if op in {"IN", "NOT_IN"}:
                values = list(value) if isinstance(value, (list, tuple)) else [value]
                if not values:
                    raise ValueError(f"Filter {name!r} with IN needs at least one value.")
                literals = ", ".join(_soql_literal(entry, column) for entry in values)
                clauses.append(f"{field} {'NOT IN' if op == 'NOT_IN' else 'IN'} ({literals})")
                continue
            if op == "BETWEEN":
                if not isinstance(value, (list, tuple)) or len(value) != 2:
                    raise ValueError(f"Filter {name!r} with BETWEEN needs [low, high].")
                clauses.append(f"{field} BETWEEN {_soql_literal(value[0], column)} "
                               f"AND {_soql_literal(value[1], column)}")
                continue
            if op == "LIKE":
                clauses.append(f"{field} LIKE {_soql_literal(str(value or ''), column)}")
                continue
            if op == "ILIKE":
                # As in the shared SQL compiler, ILIKE means "contains, ignoring case"; SoQL LIKE is case-sensitive.
                clauses.append(f"lower({field}) LIKE {_soql_literal('%' + str(value or '').lower() + '%', column)}")
                continue
            if op not in _COMPARISONS:
                raise ValueError(f"Unsupported filter operator {op!r} on {name!r}; "
                                 "use EQ, NEQ, GT, GTE, LT, LTE, IN, NOT IN, BETWEEN, LIKE, ILIKE or IS NULL.")
            clauses.append(f"{field} {_COMPARISONS[op]} {_soql_literal(value, column)}")
        return " AND ".join(clauses)
