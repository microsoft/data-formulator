# Copyright (c) Microsoft Corporation.
# Licensed under the MIT License.

"""``verify_transform`` — deterministic before/after checks on two tables.

The handler composes one sandbox script: the source of the sibling
``checks.py`` module (pure pandas, unit-tested directly) plus a small
driver that loads the two tables' data files and prints the rendered
report. Running the checks through ``ctx.runtime.run_explore_code`` keeps
the compute in the sandbox, next to the data, exactly like the analysis
skill's ``execute_python_script`` — the handler itself never reads table
data. The report comes back as the tool result: LLM-facing text the agent
quotes from, never a verdict the shell acts on.
"""

from __future__ import annotations

from pathlib import Path
from typing import Any, Generator

from data_formulator.analyst.skills.base import Event, SkillContext, ToolResult

_DRIVER = """

def _df_verify_load(path):
    # Mirror the workspace reader (datalake/workspace.py): the table's
    # file may be Parquet, CSV, Excel, JSON or tab-separated text, and
    # the filename the handler resolved carries the extension.
    lowered = path.lower()
    if lowered.endswith(".parquet"):
        return pd.read_parquet(path)
    if lowered.endswith(".csv"):
        return pd.read_csv(path)
    if lowered.endswith((".xlsx", ".xls")):
        return pd.read_excel(path)
    if lowered.endswith(".json"):
        return pd.read_json(path)
    if lowered.endswith((".txt", ".tsv")):
        return pd.read_csv(path, sep="\\t")
    raise ValueError(
        "verify_transform does not know how to read " + repr(path)
        + "; report the transformation as not verified."
    )


_df_verify_before = _df_verify_load({before_path!r})
_df_verify_after = _df_verify_load({after_path!r})
_df_verify_report = compare_frames(
    _df_verify_before,
    _df_verify_after,
    join_keys={join_keys!r},
    total_columns={total_columns!r},
)
print(format_report(_df_verify_report, {before_name!r}, {after_name!r}))
"""


def _name_list(raw: Any) -> list[str] | None:
    if not isinstance(raw, list):
        return None
    names = [str(item).strip() for item in raw if str(item).strip()]
    return names or None


class DataVerificationSkill:
    def handle_tool(
        self,
        name: str,
        args: dict[str, Any],
        ctx: SkillContext,
    ) -> ToolResult:
        if name != "verify_transform":
            return ToolResult(text=f"data_verification has no tool '{name}'.")
        before_name = str(args.get("before_table") or "").strip()
        after_name = str(args.get("after_table") or "").strip()
        if not before_name or not after_name:
            return ToolResult(
                text="verify_transform needs both before_table and after_table "
                "(session table names)."
            )
        if ctx.runtime is None or ctx.workspace is None:
            return ToolResult(
                text="verify_transform is unavailable in this context: no "
                "execution runtime. Report the transformation as not verified."
            )
        try:
            before_path = ctx.workspace.get_relative_data_file_path(before_name)
            after_path = ctx.workspace.get_relative_data_file_path(after_name)
        except Exception as exc:
            return ToolResult(
                text=f"verify_transform could not resolve a table's data file: {exc}. "
                "Report the transformation as not verified."
            )
        checks_source = (Path(__file__).parent / "checks.py").read_text(
            encoding="utf-8"
        )
        script = checks_source + _DRIVER.format(
            before_path=before_path,
            after_path=after_path,
            before_name=before_name,
            after_name=after_name,
            join_keys=_name_list(args.get("join_keys")),
            total_columns=_name_list(args.get("total_columns")),
        )
        input_tables = (ctx.payload or {}).get("input_tables") or []
        result = ctx.runtime.run_explore_code(script, input_tables)
        text = (result.get("stdout") or "").strip()
        if result.get("error"):
            detail = f"\n\nError: {result['error']}" if text else f"Error: {result['error']}"
            return ToolResult(
                text=(text + detail).strip()
                + "\nThe checks did not complete; report the transformation as not verified."
            )
        return ToolResult(
            text=text or "verify_transform produced no output; report the "
            "transformation as not verified."
        )

    def handle_action(
        self,
        action: str,
        spec: dict[str, Any],
        ctx: SkillContext,
    ) -> Generator[Event, None, str | None]:
        yield {"type": "error", "message": f"data_verification has no action '{action}'."}
        return f"data_verification has no action '{action}'."


def get_skill() -> DataVerificationSkill:
    return DataVerificationSkill()
