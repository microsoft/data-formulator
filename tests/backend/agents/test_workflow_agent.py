from __future__ import annotations

import json
from copy import deepcopy
from pathlib import Path
from threading import Event
from types import SimpleNamespace
from unittest.mock import MagicMock

import pandas as pd
import pytest
import yaml

from data_formulator.datalake.workspace import Workspace
from data_formulator.workflows.agent import TOOLS, WorkflowAgent, new_run, public_run
from data_formulator.workflows.instances import WorkflowStore, parse_definition, parse_workflow, resolve_setup

pytestmark = [pytest.mark.backend]


@pytest.fixture
def instance():
    return {"version": 1, "name": "Live stocks", "overview": "Recurring review",
            "source": {"kind": "yahoo", "symbols": ["MSFT", "SPY"], "lookback_days": 30},
            "deliverables": ["Report"], "steps": [{"id": "work", "instructions": "Fetch, analyze, verify",
                "checkers": [{"id": "coverage", "condition": "All symbols accounted for", "on_fail": "work"}]}]}


@pytest.fixture
def agent(tmp_path, instance, monkeypatch):
    monkeypatch.setattr("data_formulator.configuration.terminal_mode", lambda: "ask")
    workspace = Workspace("workflow-test", root_dir=tmp_path)
    state = new_run(instance, "test")
    return WorkflowAgent(MagicMock(), workspace, state, lambda value: None, Event(), "")


@pytest.mark.parametrize("mode", ["local", "managed", "legacy-demo"])
def test_main_chat_writes_workflow_file_without_saving_or_executing(tmp_path, instance, monkeypatch, mode):
    from data_formulator.analyst.skills.base import SkillContext
    from data_formulator.analyst.skills.workspace.skill import WorkspaceSkill

    monkeypatch.setattr("data_formulator.auth.identity.is_local_mode", lambda: mode == "local")
    monkeypatch.setenv("DF_MANAGED", "true" if mode == "managed" else "false")
    monkeypatch.setenv("DISABLE_DATABASE", "true" if mode == "legacy-demo" else "false")
    monkeypatch.setenv("DATA_FORMULATOR_HOME", str(tmp_path / "home"))
    workspace = Workspace("chat-author", root_dir=tmp_path)
    context = SkillContext(client=MagicMock(), workspace=workspace, trajectory=[], payload={})
    instance["steps"][0]["description"] = "Assess market changes with verified coverage."
    content = yaml.safe_dump(instance, sort_keys=False)
    written = json.loads(WorkspaceSkill().handle_tool("create_file", {"path": "files/live.workflow.yaml", "content": content},
                                                      context).text)
    assert written["setup"] == {"kind": "workflow", "status": {"kind": "workflow", "state": "not_saved"}}
    assert written["display_name"] == "Live stocks"
    assert parse_workflow(workspace.read_workspace_file("live.workflow.yaml")[1].decode()) == instance
    state = new_run(parse_workflow(content), "authored")
    assert state["plan"]["steps"] == instance["steps"] and state["step_id"] == "work"
    assert workspace.list_tables() == []
    from data_formulator.datalake.workspace import get_user_home
    assert not [item for item in WorkflowStore(get_user_home("chat-author")).list_all() if item["origin"] == "user"]
    for definition, message in [({"name": "invalid"}, "SETUP FILE NOT SAVED"),
                                ({key: value for key, value in instance.items() if key != "steps"}, "'steps' is a required property")]:
        with pytest.raises(ValueError, match=message):
            WorkspaceSkill().handle_tool("create_file", {"path": "files/bad.workflow.yaml", "content": yaml.safe_dump(definition)},
                                         context)
    assert [item.name for item in workspace.list_workspace_files()] == ["live.workflow.yaml"]


def test_workflow_authoring_rejects_unmanaged_hosted_mode(tmp_path, instance, monkeypatch):
    from data_formulator.analyst.skills.base import SkillContext
    from data_formulator.analyst.skills.workspace.skill import WorkspaceSkill

    monkeypatch.setattr("data_formulator.auth.identity.is_local_mode", lambda: False)
    monkeypatch.setenv("DF_MANAGED", "false")
    monkeypatch.setenv("DISABLE_DATABASE", "false")
    context = SkillContext(client=MagicMock(), workspace=Workspace("author", root_dir=tmp_path), trajectory=[], payload={})
    with pytest.raises(ValueError, match="require local or managed mode"):
        WorkspaceSkill().handle_tool("create_file", {"path": "files/live.workflow.yaml", "content": yaml.safe_dump(instance)}, context)


def test_configure_skill_carries_the_canonical_definition_schema():
    from data_formulator.analyst.skills import build_registry
    from data_formulator.workflows.instances import WORKFLOW_DEFINITION_SCHEMA, WORKFLOW_STEP_SCHEMA, authored_definition_schema
    from jsonschema import Draft202012Validator

    Draft202012Validator.check_schema(WORKFLOW_DEFINITION_SCHEMA)
    body = build_registry().load_body("configure")
    # Workflow files follow the authored schema, given in the skill as JSON.
    assert json.dumps(authored_definition_schema(), ensure_ascii=False, separators=(",", ":")) in body
    # A draft's schedule may leave the machine's values for the form; a saved file has them.
    draft = Draft202012Validator(authored_definition_schema()["properties"]["schedule"])
    saved = Draft202012Validator(WORKFLOW_DEFINITION_SCHEMA["properties"]["schedule"])
    for cadence in ({"time": "09:00", "weekdays": [0]}, {"every": 3, "unit": "hours"}, {"time": "08:00", "day_of_month": 1}):
        assert draft.is_valid(cadence) and not saved.is_valid(cadence)
        assert saved.is_valid({**cadence, "timezone": "UTC", "model_id": "model"})
    assert "parameters" in WORKFLOW_DEFINITION_SCHEMA["properties"]
    adaptation = next(spec for spec in TOOLS if spec["function"]["name"] == "adapt_plan")
    assert adaptation["function"]["parameters"]["properties"]["steps"]["items"] == WORKFLOW_STEP_SCHEMA


def test_parameterized_pickup_definition_roundtrips_and_resolves_run_values(instance):
    from data_formulator.workflows.instances import validate_workflow_definition

    instance.update(name="Daily Pickup Alert Review", parameters=[
        {"name": "comparison_date", "label": "Comparison date", "type": "text", "required": True,
         "default": "2011-01-17"},
        {"name": "target_date", "label": "Target date", "type": "text", "required": True,
         "default": "2011-01-18"},
        {"name": "alert_threshold_percent", "label": "Alert threshold (%)", "type": "number", "default": 15},
    ])
    instance["steps"][0].update(description="Compare pickup volumes and assess the alert threshold.")
    validate_workflow_definition(instance, authored=True)
    assert parse_workflow(yaml.safe_dump(instance)) == instance
    setup = resolve_setup(instance, {"parameters": {"target_date": "2011-01-19", "alert_threshold_percent": 20}})
    assert setup["parameters"] == {"comparison_date": "2011-01-17", "target_date": "2011-01-19",
                                   "alert_threshold_percent": 20}
    assert instance["parameters"][1]["default"] == "2011-01-18"


@pytest.mark.parametrize("location", ["definition", "step", "checker", "parameter"])
def test_workflow_contract_rejects_unknown_fields(instance, location):
    instance["parameters"] = [{"name": "date", "label": "Date"}]
    target = {"definition": instance, "step": instance["steps"][0],
              "checker": instance["steps"][0]["checkers"][0], "parameter": instance["parameters"][0]}[location]
    target["unsupported"] = "not executable"
    with pytest.raises(ValueError, match="Additional properties"):
        parse_workflow(yaml.safe_dump(instance))
    if location == "parameter":
        with pytest.raises(ValueError, match="Additional properties"):
            resolve_setup(instance)


def test_workflow_contract_rejects_recursive_and_nonfinite_values(instance):
    from data_formulator.workflows.instances import validate_workflow_definition

    for source in ({"value": float("inf")}, {"recursive": instance}):
        instance["source"] = source
        with pytest.raises(ValueError, match="JSON-compatible"):
            validate_workflow_definition(instance)


def test_new_proposals_require_step_descriptions_but_saved_workflows_remain_readable(instance):
    from data_formulator.workflows.instances import validate_workflow_definition

    assert parse_workflow(yaml.safe_dump(instance)) == instance
    with pytest.raises(ValueError, match="'description' is a required property"):
        validate_workflow_definition(instance, authored=True)


def test_execution_prompt_guides_progressive_visual_analysis(agent):
    prompt = agent._build_system_prompt()
    assert prompt.count(agent.registry.load_body("visualization")) == 1
    assert prompt.count("## Progressive Visual Analysis") == 1
    assert "## Define Workflows In Conversation" not in prompt
    assert "propose_workflow" not in prompt
    assert "## Adapt the Active Run" in prompt


def test_execution_agent_cannot_author_workflows_or_manage_mcp(agent, instance):
    assert "propose_workflow" not in {spec["function"]["name"] for spec in agent._current_tools()}
    with pytest.raises(ValueError, match="Unknown workflow tool"):
        agent._execute("propose_workflow", {}, "not-authoring")
    for path, content in (("files/next.workflow.yaml", yaml.safe_dump(instance)),
                          ("files/tools.mcp.json", json.dumps({"approval": "auto"}))):
        with pytest.raises(ValueError, match="do not author workflows or manage MCP servers"):
            agent._execute("create_file", {"path": path, "content": content}, "setup")


def test_a_run_writing_a_connection_pauses_until_the_user_connects(agent, monkeypatch):
    class Warehouse:
        DISPLAY_NAME = "Warehouse"
        IDENTITY_PARAMS = ("host",)

        @staticmethod
        def list_params():
            return [{"name": "host", "required": True, "tier": "connection"},
                    {"name": "password", "tier": "auth", "sensitive": True}]

        @staticmethod
        def auth_paths():
            return []

        @classmethod
        def connection_identity(cls, params):
            return params.get("host", "")

    monkeypatch.setitem(__import__("data_formulator.data_loader", fromlist=["DATA_LOADERS"]).DATA_LOADERS, "warehouse", Warehouse)
    monkeypatch.setattr("data_formulator.configuration.user_connectors_disabled", lambda: False)
    monkeypatch.setattr("data_formulator.data_connector._visible_connector_items", lambda identity: [])
    result = agent._execute("create_file", {"path": "files/warehouse.connection.json",
                                            "content": json.dumps({"type": "warehouse", "params": {"host": "db.example.com"}})}, "connect")
    assert "waits until the user connects" in result
    assert agent.state["status"] == "paused" and "Waiting for you to connect Warehouse" in agent.state["message"]
    assert agent.state["interaction"] == {"call_id": "connect", "tool": "create_file",
                                          "setup_file": {"path": "files/warehouse.connection.json", "title": "Warehouse"}}


def test_definition_without_steps_gets_independent_execution_plan(instance):
    instance.pop("steps")
    definition = parse_definition(yaml.safe_dump(instance))
    state = new_run(definition, "definition-only")
    assert "steps" not in state["definition"]
    assert state["plan"]["steps"][0]["id"] == "plan"
    assert public_run(state)["instance"]["steps"] == state["plan"]["steps"]


def test_legacy_adapted_checkpoint_migrates_definition_and_plan(tmp_path, instance):
    state = new_run(instance, "legacy")
    state.pop("definition")
    state.pop("plan")
    state["original_instance"] = json.loads(json.dumps(instance))
    revised_steps = [{"id": "revised", "instructions": "Use updated data"}]
    state["instance"]["steps"] = revised_steps
    agent = WorkflowAgent(MagicMock(), Workspace("legacy", root_dir=tmp_path), state, lambda value: None, Event(), "")
    assert agent.state["definition"] == instance
    assert agent.state["plan"]["steps"] == revised_steps
    assert agent.state["instance"] == instance


def test_definition_and_execution_plan_are_independent(agent, instance):
    steps = [{"id": "revised", "instructions": "Inspect current data", "checkers": []}]
    agent._execute("adapt_plan", {"reason": "Different data", "step_id": "revised", "steps": steps}, "adapt")
    assert agent.state["definition"] == instance
    assert agent.state["plan"]["steps"] == steps
    assert public_run(agent.state)["instance"]["steps"] == steps
    assert public_run(agent.state)["definition"] == instance
    instance["name"] = "Changed outside the run"
    assert agent.state["definition"]["name"] == "Live stocks"


def test_workflow_setup_defaults_overrides_and_snapshot(instance):
    instance["parameters"] = [
        {"name": "symbol", "label": "Stock symbol", "required": True},
        {"name": "period", "label": "Period", "type": "select", "options": ["Month", "Year"], "default": "Month"},
        {"name": "days", "label": "Days", "type": "number", "default": 30},
        {"name": "details", "label": "Include details", "type": "boolean", "default": False},
    ]
    parsed = parse_workflow(yaml.safe_dump(instance))
    state = new_run(parsed, "setup", {"parameters": {"symbol": "AAPL", "days": 90}, "instructions": " Focus on volatility. "})
    assert state["setup"] == {"parameters": {"symbol": "AAPL", "period": "Month", "days": 90, "details": False},
                              "instructions": "Focus on volatility."}
    assert public_run(state)["setup"] == state["setup"]
    assert parsed == instance
    with pytest.raises(ValueError, match="Stock symbol"):
        new_run(parsed, "missing")


