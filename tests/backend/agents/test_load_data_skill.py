from __future__ import annotations

import json
from pathlib import Path
from unittest.mock import MagicMock, patch

import pyarrow as pa
import pytest

from data_formulator.analyst.skills import build_registry
from data_formulator.analyst.skills.base import SkillContext
from data_formulator.analyst.workspace_inputs import (
    WorkspaceInputManifest,
    WorkspaceInputRef,
)
from data_formulator.data_operations import DataOperationRepository
from data_formulator.datalake.catalog_cache import save_catalog
from data_formulator.datalake.workspace import Workspace
from data_formulator.security.path_safety import ConfinedDir

pytestmark = [pytest.mark.backend]


class _Workspace:
    def __init__(self, user_home: Path):
        self.user_home = user_home

    def get_metadata(self):
        return None

    @property
    def confined_root(self):
        return ConfinedDir(self.user_home)

    @property
    def confined_scratch(self):
        return ConfinedDir(self.user_home / "scratch")

    @property
    def confined_internal(self):
        return ConfinedDir(self.user_home / "_internal")


class _Loader:
    def __init__(self):
        self.calls: list[tuple[list[str], dict]] = []

    def probe(self, path, query):
        self.calls.append((path, query))
        return {"rows": [{"n": 1}], "columns": ["n"], "exact": True}


def _context(
    workspace: _Workspace,
    skill_state: dict | None = None,
    narration: str = "",
) -> SkillContext:
    return SkillContext(
        client=None,
        workspace=workspace,
        payload={
            "skill_state": skill_state if skill_state is not None else {},
            "conversation_id": "conversation-1",
            "action_narration": narration,
        },
    )


def _save_orders_catalog(user_home: Path) -> None:
    save_catalog(user_home, "warehouse", [{
        "name": "Recent orders",
        "table_key": "public.orders",
        "path": ["public", "orders"],
        "metadata": {"_source_name": "public.orders"},
    }])


def test_workspace_owns_discovery_and_loading_without_an_extra_skill_gate() -> None:
    registry = build_registry()

    assert not registry.has("load-data")
    assert not registry.has("load")
    assert not registry.has("data-loading")
    assert not registry.has("data_loading")
    assert not registry.has("sources")
    assert "delegate" not in registry.metas["meta"].action_names
    meta = registry.metas["workspace"]
    assert meta.always_on is False
    assert meta.action_names == ("propose_data_operation", "view", "show_source")
    assert set(meta.tool_names) == {
        "create_file", "edit_file", "delete_items", "list_files", "read_file", "search", "move_file",
        "create_data", "update_data",
        "probe_data", "refresh_catalog",
    }
    assert registry.tools_for(["meta"]) == registry.tools_for(["meta", "workspace"])
    assert {
        spec["function"]["name"]
        for spec in registry.tools_for(["workspace"])
    } == set(meta.tool_names)
    assert {
        spec["function"]["name"]
        for spec in registry.action_tools_for(["workspace"])
    } == set(meta.action_names)


def test_workspace_uses_one_canonical_skill_directory() -> None:
    registry = build_registry()

    assert registry.canonical_name("workspace") == "workspace"
    assert registry._doc_paths["workspace"].parent.name == "workspace"
    assert "load-data" not in registry.gated_skill_names()


def test_workspace_baseline_includes_loading_guidance(tmp_path: Path) -> None:
    from data_formulator.analyst.agent import AnalystAgent

    agent = AnalystAgent(client=None, workspace=_Workspace(tmp_path))
    empty_inputs = WorkspaceInputManifest(inputs=())
    data_inputs = WorkspaceInputManifest(inputs=(
        WorkspaceInputRef(
            id="data:orders",
            kind="data",
            display_name="orders",
            media_type="application/vnd.data-formulator.table",
            size_bytes=None,
            content_hash=None,
            capabilities=("read",),
        ),
    ))
    preloads = agent._initial_loaded_skills(empty_inputs)
    agent._loaded_skills = {"meta"}

    # Preloaded guidance arrives as a skill message, so the system prompt stays the same across requests.
    prompt = agent._build_system_prompt() + "\n" + "\n".join(message["content"] for message in agent._preload_messages(preloads))

    # An empty session starts by finding data or setting up a source, so that guidance is preloaded;
    # with data, it loads on demand. The data tools are available either way.
    assert agent._loaded_skills == {"meta", "connected_data", "configure"}
    assert preloads == {"meta", "connected_data", "configure"}
    assert agent._initial_loaded_skills(data_inputs) == {"meta"}
    assert prompt.count("# Workspace\n") == 1
    assert "load-data" not in prompt
    assert "## Read Available Data" in prompt
    assert "## Create or Revise Workspace Outputs" in prompt
    assert "## Bring In Missing Data" in prompt
    assert "## Common Workflows" in prompt
    assert "## Data Boundaries" in prompt
    assert "files need no promotion or another upload to be read" in prompt
    assert prompt.count("## Data Access Paths") == 1
    assert "Continue to the requested answer or chart\nin the same run" in prompt
    assert "Clear single-option imports may execute automatically" in prompt
    assert "Reuse a result whose fields, scope, grain, and freshness support the request" in prompt
    assert "Retaining useful columns\nor finer detail" in prompt
    assert "are the only data that can be read directly" not in prompt
    assert "propose_data_operation" in agent._legal_actions()
    assert "`list_files` of `sources://` (every connected source with its table count)" in prompt
    assert "Do not ask which source to inspect for a broad availability question" in prompt


