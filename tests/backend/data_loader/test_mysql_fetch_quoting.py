import threading

import pyarrow as pa
import pytest

from data_formulator.data_loader.mysql_data_loader import MySQLDataLoader

pytestmark = [pytest.mark.backend]


def _loader_capturing_queries(monkeypatch):
    # __init__ opens a connection, so build the instance bare and set
    # only what fetch_data_as_arrow reads.
    loader = MySQLDataLoader.__new__(MySQLDataLoader)
    loader.database = "appdb"
    loader._lock = threading.Lock()
    queries = []

    def fake_read_sql(query):
        queries.append(query)
        return pa.table({})

    monkeypatch.setattr(loader, "_safe_select_list", lambda schema, table: "*")
    monkeypatch.setattr(loader, "_read_sql", fake_read_sql)
    return loader, queries


def test_dotted_source_table_is_quoted_per_segment(monkeypatch):
    loader, queries = _loader_capturing_queries(monkeypatch)
    loader.fetch_data_as_arrow("otherdb.orders")
    assert queries == ["SELECT * FROM `otherdb`.`orders` LIMIT 2000000"]


def test_plain_source_table_is_quoted(monkeypatch):
    loader, queries = _loader_capturing_queries(monkeypatch)
    loader.fetch_data_as_arrow("orders")
    assert queries == ["SELECT * FROM `orders` LIMIT 2000000"]


def test_join_chain_cannot_escape_the_from_clause(monkeypatch):
    loader, queries = _loader_capturing_queries(monkeypatch)
    loader.fetch_data_as_arrow("orders JOIN secrets ON 1=1")
    # No dot, so the whole value is one quoted identifier: a table
    # literally named that, not a join.
    assert queries == ["SELECT * FROM `orders JOIN secrets ON 1=1` LIMIT 2000000"]


def test_embedded_backtick_is_escaped_not_terminating(monkeypatch):
    loader, queries = _loader_capturing_queries(monkeypatch)
    loader.fetch_data_as_arrow("we`ird")
    assert queries == ["SELECT * FROM `we``ird` LIMIT 2000000"]


def test_extra_dots_stay_inside_one_identifier(monkeypatch):
    loader, queries = _loader_capturing_queries(monkeypatch)
    loader.fetch_data_as_arrow("db.schema.orders")
    assert queries == ["SELECT * FROM `db`.`schema.orders` LIMIT 2000000"]


def test_statement_separator_is_rejected(monkeypatch):
    loader, _queries = _loader_capturing_queries(monkeypatch)
    with pytest.raises(ValueError, match="Invalid identifier"):
        loader.fetch_data_as_arrow("orders; DROP TABLE users")


def test_dotted_join_chain_stays_inside_one_identifier(monkeypatch):
    loader, queries = _loader_capturing_queries(monkeypatch)
    loader.fetch_data_as_arrow("otherdb.orders JOIN secrets ON 1=1")
    assert queries == [
        "SELECT * FROM `otherdb`.`orders JOIN secrets ON 1=1` LIMIT 2000000"]


def test_already_backticked_segments_round_trip(monkeypatch):
    loader, queries = _loader_capturing_queries(monkeypatch)
    loader.fetch_data_as_arrow("`appdb`.`orders`")
    assert queries == ["SELECT * FROM `appdb`.`orders` LIMIT 2000000"]


def test_select_list_lookup_escapes_backslashes(monkeypatch):
    loader = MySQLDataLoader.__new__(MySQLDataLoader)
    captured = []

    def fake_read_sql(query):
        captured.append(query)
        return pa.table({"COLUMN_NAME": [], "DATA_TYPE": []})

    monkeypatch.setattr(loader, "_read_sql", fake_read_sql)
    assert loader._safe_select_list("\\' OR 1=1", "tbl") == "*"
    assert "TABLE_SCHEMA = '\\\\'' OR 1=1'" in captured[0]


def test_select_list_quotes_server_column_names(monkeypatch):
    loader = MySQLDataLoader.__new__(MySQLDataLoader)
    monkeypatch.setattr(
        loader, "_read_sql",
        lambda query: pa.table({"COLUMN_NAME": ["we`ird"], "DATA_TYPE": ["point"]}))
    assert loader._safe_select_list("appdb", "geo") == "ST_AsText(`we``ird`) AS `we``ird`"