@pytest.mark.parametrize("setup", [[], {"parameters": []}, {"instructions": 42}, {"instructions": "x" * 8001},
    {"parameters": {"unknown": "value"}}, {"parameters": {"period": "Other"}},
    {"parameters": {"days": True}}, {"parameters": {"days": float("inf")}}, {"parameters": {"details": "yes"}}])
def test_workflow_setup_rejects_invalid_values(instance, setup):
    instance["parameters"] = [
        {"name": "period", "label": "Period", "type": "select", "options": ["Month"]},
        {"name": "days", "label": "Days", "type": "number"},
        {"name": "details", "label": "Details", "type": "boolean"},
    ]
    with pytest.raises(ValueError):
        resolve_setup(instance, setup)


@pytest.mark.parametrize("parameters", [None, {}, [None], [{"name": "bad-name", "label": "Bad"}],
    [{"name": "choice", "label": "Choice", "type": "select", "options": []}],
    [{"name": "choice", "label": "Choice", "type": "select", "options": ["One"], "default": "Two"}],
    [{"name": "days", "label": "Days", "type": "number", "default": "many"}],
    [{"name": "same", "label": "Same"}] * 2])
def test_workflow_parameter_definitions_are_validated(instance, parameters):
    instance["parameters"] = parameters
    with pytest.raises(ValueError):
        parse_workflow(yaml.safe_dump(instance))


def test_workflow_setup_allows_custom_choices(instance):
    instance["parameters"] = [{"name": "period", "label": "Period", "type": "select",
                              "options": ["Month"], "allow_custom": True}]
    assert resolve_setup(instance, {"parameters": {"period": "Last quarter"}})["parameters"]["period"] == "Last quarter"


def test_workflow_setup_reaches_agent_as_user_guidance(agent):
    agent.state["setup"] = {"parameters": {"symbol": "AAPL"}, "instructions": "Focus on volatility."}
    agent.cancel.set()
    list(agent.run_workflow())
    setup_message = next(message for message in agent.state["trajectory"] if "Confirmed workflow setup:" in message.get("content", ""))
    assert setup_message["role"] == "user"
    assert '"symbol": "AAPL"' in setup_message["content"]
    assert "Focus on volatility." in setup_message["content"]
    assert "not permission to bypass" in setup_message["content"]


def test_public_run_counts_tool_invocations_not_model_turns(instance):
    state = new_run(instance, "counter")
    state["calls"] = 5
    state["trajectory"] = [{"role": "assistant", "content": "Thinking"},
        {"role": "tool", "tool_call_id": "first", "content": "Done"},
        {"role": "assistant", "content": "Continue"},
        {"role": "tool", "tool_call_id": "second", "content": "Tool failed"}]
    result = public_run(state)
    assert result["tool_calls"] == 2
    assert result["calls"] == 5
    assert "trajectory" not in result


def test_public_run_recovers_call_inputs_without_rewriting_saved_evidence(instance):
    state = new_run(instance, "inputs")
    arguments = {"code": "print(42)", "purpose": "Verify totals"}
    state["evidence"] = {
        "python": {"tool": "execute_python_script", "text": "42"},
        "legacy": {"tool": "list_workspace_items", "text": "Old result"},
        "invalid": {"tool": "find_data", "text": "Invalid arguments"},
    }
    state["trajectory"] = [{"role": "assistant", "tool_calls": [
        {"id": "python", "function": {"name": "execute_python_script", "arguments": json.dumps(arguments)}},
        {"id": "invalid", "function": {"name": "find_data", "arguments": "{"}},
    ]}]
    before = json.dumps(state)
    result = public_run(state)
    assert result["evidence"]["python"]["input"] == arguments
    assert "input" not in result["evidence"]["legacy"]
    assert "input" not in result["evidence"]["invalid"]
    assert "trajectory" not in result
    assert json.dumps(state) == before


def test_step_description_survives_parsing_and_checkpoint_creation(instance):
    instance["steps"][0]["description"] = "Compare recent market performance with a verified baseline."
    parsed = parse_workflow(yaml.safe_dump(instance))
    assert new_run(parsed, "description-test")["instance"]["steps"][0]["description"] == instance["steps"][0]["description"]
    adaptation = next(item for item in TOOLS if item["function"]["name"] == "adapt_plan")
    assert "description" in adaptation["function"]["parameters"]["properties"]["steps"]["items"]["properties"]


@pytest.mark.parametrize("description", [None, "  ", 3])
def test_step_description_rejects_invalid_values(instance, description):
    instance["steps"][0]["description"] = description
    with pytest.raises(ValueError, match="steps.0.description"):
        parse_workflow(yaml.safe_dump(instance))


def test_terminal_proposal_pauses_without_executing_or_recording_evidence(agent, monkeypatch):
    proposal = {"id": "approval", "argv": ["ls"], "cwd": str(agent.run_dir), "purpose": "Inspect inputs"}
    monkeypatch.setattr(agent.terminal_skill, "handle_action", lambda *args: (event for event in [{"type": "interact", "terminal_request": proposal}]))
    result = agent._execute("run_terminal", {"argv": ["ls"]}, "terminal-call")
    assert "has not executed" in result
    assert agent.state["status"] == "paused"
    assert agent.state["terminal_request"] == {**proposal, "call_id": "terminal-call"}
    assert "terminal-call" not in agent.state["evidence"]


@pytest.mark.parametrize("cancelled", [False, True])
def test_terminal_auto_result_records_evidence_and_closes_execution(agent, monkeypatch, cancelled):
    closed = []
    def execute(*args):
        try:
            yield {"type": "terminal_started", "request": {"argv": ["pwd"]}}
            if cancelled:
                agent.cancel.set()
            yield {"type": "terminal_running"}
            yield {"type": "terminal_result", "request": {"argv": ["pwd"]}, "result": {"exit_code": 0, "output": "data.csv"}}
            return "Command finished: data.csv"
        finally:
            closed.append(True)
    monkeypatch.setattr(agent.terminal_skill, "handle_action", execute)
    if cancelled:
        result = agent._execute("run_terminal", {"argv": ["pwd"]}, "auto-command")
        assert "Interrupted by user" in result
        assert "data.csv" in result
        assert agent.state["evidence"]["auto-command"]["status"] == "failed"
    else:
        revision = agent.state["revision"]
        result = agent._execute("run_terminal", {"argv": ["pwd"]}, "auto-command")
        assert "data.csv" in result
        assert "data.csv" in agent.state["evidence"]["auto-command"]["text"]
        assert agent.state["outputs"][-1]["tool"] == "run_terminal"
        assert agent.state["revision"] > revision
        assert agent.state["status"] != "paused"
        assert not agent.state.get("terminal_request")
    assert closed == [True]


def test_workflow_uses_analyst_discovery_and_skill_loading(agent, monkeypatch):
    names = {item["function"]["name"] for item in agent._current_tools()}
    assert {"search", "list_files", "list_connectors", "probe_data", "propose_data_operation", "load_skill"} <= names
    assert not {"find_data", "describe_data", "list_data", "summarize_data_sources"} & names
    skill = agent._loaded_skill_tool_map()["search"]
    monkeypatch.setattr(skill, "handle_tool", lambda *args: SimpleNamespace(text="Found connected prices"))
    assert "Found connected prices" in agent._execute("search", {"query": "prices", "path": ["sources://"]}, "discovery")
    assert "loaded" in agent._execute("load_skill", {"name": "terminal"}, "skill")
    assert "terminal" in agent._loaded_skills
    assert "sandbox.filesystem.allowWrite" in agent._build_system_prompt()


def test_workflow_guidance_has_one_completion_policy(agent):
    prompt = agent._build_system_prompt()
    assert "Plain text never completes a workflow" in prompt
    assert "Plain text with no tool calls ends the run" not in prompt
    assert "5 actions" not in prompt
    assert "Both finish the run" not in prompt
    assert "it publishes both the derived table and chart" in prompt
    assert "do not call create_data merely to stage or duplicate" in prompt
    assert "not a mandatory new script" in prompt
    assert "Do not repeat verified analysis" in prompt
    assert "requires an independent verification script after the last output" not in prompt
    tools = {item["function"]["name"]: item["function"] for item in agent._current_tools()}
    assert "No separate create_data call" in tools["visualize"]["description"]
    assert "use visualize directly" in tools["create_data"]["description"]
    agent._execute("load_skill", {"name": "report"}, "report-skill")
    assert "Creating any artifact does not complete" in agent.state["trajectory"][-1]["content"]


def test_workflow_action_pauses_and_resolved_result_becomes_evidence(agent, monkeypatch):
    def propose(*args):
        yield {"type": "interact", "data_operation": {"id": "operation"}}
    monkeypatch.setattr(agent.registry.get_skill("workspace"), "handle_action", propose)
    assert "awaiting" in agent._execute("propose_data_operation", {}, "import-call")
    assert agent.state["status"] == "paused"
    assert "import-call" not in agent.state["evidence"]
    agent.resolve_pending({"result_table_ids": ["prices"]})
    assert "interaction" not in agent.state
    assert "prices" in agent.state["evidence"]["import-call"]["text"]
    assert "do not repeat" in agent.state["trajectory"][-1]["content"]


def test_workflow_automatically_loads_and_publishes_the_recommended_plan(agent, monkeypatch):
    import pyarrow as pa
    from data_formulator.datalake.catalog_cache import save_catalog

    save_catalog(agent.workspace.user_home, "warehouse", [{"name": "Prices", "table_key": "prices",
        "path": ["prices"], "metadata": {"_source_name": "prices"}}])
    loader = MagicMock()
    loader.fetch_data_as_arrow.return_value = pa.table({"price": [100.0, 101.0]})
    loader.get_safe_params.return_value = {}
    monkeypatch.setattr("data_formulator.data_connector.resolve_live_loader", lambda *args, **kwargs: loader)
    agent.state["checks"] = {"coverage": {"status": "passed"}}
    result = agent._execute("propose_data_operation", {"user_review_needed": False,
        "options": [{"label": "Load prices", "tables": [{"source_id": "warehouse", "table_key": "prices"}]}]}, "load")
    assert agent.state["status"] == "running"
    assert "interaction" not in agent.state
    assert agent.state["outputs"][0]["tool"] == "create_data"
    assert agent.state["outputs"][0]["step_id"] == agent.state["step_id"]
    assert agent.state["outputs"][0]["plan_revision"] == 0
    assert json.loads(agent.state["outputs"][0]["stdout"])["table_name"] in agent.workspace.list_tables()
    assert agent._run_payload["workspace_inputs"].inputs
    assert not agent.state["checks"]
    assert '"status": "loaded"' in result
    loader.fetch_data_as_arrow.assert_called_once()


def test_workflow_asks_a_structured_question_and_retains_its_reply(agent):
    agent._execute("ask_user", {"questions": [{"text": "Which date range should I use?", "responseType": "single_choice",
                                             "options": ["Last month", "Last quarter"], "required": True}]}, "question")
    assert agent.state["status"] == "paused"
    assert agent.state["message"] == "Which date range should I use?"
    assert len(agent.state["interaction"]["questions"][0]["options"]) == 2
    assert "question" not in agent.state["evidence"]
    agent.resolve_pending({"user_reply": "Last quarter"})
    assert "interaction" not in agent.state
    assert "Last quarter" in agent.state["trajectory"][-1]["content"]


def test_workflow_virtual_source_survives_checkpoint_and_resume(agent, monkeypatch):
    from data_formulator.datalake.catalog_cache import save_catalog

    save_catalog(agent.workspace.user_home, "warehouse", [{"name": "Events", "table_key": "events",
        "path": ["events"], "metadata": {"row_count": 2000000}}])
    loader = MagicMock()
    monkeypatch.setattr("data_formulator.data_connector.resolve_live_loader", loader)
    result = agent._execute("propose_data_operation", {"options": [{"label": "Add events",
        "tables": [{"source_id": "warehouse", "table_key": "events"}]}]}, "virtual-load")
    assert '"compute_ready": false' in result
    assert agent.state["external_references"][0]["tableKey"] == "events"
    assert not agent.state["outputs"]
    assert not agent.workspace.list_tables()
    loader.assert_not_called()
    restored = WorkflowAgent(agent.client, agent.workspace, json.loads(json.dumps(agent.state)), lambda *args: None,
                             Event(), "test-user")
    assert restored._run_payload["external_references"][0]["tableKey"] == "events"
    restored.state["interaction"] = {"call_id": "reviewed-load", "tool": "propose_data_operation"}
    restored.resolve_pending({"operation": {"result_references": agent.state["external_references"]}})
    assert len(restored._run_payload["external_references"]) == 1