def test_baseline_prioritizes_informative_charts_for_comparative_answers(tmp_path: Path) -> None:
    from data_formulator.analyst.agent import AnalystAgent

    agent = AnalystAgent(client=None, workspace=_Workspace(tmp_path))
    agent._loaded_skills = {"meta"}
    prompt = " ".join(agent._build_system_prompt().split())

    assert "use `visualize` by default for comparisons, rankings, trends, distributions, and relationships" in prompt
    assert "including an informative chart when supported, not merely prose" in prompt
    assert "Reuse existing charts and results rather than repeating work" in prompt
    assert "Answer definitions and procedural questions directly" in prompt
    assert "Do not invent values or infer full-population rankings from a preview sample" in prompt
    assert "visualize" in agent._legal_actions()


def test_workflow_guidance_matches_tool_effects(tmp_path: Path) -> None:
    from data_formulator.analyst.agent import AnalystAgent

    agent = AnalystAgent(client=None, workspace=_Workspace(tmp_path))
    agent._loaded_skills = {"meta"}
    prompt = " ".join(agent._build_system_prompt().split())
    for rule in (
        "File and data tools also return results, but create or revise durable workspace outputs",
        "all sibling calls, including non-action tools, are discarded",
        "Plain text with no tool calls ends the run",
        "The namespace persists within an inspection cycle",
        "Visualization code must be standalone",
        # One name per thing in the always-on prompt (design-docs/73, 74).
        "Code may write intermediates to `scratch/`; persist requested outputs with these tools",
        "open only with the tools (`read_file`, `list_files`, `search`, `edit_file`, `view`), never from code",
        "copy its `data_file` as written",
    ):
        assert rule in prompt
    # Discovery rules load with the connected_data skill.
    assert "Discovery does not load data or make catalog paths readable" in " ".join(
        agent.registry.load_body("connected_data").split())
    assert "Each call has a fresh namespace" not in prompt
    report = " ".join(agent.registry.load_body("report").split())
    assert "returns an observation; it does not end the run" in report
    assert "delivered as-is and the run ends" not in report
    report_tool = next(spec["function"] for spec in agent.registry.action_tools_for(["report"])
                       if spec["function"]["name"] == "write_report")
    assert "return an observation" in report_tool["description"]
    assert "end the run" not in report_tool["description"]
    assert "An ordinary summary can be answered directly without report delivery" in prompt
    assert "write up / summarize / report" not in prompt
    assert "successful `visualize` result" in report
    assert "read other threads (session://threads) only when relevant" in report
    assert "Reuse verified findings and charts" in report
    assert "Embed every chart you discuss" not in report
    assert "make the one `write_report` call" not in report


def test_meta_profile_expands_runtime_capabilities_without_expanding_loaded_names(
    tmp_path: Path,
) -> None:
    from data_formulator.analyst.agent import AnalystAgent
    from data_formulator.analyst.skills.analysis.skill import AnalysisSkill
    from data_formulator.analyst.skills.workspace.skill import WorkspaceSkill

    agent = AnalystAgent(client=None, workspace=_Workspace(tmp_path))
    agent._loaded_skills = {"meta"}

    assert agent._loaded_skills == {"meta"}
    assert agent._legal_actions() == frozenset({
        "visualize", "ask_user", "long_response", "propose_data_operation", "write_report",
    })
    handlers = agent._loaded_skill_tool_map()
    assert isinstance(handlers["execute_python_script"], AnalysisSkill)
    assert isinstance(handlers["search"], WorkspaceSkill)
    assert handlers["probe_data"] is handlers["search"]
    assert "read_connector_form" not in handlers
    prompt = agent._build_system_prompt()
    assert "[SKILL: meta] Always-on baseline" in prompt
    assert "# Analysis" in prompt
    assert "# Workspace" in prompt
    assert "# Visualization" in prompt


def test_discovery_to_import_policy_preserves_confirmation_and_optional_questions(tmp_path: Path) -> None:
    from data_formulator.analyst.agent import AnalystAgent

    agent = AnalystAgent(client=None, workspace=_Workspace(tmp_path))
    agent._loaded_skills = {"meta"}
    prompt = agent._build_system_prompt() + "\n" + agent.registry.load_body("connected_data")
    assert "`search` connected catalogs before asking the user" in prompt
    assert "need not block a bounded catalog search" in prompt
    assert "Use one option with `user_review_needed: false` for a clear load" in prompt
    assert "multiple alternatives always require review" in prompt
    assert "A discovery-only request does not require loading" in prompt
    assert "Nothing runs after your final text, so a statement of intended work is not completion" in prompt
    assert "prefer `ask_user` for a necessary choice or missing intent" in prompt
    specs = {
        spec["function"]["name"]: spec["function"]
        for spec in agent.registry.tools_for(["meta"]) + agent.registry.action_tools_for(["meta"])
    }
    assert "then connected-source catalogs (sources://" in specs["search"]["description"]
    assert not {"find_data", "describe_data", "list_data", "summarize_data_sources"} & set(specs)
    assert "following the connected_data skill" in specs["propose_data_operation"]["description"]
    assert "user_review_needed=false" in specs["propose_data_operation"]["description"]
    assert "user_review_needed" not in specs["propose_data_operation"]["parameters"]["required"]
    assert "user_review_needed" not in agent.registry.action_required_fields("propose_data_operation")


