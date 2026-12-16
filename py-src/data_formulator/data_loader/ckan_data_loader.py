# Copyright (c) Microsoft Corporation.
# Licensed under the MIT License.

"""CkanDataLoader — resources published on CKAN open-data portals, read through the Action API.

A CKAN portal (data.gov.au, open.canada.ca, data.boston.gov, …) publishes
datasets that each hold resources. Every resource the app can read is a catalog
leaf under its dataset, addressed by its resource id:

* DataStore resources are tables on the portal. A structured query compiles to
  one PostgreSQL SELECT for ``datastore_search_sql``, so the portal computes the
  result over the whole table. Portals that disable SQL search get
  ``datastore_search`` with equality filters pushed down, and the rest is
  computed locally over the matching rows.
* CSV, TSV, Excel, JSON and Parquet files are downloaded once per connection and
  queried in DuckDB.
"""

from __future__ import annotations

import json
import logging
import re
import tempfile
import time
import urllib.parse
from dataclasses import dataclass
from pathlib import Path
from typing import Any

import pandas as pd
import pyarrow as pa
import requests

from data_formulator.data_loader import probe_utils
from data_formulator.data_loader.external_data_loader import MAX_IMPORT_ROWS, CatalogNode, ExternalDataLoader
from data_formulator.data_loader.query_runtime import check_cancelled
from data_formulator.data_loader.safe_http import get_following_safe_redirects
from data_formulator.security.sanitize import sanitize_error_message
from data_formulator.security.url_allowlist import reject_cloud_metadata_host

logger = logging.getLogger(__name__)

_REQUEST_TIMEOUT_SECONDS = 120
_PAGE_SIZE = 10_000            # DataStore caps a response at ckan.datastore.search.rows_max (32,000 by default)
_CATALOG_PAGE_SIZE = 500       # package_search caps rows at 1,000
_CATALOG_MAX_DATASETS = 2_000
_LOCAL_SCAN_MAX = 500_000      # rows read to compute a query locally when the portal has no SQL search
_MAX_DOWNLOAD_BYTES = 512 * 1024 * 1024
_PREVIEW_BYTES = 1024 * 1024
_MAX_RETRIES = 3
_MAX_REDIRECTS = 5
_USER_AGENT = "DataFormulator (+https://github.com/microsoft/data-formulator)"
_RESOURCE_ID_RE = re.compile(r"^[A-Za-z0-9][A-Za-z0-9_-]{0,99}$")
_HIDDEN_FIELDS = {"_id", "_full_text"}

_INTEGER_TYPES = {"int", "int2", "int4", "int8", "integer", "smallint", "bigint", "long"}
_NUMBER_TYPES = {"numeric", "decimal", "float", "float4", "float8", "double", "double precision", "real", "number"}
_DATE_TYPES = {"date", "datetime", "timestamp", "timestamptz"}
_BOOL_TYPES = {"bool", "boolean"}
_AGGREGATES = {"count", "count_distinct", "sum", "avg", "min", "max"}
_FILE_EXTENSIONS = {"csv": "csv", "tsv": "tsv", "parquet": "parquet", "xlsx": "excel", "xls": "excel",
                    "json": "json", "jsonl": "jsonl"}


def normalize_site_url(value: Any) -> str:
    """Return the root URL of a CKAN portal, or raise ``ValueError``.

    Portals may live under a path (``https://open.canada.ca/data``), so the path
    is kept; a pasted API, dataset or organization page is cut back to the root.
    """
    text = str(value or "").strip()
    if not text:
        raise ValueError("Enter the portal URL, e.g. https://data.gov.au/data")
    if "://" not in text:
        text = "https://" + text
    parsed = urllib.parse.urlparse(text)
    host = (parsed.hostname or "").lower()
    if (parsed.scheme not in ("http", "https") or parsed.username or parsed.password
            or parsed.query or parsed.fragment or not host or ("." not in host and host != "localhost")):
        raise ValueError("Enter a portal URL such as https://data.gov.au/data, without a query string.")
    path = re.split(r"/(?:api|dataset|organization|group)(?:/|$)", parsed.path, maxsplit=1)[0].rstrip("/")
    netloc = host if parsed.port is None else f"{host}:{parsed.port}"
    return f"{parsed.scheme}://{netloc}{path}"


def _slug(value: Any, segment: str) -> str:
    """A dataset or organization name, also when a page URL (``…/dataset/<name>``) is pasted."""
    text = str(value or "").strip().rstrip("/")
    match = re.search(rf"/{segment}/([^/?#]+)", text)
    return urllib.parse.unquote(match.group(1)) if match else text


