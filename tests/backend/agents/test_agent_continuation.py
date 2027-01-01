"""A session's requests continue one agent conversation (design-docs/63)."""

from __future__ import annotations

import json
import time
from unittest.mock import MagicMock

import pytest

import data_formulator.analyst.history as history_module
from data_formulator.analyst.agent import AnalystAgent
from data_formulator.analyst.history import SessionHistory
from data_formulator.datalake.workspace import Workspace

pytestmark = pytest.mark.backend

STATE = {
    "derivedTables": [{"kind": "table", "id": "t-sales", "displayId": "Sales", "names": ["region", "sales"], "metadata": {},
                       "virtual": {"tableId": "d_sales", "rowCount": 3}, "parentNodeId": "ask", "createdAt": 2,
                       "derive": {"source": [], "code": "df = sales", "trigger": {"tableId": "conversation-root:c"}}}],
    "charts": [{"id": "chart-1", "chartType": "Bar Chart", "tableRef": "t-sales",
                "encodingMap": {"x": {"fieldID": "f-region"}, "y": {"fieldID": "f-sales"}}}],
    "conceptShelfItems": [{"id": "f-region", "name": "region"}, {"id": "f-sales", "name": "sales"}],
    "textTurns": [{"id": "ask", "prompt": "compare regions", "parentNodeId": "conversation-root:c", "createdAt": 1}],
    "focusedId": {"type": "chart", "chartId": "chart-1"},
}


@pytest.fixture()
def workspace(tmp_path):
    return Workspace("test-user", root_dir=tmp_path)


@pytest.fixture(autouse=True)
def _no_learned_windows(monkeypatch):
    from data_formulator.analyst import context_budget
    monkeypatch.setattr(context_budget, "_learned", {})


def _agent(workspace, replies, seen, *, model="model-a", skill=None):
    """An agent whose model answers with ``replies`` (final texts, or ``("ask", text)`` to pause on a question)."""
    client = MagicMock()
    client.model = model
    agent = AnalystAgent(client=client, workspace=workspace)
    replies = list(replies)

    def next_action(messages, *args, **kwargs):
        seen.append([dict(message) for message in messages])
        if skill:
            agent._load_skill_into_context(skill, messages)
        reply = replies.pop(0)
        if isinstance(reply, tuple):
            call = f"ask-{len(seen)}"
            messages.append({"role": "assistant", "content": None, "tool_calls": [{
                "id": call, "type": "function", "function": {"name": "ask_user", "arguments": "{}"}}]})
            messages.append({"role": "tool", "tool_call_id": call, "content": ""})
            yield {"type": "agent_action", "tool_call_id": call, "reason": "ok", "action_data": {
                "action": "ask_user", "questions": [{"text": reply[1], "responseType": "free_text"}]}}
            return
        messages.append({"role": "assistant", "content": reply})
        yield {"type": "agent_action", "action_data": None, "reason": "done", "final_text": reply}

    agent._get_next_action = next_action
    return agent


def _run(agent, question, state=STATE, conversation_id=None, **kwargs):
    return list(agent.run([], question, session_state=json.loads(json.dumps(state)),
                          conversation_id=conversation_id or question, **kwargs))


def test_a_later_request_continues_the_conversation_with_what_changed(workspace) -> None:
    seen: list = []
    _run(_agent(workspace, ["Sales lead in the North."], seen, skill="report"), "Which region leads?")
    moved = {**STATE, "focusedId": {"type": "table", "tableId": "t-sales"}}
    second = _agent(workspace, ["Because of Q4."], seen)
    _run(second, "Why?", moved)

    first_call, second_call = seen
    stored_first = SessionHistory(workspace).load()["messages"][:len(second_call) - 2]
    # The same system prompt, then the first request exactly as it was sent and answered, then only the new turn.
    assert second_call[0] == first_call[0]
    assert second_call[1:len(first_call)] == first_call[1:]
    assert second_call[1:-1] == stored_first
    assert stored_first[-1] == {"role": "assistant", "content": "Sales lead in the North."}
    turn = second_call[-1]["content"]
    assert turn.startswith("[SESSION CHANGES]") and turn.endswith("[USER QUESTION]\n\nWhy?")
    assert "[SESSION INDEX]" not in turn
    assert "Focus: `session://tables/d_sales` is now on the canvas, the user is working in `session://threads/1`" in turn
    # A skill loaded earlier stays loaded, so the tool list (and the cached prompt) stays the same.
    assert "report" in second._loaded_skills and "write_report" in second._legal_actions()
    assert [message["content"] for message in SessionHistory(workspace).load()["messages"]][-1] == "Because of Q4."


def test_runs_from_the_same_conversation_each_add_their_turn(workspace) -> None:
    store = SessionHistory(workspace)
    store.commit("m", [{"role": "user", "content": "q0"}, {"role": "assistant", "content": "a0"}], continued=False)
    base, _ = store.continuable("m")
    store.commit("m", [{"role": "user", "content": "q1"}, {"role": "assistant", "content": "a1"}], continued=True)
    store.commit("m", [{"role": "user", "content": "q2"}, {"role": "assistant", "content": "a2"}], continued=True)
    data = store.load()
    assert base == data["messages"][:2]
    assert [message["content"] for message in data["messages"]] == ["q0", "a0", "q1", "a1", "q2", "a2"]
    assert data["turn_starts"] == [0, 2, 4] and data["revision"] == 3
    # A fresh start replaces the conversation.
    store.commit("m", [{"role": "user", "content": "fresh"}], continued=False)
    assert [message["content"] for message in store.load()["messages"]] == ["fresh"]


def test_a_paused_run_joins_the_conversation_when_its_resumed_run_finishes(workspace) -> None:
    seen: list = []
    _run(_agent(workspace, ["Done."], seen), "First")
    before = SessionHistory(workspace).load()["messages"]
    events = _run(_agent(workspace, [("ask", "Which year?")], seen), "Second")
    interact = next(event for event in events if event["type"] == "interact")
    assert SessionHistory(workspace).load()["messages"] == before

    # The reply resumes the paused run (same conversation id), with the trajectory the client kept.
    _run(_agent(workspace, ["2024 it is."], seen), "2024", conversation_id="Second",
         trajectory=interact["trajectory"] + [{"role": "user", "content": "2024"}])
    stored = SessionHistory(workspace).load()["messages"]
    assert stored[:len(before)] == before
    added = [message.get("content") for message in stored[len(before):]]
    assert added[0].startswith("[SESSION CHANGES]") and added[0].endswith("[USER QUESTION]\n\nSecond")
    assert added[-3].startswith("[SESSION CHANGES]") and added[-2:] == ["2024", "2024 it is."]