def test_tool_progress_args_are_useful_and_credential_safe() -> None:
    from data_formulator.analyst.agent import _tool_progress_args

    assert _tool_progress_args("search", {
        "query": "orders",
        "path": ["sources://warehouse/"],
        "password": "secret",
    }) == {
        "query": "orders",
        "path": ["sources://warehouse/"],
    }
    assert _tool_progress_args("list_connectors", {
        "source_type": "databricks",
        "prefilled": {"token": "secret"},
    }) == {"source_type": "databricks"}
    assert _tool_progress_args("past_sessions", {"session": "s1", "item": ["tables/t"], "copy": "session",
                                                 "rows": "1-50"}) == {"session": "s1", "item": ["tables/t"],
                                                                      "copy": "session"}
    probe_progress = _tool_progress_args("probe_data", {
        "source_id": "warehouse",
        "table_key": "orders",
        "query": {
            "aggregates": [{"op": "sum", "column": "revenue"}],
            "filters": [{"column": "customer", "op": "EQ", "value": "Secret Corp"}],
            "limit": 20,
        },
    })
    assert probe_progress["query"] == {
        "aggregates": [{"op": "sum", "column": "revenue"}],
        "limit": 20,
        "filter_count": 1,
    }
    assert "Secret Corp" not in json.dumps(probe_progress)
    assert _tool_progress_args("unknown_tool", {"token": "secret"}) == {}


@pytest.mark.parametrize("legacy_body", [
    "",
    "[SKILL LOADED: load-data]\nLegacy discovery guidance",
    "[SKILL: load-data] Preloaded for this run\nLegacy discovery guidance",
])
def test_resume_keeps_workspace_loading_available_without_a_separate_gate(tmp_path: Path, legacy_body: str) -> None:
    from data_formulator.analyst.agent import AnalystAgent

    agent = AnalystAgent(client=None, workspace=_Workspace(tmp_path))
    agent._loaded_skills = {"meta"}
    # An empty session's run starts with the loading guidance as a skill message.
    preloaded = agent._preload_messages(agent._initial_loaded_skills(WorkspaceInputManifest(inputs=())))
    system_prompt = agent._build_system_prompt()
    agent._loaded_skills = {"meta"}

    agent._rehydrate_loaded_skills([
        {"role": "system", "content": system_prompt},
        *preloaded,
        {"role": "user", "content": legacy_body},
    ])

    assert agent._loaded_skills == {"meta", "connected_data", "configure"}
    assert "propose_data_operation" in agent._legal_actions()
    assert "probe_data" in agent._loaded_skill_tool_map()


@pytest.mark.parametrize("has_system_prompt", [True, False])
def test_resume_refreshes_instructions_and_preserves_conversation(tmp_path: Path, has_system_prompt: bool) -> None:
    from data_formulator.analyst.agent import AnalystAgent

    workspace = Workspace("test-user", root_dir=tmp_path)
    client = MagicMock()
    client.model = "test-model"
    agent = AnalystAgent(client=client, workspace=workspace)
    history = [
        {"role": "user", "content": "I want consumer price data"},
        {"role": "assistant", "content": None, "tool_calls": [{
            "id": "load-report", "type": "function",
            "function": {"name": "load_skill", "arguments": '{"name":"report"}'},
        }]},
        {"role": "tool", "tool_call_id": "load-report", "content": "Skill loaded"},
        {"role": "user", "content": "[SKILL LOADED: report]\nSTALE REPORT INSTRUCTIONS"},
        {"role": "user", "content": "[SKILL LOADED: load-data]\nSTALE LOADING INSTRUCTIONS"},
        {"role": "system", "content": "Preserve this unrelated run instruction"},
        {"role": "user", "content": "Please find available data first"},
    ]
    trajectory = ([{"role": "system", "content": "STALE BASELINE INSTRUCTIONS"}] if has_system_prompt else []) + history
    agent._build_system_prompt = MagicMock(return_value="CURRENT BASELINE INSTRUCTIONS")
    observed = []

    def next_action(messages, *args, **kwargs):
        observed.extend(messages)
        yield {"type": "agent_action", "final_text": "Ready"}

    agent._get_next_action = next_action
    reference = {"kind": "external-table-reference", "id": "external:warehouse:reviews",
                 "connectorId": "warehouse", "tableKey": "reviews", "displayName": "Reviews",
                 "summary": {"columns": []}}
    events = list(agent.run([], "Please find available data first", trajectory=trajectory,
                           external_references=[reference],
                           session_state={"externalTableReferences": [reference],
                                          "focusedId": {"type": "external-table", "referenceId": reference["id"]}}))
    assert events[-1]["type"] == "completion"
    # What changed in the session goes after the agent's last call and its result, before the user's messages.
    # The empty session's setup and loading guidance comes with it, as skill messages (the system prompt stays as is).
    preloaded, changes = observed[4:6], {"role": "user", "content": observed[6]["content"]}
    assert [message["content"].split("]")[0] for message in preloaded] == ["[SKILL LOADED: configure",
                                                                           "[SKILL LOADED: connected_data"]
    assert observed == [{"role": "system", "content": "CURRENT BASELINE INSTRUCTIONS"}, *history[:3], *preloaded, changes,
                        *history[3:]]
    assert changes["content"].startswith("[SESSION CHANGES]")
    assert f"Focus: `session://references/{reference['id']}` is now on the canvas" in changes["content"]
    assert f"- added `session://references/{reference['id']}`" in changes["content"]
    assert agent._run_payload["external_references"] == [reference]
    agent._build_system_prompt.assert_called_once()
    assert agent._loaded_skills == {"meta", "report", "connected_data", "configure"}
    assert "probe_data" in agent._loaded_skill_tool_map()
    assert "write_report" in agent._legal_actions()