def _solr_phrase(value: str) -> str:
    """Escape a value for a Solr quoted phrase (``fq=field:"…"``).

    Inside a quoted phrase only the quote and the escape character itself
    are special, so backslash-escape both; every other character, Solr
    operators included, stays literal and cannot break out of the phrase.
    """
    return value.replace("\\", "\\\\").replace('"', '\\"')


def _kind(data_type: Any) -> str:
    text = str(data_type or "").strip().lower()
    if text.startswith("_") or text.endswith("[]"):
        return "text"  # PostgreSQL arrays
    if text in _INTEGER_TYPES:
        return "integer"
    if text in _NUMBER_TYPES or text.startswith("numeric"):
        return "number"
    if text in _DATE_TYPES or text.startswith("timestamp"):
        return "datetime"
    if text in _BOOL_TYPES:
        return "bool"
    return "text"


def file_kind(resource: dict[str, Any]) -> str | None:
    """How a resource file is read, from its free-text format or its URL, or ``None`` if it is not tabular."""
    url = str(resource.get("url") or "")
    if urllib.parse.urlparse(url).scheme not in ("http", "https"):
        return None
    name = urllib.parse.urlparse(url).path.lower().rsplit("/", 1)[-1]
    extension = _FILE_EXTENSIONS.get(name.rsplit(".", 1)[-1]) if "." in name else None
    tokens = set(re.findall(r"[a-z0-9]+", str(resource.get("format") or "").lower()))
    if tokens & {"geojson", "zip", "gz", "kml", "shp"}:
        return None
    for kind, names in (("parquet", {"parquet"}), ("tsv", {"tsv"}), ("csv", {"csv"}),
                        ("excel", {"xlsx", "xls", "excel"})):
        if tokens & names:
            return kind
    # A "JSON" resource is often an API response rather than records; read it only when it is a file.
    return extension


def _text(value: Any) -> str:
    return str(value or "").strip()


@dataclass(frozen=True)
class _Column:
    name: str
    source_type: str
    kind: str
    label: str = ""
    description: str = ""


class _CkanError(ValueError):
    def __init__(self, message: str, status: int):
        super().__init__(message)
        self.status = status


