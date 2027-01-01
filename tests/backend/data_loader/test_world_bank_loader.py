# Copyright (c) Microsoft Corporation.
# Licensed under the MIT License.

"""World Development Indicators. Mock HTTP only, including the API's HTTP 200 errors."""

import json
from datetime import date
from unittest.mock import Mock

import pyarrow as pa
import pytest
import requests

from data_formulator.data_loader import DATA_LOADERS
from data_formulator.data_loader.query_runtime import QueryCancelled, cancellation
from data_formulator.data_loader.world_bank_data_loader import WorldBankDataLoader

pytestmark = [pytest.mark.backend]

_TABLE = "world_development_indicators"
_GDP, _CPI, _EXPORTS = "NY.GDP.MKTP.CD", "FP.CPI.TOTL.ZG", "NE.EXP.GNFS.ZS"


def _response(payload, status=200):
    response = requests.Response()
    response.status_code = status
    response._content = json.dumps(payload).encode()
    return response


def _page(records, page=1, pages=1):
    return _response([{"page": page, "pages": pages}, records])


def _point(code, year, indicator, value):
    return {
        "country": {"id": code[:2] or "XD", "value": {"CHN": "China", "USA": "United States"}.get(code, code)},
        "countryiso3code": code, "date": str(year), "indicator": {"id": indicator}, "value": value,
    }


@pytest.fixture
def loader():
    instance = WorldBankDataLoader({"countries": " usa, CHN,usa ", "start_year": "2022", "end_year": 2023})
    instance._session.get = Mock(return_value=_page([
        _point("USA", 2022, _GDP, 100), _point("USA", 2023, _GDP, 120),
        _point("CHN", 2023, _GDP, 150), _point("CHN", 2022, _GDP, 50),
    ]))
    return instance


def test_catalog_and_search_are_local(loader):
    assert DATA_LOADERS["world_bank"] is WorldBankDataLoader
    assert "World Development Indicators" in loader.auth_instructions()
    assert loader.get_safe_params() == {"countries": "USA,CHN", "start_year": 2022, "end_year": 2023}
    assert loader.query_capabilities()["aggregate_loading"] == "supported"
    assert loader.list_tables("unrelated") == []
    for term in ("gdp", _CPI, "exports", "USA"):
        assert loader.ls(filter=term)[0].path == [_TABLE]
    columns = loader.get_column_types(_TABLE)["columns"]
    assert [c["name"] for c in columns] == [
        "country", "country_code", "year", "gdp_usd", "inflation_pct", "exports_pct_gdp",
    ]
    assert "current US dollars" in columns[3]["description"]
    loader._session.get.assert_not_called()


def test_connection_checks_codes_without_fetching_series(loader):
    loader._session.get.return_value = _page([{"id": "USA", "iso2Code": "US"}])
    with pytest.raises(ValueError, match="CHN"):
        loader.test_connection()
    assert loader._session.get.call_args.args[0] == "https://api.worldbank.org/v2/country"


