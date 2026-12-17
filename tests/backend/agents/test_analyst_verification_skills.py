from __future__ import annotations

import contextlib
import io
import os
from pathlib import Path

import pandas as pd
import pytest

from data_formulator.analyst.skills import build_registry
from data_formulator.analyst.skills.base import SkillContext
from data_formulator.analyst.skills.data_verification import checks
from data_formulator.analyst.skills.data_verification.skill import get_skill


pytestmark = [pytest.mark.backend]


# ---------------------------------------------------------------------------
# Registry: both skills are discovered with the right surfaces.
# ---------------------------------------------------------------------------


def test_registry_discovers_both_skills() -> None:
    registry = build_registry()

    verification = registry.metas["data_verification"]
    assert verification.tool_names == ("verify_transform",)
    assert verification.action_names == ()
    assert registry.get_skill("data_verification") is not None
    assert {
        spec["function"]["name"] for spec in registry.tools_for(["data_verification"])
    } == {"verify_transform"}

    craft = registry.metas["chart_craft"]
    assert craft.tool_names == ()
    assert craft.action_names == ()
    # Guidance-only: discoverable and loadable, but no code module.
    assert registry.get_skill("chart_craft") is None
    assert registry.tools_for(["chart_craft"]) == []

    assert "verify_transform" in registry.load_body("data_verification")
    assert "One sentence first" in registry.load_body("chart_craft")


# ---------------------------------------------------------------------------
# checks.py: the deterministic profiling helper.
# ---------------------------------------------------------------------------


def _orders() -> pd.DataFrame:
    return pd.DataFrame(
        {
            "order_id": [1, 2, 3, 4],
            "customer_id": [10, 11, 12, 13],
            "amount": [100.0, 200.0, 300.0, 400.0],
            "region": ["N", "S", "N", "W"],
        }
    )


def test_compare_detects_join_fanout() -> None:
    before = _orders()
    # The customers side carried customer 11 twice, so its order fans out.
    after = pd.DataFrame(
        {
            "order_id": [1, 2, 2, 3, 4],
            "customer_id": [10, 11, 11, 12, 13],
            "amount": [100.0, 200.0, 200.0, 300.0, 400.0],
            "region": ["N", "S", "S", "N", "W"],
            "segment": ["a", "b", "b", "a", "c"],
        }
    )
    report = checks.compare_frames(
        before, after, join_keys=["customer_id"], total_columns=["amount"]
    )
    assert report["row_delta"] == 1
    assert report["columns_added"] == ["segment"]
    keys = report["join_keys"]
    assert keys is not None and keys["status"] == "ok"
    assert keys["before"]["rows_in_duplicated_keys"] == 0
    assert keys["after"]["rows_in_duplicated_keys"] == 2
    assert keys["fanout"] is True
    assert report["totals"]["amount"]["reconciles"] is False
    text = checks.format_report(report, "orders", "orders_joined")
    assert "possible fan-out" in text
    assert "DOES NOT RECONCILE" in text


def test_compare_clean_aggregation_reconciles() -> None:
    before = _orders()
    after = before.groupby("region", as_index=False)["amount"].sum()
    report = checks.compare_frames(before, after, total_columns=["amount"])
    assert report["rows_before"] == 4
    assert report["rows_after"] == 3
    assert report["totals"]["amount"]["reconciles"] is True
    assert "reconciles" in checks.format_report(report)


def test_compare_reports_nulls_types_and_duplicates() -> None:
    before = _orders()
    after = _orders()
    after["amount"] = after["amount"].astype(object)
    after.loc[1, "region"] = None
    after = pd.concat([after, after.iloc[[0]]], ignore_index=True)
    report = checks.compare_frames(before, after)
    assert report["null_count_change"] == {"region": 1}
    assert report["dtype_changes"]["amount"] == ("float64", "object")
    assert report["duplicate_rows_before"] == 0
    assert report["duplicate_rows_after"] == 1


def test_compare_uncheckable_requests_say_so() -> None:
    before = _orders()
    report = checks.compare_frames(
        before, before, join_keys=["missing_key"], total_columns=["region", "gone"]
    )
    keys = report["join_keys"]
    assert keys is not None and keys["status"] == "not_checked"
    assert report["totals"]["region"]["status"] == "not_checked"
    assert report["totals"]["gone"]["status"] == "not_checked"
    text = checks.format_report(report)
    assert text.count("not checked") == 3