def test_proposal_persists_executable_plan_and_emits_display_only_pause(tmp_path: Path) -> None:
    _save_orders_catalog(tmp_path)
    skill = build_registry().get_skill("workspace")
    assert skill is not None

    events = list(skill.handle_action(
        "propose_data_operation",
        {
            "user_review_needed": True,
            "response": "I found a bounded recent-orders dataset that matches the demand analysis request.",
            "options": [{
                "label": "Recent orders",
                "tables": [{
                    "source_id": "warehouse",
                    "table_key": "public.orders",
                    "query": {
                        "limit": 1000,
                        "filters": [{
                            "column": "created_at",
                            "op": "GTE",
                            "value": "2025-01-01",
                        }],
                    },
                }],
            }],
        },
        _context(_Workspace(tmp_path)),
    ))

    assert len(events) == 1
    event = events[0]
    assert event["type"] == "interact"
    public_step = event["data_operation"]["plans"][0]["steps"][0]
    assert public_step == {
        "kind": "connector_query",
        "display_name": "Recent orders",
    }
    assert event["questions"][0]["options"][0]["value"]
    persisted = json.loads(
        (tmp_path / "_internal" / "data_operations" / "data_operations.json").read_text()
    )
    stored_step = persisted["operations"][0]["operation"]["plans"][0]["steps"][0]
    assert stored_step["source_id"] == "warehouse"
    assert stored_step["query"]["limit"] == 1000
    assert stored_step["query"]["filters"][0] == {
        "column": "created_at",
        "op": "GTE",
        "value": "2025-01-01",
    }


@pytest.mark.parametrize("through_agent", [False, True])
@pytest.mark.parametrize("include_review_flag", [False, True])
def test_unambiguous_load_executes_without_review_or_narration(
    tmp_path: Path, through_agent: bool, include_review_flag: bool,
) -> None:
    workspace = Workspace("test-user", root_dir=tmp_path)
    _save_orders_catalog(workspace.user_home)
    loader = MagicMock()
    loader.fetch_data_as_arrow.return_value = pa.table({"amount": [10.0, 20.0]})
    loader.get_safe_params.return_value = {}
    skill = build_registry().get_skill("workspace")
    spec = {"user_review_needed": False,
            "options": [{"label": "Recent orders", "tables": [{"source_id": "warehouse", "table_key": "public.orders"}]}]}
    if not include_review_flag:
        spec.pop("user_review_needed")
    with patch("data_formulator.data_connector.resolve_live_loader", return_value=loader):
        if through_agent:
            from data_formulator.analyst.agent import AnalystAgent
            analyst = AnalystAgent(client=None, workspace=workspace)
            analyst._run_payload = {"input_tables": [], "conversation_id": "conversation-1"}
            generator = analyst._dispatch_skill_action("workspace", "propose_data_operation", spec, [], 1, [])
            events = [next(generator) for _ in range(3)]
            with pytest.raises(StopIteration) as stopped:
                next(generator)
            assert stopped.value.value
            observation = json.loads(stopped.value.value.split("\n", 1)[1])
            loaded_input = observation["workspace_inputs"][0]
            assert loaded_input["path"].startswith("data/")
            assert loaded_input["row_count"] == 2
            assert loaded_input["columns"][0]["name"] == "amount"
            assert analyst._run_payload["input_tables"]
            assert analyst._run_payload["workspace_inputs"].inputs
        else:
            events = list(skill.handle_action("propose_data_operation", spec, _context(workspace)))
    assert [event["type"] for event in events] == ["tool_start", "tool_result", "data_operation_result"]
    operation = events[-1]["operation"]
    assert operation["status"] == "loaded"
    # The progress names what each step loads, not the source it reads from.
    assert events[0]["args"]["tables"] == [step["display_name"] for step in operation["plans"][0]["steps"]]
    assert operation["result_table_ids"]
    assert workspace.list_tables()
    loader.fetch_data_as_arrow.assert_called_once()