@pytest.mark.parametrize("params", [
    {"countries": "USA,,"}, {"countries": "US"}, {"countries": "ALL"}, {"countries": "USA/CHN"},
    {"countries": ",".join("A" + chr(65 + i // 26) + chr(65 + i % 26) for i in range(31))},
    {"start_year": 1959}, {"start_year": 2020.5}, {"start_year": "abcd"}, {"end_year": date.today().year + 1},
    {"start_year": 2023, "end_year": 2022},
])
def test_invalid_scope(params):
    with pytest.raises(ValueError):
        WorldBankDataLoader(params)


def test_year_defaults_and_typed_empty_result():
    loader = WorldBankDataLoader({"countries": "", "start_year": "", "end_year": ""})
    loader._session.get = Mock(return_value=_page([]))
    table = loader.fetch_data_as_arrow(_TABLE)
    assert table.num_rows == 0
    assert table.schema.field("inflation_pct").type == pa.float64()
    call = loader._session.get.call_args
    assert "/country/CHN;USA;IND/" in call.args[0]
    assert call.kwargs["params"]["date"] == f"2000:{date.today().year}"


def test_join_across_pages_preserves_missing_zero_and_negative_values(loader):
    loader._session.get.side_effect = [
        _page([_point("USA", 2023, _CPI, -1.5), _point("USA", 2022, _CPI, 0),
               _point("CHN", 2023, _GDP, None)], 1, 2),
        _page([_point("USA", 2022, _GDP, 100), _point("CHN", 2023, _EXPORTS, 23.25)], 2, 2),
    ]
    rows = loader.fetch_data_as_arrow(_TABLE).to_pylist()
    assert rows == [
        dict(country="China", country_code="CHN", year=2023, gdp_usd=None, inflation_pct=None, exports_pct_gdp=23.25),
        dict(country="United States", country_code="USA", year=2022, gdp_usd=100, inflation_pct=0, exports_pct_gdp=None),
        dict(country="United States", country_code="USA", year=2023, gdp_usd=None, inflation_pct=-1.5, exports_pct_gdp=None),
    ]
    first, second = loader._session.get.call_args_list
    assert first.args[0].endswith(f"/USA;CHN/indicator/{_GDP};{_CPI};{_EXPORTS}")
    assert first.kwargs["params"]["date"] == "2022:2023"
    assert first.kwargs["params"]["source"] == 2
    assert second.kwargs["params"]["page"] == 2


def test_compound_request_gateway_failure_uses_only_selected_countries_and_years(loader):
    loader._session.get.side_effect = [
        _response(None, 502),
        _page([_point("WLD", 2023, _GDP, 990), _point("", 2023, _GDP, 10), _point("USA", 2021, _GDP, 42),
               _point("CHN", 2024, _GDP, 150), _point("USA", 2023, _GDP, 120)]),
        _page([{"id": "HIC", "iso2Code": "XD"}, {"id": "CHN", "iso2Code": "CN"}, {"id": "USA", "iso2Code": "US"}]),
        _page([_point("USA", 2023, _CPI, 3.3)]),
        _page([_point("USA", 2023, _EXPORTS, None)]),
    ]
    assert loader.fetch_data_as_arrow(_TABLE).to_pylist() == [
        dict(country="United States", country_code="USA", year=2023, gdp_usd=120, inflation_pct=3.3, exports_pct_gdp=None)
    ]
    assert [c.args[0].split("/indicator/")[1] for c in loader._session.get.call_args_list[1:]
            if "/indicator/" in c.args[0]] == [
        _GDP, _CPI, _EXPORTS,
    ]


def test_filter_sort_and_projection_precede_preview_limit(loader):
    preview = loader.preview_data(_TABLE, {
        "columns": ["year", "gdp_usd"], "size": 1,
        "source_filters": [{"column": "country_code", "operator": "EQ", "value": "USA"}],
        "sort_columns": ["year"], "sort_order": "desc",
    })
    assert preview["rows"] == [{"year": 2023, "gdp_usd": 120}]
    assert preview["total_row_count"] == 2


def test_import_and_probe_use_all_rows_before_limiting_groups(loader):
    query = {"group_by": ["country_code"], "aggregates": [{"column": "gdp_usd", "op": "avg", "as": "mean"}],
             "order_by": [{"column": "mean", "dir": "desc"}]}
    result = loader.fetch_data_as_arrow(_TABLE, {"structured_query": query, "size": 1})
    assert result.to_pylist() == [{"country_code": "USA", "mean": 110}]
    probe = loader.probe([_TABLE], {**query, "limit": 1})
    assert probe["exact"]
    assert probe["rows"] == result.to_pylist()


def test_reject_bad_queries_before_request(loader):
    with pytest.raises(ValueError, match="Unknown World Bank table"):
        loader.fetch_data_as_arrow("unknown")
    with pytest.raises(ValueError, match="Native query"):
        loader.query_data_as_arrow(_TABLE, {"native": {"language": "sql", "text": "select 1"}}, 5)
    with pytest.raises(ValueError, match="filter"):
        loader.fetch_data_as_arrow(_TABLE, {"source_filters": [{"column": "year", "operator": "BAD"}]})
    loader._session.get.assert_not_called()


@pytest.mark.parametrize("payload", [
    [{"message": [{"id": "120", "key": "Invalid value"}]}],
    [{"page": 1, "pages": 1, "sourceid": "99"}, []],
    [{"page": 1, "pages": 1}, None],
    [{"page": 2, "pages": 2}, []],
    {},
])
def test_invalid_response_does_not_supply_data(loader, payload):
    loader._session.get.return_value = _response(payload)
    with pytest.raises(ValueError, match="World"):
        loader.fetch_data_as_arrow(_TABLE)


def test_http_error_does_not_silently_import_partial_data(loader):
    loader._session.get.side_effect = [_page([_point("CHN", 2023, _GDP, 150)], 1, 2), _response(None, 429)]
    with pytest.raises(requests.HTTPError):
        loader.fetch_data_as_arrow(_TABLE)


def test_cancelled_query_does_not_send_request(loader):
    event = Mock()
    event.is_set.return_value = True
    token = cancellation.set(event)
    try:
        with pytest.raises(QueryCancelled):
            loader.fetch_data_as_arrow(_TABLE)
    finally:
        cancellation.reset(token)
    loader._session.get.assert_not_called()


def test_missing_iso3_uses_world_bank_economy_directory():
    loader = WorldBankDataLoader({"countries": "HIC"})
    loader._session.get = Mock(side_effect=[
        _page([{"id": "HIC", "iso2Code": "XD"}]),
        _response([{"page": 1, "pages": 1, "total": 1, "sourceid": None}, [
            _point("", 2024, _GDP, 1000),
        ]]),
    ])
    assert loader.test_connection()
    assert loader.fetch_data_as_arrow(_TABLE)["country_code"].to_pylist() == ["HIC"]


@pytest.mark.parametrize("rows", [None, []])
def test_no_observations_in_selected_period(loader, rows):
    loader._session.get.return_value = _response([{"page": 1, "pages": 0, "total": 0}, rows])
    assert loader.fetch_data_as_arrow(_TABLE).num_rows == 0


def test_incomplete_page_is_not_imported(loader):
    loader._session.get.return_value = _response([{"page": 1, "pages": 1, "total": 2}, [
        _point("CHN", 2023, _GDP, 500),
    ]])
    with pytest.raises(ValueError, match="Incomplete"):
        loader.fetch_data_as_arrow(_TABLE)


def test_fallback_discards_partial_result(loader):
    loader._session.get.side_effect = [
        _page([_point("USA", 2023, _GDP, 9)], 1, 2), _response(None, 504),
        _page([_point("CHN", 2022, _GDP, 100)]), _page([]), _page([]),
    ]
    result = loader.fetch_data_as_arrow(_TABLE)
    assert result["country_code"].to_pylist() == ["CHN"]
