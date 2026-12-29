# Copyright (c) Microsoft Corporation.
# Licensed under the MIT License.

from __future__ import annotations

from unittest.mock import patch

import pyarrow as pa
import pytest
from data_formulator.data_loader.external_data_loader import (
    build_source_filter_where_clause_inline,
)
from data_formulator.data_loader.trino_data_loader import (
    TrinoDataLoader,
    _parse_qualified_identifier,
)

pytestmark = pytest.mark.backend


class FakeCursor:
    def __init__(self, connection):
        self.connection = connection
        self.description = None
        self.rows = []

    def execute(self, query):
        self.connection.queries.append(query)
        result = self.connection.results.pop(0)
        self.description = [(name,) for name in result.column_names]
        self.rows = [
            tuple(row[name] for name in result.column_names)
            for row in result.to_pylist()
        ]
        return self

    def fetchall(self):
        return self.rows

    def close(self):
        return None


class FakeConnection:
    def __init__(self, results=None):
        self.results = list(results or [])
        self.queries = []
        self.closed = False

    def cursor(self):
        return FakeCursor(self)

    def close(self):
        self.closed = True


def make_loader(connection=None, **params):
    connection = connection or FakeConnection()
    defaults = {"host": "trino.example.test", "user": "analyst"}
    defaults.update(params)
    with patch(
        "data_formulator.data_loader.trino_data_loader.connect", return_value=connection
    ) as connect_mock:
        loader = TrinoDataLoader(defaults)
    return loader, connection, connect_mock


def test_list_params_and_hierarchy_are_well_formed():
    params = {item["name"]: item for item in TrinoDataLoader.list_params()}
    assert params["host"]["required"] is True
    assert params["user"]["required"] is True
    assert params["password"]["sensitive"] is True
    assert params["verify"]["default"] is True
    assert [item["key"] for item in TrinoDataLoader.catalog_hierarchy()] == [
        "catalog",
        "schema",
        "table",
    ]


def test_constructor_uses_basic_auth_and_tls_by_default():
    loader, _, connect_mock = make_loader(password="secret")
    kwargs = connect_mock.call_args.kwargs
    assert kwargs["http_scheme"] == "https"
    assert kwargs["verify"] is True
    assert kwargs["auth"] is not None
    assert "allow_insecure_auth" not in kwargs
    assert "password" not in loader.get_safe_params()


def test_constructor_uses_ca_path_and_host_url_scheme():
    with patch(
        "data_formulator.data_loader.trino_data_loader.connect",
        return_value=FakeConnection(),
    ) as connect_mock:
        TrinoDataLoader(
            {
                "host": "http://trino.example.test:8080",
                "user": "analyst",
                "tls_ca_path": "/etc/ssl/trino-ca.pem",
            }
        )
    kwargs = connect_mock.call_args.kwargs
    assert kwargs["http_scheme"] == "http"
    assert kwargs["port"] == 8080
    assert kwargs["verify"] == "/etc/ssl/trino-ca.pem"


def test_constructor_rejects_embedded_credentials_in_host():
    with patch("data_formulator.data_loader.trino_data_loader.connect") as connect_mock:
        with pytest.raises(ValueError, match="Do not embed Trino credentials"):
            TrinoDataLoader(
                {"host": "https://user:secret@trino.example.test", "user": "analyst"}
            )
        connect_mock.assert_not_called()


def test_constructor_rejects_invalid_connection_values_before_connecting():
    for params, expected in [
        ({"host": "", "user": "analyst"}, "host is required"),
        ({"host": "trino.example.test", "user": ""}, "user is required"),
        ({"host": "trino.example.test", "user": "analyst", "port": 70000}, "port"),
        ({"host": "trino.example.test", "user": "analyst", "port": 0}, "port"),
        (
            {"host": "trino.example.test", "user": "analyst", "http_scheme": "ftp"},
            "http_scheme",
        ),
        (
            {"host": "trino.example.test", "user": "analyst", "request_timeout": 0},
            "request_timeout",
        ),
        (
            {"host": "trino.example.test", "user": "analyst", "request_timeout": 1.5},
            "request_timeout",
        ),
    ]:
        with patch(
            "data_formulator.data_loader.trino_data_loader.connect"
        ) as connect_mock:
            with pytest.raises(ValueError, match=expected):
                TrinoDataLoader(params)
            connect_mock.assert_not_called()


def test_connection_error_redacts_password():
    with (
        patch(
            "data_formulator.data_loader.trino_data_loader.connect",
            side_effect=RuntimeError("authentication failed for secret"),
        ),
        pytest.raises(ValueError) as error,
    ):
        TrinoDataLoader(
            {
                "host": "trino.example.test",
                "user": "analyst",
                "password": "secret",
            }
        )
    assert "secret" not in str(error.value)


def test_list_tables_returns_catalog_metadata():
    connection = FakeConnection(
        [
            pa.table(
                {
                    "table_cat": ["hive"],
                    "table_schem": ["default"],
                    "table_name": ["orders"],
                    "table_type": ["TABLE"],
                    "remarks": ["Order records"],
                }
            ),
            pa.table(
                {
                    "table_cat": ["hive"],
                    "table_schem": ["default"],
                    "table_name": ["orders"],
                    "column_name": ["order_id"],
                    "type_name": ["bigint"],
                    "remarks": ["Primary key"],
                }
            ),
        ]
    )
    loader, _, _ = make_loader(connection)

    tables = loader.list_tables()

    assert len(tables) == 1
    assert tables[0]["name"] == '"hive"."default"."orders"'
    assert tables[0]["path"] == ["hive", "default", "orders"]
    assert tables[0]["metadata"]["description"] == "Order records"
    assert tables[0]["metadata"]["columns"] == [
        {"name": "order_id", "type": "bigint", "description": "Primary key"}
    ]
    assert "system.jdbc.tables" in connection.queries[0]
    assert "system.jdbc.columns" in connection.queries[1]