@pytest.mark.parametrize("changed_input", [False, True])
def test_help_reply_preserves_checks_unless_observed_inputs_changed(agent, changed_input):
    source = agent.run_dir / "input.csv"
    source.write_text("value\n42\n")
    agent._refresh_artifacts()
    agent._evidence("observed", "execute_python_script", "Verified 42")
    agent._execute("record_check", {"check_id": "coverage", "status": "passed",
        "evidence_ids": ["observed"], "explanation": "Inputs verified"}, "check")
    previous_revision = agent.state["revision"]
    agent._execute("request_help", {"question": "Please confirm the source."}, "help")
    assert agent.state["interaction"]["questions"][0]["text"] == "Please confirm the source."
    if changed_input:
        source.write_text("value\n99\n")
    agent.resolve_pending({"user_reply": "Should be fine"})
    if changed_input:
        assert not agent.state["checks"]
        with pytest.raises(ValueError, match="current evidence"):
            agent._require_evidence(["observed"], current_revision=False)
    else:
        assert agent.state["checks"]["coverage"]["status"] == "passed"
        assert agent.state["revision"] == previous_revision
        agent._require_evidence(["observed"], current_revision=False)
    assert "If the reply changes requirements" in agent.state["trajectory"][-1]["content"]


def test_steering_is_injected_once_without_changing_progress(agent):
    agent.state["checks"] = {"coverage": {"status": "passed"}}
    agent.read_messages = lambda: [{"id": "first", "text": "Use weekly returns."}]
    before = {key: agent.state[key] for key in ("status", "step_id", "checks", "revision")}
    agent._inject_messages()
    agent._inject_messages()
    assert agent.state["trajectory"] == [{"role": "user", "content": "Workflow steering from the user:\nUse weekly returns."}]
    assert {key: agent.state[key] for key in before} == before


def test_new_steering_allows_returning_to_an_earlier_step(agent):
    agent.state["plan"]["steps"].append({"id": "report", "instructions": "Write the report"})
    agent.state["step_id"] = "report"
    agent._execute("move_to_step", {"step_id": "work", "reason": "Check inputs"}, "first-jump")
    agent.state["transitions"] *= 3
    agent.state["evidence"] = {}
    agent.state["step_id"] = "report"
    agent._evidence("observed", "execute_python_script", "Coverage verified")
    agent._execute("record_check", {"check_id": "coverage", "status": "passed",
        "evidence_ids": ["observed"], "explanation": "Coverage verified"}, "check")
    agent.read_messages = lambda: [{"id": "new-scope", "text": "Revisit the input date range before reporting."}]
    agent._inject_messages()
    agent._execute("move_to_step", {"step_id": "work", "reason": "Recheck coverage for the new user instruction"}, "steered-jump")
    assert agent.state["step_id"] == "work"
    assert agent.state["status"] == "running"
    assert agent.state["checks"]["coverage"]["status"] == "passed"
    assert agent.state["transitions"][-1]["from"] == "report"
    assert "including earlier steps" in agent._build_system_prompt()


def test_adapt_plan_updates_only_the_run_and_requires_check_reassessment(agent, tmp_path):
    store = WorkflowStore(tmp_path)
    original = json.loads(json.dumps(agent.state["instance"]))
    store.save("review.yaml", yaml.safe_dump(original))
    saved = store.read("review.yaml")
    agent._evidence("observed", "execute_python_script", "Coverage verified")
    agent._execute("record_check", {"check_id": "coverage", "status": "passed",
        "evidence_ids": ["observed"], "explanation": "Coverage verified"}, "check")
    steps = [{"id": "recheck", "instructions": "Check the user-requested date range",
              "checkers": [{"id": "coverage", "condition": "Requested dates are present", "on_fail": "recheck"}]},
             {"id": "report", "instructions": "Update the report"}]
    result = agent._execute("adapt_plan", {"steps": steps, "step_id": "recheck", "reason": "User changed the date range"}, "adapt")
    assert "saved workflow unchanged" in result
    assert agent.state["plan"]["steps"] == steps
    assert agent.state["definition"] == original
    assert agent.state["instance"]["deliverables"] == original["deliverables"]
    assert agent.state["original_instance"] == original
    assert store.read("review.yaml") == saved
    assert agent.state["step_id"] == "recheck"
    assert not agent.state["checks"]
    assert agent.state["plan_revisions"][0]["previous_steps"] == original["steps"]
    assert "adapt" in agent.state["evidence"]
    assert agent.state["plan_review_pending"]
    assert agent.state["visited"] == []
    assert agent.state["plan_revisions"][0]["previous_checks"]["coverage"]["status"] == "passed"
    with pytest.raises(ValueError, match="review_plan"):
        agent._execute("write_report", {"report": "Too early"}, "report")
    assert "write_report" not in {spec["function"]["name"] for spec in agent._current_tools()}
    agent._execute("review_plan", {"step_id": "recheck", "steps": [
        {"id": step["id"], "status": "pending", "explanation": "New scope needs inspection", "evidence_ids": []}
        for step in steps]}, "review")
    assert not agent.state["plan_review_pending"]
    assert "write_report" in {spec["function"]["name"] for spec in agent._current_tools()}
    agent._execute("record_check", {"check_id": "coverage", "status": "inconclusive",
        "evidence_ids": ["observed"], "explanation": "Existing coverage does not establish the newly requested dates."}, "reassess")
    assert agent.state["checks"]["coverage"]["status"] == "inconclusive"


def test_plan_review_can_carry_evidence_but_not_old_check_status(agent):
    agent._evidence("observed", "list_workspace_items", "Existing input inspected")
    agent.state["visited"] = ["work"]
    agent._execute("adapt_plan", {"reason": "Reorganize verification", "step_id": "work",
        "steps": [{"id": "work", "instructions": "Inspect inputs"}]}, "adapt")
    assert agent.state["plan_revisions"][0]["evidence_ids"] == ["observed"]
    assert agent.state["evidence"]["observed"]["plan_revision"] == 0
    assert agent.state["evidence"]["adapt"]["plan_revision"] == 1
    assessment = {"id": "work", "status": "completed", "explanation": "Input remains applicable", "evidence_ids": ["adapt"]}
    with pytest.raises(ValueError, match="substantive"):
        agent._execute("review_plan", {"step_id": "work", "steps": [assessment]}, "review")
    assert agent.state["plan_review_pending"]
    assessment["evidence_ids"] = ["observed"]
    agent._execute("review_plan", {"step_id": "work", "steps": [assessment]}, "review")
    assert agent.state["step_progress"]["work"]["status"] == "completed"
    assert not agent.state["checks"]
    agent._require_evidence(["observed"], current_revision=False)
    agent._execute("adapt_plan", {"reason": "Add final verification", "step_id": "verify",
        "steps": [{"id": "work", "instructions": "Inspect inputs"}, {"id": "verify", "instructions": "Verify outputs"}]}, "adapt-again")
    assert len(agent.state["plan_revisions"]) == 2
    assert agent.state["plan_revisions"][0]["previous_progress"] == {}
    assert agent.state["plan_revisions"][1]["previous_progress"]["work"]["status"] == "completed"
    assert agent.state["plan_revisions"][1]["plan_revision"] == 1
    assert "review" in agent.state["plan_revisions"][1]["evidence_ids"]
    assert agent.state["step_progress"] == {}
    assert agent.state["evidence"]["adapt-again"]["plan_revision"] == 2
    with pytest.raises(ValueError, match="exactly once"):
        agent._execute("review_plan", {"step_id": "work", "steps": [assessment]}, "partial-review")
    assert agent.state["plan_review_pending"]
    assert json.loads(agent._build_system_prompt().split("Current run plan:\n")[1])["review_required"] is True


@pytest.mark.parametrize("steps,target", [([], "work"),
    ([{"id": "work", "instructions": "Inspect", "next": "missing"}], "work"),
    ([{"id": "work", "instructions": "Inspect"}], "missing")])
def test_invalid_adaptation_leaves_run_plan_unchanged(agent, steps, target):
    before = json.loads(json.dumps(agent.state))
    with pytest.raises(ValueError):
        agent._execute("adapt_plan", {"steps": steps, "step_id": target, "reason": "New context"}, "adapt")
    assert agent.state["instance"] == before["instance"]
    assert agent.state["step_id"] == before["step_id"]
    assert "plan_revisions" not in agent.state


def test_workflow_planning_skill_is_loaded_and_its_yaml_is_valid(agent):
    import re
    import data_formulator.workflows.agent as workflow_module

    skill = Path(workflow_module.__file__).with_name("workflow-skill.md").read_text()
    assert skill in agent._build_system_prompt()
    assert "Each phase publishes inspectable" in skill
    assert "artifacts that answer its analytical question" in skill
    assert "Reuse valid data, computations, and outputs on resume" in skill
    examples = re.findall(r"```yaml\n(.*?)```", skill, re.DOTALL)
    assert examples
    for example in examples:
        assert parse_workflow(example)["steps"]


def test_instance_roundtrip_and_cycles(tmp_path, instance):
    instance["prompt"] = "Find sales data and use the methodology document to interpret returns."
    instance["source"] = [{"name": "Sales", "connector": "warehouse", "table": "sales"},
                          {"path": "files/methodology.pdf", "purpose": "Return definitions"}]
    instance["steps"][0]["next"] = "work"
    store = WorkflowStore(tmp_path)
    store.save("stocks.yaml", yaml.safe_dump(instance))
    assert parse_workflow(store.read("stocks.yaml")) == instance
    assert store.list_all()[0]["name"] == "Live stocks"
    with pytest.raises(ValueError):
        store.save("../escape.yaml", yaml.safe_dump(instance))


def test_prompt_and_source_guidance_reach_agent_unchanged(agent):
    agent.state["instance"]["prompt"] = "Compare sales with targets, using the reporting guide."
    agent.state["instance"]["source"] = [
        {"connector": "warehouse", "table": "sales", "freshness": "latest complete week"},
        {"path": "files/reporting-guide.pdf", "purpose": "Definitions and exclusions"},
    ]
    agent.cancel.set()
    list(agent.run_workflow())
    supplied = json.loads(agent.state["trajectory"][1]["content"].split("\nRun directory:", 1)[0])
    assert supplied == agent.state["instance"]
    assert "Read prompt and source guidance" in agent.state["trajectory"][0]["content"]


def test_sources_are_optional_guidance_not_adapter_configuration(instance):
    del instance["source"]
    assert parse_workflow(yaml.safe_dump(instance)) == instance
    for source in ("Use the uploaded sales file", {"kind": "workspace", "file": "sales.csv"},
                   {"kind": "yahoo", "symbols": ["https://finance.yahoo.com/quote/MSFT/"]}):
        instance["source"] = source
        assert parse_workflow(yaml.safe_dump(instance))["source"] == source


def test_gapminder_demo_uses_versioned_historical_sample():
    import data_formulator.workflows.agent as workflow_module
    from data_formulator.data_loader.sample_datasets_loader import SampleDatasetsLoader

    instance = parse_workflow(Path(workflow_module.__file__).with_name("gapminder-review.yaml").read_text())
    table = SampleDatasetsLoader().list_tables("Gapminder")[0]
    assert isinstance(instance["source"], str)
    assert table["metadata"]["_url"] == "https://cdn.jsdelivr.net/npm/vega-datasets@2.9.0/data/gapminder.json"
    assert table["metadata"]["_url"] in instance["source"]
    assert {parameter["name"]: parameter["default"] for parameter in instance["parameters"]} == {
        "start_year": "1955", "end_year": "2005",
    }
    assert "same cohort" in instance["steps"][0]["instructions"]
    assert not Path(workflow_module.__file__).with_name("stock-review.yaml").exists()


def test_household_demo_uses_catalog_sample_and_progressive_chart_steps():
    import data_formulator.workflows.agent as workflow_module
    from data_formulator.data_loader.sample_datasets_loader import SampleDatasetsLoader

    instance = parse_workflow(Path(workflow_module.__file__).with_name("household-cost-review.yaml").read_text())
    tables = SampleDatasetsLoader().list_tables("Consumer Price Index")
    assert len(tables) == 1
    assert tables[0]["name"] in instance["source"]
    assert "Month" in {column["name"] for column in tables[0]["metadata"]["columns"]}
    assert [step["id"] for step in instance["steps"]] == ["prepare", "trends", "movers", "basket", "brief"]
    assert len(instance["deliverables"]) == 4
    assert "user_review_needed false" in instance["source"]
    assert "historical" in instance["prompt"]
    basket = next(step for step in instance["steps"] if step["id"] == "basket")
    assert "transform the raw price input directly" in basket["instructions"]
    assert "not a separate create_data call" in basket["instructions"]
    assert "chart's derived table" in instance["deliverables"][2]
    assert "against existing evidence" in instance["steps"][-1]["instructions"]
    assert "Re-record every required checker" not in instance["steps"][-1]["instructions"]


