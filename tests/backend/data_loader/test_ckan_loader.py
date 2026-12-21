# Copyright (c) Microsoft Corporation.
# Licensed under the MIT License.

from __future__ import annotations

import json

import pytest

from data_formulator.data_loader import ckan_data_loader as ck
from data_formulator.data_loader.ckan_data_loader import CkanDataLoader, file_kind, normalize_site_url

pytestmark = [pytest.mark.backend]

_SITE = "https://data.example.gov/data"
_ACTION = f"{_SITE}/api/3/action/"
_TABLE = "11111111-aaaa-bbbb-cccc-000000000001"
_FILE = "11111111-aaaa-bbbb-cccc-000000000002"
_FILE_URL = "https://files.example.org/permits.csv"

_PACKAGE = {
    "id": "pkg-1", "name": "building-permits", "title": "Building Permits",
    "organization": {"name": "city", "title": "City of Example"},
    "metadata_modified": "2026-12-01T00:00:00",
    "resources": [
        {"id": _TABLE, "name": "Permits", "format": "CSV", "datastore_active": True,
         "url": f"{_SITE}/dataset/pkg-1/resource/{_TABLE}/download/permits.csv"},
        {"id": _FILE, "name": "", "format": "text/csv", "datastore_active": False, "url": _FILE_URL},
        {"id": "11111111-aaaa-bbbb-cccc-000000000003", "name": "Data dictionary", "format": "PDF",
         "url": "https://files.example.org/dictionary.pdf"},
        {"id": "11111111-aaaa-bbbb-cccc-000000000004", "name": "Areas", "format": "GeoJSON",
         "url": "https://files.example.org/areas.json"},
    ],
}
_FIELDS = [
    {"id": "_id", "type": "int"},
    {"id": "ward", "type": "text", "info": {"label": "Ward", "notes": "Council ward"}},
    {"id": "issued", "type": "timestamp"},
    {"id": "cost", "type": "numeric"},
]


class _Response:
    def __init__(self, status=200, payload=None, content=b"", headers=None):
        self.status_code = status
        self.headers = headers or {}
        self._payload = payload
        self._content = content

    @property
    def is_redirect(self):
        return self.status_code in (301, 302, 303, 307, 308)

    def json(self):
        if self._payload is None:
            raise ValueError("not json")
        return self._payload

    def iter_content(self, chunk_size=1):
        yield self._content

    def close(self):
        pass

    def __enter__(self):
        return self

    def __exit__(self, *exc):
        return False


def _ok(result):
    return _Response(payload={"success": True, "result": result})


@pytest.fixture
def portal(monkeypatch):
    """A fake portal: ``routes`` maps an action (or a full URL) to a function of the request params."""
    calls = []
    routes = {
        "package_search": lambda params: _ok({"count": 1, "results": [_PACKAGE]}),
        "package_show": lambda params: _ok(_PACKAGE),
        "resource_show": lambda params: _ok(next(
            {**item, "package_id": _PACKAGE["id"]} for item in _PACKAGE["resources"] if item["id"] == params["id"])),
        "datastore_search": lambda params: _ok({"fields": _FIELDS, "total": 3, "records": []}),
    }

    def install(loader):
        def get(url, params=None, headers=None, timeout=None, **kwargs):
            calls.append((url, dict(params or {}), dict(headers or {})))
            route = routes.get(url) or routes.get(url.removeprefix(_ACTION))
            if route is None:
                return _Response(404, {"success": False, "error": {"message": "Not found"}})
            return route(params or {})
        monkeypatch.setattr(loader._session, "get", get)
        return loader

    return type("Portal", (), {"calls": calls, "routes": routes, "install": staticmethod(install)})


def test_site_url_keeps_the_portal_path():
    assert normalize_site_url("data.example.gov/data/") == _SITE
    assert normalize_site_url("https://open.canada.ca/data/en/dataset/abc") == "https://open.canada.ca/data/en"
    assert normalize_site_url("http://localhost:5000/api/3/action/status_show") == "http://localhost:5000"
    for bad in ("", "ftp://data.example.gov", "https://data.example.gov/?q=x", "https://user:pw@data.example.gov"):
        with pytest.raises(ValueError):
            normalize_site_url(bad)


