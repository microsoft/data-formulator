"""Integration tests for create-table with rows whose values are lists.

JSON from an API usually has them (``"tags": ["a", "b"]``). Both ways a JSON
table reaches the workspace are covered: a ``.json`` file upload, and the raw
rows the frontend sends for pasted, URL and example data.
"""
from __future__ import annotations

import io
import json
import shutil
from unittest.mock import patch

import pyarrow.parquet as pq
import pytest
from flask import Flask

from data_formulator.datalake.workspace import Workspace
from data_formulator.routes.tables import tables_bp

pytestmark = [pytest.mark.backend]

ROWS = [
    {"name": "Laptop", "price": 1299.99, "tags": ["laptop", "portable", "pro"]},
    {"name": "Mouse", "price": 29.99, "tags": ["mouse", "wireless"]},
    {"name": "Cable", "price": 4.5, "tags": []},
]


@pytest.fixture()
def tmp_workspace(tmp_path):
    ws = Workspace("test-user", root_dir=tmp_path)
    yield ws
    shutil.rmtree(tmp_path, ignore_errors=True)


@pytest.fixture()
def client(tmp_workspace):
    from data_formulator.error_handler import register_error_handlers

    app = Flask(__name__)
    app.config["TESTING"] = True
    app.register_blueprint(tables_bp)
    register_error_handlers(app)
    with patch("data_formulator.routes.tables._get_workspace", return_value=tmp_workspace):
        with app.test_client() as c:
            yield c


def _stored(workspace: Workspace, table_name: str) -> dict[str, list]:
    return pq.read_table(workspace.local_parquet_file(table_name)).to_pydict()


def test_raw_rows_with_list_values_are_saved(client, tmp_workspace) -> None:
    resp = client.post(
        "/api/tables/create-table",
        data={"raw_data": json.dumps(ROWS), "table_name": "products"},
        content_type="multipart/form-data",
    )

    assert resp.get_json()["status"] == "success"
    assert resp.get_json()["data"]["row_count"] == 3
    assert _stored(tmp_workspace, "products") == {
        "name": ["Laptop", "Mouse", "Cable"],
        "price": [1299.99, 29.99, 4.5],
        "tags": ["['laptop', 'portable', 'pro']", "['mouse', 'wireless']", "[]"],
    }


def test_json_file_with_list_values_is_saved(client, tmp_workspace) -> None:
    resp = client.post(
        "/api/tables/create-table",
        data={
            "file": (io.BytesIO(json.dumps(ROWS).encode()), "products.json"),
            "table_name": "products",
        },
        content_type="multipart/form-data",
    )

    assert resp.get_json()["status"] == "success"
    assert _stored(tmp_workspace, "products")["tags"] == [
        "['laptop', 'portable', 'pro']", "['mouse', 'wireless']", "[]",
    ]