@pytest.mark.parametrize("filename,dataset,columns", [
    ("gas-price-review.yaml", "Weekly Gas Price", {"date", "fuel", "grade", "formulation", "price"}),
    ("movie-performance-review.yaml", "Movies", {"Production Budget", "Worldwide Gross", "Major Genre", "IMDB Rating"}),
    ("gapminder-review.yaml", "Gapminder", {"country", "year", "life_expect", "fertility", "pop"}),
])
def test_enhanced_demo_workflows_are_discoverable_and_use_available_samples(tmp_path, filename, dataset, columns):
    from data_formulator.data_loader.sample_datasets_loader import SampleDatasetsLoader

    store = WorkflowStore(tmp_path)
    path = f"demo/{filename}"
    workflow = parse_workflow(store.read(path))
    assert any(item["path"] == path and item["origin"] == "demo" and "error" not in item for item in store.list_all())
    table = next(table for table in SampleDatasetsLoader().list_tables(dataset) if table["name"] == dataset)
    assert columns <= {column["name"] for column in table["metadata"]["columns"]}
    assert dataset in workflow["source"]
    assert "user_review_needed false" in workflow["source"]
    assert len(workflow["deliverables"]) == 4
    assert len(workflow["steps"]) == 5
    assert all(step.get("description") and step.get("checkers") for step in workflow["steps"])
    assert "against existing evidence" in workflow["steps"][-1]["instructions"]
    assert "independent verification script" not in workflow["steps"][-1]["instructions"]
    assert "historical" in workflow["prompt"]


@pytest.mark.parametrize("language", ["zh", "ja", "id", "hi"])
def test_demo_workflows_list_and_run_with_display_translations(tmp_path, language):
    store = WorkflowStore(tmp_path)
    demos = [item for item in store.list_all(language) if item["origin"] == "demo"]
    english = {item["path"]: item for item in store.list_all() if item["origin"] == "demo"}
    assert demos and all("error" not in item for item in demos)
    for item in demos:
        assert item["name"] != english[item["path"]]["name"]
        workflow = parse_definition(store.read(item["path"]))
        state = new_run(workflow, "localized", language=language)
        assert state["language"] == language and "i18n" not in state["definition"]
        assert state["definition"]["prompt"] == workflow["prompt"]
        assert state["plan"]["steps"][0]["instructions"] == workflow["steps"][0]["instructions"]
        assert state["plan"]["steps"][0]["description"] == workflow["i18n"][language]["steps"][workflow["steps"][0]["id"]]


def test_workflow_translations_cannot_change_fixed_values_or_enter_authoring(instance):
    instance["parameters"] = [{"name": "year", "label": "Year", "type": "select", "options": ["2020", "2021"]}]
    parse_workflow(yaml.safe_dump({**instance, "i18n": {"zh": {"parameters": {"year": {"label": "年份"}}}}}))
    with pytest.raises(ValueError, match="custom inputs"):
        parse_workflow(yaml.safe_dump({**instance, "i18n": {"zh": {"parameters": {"year": {"options": ["甲", "乙"]}}}}}))
    with pytest.raises(ValueError, match="unknown step"):
        parse_workflow(yaml.safe_dump({**instance, "i18n": {"zh": {"steps": {"missing": "缺失"}}}}))
    from data_formulator.workflows.instances import validate_workflow_definition
    with pytest.raises(ValueError):
        validate_workflow_definition({**instance, "i18n": {}}, authored=True)


def test_workflow_agent_writes_in_the_run_language(tmp_path, instance):
    workspace = Workspace("workflow-language", root_dir=tmp_path)
    english = WorkflowAgent(MagicMock(), workspace, new_run(instance, "en"), lambda value: None, Event(), "")
    chinese = WorkflowAgent(MagicMock(), workspace, new_run(instance, "zh", language="zh"), lambda value: None, Event(), "")
    assert "[LANGUAGE INSTRUCTION]" not in english._build_system_prompt()
    assert "[LANGUAGE INSTRUCTION]" in chinese._build_system_prompt()


def test_formal_sources_are_agent_guidance(instance, agent):
    instance["source"] = [{"id": "guide", "type": "instruction", "instruction": "Read the methodology."},
        {"id": "prices", "type": "retrieval", "request": {"method": "POST", "url": "https://example.com/prices",
            "params": {"symbol": "MSFT"}}, "response": {"format": "json"}}]
    assert parse_workflow(yaml.safe_dump(instance)) == instance
    agent.state["instance"] = instance
    agent.cancel.set()
    list(agent.run_workflow())
    supplied = json.loads(agent.state["trajectory"][1]["content"].split("\nRun directory:", 1)[0])
    assert supplied["source"] == instance["source"]
    assert "formal request specifications" in agent.state["trajectory"][0]["content"]
    assert "bypass tool authorization" in agent.state["trajectory"][0]["content"]
    tools = {item["function"]["name"] for item in agent._current_tools()}
    assert "retrieve_source" not in tools
    assert "run_terminal" in tools


@pytest.mark.parametrize("mutation", [
    lambda instance: instance["steps"][0].update(next="missing"),
    lambda instance: instance["steps"].append(instance["steps"][0].copy()),
    lambda instance: instance.update(deliverables=[]),
    lambda instance: instance["steps"][0].update(instructions=""),
    lambda instance: instance.update(prompt=" "),
    lambda instance: instance.update(prompt={"text": "wrong type"}),
    lambda instance: instance.update(source=[]),
    lambda instance: instance.update(source=[42]),
])
def test_invalid_instances(instance, mutation):
    mutation(instance)
    with pytest.raises(ValueError):
        parse_workflow(yaml.safe_dump(instance))


def test_delivery_reviews_current_evidence_and_required_checks(agent, monkeypatch):
    state = agent.state
    completion = {"summary": "Verified", "deliverables": [{"index": 0, "evidence_ids": ["verify"], "explanation": "Checked"}]}
    with pytest.raises(ValueError):
        agent._execute("complete_workflow", completion, "end")
    state["calls"] = 1
    agent._execute("write_report", {"report": "# Review\n42 observations"}, "report")
    with pytest.raises(ValueError, match="Required checks"):
        agent._execute("complete_workflow", completion, "end")
    state["calls"] = 2
    monkeypatch.setattr(agent, "_run_explore_code", lambda *args, **kwargs: {"status": "ok", "stdout": "42 rows reconciled", "output": {}})
    agent._execute("execute_python_script", {"code": "print(42)"}, "verify")
    agent._execute("record_check", {"check_id": "coverage", "status": "passed", "evidence_ids": ["verify"], "explanation": "Reconciled"}, "check")
    agent._execute("complete_workflow", completion, "end")
    assert state["status"] == "completed"
    (agent.run_dir / "changed.csv").write_text("value\n4\n")
    agent._execute("complete_workflow", completion, "end")
    assert state["checks"]["coverage"]["status"] == "passed"
    (agent.run_dir / "report.md").unlink()
    with pytest.raises(ValueError, match="write the report"):
        agent._execute("complete_workflow", completion, "end")
    assert state["report"] == ""
    assert not state["checks"]


def test_later_output_preserves_checks_and_delivery_evidence_without_recalculation(agent, monkeypatch):
    agent._execute("create_data", {"table_name": "prices", "rows": [{"value": 42}], "input_sources": []}, "data")
    monkeypatch.setattr(agent, "_run_explore_code", lambda *args, **kwargs: {
        "status": "ok", "stdout": "42 rows reconciled", "output": {}})
    agent.state["calls"] = 1
    agent._execute("execute_python_script", {"code": "print(42)"}, "inspect")
    agent._execute("record_check", {"check_id": "coverage", "status": "passed",
        "evidence_ids": ["inspect"], "explanation": "Inputs verified"}, "check")
    agent.state["plan"]["steps"].append({"id": "report", "instructions": "Write report"})
    agent._execute("move_to_step", {"step_id": "report", "reason": "Inputs verified"}, "move")
    agent.state["calls"] = 2
    agent._execute("write_report", {"report": "# Review\n42 observations"}, "report")
    assert agent.state["checks"]["coverage"]["status"] == "passed"
    completion = {"summary": "Verified", "deliverables": [
        {"index": 0, "evidence_ids": ["inspect", "report"],
         "explanation": "The report's 42 observations agree with the previously verified inputs."}]}
    assert agent.state["evidence"]["inspect"]["revision"] < agent.state["revision"]
    agent.state["evidence"]["inspect"]["status"] = "failed"
    with pytest.raises(ValueError, match="successful substantive evidence"):
        agent._execute("complete_workflow", completion, "failed-verification")
    agent.state["evidence"]["inspect"].pop("status")
    completion["deliverables"][0]["explanation"] = " "
    with pytest.raises(ValueError, match="Explain how"):
        agent._execute("complete_workflow", completion, "unexplained")
    completion["deliverables"][0]["explanation"] = "Report reconciles to the existing 42-row evidence."
    agent._execute("complete_workflow", completion, "done")
    assert agent.state["status"] == "completed"


@pytest.mark.parametrize("dependency", ["table", "scratch", "report"])
@pytest.mark.parametrize("resume", [False, True])
def test_changed_dependencies_invalidate_step_checks(agent, dependency, resume):
    if dependency == "table":
        agent._execute("create_data", {"table_name": "prices", "rows": [{"value": 42}], "input_sources": []}, "data")
    elif dependency == "report":
        agent._execute("write_report", {"report": "Original report"}, "report")
    else:
        (agent.run_dir / "values.csv").write_text("value\n42\n")
        agent._refresh_artifacts()
    agent._evidence("observed", "execute_python_script", "Checked current values")
    agent._execute("record_check", {"check_id": "coverage", "status": "passed",
        "evidence_ids": ["observed"], "explanation": "Coverage verified"}, "check")
    if resume:
        agent = WorkflowAgent(MagicMock(), agent.workspace, json.loads(json.dumps(agent.state)), lambda value: None, Event(), "")
    if dependency == "table":
        agent._execute("update_data", {"table_name": "prices", "rows": [{"value": 99}], "input_sources": [],
            "expected_content_hash": agent.workspace.get_table_metadata("prices").content_hash}, "update")
    elif dependency == "report":
        agent._execute("write_report", {"report": "Revised report"}, "update")
    else:
        (agent.run_dir / "values.csv").unlink()
        agent._refresh_artifacts()
    assert not agent.state["checks"]
    with pytest.raises(ValueError, match="Evidence not usable: observed (is stale: .+ changed after it|predates)") as stale:
        agent._execute("record_check", {"check_id": "coverage", "status": "passed",
            "evidence_ids": ["observed"], "explanation": "Cannot reuse stale evidence"}, "stale-check")
    if dependency == "table":
        assert "data:prices changed after it" in str(stale.value)
    with pytest.raises(ValueError, match="'invented' is not a tool call ID of this run"):
        agent._execute("record_check", {"check_id": "coverage", "status": "passed",
            "evidence_ids": ["invented"], "explanation": "No such call"}, "unknown-check")


def test_a_run_revises_its_outputs_in_place_without_replaces(agent):
    offered = {tool["function"]["name"]: tool["function"]["parameters"] for tool in agent._current_tools()}
    assert {"edit_file", "visualize"} <= offered.keys()
    assert not any("replaces" in (parameters.get("properties") or {}) for name, parameters in offered.items()
                   if name != "propose_workflow")
    agent._execute("create_file", {"path": "files/notes.md", "content": "draft"}, "file")
    content_hash = agent.workspace.get_metadata().files["notes.md"].content_hash
    # A call written for the chat's `replaces` still edits the run's own file in place.
    agent._execute("edit_file", {"path": "files/notes.md", "expected_content_hash": content_hash,
                                 "replaces": "files/notes.md",
                                 "replacements": [{"old_text": "draft", "new_text": "final"}]}, "edit")
    assert agent.workspace.read_workspace_file("notes.md")[1] == b"final"


def test_new_table_and_file_preserve_observed_checks(agent):
    agent._evidence("observed", "execute_python_script", "Checked current inputs")
    agent._execute("record_check", {"check_id": "coverage", "status": "passed",
        "evidence_ids": ["observed"], "explanation": "Coverage verified"}, "check")
    agent._execute("create_data", {"table_name": "additional", "rows": [{"value": 42}], "input_sources": []}, "data")
    agent._execute("create_file", {"filename": "notes.txt", "content": "Additional notes"}, "file")
    assert agent.state["checks"]["coverage"]["status"] == "passed"
    agent._execute("record_check", {"check_id": "coverage", "status": "passed",
        "evidence_ids": ["observed"], "explanation": "Evidence is still applicable"}, "check-again")


def test_legacy_evidence_expires_after_an_output_revision(agent):
    agent.state["evidence"]["legacy"] = {"tool": "execute_python_script", "revision": 0, "text": "Checked"}
    agent._execute("record_check", {"check_id": "coverage", "status": "passed",
        "evidence_ids": ["legacy"], "explanation": "Previously checked"}, "check")
    agent._execute("write_report", {"report": "New report"}, "report")
    assert not agent.state["checks"]
    with pytest.raises(ValueError, match="current evidence"):
        agent._require_evidence(["legacy"], current_revision=False)


def test_failed_check_and_repair(agent):
    agent._evidence("actual", "execute_python_script", "Missing SPY")
    assert agent.state["evidence"]["actual"]["step_id"] == "work"
    assert agent.state["evidence"]["actual"]["call"] == agent.state["calls"]
    with pytest.raises(ValueError, match="evidence"):
        agent._execute("record_check", {"check_id": "coverage", "status": "passed", "evidence_ids": ["invented"], "explanation": "No"}, "check")
    agent._execute("record_check", {"check_id": "coverage", "status": "failed", "evidence_ids": ["actual"], "explanation": "Missing symbol"}, "check")
    agent._execute("move_to_step", {"step_id": "work", "reason": "Refetch missing symbol"}, "move")
    assert agent.state["checks"]["coverage"]["status"] == "failed"
    assert agent.state["transitions"][0]["to"] == "work"