def test_format_report_is_deterministic() -> None:
    before = _orders()
    after = before.assign(extra=1)
    report = checks.compare_frames(before, after, total_columns=["amount"])
    assert checks.format_report(report, "a", "b") == checks.format_report(report, "a", "b")


def test_compare_fanout_on_pure_multiplicity_increase() -> None:
    # The duplicated-key row count does NOT move (4 -> 4): key B's
    # duplicates disappear exactly as key A's grow. The old flag missed
    # this; the maximum-multiplicity signal catches it.
    before = pd.DataFrame({"k": ["A", "A", "B", "B"], "v": [1, 2, 3, 4]})
    after = pd.DataFrame({"k": ["A", "A", "A", "A"], "v": [1, 2, 3, 4]})
    report = checks.compare_frames(before, after, join_keys=["k"])
    keys = report["join_keys"]
    assert keys is not None and keys["status"] == "ok"
    assert keys["before"]["rows_in_duplicated_keys"] == 4
    assert keys["after"]["rows_in_duplicated_keys"] == 4
    assert keys["before"]["max_multiplicity"] == 2
    assert keys["after"]["max_multiplicity"] == 4
    assert keys["fanout"] is True


def test_null_count_change_is_a_net_figure() -> None:
    # Before: ids 1-5, x null on 1, 2, 3 (3 nulls). After: ids 3, 4, 5
    # with id 4 NEWLY null (2 nulls). A row genuinely gained a null, yet
    # the net change is -1 — the report must present the signed net
    # figure, never an absolute "no nulls introduced" claim.
    before = pd.DataFrame(
        {"id": [1, 2, 3, 4, 5], "x": [None, None, None, 10.0, 20.0]}
    )
    after = pd.DataFrame({"id": [3, 4, 5], "x": [None, None, 20.0]})
    report = checks.compare_frames(before, after)
    assert report["null_count_change"] == {"x": -1}
    text = checks.format_report(report)
    assert "net null-count change: x -1" in text
    assert "nulls introduced" not in text


def test_total_all_null_column_is_not_checked() -> None:
    # An all-null numeric column sums to 0.0 on both sides; that must
    # not false-reconcile — there is nothing to reconcile.
    before = pd.DataFrame({"amount": [float("nan"), float("nan")]})
    after = pd.DataFrame({"amount": [float("nan")]})
    report = checks.compare_frames(before, after, total_columns=["amount"])
    total = report["totals"]["amount"]
    assert total["status"] == "not_checked"
    assert "no numeric observations" in total["reason"]


def test_total_non_finite_sum_is_not_checked() -> None:
    before = pd.DataFrame({"amount": [1.0, float("inf")]})
    after = pd.DataFrame({"amount": [1.0, float("inf")]})
    report = checks.compare_frames(before, after, total_columns=["amount"])
    total = report["totals"]["amount"]
    assert total["status"] == "not_checked"
    assert total["reason"] == "non-finite total"


def test_total_complex_column_is_not_checked() -> None:
    before = pd.DataFrame({"amount": [1 + 2j, 3 + 4j]})
    after = pd.DataFrame({"amount": [1 + 2j, 3 + 4j]})
    report = checks.compare_frames(before, after, total_columns=["amount"])
    total = report["totals"]["amount"]
    assert total["status"] == "not_checked"
    assert "complex" in total["reason"]


def test_total_tolerance_absolute_floor_and_relative_rule() -> None:
    # A 100% relative change under the absolute floor (1e-6) reconciles
    # BY DESIGN — the floor exists so float noise cannot fail a tiny
    # total. A change above both the floor and the relative tolerance
    # does not reconcile; a large absolute change within the relative
    # tolerance does.
    tiny_before = pd.DataFrame({"amount": [1e-7]})
    tiny_after = pd.DataFrame({"amount": [2e-7]})
    report = checks.compare_frames(tiny_before, tiny_after, total_columns=["amount"])
    assert report["totals"]["amount"]["reconciles"] is True

    big_before = pd.DataFrame({"amount": [1_000_000.0]})
    big_after = pd.DataFrame({"amount": [1_000_002.0]})
    report = checks.compare_frames(big_before, big_after, total_columns=["amount"])
    assert report["totals"]["amount"]["reconciles"] is False

    wide_before = pd.DataFrame({"amount": [1e9]})
    wide_after = pd.DataFrame({"amount": [1e9 + 500.0]})
    report = checks.compare_frames(wide_before, wide_after, total_columns=["amount"])
    assert report["totals"]["amount"]["reconciles"] is True