def _cut_short(workspace, reason="ok", error=""):
    """An agent whose run has a plan with an open step and two tool calls, only the first answered."""
    from data_formulator.analyst.plan import PlanItem

    client = MagicMock()
    client.model = "model-a"
    agent = AnalystAgent(client=client, workspace=workspace)

    def next_action(messages, *args, **kwargs):
        agent._plan.revise([PlanItem("Fetch the prices", "done"), PlanItem("Chart them", "open")])
        messages.append({"role": "assistant", "content": "- [x] Fetch the prices\n- [ ] Chart them", "tool_calls": [
            {"id": "read", "type": "function", "function": {"name": "read_file", "arguments": "{}"}},
            {"id": "tabs", "type": "function", "function": {"name": "browser_tabs", "arguments": "{}"}}]})
        messages.append({"role": "tool", "tool_call_id": "read", "content": "saved scratch/browser/prices.csv"})
        if reason == "llm_error":
            yield {"type": "agent_action", "action_data": None, "reason": reason, "error_message": error}
        else:
            yield {"type": "tool_start", "tool": "browser_tabs"}

    agent._get_next_action = next_action
    return agent


def test_a_stopped_run_joins_the_conversation_so_the_next_request_continues_from_it(workspace) -> None:
    seen: list = []
    _run(_agent(workspace, ["Done."], seen), "First")
    agent = _cut_short(workspace)
    run = agent.run([], "Get gas prices", session_state=json.loads(json.dumps(STATE)), conversation_id="stopped")
    while next(run)["type"] != "tool_start":
        pass
    # Stop: the request's thread saves at once while the run is still inside its tool call, then the run unwinds.
    agent.save_unfinished()
    run.close()

    stored = SessionHistory(workspace).load()["messages"]
    assert "Get gas prices" in stored[-5]["content"]
    assert [message.get("tool_call_id") for message in stored[-3:-1]] == ["read", "tabs"]
    assert stored[-3]["content"] == "saved scratch/browser/prices.csv"
    assert stored[-2]["content"] == history_module._UNANSWERED
    note = stored[-1]["content"]
    assert note.startswith("[RUN NOT FINISHED]") and "was stopped" in note and "Plan steps left open: 2) Chart them." in note
    assert sum(str(message.get("content")).startswith("[RUN NOT FINISHED]") for message in stored) == 1

    _run(_agent(workspace, ["Charted."], seen), "continue")
    assert seen[-1][-2]["content"] == note and seen[-1][-1]["content"].endswith("[USER QUESTION]\n\ncontinue")


def test_a_failed_run_keeps_its_work_with_the_error(workspace) -> None:
    events = list(_cut_short(workspace, "llm_error", "Rate limited").run(
        [], "Get gas prices", session_state=json.loads(json.dumps(STATE)), conversation_id="failed"))
    assert events[-1]["type"] == "error"
    stored = SessionHistory(workspace).load()["messages"]
    assert stored[-2]["tool_call_id"] == "tabs"
    assert stored[-1]["content"].startswith("[RUN NOT FINISHED] This request ended on an error (Rate limited)")


def test_closing_a_cut_off_turn_answers_every_call_right_after_it() -> None:
    call = lambda id: {"id": id, "type": "function", "function": {"name": "f", "arguments": "{}"}}
    turn = [{"role": "user", "content": "q"},
            {"role": "assistant", "content": None, "tool_calls": [call("a"), call("b")]},
            {"role": "tool", "tool_call_id": "b", "content": "B"},
            {"role": "assistant", "content": None, "tool_calls": [call("c")]},
            # An action's placeholder result, still empty when the run stopped.
            {"role": "tool", "tool_call_id": "c", "content": ""}]
    closed = history_module.close_unfinished(turn, "note")
    unanswered = history_module._UNANSWERED
    assert [(message["role"], message.get("tool_call_id"), message.get("content")) for message in closed[2:]] == [
        ("tool", "b", "B"), ("tool", "a", unanswered), ("assistant", None, None), ("tool", "c", unanswered),
        ("user", None, "note")]


def test_a_request_starts_fresh_when_continuing_would_not_pay(workspace, monkeypatch) -> None:
    store = SessionHistory(workspace)
    turn = [{"role": "user", "content": "q"}, {"role": "assistant", "content": "a"}]
    store.commit("m", turn, continued=False)
    assert store.continuable("m") == (turn, "continuing")

    # Too large, or large once the cache expired, with no summary ready: a fresh start.
    big = [{"role": "user", "content": "x" * 50_000}, {"role": "tool", "tool_call_id": "t", "content": "y" * 700_000},
           {"role": "user", "content": "q"}, {"role": "assistant", "content": "a"}]
    store.commit("m", big, continued=False)
    assert store.continuable("m") == (None, "history too large")
    monkeypatch.setattr(history_module, "MAX_TOKENS", 10**9)
    data = store.load()
    data["updated_at"] = time.time() - history_module.IDLE_SECONDS - 1
    store._save(data)
    assert store.continuable("m") == (None, "idle with a large history")

    monkeypatch.setenv("DF_AGENT_CONTINUATION", "off")
    assert store.continuable("m") == (None, "continuation off")


def test_another_model_continues_without_the_previous_models_reasoning(workspace) -> None:
    seen: list = []
    _run(_agent(workspace, ["Sales lead in the North."], seen, model="model-a"), "Which region leads?")
    store = SessionHistory(workspace)
    data = store.load()
    data["messages"][-1]["reasoning_items"] = [{"id": "rs_1", "encrypted_content": "only model-a reads this"}]
    store._save(data)

    _run(_agent(workspace, ["Because of Q4."], seen, model="model-b"), "Why?")
    sent = seen[-1]
    assert {"role": "assistant", "content": "Sales lead in the North."} in sent
    assert not any("reasoning_items" in message for message in sent)
    assert sent[-1]["content"].startswith("[SESSION CHANGES]")
    stored = store.load()
    assert stored["model"] == "model-b" and not any("reasoning_items" in message for message in stored["messages"])
    assert [m["content"] for m in stored["messages"] if m["role"] == "assistant"] == [
        "Sales lead in the North.", "Because of Q4."]