def test_file_kind_reads_free_text_formats():
    def kind(fmt, url="https://x.org/file"):
        return file_kind({"format": fmt, "url": url})

    assert kind("CSV (EXTERNAL DOWNLOAD)") == "csv"
    assert kind("excel (.xlsx)") == "excel"
    assert kind("", "https://x.org/data.parquet") == "parquet"
    assert kind("JSON", "https://x.org/api/records") is None   # an API, not a file
    assert kind("JSON", "https://x.org/records.json") == "json"
    assert kind("GeoJSON", "https://x.org/areas.json") is None
    assert kind("PDF", "https://x.org/a.pdf") is None


def test_catalog_lists_readable_resources_under_their_dataset(portal):
    loader = portal.install(CkanDataLoader({"url": _SITE, "organization": f"{_SITE}/organization/city",
                                            "api_token": "secret"}))
    tables = loader.list_tables()

    assert [table["name"] for table in tables] == [_TABLE, _FILE]
    assert tables[0]["path"] == ["building-permits", _TABLE]
    assert tables[0]["metadata"]["display_name"] == "Permits"
    assert tables[0]["metadata"]["source"] == "datastore"
    assert tables[1]["metadata"]["display_name"] == "Building Permits (text/csv)"
    url, params, headers = portal.calls[0]
    assert url == _ACTION + "package_search"
    assert params["fq"] == 'organization:"city"'
    assert params["include_private"] == "true"
    assert headers["Authorization"] == "secret"
    assert [node.name for node in loader.ls([])] == ["building-permits"]
    assert [node.name for node in loader.ls(["building-permits"])] == [_TABLE, _FILE]


def test_pinned_dataset_limits_the_connection(portal):
    loader = portal.install(CkanDataLoader({"url": _SITE, "dataset": "building-permits"}))

    assert [level["key"] for level in loader.effective_hierarchy()] == ["table"]
    assert [node.name for node in loader.ls([])] == [_TABLE, _FILE]
    with pytest.raises(ValueError, match="limited to dataset"):
        loader.get_metadata(["99999999-aaaa-bbbb-cccc-000000000009"])


def test_metadata_hides_datastore_internals(portal):
    loader = portal.install(CkanDataLoader({"url": _SITE}))
    loader.list_tables()
    metadata = loader.get_metadata(["building-permits", _TABLE])

    assert [column["name"] for column in metadata["columns"]] == ["ward", "issued", "cost"]
    assert metadata["columns"][0]["description"] == "Ward: Council ward"
    assert metadata["columns"][1]["is_dttm"] is True
    assert metadata["row_count"] == 3


def test_grouped_query_runs_as_sql_on_the_portal(portal):
    sql = []

    def run(params):
        sql.append(params["sql"])
        return _ok({"records": [{"ward": "1", "permits": 2, "avg_cost": "10.5"}],
                    "fields": [{"id": "ward", "type": "text"}, {"id": "permits", "type": "int8"},
                               {"id": "avg_cost", "type": "numeric"}]})

    portal.routes["datastore_search_sql"] = run
    loader = portal.install(CkanDataLoader({"url": _SITE}))
    table = loader.query_data_as_arrow(_TABLE, {
        "group_by": ["ward"],
        "aggregates": [{"op": "count", "as": "permits"}, {"op": "avg", "column": "cost"}],
        "filters": [{"column": "cost", "op": "GT", "value": 5}],
        "order_by": [{"column": "permits", "dir": "desc"}],
    }, 10)

    assert sql == [f'SELECT "ward", count(*) AS "permits", avg("cost") AS "avg_cost" FROM "{_TABLE}" '
                   'WHERE "cost" > 5 GROUP BY "ward" ORDER BY "permits" DESC, "ward" ASC LIMIT 10']
    assert table.to_pylist() == [{"ward": "1", "permits": 2, "avg_cost": 10.5}]