def test_compare_handles_duplicated_column_labels() -> None:
    before = pd.DataFrame([[1.0, 2.0], [3.0, 4.0]], columns=["a", "a"])
    after = pd.DataFrame([[1.0, 2.0], [3.0, 4.0]], columns=["a", "a"])
    report = checks.compare_frames(
        before, after, join_keys=["a"], total_columns=["a"]
    )
    assert report["duplicated_labels"] == ["a"]
    assert report["totals"]["a"]["status"] == "not_checked"
    keys = report["join_keys"]
    assert keys is not None and keys["status"] == "not_checked"
    assert "duplicated labels (not checked)" in checks.format_report(report)


# ---------------------------------------------------------------------------
# checks.py source invariants: the module is inlined into sandbox scripts,
# so it must stay self-contained (no data_formulator import, no
# ``from __future__`` — mid-script that would be a syntax error — and
# imports limited to numpy/pandas). The fake-runtime handler tests cannot
# catch a violation: they exec the composed script in-process, where
# data_formulator is importable and __future__ semantics differ.
# ---------------------------------------------------------------------------


def test_checks_source_stays_sandbox_self_contained() -> None:
    import ast

    source = Path(checks.__file__).read_text(encoding="utf-8")
    imported = set()
    for node in ast.walk(ast.parse(source)):
        if isinstance(node, ast.Import):
            imported.update(alias.name.split(".")[0] for alias in node.names)
        elif isinstance(node, ast.ImportFrom):
            assert node.module is not None
            imported.add(node.module.split(".")[0])
    # AST, not substring search: the module docstring legitimately
    # *mentions* ``from __future__`` while explaining the rule.
    assert "__future__" not in imported
    assert "data_formulator" not in imported
    assert imported <= {"numpy", "pandas"}


# ---------------------------------------------------------------------------
# The SKILL.md quick-check block: extracted and executed, because the
# agent appends it to a host transform/visualize script — it must print
# "not checked" for uncomputable items and never raise into the host.
# ---------------------------------------------------------------------------


def _quick_check():
    skill_md = (
        Path(checks.__file__).parent / "SKILL.md"
    ).read_text(encoding="utf-8")
    import re

    blocks = re.findall(r"```python\n(.*?)```", skill_md, re.S)
    assert len(blocks) == 1
    namespace: dict = {}
    exec(blocks[0], namespace)
    return namespace["quick_check"]


def _run_quick_check(quick_check, *args, **kwargs) -> str:
    buffer = io.StringIO()
    with contextlib.redirect_stdout(buffer):
        quick_check(*args, **kwargs)
    return buffer.getvalue()


def test_quick_check_block_survives_uncheckable_requests() -> None:
    quick_check = _quick_check()
    before = pd.DataFrame(
        {
            "customer_id": [1, 2, 3],
            "amount": [10.0, 20.0, 30.0],
            "region": ["N", "S", "W"],
        }
    )
    # Renamed total column: missing from the after table.
    renamed = before.rename(columns={"amount": "amount_total"})
    out = _run_quick_check(
        quick_check, before, renamed,
        join_keys=["customer_id"], total_columns=["amount"],
    )
    assert "total amount: not checked (missing from the after table)" in out
    # Dropped join key.
    dropped = before.drop(columns=["customer_id"])
    out = _run_quick_check(
        quick_check, before, dropped,
        join_keys=["customer_id"], total_columns=["amount"],
    )
    assert "join keys ['customer_id']: not checked (a join key is missing" in out
    assert "total amount: 60.00 -> 60.00 (reconciles)" in out
    # Text column named as a total.
    out = _run_quick_check(quick_check, before, before, total_columns=["region"])
    assert "total region: not checked (not numeric in both tables)" in out
    # And the happy path still reports real numbers.
    out = _run_quick_check(
        quick_check, before, before,
        join_keys=["customer_id"], total_columns=["amount"],
    )
    assert "rows: 3 -> 3 (+0)" in out
    assert "total amount: 60.00 -> 60.00 (reconciles)" in out


# ---------------------------------------------------------------------------
# skill.py: the verify_transform handler, end to end through a fake runtime
# that executes the composed script the way the sandbox would.
# ---------------------------------------------------------------------------


