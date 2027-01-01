# Copyright (c) Microsoft Corporation.
# Licensed under the MIT License.

"""Open-Meteo historical weather data loader.

Imports daily and hourly historical weather data from the public Open-Meteo
Archive API (https://archive-api.open-meteo.com/v1/archive) with no API key
required for non-commercial use.
"""

from __future__ import annotations

import datetime as dt
import logging
import math
import re
from typing import Any

import pandas as pd
import pyarrow as pa
import requests

from data_formulator.data_loader import probe_utils
from data_formulator.data_loader.external_data_loader import (
    ConnectorParamError,
    ExternalDataLoader,
    MAX_IMPORT_ROWS,
    apply_import_projection,
)
from data_formulator.datalake.parquet_utils import sanitize_dataframe_for_arrow

logger = logging.getLogger(__name__)

OPEN_METEO_ARCHIVE_URL = "https://archive-api.open-meteo.com/v1/archive"
MIN_ARCHIVE_DATE = dt.date(1940, 1, 1)

DEFAULT_DAILY_VARIABLES = (
    "temperature_2m_max,"
    "temperature_2m_min,"
    "temperature_2m_mean,"
    "precipitation_sum,"
    "rain_sum,"
    "snowfall_sum,"
    "wind_speed_10m_max,"
    "weather_code"
)

DEFAULT_HOURLY_VARIABLES = (
    "temperature_2m,"
    "relative_humidity_2m,"
    "precipitation,"
    "rain,"
    "wind_speed_10m,"
    "cloud_cover,"
    "weather_code"
)

VALID_TEMPERATURE_UNITS = frozenset({"celsius", "fahrenheit"})
VALID_WIND_SPEED_UNITS = frozenset({"kmh", "ms", "mph", "kn"})
VALID_PRECIPITATION_UNITS = frozenset({"mm", "inch"})

_VARIABLE_NAME_RE = re.compile(r"^[a-z0-9_]+$")

_TABLE_DESCRIPTIONS: dict[str, str] = {
    "daily_weather": (
        "Daily historical weather observations from Open-Meteo Archive API "
        "for the configured coordinates and date range."
    ),
    "hourly_weather": (
        "Hourly historical weather observations from Open-Meteo Archive API "
        "for the configured coordinates and date range."
    ),
}


def _parse_float_in_range(
    raw: Any,
    name: str,
    low: float,
    high: float,
) -> float:
    try:
        value = float(raw)
    except (TypeError, ValueError) as exc:
        raise ValueError(f"Parameter '{name}' must be a valid number, got {raw!r}") from exc
    if math.isnan(value) or math.isinf(value) or not (low <= value <= high):
        raise ValueError(
            f"Parameter '{name}' must be between {low} and {high}, got {value}"
        )
    return value


def _parse_iso_date(raw: Any, name: str) -> dt.date:
    if not isinstance(raw, str) or not raw.strip():
        raise ValueError(f"Parameter '{name}' must be an ISO date (YYYY-MM-DD)")
    try:
        parsed = dt.date.fromisoformat(raw.strip())
    except ValueError as exc:
        raise ValueError(
            f"Parameter '{name}' must be a valid ISO date (YYYY-MM-DD), got {raw!r}"
        ) from exc
    if parsed < MIN_ARCHIVE_DATE:
        raise ValueError(
            f"Parameter '{name}' cannot be earlier than {MIN_ARCHIVE_DATE.isoformat()}"
        )
    return parsed


def _parse_variable_list(raw: Any, default: str, param_name: str) -> list[str]:
    text = default if raw is None or (isinstance(raw, str) and not raw.strip()) else str(raw)
    items = [item.strip() for item in text.split(",") if item.strip()]
    if not items:
        raise ValueError(f"Parameter '{param_name}' must include at least one variable")
    deduped: list[str] = []
    seen: set[str] = set()
    for item in items:
        if not _VARIABLE_NAME_RE.match(item):
            raise ValueError(
                f"Invalid Open-Meteo variable name {item!r} in '{param_name}'"
            )
        if item not in seen:
            seen.add(item)
            deduped.append(item)
    return deduped


