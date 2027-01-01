"""How the MongoDB loader reads fields whose values Arrow does not store as one column.

MongoDB does not hold a field to one type, and has types of its own
(``Decimal128``, ``Timestamp``). One such field must not keep the whole
collection from being read.
"""
from decimal import Decimal

import pyarrow as pa
import pytest
from bson import DBRef, Decimal128, ObjectId, Regex, Timestamp

from data_formulator.data_loader.mongodb_data_loader import MongoDBDataLoader
from data_formulator.datalake.workspace import Workspace

pytestmark = [pytest.mark.backend]


class _FakeCursor:
    def __init__(self, documents):
        self._documents = list(documents)

    def limit(self, size):
        self._documents = self._documents[:size]
        return self

    def __iter__(self):
        return iter(self._documents)


class _FakeCollection:
    def __init__(self, documents):
        self._documents = documents

    def find(self):
        return _FakeCursor(self._documents)

    def aggregate(self, _pipeline):
        # The server's answer is what is under test, so it is given as the documents.
        return iter(self._documents)

    def count_documents(self, _filter):
        return len(self._documents)


class _FakeDatabase:
    def __init__(self, collections):
        self._collections = collections

    def __getitem__(self, name):
        return _FakeCollection(self._collections.get(name, []))

    def list_collection_names(self):
        return list(self._collections)


def _loader(collections):
    # __init__ opens a connection, so build the instance bare and set
    # only what reading a collection uses.
    loader = MongoDBDataLoader.__new__(MongoDBDataLoader)
    loader.params = {"database": "shop"}
    loader.database_name = "shop"
    loader.db = _FakeDatabase(collections)
    return loader


def _read(documents):
    return _loader({"items": documents}).fetch_data_as_arrow("items")


def test_a_field_of_mixed_types_is_read_as_text():
    table = _read([
        {"name": "a", "qty": 1, "zip": 94110},
        {"name": "b", "qty": 2, "zip": "EC1A 1BB"},
        {"name": "c", "qty": 3},
    ])
    assert table.column("zip").to_pylist() == ["94110", "EC1A 1BB", None]
    assert table.schema.field("zip").type == pa.string()
    # The other columns are read as they were.
    assert table.schema.field("qty").type == pa.int64()
    assert table.column("name").to_pylist() == ["a", "b", "c"]


def test_decimal128_values_are_read_as_exact_numbers():
    table = _read([
        {"sku": "a", "price": Decimal128("19.99"), "order": {"total": Decimal128("10.00")},
         "fees": [Decimal128("0.30")]},
        {"sku": "b", "price": Decimal128("5.5"), "order": {"total": Decimal128("7.25")},
         "fees": [Decimal128("0.45")]},
        {"sku": "c"},
    ])
    assert pa.types.is_decimal(table.schema.field("price").type)
    assert table.column("price").to_pylist() == [Decimal("19.99"), Decimal("5.50"), None]
    assert table.column("order_total").to_pylist() == [Decimal("10.00"), Decimal("7.25"), None]
    assert table.column("fees_1").to_pylist() == [Decimal("0.30"), Decimal("0.45"), None]


def test_decimal128_next_to_other_numbers_stays_a_number():
    # A field that was a double before the app moved it to Decimal128.
    table = _read([{"price": Decimal128("19.99")}, {"price": 5.5}, {"price": 7}, {}])
    assert pa.types.is_decimal(table.schema.field("price").type)
    assert table.column("price").to_pylist() == [Decimal("19.99"), Decimal("5.50"), Decimal("7.00"), None]


def test_a_decimal128_that_is_not_a_number_reads_as_no_value():
    table = _read([{"price": Decimal128("NaN")}, {"price": Decimal128("1.10")}])
    assert table.column("price").to_pylist() == [None, Decimal("1.10")]


def test_an_infinite_decimal128_does_not_keep_the_collection_from_being_read():
    loader = _loader({"items": [{"price": Decimal128("Infinity")}, {"price": Decimal128("1.10")}]})
    assert loader.fetch_data_as_arrow("items").num_rows == 2
    # The catalog reads the same documents for its column list and sample rows.
    assert [column["name"] for column in loader.get_metadata(["items"])["columns"]] == ["price"]
    assert [table["name"] for table in loader.list_tables()] == ["items"]


def test_types_only_mongodb_has_are_read_as_text():
    reference = DBRef("users", ObjectId("65a000000000000000000001"))
    table = _read([
        {"n": 1, "at": Timestamp(1700000000, 1), "pattern": Regex("^a"), "owner": reference},
        {"n": 2, "at": Timestamp(1700000001, 1), "pattern": Regex("^b"), "owner": reference},
    ])
    assert table.column("n").to_pylist() == [1, 2]
    for name in ("at", "pattern", "owner"):
        assert table.schema.field(name).type == pa.string()
    assert table.column("at").to_pylist() == ["Timestamp(1700000000, 1)", "Timestamp(1700000001, 1)"]


def test_a_column_arrow_reads_keeps_its_type_next_to_one_it_does_not():
    table = _read([
        {"zip": 1, "active": True, "ring": [[0, 0], [1, 1]]},
        {"zip": "x", "active": False, "ring": [[2, 2], [3, 3]]},
    ])
    assert table.schema.field("zip").type == pa.string()
    assert table.schema.field("active").type == pa.bool_()
    assert table.column("ring_1").to_pylist() == [[0, 0], [2, 2]]


def test_a_collection_arrow_reads_is_unchanged():
    documents = [{"name": "a", "qty": 1, "price": 2.5}, {"name": "b", "qty": 2, "price": 3.0}]
    table = _read(documents)
    assert table.equals(pa.Table.from_pylist(documents))


def test_probe_returns_a_decimal128_result():
    # What the server answers for a sum over a Decimal128 field.
    loader = _loader({"items": [{"total": Decimal128("25.49")}]})
    result = loader.probe(["items"], {"aggregates": [{"op": "sum", "column": "price", "as": "total"}]})
    assert result["rows"] == [{"total": Decimal("25.49")}]


def test_a_collection_with_such_fields_is_imported_into_the_workspace(tmp_path):
    loader = _loader({"orders": [
        {"order_no": 1, "zip": 94110, "total": Decimal128("19.99")},
        {"order_no": 2, "zip": "EC1A 1BB", "total": Decimal128("5.50")},
    ]})
    workspace = Workspace("test-user", root_dir=tmp_path)

    metadata = loader.ingest_to_workspace(workspace, "orders", "orders")

    assert metadata.row_count == 2
    assert {column.name: column.dtype for column in metadata.columns} == {
        "order_no": "integer", "zip": "string", "total": "number",
    }
    stored = workspace.read_data_as_df("orders")
    assert stored["zip"].tolist() == ["94110", "EC1A 1BB"]
    assert stored["total"].tolist() == [Decimal("19.99"), Decimal("5.50")]
