# Copyright (c) Microsoft Corporation.
# Licensed under the MIT License.

from __future__ import annotations

from datetime import datetime, timezone
from types import SimpleNamespace

import pytest

from data_formulator.data_loader import socrata_data_loader as sc
from data_formulator.data_loader.socrata_data_loader import SocrataDataLoader, normalize_portal_domain

pytestmark = [pytest.mark.backend]

_DOMAIN = "data.cityofnewyork.us"
_CATALOG = f"https://{_DOMAIN}/api/catalog/v1"
_VIEW = f"https://{_DOMAIN}/api/views/erm2-nwe9.json"
_ROWS = f"https://{_DOMAIN}/resource/erm2-nwe9.json"

_VIEW_PAYLOAD = {
    "name": "311 Service Requests",
    "description": "All 311 service requests",
    "rowsUpdatedAt": 1796439535,
    "columns": [
        {"fieldName": "unique_key", "name": "Unique Key", "dataTypeName": "text"},
        {"fieldName": "created_date", "name": "Created Date", "dataTypeName": "calendar_date"},
        {"fieldName": "borough", "name": "Borough", "dataTypeName": "text"},
        {"fieldName": "latitude", "name": "Latitude", "dataTypeName": "number"},
        {"fieldName": "location", "name": "Location", "dataTypeName": "point"},
    ],
}
_CATALOG_PAYLOAD = {
    "resultSetSize": 2,
    "results": [
        {"resource": {"id": "erm2-nwe9", "name": "311 Service Requests", "description": "All 311 requests",
                      "updatedAt": "2026-12-05T20:19:05.000Z"}, "metadata": {"domain": _DOMAIN}},
        {"resource": {"id": "8wbx-tsch", "name": "For Hire Vehicles", "updatedAt": "2026-12-05T20:19:05.000Z"},
         "metadata": {"domain": _DOMAIN}},
    ],
}


@pytest.fixture
def loader(monkeypatch):
    instance = SocrataDataLoader({"domain": _DOMAIN})
    instance.calls = []
    instance.catalog = [_CATALOG_PAYLOAD]
    instance.pages = []
    instance.errors = {}

    def get(url, params=None, headers=None, timeout=None, **kwargs):
        instance.calls.append((url, params))
        if url == _CATALOG:
            payload = instance.catalog.pop(0) if instance.catalog else {"results": [], "resultSetSize": 0}
        elif url == _VIEW:
            payload = _VIEW_PAYLOAD
        else:
            payload = instance.pages.pop(0) if instance.pages else []
        status = 200
        if url in instance.errors:
            status, payload = instance.errors[url]
        return SimpleNamespace(status_code=status, headers={}, json=lambda: payload)

    monkeypatch.setattr(instance._session, "get", get)
    return instance


def _redirect_then(urls, payload):
    """A session.get stub: 302 to the next URL, then a 200 with *payload*."""
    seen = []

    def get(url, params=None, headers=None, timeout=None, **kwargs):
        # The whole fix rests on the helper asking for manual redirects;
        # pin it, so a refactor that drops this kwarg fails here instead
        # of silently letting requests follow redirects unchecked.
        assert kwargs.get("allow_redirects") is False
        seen.append((url, dict(headers or {})))
        if url in urls:
            return SimpleNamespace(
                status_code=302, headers={"Location": urls[url]}, json=lambda: {})
        return SimpleNamespace(status_code=200, headers={}, json=lambda: payload)

    return get, seen


def test_request_refuses_a_redirect_to_cloud_metadata(monkeypatch):
    instance = SocrataDataLoader({"domain": _DOMAIN})
    get, _seen = _redirect_then({_CATALOG: "http://169.254.169.254/latest/meta-data/"}, {})
    monkeypatch.setattr(instance._session, "get", get)

    with pytest.raises(ValueError, match="cloud instance metadata"):
        instance.test_connection()