def _long_conversation(store: SessionHistory, turns: int = 4) -> None:
    for index in range(turns):
        store.commit("m", [{"role": "user", "content": f"[USER QUESTION]\n\nquestion {index} " + "x" * 4_000},
                           {"role": "assistant", "content": None, "tool_calls": [
                               {"id": f"c{index}", "type": "function", "function": {"name": "read_file", "arguments": "{}"}}]},
                           {"role": "tool", "tool_call_id": f"c{index}", "content": "y" * 8_000},
                           {"role": "assistant", "content": f"answer {index}"}], continued=True)


def test_a_large_conversation_continues_from_its_summary(workspace, monkeypatch) -> None:
    monkeypatch.setattr(history_module, "SUMMARY_TOKENS", 1_000)
    store = SessionHistory(workspace)
    _long_conversation(store)
    due = store.summary_due()
    # The turns before the last two are summarized; the last two stay as they are.
    assert due["previous"] is None and due["covers"] == 8 and len(due["messages"]) == 8
    store.store_summary("The user compared regions; North leads.", due["covers"], due["fingerprint"])
    assert store.summary_due() is None

    monkeypatch.setattr(history_module, "MAX_TOKENS", 5_000)
    messages, why = store.continuable("m")
    assert why == "summarized"
    assert messages[0]["content"].startswith(history_module.SUMMARY_LABEL) and "North leads" in messages[0]["content"]
    assert [m.get("content") for m in messages if m["role"] == "assistant" and m.get("content")] == ["answer 2", "answer 3"]
    # The summary now stands in for those turns.
    stored = store.load()
    assert stored["messages"] == messages and stored["turn_starts"] == [0, 1, 5] and "summary" not in stored

    seen: list = []
    monkeypatch.setattr(history_module, "MAX_TOKENS", 10**9)
    _run(_agent(workspace, ["Done."], seen, model="m"), "next")
    sent = seen[-1]
    assert sent[1]["content"].startswith(history_module.SUMMARY_LABEL)
    # Nothing in the conversation shows the session any more, so the request shows it whole.
    assert "[SESSION INDEX]" in sent[-1]["content"]


def test_a_summary_of_other_turns_is_not_used(workspace, monkeypatch) -> None:
    monkeypatch.setattr(history_module, "SUMMARY_TOKENS", 1_000)
    store = SessionHistory(workspace)
    _long_conversation(store)
    due = store.summary_due()
    # The conversation started over before the summary was ready: it is not kept.
    store.commit("m", [{"role": "user", "content": "fresh"}], continued=False)
    store.store_summary("stale", due["covers"], due["fingerprint"])
    assert "summary" not in store.load()


def test_a_finished_request_refreshes_the_summary_in_the_background(workspace, monkeypatch) -> None:
    from data_formulator.analyst import agent as agent_module
    monkeypatch.setattr(history_module, "SUMMARY_TOKENS", 1_000)
    _long_conversation(SessionHistory(workspace), turns=3)
    made = []

    def summarize(client, previous, messages):
        made.append(history_module.transcript(messages))
        return "summary"

    class Now:
        def __init__(self, target, args=(), **kwargs):
            self.run = lambda: target(*args)

        def start(self):
            self.run()

    monkeypatch.setattr(agent_module, "summarize", summarize)
    monkeypatch.setattr(agent_module.threading, "Thread", Now)
    _run(_agent(workspace, ["Done."], [], model="m"), "next")
    stored = SessionHistory(workspace).load()
    assert stored["summary"]["text"] == "summary" and stored["summary"]["covers"] == stored["turn_starts"][-2]
    assert "USER: question 0" in made[0] and "AGENT CALLS read_file: {}" in made[0] and "RESULT: yyy" in made[0]


def test_older_tool_output_is_shortened_once_the_conversation_is_large(workspace, monkeypatch) -> None:
    monkeypatch.setattr(history_module, "COMPACT_TOKENS", 1_000)
    store = SessionHistory(workspace)
    for index in range(3):
        store.commit("m", [{"role": "user", "content": f"q{index}"},
                           {"role": "tool", "tool_call_id": f"t{index}", "content": f"{index}" * 2_000},
                           {"role": "assistant", "content": f"a{index}"}], continued=True)
    tools = [message["content"] for message in store.load()["messages"] if message["role"] == "tool"]
    # The last two turns keep their output; older output is shortened.
    assert tools[0].endswith(history_module._COMPACTED) and len(tools[0]) < 600
    assert tools[1:] == ["1" * 2_000, "2" * 2_000]


def test_the_conversation_is_hidden_from_the_agent_and_left_out_of_exports(workspace) -> None:
    import zipfile
    from data_formulator.analyst.session_files import SessionFiles
    from types import SimpleNamespace

    SessionHistory(workspace).commit("m", [{"role": "user", "content": "q"}], continued=False)
    assert not any("_agent" in item["path"] for item in SessionFiles(SimpleNamespace(workspace=workspace, payload={})).list()["files"])
    names = zipfile.ZipFile(workspace.export_session_zip({})).namelist()
    assert names and not any("_agent" in name for name in names)


@pytest.mark.slow
def test_a_model_stream_that_sends_nothing_is_retried(workspace, monkeypatch) -> None:
    import threading
    from data_formulator.analyst import agent as agent_module

    monkeypatch.setenv("DF_MODEL_FIRST_CHUNK_SECONDS", "0.2")
    release = threading.Event()

    def stalled():
        release.wait(5)
        yield "late"

    client = MagicMock()
    client.model = "m"
    client.get_completion_with_tools.side_effect = [stalled(), iter(["chunk"])]
    agent = AnalystAgent(client=client, workspace=workspace)
    stream = agent._open_stream([{"role": "user", "content": "hi"}], [])
    release.set()
    assert list(stream) == ["chunk"] and client.get_completion_with_tools.call_count == 2
    assert issubclass(agent_module.ModelStreamStalled, TimeoutError)