def _parse_enum(raw: Any, allowed: frozenset[str], default: str, name: str) -> str:
    value = default if raw is None or (isinstance(raw, str) and not raw.strip()) else str(raw).strip().lower()
    if value not in allowed:
        options = ", ".join(sorted(allowed))
        raise ValueError(f"Parameter '{name}' must be one of: {options} (got {raw!r})")
    return value


def _parse_timeout(raw: Any) -> int:
    if raw is None or (isinstance(raw, str) and not raw.strip()):
        return 30
    try:
        value = int(raw)
    except (TypeError, ValueError) as exc:
        raise ValueError(f"Parameter 'timeout' must be an integer, got {raw!r}") from exc
    if not (1 <= value <= 300):
        raise ValueError(f"Parameter 'timeout' must be between 1 and 300 seconds, got {value}")
    return value


class OpenMeteoDataLoader(ExternalDataLoader):
    """Import historical daily and hourly weather tables from Open-Meteo."""

    DISPLAY_NAME = "Open-Meteo"
    DESCRIPTION = "Import historical daily and hourly weather data from the Open-Meteo Archive API."
    AUTH_GUIDE = "open_meteo.md"

    @staticmethod
    def list_params() -> list[dict[str, Any]]:
        return [
            {
                "name": "latitude",
                "type": "string",
                "required": True,
                "default": "47.6062",
                "tier": "connection",
                "description": "Location latitude in decimal degrees (-90 to 90)",
            },
            {
                "name": "longitude",
                "type": "string",
                "required": True,
                "default": "-122.3321",
                "tier": "connection",
                "description": "Location longitude in decimal degrees (-180 to 180)",
            },
            {
                "name": "start_date",
                "type": "string",
                "required": True,
                "default": "2025-01-01",
                "tier": "connection",
                "description": "Start date in YYYY-MM-DD format (1940-01-01 or later)",
            },
            {
                "name": "end_date",
                "type": "string",
                "required": True,
                "default": "2025-01-31",
                "tier": "connection",
                "description": "End date in YYYY-MM-DD format (must be on or after start_date)",
            },
            {
                "name": "timezone",
                "type": "string",
                "required": False,
                "default": "auto",
                "tier": "connection",
                "description": "IANA timezone name (e.g. 'America/Los_Angeles', 'UTC') or 'auto'",
            },
            {
                "name": "daily_variables",
                "type": "string",
                "required": False,
                "default": DEFAULT_DAILY_VARIABLES,
                "tier": "connection",
                "advanced": True,
                "description": "Comma-separated Open-Meteo daily weather variables",
            },
            {
                "name": "hourly_variables",
                "type": "string",
                "required": False,
                "default": DEFAULT_HOURLY_VARIABLES,
                "tier": "connection",
                "advanced": True,
                "description": "Comma-separated Open-Meteo hourly weather variables",
            },
            {
                "name": "temperature_unit",
                "type": "string",
                "required": False,
                "default": "celsius",
                "tier": "connection",
                "advanced": True,
                "description": "Temperature unit: 'celsius' or 'fahrenheit'",
            },
            {
                "name": "wind_speed_unit",
                "type": "string",
                "required": False,
                "default": "kmh",
                "tier": "connection",
                "advanced": True,
                "description": "Wind speed unit: 'kmh', 'ms', 'mph', or 'kn'",
            },
            {
                "name": "precipitation_unit",
                "type": "string",
                "required": False,
                "default": "mm",
                "tier": "connection",
                "advanced": True,
                "description": "Precipitation unit: 'mm' or 'inch'",
            },
            {
                "name": "timeout",
                "type": "number",
                "required": False,
                "default": 30,
                "tier": "connection",
                "advanced": True,
                "description": "HTTP request timeout in seconds (1 to 300)",
            },
        ]

    @staticmethod
    def catalog_hierarchy() -> list[dict[str, str]]:
        return [{"key": "table", "label": "Dataset"}]

    def __init__(self, params: dict[str, Any]):
        self.params = dict(params or {})
        self.validate_params(self.params)

        self.latitude = _parse_float_in_range(self.params["latitude"], "latitude", -90.0, 90.0)
        self.longitude = _parse_float_in_range(self.params["longitude"], "longitude", -180.0, 180.0)
        self.start_date = _parse_iso_date(self.params["start_date"], "start_date")
        self.end_date = _parse_iso_date(self.params["end_date"], "end_date")
        if self.end_date < self.start_date:
            raise ValueError(
                f"Parameter 'end_date' ({self.end_date.isoformat()}) must be on or after "
                f"'start_date' ({self.start_date.isoformat()})"
            )

        self.timezone = str(self.params.get("timezone") or "auto").strip() or "auto"
        self.daily_variables = _parse_variable_list(
            self.params.get("daily_variables"), DEFAULT_DAILY_VARIABLES, "daily_variables"
        )
        self.hourly_variables = _parse_variable_list(
            self.params.get("hourly_variables"), DEFAULT_HOURLY_VARIABLES, "hourly_variables"
        )
        self.temperature_unit = _parse_enum(
            self.params.get("temperature_unit"), VALID_TEMPERATURE_UNITS, "celsius", "temperature_unit"
        )
        self.wind_speed_unit = _parse_enum(
            self.params.get("wind_speed_unit"), VALID_WIND_SPEED_UNITS, "kmh", "wind_speed_unit"
        )
        self.precipitation_unit = _parse_enum(
            self.params.get("precipitation_unit"), VALID_PRECIPITATION_UNITS, "mm", "precipitation_unit"
        )
        self.timeout = _parse_timeout(self.params.get("timeout"))

    def _build_query_params(
        self,
        *,
        granularity: str,
        start_date: dt.date | None = None,
        end_date: dt.date | None = None,
        variables: list[str] | None = None,
    ) -> dict[str, Any]:
        selected_vars = variables or (
            self.daily_variables if granularity == "daily" else self.hourly_variables
        )
        return {
            "latitude": self.latitude,
            "longitude": self.longitude,
            "start_date": (start_date or self.start_date).isoformat(),
            "end_date": (end_date or self.end_date).isoformat(),
            "timezone": self.timezone,
            "temperature_unit": self.temperature_unit,
            "wind_speed_unit": self.wind_speed_unit,
            "precipitation_unit": self.precipitation_unit,
            granularity: ",".join(selected_vars),
        }

    def _request_archive(self, query_params: dict[str, Any]) -> dict[str, Any]:
        try:
            response = requests.get(
                OPEN_METEO_ARCHIVE_URL,
                params=query_params,
                timeout=self.timeout,
            )
            response.raise_for_status()
            payload = response.json()
        except requests.Timeout as exc:
            raise TimeoutError(
                f"Open-Meteo Archive API request timed out after {self.timeout}s"
            ) from exc
        except requests.RequestException as exc:
            raise RuntimeError(f"Failed to connect to Open-Meteo Archive API: {exc}") from exc
        except ValueError as exc:
            raise RuntimeError("Failed to decode JSON response from Open-Meteo Archive API") from exc

        if not isinstance(payload, dict):
            raise RuntimeError("Unexpected response format from Open-Meteo Archive API")
        if payload.get("error"):
            reason = payload.get("reason") or "Unknown Open-Meteo API error"
            raise RuntimeError(f"Open-Meteo API error: {reason}")
        return payload

    def test_connection(self) -> bool:
        """Run a lightweight 1-day probe against Open-Meteo Archive API."""
        try:
            query_params = self._build_query_params(
                granularity="daily",
                start_date=self.start_date,
                end_date=self.start_date,
                variables=[self.daily_variables[0]],
            )
            payload = self._request_archive(query_params)
            return isinstance(payload.get("daily"), dict)
        except Exception as exc:
            logger.warning("Open-Meteo connection test failed: %s", exc)
            return False

    def _table_columns(self, source_table: str) -> list[dict[str, str]]:
        if source_table == "daily_weather":
            variables = self.daily_variables
            time_col = "date"
        elif source_table == "hourly_weather":
            variables = self.hourly_variables
            time_col = "timestamp"
        else:
            return []

        columns = [
            {"name": time_col, "type": "string"},
            {"name": "latitude", "type": "float64"},
            {"name": "longitude", "type": "float64"},
            {"name": "timezone", "type": "string"},
        ]
        for var in variables:
            col_type = "int64" if var == "weather_code" else "float64"
            columns.append({"name": var, "type": col_type})
        return columns

    def list_tables(self, table_filter: str | None = None) -> list[dict[str, Any]]:
        needle = (table_filter or "").strip().lower()
        results: list[dict[str, Any]] = []
        for table_name, description in _TABLE_DESCRIPTIONS.items():
            if needle and needle not in table_name.lower() and needle not in description.lower():
                continue
            results.append({
                "name": table_name,
                "table_key": table_name,
                "path": [table_name],
                "metadata": {
                    "description": description,
                    "columns": self._table_columns(table_name),
                    "sample_rows": [],
                    "row_count": None,
                },
            })
        return results

    def get_column_types(self, source_table: str) -> dict[str, Any]:
        if source_table not in _TABLE_DESCRIPTIONS:
            return {}
        return {
            "columns": self._table_columns(source_table),
            "description": _TABLE_DESCRIPTIONS[source_table],
        }

    def fetch_data_as_arrow(
        self,
        source_table: str,
        import_options: dict[str, Any] | None = None,
    ) -> pa.Table:
        if source_table == "daily_weather":
            granularity = "daily"
            time_col = "date"
        elif source_table == "hourly_weather":
            granularity = "hourly"
            time_col = "timestamp"
        else:
            raise ValueError(
                f"Unknown Open-Meteo table {source_table!r}. "
                f"Expected one of: {', '.join(sorted(_TABLE_DESCRIPTIONS))}"
            )

        payload = self._request_archive(self._build_query_params(granularity=granularity))
        section = payload.get(granularity)
        if not isinstance(section, dict) or "time" not in section:
            raise RuntimeError(
                f"Open-Meteo response did not contain expected '{granularity}' time-series data"
            )

        times = section["time"]
        if not isinstance(times, list):
            raise RuntimeError(f"Open-Meteo '{granularity}.time' field is not a list")

        num_rows = len(times)
        resolved_lat = float(payload.get("latitude", self.latitude))
        resolved_lon = float(payload.get("longitude", self.longitude))
        resolved_tz = str(payload.get("timezone", self.timezone))

        data: dict[str, Any] = {
            time_col: times,
            "latitude": [resolved_lat] * num_rows,
            "longitude": [resolved_lon] * num_rows,
            "timezone": [resolved_tz] * num_rows,
        }
        for key, values in section.items():
            if key == "time":
                continue
            if not isinstance(values, list) or len(values) != num_rows:
                raise RuntimeError(
                    f"Open-Meteo series '{key}' length mismatch (expected {num_rows})"
                )
            data[key] = values

        df = pd.DataFrame(data)
        self._last_total_rows = len(df)

        opts = import_options or {}
        size = opts.get("size")
        limit = MAX_IMPORT_ROWS
        if isinstance(size, int) and size > 0:
            limit = min(size, MAX_IMPORT_ROWS)
        if len(df) > limit:
            df = df.head(limit)

        arrow_table = pa.Table.from_pandas(
            sanitize_dataframe_for_arrow(df),
            preserve_index=False,
        )
        return apply_import_projection(arrow_table, opts)

    def probe(self, path: list[str], query: dict[str, Any]) -> dict[str, Any]:
        source_table = "/".join(str(p) for p in path if p not in (None, ""))
        return probe_utils.run_probe_on_duckdb(
            self,
            path,
            query,
            source_table=source_table,
        )