@pytest.mark.parametrize("include_review_flag", [False, True])
def test_multiple_load_options_still_require_review(tmp_path: Path, include_review_flag: bool) -> None:
    _save_orders_catalog(tmp_path)
    skill = build_registry().get_skill("workspace")
    option = {"label": "Recent orders", "tables": [{"source_id": "warehouse", "table_key": "public.orders"}]}
    spec = {"response": "Which scope should I use?", "options": [option, option]}
    if include_review_flag:
        spec["user_review_needed"] = False
    with patch("data_formulator.data_connector.resolve_live_loader") as loader:
        events = list(skill.handle_action("propose_data_operation", spec, _context(_Workspace(tmp_path))))
    assert events[0]["type"] == "interact"
    loader.assert_not_called()


def test_large_source_load_returns_virtual_outcome_and_reuses_inventory(tmp_path, monkeypatch):
    monkeypatch.setenv("DATA_FORMULATOR_HOME", str(tmp_path))
    workspace = Workspace("test-user", root_dir=tmp_path)
    save_catalog(workspace.user_home, "warehouse", [{"name": "Orders", "table_key": "orders",
        "path": ["orders"], "metadata": {"row_count": 2000000, "columns": [{"name": "amount", "type": "number"}]}}])
    skill = build_registry().get_skill("workspace")
    context = _context(workspace)
    spec = {"options": [{"label": "Add orders", "tables": [{"source_id": "warehouse", "table_key": "orders"}]}]}
    with patch("data_formulator.data_connector.resolve_live_loader") as loader:
        for attempt in range(2):
            events = list(skill.handle_action("propose_data_operation", spec, context))
            assert events[-1]["operation"]["status"] == "loaded"
            assert events[1]["status"] == "ok"
            result = context.payload["last_data_operation_result"]
            assert result["workspace_inputs"] == []
            assert result["load_outcomes"][0]["availability"] == "virtual"
            assert result["load_outcomes"][0]["compute_ready"] is False
            assert "path" not in result["load_outcomes"][0]
            stored = DataOperationRepository.for_workspace(workspace).get(result["id"])
            assert stored.result_references[0]["tableKey"] == "orders"
        loader.assert_not_called()
    assert len(context.payload["external_references"]) == 1
    assert context.payload["input_tables"] == []
    assert workspace.list_tables() == []
    materialized_loader = MagicMock()
    materialized_loader.fetch_data_as_arrow.return_value = pa.table({"amount": [10.0]})
    materialized_loader.get_safe_params.return_value = {}
    spec["options"][0]["tables"][0]["query"] = {"limit": 10}
    with patch("data_formulator.data_connector.resolve_live_loader", return_value=materialized_loader):
        events = list(skill.handle_action("propose_data_operation", spec, context))
    result = context.payload["last_data_operation_result"]
    assert result["load_outcomes"][0]["availability"] == "materialized"
    assert result["load_outcomes"][0]["compute_ready"] is True
    assert result["workspace_inputs"][0]["path"].startswith("data/")
    assert len(context.payload["external_references"]) == 1
    materialized_loader.fetch_data_as_arrow.assert_called_once()


@pytest.mark.parametrize("flag", ["false", 0, None])
def test_review_flag_requires_a_boolean(tmp_path: Path, flag) -> None:
    skill = build_registry().get_skill("workspace")
    events = list(skill.handle_action("propose_data_operation", {"user_review_needed": flag}, _context(_Workspace(tmp_path))))
    assert events[0]["type"] == "error"
    assert "must be a boolean" in events[0]["message"]


@pytest.mark.parametrize("existing", [False, True])
@pytest.mark.parametrize("fails", [False, True])
def test_query_load_registers_only_missing_source_alongside_result(tmp_path, existing, fails):
    workspace = Workspace("test-user", root_dir=tmp_path)
    save_catalog(workspace.user_home, "warehouse", [{"name": "All orders", "table_key": "orders",
        "path": ["orders"], "metadata": {"row_count": 20}}])
    context = _context(workspace)
    reference = {"kind": "external-table-reference", "id": "external:warehouse:orders",
        "connectorId": "warehouse", "tableKey": "orders", "displayName": "My orders",
        "sourceTable": {"id": "orders", "name": "orders"}, "capturedAt": "original", "summary": {"columns": []}}
    if existing:
        context.payload["external_references"] = [reference]
    loader = MagicMock()
    loader.get_safe_params.return_value = {}
    if fails:
        loader.fetch_data_as_arrow.side_effect = ValueError("Query failed")
    else:
        loader.fetch_data_as_arrow.return_value = pa.table({"amount": [10.0]})
    spec = {"options": [{"label": "Recent orders", "tables": [{"source_id": "warehouse", "table_key": "orders",
        "display_name": "Recent orders", "query": {"limit": 10}}]}]}
    with patch("data_formulator.data_connector.resolve_live_loader", return_value=loader):
        events = list(build_registry().get_skill("workspace").handle_action("propose_data_operation", spec, context))
    result = context.payload["last_data_operation_result"]
    assert events[1]["status"] == ("error" if fails else "ok")
    assert bool(result.get("failed_steps")) is fails
    assert len(context.payload["external_references"]) == 1
    if existing:
        assert context.payload["external_references"] == [reference]
        assert not result.get("result_references")
    else:
        assert result["result_references"][0]["displayName"] == "All orders"
        assert result["load_outcomes"][0]["compute_ready"] is False
    if fails:
        assert result["workspace_inputs"] == []
        assert result["failed_steps"][0]["error"]["message"] == "Query failed"
    else:
        assert result["workspace_inputs"][0]["compute_ready"] is True
        assert result["workspace_inputs"][0]["path"].startswith("data/")
    loader.fetch_data_as_arrow.assert_called_once()