def test_app_token_goes_to_the_portal_but_not_across_a_redirect(monkeypatch):
    instance = SocrataDataLoader({"domain": _DOMAIN, "app_token": "secret-token"})
    target = "https://other.example.org/api/catalog/v1"
    get, seen = _redirect_then({_CATALOG: target}, {"results": [], "resultSetSize": 0})
    monkeypatch.setattr(instance._session, "get", get)

    assert instance.test_connection() is True
    assert seen[0][1].get("X-App-Token") == "secret-token"
    assert "X-App-Token" not in seen[1][1]


def test_app_token_is_not_sent_on_an_https_to_http_downgrade(monkeypatch):
    instance = SocrataDataLoader({"domain": _DOMAIN, "app_token": "secret-token"})
    target = f"http://{_DOMAIN}/api/catalog/v1"
    get, seen = _redirect_then({_CATALOG: target}, {"results": [], "resultSetSize": 0})
    monkeypatch.setattr(instance._session, "get", get)

    assert instance.test_connection() is True
    assert seen[0][1].get("X-App-Token") == "secret-token"
    assert "X-App-Token" not in seen[1][1]


def test_domain_is_normalized_and_validated():
    assert normalize_portal_domain("https://data.cityofnewyork.us/") == _DOMAIN
    assert normalize_portal_domain(" DATA.CityofNewYork.us ") == _DOMAIN
    for bad in ("", "https://data.cityofnewyork.us/api", "http://data.cityofnewyork.us", "data.cityofnewyork.us:8443"):
        with pytest.raises(ValueError):
            normalize_portal_domain(bad)


def test_list_tables_reads_the_catalog(loader):
    tables = loader.list_tables()

    assert [table["name"] for table in tables] == ["erm2-nwe9", "8wbx-tsch"]
    assert tables[0]["path"] == ["erm2-nwe9"]
    assert tables[0]["metadata"]["display_name"] == "311 Service Requests"
    assert tables[0]["metadata"]["updated_at"] == "2026-12-05T20:19:05.000Z"
    assert loader.calls[0][0] == _CATALOG
    assert loader.calls[0][1]["domains"] == _DOMAIN
    assert loader.calls[0][1]["search_context"] == _DOMAIN
    assert loader.calls[0][1]["only"] == "datasets"


def test_list_tables_honours_the_dataset_pin(monkeypatch):
    instance = SocrataDataLoader({"domain": _DOMAIN, "dataset_id": "erm2-nwe9"})
    instance.calls = []

    def get(url, params=None, headers=None, timeout=None, **kwargs):
        instance.calls.append((url, params))
        assert url == _VIEW, "a pinned connection must not scan the catalog"
        return SimpleNamespace(status_code=200, headers={}, json=lambda: _VIEW_PAYLOAD)

    monkeypatch.setattr(instance._session, "get", get)

    tables = instance.list_tables()
    assert [table["name"] for table in tables] == ["erm2-nwe9"]
    assert tables[0]["metadata"]["display_name"] == "311 Service Requests"


