# Copyright (c) Microsoft Corporation.
# Licensed under the MIT License.

"""Annual World Development Indicators from the World Bank Indicators API v2."""

from __future__ import annotations

import re
from datetime import date
from typing import Any, Iterator

import duckdb
import pyarrow as pa
import requests

from data_formulator.data_loader import probe_utils
from data_formulator.data_loader.external_data_loader import MAX_IMPORT_ROWS, ExternalDataLoader
from data_formulator.data_loader.query_runtime import check_cancelled

_BASE = "https://api.worldbank.org/v2"
_TABLE = "world_development_indicators"
_DEFAULT_COUNTRIES = "CHN,USA,IND"
_INDICATORS = {
    "NY.GDP.MKTP.CD": ("gdp_usd", "GDP (current US dollars)"),
    "FP.CPI.TOTL.ZG": ("inflation_pct", "Inflation, consumer prices (annual %)"),
    "NE.EXP.GNFS.ZS": ("exports_pct_gdp", "Exports of goods and services (% of GDP)"),
}
_SCHEMA = pa.schema([
    ("country", pa.string()), ("country_code", pa.string()), ("year", pa.int32()),
    *((name, pa.float64()) for name, _ in _INDICATORS.values()),
])


def _year(value: Any, default: int) -> int:
    text = "" if value is None else str(value).strip()
    if not text:
        return default
    if not re.fullmatch(r"[0-9]{4}", text) or not 1960 <= int(text) <= date.today().year:
        raise ValueError("World Bank years must be between 1960 and the current year.")
    return int(text)