def test_narration_is_the_response_shown_to_the_user(tmp_path: Path) -> None:
    _save_orders_catalog(tmp_path)
    skill = build_registry().get_skill("workspace")
    assert skill is not None

    events = list(skill.handle_action(
        "propose_data_operation",
        {
            "user_review_needed": True,
            "response": "terse fallback",
            "options": [{
                "label": "Recent orders",
                "tables": [{"source_id": "warehouse", "table_key": "public.orders"}],
            }],
        },
        _context(_Workspace(tmp_path), narration="Here is what I found and why it matters."),
    ))

    assert events[0]["data_operation"]["description"] == "Here is what I found and why it matters."


def test_invalid_proposal_returns_recoverable_observation(tmp_path: Path) -> None:
    skill = build_registry().get_skill("workspace")
    assert skill is not None
    generator = skill.handle_action(
        "propose_data_operation",
        {"response": "Choose data to load.", "options": []},
        _context(_Workspace(tmp_path)),
    )

    assert next(generator)["type"] == "error"
    with pytest.raises(StopIteration) as stopped:
        next(generator)
    assert "one to three options" in stopped.value.value


def test_proposal_does_not_require_plan_descriptions(tmp_path: Path) -> None:
    _save_orders_catalog(tmp_path)
    skill = build_registry().get_skill("workspace")
    assert skill is not None

    events = list(skill.handle_action(
        "propose_data_operation",
        {
            "user_review_needed": True,
            "response": "I found recent orders that can support the requested analysis.",
            "options": [{
                "label": "Recent orders",
                "tables": [{
                    "source_id": "warehouse",
                    "table_key": "public.orders",
                }],
            }],
        },
        _context(_Workspace(tmp_path)),
    ))

    assert events[0]["type"] == "interact"


def test_minimal_proposal_resolves_table_fields_from_catalog(tmp_path: Path) -> None:
    save_catalog(tmp_path, "warehouse", [{
        "name": "Orders",
        "table_key": "public.orders",
        "path": ["public", "orders"],
        "metadata": {
            "_source_name": "public.orders",
            "row_count": 1200,
        },
    }])
    skill = build_registry().get_skill("workspace")
    assert skill is not None

    events = list(skill.handle_action(
        "propose_data_operation",
        {
            "user_review_needed": True,
            "response": "I found the orders table needed for this analysis.",
            "options": [{
                "label": "Load orders",
                "tables": [{
                    "source_id": "warehouse",
                    "table_key": "public.orders",
                    "query": {
                        "filters": [{"column": "region", "op": "EQ", "value": "west"}],
                        "limit": 500,
                    },
                }],
            }],
        },
        _context(_Workspace(tmp_path)),
    ))

    assert events[0]["type"] == "interact"
    stored = DataOperationRepository.for_workspace(_Workspace(tmp_path)).get(
        events[0]["data_operation"]["id"]
    )
    assert stored is not None
    step = stored.plans[0].steps[0]
    assert step.display_name == "Load orders"
    assert step.source_table == "public.orders"
    assert step.query.limit == 500


def test_canonical_proposal_does_not_add_canvas_prose(tmp_path: Path) -> None:
    _save_orders_catalog(tmp_path)
    skill = build_registry().get_skill("workspace")
    assert skill is not None

    events = list(skill.handle_action(
        "propose_data_operation",
        {
            "user_review_needed": True,
            "response": "I found recent orders that match the request.",
            "options": [{
                "label": "Recent orders",
                "tables": [{
                    "source_id": "warehouse",
                    "table_key": "public.orders",
                }],
            }],
        },
        _context(_Workspace(tmp_path)),
    ))

    assert events[0]["type"] == "interact"
    assert events[0]["data_operation"]["canvas_summary"] == ""


def test_proposal_rejects_exact_query_already_loaded_in_workspace(tmp_path: Path) -> None:
    workspace = Workspace("test-user", root_dir=tmp_path)
    _save_orders_catalog(workspace.user_home)
    workspace.write_parquet_from_arrow(
        pa.table({"order_id": [1]}),
        "recent_orders",
        source_info={
            "loader_type": "WarehouseLoader",
            "loader_params": {},
            "source_table": "public.orders",
            "import_options": {
                "size": 1000,
                "source_filters": [{
                    "column": "created_at",
                    "operator": "GTE",
                    "value": "2025-01-01",
                }],
            },
        },
    )
    skill = build_registry().get_skill("workspace")
    assert skill is not None

    events = list(skill.handle_action(
        "propose_data_operation",
        {
            "response": "I found recent orders, but this exact dataset is already in the workspace.",
            "options": [{
                "label": "Recent orders",
                "tables": [{
                    "source_id": "warehouse",
                    "table_key": "public.orders",
                    "query": {
                        "limit": 1000,
                        "filters": [{
                            "column": "created_at",
                            "op": "GTE",
                            "value": "2025-01-01",
                        }],
                    },
                }],
            }],
        },
        _context(workspace),
    ))

    assert events[0]["type"] == "error"
    assert "already loaded" in events[0]["message"]
    assert "recent_orders" in events[0]["message"]