def test_a_rate_limited_model_call_waits_longer_and_retries_more(workspace, monkeypatch) -> None:
    from data_formulator.agent_config import AnalystExecutionConfig
    from data_formulator.analyst import agent as agent_module

    class RateLimitError(Exception):
        pass

    waits: list[float] = []
    monkeypatch.setattr(agent_module.time, "sleep", waits.append)
    client = MagicMock()
    client.model = "m"
    limited = RateLimitError("exceeded token rate limit")
    client.get_completion_with_tools.side_effect = [limited, limited, limited, iter(["chunk"])]
    agent = AnalystAgent(client=client, workspace=workspace, execution_config=AnalystExecutionConfig(rate_limit_backoff_seconds=2.0))
    agent.cancel = None
    assert list(agent._open_stream([{"role": "user", "content": "hi"}], [])) == ["chunk"]
    assert waits == [2.0, 4.0, 8.0]


def test_a_rate_limited_model_call_waits_as_long_as_the_provider_asks(workspace, monkeypatch) -> None:
    from types import SimpleNamespace
    from data_formulator.analyst import agent as agent_module

    class RateLimitError(Exception):
        pass

    class MidStreamFallbackError(Exception):
        pass

    in_headers = RateLimitError("exceeded token rate limit")
    in_headers.response = SimpleNamespace(headers={"retry-after-ms": "2500"})
    wrapped = MidStreamFallbackError("rate limit")
    wrapped.original_exception = in_headers
    in_message = RateLimitError("Rate limit is exceeded. Please retry after 7 seconds.")
    too_long = RateLimitError("429 rate limit")
    too_long.litellm_response_headers = {"retry-after": "600"}
    unsaid = RateLimitError("exceeded token rate limit")
    assert agent_module._retry_after_seconds(wrapped) == 2.5
    assert agent_module._retry_after_seconds(in_message) == 7.0
    assert agent_module._retry_after_seconds(unsaid) is None

    waits: list[float] = []
    monkeypatch.setattr(agent_module.time, "sleep", waits.append)
    client = MagicMock()
    client.model = "m"
    client.get_completion_with_tools.side_effect = [wrapped, in_message, too_long, iter(["chunk"])]
    agent = AnalystAgent(client=client, workspace=workspace)
    agent.cancel = None
    assert list(agent._open_stream([{"role": "user", "content": "hi"}], [])) == ["chunk"]
    assert waits == [2.5, 7.0, 60.0]


def test_a_rate_limit_wait_is_shown_to_the_user(workspace, monkeypatch) -> None:
    import flask
    from data_formulator.analyst import agent as agent_module
    from data_formulator.error_handler import flush_stream_warnings

    class RateLimitError(Exception):
        pass

    monkeypatch.setattr(agent_module.time, "sleep", lambda seconds: None)
    client = MagicMock()
    client.model = "m"
    client.get_completion_with_tools.side_effect = [RateLimitError("exceeded token rate limit"), iter(["chunk"])]
    agent = AnalystAgent(client=client, workspace=workspace)
    agent.cancel = None
    with flask.Flask(__name__).test_request_context():
        list(agent._open_stream([{"role": "user", "content": "hi"}], []))
        warnings = [json.loads(line)["warning"] for line in flush_stream_warnings()]
    assert [w["message_code"] for w in warnings] == ["LLM_RATE_LIMIT_RETRY"]
    assert "Retrying in 10 seconds" in warnings[0]["message"]


def test_a_continued_turn_shows_what_is_new_to_the_conversation(workspace) -> None:
    from types import SimpleNamespace
    from data_formulator.analyst.session_files import render_turn_context
    from data_formulator.analyst.session_layer import SessionLayer

    def context(state, history):
        layer = SessionLayer(json.loads(json.dumps(state)), workspace)
        return render_turn_context(SimpleNamespace(workspace=workspace, payload={"session_layer": layer}), history)

    seen = [{"role": "user", "content": "[SESSION INDEX]\n" + SessionLayer(json.loads(json.dumps(STATE)), workspace).index()},
            {"role": "assistant", "content": "Read session://tables/d_sales"}]
    # Same canvas, same thread: only the changes and where the user is.
    same = context(STATE, seen)
    assert same.startswith("[SESSION CHANGES]") and "Focus: `session://charts/chart-1`" in same
    assert "[ON THE CANVAS]" not in same and "[THE THREAD YOU ARE CONTINUING]" not in same
    # The user edited the chart: it is shown again; its table, already in the conversation, is not.
    edited = json.loads(json.dumps(STATE))
    edited["charts"][0]["chartType"] = "Line Chart"
    changed = context(edited, seen)
    assert "[ON THE CANVAS] `session://charts/chart-1`" in changed and "[ITS DATA]" not in changed
    # The user moved to another thread since: its latest steps come along.
    elsewhere = [{**seen[0], "content": seen[0]["content"].replace("session://threads/1", "session://threads/2")}, seen[1]]
    assert "[THE THREAD YOU ARE CONTINUING] `session://threads/1`" in context(STATE, elsewhere)


def test_a_changed_focused_thread_is_refreshed_without_unrelated_threads(workspace) -> None:
    from types import SimpleNamespace
    from data_formulator.analyst.session_files import render_session_context, render_turn_context
    from data_formulator.analyst.session_layer import SessionLayer
    state = json.loads(json.dumps(STATE))
    before = SessionLayer(state, workspace)
    history = [{"role": "user", "content": render_session_context(
        SimpleNamespace(workspace=workspace, payload={"session_layer": before}))}]
    state["textTurns"] += [
        {"id": "correction", "parentNodeId": "t-sales", "createdAt": 3,
         "content": "Correction: South leads, not North."},
        {"id": "unrelated", "parentNodeId": "conversation-root:other", "createdAt": 4,
         "content": "Unrelated weather findings."},
    ]
    layer = SessionLayer(state, workspace)
    context = render_turn_context(SimpleNamespace(workspace=workspace, payload={"session_layer": layer}), history)
    assert "[THE THREAD YOU ARE CONTINUING] `session://threads/1`" in context
    assert "Correction: South leads, not North." in context
    assert "Unrelated weather findings." not in context
    assert "[ON THE CANVAS]" not in context
    # Only what the conversation has not seen: the request it already holds is not repeated.
    assert "compare regions" not in context


