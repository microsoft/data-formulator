# Copyright (c) Microsoft Corporation.
# Licensed under the MIT License.

"""Tests for the App Type labels of stored columns (parquet_utils, Workspace.column_app_types)."""

from decimal import Decimal

import pyarrow as pa
import pytest
from data_formulator.datalake.parquet_utils import arrow_app_type, normalize_dtype_to_app_type
from data_formulator.datalake.workspace import Workspace


@pytest.mark.parametrize("arrow_type, expected", [
    (pa.decimal128(38, 0), "integer"),   # DuckDB SUM over integers (HUGEINT)
    (pa.decimal128(5, 1), "number"),
    (pa.decimal256(76, 0), "integer"),
    (pa.dictionary(pa.int8(), pa.string()), "string"),
    (pa.dictionary(pa.int8(), pa.int64()), "integer"),
    (pa.large_string(), "string"),
    (pa.date32(), "date"),
    (pa.timestamp("us", tz="UTC"), "datetime"),
])
def test_arrow_app_type_goes_by_kind(arrow_type, expected):
    assert arrow_app_type(arrow_type) == expected


def test_column_app_types_read_the_file_not_stale_labels(tmp_path):
    workspace = Workspace("test-user", root_dir=tmp_path)
    table = pa.table({"country": ["AUT", "BEL"],
                      "students": pa.array([Decimal(3), Decimal(5)], type=pa.decimal128(38, 0))})
    meta = workspace.write_parquet_from_arrow(table, "students_by_destination")
    for column in meta.columns:
        column.dtype = "string"  # as labelled before decimals were recognised
    workspace.add_table_metadata(meta)

    assert workspace.column_app_types("students_by_destination") == {"country": "string", "students": "integer"}


def test_write_parquet_keeps_numbers_in_object_columns(tmp_path):
    import pandas as pd
    import pyarrow.parquet as pq

    workspace = Workspace("test-user", root_dir=tmp_path)
    frame = pd.DataFrame({
        "price": pd.Series([100.32, None, 2.0], dtype=object),
        "students": pd.Series([Decimal(3), Decimal(5), None], dtype=object),
        "passed": pd.Series([True, None, False], dtype=object),
        "mixed": pd.Series([1, "a", None], dtype=object),
    })
    workspace.write_parquet(frame, "agent_output")

    stored = pq.read_table(workspace.local_parquet_file("agent_output"))
    assert stored.column("price").to_pylist() == [100.32, None, 2.0]
    assert stored.column("mixed").to_pylist() == ["1", "a", None]
    assert workspace.column_app_types("agent_output") == {
        "price": "number", "students": "integer", "passed": "boolean", "mixed": "string"}


def test_write_parquet_stores_list_cells_as_text(tmp_path):
    import numpy as np
    import pandas as pd
    import pyarrow.parquet as pq

    workspace = Workspace("test-user", root_dir=tmp_path)
    frame = pd.DataFrame({
        "tags": [["laptop", "pro"], [], None],
        "sizes": [np.array([1, 2]), np.array([3]), None],
        "pairs": [(1, None), (2, 3), None],
        "mixed": [["x"], "plain", float("nan")],
    })
    workspace.write_parquet(frame, "products")

    stored = pq.read_table(workspace.local_parquet_file("products"))
    assert stored.column("tags").to_pylist() == ["['laptop', 'pro']", "[]", None]
    assert stored.column("sizes").to_pylist() == ["[1, 2]", "[3]", None]
    assert stored.column("pairs").to_pylist() == ["(1, None)", "(2, 3)", None]
    assert stored.column("mixed").to_pylist() == ["['x']", "plain", None]


class TestNormalizeDtypeToAppType:
    """Verify that pandas/Arrow dtype strings are mapped to standardized App Type labels."""

    # --- Datetime family ---

    @pytest.mark.parametrize("dtype_str, expected", [
        ("datetime64[ns]", "datetime"),
        ("timestamp[us, tz=UTC]", "datetime"),
    ])
    def test_datetime_types(self, dtype_str: str, expected: str):
        assert normalize_dtype_to_app_type(dtype_str) == expected

    # --- Date ---

    @pytest.mark.parametrize("dtype_str, expected", [
        ("date", "date"),
        ("date32[day]", "date"),
        ("date64", "date"),
    ])
    def test_date_types(self, dtype_str: str, expected: str):
        assert normalize_dtype_to_app_type(dtype_str) == expected

    # --- Time ---

    @pytest.mark.parametrize("dtype_str, expected", [
        ("time", "time"),
        ("time32[ms]", "time"),
        ("time64[us]", "time"),
    ])
    def test_time_types(self, dtype_str: str, expected: str):
        assert normalize_dtype_to_app_type(dtype_str) == expected

    # --- Duration / timedelta ---

    @pytest.mark.parametrize("dtype_str, expected", [
        ("timedelta64[ns]", "duration"),
        ("duration[ns]", "duration"),
    ])
    def test_duration_types(self, dtype_str: str, expected: str):
        assert normalize_dtype_to_app_type(dtype_str) == expected

    # --- Integer ---

    @pytest.mark.parametrize("dtype_str, expected", [
        ("int64", "integer"),
        ("Int64", "integer"),
        ("uint8", "integer"),
    ])
    def test_integer_types(self, dtype_str: str, expected: str):
        assert normalize_dtype_to_app_type(dtype_str) == expected

    # --- Number (float) ---

    @pytest.mark.parametrize("dtype_str, expected", [
        ("float64", "number"),
        ("double", "number"),
        ("Float64", "number"),
    ])
    def test_float_types(self, dtype_str: str, expected: str):
        assert normalize_dtype_to_app_type(dtype_str) == expected

    # --- Decimal (Arrow / DuckDB): whole numbers when the scale is 0 ---

    @pytest.mark.parametrize("dtype_str, expected", [
        ("decimal128(38, 0)", "integer"),
        ("decimal128(5, 1)", "number"),
        ("decimal256(76, 0)", "integer"),
        ("DECIMAL(18,3)", "number"),
        ("decimal", "number"),
    ])
    def test_decimal_types(self, dtype_str: str, expected: str):
        assert normalize_dtype_to_app_type(dtype_str) == expected

    # --- Boolean ---

    @pytest.mark.parametrize("dtype_str, expected", [
        ("boolean", "boolean"),
    ])
    def test_boolean_types(self, dtype_str: str, expected: str):
        assert normalize_dtype_to_app_type(dtype_str) == expected

    # --- String / fallback ---

    @pytest.mark.parametrize("label", ["datetime", "date", "time", "duration", "integer", "number", "boolean", "string"])
    def test_labels_map_to_themselves(self, label: str):
        # list-tables normalizes the labels saved in metadata: "number" used to come back as "string".
        assert normalize_dtype_to_app_type(label) == label

    @pytest.mark.parametrize("dtype_str, expected", [
        ("object", "string"),
        ("string", "string"),
        ("unknown_type", "string"),
    ])
    def test_string_fallback(self, dtype_str: str, expected: str):
        assert normalize_dtype_to_app_type(dtype_str) == expected