def test_sql_pages_in_a_stable_order_down_to_the_portal_cap(portal, monkeypatch):
    monkeypatch.setattr(ck, "_PAGE_SIZE", 4)
    sql = []
    pages = [[{"ward": "a"}, {"ward": "b"}], [{"ward": "c"}, {"ward": "d"}], [{"ward": "e"}]]

    def run(params):
        sql.append(params["sql"])
        return _ok({"records": pages.pop(0), "records_truncated": True, "fields": [{"id": "ward", "type": "text"}]})

    portal.routes["datastore_search_sql"] = run
    loader = portal.install(CkanDataLoader({"url": _SITE}))
    table = loader.query_data_as_arrow(_TABLE, {"columns": ["ward"]}, 5)

    assert table.column("ward").to_pylist() == ["a", "b", "c", "d", "e"]
    assert [statement.split(" ORDER BY ")[1] for statement in sql] == [
        '"_id" ASC LIMIT 4', '"_id" ASC LIMIT 2 OFFSET 2', '"_id" ASC LIMIT 1 OFFSET 4']


def test_portal_without_sql_filters_by_equality_and_computes_the_rest(portal):
    portal.routes["datastore_search_sql"] = lambda params: _Response(
        400, {"success": False, "error": "Bad request - Action name not known: datastore_search_sql"})
    searches = []

    def search(params):
        if params.get("limit") == 0:
            return _ok({"fields": _FIELDS, "total": 3, "records": []})
        searches.append(params)
        return _ok({"total": 3, "records": [{"ward": "1", "cost": "4"}, {"ward": "1", "cost": "12"},
                                            {"ward": "2", "cost": "30"}]})

    portal.routes["datastore_search"] = search
    loader = portal.install(CkanDataLoader({"url": _SITE}))
    table = loader.query_data_as_arrow(_TABLE, {
        "group_by": ["ward"],
        "aggregates": [{"op": "sum", "column": "cost", "as": "total"}],
        "filters": [{"column": "ward", "op": "IN", "value": [1, 2]}, {"column": "cost", "op": "GT", "value": 5}],
        "order_by": [{"column": "ward"}],
    }, 10)

    assert loader._sql_search is False
    assert json.loads(searches[0]["filters"]) == {"ward": ["1", "2"]}
    assert searches[0]["fields"] == "ward,cost"
    assert [(row["ward"], int(row["total"])) for row in table.to_pylist()] == [("1", 12), ("2", 30)]


def test_local_computation_refuses_too_many_rows(portal, monkeypatch):
    monkeypatch.setattr(ck, "_LOCAL_SCAN_MAX", 2)
    portal.routes["datastore_search_sql"] = lambda params: _Response(
        400, {"success": False, "error": "Bad request - Action name not known: datastore_search_sql"})
    portal.routes["datastore_search"] = lambda params: _ok({"fields": _FIELDS, "total": 3, "records": [{}]})
    loader = portal.install(CkanDataLoader({"url": _SITE}))

    with pytest.raises(ValueError, match="3 rows match"):
        loader.query_data_as_arrow(_TABLE, {"aggregates": [{"op": "count"}]}, 1)


def test_sql_errors_are_explained_without_falling_back(portal):
    portal.routes["datastore_search_sql"] = lambda params: _Response(409, {"success": False, "error": {
        "query": ['(psycopg2.errors.UndefinedFunction) function lower(numeric) does not exist\nLINE 1: …'],
        "__type": "Validation Error"}})
    loader = portal.install(CkanDataLoader({"url": _SITE}))

    with pytest.raises(ValueError, match=r"\(409\).*function lower\(numeric\) does not exist$"):
        loader.query_data_as_arrow(_TABLE, {"filters": [{"column": "cost", "op": "ILIKE", "value": "1"}]}, 5)
    assert loader._sql_search is None


def test_sum_of_a_text_column_is_rejected_before_the_query(portal):
    loader = portal.install(CkanDataLoader({"url": _SITE}))

    with pytest.raises(ValueError, match="sum needs a numeric column"):
        loader.query_data_as_arrow(_TABLE, {"aggregates": [{"op": "sum", "column": "ward"}]}, 1)
    assert all("datastore_search_sql" not in url for url, _, _ in portal.calls)