def test_connected_catalogs_are_files_under_sources(tmp_path: Path) -> None:
    save_catalog(tmp_path, "warehouse", [{
        "name": "orders",
        "table_key": "public.orders",
        "path": ["public", "orders"],
        "metadata": {"description": "Customer orders", "columns": [{"name": "order_id", "type": "int"}]},
    }])
    skill = build_registry().get_skill("workspace")
    context = _context(_Workspace(tmp_path))

    found = skill.handle_tool("search", {"query": "orders", "path": ["sources://"]}, context).text
    assert "## sources://warehouse/public/orders — table in warehouse" in found
    listed = json.loads(skill.handle_tool("list_files", {"path": "sources://warehouse/"}, context).text)
    assert listed["files"] == [{"path": "sources://warehouse/public/", "kind": "folder", "detail": "1 table"}]
    view = json.loads(skill.handle_tool("read_file", {"files": [{"path": "sources://warehouse/public/orders"}]},
                                        context).text)["files"][0]["content"]
    assert "source_id: warehouse\ntable_key: public.orders" in view and "- order_id (int)" in view


def test_catalog_search_needs_every_word_or_a_regex(tmp_path: Path) -> None:
    save_catalog(tmp_path, "warehouse", [
        {"name": "aapl_stock.csv", "table_key": "aapl_stock.csv", "metadata": {"description": "Daily stock prices"}},
        {"name": "fuel.csv", "table_key": "fuel.csv", "metadata": {"description": "Weekly fuel prices"}},
        {"name": "weather.csv", "table_key": "weather.csv"},
    ])
    skill = build_registry().get_skill("workspace")

    def search(query: str, regex: bool = False) -> str:
        return skill.handle_tool("search", {"query": query, "path": ["sources://"], "regex": regex},
                                 _context(_Workspace(tmp_path))).text

    assert search("historical stock prices").startswith("No matches")
    assert "aapl_stock.csv" in search("stock prices") and "fuel.csv" not in search("stock prices")
    assert "aapl_stock.csv" in search("stock|nothing", regex=True)
    assert "fuel.csv" in search("prices") and "weather.csv" not in search("prices")


def test_native_probe_is_validated_by_loader_and_bounded(tmp_path: Path) -> None:
    from data_formulator.data_loader.external_data_loader import ExternalDataLoader

    save_catalog(tmp_path, "warehouse", [{
        "name": "orders", "table_key": "public.orders", "path": ["public", "orders"],
        "metadata": {"_source_name": "public.orders"},
    }])

    class _NativeLoader(_Loader):
        def __init__(self, languages):
            super().__init__()
            self.languages = languages
            self.queries = []

        def query_capabilities(self):
            return {"native_query_languages": self.languages}

        def validate_native_query(self, language, text):
            if "drop" in text:
                raise ValueError("rejected by loader")

        check_native_query = ExternalDataLoader.check_native_query

        def query_data_as_arrow(self, source_table, query, limit):
            self.queries.append((source_table, query, limit))
            return pa.table({"n": list(range(limit))})

    skill = build_registry().get_skill("workspace")
    native = {"native": {"language": "kql", "text": "orders | take 5"}, "limit": 3}

    def probe(loader, query):
        with patch("data_formulator.data_connector.resolve_live_loader", return_value=loader):
            result = skill.handle_tool("probe_data", {"source_id": "warehouse", "table_key": "public.orders",
                                                      "query": query}, _context(_Workspace(tmp_path)))
        return json.loads(result.text)

    loader = _NativeLoader(["kql"])
    payload = probe(loader, native)
    assert payload["rows"] == [{"n": 0}, {"n": 1}, {"n": 2}]
    assert loader.queries == [("public.orders", native, 4)]
    assert not loader.calls
    assert "not supported" in probe(_NativeLoader([]), native)["error"]
    rejected = {"native": {"language": "kql", "text": "orders | drop"}}
    assert "rejected by loader" in probe(_NativeLoader(["kql"]), rejected)["error"]


def test_refresh_overlaps_independent_table_reads_and_keeps_failures_local(tmp_path, monkeypatch):
    from threading import Barrier
    from data_formulator.analyst.skills.workspace.data_loading import WorkspaceDataLoading
    from data_formulator.datalake.catalog_cache import load_catalog

    together = Barrier(2, timeout=3)

    class Loader:
        INDEPENDENT_FILE_READS = True

        def get_metadata(self, path):
            together.wait()
            return {"columns": [{"name": path[0]}]}

    loader = Loader()
    monkeypatch.setattr("data_formulator.data_connector.connector_is_available", lambda *a, **kw: True)
    monkeypatch.setattr("data_formulator.data_connector.resolve_live_loader", lambda source_id: loader)
    save_catalog(tmp_path, "files", [{"name": key, "table_key": key} for key in ("a", "b")])
    result = WorkspaceDataLoading._refresh_catalog("files", _context(_Workspace(tmp_path)), ["b", "missing", "a"])
    assert [row["table_key"] for row in result["tables"]] == ["b", "missing", "a"]
    assert "error" in result["tables"][1]
    assert [row["metadata"]["columns"][0]["name"] for row in load_catalog(tmp_path, "files")] == ["a", "b"]


