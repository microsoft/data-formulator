from __future__ import annotations

from unittest import mock

import pytest
import requests

from data_formulator.data_loader import DATA_LOADERS
from data_formulator.data_loader.external_data_loader import ConnectorParamError
from data_formulator.data_loader.open_meteo_data_loader import OpenMeteoDataLoader

pytestmark = [pytest.mark.backend]


def _base_params(**overrides):
    params = {
        "latitude": "47.6062",
        "longitude": "-122.3321",
        "start_date": "2025-01-01",
        "end_date": "2025-01-03",
        "timezone": "UTC",
    }
    params.update(overrides)
    return params


def _fake_response(payload: dict, status_code: int = 200) -> mock.Mock:
    resp = mock.Mock()
    resp.status_code = status_code
    resp.json.return_value = payload
    if status_code >= 400:
        resp.raise_for_status.side_effect = requests.HTTPError(
            f"HTTP {status_code}", response=resp
        )
    else:
        resp.raise_for_status.return_value = None
    return resp


def test_registered_in_data_loaders() -> None:
    assert "open_meteo" in DATA_LOADERS
    assert DATA_LOADERS["open_meteo"] is OpenMeteoDataLoader


def test_static_contract_and_guide() -> None:
    params = {item["name"]: item for item in OpenMeteoDataLoader.list_params()}
    assert params["latitude"]["required"] is True
    assert params["longitude"]["required"] is True
    assert params["start_date"]["required"] is True
    assert params["end_date"]["required"] is True
    assert OpenMeteoDataLoader.DISPLAY_NAME == "Open-Meteo"
    assert OpenMeteoDataLoader.AUTH_GUIDE == "open_meteo.md"
    assert "Open-Meteo" in OpenMeteoDataLoader.auth_instructions()
    assert [h["key"] for h in OpenMeteoDataLoader.catalog_hierarchy()] == ["table"]


def test_missing_required_param_raises_connector_param_error() -> None:
    with pytest.raises(ConnectorParamError, match="latitude"):
        OpenMeteoDataLoader({"latitude": "", "longitude": "0", "start_date": "2025-01-01", "end_date": "2025-01-02"})


@pytest.mark.parametrize(
    ("overrides", "expected_msg"),
    [
        ({"latitude": "95.0"}, "between -90.0 and 90.0"),
        ({"longitude": "-200"}, "between -180.0 and 180.0"),
        ({"start_date": "2025-01-10", "end_date": "2025-01-01"}, "on or after"),
        ({"start_date": "1920-01-01"}, "earlier than 1940-01-01"),
        ({"start_date": "not-a-date"}, "valid ISO date"),
        ({"temperature_unit": "kelvin"}, "temperature_unit"),
        ({"wind_speed_unit": "knots"}, "wind_speed_unit"),
        ({"precipitation_unit": "cm"}, "precipitation_unit"),
        ({"daily_variables": "temperature_2m_max;DROP TABLE"}, "Invalid Open-Meteo variable"),
        ({"timeout": "999"}, "between 1 and 300"),
    ],
)
def test_invalid_params_raise_value_error(overrides: dict, expected_msg: str) -> None:
    with pytest.raises(ValueError, match=expected_msg):
        OpenMeteoDataLoader(_base_params(**overrides))


def test_list_tables_and_column_types() -> None:
    loader = OpenMeteoDataLoader(_base_params(daily_variables="temperature_2m_max,weather_code"))
    tables = loader.list_tables()
    assert [t["name"] for t in tables] == ["daily_weather", "hourly_weather"]

    filtered = loader.list_tables(table_filter="hourly")
    assert [t["name"] for t in filtered] == ["hourly_weather"]

    meta = loader.get_column_types("daily_weather")
    col_types = {c["name"]: c["type"] for c in meta["columns"]}
    assert col_types["date"] == "string"
    assert col_types["temperature_2m_max"] == "float64"
    assert col_types["weather_code"] == "int64"
    assert loader.get_column_types("unknown") == {}