class CkanDataLoader(ExternalDataLoader):
    DISPLAY_NAME = "CKAN Open Data"
    DESCRIPTION = "Load published datasets from a CKAN open-data portal such as data.gov.au or open.canada.ca."
    AUTH_GUIDE = "ckan.md"
    QUERY_EXECUTION = "server_query"
    IDENTITY_PARAMS = ("url",)

    @staticmethod
    def list_params() -> list[dict[str, Any]]:
        return [
            {"name": "url", "type": "string", "required": True, "tier": "connection",
             "description": "Portal URL, e.g. https://data.gov.au/data or https://data.boston.gov"},
            {"name": "api_token", "type": "string", "required": False, "sensitive": True, "tier": "auth",
             "description": "Optional CKAN API token; needed only for private datasets"},
            {"name": "organization", "type": "string", "required": False, "tier": "filter",
             "description": "List only one organization's datasets, by its URL name (e.g. city-of-boston)"},
            {"name": "dataset", "type": "string", "required": False, "tier": "filter",
             "description": "Open one dataset by its URL name or id (leave empty to list the portal's datasets)"},
        ]

    @staticmethod
    def catalog_hierarchy() -> list[dict[str, str]]:
        return [{"key": "dataset", "label": "Dataset"}, {"key": "table", "label": "Resource"}]

    @classmethod
    def query_capabilities(cls) -> dict[str, Any]:
        return {
            **super().query_capabilities(),
            "guidance": (
                "CKAN DataStore tables run column selection, filters, grouping, aggregates (count, count_distinct, "
                "sum, avg, min, max), ordering and row limits on the portal as one PostgreSQL query when the portal "
                "allows SQL search, so results cover the whole table. Portals without SQL search filter by EQ and IN "
                f"on the portal and compute the rest in the app over at most {_LOCAL_SCAN_MAX:,} matching rows. "
                "File resources (CSV, TSV, Excel, JSON, Parquet) are downloaded once per connection and queried in "
                "the app, so the first query transfers the whole file. Many DataStore tables store every column as "
                "text: sum, avg and numeric comparisons need a numeric column type."
            ),
        }

    def __init__(self, params: dict[str, Any]):
        self.params = params
        self.site_url = normalize_site_url(params.get("url"))
        self.api_token = _text(params.get("api_token"))
        self.organization = _slug(params.get("organization"), "organization")
        self.dataset = _slug(params.get("dataset"), "dataset")
        self._session = requests.Session()
        self._session.headers.update({"Accept": "application/json", "User-Agent": _USER_AGENT})
        self._packages_by_key: dict[str, dict[str, Any]] = {}
        self._resources: dict[str, dict[str, Any]] = {}
        self._datastores: dict[str, tuple[list[_Column], int | None, bool]] = {}
        self._files: dict[str, Path] = {}
        self._heads: dict[str, Path] = {}
        self._downloads: tempfile.TemporaryDirectory | None = None
        self._sql_search: bool | None = None

    @property
    def _host(self) -> str:
        return urllib.parse.urlparse(self.site_url).netloc

    # -- HTTP -----------------------------------------------------------------

    def _action(self, action: str, params: dict[str, Any] | None = None) -> Any:
        url = f"{self.site_url}/api/3/action/{action}"
        response = None
        for attempt in range(_MAX_RETRIES + 1):
            check_cancelled()
            try:
                # The token goes as a per-hop credential for the portal's
                # host only, so a redirect cannot carry it elsewhere, and
                # every redirect target is metadata-checked (as in _open).
                response = get_following_safe_redirects(
                    self._session, url, params=params, timeout=_REQUEST_TIMEOUT_SECONDS,
                    credential_headers={"Authorization": self.api_token} if self.api_token else None,
                    credential_host=urllib.parse.urlparse(self.site_url).hostname,
                )
            except requests.Timeout as exc:
                raise ValueError(f"CKAN did not answer within {_REQUEST_TIMEOUT_SECONDS} seconds on {self._host}. "
                                 "Add filters or select fewer rows.") from exc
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
        if response.status_code >= 400 or not (isinstance(payload, dict) and payload.get("success")):
            message = sanitize_error_message(self._error_text(response.status_code, payload))
            raise _CkanError(message, response.status_code)
        return payload.get("result")

    def _error_text(self, status: int, payload: Any) -> str:
        if not isinstance(payload, dict):
            if status == 429:
                return f"CKAN throttled the request (429) on {self._host}. Wait a moment and retry."
            return (f"{self.site_url} did not answer as a CKAN portal ({status}). Check the portal URL; some "
                    "portals serve CKAN under a path, such as https://open.canada.ca/data.")
        error = payload.get("error")
        if isinstance(error, dict):
            parts = [error.get("message")] if error.get("message") else [
                f"{key}: {value[0] if isinstance(value, list) and value else value}"
                for key, value in error.items() if not key.startswith("__")]
            # PostgreSQL errors arrive with the SQL and a traceback hint; the first line says what went wrong.
            detail = "; ".join(str(part).strip().splitlines()[0] for part in parts if str(part).strip())
        else:
            detail = _text(error)
        if status == 403:
            return (f"CKAN denied access (403) on {self._host}: {detail or 'not authorized'}. "
                    "Private datasets need an API token that can read them.")
        if status == 404:
            return f"CKAN has no such dataset or resource on {self._host} (404): {detail or 'not found'}."
        if status == 409:
            return f"CKAN rejected the request (409) on {self._host}: {detail or 'invalid request'}"
        if status == 429:
            return f"CKAN throttled the request (429) on {self._host}: {detail}. Wait a moment and retry.".strip()
        return f"CKAN request failed ({status}) on {self._host}: {detail or 'unknown error'}"

    # -- Catalog --------------------------------------------------------------

    def test_connection(self) -> bool:
        if self.dataset:
            self._package(self.dataset)
            return True
        result = self._action("package_search", self._search_params(None, 0, 0))
        if self.organization and not (result or {}).get("count"):
            raise ValueError(f"{self._host} has no datasets in organization {self.organization!r}; "
                             "use the organization's URL name, e.g. city-of-boston.")
        return True

    def _search_params(self, query: str | None, start: int, rows: int) -> dict[str, Any]:
        params: dict[str, Any] = {"rows": rows, "start": start}
        if query:
            params["q"] = query
        else:
            params["sort"] = "metadata_modified desc"
        if self.organization:
            params["fq"] = f'organization:"{_solr_phrase(self.organization)}"'
        if self.api_token:
            params["include_private"] = "true"
        return params

    def _remember(self, package: dict[str, Any]) -> dict[str, Any]:
        for key in (package.get("id"), package.get("name")):
            if key:
                self._packages_by_key[str(key)] = package
        for resource in package.get("resources") or []:
            if isinstance(resource, dict) and resource.get("id"):
                self._resources[str(resource["id"])] = {**resource, "_package": package}
        return package

    def _package(self, key: str) -> dict[str, Any]:
        if key not in self._packages_by_key:
            package = self._action("package_show", {"id": key})
            if not isinstance(package, dict):
                raise ValueError(f"CKAN returned no dataset {key!r} on {self._host}.")
            self._remember(package)
            self._packages_by_key[key] = package
        return self._packages_by_key[key]

    def _packages(self, query: str | None) -> list[dict[str, Any]]:
        if self.dataset:
            return [self._package(self.dataset)]
        packages: list[dict[str, Any]] = []
        while len(packages) < _CATALOG_MAX_DATASETS:
            result = self._action("package_search", self._search_params(query, len(packages), _CATALOG_PAGE_SIZE))
            results = [item for item in (result or {}).get("results") or [] if isinstance(item, dict)]
            packages.extend(self._remember(item) for item in results)
            if not results or len(packages) >= int((result or {}).get("count") or 0):
                break
            self._report_progress(f"Listed {len(packages):,} datasets on {self._host}…")
        return packages

    def _leaves(self, package: dict[str, Any]) -> list[dict[str, Any]]:
        """The readable resources of a dataset as ``list_tables`` entries."""
        dataset = _text(package.get("name") or package.get("id"))
        title = _text(package.get("title")) or dataset
        organization = package.get("organization") if isinstance(package.get("organization"), dict) else {}
        tables = []
        for resource in package.get("resources") or []:
            if not isinstance(resource, dict):
                continue
            resource_id = _text(resource.get("id"))
            source = "datastore" if resource.get("datastore_active") else "file" if file_kind(resource) else None
            if not source or not _RESOURCE_ID_RE.match(resource_id):
                continue
            label = _text(resource.get("name")) or f"{title} ({_text(resource.get('format')) or source})"
            metadata: dict[str, Any] = {"resource_id": resource_id, "dataset": dataset, "display_name": label,
                                        "source": source}
            description = ". ".join(filter(None, [title, _text(resource.get("description"))]))
            if description:
                metadata["description"] = description
            if _text(resource.get("format")):
                metadata["format"] = _text(resource.get("format"))
            if organization.get("title") or organization.get("name"):
                metadata["organization"] = _text(organization.get("title") or organization.get("name"))
            updated = resource.get("last_modified") or resource.get("metadata_modified") or package.get("metadata_modified")
            if updated:
                metadata["updated_at"] = str(updated)
            tables.append({"name": resource_id, "table_key": resource_id, "path": [dataset, resource_id],
                           "metadata": metadata})
        return tables

    def list_tables(self, table_filter: str | None = None) -> list[dict[str, Any]]:
        needle = _text(table_filter)
        tables = [leaf for package in self._packages(None if self.dataset else needle or None)
                  for leaf in self._leaves(package)]
        if self.dataset and needle:
            tables = [table for table in tables
                      if needle.lower() in f"{table['name']} {table['metadata']['display_name']}".lower()]
        return tables

    def ls(self, path: list[str] | None = None, filter: str | None = None) -> list[CatalogNode]:
        path = path or []
        levels = self.effective_hierarchy()
        if len(path) >= len(levels):
            return []
        if levels[len(path)]["key"] == "dataset":
            nodes = []
            for package in self._packages(_text(filter) or None):
                if not self._leaves(package):
                    continue
                name, title = _text(package.get("name") or package.get("id")), _text(package.get("title"))
                nodes.append(CatalogNode(name=name, node_type="namespace", path=[name],
                                         metadata={"display_name": title} if title and title != name else None))
            return nodes
        package = self._package(self.dataset or (path[0] if path else ""))
        needle = _text(filter).lower()
        return [CatalogNode(name=leaf["name"], node_type="table", path=path + [leaf["name"]], metadata=leaf["metadata"])
                for leaf in self._leaves(package)
                if not needle or needle in f"{leaf['name']} {leaf['metadata']['display_name']}".lower()]

    def _resource(self, value: Any) -> dict[str, Any]:
        resource_id = _text(value)
        if not _RESOURCE_ID_RE.match(resource_id):
            raise ValueError(f"{value!r} is not a CKAN resource id.")
        if self.dataset and resource_id not in {
                _text(item.get("id")) for item in self._package(self.dataset).get("resources") or []}:
            raise ValueError(f"This connection is limited to dataset {self.dataset!r}.")
        if resource_id not in self._resources:
            resource = self._action("resource_show", {"id": resource_id})
            if not isinstance(resource, dict):
                raise ValueError(f"CKAN returned no resource {resource_id!r} on {self._host}.")
            self._resources[resource_id] = resource
        return self._resources[resource_id]

    def _datastore(self, resource_id: str) -> tuple[list[_Column], int | None, bool]:
        """The DataStore table's columns, its row count and whether it has the ``_id`` row key."""
        if resource_id not in self._datastores:
            result = self._action("datastore_search", {"resource_id": resource_id, "limit": 0}) or {}
            fields = [item for item in result.get("fields") or [] if isinstance(item, dict) and item.get("id")]
            columns = []
            for item in fields:
                if item["id"] in _HIDDEN_FIELDS:
                    continue
                info = item.get("info") if isinstance(item.get("info"), dict) else {}
                source_type = _text(item.get("type")) or "text"
                columns.append(_Column(name=str(item["id"]), source_type=source_type, kind=_kind(source_type),
                                       label=_text(info.get("label")), description=_text(info.get("notes"))))
            if not columns:
                raise ValueError(f"CKAN returned no columns for resource {resource_id!r} on {self._host}.")
            total = result.get("total")
            self._datastores[resource_id] = (columns, total if isinstance(total, int) else None,
                                             any(item["id"] == "_id" for item in fields))
        return self._datastores[resource_id]

    def get_metadata(self, path: list[str]) -> dict[str, Any]:
        if not path:
            return {}
        resource = self._resource(path[-1])
        package = resource.get("_package") or {}
        metadata: dict[str, Any] = {"resource_id": _text(resource.get("id"))}
        description = ". ".join(filter(None, [_text(package.get("title")), _text(resource.get("name")),
                                              _text(resource.get("description"))]))
        if description:
            metadata["description"] = description
        if _text(resource.get("format")):
            metadata["format"] = _text(resource.get("format"))
        updated = resource.get("last_modified") or resource.get("metadata_modified")
        if updated:
            metadata["updated_at"] = str(updated)
        if resource.get("datastore_active"):
            columns, total, _ = self._datastore(metadata["resource_id"])
            metadata["columns"] = [
                {"name": column.name, "type": column.source_type, "is_dttm": column.kind == "datetime",
                 "description": ": ".join(filter(None, [column.label if column.label != column.name else "",
                                                        column.description]))}
                for column in columns
            ]
            if total is not None:
                metadata["row_count"] = total
        elif _text(resource.get("url")):
            metadata["url"] = _text(resource.get("url"))
        return metadata

    def get_column_types(self, source_table: str) -> dict[str, Any]:
        metadata = self.get_metadata([source_table])
        result: dict[str, Any] = {"columns": metadata.get("columns", [])}
        if metadata.get("description"):
            result["description"] = metadata["description"]
        return result

    # -- Rows -----------------------------------------------------------------

    @staticmethod
    def _column_array(values: list[Any], kind: str) -> pa.Array:
        values = [json.dumps(value, sort_keys=True) if isinstance(value, (dict, list)) else value
                  for value in values]
        if kind == "datetime":
            stamps = pd.to_datetime(pd.Series(values, dtype="object"), errors="coerce", utc=True,
                                    format="mixed").dt.tz_localize(None)
            return pa.array(stamps, type=pa.timestamp("us"), from_pandas=True)
        if kind == "bool":
            return pa.array([None if value is None else value.strip().lower() in ("true", "t", "1", "yes")
                             if isinstance(value, str) else bool(value) for value in values], type=pa.bool_())
        if kind in ("number", "integer"):
            numbers = pd.to_numeric(pd.Series(values, dtype="object"), errors="coerce")
            present = numbers.dropna()
            if kind == "integer" or (len(present) and all(float(value).is_integer() for value in present)):
                return pa.array(numbers.astype("Int64"), type=pa.int64(), from_pandas=True)
            return pa.array(numbers.astype("float64"), type=pa.float64(), from_pandas=True)
        return pa.array([None if value is None else str(value) for value in values], type=pa.string())

    def _records_to_arrow(self, records: list[dict[str, Any]], columns: list[tuple[str, str]]) -> pa.Table:
        return pa.table({name: self._column_array([record.get(name) for record in records], kind)
                         for name, kind in columns})

    def fetch_data_as_arrow(self, source_table: str, import_options: dict[str, Any] | None = None) -> pa.Table:
        options = import_options or {}
        size = options.get("size")
        limit = min(size, MAX_IMPORT_ROWS) if isinstance(size, int) and size > 0 else MAX_IMPORT_ROWS
        query = options.get("structured_query")
        if query is None:
            query = probe_utils.query_from_import_options(options)
        return self.query_data_as_arrow(source_table, query, limit)

    def preview_data(self, source_table: str, import_options: dict[str, Any] | None = None,
                     *, purpose: str = "ui") -> dict[str, Any]:
        resource = self._resource(source_table)
        if resource.get("datastore_active"):
            return super().preview_data(source_table, import_options, purpose=purpose)
        # A preview reads the head of a large CSV instead of downloading all of it.
        path = self._download(resource, head=file_kind(resource) in ("csv", "tsv"))
        return probe_utils.preview_file(self._register_file, str(path), import_options, purpose=purpose)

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

    # -- Structured queries ---------------------------------------------------

    def query_data_as_arrow(self, source_table: str, query: dict[str, Any], limit: int) -> pa.Table:
        if isinstance(limit, bool) or not isinstance(limit, int) or limit < 1:
            raise ValueError("Structured query limit must be a positive integer.")
        query = dict(query or {})
        if query.get("native") is not None:
            self.check_native_query(query["native"])
        resource = self._resource(source_table)
        resource_id = _text(resource.get("id")) or _text(source_table)
        self._last_total_rows = None
        if resource.get("datastore_active"):
            return self._query_datastore(resource_id, query, limit)
        return self._query_file(resource, query, limit)

    def _check_query(self, resource_id: str, query: dict[str, Any], by_name: dict[str, _Column]) -> None:
        def known(name: Any, role: str) -> _Column:
            column = by_name.get(str(name or ""))
            if column is None:
                raise ValueError(f"Unknown {role} column {name!r} for resource {resource_id!r}; "
                                 "use the column names in the resource's metadata.")
            return column

        for name in query.get("columns") or []:
            known(name, "selected")
        for name in query.get("group_by") or []:
            known(name, "group_by")
        for item in query.get("filters") or []:
            known(item.get("column") if isinstance(item, dict) else None, "filter")
        outputs = set(query.get("group_by") or [])
        for aggregate in query.get("aggregates") or []:
            if not isinstance(aggregate, dict):
                raise ValueError("Each aggregate must be an object with op and column.")
            op = _text(aggregate.get("op")).lower()
            if op not in _AGGREGATES:
                raise ValueError(f"Unsupported aggregate {op!r}; use count, count_distinct, sum, avg, min or max.")
            column = known(aggregate["column"], "aggregate") if aggregate.get("column") else None
            if column is None and op != "count":
                raise ValueError(f"Aggregate {op} needs a column.")
            if op in ("sum", "avg") and column.kind not in ("number", "integer"):
                raise ValueError(f"{op} needs a numeric column; {column.name!r} is stored as {column.source_type} "
                                 "on the portal. Load the rows and convert the column instead.")
            outputs.add(str(aggregate.get("as") or (f"{op}_{column.name}" if column else op)))
        grouped = bool(query.get("group_by") or query.get("aggregates"))
        for item in query.get("order_by") or []:
            name = str(item.get("column") or "") if isinstance(item, dict) else ""
            if name not in (outputs if grouped else by_name):
                raise ValueError(f"Cannot order by {name or item!r}: use a "
                                 f"{'grouped column or aggregate' if grouped else 'resource column'}.")

    def _query_datastore(self, resource_id: str, query: dict[str, Any], limit: int) -> pa.Table:
        columns, total, has_id = self._datastore(resource_id)
        by_name = {column.name: column for column in columns}
        self._check_query(resource_id, query, by_name)
        grouped = bool(query.get("group_by") or query.get("aggregates"))
        if not grouped and not query.get("columns"):
            # Name the columns: "*" would also return the DataStore's _id and _full_text.
            query["columns"] = [column.name for column in columns]
        if not grouped and not query.get("filters"):
            self._last_total_rows = total
        logger.info("Querying CKAN resource %s on %s (limit %d)", resource_id, self._host, limit)
        if self._sql_search is not False:
            try:
                table = self._query_sql(resource_id, query, limit, by_name, has_id)
                self._sql_search = True
                return table
            except _CkanError as exc:
                if self._sql_search or exc.status not in (400, 403, 404) or not self._sql_unavailable(resource_id):
                    raise
                logger.info("CKAN portal %s has no SQL search; filtering with datastore_search", self._host)
                self._sql_search = False
        return self._query_search(resource_id, query, limit, by_name, has_id)

    def _sql_unavailable(self, resource_id: str) -> bool:
        """Whether a failed SQL query means the portal does not offer SQL search at all."""
        relation = probe_utils.quote_ident(resource_id, probe_utils.POSTGRES)
        try:
            self._action("datastore_search_sql", {"sql": f"SELECT 1 FROM {relation} LIMIT 0"})
        except _CkanError:
            return True
        return False

    def _query_sql(self, resource_id: str, query: dict[str, Any], limit: int,
                   by_name: dict[str, _Column], has_id: bool) -> pa.Table:
        relation = probe_utils.quote_ident(resource_id, probe_utils.POSTGRES)
        # Paging with OFFSET needs a total order, or pages can skip or repeat rows; the portal's
        # rows_max can be below our page size, so any multi-row query may page.
        grouped = bool(query.get("group_by") or query.get("aggregates"))
        ties = query.get("group_by") if grouped else ["_id"] if has_id else query.get("columns")
        order = list(query.get("order_by") or [])
        ordered = {item.get("column") for item in order}
        order += [{"column": name, "dir": "asc"} for name in ties or [] if name not in ordered]
        records: list[dict[str, Any]] = []
        fields: list[dict[str, Any]] = []
        page = _PAGE_SIZE
        while len(records) < limit:
            size = min(page, limit - len(records))
            sql = probe_utils.compile_probe_sql({**query, "order_by": order}, size, relation=relation,
                                                dialect=probe_utils.POSTGRES, strict=True)
            if records:
                sql += f" OFFSET {len(records)}"
            result = self._action("datastore_search_sql", {"sql": sql}) or {}
            batch = [record for record in result.get("records") or [] if isinstance(record, dict)]
            fields = fields or [item for item in result.get("fields") or [] if isinstance(item, dict)]
            records.extend(batch)
            if result.get("records_truncated") and 0 < len(batch) < size:
                page = len(batch)  # the portal returns at most this many rows per request
            elif len(batch) < size:
                break
            if len(records) < limit:
                self._report_progress(f"Loaded {len(records):,} rows from {resource_id}…")
        outputs = [(str(item["id"]), _kind(item.get("type"))) for item in fields if item.get("id")]
        if not outputs:
            outputs = [(name, by_name[name].kind) for name in query.get("columns") or []]
        return self._records_to_arrow(records[:limit], outputs)

    def _query_search(self, resource_id: str, query: dict[str, Any], limit: int,
                      by_name: dict[str, _Column], has_id: bool) -> pa.Table:
        """Filter by equality on the portal and compute the rest of the query in DuckDB."""
        filters = list(query.get("filters") or [])
        pushed: dict[str, Any] = {}
        for item in filters:
            op, value = _text(item.get("op") or item.get("operator")).upper(), item.get("value")
            values = value if isinstance(value, (list, tuple)) else [value]
            if (op in ("EQ", "IN") and item["column"] not in pushed and values
                    and all(isinstance(entry, (str, int, float, bool)) for entry in values)):
                text = ["true" if entry is True else "false" if entry is False else str(entry) for entry in values]
                pushed[item["column"]] = text if op == "IN" else text[0]
        grouped = bool(query.get("group_by") or query.get("aggregates"))
        order = list(query.get("order_by") or [])
        # Equality filters, ordering and the limit all run on the portal; anything else needs every matching row.
        bounded = not grouped and len(pushed) == len(filters)
        needed = list(dict.fromkeys(
            list(query.get("columns") or []) + list(query.get("group_by") or [])
            + [aggregate["column"] for aggregate in query.get("aggregates") or [] if aggregate.get("column")]
            + [item["column"] for item in filters]
            + [item["column"] for item in order if item.get("column") in by_name]))
        params: dict[str, Any] = {"resource_id": resource_id}
        if needed and not any("," in name for name in needed):
            params["fields"] = ",".join(needed)
        if pushed:
            params["filters"] = json.dumps(pushed)
        if bounded:
            # datastore_search parses this mini-language server-side: it
            # strips one pair of surrounding quotes, validates the field
            # against the resource's known fields, and re-quotes it
            # itself (_parse_sort_clause in CKAN's datastore backend).
            # SQL-style quote doubling here would survive the strip as a
            # doubled quote and fail validation, so the name goes in
            # verbatim inside a single pair of quotes.
            sort = [f'"{item["column"]}" {"desc" if _text(item.get("dir")).lower() == "desc" else "asc"}'
                    for item in order]
            if has_id and limit > _PAGE_SIZE:
                sort.append('"_id" asc')
            if sort:
                params["sort"] = ", ".join(sort)
        elif has_id:
            params["sort"] = '"_id" asc'
        wanted = limit if bounded else _LOCAL_SCAN_MAX + 1
        records: list[dict[str, Any]] = []
        while len(records) < wanted:
            size = min(_PAGE_SIZE, wanted - len(records))
            result = self._action("datastore_search", {**params, "limit": size, "offset": len(records)}) or {}
            total = result.get("total")
            if not bounded and isinstance(total, int) and total > _LOCAL_SCAN_MAX:
                raise ValueError(
                    f"{self._host} does not allow SQL queries, so this query is computed in the app over the "
                    f"matching rows, and {total:,} rows match (more than {_LOCAL_SCAN_MAX:,}). "
                    "Add EQ or IN filters to narrow it, or load fewer rows without grouping.")
            batch = [record for record in result.get("records") or [] if isinstance(record, dict)]
            records.extend(batch)
            if len(batch) < size:
                break
            self._report_progress(f"Loaded {len(records):,} rows from {resource_id}…")
        if not bounded and len(records) > _LOCAL_SCAN_MAX:
            raise ValueError(f"More than {_LOCAL_SCAN_MAX:,} rows match on {self._host}, which does not allow "
                             "SQL queries; add EQ or IN filters to narrow the query.")
        table = self._records_to_arrow(records, [(name, by_name[name].kind) for name in needed or by_name])
        return self._run_duckdb(query, limit, lambda connection: connection.register("t", table))

    # -- Files ----------------------------------------------------------------

    @staticmethod
    def _run_duckdb(query: dict[str, Any], limit: int, register) -> pa.Table:
        import duckdb

        sql = probe_utils.compile_probe_sql(query, limit, dialect=probe_utils.DUCKDB, strict=True)
        with duckdb.connect(config=probe_utils.duckdb_query_config()) as connection:
            register(connection)
            return connection.sql(sql).to_arrow_table()

    @staticmethod
    def _register_file(connection, source: str, *, preview: bool = False):
        if source.lower().endswith((".xlsx", ".xls")):
            frame = pd.read_excel(source)
            frame.columns = [str(name) for name in frame.columns]
            for name in frame.columns:
                if frame[name].dtype == object:
                    # Excel columns can mix numbers and text; keep them as text rather than fail.
                    frame[name] = frame[name].map(lambda value: None if pd.isna(value) else str(value))
            relation = connection.from_arrow(pa.Table.from_pandas(frame, preserve_index=False))
            relation.create_view("t")
            return relation
        return probe_utils.register_file_scan(connection, source, preview=preview)

    def _query_file(self, resource: dict[str, Any], query: dict[str, Any], limit: int) -> pa.Table:
        path = self._download(resource)
        return self._run_duckdb(query, limit, lambda connection: self._register_file(connection, str(path)))

    def _open(self, url: str) -> requests.Response:
        """GET a resource file, following redirects only to hosts that are not cloud metadata endpoints."""
        portal = urllib.parse.urlparse(self.site_url)
        for _ in range(_MAX_REDIRECTS + 1):
            parsed = urllib.parse.urlparse(url)
            if parsed.scheme not in ("http", "https"):
                raise ValueError(f"Cannot download {url!r}: only http and https links can be read.")
            reject_cloud_metadata_host(url)
            # The token belongs to the portal; never send it to the other sites resources link to.
            same_site = (parsed.scheme, parsed.netloc) == (portal.scheme, portal.netloc)
            headers = {"Authorization": self.api_token} if self.api_token and same_site else None
            try:
                response = self._session.get(url, headers=headers, stream=True, allow_redirects=False,
                                             timeout=_REQUEST_TIMEOUT_SECONDS)
            except requests.RequestException as exc:
                raise ValueError(f"Could not download {url}: {exc}") from exc
            if response.is_redirect and response.headers.get("Location"):
                url = urllib.parse.urljoin(url, response.headers["Location"])
                response.close()
                continue
            if response.status_code >= 400:
                response.close()
                raise ValueError(f"Could not download {url} ({response.status_code}); the resource link may be "
                                 "broken or need a login on its own site.")
            return response
        raise ValueError(f"Could not download {url}: too many redirects.")

    def _download(self, resource: dict[str, Any], *, head: bool = False) -> Path:
        """Download a resource file once per connection; ``head`` reads only its first lines."""
        resource_id = _text(resource.get("id"))
        if resource_id in self._files:
            return self._files[resource_id]
        if head and resource_id in self._heads:
            return self._heads[resource_id]
        kind = file_kind(resource)
        if kind is None:
            raise ValueError(f"Resource {resource_id!r} is not a CSV, TSV, Excel, JSON or Parquet file "
                             "and is not in the portal's DataStore.")
        url = _text(resource.get("url"))
        extension = {"excel": "xls" if urllib.parse.urlparse(url).path.lower().endswith(".xls") else "xlsx"}.get(kind, kind)
        if self._downloads is None:
            self._downloads = tempfile.TemporaryDirectory(prefix="df-ckan-")
        full = Path(self._downloads.name) / f"{resource_id}.{extension}"
        target = Path(self._downloads.name) / f"{resource_id}.head.{extension}" if head else full
        written, complete = 0, False
        with self._open(url) as response, open(target, "wb") as out:
            for chunk in response.iter_content(chunk_size=1 << 16):
                check_cancelled()
                out.write(chunk)
                written += len(chunk)
                if head and written >= _PREVIEW_BYTES:
                    break
                if written > _MAX_DOWNLOAD_BYTES:
                    raise ValueError(f"Resource {resource_id!r} is larger than "
                                     f"{_MAX_DOWNLOAD_BYTES // (1024 * 1024)} MB; it cannot be loaded.")
                if written % (16 << 20) < len(chunk):
                    self._report_progress(f"Downloaded {written // (1 << 20):,} MB of {resource_id}…")
            else:
                complete = True
        if complete:
            if target != full:
                target.replace(full)
            self._files[resource_id] = full
            return full
        # Keep whole lines only: the cut can fall in the middle of a row.
        content = target.read_bytes()
        target.write_bytes(content[:content.rfind(b"\n") + 1] or content)
        self._heads[resource_id] = target
        return target