def test_file_download_keeps_the_token_on_the_portal(portal):
    portal.routes[_FILE_URL] = lambda params: _Response(content=b"ward,cost\n1,4\n2,30\n")
    loader = portal.install(CkanDataLoader({"url": _SITE, "api_token": "secret"}))
    loader.list_tables()
    table = loader.query_data_as_arrow(_FILE, {"filters": [{"column": "cost", "op": "GT", "value": 5}]}, 10)

    assert table.to_pylist() == [{"ward": 2, "cost": 30}]
    download = next(call for call in portal.calls if call[0] == _FILE_URL)
    assert "Authorization" not in download[2]
    loader.query_data_as_arrow(_FILE, {"aggregates": [{"op": "count"}]}, 1)
    assert sum(call[0] == _FILE_URL for call in portal.calls) == 1


def test_action_refuses_a_redirect_to_cloud_metadata(portal):
    portal.routes["package_search"] = lambda params: _Response(
        302, headers={"Location": "http://169.254.169.254/latest/meta-data/"})
    loader = portal.install(CkanDataLoader({"url": _SITE}))

    with pytest.raises(ValueError, match="cloud instance metadata"):
        loader._action("package_search", {})


def test_action_sends_the_token_to_the_portal(portal):
    loader = portal.install(CkanDataLoader({"url": _SITE, "api_token": "secret"}))
    loader._action("package_search", {})

    assert portal.calls[0][2].get("Authorization") == "secret"


def test_action_does_not_send_the_token_across_a_redirect(portal):
    target = "https://other.example.org/api/3/action/package_search"
    portal.routes["package_search"] = lambda params: _Response(
        302, headers={"Location": target})
    portal.routes[target] = lambda params: _ok({"count": 0, "results": []})
    loader = portal.install(CkanDataLoader({"url": _SITE, "api_token": "secret"}))

    loader._action("package_search", {})

    assert portal.calls[0][2].get("Authorization") == "secret"
    assert "Authorization" not in portal.calls[1][2]


def test_file_download_refuses_a_redirect_to_cloud_metadata(portal):
    portal.routes[_FILE_URL] = lambda params: _Response(
        302, headers={"Location": "http://169.254.169.254/latest/meta-data/"})
    loader = portal.install(CkanDataLoader({"url": _SITE}))
    loader.list_tables()

    with pytest.raises(ValueError, match="cloud instance metadata"):
        loader.query_data_as_arrow(_FILE, {}, 5)


def test_search_sort_sends_the_verbatim_name_in_one_quote_pair():
    loader = CkanDataLoader({"url": _SITE})
    seen = []

    def action(name, params):
        seen.append(params)
        return {"total": 0, "records": []}

    loader._action = action
    column = ck._Column(name='we"ird', source_type="text", kind="text")
    loader._query_search(_TABLE,
                         {"columns": ['we"ird'],
                          "order_by": [{"column": 'we"ird', "dir": "desc"}]},
                         10, {'we"ird': column}, False)

    # CKAN's _parse_sort_clause strips exactly one surrounding quote
    # pair, validates the field against the resource's fields, and
    # re-quotes server-side. Doubling the embedded quote (SQL style)
    # would leave a doubled quote after the strip and fail validation,
    # so the wire format is the verbatim name in a single pair.
    assert seen[0]["sort"] == '"we"ird" desc'


def test_organization_cannot_break_out_of_the_fq_phrase():
    loader = CkanDataLoader({"url": _SITE, "organization": 'x" OR *:* OR organization:"y'})
    assert loader._search_params(None, 0, 0)["fq"] == \
        'organization:"x\\" OR *:* OR organization:\\"y"'

    loader = CkanDataLoader({"url": _SITE, "organization": 'a"b\\c'})
    assert loader._search_params(None, 0, 0)["fq"] == 'organization:"a\\"b\\\\c"'

    # An ordinary slug is unchanged.
    loader = CkanDataLoader({"url": _SITE, "organization": "city-of-boston"})
    assert loader._search_params(None, 0, 0)["fq"] == 'organization:"city-of-boston"'
