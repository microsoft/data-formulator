"""Tests for the sample-table endpoint's offset/limit pagination and sorting.

Verifies that:
- offset parameter correctly skips rows
- sorted results with offset return correct pages
- offset beyond total rows returns empty results
- backward compatibility: requests without offset still work
"""
from __future__ import annotations

import json
import shutil
from unittest.mock import patch

import pandas as pd
import pytest
from flask import Flask

from data_formulator.datalake.workspace import Workspace
from data_formulator.routes.tables import tables_bp

pytestmark = [pytest.mark.backend]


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


@pytest.fixture()
def seeded_table(tmp_workspace):
    """Create a table with 50 rows: value 0..49, name a..."""
    df = pd.DataFrame({
        "value": list(range(50)),
        "name": [f"item_{i:02d}" for i in range(50)],
    })
    tmp_workspace.write_parquet(df, "test_data")
    return "test_data"


def _sample(client, table: str, **kwargs):
    payload = {"table": table, **kwargs}
    resp = client.post(
        "/api/tables/sample-table",
        data=json.dumps(payload),
        content_type="application/json",
    )
    assert resp.status_code == 200
    return resp.get_json()["data"]


class TestSampleTablePagination:
    """Offset-based pagination for the sample-table endpoint."""

    @pytest.mark.parametrize(
        ("field", "value"),
        [
            ("size", "1; SELECT * FROM read_text('/etc/passwd')"),
            ("offset", "1; SELECT 1"),
        ],
    )
    def test_rejects_non_integer_pagination_before_workspace_access(
        self, client, field, value
    ):
        with patch("data_formulator.routes.tables._get_workspace") as get_workspace:
            response = client.post(
                "/api/tables/sample-table",
                json={"table": "test_data", field: value},
            )

        assert response.status_code == 200
        assert response.get_json()["error"]["code"] == "INVALID_REQUEST"
        get_workspace.assert_not_called()

    def test_no_offset_returns_first_page(self, client, seeded_table):
        result = _sample(client, seeded_table, size=10, method="head",
                         order_by_fields=["value"])
        rows = result["rows"]
        assert len(rows) == 10
        assert rows[0]["value"] == 0
        assert rows[9]["value"] == 9

    def test_offset_skips_rows(self, client, seeded_table):
        result = _sample(client, seeded_table, size=10, offset=10,
                         method="head", order_by_fields=["value"])
        rows = result["rows"]
        assert len(rows) == 10
        assert rows[0]["value"] == 10
        assert rows[9]["value"] == 19

    def test_offset_with_desc_sort(self, client, seeded_table):
        result = _sample(client, seeded_table, size=5, offset=0,
                         method="bottom", order_by_fields=["value"])
        rows = result["rows"]
        assert len(rows) == 5
        assert rows[0]["value"] == 49
        assert rows[4]["value"] == 45

    def test_offset_with_desc_sort_page2(self, client, seeded_table):
        result = _sample(client, seeded_table, size=5, offset=5,
                         method="bottom", order_by_fields=["value"])
        rows = result["rows"]
        assert len(rows) == 5
        assert rows[0]["value"] == 44
        assert rows[4]["value"] == 40

    def test_offset_beyond_total_returns_empty(self, client, seeded_table):
        result = _sample(client, seeded_table, size=10, offset=100,
                         method="head", order_by_fields=["value"])
        assert len(result["rows"]) == 0

    def test_total_row_count_consistent_across_pages(self, client, seeded_table):
        r1 = _sample(client, seeded_table, size=10, offset=0,
                      method="head", order_by_fields=["value"])
        r2 = _sample(client, seeded_table, size=10, offset=10,
                      method="head", order_by_fields=["value"])
        assert r1["total_row_count"] == r2["total_row_count"] == 50

    def test_pages_cover_all_rows_without_overlap(self, client, seeded_table):
        """Paginating through all rows should yield exactly 50 unique values."""
        all_values = []
        offset = 0
        while True:
            result = _sample(client, seeded_table, size=15, offset=offset,
                             method="head", order_by_fields=["value"])
            rows = result["rows"]
            if not rows:
                break
            all_values.extend(r["value"] for r in rows)
            offset += len(rows)
        assert all_values == list(range(50))

    @pytest.mark.parametrize("method", ["head", "bottom"])
    def test_pages_cover_all_rows_when_the_sorted_column_repeats(self, client, tmp_workspace, method):
        groups = [i % 3 for i in range(3000)]
        tmp_workspace.write_parquet(pd.DataFrame({"id": range(3000), "group": groups}), "repeats")
        ids = []
        for offset in range(0, 3000, 500):
            with patch("data_formulator.routes.tables._LARGE_TABLE_THRESHOLD", 0):
                result = _sample(client, "repeats", size=500, offset=offset, method=method, order_by_fields=["group"])
            ids.extend(row["id"] for row in result["rows"])
        # Rows with the same group keep the order they have in the table.
        assert ids == sorted(range(3000), key=lambda i: groups[i], reverse=method == "bottom")