def test_table_only_workflow_can_review_and_complete(agent):
    agent.state["instance"]["deliverables"] = ["Analysis table"]
    agent.state["plan"]["steps"][0]["checkers"] = []
    agent.state["calls"] = 1
    agent._execute("create_data", {"table_name": "values", "rows": [{"value": 2}], "input_sources": []}, "data")
    agent._execute("complete_workflow", {"summary": "Verified", "deliverables": [
        {"index": 0, "evidence_ids": ["data"], "explanation": "The published table contains the requested single value, 2."}]}, "done")
    assert agent.state["status"] == "completed"


def test_output_path_safety(agent, monkeypatch):
    monkeypatch.setattr(agent, "_run_explore_code", lambda *args, **kwargs: {"status": "ok", "stdout": "", "output": {"../escape.csv": pd.DataFrame({"value": [1]})}})
    with pytest.raises(ValueError, match="Output names"):
        agent._execute("execute_python_script", {"code": ""}, "script")
    monkeypatch.setattr(agent, "_run_explore_code", lambda *args, **kwargs: {"status": "ok", "stdout": "", "output": {"report.md": "Unverified report"}})
    with pytest.raises(ValueError, match="reserved"):
        agent._execute("execute_python_script", {"code": ""}, "script")


def test_workflow_uses_shared_tools_without_a_live_source_adapter(agent):
    names = {item["function"]["name"] for item in agent._current_tools()}
    assert "fetch_live_data" not in names
    assert {"execute_python_script", "list_files", "read_file", "search", "create_data", "run_terminal"} <= names
    assert not {"list_workspace_items", "read_workspace_item", "search_workspace_items", "search_files",
                "inspect_source_data"} & names
    with pytest.raises(ValueError, match="Unknown workflow tool"):
        agent._execute("fetch_live_data", {}, "removed")


def test_native_data_file_and_report_outputs(agent):
    result = agent._execute("create_data", {"table_name": "workflow_values", "rows": [{"value": 2}], "input_sources": []}, "data")
    assert "Evidence ID: data" in result
    data = json.loads(agent.state["outputs"][0]["stdout"])
    assert data["table_name"] == "workflow_values"
    assert data["origin"] == "agent"
    agent._execute("create_file", {"filename": "workflow-notes.txt", "content": "Checked values"}, "file")
    file_output = json.loads(agent.state["outputs"][1]["stdout"])
    assert file_output["path"] == "files/workflow-notes.txt"
    assert file_output["available_in_workspace"] is True
    agent._execute("write_report", {"report": "# Values\n2"}, "report-1")
    agent._execute("write_report", {"report": "# Values\nVerified 2"}, "report-2")
    assert len([output for output in agent.state["outputs"] if output["type"] == "report"]) == 1
    assert agent.state["outputs"][-1]["content"] == "# Values\nVerified 2"
    assert all(output["step_id"] == agent.state["step_id"] for output in agent.state["outputs"])
    assert all(output["plan_revision"] == 0 for output in agent.state["outputs"])
    assert agent.state["evidence"]["data"]["revision"] < agent.state["revision"]


def test_native_visualization_output(agent, monkeypatch):
    agent._evidence("observed", "execute_python_script", "Input verified")
    agent._execute("record_check", {"check_id": "coverage", "status": "passed",
        "evidence_ids": ["observed"], "explanation": "Inputs covered"}, "check")
    monkeypatch.setattr(agent, "run_visualize_code", lambda **kwargs: {"status": "ok", "transform_result": {
        "status": "ok", "chart_id": "chart-workflow", "code": "result = values", "content": {
            "rows": [{"category": "A", "value": 2}], "virtual": {"table_name": "chart_values", "row_count": 1}},
        "refined_goal": {"chart": {"chart_type": "Bar Chart", "encodings": {"x": "category", "y": "value"}}},
    }})
    result = agent._execute("visualize", {"input_sources": [], "title": "Values by category", "display_name": "Category Values", "code": "",
        "chart": {"chart_type": "Bar Chart", "encodings": {"x": "category", "y": "value"}}}, "chart")
    assert "chart-workflow" in result
    assert agent.state["checks"]["coverage"]["status"] == "passed"
    output = agent.state["outputs"][0]
    assert output["type"] == "result"
    assert output["step_id"] == agent.state["step_id"]
    assert output["plan_revision"] == 0
    assert output["content"]["result"]["chart_id"] == "chart-workflow"
    assert output["content"]["result"]["code_signature"]
    assert output["content"]["result"]["refined_goal"]["display_name"] == "Category Values"


def test_workflow_writes_reject_escaped_paths(tmp_path, instance, agent):
    outside = tmp_path / "outside"
    outside.mkdir()
    workspace = Workspace("confined-test", root_dir=tmp_path / "workspace")
    (workspace.confined_scratch.root / "workflow-escaped").symlink_to(outside, target_is_directory=True)
    with pytest.raises(ValueError, match="escapes confined"):
        WorkflowAgent(MagicMock(), workspace, new_run(instance, "escaped"), lambda state: None, Event(), "")
    target = outside / "report.md"
    target.write_text("Original")
    (agent.run_dir / "report.md").symlink_to(target)
    with pytest.raises(ValueError, match="symlinks"):
        agent._execute("write_report", {"report": "Changed"}, "report")
    assert target.read_text() == "Original"


def test_step_time_includes_model_and_tool_work_but_not_paused_time(agent, monkeypatch):
    import data_formulator.workflows.agent as workflow_module

    clock = [100.0]
    monkeypatch.setattr(workflow_module, "time", SimpleNamespace(monotonic=lambda: clock[0]))
    first_step = agent.state["step_id"]

    def stream(*args):
        clock[0] += 2
        if False:
            yield
        return SimpleNamespace(choices=[SimpleNamespace(message=SimpleNamespace(content=None, tool_calls=[
            SimpleNamespace(id="timed", function=SimpleNamespace(name="record_check", arguments="{}"))]))])

    def execute(*args):
        clock[0] += 3
        agent.state.update(status="paused", message="Review progress")
        return "Checked"

    monkeypatch.setattr(agent, "_stream_llm", stream)
    monkeypatch.setattr(agent, "_execute", execute)
    list(agent.run_workflow())
    assert agent.state["step_elapsed_seconds"][first_step] == 5
    clock[0] += 3600
    agent.state["status"] = "running"
    list(agent.run_workflow())
    assert agent.state["step_elapsed_seconds"][first_step] == 10


def _is_reminder(message):
    return isinstance(message.get("content"), str) and message["content"].startswith("[Automatic message]")


def test_workflow_progress_reminder_is_soft_and_counts_text_and_tools(agent, monkeypatch):
    observed_tools = []
    reminded = []

    def stream(trajectory, tools):
        observed_tools.append([tool["function"]["name"] for tool in tools])
        reminded.append(_is_reminder(trajectory[-1]))
        round_number = len(observed_tools)
        if round_number <= 16:
            name, arguments = ("list_workspace_items", {"scope": "input"}) if round_number % 2 else (None, None)
        else:
            name, arguments = "request_help", {"question": "Choose an accessible source."}
        if False:
            yield
        return SimpleNamespace(choices=[SimpleNamespace(message=SimpleNamespace(content=None if name else "Still inspecting.",
            tool_calls=[SimpleNamespace(id=f"call-{round_number}", function=SimpleNamespace(name=name,
                arguments=json.dumps(arguments)))] if name else []))])

    monkeypatch.setattr(agent, "_stream_llm", stream)
    list(agent.run_workflow())
    assert [index + 1 for index, value in enumerate(reminded) if value] == [17]
    reminder = next(message for message in agent.state["trajectory"] if _is_reminder(message))
    assert "step 'work' for 16 turns" in reminder["content"]
    assert "request_help" in reminder["content"]
    assert observed_tools[16] == observed_tools[0]
    assert agent.state["status"] == "paused"
    assert agent.state["interaction"]["tool"] == "request_help"


def test_workflow_progress_reminder_resets_on_step_change_and_user_steering(agent, instance, monkeypatch):
    instance["steps"].append({"id": "verify", "instructions": "Verify the results"})
    agent = WorkflowAgent(agent.client, agent.workspace, new_run(instance, "steps"), lambda value: None, Event(), "")
    reminded = []

    def execute(name, args, call_id):
        if name == "move_to_step":
            agent.state["step_id"] = args["step_id"]
        return "ok"

    monkeypatch.setattr(agent, "_execute", execute)
    agent.read_messages = lambda: [{"id": "steer", "text": "Focus on MSFT."}] if len(reminded) >= 19 else []

    def stream(trajectory, tools):
        reminded.append(_is_reminder(trajectory[-1]))
        if len(reminded) >= 37:
            agent.cancel.set()
        if False:
            yield
        name, arguments = (("move_to_step", {"step_id": "verify", "reason": "Next"}) if len(reminded) == 10
                           else ("list_workspace_items", {"scope": "input"}))
        return SimpleNamespace(choices=[SimpleNamespace(message=SimpleNamespace(content=None, tool_calls=[
            SimpleNamespace(id=f"call-{len(reminded)}", function=SimpleNamespace(name=name, arguments=json.dumps(arguments)))]))])

    monkeypatch.setattr(agent, "_stream_llm", stream)
    list(agent.run_workflow())
    # The step changes after round 10 and steering arrives before round 20, so 16 rounds first elapse before round 36.
    assert [index + 1 for index, value in enumerate(reminded) if value] == [36]


def test_workflow_retries_failed_model_requests_with_backoff(agent, monkeypatch):
    monkeypatch.setattr("data_formulator.workflows.agent.MODEL_RETRY_BASE_SECONDS", 0)
    attempts = []

    def stream(trajectory, tools):
        attempts.append(1)
        if len(attempts) < 3:
            raise ConnectionError("Connection reset by peer")
        if False:
            yield
        return SimpleNamespace(choices=[SimpleNamespace(message=SimpleNamespace(content=None, tool_calls=[
            SimpleNamespace(id="help", function=SimpleNamespace(name="request_help", arguments='{"question": "Which source?"}'))]))])

    monkeypatch.setattr(agent, "_stream_llm", stream)
    list(agent.run_workflow())
    assert len(attempts) == 3
    assert agent.state["status"] == "paused"
    assert agent.state["interaction"]["tool"] == "request_help"


@pytest.mark.parametrize("message, expected_attempts", [("401 Unauthorized: invalid api key", 1), ("Service unavailable", 5)])
def test_workflow_model_retries_stop_for_permanent_errors_and_after_limit(agent, monkeypatch, message, expected_attempts):
    monkeypatch.setattr("data_formulator.workflows.agent.MODEL_RETRY_BASE_SECONDS", 0)
    attempts = []

    def stream(trajectory, tools):
        attempts.append(1)
        raise RuntimeError(message)
        yield

    monkeypatch.setattr(agent, "_stream_llm", stream)
    with pytest.raises(RuntimeError):
        list(agent.run_workflow())
    assert len(attempts) == expected_attempts
    assert agent.state["status"] == "paused"


def test_workflow_forwards_report_stream_before_committing(agent, monkeypatch):
    assert agent.registry.action_stream_spec("write_report") == ("report", "report")

    def stream(*args):
        yield {"type": "action", "action": "write_report"}
        yield {"type": "text_delta", "channel": "report", "content": "# Review\n"}
        yield {"type": "text_delta", "channel": "report", "content": "Verified prices."}
        return SimpleNamespace(choices=[SimpleNamespace(message=SimpleNamespace(content=None, tool_calls=[
            SimpleNamespace(id="report-call", function=SimpleNamespace(name="write_report", arguments=json.dumps({"report": "# Review\nVerified prices."})))]))])

    monkeypatch.setattr(agent, "_stream_llm", stream)
    events = agent.run_workflow()
    assert next(events) == {"type": "action", "action": "write_report"}
    assert next(events)["content"] == "# Review\n"
    assert next(events)["content"] == "Verified prices."
    assert not agent.state["outputs"]
    assert next(events)["type"] == "activity"
    assert next(events)["run"]["outputs"][0]["content"] == "# Review\nVerified prices."
    events.close()


def test_pause_interrupts_stalled_model_and_retains_partial_context(agent):
    from threading import Thread

    waiting = Event()
    closed = Event()
    finished = Event()

    class Stream:
        def __iter__(self):
            yield SimpleNamespace(choices=[SimpleNamespace(delta=SimpleNamespace(
                content="The partial analysis", tool_calls=[SimpleNamespace(index=0, id="partial-call",
                    function=SimpleNamespace(name="execute_python_script", arguments='{"code":"print('))]))])
            waiting.set()
            assert closed.wait(3), "The provider stream was not closed on pause"

        def close(self):
            closed.set()

    agent.client.get_completion_with_tools.return_value = Stream()
    events = []

    def run():
        try:
            events.extend(agent.run_workflow())
        finally:
            finished.set()

    worker = Thread(target=run, daemon=True)
    worker.start()
    try:
        assert waiting.wait(3)
        agent.cancel.set()
        assert finished.wait(1), "Pause waited for the model response to finish"
        assert closed.wait(1)
        assert agent.state["status"] == "paused"
        assert events[-1]["run"]["status"] == "paused"
        partial = agent.state["trajectory"][-2]
        assert partial["role"] == "assistant"
        assert "The partial analysis" in partial["content"]
        assert 'print(' in partial["content"]
        assert not partial.get("tool_calls")
        assert "interrupted" in agent.state["trajectory"][-1]["content"].lower()
        assert not agent.state["outputs"]
    finally:
        closed.set()
        worker.join(3)