def test_probe_budget_is_shared_within_run_and_isolated_between_runs(tmp_path: Path) -> None:
    save_catalog(tmp_path, "warehouse", [{
        "name": "orders",
        "table_key": "public.orders",
        "path": ["public", "orders"],
        "metadata": {},
    }])
    skill = build_registry().get_skill("workspace")
    assert skill is not None
    loader = _Loader()
    shared_state: dict = {}
    first_context = _context(_Workspace(tmp_path), shared_state)
    second_context = _context(_Workspace(tmp_path), shared_state)

    with patch("data_formulator.data_connector.resolve_live_loader", return_value=loader):
        skill.handle_tool(
            "probe_data",
            {"source_id": "warehouse", "table_key": "public.orders", "query": {}},
            first_context,
        )
        first_budget = next(iter(shared_state.values()))
        assert first_budget.remaining == 19

        skill.handle_tool(
            "probe_data",
            {"source_id": "warehouse", "table_key": "public.orders", "query": {}},
            second_context,
        )
        assert first_budget.remaining == 18

        isolated_state: dict = {}
        skill.handle_tool(
            "probe_data",
            {"source_id": "warehouse", "table_key": "public.orders", "query": {}},
            _context(_Workspace(tmp_path), isolated_state),
        )
        isolated_budget = next(iter(isolated_state.values()))
        assert isolated_budget.remaining == 19

def test_probe_invalidates_only_a_contradicted_schema_and_read_repairs_it(tmp_path, monkeypatch):
    from data_formulator.datalake.catalog_cache import load_catalog

    save_catalog(tmp_path, "warehouse", [
        {"name": name, "table_key": name, "metadata": {"columns": [{"name": "region"}]}}
        for name in ("orders", "customers")
    ])

    class Loader:
        def probe(self, path, query):
            raise ValueError(f"Unknown column '{query['columns'][0]}'")

        def get_metadata(self, path):
            return {"columns": [{"name": "district"}]}

    monkeypatch.setattr("data_formulator.data_connector.resolve_live_loader", lambda source_id: Loader())
    skill = build_registry().get_skill("workspace")
    ctx = _context(_Workspace(tmp_path))
    for column in ("typo", "region"):
        result = skill.handle_tool("probe_data", {"source_id": "warehouse", "table_key": "orders",
                                                 "query": {"columns": [column]}}, ctx)
        orders, customers = load_catalog(tmp_path, "warehouse")
        assert "columns" in customers["metadata"]
        assert ("columns" in orders["metadata"]) == (column == "typo")
    assert "invalidated" in result.text
    view = skill.handle_tool("read_file", {"files": [{"path": "sources://warehouse/orders"}]}, ctx)
    assert "district" in view.text
    repaired = load_catalog(tmp_path, "warehouse")[0]["metadata"]
    assert repaired["columns"] == [{"name": "district"}] and "schema_invalidated" not in repaired


def test_inspection_is_persisted_and_targeted_verification_bypasses_ttl(tmp_path: Path, monkeypatch) -> None:
    from data_formulator.datalake.catalog_cache import load_catalog

    save_catalog(tmp_path, "warehouse", [{"name": "sales_2025", "table_key": "sales_2025", "path": ["sales_2025"],
                                          "metadata": {}}])

    class Loader:
        calls: list = []

        def get_metadata(self, path):
            self.calls.append(path)
            return {"columns": [{"name": "region", "type": "string"}], "row_count": 3}

    loader = Loader()
    monkeypatch.setattr("data_formulator.data_connector.resolve_live_loader", lambda source_id: loader)
    skill = build_registry().get_skill("workspace")
    view = json.loads(skill.handle_tool("read_file", {"files": [{"path": "sources://warehouse/sales_2025"}]},
                                        _context(_Workspace(tmp_path))).text)["files"][0]["content"]

    assert "metadata: inspected" in view and "- region (string)" in view
    ctx = _context(_Workspace(tmp_path))
    again = skill.handle_tool("read_file", {"files": [{"path": "sources://warehouse/sales_2025"}]}, ctx)
    assert "cached (inspected" in again.text
    assert loader.calls == [["sales_2025"]]
    assert load_catalog(tmp_path, "warehouse")[0]["inspected_at"]
    monkeypatch.setattr("data_formulator.data_connector.connector_is_available", lambda *a, **kw: True)
    result = json.loads(skill.handle_tool("refresh_catalog", {
        "source_id": "warehouse", "table_keys": ["sales_2025", "unknown"],
    }, ctx).text)
    assert not result["refreshed"] and result["tables"][0]["columns"][0]["name"] == "region"
    assert "error" in result["tables"][1]
    assert loader.calls == [["sales_2025"], ["sales_2025"]]
    assert "error" in json.loads(skill.handle_tool("refresh_catalog", {
        "source_id": "warehouse", "table_keys": [],
    }, ctx).text)