class TestSampleTableAggregateOrdering:
    """Aggregated rows can be ordered by aggregate outputs (top-N queries)."""

    @pytest.fixture()
    def sales_table(self, tmp_workspace):
        df = pd.DataFrame({
            "region": ["a", "b", "b", "c", "c", "c"],
            "amount": [5, 1, 2, 10, 20, 30],
        })
        tmp_workspace.write_parquet(df, "sales")
        return "sales"

    def test_orders_by_aggregate_output_descending(self, client, sales_table):
        result = _sample(client, sales_table, size=2, method="bottom", select_fields=["region"],
                         aggregate_fields_and_functions=[["amount", "sum"]],
                         order_by_fields=["amount_sum"])
        assert [row["region"] for row in result["rows"]] == ["c", "a"]
        assert result["total_row_count"] == 3

    def test_orders_by_count_ascending(self, client, sales_table):
        result = _sample(client, sales_table, size=3, method="head", select_fields=["region"],
                         aggregate_fields_and_functions=[[None, "count"]],
                         order_by_fields=["_count"])
        assert [row["_count"] for row in result["rows"]] == [1, 2, 3]

    def test_ignores_ungrouped_source_columns_when_aggregating(self, client, sales_table):
        result = _sample(client, sales_table, size=5, method="head", select_fields=["region"],
                         aggregate_fields_and_functions=[[None, "count"]],
                         order_by_fields=["amount"])
        assert len(result["rows"]) == 3

    def test_pandas_path_orders_by_aggregate_output(self):
        from data_formulator.routes.tables import _apply_aggregation_and_sample

        df = pd.DataFrame({"region": ["a", "b", "b"], "amount": [5, 1, 2]})
        rows, total = _apply_aggregation_and_sample(
            df, [["amount", "avg"], [None, "count"]], ["region"], "bottom", ["_count", "missing"], 10,
        )
        assert list(rows["region"]) == ["b", "a"]
        assert total == 2

    def test_names_the_fields_it_ignored_so_apps_can_report_them(self, client, sales_table):
        result = _sample(client, sales_table, size=5, method="head", select_fields=["regoin"],
                         aggregate_fields_and_functions=[["amount", "sum"]],
                         order_by_fields=["amount_sum"],
                         filters=[{"field": "Region", "op": "in", "values": ["a"]},
                                  {"field": "amount", "op": "range", "min": 1}])
        assert result["ignored_fields"] == [
            {"field": "regoin", "use": "columns"},
            {"field": "Region", "use": "filters"},
        ]
        # A request naming only real columns (and aggregate outputs) says nothing.
        clean = _sample(client, sales_table, size=5, method="head", select_fields=["region"],
                        aggregate_fields_and_functions=[["amount", "sum"]], order_by_fields=["amount_sum"])
        assert "ignored_fields" not in clean

    def test_follows_the_selection_on_its_own_columns_and_names_the_rest(self, client, sales_table):
        result = _sample(client, sales_table, size=5, method="head", select_fields=["region"],
                         aggregate_fields_and_functions=[["amount", "sum"]], order_by_fields=["region"],
                         selection=[{"field": "region", "op": "in", "values": ["b", "c"]},
                                    {"field": "State", "op": "in", "values": ["GEORGIA"]}])
        assert [row["region"] for row in result["rows"]] == ["b", "c"]
        assert result["unlinked_fields"] == ["State"]
        assert "ignored_fields" not in result