def test_a_thread_grown_by_the_conversation_itself_is_not_resent(workspace) -> None:
    from types import SimpleNamespace
    from data_formulator.analyst.session_files import render_session_context, render_turn_context
    from data_formulator.analyst.session_layer import SessionLayer
    state = json.loads(json.dumps(STATE))
    history = [{"role": "user", "content": render_session_context(
        SimpleNamespace(workspace=workspace, payload={"session_layer": SessionLayer(state, workspace)}))},
               {"role": "user", "content": "[USER QUESTION]\n\nWhy did the North lead?"},
               {"role": "assistant", "content": "Because of a strong Q4 in the North."}]
    state["textTurns"].append({"id": "why", "parentNodeId": "t-sales", "createdAt": 3,
                               "prompt": "Why did the North lead?", "content": "Because of a strong Q4 in the North."})
    layer = SessionLayer(state, workspace)
    context = render_turn_context(SimpleNamespace(workspace=workspace, payload={"session_layer": layer}), history)
    assert "- changed `session://threads/1`" in context
    assert "[THE THREAD YOU ARE CONTINUING]" not in context


def test_only_steps_after_what_the_conversation_saw_are_news(workspace) -> None:
    from types import SimpleNamespace
    from data_formulator.analyst.session_files import render_turn_context
    from data_formulator.analyst.session_layer import SessionLayer
    # A long thread whose start the conversation never saw: it was shown only the thread's latest steps.
    state = {"textTurns": [{"id": f"t{i}", "content": f"Finding number {i} about regional sales.", "createdAt": i + 1,
                            "parentNodeId": f"t{i - 1}" if i else "conversation-root:c"} for i in range(6)],
             "focusedId": {"type": "text", "textId": "t5"}}
    before = SessionLayer(json.loads(json.dumps(state)), workspace)
    history = [{"role": "user", "content": "[SESSION INDEX]\n" + before.index() + "\n[THE THREAD YOU ARE CONTINUING]\n"
                + "\n".join(f"- **Agent:** Finding number {i} about regional sales." for i in (3, 4, 5))}]
    state["textTurns"].append({"id": "t6", "parentNodeId": "t5", "createdAt": 7,
                               "content": "A workflow refreshed the poster numbers."})
    layer = SessionLayer(state, workspace)
    context = render_turn_context(SimpleNamespace(workspace=workspace, payload={"session_layer": layer}), history)
    thread = context.split("[THE THREAD YOU ARE CONTINUING]")[1]
    assert "A workflow refreshed the poster numbers." in thread
    assert "Finding number 0" not in thread and "Finding number 5" not in thread


def test_a_paused_run_resumes_with_new_findings_in_its_focused_thread(workspace) -> None:
    seen: list = []
    _run(_agent(workspace, ["Done."], seen), "First")
    events = _run(_agent(workspace, [("ask", "Which year?")], seen), "Second")
    interact = next(event for event in events if event["type"] == "interact")
    state = json.loads(json.dumps(STATE))
    state["textTurns"].append({"id": "correction", "parentNodeId": "t-sales", "createdAt": 3,
                               "content": "The 2024 totals were corrected."})
    _run(_agent(workspace, ["Using corrected totals."], seen), "2024", state, conversation_id="Second",
         trajectory=interact["trajectory"] + [{"role": "user", "content": "2024"}])
    changes = seen[-1][-2]["content"]
    assert "[THE THREAD YOU ARE CONTINUING] `session://threads/1`" in changes
    assert "The 2024 totals were corrected." in changes
    assert seen[-1][-1]["content"] == "2024"


def test_a_reference_comes_with_its_current_outline_unless_shown_whole(workspace) -> None:
    from types import SimpleNamespace
    from data_formulator.analyst.session_layer import SessionLayer
    app = ('// @df-app {"version": 2, "title": "Sales", "tables": ["d_sales"]}\n'
           "function Dots({ rows }) {\n  return <svg />;\n}\n\nexport default function App() {\n  return (\n"
           "    <Stack>\n      <AppHeader\n        title=\"Sales by region\"\n      />\n      <Dots rows={[]} />\n"
           "    </Stack>\n  );\n}\n")
    workspace.save_workspace_file(app.encode(), "sales.app.jsx", "text/jsx", agent_managed=True)
    state = {**json.loads(json.dumps(STATE)),
             "fileNodes": [{"id": "file-sales", "path": "sales.app.jsx", "parentNodeId": "t-sales", "createdAt": 3}]}
    agent = SimpleNamespace(workspace=workspace, _run_payload={"session_layer": SessionLayer(state, workspace)},
                            _references=[{"id": "file-sales", "label": "Sales"}])
    note = AnalystAgent._reference_note(agent)
    assert '- `files/sales.app.jsx` "Sales"' in note and "Now (15 lines, content_hash " in note
    for landmark in ("1: // @df-app", "2: function Dots", "6: export default function App", "9: <AppHeader",
                     '10: title="Sales by region"', "12: <Dots rows={[]} />"):
        assert landmark in note
    assert "<Stack>" not in note
    shown = AnalystAgent._reference_note(agent, "[ON THE CANVAS] `files/sales.app.jsx` (content_hash x)\n" + app)
    assert "Now (" not in shown and '- `files/sales.app.jsx` "Sales"' in shown


def test_the_model_stream_reports_what_the_agent_is_doing(workspace, monkeypatch) -> None:
    from types import SimpleNamespace
    from data_formulator.analyst import agent as agent_module

    def chunk(content=None, name=None, arguments=None):
        calls = None
        if name or arguments:
            calls = [SimpleNamespace(index=0, id="call_1" if name else None,
                                     function=SimpleNamespace(name=name, arguments=arguments))]
        return SimpleNamespace(choices=[SimpleNamespace(finish_reason=None,
                                                        delta=SimpleNamespace(content=content, tool_calls=calls))])

    chunks = [chunk("Plan: compare\n- [ ] load\n- [ ] chart\n"), chunk("Let me chart "), chunk("the **monthly** rates "),
              chunk("for `Construction`."), chunk(name="visualize"), chunk(arguments='{"code": "x = 1"}')]
    monkeypatch.setattr(agent_module, "_STATUS_INTERVAL", 0.0)
    agent = AnalystAgent(client=MagicMock(), workspace=workspace)
    monkeypatch.setattr(agent, "_open_stream", lambda messages, tools: iter(chunks))
    tools = [{"type": "function", "function": {"name": "visualize", "parameters": {"type": "object"}}}]
    stream, events = agent._stream_llm([], tools), []
    with pytest.raises(StopIteration) as finished:
        while True:
            events.append(next(stream))
    statuses = [event for event in events if event["type"] == "status"]
    assert statuses[0] == {"type": "status", "phase": "thinking"}
    # The plan's checklist is not narration; the sentence after it is, as it grows.
    # Short fragments wait for a few words; markdown is dropped.
    assert [event["text"] for event in statuses if event["phase"] == "narrating"] == [
        "Let me chart the monthly rates", "Let me chart the monthly rates for Construction."]
    assert statuses[-1] == {"type": "status", "phase": "writing", "tool": "visualize"}
    assert finished.value.value.choices[0].message.tool_calls[0].function.name == "visualize"


