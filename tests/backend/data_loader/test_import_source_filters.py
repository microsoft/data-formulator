"""Row imports keep their ``source_filters`` on SQL Server, BigQuery and Databricks.

Only the connection is replaced; the tests check the SQL each loader sends.
"""
from __future__ import annotations

from unittest.mock import Mock

import pyarrow as pa
import pytest

from data_formulator.data_loader.bigquery_data_loader import BigQueryDataLoader
from data_formulator.data_loader.databricks_data_loader import DatabricksDataLoader
from data_formulator.data_loader.mssql_data_loader import MSSQLDataLoader

pytestmark = [pytest.mark.backend]

RESULT = pa.table({"region": ["West"]})


def _mssql(options):
    loader = object.__new__(MSSQLDataLoader)
    loader._safe_select_list = Mock(return_value="*")
    loader._execute_query = Mock(return_value=RESULT)
    loader.fetch_data_as_arrow("dbo.orders", options)
    return loader._execute_query.call_args.args[0]


def _bigquery(options):
    loader = object.__new__(BigQueryDataLoader)
    loader.client = Mock()
    loader.client.get_table.return_value.schema = []
    loader.client.query.return_value.to_arrow.return_value = RESULT
    loader.fetch_data_as_arrow("proj.ds.orders", options)
    return loader.client.query.call_args.args[0]


def _databricks(options):
    loader = object.__new__(DatabricksDataLoader)
    loader.catalog, loader.schema = "main", "sales"
    loader._query_arrow = Mock(return_value=RESULT)
    loader.fetch_data_as_arrow("main.sales.orders", options)
    return loader._query_arrow.call_args.args[0]


def _filter(value, operator="EQ"):
    return {"source_filters": [{"column": "region", "operator": operator, "value": value}]}


@pytest.mark.parametrize(("import_sql", "expected"), [
    (_mssql, (
        "SELECT TOP 10 * FROM [dbo].[orders] "
        "WHERE [region] = 'West' AND [amount] BETWEEN 1 AND 5 ORDER BY [amount] DESC"
    )),
    (_bigquery, (
        "SELECT * FROM `proj.ds.orders` "
        "WHERE `region` = 'West' AND `amount` BETWEEN 1 AND 5 ORDER BY `amount` DESC LIMIT 10"
    )),
    (_databricks, (
        "SELECT * FROM `main`.`sales`.`orders` "
        "WHERE `region` = 'West' AND `amount` BETWEEN 1 AND 5 ORDER BY `amount` DESC LIMIT 10"
    )),
])
def test_filters_run_on_the_source_before_the_row_limit(import_sql, expected):
    assert import_sql({
        "source_filters": [
            {"column": "region", "operator": "EQ", "value": "West"},
            {"column": "amount", "operator": "BETWEEN", "value": [1, 5]},
        ],
        "sort_columns": ["amount"], "sort_order": "desc", "size": 10,
    }) == expected


@pytest.mark.parametrize("import_sql", [_mssql, _bigquery, _databricks])
def test_no_filters_means_no_where_clause(import_sql):
    assert "WHERE" not in import_sql({"size": 10})


@pytest.mark.parametrize("import_sql", [_mssql, _bigquery, _databricks])
def test_a_filter_that_cannot_be_compiled_fails_the_import(import_sql):
    with pytest.raises(ValueError):
        import_sql(_filter("W.*", operator="REGEX"))
    with pytest.raises(ValueError):
        import_sql(_filter([], operator="IN"))


@pytest.mark.parametrize(("import_sql", "value", "literal"), [
    (_mssql, "O'Brien", "'O''Brien'"),
    (_mssql, "a\\b", "'a\\b'"),
    (_mssql, "東京", "N'東京'"),
    (_bigquery, "O'Brien", "'O\\'Brien'"),
    (_bigquery, "a\\b", "'a\\\\b'"),
    (_bigquery, "東京", "'東京'"),
    (_databricks, "O'Brien", "'O\\'Brien'"),
    (_databricks, "a\\b", "'a\\\\b'"),
    (_databricks, "\\' OR 1=1 -- ", "'\\\\\\' OR 1=1 -- '"),
])
def test_text_values_are_escaped_the_way_the_source_reads_them(import_sql, value, literal):
    assert f"= {literal}" in import_sql(_filter(value))


@pytest.mark.parametrize(("import_sql", "predicate"), [
    (_mssql, "LOWER([region]) LIKE LOWER('%o''b%')"),
    (_bigquery, "LOWER(`region`) LIKE LOWER('%o\\'b%')"),
    (_databricks, "`region` ILIKE '%o\\'b%'"),
])
def test_text_search_filters(import_sql, predicate):
    assert f"WHERE {predicate}" in import_sql(_filter("o'b", operator="ILIKE"))


def test_databricks_still_accepts_legacy_conditions():
    sql = _databricks({"conditions": [{"column": "region", "operator": "=", "value": "West"}]})
    assert "WHERE `region` = 'West'" in sql
