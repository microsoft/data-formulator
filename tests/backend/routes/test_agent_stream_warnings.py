"""Warnings collected while an agent stream is silent reach the client without waiting for its next event."""

from __future__ import annotations

import json
import time
from threading import Event

import flask

from data_formulator.error_handler import collect_stream_warning
from data_formulator.routes.agents import _cancellable_agent_stream


def test_a_warning_collected_during_a_long_wait_is_sent_at_the_next_heartbeat():
    release = Event()

    def events():
        collect_stream_warning("The AI model is busy. Retrying in 10 seconds…", message_code="LLM_RATE_LIMIT_RETRY")
        release.wait(5)
        yield json.dumps({"type": "completion"}) + "\n"

    with flask.Flask(__name__).test_request_context():
        stream = _cancellable_agent_stream(events())
        started = time.monotonic()
        try:
            first = json.loads(next(stream))
            waited = time.monotonic() - started
        finally:
            release.set()
            rest = [json.loads(line) for line in stream]
    assert first["type"] == "warning"
    assert first["warning"]["message_code"] == "LLM_RATE_LIMIT_RETRY"
    assert waited < 2
    assert rest[-1]["type"] == "completion"
    assert not any(event["type"] == "warning" for event in rest)


def test_a_cancelled_stream_calls_on_cancel_at_once_and_a_finished_one_does_not():
    release = Event()
    cancelled = []

    def stuck():
        yield json.dumps({"type": "tool_start"}) + "\n"
        release.wait(5)
        yield json.dumps({"type": "late"}) + "\n"

    with flask.Flask(__name__).test_request_context():
        stream = _cancellable_agent_stream(stuck(), on_cancel=lambda: cancelled.append(release.is_set()))
        next(stream)
        stream.close()
        release.set()
        # Called while the run was still stuck, before it could reach its next event.
        assert cancelled == [False]

        finished = _cancellable_agent_stream((line for line in ["done\n"]), on_cancel=lambda: cancelled.append("finished"))
        assert list(finished) == ["done\n"] and cancelled == [False]


def test_a_slow_step_is_announced_once_and_a_quick_one_not_at_all():
    from data_formulator.error_handler import stream_step

    release = Event()

    def events():
        with stream_step("connecting", "Quick source"):
            pass
        with stream_step("connecting", "Lattice"):
            release.wait(5)
        yield json.dumps({"type": "completion"}) + "\n"

    with flask.Flask(__name__).test_request_context():
        stream = _cancellable_agent_stream(events())
        try:
            seen = []
            while not any(event["type"] == "status" for event in seen):
                seen.append(json.loads(next(stream)))
        finally:
            release.set()
            rest = [json.loads(line) for line in stream]
    statuses = [event for event in seen + rest if event["type"] == "status"]
    assert statuses == [{"type": "status", "phase": "preparing", "step": "connecting", "name": "Lattice"}]
    assert rest[-1]["type"] == "completion"