def test_pinned_list_tables_entry_matches_the_catalog_shape(monkeypatch):
    # The same dataset expressed in both endpoint shapes: the entry built
    # from the direct views fetch must carry the same fields and values
    # as the entry the catalog scan builds. updated_at is compared as an
    # instant, since the two endpoints format it differently.
    epoch = 1796439545
    instant = datetime.fromtimestamp(epoch, tz=timezone.utc)
    catalog_payload = {"resultSetSize": 1, "results": [
        {"resource": {"id": "erm2-nwe9", "name": "311 Service Requests",
                      "description": "All 311 requests",
                      "updatedAt": instant.strftime("%Y-%m-%dT%H:%M:%S.000Z")},
         "metadata": {"domain": _DOMAIN}}]}
    view_payload = {"name": "311 Service Requests", "description": "All 311 requests",
                    "rowsUpdatedAt": epoch,
                    "columns": [{"fieldName": "unique_key", "name": "Unique Key",
                                 "dataTypeName": "text"}]}

    def serve(payload_by_url):
        def get(url, params=None, headers=None, timeout=None, **kwargs):
            return SimpleNamespace(status_code=200, headers={},
                                   json=lambda: payload_by_url[url])
        return get

    scanning = SocrataDataLoader({"domain": _DOMAIN})
    monkeypatch.setattr(scanning._session, "get", serve({_CATALOG: catalog_payload}))
    catalog_entry = scanning.list_tables()[0]

    pinned = SocrataDataLoader({"domain": _DOMAIN, "dataset_id": "erm2-nwe9"})
    monkeypatch.setattr(pinned._session, "get", serve({_VIEW: view_payload}))
    direct_entry = pinned.list_tables()[0]

    assert set(direct_entry) == set(catalog_entry) == {"name", "table_key", "path", "metadata"}
    assert set(direct_entry["metadata"]) == set(catalog_entry["metadata"])
    for key in ("name", "table_key", "path"):
        assert direct_entry[key] == catalog_entry[key]
    for key in ("dataset_id", "display_name", "description"):
        assert direct_entry["metadata"][key] == catalog_entry["metadata"][key]
    parse = lambda text: datetime.fromisoformat(text.replace("Z", "+00:00"))
    assert parse(direct_entry["metadata"]["updated_at"]) == parse(catalog_entry["metadata"]["updated_at"])


def test_test_connection_validates_the_dataset_pin(monkeypatch):
    instance = SocrataDataLoader({"domain": _DOMAIN, "dataset_id": "erm2-nwe9"})

    def get(url, params=None, headers=None, timeout=None, **kwargs):
        assert url == _VIEW
        return SimpleNamespace(status_code=404, headers={},
                               json=lambda: {"message": "not found"})

    monkeypatch.setattr(instance._session, "get", get)
    with pytest.raises(ValueError, match="404"):
        instance.test_connection()


def test_soql_literal_rejects_non_finite_numbers():
    column = sc._Column(name="amount", label="Amount", source_type="number", kind="number")
    for bad in (float("nan"), float("inf"), float("-inf"), "nan", "inf", "1e999"):
        with pytest.raises(ValueError, match="finite"):
            sc._soql_literal(bad, column)
    assert sc._soql_literal(2.5, column) == "2.5"
    assert sc._soql_literal(3, column) == "3"
    # Large ints keep every digit: they must not round-trip through float.
    assert sc._soql_literal(10**20 + 1, column) == str(10**20 + 1)


def test_domain_rejects_query_and_fragment():
    for bad in ("https://data.cityofnewyork.us/?only=datasets",
                "data.cityofnewyork.us#frag",
                "https://data.cityofnewyork.us/?q=311"):
        with pytest.raises(ValueError):
            normalize_portal_domain(bad)


def test_metadata_reports_source_types(loader):
    metadata = loader.get_metadata(["erm2-nwe9"])
    columns = {column["name"]: column for column in metadata["columns"]}

    assert columns["created_date"]["type"] == "calendar_date"
    assert columns["created_date"]["is_dttm"] is True
    assert columns["latitude"]["is_dttm"] is False
    assert columns["unique_key"]["description"] == "Unique Key"
    assert metadata["description"] == "311 Service Requests: All 311 service requests"
    assert metadata["updated_at"] == datetime.fromtimestamp(1796439535, tz=timezone.utc).isoformat()


def test_fetch_pushes_soql_and_converts_types(loader):
    loader.pages = [[
        {"unique_key": "71333374", "created_date": "2026-12-03T02:06:33.000", "borough": "BROOKLYN",
         "latitude": "40.689863601481306", "location": {"latitude": "40.689863601481306",
                                                        "longitude": "-73.9", "human_address": "{}"}},
    ]]
    table = loader.fetch_data_as_arrow("erm2-nwe9", {
        "size": 3,
        "columns": ["unique_key", "created_date", "borough", "latitude", "location"],
        "source_filters": [{"column": "borough", "operator": "IN", "value": ["BROOKLYN", "QUEENS"]}],
        "sort_columns": ["created_date"],
        "sort_order": "desc",
    })

    url, params = loader.calls[-1]
    assert url == _ROWS
    assert params["$select"] == "`unique_key`, `created_date`, `borough`, `latitude`, `location`"
    assert params["$where"] == "`borough` IN ('BROOKLYN', 'QUEENS')"
    assert params["$order"] == "`created_date` DESC"
    assert params["$limit"] == 3
    assert params["$offset"] == 0
    row = table.to_pylist()[0]
    assert row["unique_key"] == "71333374"
    assert str(row["created_date"]).startswith("2026-12-03 02:06:33")
    assert row["latitude"] == pytest.approx(40.689863601481306)
    assert row["location"] == "40.689863601481306, -73.9"