class WorldBankDataLoader(ExternalDataLoader):
    DISPLAY_NAME = "World Bank"
    DESCRIPTION = "Annual GDP, inflation and exports by economy from the World Bank's World Development Indicators."
    AUTH_GUIDE = "world_bank.md"
    IDENTITY_PARAMS = ("countries", "start_year", "end_year")
    QUERY_EXECUTION = "remote_file_scan"

    @staticmethod
    def list_params() -> list[dict[str, Any]]:
        return [
            {"name": "countries", "type": "string", "required": False, "tier": "connection",
             "default": _DEFAULT_COUNTRIES, "description": "Up to 30 comma-separated World Bank economy codes"},
            {"name": "start_year", "type": "int", "required": False, "tier": "connection",
             "default": 2000, "description": "First year to include (1960 or later)"},
            {"name": "end_year", "type": "int", "required": False, "tier": "connection",
             "description": "Last year to include (defaults to the current year)"},
        ]

    @classmethod
    def query_capabilities(cls) -> dict[str, Any]:
        return {
            **super().query_capabilities(),
            "guidance": (
                "The World Bank API supplies annual observations for the configured economies and years. "
                "Filters, grouping, aggregates, sorting and limits run locally over that complete selection. "
                "Rates are already percentages. Do not sum percentages or mix regional totals with their members."
            ),
        }

    def __init__(self, params: dict[str, Any]):
        codes = str(params.get("countries") or "").strip() or _DEFAULT_COUNTRIES
        self._countries = list(dict.fromkeys(code.strip().upper() for code in codes.split(",")))
        if len(self._countries) > 30 or any(not re.fullmatch("[A-Z]{3}", c) or c == "ALL" for c in self._countries):
            raise ValueError("Enter up to 30 three-letter World Bank codes separated by commas, e.g. CHN,USA,IND.")
        self._start = _year(params.get("start_year"), 2000)
        self._end = _year(params.get("end_year"), date.today().year)
        if self._start > self._end:
            raise ValueError("Start year must not be later than end year.")
        self.params = {**params, "countries": ",".join(self._countries), "start_year": self._start}
        self._economies: dict[str, str] = {}
        self._session = requests.Session()
        self._session.headers.update({"User-Agent": "DataFormulator (+https://github.com/microsoft/data-formulator)"})

    def list_tables(self, table_filter: str | None = None) -> list[dict[str, Any]]:
        columns = [
            {"name": "country", "type": "VARCHAR", "description": "Economy or aggregate name"},
            {"name": "country_code", "type": "VARCHAR", "description": "Three-letter World Bank economy code"},
            {"name": "year", "type": "INTEGER", "description": "Calendar year"},
            *({"name": name, "type": "DOUBLE", "description": f"{label} ({code})"}
              for code, (name, label) in _INDICATORS.items()),
        ]
        description = f"{self.DESCRIPTION} {', '.join(self._countries)}, {self._start}–{self._end}."
        terms = [_TABLE, description, *(c["name"] + " " + c["description"] for c in columns)]
        if (table_filter or "").strip().lower() not in " ".join(terms).lower():
            return []
        return [{"name": _TABLE, "metadata": {
            "_source_name": _TABLE, "display_name": "World Development Indicators",
            "description": description, "columns": columns,
        }}]

    def _records(self, path: str, **params: Any) -> Iterator[dict[str, Any]]:
        # API documentation: https://datahelpdesk.worldbank.org/knowledgebase/articles/898581
        page = 1
        count = 0
        expected = None
        while True:
            check_cancelled()
            response = self._session.get(f"{_BASE}/{path}", params={"format": "json", **params}, timeout=(5, 60))
            response.raise_for_status()
            try:
                payload = response.json()
            except ValueError as exc:
                raise ValueError("World Bank returned an invalid JSON response.") from exc
            # The Indicators API can report a parameter error with HTTP 200.
            if not isinstance(payload, list) or not payload or not isinstance(payload[0], dict):
                raise ValueError("Unexpected World Bank response.")
            meta = payload[0]
            if "message" in meta:
                raise ValueError("World Bank rejected the request. Check the economy codes and years.")
            # Multi-indicator queries return a null sourceid even with source=2.
            if meta.get("sourceid") not in (None, "2", 2):
                raise ValueError("Expected World Development Indicators (source 2).")
            if len(payload) == 2 and page == 1 and meta.get("total") in (0, "0") and payload[1] in (None, []):
                return
            if len(payload) != 2 or not isinstance(payload[1], list):
                raise ValueError("World Bank returned no records. Check the economy codes and years.")
            try:
                pages = int(meta["pages"])
                current = int(meta["page"])
                total = int(meta["total"]) if "total" in meta else None
            except (KeyError, TypeError, ValueError) as exc:
                raise ValueError("Invalid World Bank pagination.") from exc
            if current != page or not page <= pages <= 100:
                raise ValueError("Invalid World Bank pagination.")
            if page == 1:
                expected = (pages, total)
            count += len(payload[1])
            if (pages, total) != expected or (page == pages and total is not None and count != total):
                raise ValueError("Incomplete World Bank response. Please retry.")
            yield from payload[1]
            if page == pages:
                return
            page += 1
            params["page"] = page

    def test_connection(self) -> bool:
        # Some aggregate rows (e.g. High income) have a blank countryiso3code.
        # Their country.id is the World Bank's two-character code, not ISO-3.
        self._economies = {r["iso2Code"]: r["id"] for r in self._records("country", per_page=400)}
        available = set(self._economies.values())
        unknown = [code for code in self._countries if code not in available]
        if unknown:
            raise ValueError(f"Unknown World Bank economy codes: {', '.join(unknown)}.")
        return True

    def _observations(self) -> Iterator[dict[str, Any]]:
        path = f"country/{';'.join(self._countries)}/indicator/{';'.join(_INDICATORS)}"
        try:
            # Buffer this small selection so a failed later page cannot mix
            # observations from the two requests.
            selected = list(self._records(path, source=2, date=f"{self._start}:{self._end}", per_page=10000))
        except requests.HTTPError as exc:
            # Some gateways reject compound paths. Single-series downloads don't
            # need semicolons and are filtered to the same scope in _read_table.
            if exc.response is None or exc.response.status_code not in (502, 504):
                raise
            for code in _INDICATORS:
                yield from self._records(f"country/all/indicator/{code}", per_page=20000)
        else:
            yield from selected

    def _read_table(self) -> pa.Table:
        # Responses are ordered by series, and a series may omit some years.
        # Match by economy AND year, preserving nulls, zero and negative values.
        rows: dict[tuple[str, int], dict[str, Any]] = {}
        for item in self._observations():
            code = item.get("countryiso3code")
            if not code:
                if not self._economies:
                    self.test_connection()
                code = self._economies.get(item["country"]["id"])
            if code not in self._countries:
                continue
            year = int(item["date"])
            if not self._start <= year <= self._end:
                continue
            column, _ = _INDICATORS[item["indicator"]["id"]]
            row = rows.setdefault((code, year), {
                "country": item["country"]["value"], "country_code": code, "year": year,
            })
            row[column] = item["value"]
        return pa.Table.from_pylist([rows[key] for key in sorted(rows)], schema=_SCHEMA)

    def fetch_data_as_arrow(self, source_table: str, import_options: dict[str, Any] | None = None) -> pa.Table:
        options = import_options or {}
        size = options.get("size")
        limit = min(size, MAX_IMPORT_ROWS) if isinstance(size, int) and size > 0 else MAX_IMPORT_ROWS
        query = options.get("structured_query")
        if query is None:
            query = probe_utils.query_from_import_options(options)
        return self.query_data_as_arrow(source_table, query, limit)

    def query_data_as_arrow(self, source_table: str, query: dict[str, Any], limit: int) -> pa.Table:
        if source_table != _TABLE:
            raise ValueError(f"Unknown World Bank table: {source_table!r}")
        if isinstance(limit, bool) or not isinstance(limit, int) or limit < 1:
            raise ValueError("Structured query limit must be a positive integer.")
        query = query or {}
        if query.get("native") is not None:
            self.check_native_query(query["native"])
        # The full selection is small (at most 30 economies x one row per year).
        # Compute the exact filtered count before applying a preview or import cap.
        sql = probe_utils.compile_probe_sql(query, MAX_IMPORT_ROWS, dialect=probe_utils.DUCKDB, strict=True)
        table = self._read_table()
        with duckdb.connect(config=probe_utils.duckdb_query_config()) as connection:
            connection.register("t", table)
            result = connection.sql(sql).to_arrow_table()
        self._last_total_rows = result.num_rows
        return result.slice(0, limit)

    def probe(self, path: list[str], query: dict[str, Any]) -> dict[str, Any]:
        if not path:
            return {"error": "probe requires a non-empty table path"}
        query = query or {}
        limit = probe_utils.clamp_probe_limit(query.get("limit"))
        try:
            result = self.query_data_as_arrow(".".join(path), query, limit)
        except (ValueError, requests.RequestException, duckdb.Error) as exc:
            return {"error": f"probe failed: {exc}"}
        return probe_utils.shape_probe_payload(result, limit, exact=True)