def test_fetch_daily_weather_as_arrow_with_size_and_projection() -> None:
    payload = {
        "latitude": 47.61,
        "longitude": -122.33,
        "timezone": "UTC",
        "daily": {
            "time": ["2025-01-01", "2025-01-02", "2025-01-03"],
            "temperature_2m_max": [7.2, 8.1, 6.4],
            "precipitation_sum": [1.5, 0.0, 4.2],
        },
    }
    loader = OpenMeteoDataLoader(
        _base_params(daily_variables="temperature_2m_max,precipitation_sum")
    )

    with mock.patch(
        "data_formulator.data_loader.open_meteo_data_loader.requests.get",
        return_value=_fake_response(payload),
    ) as mock_get:
        table = loader.fetch_data_as_arrow(
            "daily_weather",
            import_options={"size": 2, "columns": ["date", "temperature_2m_max"]},
        )

    mock_get.assert_called_once()
    assert loader._last_total_rows == 3
    assert table.num_rows == 2
    assert table.column_names == ["date", "temperature_2m_max"]
    assert table.to_pydict() == {
        "date": ["2025-01-01", "2025-01-02"],
        "temperature_2m_max": [7.2, 8.1],
    }


def test_fetch_hourly_weather_as_arrow() -> None:
    payload = {
        "latitude": 47.61,
        "longitude": -122.33,
        "timezone": "UTC",
        "hourly": {
            "time": ["2025-01-01T00:00", "2025-01-01T01:00"],
            "temperature_2m": [4.5, 4.2],
        },
    }
    loader = OpenMeteoDataLoader(_base_params(hourly_variables="temperature_2m"))

    with mock.patch(
        "data_formulator.data_loader.open_meteo_data_loader.requests.get",
        return_value=_fake_response(payload),
    ):
        table = loader.fetch_data_as_arrow("hourly_weather")

    assert table.num_rows == 2
    assert "timestamp" in table.column_names
    assert table.column("temperature_2m").to_pylist() == [4.5, 4.2]


def test_fetch_raises_on_unknown_table_and_api_error() -> None:
    loader = OpenMeteoDataLoader(_base_params())
    with pytest.raises(ValueError, match="Unknown Open-Meteo table"):
        loader.fetch_data_as_arrow("nonexistent")

    with mock.patch(
        "data_formulator.data_loader.open_meteo_data_loader.requests.get",
        return_value=_fake_response({"error": True, "reason": "Invalid parameter"}),
    ):
        with pytest.raises(RuntimeError, match="Invalid parameter"):
            loader.fetch_data_as_arrow("daily_weather")


def test_test_connection_handles_success_and_timeout() -> None:
    loader = OpenMeteoDataLoader(_base_params())

    with mock.patch(
        "data_formulator.data_loader.open_meteo_data_loader.requests.get",
        return_value=_fake_response({"daily": {"time": ["2025-01-01"], "temperature_2m_max": [7.2]}}),
    ):
        assert loader.test_connection() is True

    with mock.patch(
        "data_formulator.data_loader.open_meteo_data_loader.requests.get",
        side_effect=requests.Timeout("timed out"),
    ):
        assert loader.test_connection() is False


@pytest.mark.live
def test_live_open_meteo_archive_fetch() -> None:
    loader = OpenMeteoDataLoader(
        _base_params(
            latitude="25.3960",
            longitude="68.3578",
            start_date="2025-01-01",
            end_date="2025-01-03",
            daily_variables="temperature_2m_max,temperature_2m_min,precipitation_sum",
        )
    )
    assert loader.test_connection() is True
    table = loader.fetch_data_as_arrow("daily_weather")
    assert table.num_rows == 3
    assert set(table.column_names) >= {
        "date",
        "latitude",
        "longitude",
        "timezone",
        "temperature_2m_max",
        "temperature_2m_min",
        "precipitation_sum",
    }