class _FakeWorkspace:
    def __init__(self, root: Path, files: dict[str, str] | None = None) -> None:
        self._root = root
        self._files = files

    def get_relative_data_file_path(self, name: str) -> str:
        filename = (self._files or {}).get(name, f"{name}.parquet")
        path = f"data/{filename}"
        if not (self._root / path).exists():
            raise KeyError(f"unknown table {name!r}")
        return path


class _FakeRuntime:
    """Executes the handler's script in-process at the workspace root and
    captures stdout — the observable contract of ``run_explore_code``."""

    def __init__(self, root: Path) -> None:
        self._root = root

    def run_explore_code(self, code: str, input_tables: list) -> dict:
        buffer = io.StringIO()
        previous = os.getcwd()
        try:
            os.chdir(self._root)
            with contextlib.redirect_stdout(buffer):
                exec(compile(code, "<verify_transform>", "exec"), {"__name__": "__main__"})
        except Exception as exc:  # noqa: BLE001 - mirror the sandbox error shape
            return {"status": "error", "error": str(exc), "stdout": buffer.getvalue()}
        finally:
            os.chdir(previous)
        return {"status": "ok", "stdout": buffer.getvalue()}


def _ctx(tmp_path: Path) -> SkillContext:
    (tmp_path / "data").mkdir()
    _orders().to_parquet(tmp_path / "data" / "orders.parquet")
    joined = pd.DataFrame(
        {
            "order_id": [1, 2, 2, 3, 4],
            "customer_id": [10, 11, 11, 12, 13],
            "amount": [100.0, 200.0, 200.0, 300.0, 400.0],
            "region": ["N", "S", "S", "N", "W"],
        }
    )
    joined.to_parquet(tmp_path / "data" / "orders_joined.parquet")
    return SkillContext(
        client=None,
        workspace=_FakeWorkspace(tmp_path),
        runtime=_FakeRuntime(tmp_path),
        payload={"input_tables": []},
    )


def test_verify_transform_handler_reports_fanout(tmp_path: Path) -> None:
    skill = get_skill()
    result = skill.handle_tool(
        "verify_transform",
        {
            "before_table": "orders",
            "after_table": "orders_joined",
            "join_keys": ["customer_id"],
            "total_columns": ["amount"],
        },
        _ctx(tmp_path),
    )
    assert "rows: 4 → 5 (+1)" in result.text
    assert "possible fan-out" in result.text
    assert "DOES NOT RECONCILE" in result.text


def test_verify_transform_handler_reads_json_and_tsv_tables(
    tmp_path: Path,
) -> None:
    # The workspace also serves Excel, JSON and tab-separated tables;
    # the handler's driver must read them the way the workspace reader
    # does, not assume Parquet.
    (tmp_path / "data").mkdir()
    orders = _orders()
    orders.to_json(tmp_path / "data" / "orders.json")
    orders.to_csv(tmp_path / "data" / "orders.tsv", sep="\t", index=False)
    ctx = SkillContext(
        client=None,
        workspace=_FakeWorkspace(
            tmp_path,
            {"orders_json": "orders.json", "orders_tsv": "orders.tsv"},
        ),
        runtime=_FakeRuntime(tmp_path),
        payload={"input_tables": []},
    )
    skill = get_skill()
    for table in ("orders_json", "orders_tsv"):
        result = skill.handle_tool(
            "verify_transform",
            {
                "before_table": table,
                "after_table": table,
                "join_keys": ["customer_id"],
                "total_columns": ["amount"],
            },
            ctx,
        )
        assert "rows: 4 → 4 (+0)" in result.text
        assert "total amount" in result.text
        assert "reconciles" in result.text
        assert "not verified" not in result.text


def test_verify_transform_handler_unknown_table(tmp_path: Path) -> None:
    skill = get_skill()
    result = skill.handle_tool(
        "verify_transform",
        {"before_table": "nope", "after_table": "orders"},
        _ctx(tmp_path),
    )
    assert "could not resolve" in result.text
    assert "not verified" in result.text


def test_verify_transform_handler_without_runtime() -> None:
    skill = get_skill()
    ctx = SkillContext(client=None, workspace=None, runtime=None)
    result = skill.handle_tool(
        "verify_transform",
        {"before_table": "a", "after_table": "b"},
        ctx,
    )
    assert "not verified" in result.text


def test_verify_transform_handler_rejects_unknown_tool(tmp_path: Path) -> None:
    skill = get_skill()
    result = skill.handle_tool("other", {}, _ctx(tmp_path))
    assert "no tool 'other'" in result.text