def test_an_app_being_written_streams_as_masked_lines(workspace, monkeypatch) -> None:
    from types import SimpleNamespace
    from data_formulator.analyst import agent as agent_module

    code = 'import React from "react";\n\nexport default function App() {\n\treturn <Box sx={{p: 2}}>Hi 你好</Box>;\n}\n'
    arguments = json.dumps({"title": 'Sales "overview"', "tables": ["sales"], "code": code}, ensure_ascii=False)
    # Small chunks split escapes (\n, \", \t) across deltas, as providers do.
    pieces = [arguments[i:i + 7] for i in range(0, len(arguments), 7)]
    calls = [SimpleNamespace(index=0, id="call_1", function=SimpleNamespace(name="write_app", arguments=None))]
    calls += [SimpleNamespace(index=0, id=None, function=SimpleNamespace(name=None, arguments=piece)) for piece in pieces]
    chunks = [SimpleNamespace(choices=[SimpleNamespace(finish_reason=None, delta=SimpleNamespace(
        content=None, tool_calls=[call], provider_specific_fields=None))]) for call in calls]
    monkeypatch.setattr(agent_module, "_DRAFT_INTERVAL", 0.0)
    agent = AnalystAgent(client=MagicMock(), workspace=workspace)
    monkeypatch.setattr(agent, "_open_stream", lambda messages, tools: iter(chunks))
    tools = [{"type": "function", "function": {"name": "write_app", "parameters": {"type": "object"}}}]
    stream, events = agent._stream_llm([], tools), []
    with pytest.raises(StopIteration) as finished:
        while True:
            events.append(next(stream))
    drafts = [event for event in events if event["type"] == "artifact_draft"]
    assert len(drafts) > 3
    # Spaces, tabs and line breaks keep their place; every other character is masked; the last 12 lines go (here all 6).
    assert drafts[-1] == {"type": "artifact_draft", "tool": "write_app", "title": 'Sales "overview"', "line_count": 6, "lines": [
        "xxxxxx xxxxx xxxx xxxxxxxx", "", "xxxxxx xxxxxxx xxxxxxxx xxxxx x", "  xxxxxx xxxx xxxxxxx xxxxxx xxxxxxxxx", "x", ""]}
    assert all(set("".join(event["lines"])) <= {"x", " "} for event in drafts)
    assert [len(event["lines"]) for event in drafts] == sorted(len(event["lines"]) for event in drafts)
    assert finished.value.value.choices[0].message.tool_calls[0].function.arguments == arguments
    # Other tools stream no preview.
    chunks[0].choices[0].delta.tool_calls[0].function.name = "create_file"
    tools[0]["function"]["name"] = "create_file"
    monkeypatch.setattr(agent, "_open_stream", lambda messages, tools: iter(chunks))
    assert not any(event["type"] == "artifact_draft" for event in _drain(agent._stream_llm([], tools)))
    # \uXXXX escapes split one character at a time are one masked character each.
    preview = agent_module._ArtifactDraftPreview("code")
    escaped = json.dumps({"code": "你好 x\n"})
    for end in range(len(escaped) + 1):
        preview.feed(escaped[:end])
    assert list(preview.lines) == ["xx x", ""] and preview.line_count == 2
    # A map shows its title only: its spec has no lines to show.
    map_args = json.dumps({"title": "Storm tracks", "map": {"template": "tracks", "data": {"table": "storms"}}})
    preview = agent_module._ArtifactDraftPreview(None)
    for end in range(0, len(map_args) + 1, 5):
        preview.feed(map_args[:end])
    preview.feed(map_args)
    assert [event["title"] for event in preview.event("write_map", force=True)] == ["Storm tracks"]
    assert list(preview.lines) == [""]


def _drain(stream):
    events = []
    with pytest.raises(StopIteration):
        while True:
            events.append(next(stream))
    return events


def test_the_answer_streams_as_it_is_written_and_a_note_does_not(workspace, monkeypatch) -> None:
    from types import SimpleNamespace

    def chunk(content, phase=None):
        delta = SimpleNamespace(content=content, tool_calls=None,
                                provider_specific_fields={"phase": phase} if phase else None)
        return SimpleNamespace(choices=[SimpleNamespace(finish_reason=None, delta=delta)])

    agent = AnalystAgent(client=MagicMock(), workspace=workspace)

    def run(chunks):
        monkeypatch.setattr(agent, "_open_stream", lambda messages, tools: iter(chunks))
        stream, events = agent._stream_llm([], []), []
        with pytest.raises(StopIteration):
            while True:
                events.append(next(stream))
        return events

    answer = run([chunk("**India** has ", "final_answer"), chunk("the most.", "final_answer")])
    assert [event for event in answer if event["type"] == "text_delta"] == [
        {"type": "text_delta", "channel": "answer", "content": "**India** has "},
        {"type": "text_delta", "channel": "answer", "content": "the most."}]
    assert agent._answer_streamed and not any(event.get("phase") == "narrating" for event in answer)
    # A note before a tool call, or a short note from a provider that does not mark phases, stays a status line.
    for phase in ("commentary", None):
        events = run([chunk("Let me check the coverage first.", phase)])
        assert not any(event["type"] == "text_delta" for event in events) and not agent._answer_streamed
    # A provider that marks no phases: text becomes the answer once it reads as one, all of it so far, then as written.
    answer = run([chunk("Filing pro se is allowed. "), chunk("It is more work.\n\nSo plan"), chunk(" ahead.")])
    assert [event for event in answer if event["type"] == "text_delta"] == [
        {"type": "text_delta", "channel": "answer", "content": "Filing pro se is allowed. It is more work.\n\nSo plan"},
        {"type": "text_delta", "channel": "answer", "content": " ahead."}]
    assert agent._answer_streamed
    # A long note marked as commentary, and a plan, are never the answer.
    for chunks in ([chunk("x" * 300, "commentary")], [chunk("Plan: compare\n- [ ] load\n- [ ] chart\n\nLet me start.")]):
        events = run(chunks)
        assert not any(event["type"] == "text_delta" for event in events) and not agent._answer_streamed