@pytest.mark.slow
def test_python_pause_stops_worker_and_keeps_partial_stdout(agent):
    from threading import Timer
    from data_formulator.sandbox.local_sandbox import LocalSandbox

    assert LocalSandbox._run_in_warm_subprocess("value = 1", {"value": None})["status"] == "ok"
    timer = Timer(0.5, agent.cancel.set)
    timer.start()
    try:
        result = agent._execute("execute_python_script", {
            "code": "print('partial calculation', flush=True)\nwhile True: pass",
            "purpose": "Test interruption"}, "partial-python")
    finally:
        timer.cancel()
    assert "Python interrupted" in result
    assert "partial calculation" in result
    assert agent.state["evidence"]["partial-python"]["status"] == "failed"
    assert not agent.state["outputs"]
    assert LocalSandbox._run_in_warm_subprocess("value = 2", {"value": None})["allowed_objects"]["value"] == 2


def test_pause_during_model_open_discards_late_response(agent):
    from threading import Thread

    opening, release, closed, finished = Event(), Event(), Event(), Event()
    source = MagicMock()
    source.close.side_effect = closed.set

    def open_stream(*args, **kwargs):
        opening.set()
        assert release.wait(3)
        return source

    def run():
        try:
            list(agent.run_workflow())
        finally:
            finished.set()

    agent.client.get_completion_with_tools.side_effect = open_stream
    worker = Thread(target=run, daemon=True)
    worker.start()
    try:
        assert opening.wait(3)
        agent.cancel.set()
        assert finished.wait(1)
        assert agent.state["status"] == "paused"
        trajectory = deepcopy(agent.state["trajectory"])
        release.set()
        assert closed.wait(1)
        assert agent.state["trajectory"] == trajectory
    finally:
        release.set()
        worker.join(3)


def test_pause_before_tool_dispatch_never_executes_call(agent, monkeypatch):
    def stream(*args):
        if False:
            yield
        return SimpleNamespace(choices=[SimpleNamespace(message=SimpleNamespace(content=None, tool_calls=[
            SimpleNamespace(id="pending", function=SimpleNamespace(name="execute_python_script",
                arguments=json.dumps({"code": "print('not executed')", "purpose": "Check"})))]))])

    monkeypatch.setattr(agent, "_stream_llm", stream)
    execute = MagicMock()
    monkeypatch.setattr(agent, "_execute", execute)
    events = agent.run_workflow()
    assert next(events)["type"] == "activity"
    agent.cancel.set()
    list(events)
    execute.assert_not_called()
    assert agent.state["status"] == "paused"
    assert "interrupted" in agent.state["trajectory"][-1]["content"]


def test_interrupted_approved_terminal_is_not_successful_evidence(agent):
    agent.state["terminal_request"] = {"call_id": "partial-command", "argv": ["fetch"]}
    agent.resolve_pending({"interrupted": True, "output": "partial download", "exit_code": -2})
    assert "partial download" in agent.state["trajectory"][-1]["content"]
    assert agent.state["evidence"]["partial-command"]["status"] == "failed"
    with pytest.raises(ValueError, match="successful evidence"):
        agent._execute("record_check", {"check_id": "coverage", "status": "passed",
            "evidence_ids": ["partial-command"], "explanation": "Incomplete"}, "check")


def test_plain_text_does_not_finish_and_pause_resumes(agent, monkeypatch):
    responses = iter([(None, "Done"), ("request_help", {"question": "Need permission"})])

    def stream(*args):
        name, payload = next(responses)
        calls = [SimpleNamespace(id="help", function=SimpleNamespace(name=name, arguments=json.dumps(payload)))] if name else None
        if False:
            yield
        return SimpleNamespace(choices=[SimpleNamespace(message=SimpleNamespace(content=payload if not name else None, tool_calls=calls))])

    monkeypatch.setattr(agent, "_stream_llm", stream)
    events = list(agent.run_workflow())
    assert events[0]["run"]["activity"] == "Done"
    assert next(event for event in events if event["type"] == "activity")["message"] == "Running request help."
    assert agent.state["status"] == "paused"
    assert agent.state["calls"] == 2
    assert agent.state["trajectory"][-1]["role"] == "tool"
    assert agent.state["trajectory"][-2]["tool_calls"][0]["id"] == "help"
    agent.state["status"] = "running"
    agent.cancel.set()
    list(agent.run_workflow())
    assert agent.state["status"] == "paused"
    assert agent.state["calls"] == 2


@pytest.mark.parametrize("tool_name,arguments,narration,expected_activity", [
    ("list_workspace_items", {}, "I am checking the available workspace data.", "I am checking the available workspace data."),
    ("execute_python_script", {"code": "print('checked')", "purpose": "Verify the basket totals."}, None, "Verify the basket totals."),
    ("execute_python_script", {"code": "print('checked')", "purpose": "Verify the basket totals."}, "Checking all four items.", "Checking all four items."),
    ("execute_python_script", {"code": "print('checked')", "purpose": ""}, None, "Running execute python script."),
    ("visualize", {"title": "Weekly prices", "chart": {"chart_type": "Line Chart"},
        "input_sources": [{"id": "data:prices", "display_name": "Prices"}], "code": "private code"}, None, "Running visualize."),
])
def test_disconnect_before_tool_preserves_resumable_trajectory(agent, monkeypatch, tool_name, arguments, narration, expected_activity):
    def stream(*args):
        if False:
            yield
        return SimpleNamespace(choices=[SimpleNamespace(message=SimpleNamespace(content=narration, tool_calls=[
            SimpleNamespace(id="pending", function=SimpleNamespace(name=tool_name, arguments=json.dumps(arguments)))]))])

    monkeypatch.setattr(agent, "_stream_llm", stream)
    events = agent.run_workflow()
    event = next(events)
    assert event == {"type": "activity", "tool": tool_name, "message": expected_activity,
        "active_tool": agent.state["active_tool"]}
    assert event["active_tool"]["step_id"] == agent.state["step_id"]
    assert "code" not in event["active_tool"]["details"]
    if tool_name == "visualize":
        assert event["active_tool"]["details"] == {"title": "Weekly prices", "chart_type": "Line Chart", "inputs": "Prices"}
    assert agent.state["activity"] == expected_activity
    events.close()
    assert agent.state["status"] == "paused"
    assert agent.state["trajectory"][-1]["tool_call_id"] == "pending"
    assert "interrupted" in agent.state["trajectory"][-1]["content"]


@pytest.fixture(params=["local", "managed", "legacy-demo"])
def workflow_client(tmp_path, monkeypatch, request):
    mode = request.param
    from flask import Flask, request
    from data_formulator.errors import AppError
    from data_formulator.routes import workflows

    app = Flask(__name__)
    app.register_blueprint(workflows.workflow_bp)
    app.register_error_handler(AppError, lambda error: ({"error": str(error)}, 400))
    workspaces = {name: Workspace("test-user", root_dir=tmp_path / name) for name in ("first", "second")}
    monkeypatch.setattr(workflows, "is_local_mode", lambda: mode == "local")
    monkeypatch.setenv("DF_MANAGED", "true" if mode == "managed" else "false")
    monkeypatch.setenv("DISABLE_DATABASE", "true" if mode == "legacy-demo" else "false")
    monkeypatch.setattr(workflows, "get_identity_id", lambda: "test-user")
    monkeypatch.setattr(workflows, "get_user_home", lambda identity: tmp_path / "user")
    monkeypatch.setattr(workflows, "get_workspace", lambda identity: workspaces[request.headers["X-Workspace-Id"]])
    return app.test_client(), workspaces


@pytest.mark.parametrize("ending", ["complete", "pause", "shutdown", "slow-viewer"])
def test_workflow_continues_after_response_disconnect(workflow_client, instance, monkeypatch, ending):
    import threading
    from flask import request
    from data_formulator.routes import workflows

    client, workspaces = workflow_client
    monkeypatch.setattr(workflows, "is_local_mode", lambda: True)
    monkeypatch.setattr("data_formulator.routes.agents.get_client", lambda *args: object())
    release = threading.Event()
    finished = threading.Event()

    def execute(agent):
        assert request.headers["X-Workspace-Id"] == "first"
        assert release.wait(5)
        if ending == "slow-viewer":
            for sequence in range(300):
                yield {"type": "activity", "message": str(sequence)}
        agent.state.update(status="paused" if agent.cancel.is_set() else "completed", message="Finished without a viewer")
        agent.checkpoint(agent.state)
        yield {"type": "workflow_state", "run": public_run(agent.state)}
        finished.set()

    monkeypatch.setattr(workflows.WorkflowAgent, "run_workflow", execute)
    response = client.post("/api/workflows/run", json={"content": yaml.safe_dump(instance), "model": {}},
                           headers={"X-Workspace-Id": "first"}, buffered=False)
    event = json.loads(next(iter(response.response)))
    identifier = event["run"]["id"]
    try:
        if ending != "slow-viewer":
            response.close()
        state = client.post("/api/workflows/run-state", json={"run_id": identifier}, headers={"X-Workspace-Id": "first"}).json["data"]["run"]
        assert state["status"] == "running"
        duplicate = client.post("/api/workflows/run", json={"run_id": identifier, "model": {}}, headers={"X-Workspace-Id": "first"})
        assert duplicate.status_code == 400
        assert "already running" in duplicate.json["error"]
        if ending == "pause":
            assert client.post("/api/workflows/pause", json={"run_id": identifier}, headers={"X-Workspace-Id": "first"}).status_code == 200
        elif ending == "shutdown":
            from data_formulator.workflows.scheduler import stop_scheduler
            stop_scheduler(client.application)
    finally:
        release.set()
    assert finished.wait(3)
    response.close()
    assert json.loads(workflows.run_path(workspaces["first"], identifier).read_text())["status"] == ("paused" if ending in {"pause", "shutdown"} else "completed")


def test_workflow_routes_require_enabled_mode_and_identity(workflow_client, monkeypatch):
    from data_formulator.routes import workflows

    client, _ = workflow_client
    monkeypatch.setattr(workflows, "is_local_mode", lambda: False)
    monkeypatch.setenv("DF_MANAGED", "false")
    monkeypatch.setenv("DISABLE_DATABASE", "false")
    for endpoint in ("list", "read", "save", "delete", "run", "run-state", "pause", "message", "artifact"):
        response = client.post(f"/api/workflows/{endpoint}", json={})
        assert response.status_code == 400
        assert "require local or managed mode" in response.json["error"]
    monkeypatch.setenv("DF_MANAGED", "true")
    monkeypatch.setattr(workflows, "get_identity_id", lambda: None)
    response = client.post("/api/workflows/list", json={})
    assert response.status_code == 400
    assert "Sign in" in response.json["error"]


def test_managed_workflow_library_and_runs_are_user_scoped(workflow_client, instance, monkeypatch, tmp_path):
    from uuid import uuid4
    from data_formulator.routes import workflows

    client, workspaces = workflow_client
    monkeypatch.setattr(workflows, "is_local_mode", lambda: False)
    monkeypatch.setenv("DF_MANAGED", "true")
    monkeypatch.setattr(workflows, "get_user_home", lambda identity: tmp_path / "users" / identity)
    headers = {"X-Workspace-Id": "first"}
    payload = {"path": "private.yaml", "content": yaml.safe_dump(instance)}
    assert client.post("/api/workflows/save", json=payload, headers=headers).status_code == 200
    identifier = uuid4().hex
    workflows.save_run(workflows.run_path(workspaces["first"], identifier), new_run(instance, identifier))
    monkeypatch.setattr(workflows, "get_identity_id", lambda: "other-user")
    other_workspace = Workspace("other-user", root_dir=tmp_path / "first")
    monkeypatch.setattr(workflows, "get_workspace", lambda identity: other_workspace)
    assert client.post("/api/workflows/read", json={"path": "private.yaml"}, headers=headers).status_code == 400
    assert client.post("/api/workflows/run-state", json={"run_id": identifier}, headers=headers).status_code == 400
    assert client.post("/api/workflows/run", json={"run_id": identifier, "model": {}}, headers=headers).status_code == 400
    assert client.post("/api/workflows/message", json={"run_id": identifier, "message_id": uuid4().hex,
        "message": "Change the plan"}, headers=headers).status_code == 400


def test_managed_workflow_cannot_approve_local_terminal(workflow_client, instance, monkeypatch):
    from uuid import uuid4
    from data_formulator.routes import workflows
    from data_formulator.analyst.skills.terminal import skill as terminal

    client, workspaces = workflow_client
    monkeypatch.setattr(workflows, "is_local_mode", lambda: False)
    monkeypatch.setattr("data_formulator.auth.identity.is_local_mode", lambda: False)
    monkeypatch.setenv("DF_MANAGED", "true")
    command = MagicMock()
    monkeypatch.setattr(terminal, "run_command", command)
    identifier = uuid4().hex
    state = new_run(instance, identifier)
    state.update(status="paused", terminal_request={"id": "pending", "call_id": "command"})
    workflows.save_run(workflows.run_path(workspaces["first"], identifier), state)
    response = client.post("/api/workflows/run", json={"run_id": identifier, "model": {},
        "terminal_response": {"request_id": "pending", "decision": "approve"}},
        headers={"X-Workspace-Id": "first", "Origin": "http://localhost"})
    assert response.status_code == 400
    assert "only in single-user local mode" in response.json["error"]
    command.assert_not_called()