def test_fetch_pages_through_offset(loader, monkeypatch):
    monkeypatch.setattr(sc, "_PAGE_SIZE", 2)
    loader.pages = [
        [{"unique_key": "1"}, {"unique_key": "2"}],
        [{"unique_key": "3"}, {"unique_key": "4"}],
    ]
    table = loader.fetch_data_as_arrow("erm2-nwe9", {"size": 4, "columns": ["unique_key"]})

    assert table.column("unique_key").to_pylist() == ["1", "2", "3", "4"]
    row_calls = [params for url, params in loader.calls if url == _ROWS]
    assert [params["$offset"] for params in row_calls] == [0, 2]
    assert [params["$limit"] for params in row_calls] == [2, 2]
    # Paging needs a total order, or pages can skip or repeat rows.
    assert row_calls[0]["$order"] == ":id ASC"


def test_unknown_filter_column_is_rejected(loader):
    with pytest.raises(ValueError, match="Unknown filter column"):
        loader.fetch_data_as_arrow("erm2-nwe9", {
            "size": 5,
            "source_filters": [{"column": "nope", "operator": "EQ", "value": "x"}],
        })


def test_dataset_id_is_validated(loader):
    with pytest.raises(ValueError, match="not a Socrata dataset id"):
        loader.get_metadata(["../etc/passwd"])


def test_http_error_is_explained(loader):
    loader.errors[_VIEW] = (404, {"message": "Not Found"})
    with pytest.raises(ValueError, match="no such dataset"):
        loader.get_metadata(["erm2-nwe9"])


def test_group_by_and_aggregates_run_on_the_portal(loader):
    loader.pages = [[{"borough": "BROOKLYN", "agg_0": "2", "agg_1": "40.5"},
                     {"borough": "QUEENS", "agg_0": "1", "agg_1": "40.7"}]]
    table = loader.query_data_as_arrow("erm2-nwe9", {
        "group_by": ["borough"],
        "aggregates": [{"column": "unique_key", "op": "count_distinct", "as": "requests"},
                       {"column": "latitude", "op": "avg"}],
        "filters": [{"column": "latitude", "op": "BETWEEN", "value": [40, 41]},
                    {"column": "borough", "op": "ILIKE", "value": "Kl"}],
        "order_by": [{"column": "requests", "dir": "desc"}],
    }, 10)

    params = loader.calls[-1][1]
    assert params["$select"] == "`borough`, count(distinct `unique_key`) AS agg_0, avg(`latitude`) AS agg_1"
    assert params["$group"] == "`borough`"
    assert params["$where"] == "`latitude` BETWEEN 40 AND 41 AND lower(`borough`) LIKE '%kl%'"
    assert params["$order"] == "agg_0 DESC"
    assert table.to_pylist() == [{"borough": "BROOKLYN", "requests": 2, "avg_latitude": 40.5},
                                 {"borough": "QUEENS", "requests": 1, "avg_latitude": 40.7}]


def test_sum_of_a_text_column_is_rejected_before_the_request(loader):
    with pytest.raises(ValueError, match="sum needs a number column"):
        loader.query_data_as_arrow("erm2-nwe9", {"aggregates": [{"column": "borough", "op": "sum"}]}, 1)
    assert all(url != _ROWS for url, _ in loader.calls)