def test_list_tables_applies_pinned_catalog_and_schema():
    connection = FakeConnection([pa.table({}), pa.table({})])
    loader, _, _ = make_loader(connection, catalog="hive", schema="default")

    assert loader.list_tables() == []
    assert "table_cat = 'hive'" in connection.queries[0]
    assert "table_schem = 'default'" in connection.queries[0]
    assert "table_cat = 'hive'" in connection.queries[1]
    assert "table_schem = 'default'" in connection.queries[1]


def test_ls_browses_catalog_schema_and_table_levels():
    connection = FakeConnection(
        [
            pa.table({"Catalog": ["hive", "tpch"]}),
            pa.table({"Schema": ["default", "analytics"]}),
            pa.table({"Table": ["orders", "customers"]}),
        ]
    )
    loader, _, _ = make_loader(connection)

    catalogs = loader.ls([])
    schemas = loader.ls(["hive"])
    tables = loader.ls(["hive", "default"])

    assert [node.name for node in catalogs] == ["hive", "tpch"]
    assert [node.name for node in schemas] == ["default", "analytics"]
    assert [node.name for node in tables] == ["orders", "customers"]
    assert tables[0].metadata["_source_name"] == '"hive"."default"."orders"'


def test_fetch_data_as_arrow_quotes_identifiers_and_bounds_import():
    connection = FakeConnection([pa.table({"order id": [7]})])
    loader, _, _ = make_loader(connection)

    result = loader.fetch_data_as_arrow(
        '"hive"."default"."orders"',
        {
            "size": 25,
            "columns": ["order id"],
            "source_filters": [
                {"column": "status", "operator": "ILIKE", "value": "paid"}
            ],
            "conditions": [{"column": "region", "operator": "=", "value": "west"}],
            "sort_columns": ["order id"],
            "sort_order": "desc",
        },
    )

    assert result.to_pylist() == [{"order id": 7}]
    query = connection.queries[0]
    assert 'SELECT "order id" FROM "hive"."default"."orders"' in query
    assert 'LOWER("status") LIKE LOWER' in query
    assert '"region"' in query
    assert "AND" in query
    assert 'ORDER BY "order id" DESC LIMIT 25' in query


def test_fetch_data_as_arrow_rejects_tables_outside_pinned_scope():
    loader, connection, _ = make_loader(catalog="hive")
    with pytest.raises(ValueError, match="pinned Trino catalog"):
        loader.fetch_data_as_arrow('"other"."default"."orders"')
    assert connection.queries == []


@pytest.mark.parametrize("size", [-1, True, 1.5, "not-a-number"])
def test_fetch_data_as_arrow_rejects_invalid_limits(size):
    loader, connection, _ = make_loader(connection=FakeConnection())
    with pytest.raises((TypeError, ValueError), match="size"):
        loader.fetch_data_as_arrow('"hive"."default"."orders"', {"size": size})
    assert connection.queries == []


def test_get_metadata_reads_describe_output():
    connection = FakeConnection(
        [
            pa.table(
                {
                    "Column": ["order_id", "status"],
                    "Type": ["bigint", "varchar"],
                    "Comment": ["Primary key", None],
                }
            )
        ]
    )
    loader, _, _ = make_loader(connection)

    metadata = loader.get_metadata(["hive", "default", "orders"])

    assert metadata["source_metadata_status"] == "synced"
    assert metadata["columns"] == [
        {"name": "order_id", "type": "bigint", "description": "Primary key"},
        {"name": "status", "type": "varchar"},
    ]
    assert 'DESCRIBE "hive"."default"."orders"' in connection.queries[0]


def test_probe_runs_bounded_native_sql():
    connection = FakeConnection([pa.table({"total": [4]})])
    loader, _, _ = make_loader(connection)

    result = loader.probe(
        ["hive", "default", "orders"],
        {"aggregates": [{"op": "count", "as": "total"}], "limit": 10},
    )

    assert result["exact"] is True
    assert result["rows"] == [{"total": 4}]
    assert 'count(*) AS "total"' in connection.queries[0]
    assert 'FROM "hive"."default"."orders"' in connection.queries[0]
    assert connection.queries[0].endswith("LIMIT 10")


def test_close_closes_connection():
    loader, connection, _ = make_loader()
    loader.close()
    assert connection.closed is True


@pytest.mark.parametrize(
    ("value", "expected"),
    [
        ('"hive"."default"."orders"', ("hive", "default", "orders")),
        (
            '"catalog.with.dot"."schema"."table.with.dot"',
            ("catalog.with.dot", "schema", "table.with.dot"),
        ),
        ('"cat""alog"."schema"."table"', ('cat"alog', "schema", "table")),
    ],
)
def test_parse_qualified_identifier(value, expected):
    assert _parse_qualified_identifier(value) == expected


@pytest.mark.parametrize(
    "value",
    [
        "",
        "hive.default",
        '"hive"."default"."orders".',
        '"hive"."default"."orders";DROP TABLE x',
    ],
)
def test_parse_qualified_identifier_rejects_invalid_values(value):
    with pytest.raises(ValueError):
        parts = _parse_qualified_identifier(value)
        TrinoDataLoader._format_source_table(parts)


def test_trino_ilike_filter_uses_lower_like_emulation():
    where = build_source_filter_where_clause_inline(
        [{"column": "status", "operator": "ILIKE", "value": "paid"}],
        quote_char='"',
        dialect="trino",
    )
    assert where == "WHERE LOWER(\"status\") LIKE LOWER('%paid%')"