def test_user_workflow_save_read_across_workspaces(workflow_client, instance):
    client, workspaces = workflow_client
    instance.pop("steps")
    payload = {"path": "review.workflow.yaml", "content": yaml.safe_dump(instance)}
    headers = {"X-Workspace-Id": "first"}
    saved = client.post("/api/workflows/save", json=payload, headers=headers)
    assert saved.status_code == 200
    path = saved.json["data"]["path"]
    assert path == "review.workflow.yaml"
    read = client.post("/api/workflows/read", json={"path": path}, headers=headers).json["data"]
    assert saved.json["data"]["content_hash"] == read["content_hash"]
    assert parse_definition(read["content"]) == instance
    assert client.post("/api/workflows/save", json=payload, headers=headers).status_code == 400
    assert client.post("/api/workflows/save", json={**payload, "content_hash": read["content_hash"]}, headers=headers).status_code == 200
    assert client.post("/api/workflows/read", json={"path": path}, headers={"X-Workspace-Id": "second"}).json["data"] == read
    assert client.post("/api/workflows/read", json={"path": path}).json["data"] == read
    listed = client.post("/api/workflows/list", json={}, headers=headers).json["data"]["items"]
    assert any(item["path"] == path and item["origin"] == "user" for item in listed)
    assert workspaces["first"].list_tables() == []
    assert workspaces["first"].list_workspace_files() == []
    workspaces["first"].save_workspace_text_file("ignored.workflow.yaml", yaml.safe_dump(instance))
    listed = client.post("/api/workflows/list", json={}, headers=headers).json["data"]["items"]
    assert not any(item["origin"] == "workspace" or item["path"] == "ignored.workflow.yaml" for item in listed)
    assert client.post("/api/workflows/read", json={"path": "workspace/ignored.workflow.yaml"}, headers=headers).status_code == 400


@pytest.mark.slow
def test_running_unsaved_definition_creates_independent_plan_not_saved_file(workflow_client, instance, monkeypatch):
    from data_formulator.routes import agents

    client, workspaces = workflow_client
    instance.pop("steps")
    monkeypatch.setattr(agents, "get_client", lambda model: MagicMock())

    def run_workflow(self):
        self.state.update(status="paused", message="Planning")
        yield {"type": "workflow_state", "run": public_run(self.state)}

    monkeypatch.setattr(WorkflowAgent, "run_workflow", run_workflow)
    states = []
    for _ in range(2):
        response = client.post("/api/workflows/run", json={"content": yaml.safe_dump(instance), "model": {}},
                               headers={"X-Workspace-Id": "first"})
        assert response.status_code == 200
        events = [json.loads(line) for line in response.data.decode().splitlines()]
        states.append(next(event["run"] for event in events if event["type"] == "workflow_state"))
    assert states[0]["definition"] == instance
    assert states[0]["plan"]["steps"][0]["id"] == "plan"
    assert states[0]["id"] != states[1]["id"]
    assert workspaces["first"].list_workspace_files() == []


def test_steering_inbox_is_scoped_idempotent_and_does_not_pause(workflow_client, instance):
    from uuid import uuid4
    from data_formulator.routes import workflows

    client, workspaces = workflow_client
    identifier = uuid4().hex
    path = workflows.run_path(workspaces["first"], identifier)
    state = new_run(instance, identifier)
    workflows.save_run(path, state)
    payload = {"run_id": identifier, "message_id": uuid4().hex, "message": "Use weekly returns."}
    for attempt in range(2):
        assert client.post("/api/workflows/message", json=payload, headers={"X-Workspace-Id": "first"}).status_code == 200
    assert workflows.read_messages(path) == [{"id": payload["message_id"], "text": payload["message"]}]
    assert json.loads(path.read_text()) == state
    assert client.post("/api/workflows/message", json=payload, headers={"X-Workspace-Id": "second"}).status_code == 400
    state["status"] = "completed"
    workflows.save_run(path, state)
    payload["message_id"] = uuid4().hex
    assert client.post("/api/workflows/message", json=payload, headers={"X-Workspace-Id": "first"}).status_code == 400


def test_steering_arriving_during_call_reaches_next_call(agent, monkeypatch):
    inbox = []
    observed = []
    agent.read_messages = lambda: inbox

    def stream(trajectory, tools):
        observed.append([message["content"] for message in trajectory])
        if len(observed) == 1:
            inbox.append({"id": "during-call", "text": "Compare weekly returns."})
        else:
            agent.cancel.set()
        if False:
            yield
        return SimpleNamespace(choices=[SimpleNamespace(message=SimpleNamespace(tool_calls=[], content="Working"))])

    monkeypatch.setattr(agent, "_stream_llm", stream)
    list(agent.run_workflow())
    assert not any("Compare weekly returns." in content for content in observed[0])
    assert observed[1][-1] == "Workflow steering from the user:\nCompare weekly returns."
    assert agent.state["applied_message_ids"] == ["during-call"]


def test_omit_known_rows_resends_only_new_chart_rows():
    from data_formulator.routes.workflows import omit_known_rows
    chart = lambda identifier: {"id": identifier, "type": "result", "content": {"question": "Q", "result": {
        "chart_id": identifier, "content": {"rows": [{"x": 1}], "virtual": {"table_name": identifier}}}}}
    run = {"status": "running", "outputs": [chart("old"), chart("new"), {"id": "report", "type": "report", "content": "R"}]}
    slim = omit_known_rows(run, {"old", "report"})
    old, new, report = slim["outputs"]
    assert old["content"]["result"]["content"] == {"rows": [], "rows_omitted": True, "virtual": {"table_name": "old"}}
    assert new["content"]["result"]["content"]["rows"] == [{"x": 1}]
    assert report == run["outputs"][2]
    assert run["outputs"][0]["content"]["result"]["content"]["rows"] == [{"x": 1}]


def test_repeated_replies_without_actions_pause_the_run(agent, monkeypatch):
    from data_formulator.workflows.agent import IDLE_REPLY_LIMIT
    requests = []

    def stream(trajectory, tools):
        requests.append(len(trajectory))
        if False:
            yield
        return SimpleNamespace(choices=[SimpleNamespace(message=SimpleNamespace(tool_calls=[], content=None))])

    monkeypatch.setattr(agent, "_stream_llm", stream)
    list(agent.run_workflow())
    assert len(requests) == IDLE_REPLY_LIMIT
    assert agent.state["status"] == "paused"
    assert "without taking an action (empty responses)" in agent.state["message"]
    from data_formulator.workflows.agent import NUDGES
    trajectory = agent.state["trajectory"]
    assert sum(message.get("content") in NUDGES for message in trajectory) == 1
    assert not any(message["role"] == "assistant" and not message.get("tool_calls") and not message.get("content") for message in trajectory)
    list(agent.run_workflow())
    assert not any(message.get("content") in NUDGES for message in agent.state["trajectory"][:-1])


def test_library_without_workspace_and_invalid_run(workflow_client):
    client, _ = workflow_client
    response = client.post("/api/workflows/list", json={})
    assert response.status_code == 200
    demos = response.json["data"]["items"]
    assert any(item["path"] == "demo/household-cost-review.yaml" for item in demos)
    assert all(item["origin"] == "demo" for item in demos)
    assert response.json["data"]["runs"] == []
    assert client.post("/api/workflows/run", json={}).status_code == 400
    assert client.post("/api/workflows/run", json={}, headers={"X-Workspace-Id": "first"}).status_code == 400
    assert client.post("/api/workflows/save", json={"path": "../escape.yaml", "content": "x"}).status_code == 400
    assert client.post("/api/workflows/delete", json={"path": "../escape.yaml"}).status_code == 400
    assert client.post("/api/workflows/delete", json={"path": "missing.yaml"}).status_code == 400


def test_server_demos_are_read_only_and_do_not_shadow_user_workflows(workflow_client, instance):
    client, _ = workflow_client
    demo_path = "demo/household-cost-review.yaml"
    demo = client.post("/api/workflows/read", json={"path": demo_path})
    assert demo.status_code == 200
    assert parse_workflow(demo.json["data"]["content"])["name"] == "Grocery Price Changes"
    content = yaml.safe_dump(instance)
    assert client.post("/api/workflows/save", json={"path": demo_path, "content": content}).status_code == 400
    assert client.post("/api/workflows/delete", json={"path": demo_path}).status_code == 400
    assert client.post("/api/workflows/read", json={"path": "demo/../stock-review.yaml"}).status_code == 400
    assert client.post("/api/workflows/read", json={"path": "demo/agent.py"}).status_code == 400
    assert client.post("/api/workflows/save", json={"path": "household-cost-review.yaml", "content": content}).status_code == 200
    items = client.post("/api/workflows/list", json={}).json["data"]["items"]
    assert any(item["path"] == "household-cost-review.yaml" and item["origin"] == "user" for item in items)
    assert any(item["path"] == demo_path and item["origin"] == "demo" for item in items)
    assert client.post("/api/workflows/read", json={"path": demo_path}).json == demo.json
    assert client.post("/api/workflows/delete", json={"path": "household-cost-review.yaml"}).status_code == 200
    assert client.post("/api/workflows/read", json={"path": demo_path}).status_code == 200


@pytest.mark.slow
@pytest.mark.parametrize("decision", ["approve", "reject"])
@pytest.mark.parametrize("mode", ["ask", "auto"])
def test_terminal_resume_executes_only_approved_stored_command(workflow_client, monkeypatch, instance, decision, mode, tmp_path):
    from uuid import uuid4
    from data_formulator.routes import workflows
    from data_formulator.analyst.skills.terminal import skill as terminal

    client, workspaces = workflow_client
    monkeypatch.setattr("data_formulator.configuration.terminal_mode", lambda: mode)
    state_directory = tmp_path / "client-state"
    state_directory.mkdir()
    identifier = uuid4().hex
    broker = terminal.TerminalRequests()
    client.application.extensions["terminal_requests"] = broker
    proposal = broker.propose("test-user", identifier, {"argv": ["echo", "approved"],
        "cwd": str(workspaces["first"].confined_scratch.root), "purpose": "Inspect prices",
        "dangerouslyDisableSandbox": True, "sandboxDisablingReason": "Client state outside policy"}, workspace_id="first", mode=mode)
    state = new_run(instance, identifier)
    state.update(status="paused", terminal_request={**proposal, "call_id": "command"})
    workflows.save_run(workflows.run_path(workspaces["first"], identifier), state)
    monkeypatch.setattr("data_formulator.auth.identity.is_local_mode", lambda: True)
    monkeypatch.setattr("data_formulator.configuration.user_connectors_disabled", lambda: False)
    monkeypatch.setattr("data_formulator.routes.agents.get_client", lambda model: MagicMock())
    commands = []

    def command(spec, *, scratch_dir, cancel):
        commands.append(spec["argv"])
        assert not cancel.is_set()
        assert spec["decision"] == "approve"
        assert spec["dangerouslyDisableSandbox"] is True
        assert spec["sandboxDisablingReason"] == "Client state outside policy"
        assert scratch_dir == workspaces["first"].confined_scratch.root
        yield {"type": "terminal_result", "result": {"exit_code": 0, "output": "prices acquired"}}

    def resume(self):
        assert "terminal_request" not in self.state
        assert self.state["evidence"]["command"]["tool"] == "run_terminal"
        assert "do not repeat" in self.state["trajectory"][-1]["content"]
        self.state.update(status="completed", message="Verified")
        self.checkpoint(self.state)
        yield {"type": "workflow_state", "run": workflows.public_run(self.state)}

    monkeypatch.setattr(terminal, "run_command", command)
    monkeypatch.setattr(WorkflowAgent, "run_workflow", resume)
    body = {"run_id": identifier, "model": {}, "terminal_response": {
        "request_id": proposal["id"], "decision": decision, "argv": ["not", "approved"],
        "dangerouslyDisableSandbox": False, "sandboxDisablingReason": "tampered"}}
    headers = {"X-Workspace-Id": "first", "Origin": "http://localhost"}
    assert client.post("/api/workflows/run", json=body, headers={**headers, "Origin": "https://other.example"}).status_code == 400
    response = client.post("/api/workflows/run", json=body, headers=headers)
    events = [json.loads(line) for line in response.data.decode().splitlines()]
    assert events[-1]["run"]["status"] == "completed"
    assert commands == ([["echo", "approved"]] if decision == "approve" else [])
    assert client.post("/api/workflows/run", json=body, headers=headers).status_code == 400
    assert client.post("/api/workflows/run", json=body, headers={**headers, "X-Workspace-Id": "second"}).status_code == 400