def test_unmarked_text_after_a_tool_call_starts_is_not_the_answer(workspace, monkeypatch) -> None:
    from types import SimpleNamespace

    call = SimpleNamespace(index=0, id="call_1", function=SimpleNamespace(name="read_file", arguments="{}"))
    chunks = [SimpleNamespace(choices=[SimpleNamespace(finish_reason=None, delta=SimpleNamespace(
                  content=content, tool_calls=calls, provider_specific_fields=None))])
              for content, calls in ((None, [call]), ("A long explanation that follows. " * 10, None))]
    agent = AnalystAgent(client=MagicMock(), workspace=workspace)
    monkeypatch.setattr(agent, "_open_stream", lambda messages, tools: iter(chunks))
    tools = [{"type": "function", "function": {"name": "read_file", "parameters": {"type": "object"}}}]
    stream, events = agent._stream_llm([], tools), []
    with pytest.raises(StopIteration):
        while True:
            events.append(next(stream))
    assert not any(event["type"] == "text_delta" for event in events) and not agent._answer_streamed


def test_a_streamed_answer_is_retracted_when_a_tool_call_follows(workspace, monkeypatch) -> None:
    from types import SimpleNamespace

    agent = AnalystAgent(client=MagicMock(), workspace=workspace)
    agent._loaded_skills = {"meta"}
    agent._run_payload = {}
    call = SimpleNamespace(id="call_1", function=SimpleNamespace(name="read_file", arguments='{"files": []}'))
    replies = [SimpleNamespace(choices=[SimpleNamespace(finish_reason="tool_calls", message=SimpleNamespace(
                   content="Here is what I found.", tool_calls=[call], reasoning_content=None, reasoning_items=[]))]),
               SimpleNamespace(choices=[SimpleNamespace(finish_reason="stop", message=SimpleNamespace(
                   content="Done.", tool_calls=None, reasoning_content=None, reasoning_items=[]))])]

    def stream_llm(messages, tools):
        agent._answer_streamed = True
        yield {"type": "text_delta", "channel": "answer", "content": "Here is"}
        return replies.pop(0)

    monkeypatch.setattr(agent, "_stream_llm", stream_llm)
    monkeypatch.setattr(agent, "_loaded_skill_tool_map", lambda: {})
    events = list(agent._tool_loop([], llm_calls_in_cycle=0, rlog=MagicMock(), input_tables=[], outer_iteration=0))
    kinds = [event["type"] for event in events]
    # The first answer was followed by a tool call: retracted, then shown as a note; the last one ends the run.
    assert kinds.index("answer_retracted") < kinds.index("thinking_text") < kinds.index("tool_start")
    assert kinds.count("answer_retracted") == 1 and events[-1]["final_text"] == "Done."


def test_opening_the_model_stream_has_a_request_timeout(workspace) -> None:
    client = MagicMock()
    client.model = "m"
    client.get_completion_with_tools.return_value = iter(["chunk"])
    agent = AnalystAgent(client=client, workspace=workspace)
    list(agent._open_stream([{"role": "user", "content": "hi"}], []))
    assert client.get_completion_with_tools.call_args.kwargs["timeout"] == 90.0


def test_a_failed_action_is_shown_to_the_user_and_its_reason_returned_to_the_agent(workspace) -> None:
    agent = AnalystAgent(client=MagicMock(), workspace=workspace)

    def failing_visualize():
        yield {"type": "error", "message": "Unknown or mismatched input source: d_result_5. Use an exact data input "
                                           "id: data:62e2:sdg4_indicators", "message_code": "agent.parseActionFailed"}
        return "[OBSERVATION – Step 1 FAILED]\n\nError: Unknown or mismatched input source: d_result_5."

    router = agent._route_skill_events(failing_visualize(), 1, [], [], "visualize")
    events = []
    with pytest.raises(StopIteration) as finished:
        while True:
            events.append(next(router))
    # Not an `error` (that ends the run in the application); a failed step with its first sentence.
    assert events == [{"type": "action_failed", "action": "visualize", "iteration": 1,
                       "message": "Unknown or mismatched input source: d_result_5.",
                       "message_code": "agent.parseActionFailed"}]
    assert "FAILED" in finished.value.value


def _overflowing_client(overflows: int, summary: str = "The user compared regions; North leads.", prompt_tokens=None,
                        error: str = "Your input exceeds the context window of this model."):
    """A model that finds the first ``overflows`` requests too long (saying ``error``), then answers "Done."
    (counting ``prompt_tokens`` input tokens); ``summary`` is what it writes when asked to summarize."""
    from types import SimpleNamespace

    def chunk(content=None, finish_reason=None):
        delta = SimpleNamespace(content=content, tool_calls=None, reasoning_content=None)
        return SimpleNamespace(choices=[SimpleNamespace(delta=delta, finish_reason=finish_reason)])

    client = MagicMock()
    client.model = "m"
    client.reasoning_effort = None
    sent: list = []
    replies = [RuntimeError(error)] * overflows + [
        iter([chunk("Done."), chunk(finish_reason="stop"),
              SimpleNamespace(choices=[], usage=SimpleNamespace(prompt_tokens=prompt_tokens))])]

    def complete(messages, **kwargs):
        sent.append([dict(message) for message in messages])
        reply = replies.pop(0)
        if isinstance(reply, Exception):
            raise reply
        return reply

    client.get_completion_with_tools.side_effect = complete
    client.get_completion.return_value.choices = [SimpleNamespace(message=SimpleNamespace(content=summary))]
    return client, sent


def test_a_request_too_long_for_the_model_continues_from_the_summary(workspace) -> None:
    store = SessionHistory(workspace)
    _long_conversation(store)
    data = store.load()
    covers = data["turn_starts"][2]
    store.store_summary("The user compared regions; North leads.", covers,
                        history_module.fingerprint(data["messages"][:covers]))
    # Too long with the earlier tool output shortened, too.
    client, sent = _overflowing_client(2)
    events = list(AnalystAgent(client=client, workspace=workspace).run(
        [], "next", session_state=json.loads(json.dumps(STATE)), conversation_id="c"))

    assert events[-1]["type"] == "completion" and events[-1]["content"]["summary"] == "Done."
    retried = sent[-1]
    assert retried[1]["content"].startswith(history_module.SUMMARY_LABEL) and "North leads" in retried[1]["content"]
    assert "question 0" not in json.dumps(retried) and "question 2" in json.dumps(retried)
    # The conversation starts over from the summary, so the next request does not resend what was too long.
    stored = store.load()
    assert stored["messages"] == retried[1:] + [{"role": "assistant", "content": "Done."}]
    assert stored["turn_starts"] == [0] and client.get_completion.call_count == 0


