"""Which collection the MongoDB loader reads for a source table name.

Collection names may contain dots (GridFS's ``fs.files``, ``events.2024``), so
a name is not split on them.
"""
import pymongo
import pytest

from data_formulator.data_loader.mongodb_data_loader import MongoDBDataLoader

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

    def count_documents(self, _filter):
        return len(self._documents)


class _FakeDatabase:
    def __init__(self, collections, *, can_list=True):
        self._collections = collections
        self._can_list = can_list

    def __getitem__(self, name):
        return _FakeCollection(self._collections.get(name, []))

    def list_collection_names(self):
        if not self._can_list:
            raise pymongo.errors.OperationFailure("not authorized to list collections")
        return list(self._collections)


def _loader(database_name, collections, **database_options):
    # __init__ opens a connection, so build the instance bare and set
    # only what reading a collection uses.
    loader = MongoDBDataLoader.__new__(MongoDBDataLoader)
    loader.params = {"database": database_name}
    loader.database_name = database_name
    loader.db = _FakeDatabase(collections, **database_options)
    return loader


def _rows(loader, source_table):
    return loader.fetch_data_as_arrow(source_table).to_pylist()


def test_a_dotted_collection_name_is_read_whole():
    loader = _loader("shop", {
        "events.2024": [{"kind": "login"}],
        "2024": [{"kind": "from another collection"}],
    })
    assert _rows(loader, "events.2024") == [{"kind": "login"}]


def test_a_dotted_collection_is_not_empty_when_no_collection_has_its_last_part():
    loader = _loader("shop", {"fs.files": [{"filename": "a.pdf"}, {"filename": "b.pdf"}]})
    assert _rows(loader, "fs.files") == [{"filename": "a.pdf"}, {"filename": "b.pdf"}]


def test_a_leading_database_name_is_dropped():
    loader = _loader("shop", {"orders": [{"order_no": 1}], "fs.files": [{"filename": "a.pdf"}]})
    assert _rows(loader, "shop.orders") == [{"order_no": 1}]
    assert _rows(loader, "shop.fs.files") == [{"filename": "a.pdf"}]


def test_a_collection_named_with_the_database_prefix_is_read_as_named():
    loader = _loader("app", {
        "app.users": [{"email": "a@example.com"}],
        "users": [{"email": "from another collection"}],
    })
    assert _rows(loader, "app.users") == [{"email": "a@example.com"}]


def test_the_prefix_is_the_database_when_collections_cannot_be_listed():
    loader = _loader("shop", {"orders": [{"order_no": 1}]}, can_list=False)
    assert _rows(loader, "shop.orders") == [{"order_no": 1}]


def test_column_types_come_from_the_dotted_collection():
    loader = _loader("shop", {
        "events.2024": [{"kind": "login", "user_id": 7}],
        "2024": [{"stray": True}],
    })
    columns = loader.get_column_types("events.2024")["columns"]
    assert [column["name"] for column in columns] == ["kind", "user_id"]