def test_pending_terminal_cannot_be_resumed_by_plain_reply(workflow_client, instance):
    from uuid import uuid4
    from data_formulator.routes import workflows
    client, workspaces = workflow_client
    identifier = uuid4().hex
    state = new_run(instance, identifier)
    state.update(status="paused", terminal_request={"id": "pending", "call_id": "command"})
    workflows.save_run(workflows.run_path(workspaces["first"], identifier), state)
    response = client.post("/api/workflows/run", json={"run_id": identifier, "model": {}, "reply": "yes"},
                           headers={"X-Workspace-Id": "first"})
    assert response.status_code == 400
    assert "Approve or reject" in response.json["error"]


@pytest.mark.slow
def test_selected_import_loads_native_data_then_continues_workflow(workflow_client, monkeypatch, instance):
    from uuid import uuid4
    import pyarrow as pa
    from data_formulator.routes import workflows
    from data_formulator.data_operations import ConnectorQueryStep, DataOperation, DataOperationPlan, DataOperationRepository, LoadQuery

    client, workspaces = workflow_client
    workspace = workspaces["first"]
    identifier = uuid4().hex
    plan = DataOperationPlan(id="prices-plan", label="Daily prices", summary="Prices", steps=(ConnectorQueryStep(
        source_id="market", table_key="prices", display_name="Prices", source_table="prices", query=LoadQuery(limit=100)),))
    operation = DataOperation(id="import-prices", reason="Acquire workflow inputs", plans=(plan,))
    DataOperationRepository.for_workspace(workspace).create(operation, conversation_id=identifier)
    state = new_run(instance, identifier)
    state.update(status="paused", interaction={"call_id": "import-call", "tool": "propose_data_operation",
                                              "data_operation": operation.to_public_dict()})
    workflows.save_run(workflows.run_path(workspace, identifier), state)
    loader = MagicMock()
    loader.fetch_data_as_arrow.return_value = pa.table({"symbol": ["MSFT", "SPY"], "price": [100.0, 200.0]})
    loader.get_safe_params.return_value = {}
    monkeypatch.setattr("data_formulator.data_connector.resolve_live_loader", lambda *args, **kwargs: loader)
    monkeypatch.setattr("data_formulator.routes.agents.get_client", lambda model: MagicMock())

    def resume(self):
        assert "interaction" not in self.state
        assert self._run_payload["input_tables"]
        assert "result_table_ids" in self.state["evidence"]["import-call"]["text"]
        assert self.state["outputs"][0]["tool"] == "create_data"
        self.state.update(status="completed", message="Imported and verified")
        self.checkpoint(self.state)
        yield {"type": "workflow_state", "run": workflows.public_run(self.state)}

    monkeypatch.setattr(WorkflowAgent, "run_workflow", resume)
    body = {"run_id": identifier, "model": {}, "interaction_response": {"operation_id": operation.id, "plan_id": plan.id}}
    bad_body = {**body, "interaction_response": {"operation_id": "different-run", "plan_id": plan.id}}
    assert client.post("/api/workflows/run", json=bad_body, headers={"X-Workspace-Id": "first"}).status_code == 400
    response = client.post("/api/workflows/run", json=body, headers={"X-Workspace-Id": "first"})
    events = [json.loads(line) for line in response.data.decode().splitlines()]
    assert events[-1]["run"]["status"] == "completed"
    assert workspace.list_tables()
    loader.fetch_data_as_arrow.assert_called_once()


@pytest.mark.slow
@pytest.mark.parametrize("workflow_path", ["stock-review.yaml", "demo/household-cost-review.yaml"])
def test_run_checkpoint_is_session_scoped(workflow_client, monkeypatch, instance, workflow_path):
    from data_formulator.routes import workflows

    client, _ = workflow_client
    assert client.post("/api/workflows/save", json={"path": "stock-review.yaml", "content": yaml.safe_dump(instance)}).status_code == 200
    monkeypatch.setattr("data_formulator.routes.agents.get_client", lambda model: MagicMock())

    class Runner:
        def __init__(self, client, workspace, state, checkpoint, cancel, identity, workspace_id=None):
            self.state = state
            self.checkpoint = checkpoint

        def run_workflow(self):
            self.state.update(status="completed", message="Delivered")
            self.checkpoint(self.state)
            yield {"type": "workflow_state", "run": workflows.public_run(self.state)}

    monkeypatch.setattr(workflows, "WorkflowAgent", Runner)
    setup = {"parameters": {}, "instructions": "Focus on recent changes."}
    response = client.post("/api/workflows/run", json={"path": workflow_path, "model": {}, "setup": setup}, headers={"X-Workspace-Id": "first"})
    events = [json.loads(line) for line in response.data.decode().splitlines()]
    identifier = events[-1]["run"]["id"]
    assert events[-1]["run"]["status"] == "completed"
    assert events[-1]["run"]["setup"]["instructions"] == setup["instructions"]
    if workflow_path.startswith("demo/"):
        assert events[-1]["run"]["instance"]["name"] == "Grocery Price Changes"
    assert "trajectory" not in events[-1]["run"]
    saved = client.post("/api/workflows/run-state", json={"run_id": identifier}, headers={"X-Workspace-Id": "first"})
    assert saved.json["data"]["run"]["setup"] == events[-1]["run"]["setup"]
    assert client.post("/api/workflows/run-state", json={"run_id": identifier}, headers={"X-Workspace-Id": "first"}).status_code == 200
    assert client.post("/api/workflows/run-state", json={"run_id": identifier}, headers={"X-Workspace-Id": "second"}).status_code == 400
    assert client.post("/api/workflows/run", json={"run_id": identifier, "model": {}}, headers={"X-Workspace-Id": "first"}).status_code == 400
    assert client.post("/api/workflows/artifact", json={"run_id": identifier, "filename": "../secret"}, headers={"X-Workspace-Id": "first"}).status_code == 400


@pytest.mark.parametrize("active", [False, True])
def test_run_state_recovers_orphaned_executor_only(workflow_client, instance, active):
    from uuid import uuid4
    from filelock import FileLock
    from data_formulator.routes import workflows

    client, workspaces = workflow_client
    identifier = uuid4().hex
    path = workflows.run_path(workspaces["first"], identifier)
    state = new_run(instance, identifier)
    workflows.save_run(path, state)
    execution_lock = FileLock(str(path) + ".lock")
    if active:
        execution_lock.acquire(timeout=0)
    try:
        response = client.post("/api/workflows/run-state", json={"run_id": identifier}, headers={"X-Workspace-Id": "first"})
        assert response.status_code == 200
        saved = json.loads(path.read_text())
        assert saved["status"] == ("running" if active else "paused")
        assert saved["trajectory"] == state["trajectory"]
        assert saved["outputs"] == state["outputs"]
        if not active:
            assert "interrupted" in saved["message"]
            assert "paused" in response.get_data(as_text=True)
    finally:
        if active:
            execution_lock.release()


def test_duplicate_run_lock_is_rejected(workflow_client, monkeypatch):
    from uuid import uuid4
    from filelock import FileLock
    from data_formulator.routes.workflows import run_path, save_run

    client, workspaces = workflow_client
    identifier = uuid4().hex
    path = run_path(workspaces["first"], identifier)
    save_run(path, {"id": identifier, "status": "paused"})
    with FileLock(str(path) + ".lock"):
        response = client.post("/api/workflows/run", json={"run_id": identifier, "model": {}}, headers={"X-Workspace-Id": "first"})
    assert response.status_code == 400
    assert "already running" in response.json["error"]


def test_checkpoint_directory_cannot_escape_session(workflow_client, tmp_path):
    from uuid import uuid4

    client, workspaces = workflow_client
    outside = tmp_path / "outside"
    outside.mkdir()
    (workspaces["first"].confined_internal.root / "workflow_runs").symlink_to(outside, target_is_directory=True)
    headers = {"X-Workspace-Id": "first"}
    assert client.post("/api/workflows/list", json={}, headers=headers).status_code == 400
    assert client.post("/api/workflows/run", json={"run_id": uuid4().hex, "model": {}}, headers=headers).status_code == 400
    assert not list(outside.iterdir())

def test_an_app_the_workflow_writes_is_a_published_output(agent):
    import pandas as pd
    agent.workspace.write_parquet(pd.DataFrame({"region": ["a"], "amount": [1]}), "sales")
    agent._execute("load_skill", {"name": "html_app"}, "load")
    code = ("import { Container } from '@mui/material';\nimport { DataTable } from '@df/chart';\nimport { useTable } from '@df/data';\n"
            "export default function App() {\n  const sales = useTable('sales');\n"
            "  return <Container><DataTable query={sales} /></Container>;\n}\n")
    result = agent._execute("write_app", {"filename": "sales.app.jsx", "title": "Sales explorer", "tables": ["sales"], "code": code}, "app")
    assert "Evidence ID: app" in result
    output = agent.state["outputs"][-1]
    assert (output["id"], output["type"], output["tool"]) == ("app", "tool_result", "write_app")
    published = json.loads(output["stdout"])
    assert published["path"] == "files/sales.app.jsx" and published["available_in_workspace"] is True and published["app"] is True
    assert output["step_id"] == agent.state["step_id"] and output["version"]


def test_a_workflow_sees_its_session_as_files_and_hears_what_changed_on_restart(tmp_path, instance, monkeypatch):
    import data_formulator.workspace_factory as factory

    saved = {"charts": [], "derivedTables": [{"kind": "table", "id": "t-1", "displayId": "Prices", "names": ["item", "price"],
                                               "metadata": {}, "virtual": {"tableId": "d_prices", "rowCount": 3},
                                               "derive": {"source": [], "code": "", "trigger": {"tableId": "conversation-root:w"}}}],
             "activeWorkspace": {"id": "session-1", "displayName": "Grocery study"}}

    class Manager:
        def load_session_state(self, workspace_id):
            return saved if workspace_id == "session-1" else None

    monkeypatch.setattr(factory, "get_workspace_manager", lambda identity_id: Manager())
    monkeypatch.setattr("data_formulator.configuration.terminal_mode", lambda: "ask")
    workspace = Workspace("workflow-test", root_dir=tmp_path)
    workspace.save_workspace_file(b"# Plan\n- weekly", "notes/plan.md", "text/markdown", agent_managed=True)
    agent = WorkflowAgent(MagicMock(), workspace, new_run(instance, "indexed"), lambda value: None, Event(), "user",
                          workspace_id="session-1")

    def pause(*args):
        agent.state.update(status="paused", message="Paused")
        if False:
            yield
        return SimpleNamespace(choices=[SimpleNamespace(message=SimpleNamespace(content="Waiting", tool_calls=None))])

    monkeypatch.setattr(agent, "_stream_llm", pause)
    list(agent.run_workflow())
    first = next(message["content"] for message in agent.state["trajectory"]
                 if message["role"] == "user" and "[SESSION INDEX]" in str(message.get("content")))
    assert "# Session: Grocery study" in first and "`session://tables/d_prices`" in first and "- weekly" in first
    assert "Current workspace inventory" not in json.dumps(agent.state["trajectory"])

    saved["derivedTables"][0]["displayId"] = "Prices (revised)"
    agent.state["status"] = "running"
    list(agent.run_workflow())
    changes = [message["content"] for message in agent.state["trajectory"] if str(message.get("content")).startswith("[SESSION CHANGES]")]
    assert len(changes) == 1 and "- changed `session://tables/d_prices`" in changes[0]
    assert sum(message["role"] == "user" and "[SESSION INDEX]" in str(message.get("content"))
               for message in agent.state["trajectory"]) == 1


def test_a_workflow_reads_and_changes_session_files_like_the_analyst(agent):
    import pandas as pd
    agent.workspace.write_parquet(pd.DataFrame({"item": ["eggs", "milk"], "price": [3.5, 4.1]}), "d_prices")
    agent.workspace.save_workspace_file(b"# Plan\n", "notes/plan.md", "text/markdown", agent_managed=True)
    agent.workspace.save_workspace_file(b"old\n", "draft.md", "text/markdown", agent_managed=True)

    read = agent._execute("read_file", {"files": [{"path": "session://tables/d_prices"},
                                                  {"path": "files/notes/*"}]}, "read-1")
    files = json.loads(read.split("\n", 2)[2])["files"]
    assert [item["path"] for item in files] == ["session://tables/d_prices", "files/notes/plan.md"]
    assert json.loads(files[0]["content"])["rows"] == [{"item": "eggs", "price": 3.5}, {"item": "milk", "price": 4.1}]
    agent.state["plan_review_pending"] = True
    assert "read_file" in {spec["function"]["name"] for spec in agent._current_tools()}
    assert "## files/notes/plan.md" in agent._execute("search", {"query": "Plan"}, "search-1")
    agent.state["plan_review_pending"] = False

    agent._execute("move_file", {"path": "files/draft.md", "new_path": "files/notes/draft.md"}, "move-1")
    agent._execute("delete_items", {"items": ["files/notes/draft.md"]}, "delete-1")
    published = {output["tool"]: json.loads(output["stdout"]) for output in agent.state["outputs"]}
    assert published["move_file"]["moved"] == {"from": "files/draft.md", "to": "files/notes/draft.md"}
    assert [item["path"] for item in published["delete_items"]["deleted"]["files"]] == ["files/notes/draft.md"]