def test_a_request_still_too_long_summarizes_then_drops_the_earlier_conversation(workspace) -> None:
    _long_conversation(SessionHistory(workspace))
    client, sent = _overflowing_client(3)
    events = list(AnalystAgent(client=client, workspace=workspace).run(
        [], "next", session_state=json.loads(json.dumps(STATE)), conversation_id="c"))

    assert events[-1]["type"] == "completion"
    # Its own tool output first, then a summary made now, then nothing of the earlier requests.
    assert "y" * 8_000 in json.dumps(sent[0]) and "y" * 8_000 not in json.dumps(sent[1])
    assert sent[2][1]["content"].startswith(history_module.SUMMARY_LABEL) and client.get_completion.call_count == 1
    final = sent[3]
    assert "question 3" not in json.dumps(final) and "North leads" not in json.dumps(final)
    assert "[SESSION INDEX]" in json.dumps(final) and final[-1]["content"].endswith("[USER QUESTION]\n\nnext")


@pytest.mark.parametrize("error", [
    "<400> InternalError.Algo.InvalidParameter: Range of input length should be [1, 129024]",
    "Prompt exceeds max length",
    "This model's maximum context length is 128000 tokens. However, your messages resulted in 140123 tokens.",
])
def test_a_request_is_made_smaller_however_the_provider_says_it_is_too_long(workspace, error) -> None:
    _long_conversation(SessionHistory(workspace))
    client, sent = _overflowing_client(1, error=error)
    events = list(AnalystAgent(client=client, workspace=workspace).run(
        [], "next", session_state=json.loads(json.dumps(STATE)), conversation_id="c"))

    assert events[-1]["type"] == "completion" and events[-1]["content"]["summary"] == "Done."
    assert "y" * 8_000 in json.dumps(sent[0]) and "y" * 8_000 not in json.dumps(sent[1])


def test_a_response_ended_early_is_reported_for_the_reason_the_provider_gave() -> None:
    from data_formulator.error_handler import classify_and_wrap_llm_error
    from data_formulator.errors import ErrorCode
    from data_formulator.security.sanitize import classify_llm_error

    # As LiteLLM wraps it mid-stream (#547): its dump of the response matched "max...tokens" (too long).
    dump = ("Received chunk: type=<ResponsesAPIStreamEvents.RESPONSE_INCOMPLETE: 'response.incomplete'> "
            "response=ResponsesAPIResponse(top_p=0.98, max_output_tokens=None, reasoning={'context': 'all'})")
    filtered = RuntimeError("litellm.MidStreamFallbackError: litellm.APIConnectionError: AzureException "
                            "APIConnectionError - Error parsing chunk: Model response incomplete: "
                            '{"reason": "content_filter"},\n' + dump)
    assert classify_and_wrap_llm_error(filtered).code == ErrorCode.LLM_CONTENT_FILTERED
    assert "content filter blocked" in classify_llm_error(filtered)
    cut_off = ValueError('Model response incomplete: {"reason": "max_output_tokens"}')
    assert classify_and_wrap_llm_error(cut_off).code == ErrorCode.LLM_OUTPUT_LIMIT
    assert "cut off" in classify_llm_error(cut_off)
    too_long = ValueError("This model's maximum context length is 128000 tokens (120000 in max_completion_tokens).")
    assert classify_and_wrap_llm_error(too_long).code == ErrorCode.LLM_CONTEXT_TOO_LONG


def test_a_too_long_error_teaches_the_model_window() -> None:
    from data_formulator.analyst import context_budget

    context_budget.learn("a", RuntimeError("Input tokens exceed the configured limit of 272,000 tokens."))
    context_budget.learn("b", RuntimeError("This model's maximum context length is 128000 tokens. However, you "
                                           "requested 130000 tokens."))
    context_budget.learn("c", RuntimeError("Your input exceeds the context window of this model."), attempted=100_000)
    context_budget.learn("d", RuntimeError("context window exceeded"), attempted=10**7)
    assert [context_budget.window(model) for model in "abcd"] == [
        context_budget.DEFAULT_WINDOW, 128_000, 90_000, context_budget.DEFAULT_WINDOW]


def test_a_request_near_the_model_window_is_made_smaller_before_it_is_sent(workspace, monkeypatch) -> None:
    from data_formulator.analyst import context_budget
    store = SessionHistory(workspace)
    _long_conversation(store)
    data = store.load()
    covers = data["turn_starts"][2]
    store.store_summary("North leads.", covers, history_module.fingerprint(data["messages"][:covers]))
    # Under MAX_TOKENS, so continued as it is; but too long for what this model was found to take.
    monkeypatch.setitem(context_budget._learned, "m", 30_000)
    client, sent = _overflowing_client(0, prompt_tokens=24_000)
    events = list(AnalystAgent(client=client, workspace=workspace).run(
        [], "next", session_state=json.loads(json.dumps(STATE)), conversation_id="c"))

    # Sent once, without ever being refused.
    assert events[-1]["type"] == "completion" and len(sent) == 1
    assert "y" * 8_000 not in json.dumps(sent[0])
    # What the provider counted, less the estimate of the messages, is kept for the next request.
    stored = store.load()
    assert stored["overhead"] == 24_000 - history_module.estimate_tokens(sent[0][1:])


def test_the_conversation_is_summarized_sooner_for_a_model_with_a_small_window(workspace, monkeypatch) -> None:
    from data_formulator.analyst import context_budget
    store = SessionHistory(workspace)
    _long_conversation(store)
    assert store.summary_due() is None
    monkeypatch.setitem(context_budget._learned, "m", 40_000)
    store.commit("m", [{"role": "user", "content": "q"}], continued=True, overhead=14_000)
    # Far under the fixed limits, but past their shares of this window with what a request adds.
    assert store.summary_due() is not None
    assert store.load()["messages"][2]["content"].endswith(history_module._COMPACTED)
    assert store.continuable("m")[1] == "continuing"
    store.commit("m", [{"role": "user", "content": "q"}], continued=True, overhead=30_000)
    assert store.continuable("m")[1] == "history too large"
