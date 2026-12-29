# Copyright (c) Microsoft Corporation.
# Licensed under the MIT License.

"""AnalystAgent — the unified data analyst agent shell.

This is the single user-facing data agent that replaces the separate
``DataAgent`` (structured-action visualization loop) and ``ReportGenAgent``
(streaming report writer). It hosts baseline capability actions plus a registry
of **skills** that unlock additional **gated actions** on demand. See
``design-docs/35-unified-agent-skills-architecture.md`` and the action turn
model in ``design-docs/36-artifact-turn-model.md``.

Architecture (a vanilla tool-calling loop, plus the skills layer):
  - **Inspection tools** (``execute_python_script``, ``load_skill``, the workspace file tools,
    plus skill-private tools) are called via the tool-calling API to gather
    information. Parallel-safe, internal, no side effects.
  - **Committing actions** (``visualize``, ``delegate``) render a user-visible
    surface. Each returns an *observation* string that the shell feeds back as
    the action's tool-call result — the same lane an inspection tool result
    rides — so the agent reads it and decides its own next move. Always available.
  - **Gated actions** (e.g. ``write_report``) are unlocked only after their
    skill is loaded via ``load_skill``; their tool is not offered until then.

The run ends when the model commits **no action** in a turn: its final plain-text
answer *is* the completion (the frontend renders it as the run's summary). There
is no control verdict and no separate "stop" action — the agent simply stops
acting. The shell stays skill-agnostic: it partitions a response into inspection
tools vs committing actions, enforces the one-action-per-turn cardinality guard,
routes the chosen action to the owning skill's ``handle_action(...)``, feeds the
returned observation back, and forwards the channel-tagged events.
"""

import hashlib
import json
import logging
import os
import re
import contextvars
import queue
import threading
import time
import uuid
from collections import deque
from concurrent.futures import ThreadPoolExecutor, as_completed
from contextlib import nullcontext
from dataclasses import asdict, replace
from datetime import datetime, timezone as dt_timezone
from itertools import chain, count
from pathlib import Path
from types import SimpleNamespace
from typing import Any, Generator
from zoneinfo import ZoneInfo

import pandas as pd

from data_formulator.agent_config import ANALYST_EXECUTION_DEFAULTS, AnalystExecutionConfig, reasoning_effort_for
from data_formulator.agents.agent_utils import (
    accumulate_reasoning_content,
    accumulate_reasoning_items,
    attach_reasoning_content,
    ensure_output_variable_in_code,
)
from data_formulator.agents.client_utils import Client
from data_formulator.agents.tool_calls import exception_text, prepare_tool_arguments
from data_formulator.data_loader.query_runtime import check_cancelled, independent_query_workers
from data_formulator.parallel_reads import MAX_READ_WORKERS, submit_read
from data_formulator.datalake.parquet_utils import df_to_safe_records
from data_formulator.datalake.workspace_metadata import MemorySource
from data_formulator.error_handler import stream_step

from data_formulator.analyst.skills import (
    Event,
    SkillContext,
    SkillRegistry,
    ToolResult,
    build_registry,
)
from data_formulator.analyst.tools import build_tools
from data_formulator.analyst import context_budget
from data_formulator.analyst.history import SessionHistory, close_unfinished, estimate_tokens, summarize
from data_formulator.analyst.plan import RunPlan, read_plan, split_plan

# The agent's request to move a referenced request to a thread of its own (see AnalystAgent._reference_note).
# The title is taken greedily and its trailing markup stripped in Python: a lazy group before a trailing run
# backtracks quadratically on a long line.
_NEW_THREAD_LINE = re.compile(r"^[ \t>*_#]*New thread:\**[ \t]*(.*)$\n?", re.MULTILINE | re.IGNORECASE)
from data_formulator.analyst.session_files import SessionFiles, outline, render_session_context, render_turn_context
from data_formulator.analyst.session_layer import SessionLayer, load_saved_state
from data_formulator.analyst.session_layer.layer import has_seen_index
from data_formulator.analyst.tool_records import tool_call_record
from data_formulator.analyst.workspace_inputs import (
    WorkspaceInputManifest,
    build_workspace_input_manifest,
    normalize_external_references,
)

logger = logging.getLogger(__name__)

_AGENT_ID = "analyst"
_COMPACTED_NOTE = "[Earlier output shortened to fit the model's context window.]"
# How a reply the provider's content filter stopped reads (client_utils), in llm_error_text.
_FILTERED_REPLY = 'response incomplete: {"reason": "content_filter"'


# Actions whose success can complete a request on its own.
_DELIVERY_ACTIONS = frozenset({"visualize", "write_report", "write_app", "write_html_app", "write_map"})


class ModelStreamStalled(TimeoutError):
    """The model stream sent nothing within its deadline; a call has no side effects, so it can be retried."""


def _stream_deadline(name: str, default: float) -> float:
    try:
        return float(os.environ.get(name, str(default)))
    except ValueError:
        return default


_STATUS_INTERVAL = 0.4   # seconds between narration status updates
_STATUS_CHARS = 160
_STATUS_MIN_CHARS = 24   # a line still being written shows once it has a few words
# Providers that don't mark a message as the final answer (Anthropic, Chat Completions): text with no tool call
# yet streams as the answer once it is clearly more than a note before a tool call. A tool call after it retracts it.
_ANSWER_MIN_CHARS = 200
_PLAN_ROW = re.compile(r"^[ \t>]*+(?:[-*+]|\d+[.)])?[ \t]*\[[ xX]?\]|^[ \t>*_#]*plan\b", re.MULTILINE | re.IGNORECASE)


def _looks_like_answer(text: str) -> bool:
    """Whether unlabelled streaming text reads as an answer: a paragraph or more, and no plan or new-thread line,
    which are taken out of the text when it ends."""
    stripped = text.strip()
    if _NEW_THREAD_LINE.search(stripped) or _PLAN_ROW.search(stripped):
        return False
    return "\n\n" in stripped or len(stripped) >= _ANSWER_MIN_CHARS


def _status_line(text: str) -> str:
    """The latest line of the model's narration, as plain text for a status: not plan checklist rows, tables or
    code; a line still being written shows once it has a few words; long lines keep their end, cut at a word."""
    lines = text.splitlines()
    open_line = bool(lines) and not text.endswith("\n")
    for index in range(len(lines) - 1, -1, -1):
        line = lines[index].strip()
        if line.startswith(("|", "```")):
            continue
        line = re.sub(r"(\*\*|__|`)", "", line.lstrip("#>*- ")).strip()
        if not line or re.match(r"^\[[ xX]\]", line) or re.match(r"^plan\b", line, re.I):
            continue
        if index == len(lines) - 1 and open_line and len(line) < _STATUS_MIN_CHARS:
            continue
        if len(line) > _STATUS_CHARS:
            tail = line[-(_STATUS_CHARS - 1):]
            line = "…" + (tail.split(" ", 1)[1] if " " in tail else tail)
        return line
    return ""


def _failure_reason(message: str) -> str:
    """A failed action's reason in one line for the user: its first sentence, without long id lists."""
    first = re.split(r"(?<=[.!?])\s", message.strip(), maxsplit=1)[0]
    return first if len(first) <= 200 else first[:199] + "…"


def _first_chunk_deadline() -> float:
    return _stream_deadline("DF_MODEL_FIRST_CHUNK_SECONDS", 90.0)


_MAX_RETRY_AFTER_SECONDS = 60.0
_RETRY_AFTER_TEXT = re.compile(r"retry after (\d+(?:\.\d+)?)\s*(milliseconds?|ms|seconds?|secs?|s)\b", re.I)


def _retry_after_seconds(exc: BaseException) -> float | None:
    """How long a rate-limited provider asked us to wait (``retry-after-ms`` / ``retry-after`` headers,
    or "retry after N seconds" in the message), searched through wrapped exceptions; None if not said."""
    pending, seen = [exc], set()
    while pending:
        error = pending.pop(0)
        if error is None or id(error) in seen:
            continue
        seen.add(id(error))
        for headers in (getattr(error, "litellm_response_headers", None),
                        getattr(getattr(error, "response", None), "headers", None),
                        getattr(error, "headers", None)):
            if not hasattr(headers, "get"):
                continue
            try:
                if (value := headers.get("retry-after-ms")) is not None:
                    return float(value) / 1000
                if (value := headers.get("retry-after")) is not None:
                    try:
                        return float(value)
                    except ValueError:
                        from email.utils import parsedate_to_datetime
                        return max(parsedate_to_datetime(value).timestamp() - time.time(), 0.0)
            except (TypeError, ValueError, OverflowError):
                continue
        if match := _RETRY_AFTER_TEXT.search(str(error)):
            amount, unit = float(match.group(1)), match.group(2).lower()
            return amount / 1000 if unit.startswith("m") else amount
        pending += [getattr(error, "original_exception", None), error.__cause__, error.__context__]
    return None


_STREAM_END = object()


class _PrimedStream:
    """A provider stream whose first chunk is read up front; closing still closes the provider stream.

    With deadlines, a background thread reads the stream and each chunk must arrive in time: the
    first within ``deadline`` seconds, later ones within ``idle`` seconds of the previous. A provider
    stream can stall before or partway through a response (observed for minutes), and nothing else
    would end the wait."""

    def __init__(self, source, deadline: float | None = None, idle: float | None = None):
        self._source = source
        self._queue: queue.Queue | None = None
        if deadline is None:
            self._chunks = iter(source)
            self._head = [chunk for chunk in [next(self._chunks, None)] if chunk is not None]
            return
        self._queue = queue.Queue()
        self._idle = idle if idle is not None else _stream_deadline("DF_MODEL_IDLE_SECONDS", 180.0)

        def pump() -> None:
            try:
                for chunk in source:
                    self._queue.put(("chunk", chunk))
                self._queue.put(("end", None))
            except BaseException as error:  # handed to the reader
                self._queue.put(("error", error))

        threading.Thread(target=contextvars.copy_context().run, args=(pump,), daemon=True,
                         name="model-stream").start()
        first = self._next(deadline)
        self._head = [] if first is _STREAM_END else [first]
        self._ended = first is _STREAM_END

    def _next(self, timeout: float):
        try:
            kind, value = self._queue.get(timeout=timeout)
        except queue.Empty:
            self.close()
            raise ModelStreamStalled(f"Model stream timed out: nothing arrived for {timeout:g}s.") from None
        if kind == "error":
            raise value
        return _STREAM_END if kind == "end" else value

    def __iter__(self):
        if self._queue is None:
            return chain(self._head, self._chunks)
        return self._read()

    def _read(self):
        yield from self._head
        if self._ended:
            return
        while (chunk := self._next(self._idle)) is not _STREAM_END:
            yield chunk

    def close(self):
        close = getattr(self._source, "close", None)
        if close:
            try:
                close()
            except ValueError:
                pass  # still being read by the stream thread; it ends with its connection

_PROGRESS_REMINDER_INTERVAL = 16
_PROGRESS_REMINDER = (
    "[Automatic message] You have been working on {scope} for {turns} turns. Briefly take stock: what concrete "
    "results do you have, are you repeating an approach that is not working, and what is the most direct next step? "
    "If you are blocked or need a decision, {escalation}. Otherwise, continue."
)
# The user pressed Check in while the run was working, not waiting on its tasks.
_CHECK_IN_NOTE = "[Automatic message] The user asked for an update: tell them briefly where things stand, then continue."

# The always-on baseline profile. It composes concrete capability skills but
# owns no tools, actions, schemas, or handlers itself.
_META_SKILL = "meta"

# Banner stamped at the START of a loaded skill's body message. It is the single
# contract between the emitter (_load_skill_into_context) and the resume parser
# (_rehydrate_loaded_skills): they share this template + regex so they cannot
# drift, and the regex is anchored to the message start so only banners *we*
# emitted match — never the same text pasted by a user or echoed by the model.
_SKILL_LOADED_BANNER = "[SKILL LOADED: {name}]"
# Configure-skill tools for managing MCP servers; offered only where MCP is available.
MCP_SETUP_TOOLS = frozenset({"list_mcp_servers"})
_SKILL_LOADED_RE = re.compile(r"^\[SKILL LOADED: ([^\]]+)\]")
_SKILL_PRELOADED_PREFIX = "[SKILL: "
_SKILL_PRELOADED_SUFFIX = " Preloaded for this run"


def _setup_file_on_canvas(session_state: dict[str, Any] | None) -> bool:
    """Whether the canvas shows a setup file (design-docs/82) the request may be about."""
    from data_formulator.analyst.skills.configure.setup_files import setup_kind

    target = (session_state or {}).get("canvasTarget") if isinstance(session_state, dict) else None
    return (isinstance(target, dict) and target.get("type") == "file"
            and setup_kind(str(target.get("fileName") or "")) is not None)


def _unavailable_skill_note(name: str, content: str) -> str:
    """What replaces an earlier skill body whose skill this run no longer offers."""
    if name.startswith("mcp-"):
        title = re.search(r"^# MCP server: (.+)$", content, re.M)
        server = title.group(1).strip() if title else name.removeprefix("mcp-")
        return (f"The user removed or turned off the MCP server {server}; its tools are no longer available. "
                "Do not call or suggest them; if the request needs them, say the user can add or turn the server "
                "back on in Tools.")
    return "Application capability guidance is no longer available under the current policy."


_TOOL_PROGRESS_ARG_KEYS: dict[str, tuple[str, ...]] = {
    "probe_data": ("source_id", "table_key", "query"),
    "refresh_catalog": ("source_id",),
    "list_connectors": ("source_type",),
    "list_sessions": ("query",),
    "past_sessions": ("query", "session", "item", "copy"),
    "create_file": ("filename", "display_name"),
    "edit_file": ("path", "display_name"),
    "delete_items": ("items",),
    "list_files": ("path",),
    "read_file": ("files", "path", "paths"),
    "search": ("query", "path"),
    "move_file": ("path", "new_path"),
    "load_skill": ("name",),
    "create_data": ("table_name",),
    "update_data": ("table_name",),
}


def _tool_progress_args(tool_name: str, args: dict[str, Any]) -> dict[str, Any]:
    """Return model arguments safe and useful for user-facing progress."""
    progress_args = {
        key: args[key]
        for key in _TOOL_PROGRESS_ARG_KEYS.get(tool_name, ())
        if key in args
    }
    if tool_name == "probe_data" and isinstance(progress_args.get("query"), dict):
        query = progress_args["query"]
        progress_args["query"] = {
            key: query[key]
            for key in ("aggregates", "group_by", "limit")
            if key in query
        }
        filters = query.get("filters")
        if isinstance(filters, list) and filters:
            progress_args["query"]["filter_count"] = len(filters)
    return progress_args

# ── Action-argument coercion ──────────────────────────────────────────────
# Weaker models sometimes JSON-encode a nested action argument as a string
# (e.g. ``"chart": "{...}"``). Parse those back to objects before dispatch so
# the skill handler sees structured data. Required-field validation lives in the
# registry (``action_required_fields``) and the skill handler — not here.


def _rescue_unpack_json_strings(data: dict) -> None:
    """In-place: parse values that are JSON-encoded strings back to objects."""
    for key in (
        "chart", "input_sources", "input_tables", "questions", "options", "followups",
        "field_metadata", "field_display_names",
    ):
        val = data.get(key)
        if isinstance(val, str) and val.strip()[:1] in ("{", "["):
            try:
                data[key] = json.loads(val)
            except (json.JSONDecodeError, ValueError):
                pass


def _missing_action_fields(required: list[str], action_data: dict[str, Any]) -> list[str]:
    """Return missing action fields, including provenance compatibility rules."""
    missing = []
    for field in required:
        if field == "input_sources":
            if "input_sources" not in action_data and "input_tables" not in action_data:
                missing.append(field)
        elif field not in action_data or not action_data.get(field):
            missing.append(field)
    return missing


# ── Live tool-argument streaming (design-docs/36 §5) ───────────────────────
# A streaming action (only ``write_report`` today) writes its payload as a
# tool-call argument. Providers stream that argument as a growing JSON fragment
# (``delta.tool_calls[].function.arguments`` — Anthropic's ``input_json_delta``).
# This extractor pulls the *decoded* value of one top-level string key out of
# that fragment as it grows, surfacing only the newly-completed suffix each feed
# so the agent can forward it as channel ``text_delta``s. It is forgiving of a
# partial trailing escape (``\\`` or an incomplete ``\\uXXXX``): it holds those
# bytes back until the next chunk completes them, never emitting half an escape.


class _StreamingArgExtractor:
    """Incrementally extract the decoded string value of a top-level JSON key
    from a growing tool-call ``arguments`` fragment.

    ``feed`` is given the full accumulated arguments so far and returns only the
    newly-decoded suffix of the target field's value (``""`` while nothing new
    can be safely decoded yet).
    """

    def __init__(self, field: str):
        # Matches ``"field"`` then ``:`` then the opening quote of the value.
        self._open_re = re.compile(r'"' + re.escape(field) + r'"\s*:\s*"')
        self._emitted = 0

    def feed(self, args_so_far: str) -> str:
        decoded = self._decode(args_so_far)
        if decoded is None or len(decoded) <= self._emitted:
            return ""
        new = decoded[self._emitted:]
        self._emitted = len(decoded)
        return new

    def _decode(self, args: str) -> str | None:
        """Return the decoded value-so-far of the field, or ``None`` if the
        value has not started or a trailing escape is incomplete."""
        m = self._open_re.search(args)
        if not m:
            return None
        rest = args[m.end():]
        out: list[str] = []
        i, n = 0, len(rest)
        while i < n:
            ch = rest[i]
            if ch == "\\":
                if i + 1 >= n:
                    break  # dangling escape — wait for the next chunk
                out.append(rest[i:i + 2])
                i += 2
                continue
            if ch == '"':
                break  # closing quote — value complete
            out.append(ch)
            i += 1
        try:
            # Re-wrap as a JSON string literal so escapes decode correctly.
            return json.loads('"' + "".join(out) + '"')
        except (json.JSONDecodeError, ValueError):
            return None  # e.g. partial ``\\uXXXX`` — wait for more


# ── Artifact draft preview ──────────────────────────────────────────────────
# While the model writes an app or map (a long call, often 30s+), the run's draft stands for it: its title, and for an
# app the shape of its code going by (the last few lines with every visible character masked), so the user sees
# progress without half-written code. A map's spec is not shown. Reports stream readable text of their own instead.
_DRAFT_FIELDS: dict[str, str | None] = {"write_app": "code", "write_html_app": "html", "write_map": None}
_DRAFT_INTERVAL = 0.12   # seconds between artifact_draft events
_DRAFT_TITLE_RE = re.compile(r'"title"\s*:\s*"((?:[^"\\]|\\.)*)"')
_JSON_ESCAPES = {"n": "\n", "t": "\t", "r": ""}


class _ArtifactDraftPreview:
    """An artifact's title, and the masked tail of its code argument (``field``, if any), as its tool call streams in.

    Decodes only the new part of the arguments on each feed. Spaces, tabs and newlines are kept; every other
    character becomes ``x`` (the frontend draws each as a glyph).
    """

    LINES = 12
    WIDTH = 96

    def __init__(self, field: str | None):
        self._open_re = re.compile(r'"' + re.escape(field) + r'"\s*:\s*"') if field else None
        self._pos: int | None = None
        self._done = False
        self.lines: deque[str] = deque([""], maxlen=self.LINES)
        self.line_count = 1
        self.title = ""
        self._sent: tuple | None = None
        self._sent_at = 0.0

    def feed(self, args: str) -> None:
        if not self.title and (self._pos is None or self._done):
            match = _DRAFT_TITLE_RE.search(args)
            if match:
                try:
                    self.title = json.loads(f'"{match.group(1)}"')
                except ValueError:
                    pass
        if self._done or self._open_re is None:
            return
        if self._pos is None:
            match = self._open_re.search(args)
            if not match:
                return
            self._pos = match.end()
        i, n = self._pos, len(args)
        while i < n:
            ch = args[i]
            if ch == '"':
                self._done = True
                break
            if ch == "\\":
                if i + 1 >= n or (args[i + 1] == "u" and i + 6 > n):
                    break  # the rest of the escape is in the next chunk
                escape = args[i + 1]
                self._put(_JSON_ESCAPES.get(escape, "x"))
                i += 6 if escape == "u" else 2
                continue
            self._put(ch)
            i += 1
        self._pos = i
        if self._done:
            self.feed(args)  # a title written after the code

    def _put(self, ch: str) -> None:
        if ch == "\n":
            self.lines.append("")
            self.line_count += 1
            return
        if not ch:
            return
        line = self.lines[-1]
        if len(line) < self.WIDTH:
            self.lines[-1] = line + ("  " if ch == "\t" else " " if ch.isspace() else "x")

    def event(self, tool: str, force: bool = False) -> Generator[Event, None, None]:
        """An ``artifact_draft`` event when the preview changed, at most every ``_DRAFT_INTERVAL`` unless forced."""
        if self._pos is None and not self.title:
            return
        now = time.monotonic()
        if not force and now - self._sent_at < _DRAFT_INTERVAL:
            return
        state = (tuple(self.lines), self.line_count, self.title)
        if state == self._sent:
            return
        self._sent, self._sent_at = state, now
        yield {"type": "artifact_draft", "tool": tool, "title": self.title,
               "lines": list(self.lines), "line_count": self.line_count}


def now_note(timezone: str | None, now: datetime | None = None) -> str:
    """The user's date and time for a request, by the server's clock in the time zone the browser reports
    (UTC when it reports none or one this system does not know). It goes in the request, not the system
    prompt, which stays the same across a session's requests so the provider can cache it."""
    try:
        zone = ZoneInfo(timezone) if timezone else None
    except Exception:
        zone = None
    local = (now or datetime.now(dt_timezone.utc)).astimezone(zone or dt_timezone.utc)
    offset = local.strftime("%z") or "+0000"
    name = timezone if zone else "UTC"
    return (f"[NOW]\n\n{local:%A}, {local.day} {local:%B %Y}, {local:%H:%M} "
            f"({name}, UTC{offset[0]}{offset[1:3]}:{offset[3:5]}).\n\n")



# The agent's system frame — shell-owned, invariant across skills: identity, the
# tools-vs-actions contract, the skills mechanism, and the action budget /
# stop criteria. This is the agent's own contract, so it lives here as code (not
# as a skill body). ``_build_system_prompt`` fills the ``{...}`` slots via plain
# string substitution (NOT str.format — braces elsewhere stay literal). The
# always-loaded ``meta`` bundle and its included capability guidance
# is appended after this frame, unformatted, exactly like any other skill body.
SYSTEM_PROMPT = """\
You are an autonomous data analyst agent.

Help the user analyze available data, acquire missing inputs, and deliver the
requested charts, files, or reports. Read each result before choosing a dependent
step; stop when the requested work is complete.

Data Formulator is a visual analysis workspace: analyze through useful visualizations,
not only tables and prose.

## Tool Execution

- Read, discovery, computation, and skill-loading tools return evidence or
    instructions. Use their results to answer the user or choose the next step.
- File and data tools also return results, but create or revise durable workspace outputs.
- Actions deliver results or request interaction. `visualize`, `write_report`, and
    unambiguous data loads return observations so you can continue. Questions, data
    loads needing review and connector forms pause for the user.
- Plain text with no tool calls ends the run; `long_response` also finishes it.
    Choose the response form using the baseline workflows below.

Make independent tool calls together in one response: searches and reads you
already know you need, or loading a skill alongside them. Call an action alone,
with any accompanying prose: only the first action executes, and all sibling calls,
including non-action tools, are discarded. Observe its result before choosing
another action. Wait for prerequisites before dependent calls; do not claim success
from intent or a pending proposal.

## Understanding your context

{context_guide}

## Skills (load on demand)

The `[SKILL: meta]` baseline is already active. For an additional capability below,
call `load_skill` with its name, then follow the returned instructions. Its tools
and actions become available only after loading; do not reload an active skill.

{skills_block}

## Completing your work

Stop when the request is satisfied and no step of your plan is left open. If essential input or authorization is missing,
ask the user rather than repeating unsuccessful attempts without new evidence.

{agent_exploration_rules}"""


# ---------------------------------------------------------------------------
# Agent
# ---------------------------------------------------------------------------


class AnalystAgent:
    """Unified data analyst agent with baseline and on-demand skills.

    max_iterations and max_repair_attempts are accepted for compatibility
    but do not impose execution limits.
    """

    # Several independent tool calls per model response (see _open_stream).
    PARALLEL_TOOL_CALLS = True
    # Set by _stream_llm when it streamed answer text (see there).
    _answer_streamed = False

    def __init__(
        self,
        client: Client,
        workspace,
        skill_registry: SkillRegistry | None = None,
        agent_exploration_rules: str = "",
        agent_coding_rules: str = "",
        language_instruction: str = "",
        max_iterations: int | None = None,
        max_repair_attempts: int | None = None,
        identity_id: str | None = None,
        execution_config: AnalystExecutionConfig | None = None,
        workspace_id: str | None = None,
        space: str | None = None,
        mcp: bool = False,
    ):
        self.client = client
        self.workspace = workspace
        self.identity_id = identity_id
        self.workspace_id = workspace_id
        from data_formulator.configuration import browser_mode, terminal_mode
        # The space the request came from (its X-DF-Space header), or None for the standard app; only then is
        # the space skill in the registry (design-docs/69). A space adds that skill and takes no tool away: what
        # the agent may use is the deployment's, as in the standard app (design-docs/77).
        self.space = space
        # The browser, like MCP tools, needs a person at hand (approvals, signing in): interactive chats only.
        self.registry = ((skill_registry or build_registry()).with_terminal_policy(terminal_mode())
                         .with_browser_policy(browser_mode() if mcp else "off").with_space(space))
        if mcp:
            # The user's MCP servers, each a skill the agent loads when it needs it (local mode only).
            from data_formulator.mcp_servers.skill import usable_servers
            self.registry = self.registry.with_mcp_servers(*usable_servers())
        from data_formulator.mcp_servers.config import mcp_available
        if not (mcp and mcp_available()):
            self.registry = self.registry.without_tools(MCP_SETUP_TOOLS)
        # view draws in the user's browser and show_source puts a card in their conversation: runs without one
        # (workflows) do not get them.
        if not mcp:
            self.registry = self.registry.without_tools(frozenset({"view", "show_source"}))
        # Sign-ins to data providers need a person at hand, like MCP tools (design-docs/72).
        from data_formulator.accounts import accounts_available
        from data_formulator.configuration import tools_mode
        self.registry = self.registry.with_accounts_policy(
            mcp and accounts_available() and tools_mode() != "off")
        self.agent_exploration_rules = agent_exploration_rules
        self.agent_coding_rules = agent_coding_rules
        self.language_instruction = language_instruction
        config = execution_config if execution_config is not None else ANALYST_EXECUTION_DEFAULTS
        self.execution_config = replace(config, max_actions=max_iterations) if max_iterations is not None else config
        self.max_iterations = self.execution_config.max_actions

        from data_formulator.agents.reasoning_log import (
            ReasoningLogger, _NullReasoningLogger,
        )
        self._session_id = uuid.uuid4().hex[:12]
        if client is not None and getattr(client, "prompt_cache_key", "") is None:
            client.prompt_cache_key = hashlib.sha256(
                f"{identity_id}:{workspace_id or self._session_id}".encode()).hexdigest()[:32]
        if identity_id:
            try:
                self._reasoning_log = ReasoningLogger(
                    identity_id, "AnalystAgent", self._session_id,
                )
            except Exception:
                logger.warning("Failed to initialise ReasoningLogger", exc_info=True)
                self._reasoning_log = _NullReasoningLogger()
        else:
            self._reasoning_log = _NullReasoningLogger()

        # Per-run skill state (reset at the start of each run()). Skill code
        # modules themselves live in ``self.registry.skills`` and are always
        # available; ``_loaded_skills`` only tracks which skills the model has
        # been *exposed* to (tools + actions + guidance) this run.
        self._loaded_skills: set[str] = set()
        # The skills a run starts with, and how far it has shrunk its earlier conversation to fit the model
        # (see _fit_context).
        self._base_skills: set[str] = set()
        self._earlier_stage = 0
        # What a request adds to its messages, in tokens, as the provider last counted it (system prompt, tools,
        # and how far the estimate is off); None until measured.
        self._overhead: int | None = None
        # Free-form payload for skill dispatch (charts, etc.), set per run.
        self._run_payload: dict[str, Any] = {}
        # Live-streaming bookkeeping (design-docs/36 §5). ``_streamed_channels``
        # maps a committing action's tool_call_id -> the channel its argument was
        # already forwarded on during the streaming LLM call; ``_suppress_stream_channel``
        # is set just before dispatching such an action so the router drops the
        # skill's duplicate (buffered) emission of the same content.
        self._streamed_channels: dict[str, str] = {}
        # The report id announced with a streamed write_report, by tool call id: the skill delivers under it.
        self._streamed_report_ids: dict[str, str] = {}
        self._suppress_stream_channel: str | None = None
        # Trajectory indexes for the soft progress reminder: where the current request/step began and
        # where the last reminder was sent. New user input or a new workflow step resets both.
        self._progress_scope_start = 0
        self._progress_reminder_start = 0
        # The run's checklist plan, read from the agent's narration (design-docs/64).
        self._plan = RunPlan()
        # The run's turn until it joins the session's conversation (see save_unfinished).
        self._open_turn: dict[str, Any] | None = None
        self._open_turn_lock = threading.Lock()
        self._references: list[dict[str, Any]] = []
        self._placement_open = False
        self._last_run_chart_id: str | None = None

    # ------------------------------------------------------------------
    # Helpers
    # ------------------------------------------------------------------

    # Which agent a failed call is recorded under in the failure log (agents/failure_log.py).
    FAILURE_AGENT = "analyst"

    def _log_failure(self, tool: str, error: Any, args: Any = None, call_id: str | None = None) -> None:
        """Record a failed tool call or action in the cross-session failure log."""
        from data_formulator.agents.failure_log import log_failure
        log_failure(agent=self.FAILURE_AGENT, tool=tool, error=error, args=args, workspace=self.workspace,
                    model=getattr(self.client, "model", None), call_id=call_id)

    def _with_path_hint(self, error: Any) -> str:
        """A sandbox error, plus where to look when code opened a view path or an outdated data file."""
        from data_formulator.analyst.session_files import path_error_hint
        layer = (getattr(self, "_run_payload", None) or {}).get("session_layer")
        try:
            return path_error_hint(str(error), self.workspace, layer)
        except Exception:
            logger.debug("Could not add a path hint", exc_info=True)
            return str(error)

    def _explore_ns_dir(self) -> Path:
        """Directory for cross-turn namespace serialisation."""
        return self.workspace.confined_internal.root / "explore_ns"

    def _legal_actions(self) -> frozenset[str]:
        """The set of committing actions currently legal to emit.

        Every legal action is owned by an active concrete skill. ``meta`` is
        always loaded and activates its included baseline capabilities; a gated
        skill's actions become legal once that profile is loaded.
        """
        legal: set[str] = set()
        for name in self.registry.expanded_names(self._loaded_skills):
            meta = self.registry.metas.get(name)
            if meta:
                legal.update(meta.action_names)
        return frozenset(legal)

    def _system_skills(self) -> set[str]:
        """Skills whose guidance is part of the system prompt: fixed for the deployment, not the request."""
        return set()

    def _preload_messages(self, skills: set[str]) -> list[dict]:
        """Skill messages for skills a request needs before its first call and does not have yet."""
        messages = []
        for name in sorted(skills - self._loaded_skills):
            ok, _, message = self._build_skill_body_message(name)
            if ok and message is not None:
                messages.append(message)
        return messages

    def _initial_loaded_skills(
        self,
        workspace_inputs: WorkspaceInputManifest,
        session_state: dict[str, Any] | None = None,
    ) -> set[str]:
        """Return the skill gates that must be open before the first LLM call.

        Each rule reads the session, not the wording of the request: loading a skill on demand costs a model
        turn, while a preloaded one only costs its tokens.

        - A session with no data or files preloads ``connected_data``, ``configure`` and, where it exists,
          ``terminal``: such a request starts by acquiring data or setting up a source.
        - A setup file on the canvas (a connection, MCP servers or a workflow, design-docs/82) preloads
          ``configure``, to revise that file in place.
        - A space's request preloads ``space``, which nearly every question there starts from (design-docs/69).

        What else is on the canvas is not used: preloading app guidance while an app was open pulled some chart
        requests into editing the app (design-docs/68).
        """
        wanted: set[str] = set()
        if workspace_inputs is not None and not workspace_inputs.data and not workspace_inputs.files:
            wanted |= {"connected_data", "configure", "terminal"}
        if _setup_file_on_canvas(session_state):
            wanted.add("configure")
        if self.space:
            wanted.add("space")
        return {_META_SKILL} | {name for name in wanted if self.registry.has(name)}

    # ------------------------------------------------------------------
    # Public API
    # ------------------------------------------------------------------

    def run(
        self,
        input_tables: list[dict[str, Any]],
        user_question: str,
        trajectory: list[dict] | None = None,
        completed_step_count: int = 0,
        attached_images: list[str] | None = None,
        charts: list[dict[str, Any]] | None = None,
        scratch_files: list[str] | None = None,
        conversation_id: str = "",
        external_references: list[dict[str, Any]] | None = None,
        session_state: dict[str, Any] | None = None,
        references: list[dict[str, Any]] | None = None,
        timezone: str | None = None,
    ) -> Generator[dict[str, Any], None, None]:
        """Run the unified analyst loop.

        Yields event dicts with ``type`` in:
            ``"action"``        – the agent's committed action (for UI)
            ``"result"``        – a visualization result (data + chart)
            ``"tool_start"`` / ``"tool_result"`` – inspection tool activity
            ``"skill_loaded"``  – a skill's gate opened
            ``"completion"``    – the run's final answer (ends the run)
            ``"error"``         – error information

        The run ends when the model commits no action in a turn: its final
        plain-text answer is emitted as the ``completion`` event.
        """
        rlog = self._reasoning_log
        session_start_time = time.time()
        total_llm_calls = 0
        completed_steps: list[dict[str, Any]] = []
        iteration = completed_step_count
        final_status = "success"
        workspace_files = sorted(
            self.workspace.list_workspace_files(), key=lambda item: item.name.lower(),
        )
        workspace_inputs = build_workspace_input_manifest(
            input_tables,
            workspace_files,
            self.workspace,
        )

        # Reset per-run skill + payload state. ``meta`` includes the workspace
        # capability for both existing inputs and new data loading. Other gated
        # skills are added as the model loads them. The payload carries
        # everything a dispatched skill handler needs to build its own context
        # (e.g. the report skill's chart and thread context).
        preloads = self._initial_loaded_skills(workspace_inputs, session_state)
        self._loaded_skills = {_META_SKILL} | (self._system_skills() & preloads)
        self._base_skills = set(self._loaded_skills)
        self._earlier_stage, self._overhead = 0, None
        self._run_payload = {
            # Artifacts the agent may replace to fix one the user wants fixed, and this run's own
            # (skill contexts copy the payload but share this dict), see analyst/replacement.py.
            "run_artifacts": {},
            # What the session holds, for delete_items (see analyst/deletion.py).
            # The session as agent-shaped views (design-docs/61): the browser's state, or the saved one
            # for runs without a browser.
            "session_layer": SessionLayer(
                session_state if isinstance(session_state, dict) else load_saved_state(self.identity_id, self.workspace_id),
                self.workspace),
            "input_tables": input_tables,
            "external_references": normalize_external_references(external_references),
            "workspace_inputs": workspace_inputs,
            "scratch_files": self.workspace.list_scratch_files(),
            "charts": charts or [],
            "identity_id": self.identity_id,
            "workspace_id": self.workspace_id,
            "conversation_id": conversation_id,
            # The space this run belongs to; the space skill's handlers act only for it.
            "space": self.space if self.registry.has("space") else None,
            # Skill instances are registry singletons, so mutable per-run state
            # belongs here. SkillContext receives shallow payload copies; this
            # nested mapping intentionally remains shared across tool calls in
            # one run and is replaced at the beginning of the next run.
            "skill_state": {},
        }

        try:
            rlog.log(
                "session_start",
                agent="AnalystAgent",
                session_id=self._session_id,
                user_question=user_question,
                input_tables=[t.get("name", "") for t in input_tables],
                model=self.client.model,
                execution_config=asdict(self.execution_config),
                rules_injected=[
                    r for r in [self.agent_exploration_rules, self.agent_coding_rules] if r
                ],
            )

            resuming = trajectory is not None
            # The session's conversation (design-docs/63): a request continues it when it can.
            history = SessionHistory(self.workspace) if self.workspace is not None and hasattr(
                self.workspace, "confined_scratch") else None
            continued, turn_start, self._run_end, self._delivered = False, None, None, False
            self._plan = RunPlan()
            # Earlier results the request is about; with one, the run may move it to a new thread (_read_placement).
            self._references = [item for item in references or [] if isinstance(item, dict) and item.get("id")]
            self._placement_open = bool(self._references)
            # The user's time zone (from the browser), for the request's [NOW].
            self._timezone = timezone if isinstance(timezone, str) else None
            if trajectory is None:
                stored, why = history.continuable(self.client.model) if history else (None, "no workspace")
                if stored is None:
                    ns_dir = self._explore_ns_dir()
                    if ns_dir.exists():
                        import shutil
                        shutil.rmtree(ns_dir, ignore_errors=True)
                else:
                    self._rehydrate_loaded_skills(stored)
                    continued = True
                logger.info("[AnalystAgent] %s", f"continuing the session's conversation ({why})" if continued
                            else f"fresh start ({why})")
                trajectory = self._build_initial_messages(
                    user_question, attached_images=attached_images, scratch_files=scratch_files,
                    history=stored, preloads=self._preload_messages(preloads),
                    # A conversation that does not show the session (it was summarized) gets it whole.
                    full_context=stored is not None and not has_seen_index(stored),
                )
                turn_start = 1 + len(stored or [])
                rlog.log(
                    "context_built",
                    continued=continued,
                    system_prompt_tokens=len(trajectory[0].get("content", "")) // 4 if trajectory else 0,
                    user_msg_tokens=len(str(trajectory[1].get("content", ""))) // 4 if len(trajectory) > 1 else 0,
                    total_tables=len(input_tables),
                )
            else:
                self._rehydrate_loaded_skills(trajectory)
                system_message = {"role": "system", "content": self._build_system_prompt(
                    has_attached_images=bool(attached_images),
                )}
                if trajectory and trajectory[0].get("role") == "system":
                    trajectory[0] = system_message
                else:
                    trajectory.insert(0, system_message)

            if resuming:
                paused = history.take_paused(conversation_id) if history else None
                if paused is not None:
                    continued, turn_start = bool(paused.get("continued")), int(paused.get("start") or 1)
                # What changed in the session while the run was paused, before the user's reply.
                changes = render_turn_context(
                    SimpleNamespace(workspace=self.workspace, payload=self._run_payload), trajectory)
                at = max((index for index, message in enumerate(trajectory) if message.get("role") == "assistant"),
                         default=len(trajectory) - 1) + 1
                # Tool results stay right after the call they answer.
                while at < len(trajectory) and trajectory[at].get("role") == "tool":
                    at += 1
                trajectory[at:at] = [*self._preload_messages(preloads), {"role": "user", "content": changes}]
            self._reset_progress_reminder(trajectory)
            with self._open_turn_lock:
                self._open_turn = {"history": history, "trajectory": trajectory, "start": turn_start,
                                   "continued": continued, "conversation_id": conversation_id} \
                    if history is not None and turn_start is not None else None

            def commit() -> None:
                if (turn := self._take_open_turn()) is not None:
                    # A run that dropped its earlier conversation to fit the model moved its turn's start.
                    history.commit(self.client.model, trajectory[turn["start"]:], continued=turn["continued"],
                                   overhead=self._overhead)
                    self._refresh_summary(history)

            while True:
                iteration += 1

                # --- THINK: call LLM with tools, get the next action ------
                t_start = time.time()
                action = None
                action_reason = "ok"
                action_error = ""
                action_error_code = None
                final_text = ""
                action_narration = ""
                action_tool_call_id = None
                for event in self._get_next_action(trajectory, input_tables, outer_iteration=iteration):
                    if event.get("type") == "agent_action":
                        action = event.get("action_data")
                        action_reason = event.get("reason", "ok")
                        action_error = event.get("error_message", "")
                        action_error_code = event.get("error_code")
                        final_text = event.get("final_text", "")
                        action_narration = event.get("narration", "")
                        action_tool_call_id = event.get("tool_call_id")
                        total_llm_calls += event.get("llm_calls", 0)
                    else:
                        yield event
                logger.info("[AnalystAgent] iteration %d total=%.2fs reason=%s",
                            iteration, time.time() - t_start, action_reason)

                if action is None:
                    # ── No committing action → the run is over ────────────────
                    # The normal close: the model answered in plain text and
                    # committed nothing. That final text IS the completion (the
                    # frontend renders it as the run's summary). An LLM API error
                    # is fatal.
                    if action_reason == "llm_error":
                        final_status = "llm_error"
                        self.save_unfinished(error=action_error or "LLM API error")
                        # The classified provider error is user-safe; the generic code would hide it.
                        yield self._error_event(
                            iteration,
                            action_error or "LLM API error",
                            message_code="" if action_error else "agent.llmApiError",
                            error_code=action_error_code,
                        )
                        self._log_session_end(rlog, final_status, iteration, total_llm_calls, session_start_time)
                        return

                    final_status = "success"
                    commit()
                    yield {
                        "type": "completion",
                        "iteration": iteration,
                        "status": final_status,
                        "content": {
                            "summary": final_text,
                            "total_steps": len(completed_steps),
                        },
                    }
                    self._log_session_end(rlog, final_status, iteration, total_llm_calls, session_start_time)
                    return

                action_type = action.get("action")
                logger.info(f"[AnalystAgent] Iteration {iteration}: action={action_type}")

                # --- GATE: every action is owned by a concrete skill; that
                #     owner must be active directly or through a loaded bundle.
                owner = self.registry.action_owner(action_type)
                if owner is None:
                    legal = ", ".join(sorted(self._legal_actions()))
                    self._log_failure(str(action_type), f"[ERROR] Unknown action '{action_type}'", action, action_tool_call_id)
                    self._set_action_observation(
                        trajectory, action_tool_call_id,
                        f"[ERROR] Unknown action '{action_type}'. Choose one of: "
                        f"{legal}, or load a skill that unlocks the action you need.",
                    )
                    yield self._error_event(
                        iteration, f"Unknown action: {action_type}",
                        message_code="agent.unknownAction",
                    )
                    continue
                if not self.registry.is_active(self._loaded_skills, owner):
                    # Gate closed — tell the model to load the skill, no execution.
                    self._set_action_observation(
                        trajectory, action_tool_call_id,
                        f"[GATED] The '{action_type}' action requires the "
                        f"'{owner}' skill. Call load_skill(\"{owner}\") first, "
                        "follow its instructions, then emit the action again.",
                    )
                    rlog.log("action_gated", action=action_type, skill=owner,
                             iteration=iteration)
                    continue

                # --- DISPATCH: the owning skill renders the action and RETURNS
                #     an observation string; the shell feeds it back as the
                #     action's tool-call result (the same lane an inspection tool
                #     result rides), then loops so the agent reads it and decides
                #     its own next move. There is no control verdict.
                # If this action's argument was streamed live during the LLM call
                # (e.g. write_report), tell the router to drop the skill's
                # duplicate buffered emission of the same content.
                self._suppress_stream_channel = self._streamed_channels.get(
                    action_tool_call_id
                )
                if action_type == "write_report" and action_tool_call_id in self._streamed_report_ids:
                    action["report_id"] = self._streamed_report_ids[action_tool_call_id]
                self._last_run_chart_id = None
                try:
                    observation = yield from self._dispatch_skill_action(
                        owner, action_type, action, trajectory, iteration, completed_steps,
                        narration=action_narration,
                    )
                finally:
                    self._suppress_stream_channel = None
                self._set_action_observation(
                    trajectory, action_tool_call_id, observation,
                )
                from data_formulator.agents.failure_log import observation_failure
                if (failure := observation_failure(observation)) is not None:
                    self._log_failure(action_type, failure, action, action_tool_call_id)
                if action_type in _DELIVERY_ACTIONS and observation and not observation.lstrip().startswith("[ERROR]"):
                    self._delivered = True
                    result_id = (self._last_run_chart_id or action_type) if action_type == "visualize" else action_type
                    if self._plan.record(action.get("plan_step"), result_id):
                        yield self._plan.event(revised=False)

                if observation is None:
                    # ── Terminal action → the run pauses ──────────────────────
                    # A handler that returns no observation (``interact``) has
                    # nothing for the agent to react to: it already yielded its
                    # own terminal surface (a question widget) and the run waits
                    # for the user. Stop here; their next message starts a fresh
                    # turn. No completion event — the interact event is the close.
                    # A deliverable that completed the run joins the conversation; a pause
                    # joins it when its resumed run finishes.
                    if self._run_end == "interact":
                        if (turn := self._take_open_turn()) is not None:
                            history.remember_paused(conversation_id, turn["start"], turn["continued"])
                    else:
                        commit()
                    self._log_session_end(
                        rlog, "success", iteration, total_llm_calls, session_start_time,
                    )
                    return

                continue
        except GeneratorExit:
            self.save_unfinished()
            raise
        except Exception as exc:
            self.save_unfinished(error=str(exc) or type(exc).__name__)
            raise
        finally:
            rlog.close()

    def _refresh_summary(self, history: SessionHistory) -> None:
        """Keep the conversation's summary ready, in the background, for when it is too large to resend."""
        try:
            due = history.summary_due()
        except Exception:
            logger.debug("Could not check the conversation's summary", exc_info=True)
            return
        if due is None:
            return
        client = self.client

        def work() -> None:
            try:
                history.store_summary(summarize(client, due["previous"], due["messages"]), due["covers"],
                                      due["fingerprint"])
            except Exception:
                logger.warning("Could not summarize the conversation", exc_info=True)

        threading.Thread(target=contextvars.copy_context().run, args=(work,), daemon=True,
                         name="summarize-conversation").start()

    def _take_open_turn(self) -> dict[str, Any] | None:
        """The run's turn, taken once: by its commit, its pause, or save_unfinished."""
        with self._open_turn_lock:
            turn, self._open_turn = self._open_turn, None
        return turn

    def save_unfinished(self, error: str | None = None) -> None:
        """Keep a run that did not finish (stopped by the user, a lost connection, or an error) in the session's
        conversation, so the next request continues from its work instead of redoing it. Safe to call from the
        request's thread while the run is still unwinding; a run that already joined the conversation is left alone."""
        turn = self._take_open_turn()
        if turn is None:
            return
        history, start = turn["history"], turn["start"]
        if self._run_end == "interact":
            history.remember_paused(turn["conversation_id"], start, turn["continued"])
            return
        messages = [dict(message) for message in list(turn["trajectory"])[start:]]
        if messages:
            history.commit(self.client.model, close_unfinished(messages, self._unfinished_note(error)),
                           continued=turn["continued"], overhead=self._overhead)

    def _unfinished_note(self, error: str | None) -> str:
        how = f"ended on an error ({error.strip()[:300]})" if error else "was stopped (by the user or a lost connection)"
        open_steps = "; ".join(f"{number}) {item.text}" for number, item in enumerate(self._plan.items, start=1)
                               if item.status == "open")
        return (f"[RUN NOT FINISHED] This request {how} before it finished; any call above without a result was "
                "cut off. What it did still holds (results, saved files, open browser tabs); Python variables are gone."
                + (f" Plan steps left open: {open_steps}." if open_steps else "")
                + " Build on this work rather than starting over, unless the user asks for something else.")

    # ------------------------------------------------------------------
    # Skill loading + dispatch
    # ------------------------------------------------------------------

    def _rehydrate_loaded_skills(self, trajectory: list[dict]) -> None:
        """Re-open skill gates for bodies still present in a resumed trajectory.

        A skill is "loaded" iff its ``[SKILL LOADED: <name>]`` body is in
        context. On resume ``_loaded_skills`` has just been reset to ``{meta}``,
        so scan the (persisted) trajectory for those banners and re-add every
        known skill whose body survived. Unknown names are ignored — only the
        registry decides what is real.

        The match is anchored to the start of the message (see
        ``_SKILL_LOADED_RE``): our emitter always stamps the banner at position
        0, so a user-pasted or model-echoed ``[SKILL LOADED: ...]`` sitting
        mid-message will not spuriously open a gate.
        """
        for message in trajectory:
            content = message.get("content")
            if not isinstance(content, str):
                continue
            m = _SKILL_LOADED_RE.match(content)
            if m:
                name = self.registry.canonical_name(m.group(1).strip())
                if self.registry.has(name):
                    self._loaded_skills.add(name)
                    body = self.registry.load_body(name)
                    # Refresh guidance that changed (e.g. workflow schemas or terminal policy); unchanged messages stay byte-identical,
                    # so the provider's cache of the conversation still applies.
                    if name in {"terminal", "workspace", "connected_data", "configure"} and body not in content:
                        message["content"] = _SKILL_LOADED_BANNER.format(name=name) + "\n" + body
                else:
                    message["content"] = _unavailable_skill_note(name, content)
            for candidate in content.split(_SKILL_PRELOADED_PREFIX)[1:]:
                name, separator, remainder = candidate.partition("]")
                if not separator or not remainder.startswith(_SKILL_PRELOADED_SUFFIX):
                    continue
                name = self.registry.canonical_name(name.strip())
                if self.registry.has(name):
                    self._loaded_skills.add(name)

    def _load_skill_into_context(
        self, name: str, trajectory: list[dict],
    ) -> tuple[bool, str]:
        """Load a skill's ``SKILL.md`` body into the trajectory.

        Returns ``(ok, message)``. On success the body is appended as a user
        message and ``name`` is recorded in ``_loaded_skills``; the gated
        actions it declares become legal. Idempotent — loading twice is a no-op.

        Convenience wrapper around :meth:`_build_skill_body_message` that appends
        the body immediately. Prefer the builder directly when loading inside a
        tool-call round, where the body must be appended *after* the tool-result
        messages (an assistant ``tool_calls`` turn must be immediately followed
        by its tool responses — see the readonly loop in ``_tool_loop``).
        """
        ok, message, body_msg = self._build_skill_body_message(name)
        if ok and body_msg is not None:
            trajectory.append(body_msg)
        return ok, message

    def _build_skill_body_message(
        self, name: str,
    ) -> tuple[bool, str, dict | None]:
        """Resolve a skill's body into a ``user`` message *without* appending it.

        Returns ``(ok, message, body_msg)``. On success ``name`` is recorded in
        ``_loaded_skills`` (so the gated actions become legal immediately) and
        ``body_msg`` is the user turn the caller must append to the trajectory;
        the caller controls *when* it lands so message ordering stays
        provider-valid. Idempotent — loading twice yields ``body_msg=None``.
        """
        requested_name = name
        name = self.registry.canonical_name(name)
        if not self.registry.has(name):
            return False, f"Unknown skill: {requested_name!r}", None
        if name in self._loaded_skills:
            return True, f"Skill '{name}' already loaded.", None
        try:
            body = self.registry.load_body(name)
        except Exception as e:
            logger.warning("[AnalystAgent] Failed to load skill body %s", name, exc_info=True)
            return False, f"Failed to load skill {name!r}: {e}", None

        meta = self.registry.metas[name]
        unlocks = ", ".join(meta.action_names) if meta.action_names else "(none)"
        tool_names = [
            spec.get("function", {}).get("name")
            for spec in self.registry.tools_for([name])
        ]
        tool_names = [t for t in tool_names if t]
        tools_line = (
            f" New tools available: {', '.join(tool_names)}.\n" if tool_names else ""
        )
        # Mirror the ``[SKILL: <name>]`` header the baseline body gets in
        # _build_system_prompt, so every capability bundle reads as one family —
        # here ``[SKILL LOADED: <name>]`` marks one that just became active. The
        # banner is built from the shared template so resume-time rehydration
        # (_rehydrate_loaded_skills) parses exactly what we emit here.
        body_msg = {
            "role": "user",
            "content": (
                f"{_SKILL_LOADED_BANNER.format(name=name)} You can now use the action(s): {unlocks}.\n"
                f"{tools_line}\n"
                f"{body}"
            ),
        }
        self._loaded_skills.add(name)
        return True, f"Skill '{name}' loaded; unlocked: {unlocks}.", body_msg

    def _dispatch_skill_action(
        self,
        skill_name: str,
        action_type: str,
        action: dict[str, Any],
        trajectory: list[dict],
        iteration: int,
        completed_steps: list[dict[str, Any]],
        narration: str = "",
    ) -> Generator[Event, None, str | None]:
        """Render a skill's action via ``handle_action`` and return its
        observation string (or ``None``).

        The skill does the *processing* (validate, run, emit events) and yields
        events back; this method *routes* those events to the caller — stamping
        ``iteration``, tracking completed visualization steps, and enriching the
        delegate event with the resumability fields the frontend needs — then
        returns the skill's observation. The shell feeds that observation back as
        the action's tool-call result (see ``_set_action_observation``).

        The skill is always instantiated (eager registry build), so this only
        fails if a skill declares an action in its ``SKILL.md`` but ships no
        executable handler — a config error: the shell yields its own ``error``
        event and returns an observation describing the failure.
        """
        rlog = self._reasoning_log
        skill = self.registry.get_skill(skill_name)
        if skill is None or not hasattr(skill, "handle_action"):
            logger.warning(
                "[AnalystAgent] Skill %r unlocks action %r but has no handle_action.",
                skill_name, action_type,
            )
            rlog.log("action_execution", action=action_type, status="no_handler",
                     iteration=iteration, skill=skill_name)
            yield self._error_event(
                iteration,
                f"Skill '{skill_name}' has no handler for '{action_type}'.",
                message_code="agent.skillNoHandler",
            )
            return (
                f"[SKILL ERROR] The '{skill_name}' skill cannot render "
                f"'{action_type}'. Choose an available action instead."
            )

        ctx = SkillContext(
            client=self.client,
            workspace=self.workspace,
            language_instruction=self.language_instruction,
            trajectory=trajectory,
            payload={
                **self._run_payload,
                "completed_step_count": len(completed_steps),
                # The prose the model wrote alongside this action — its own
                # words, not a field we asked it to fill in.
                "action_narration": narration,
            },
            runtime=self,
        )
        rlog.log("action_execution", action=action_type, status="ok",
                 iteration=iteration, skill=skill_name)
        # Unlike inspection tools, actions need not emit a tool_start before blocking.
        with stream_step("action", action_type):
            gen = skill.handle_action(action_type, action, ctx)
            observation = yield from self._route_skill_events(
                gen, iteration, trajectory, completed_steps, action_type,
            )
        if "workspace_inputs" in ctx.payload:
            self._run_payload["workspace_inputs"] = ctx.payload["workspace_inputs"]
        return observation

    def _route_skill_events(
        self,
        gen: Generator[Event, None, str | None],
        iteration: int,
        trajectory: list[dict],
        completed_steps: list[dict[str, Any]],
        action: str = "",
    ) -> Generator[Event, None, str | None]:
        """The shell's router: a skill yields events to *here* (never straight
        to the frontend), and this is the single place that decides what to
        forward upstream — re-yielding each event after enriching it with
        shell-owned bookkeeping — then returns the skill's observation string.

        Concretely it:
        - stamps ``iteration`` on every event;
        - records each ``result`` event as a completed visualization step;
        - enriches ``delegate`` / ``interact`` events (both pause the run) with
          the stripped trajectory + completed-step count needed to resume.

        It is free to transform or drop events; skills stay decoupled from the
        wire protocol and the routing policy.

        Suppression: when the committing action's argument was already streamed
        live (``_suppress_stream_channel`` set by ``run``), the skill's later
        *buffered* re-emission of the same content — its ``action`` event and the
        ``text_delta`` on that channel — is dropped here so the frontend sees the
        content exactly once (design-docs/36 §5).

        Recoverable errors: every ``error`` event a skill yields is paired with a
        returned observation string (e.g. visualize's "chart fields not found",
        a malformed ``ask_user`` payload). That observation is fed back to the
        agent as the action's tool-call result, so the agent sees the failure and
        self-corrects on the next iteration. They do not end the run, so they are
        forwarded as ``action_failed`` (the action and a one-line reason), which the
        application shows as a failed step instead of a silent retry. Only fatal,
        run-ending errors (LLM API failures) are emitted as ``error``, directly by
        ``run`` outside this router.
        """
        suppress_channel = self._suppress_stream_channel
        try:
            ev = next(gen)
            while True:
                ev.setdefault("iteration", iteration)
                etype = ev.get("type")
                drop = (
                    etype == "error"
                    or (bool(suppress_channel) and (
                        etype == "action"
                        or (etype == "text_delta" and ev.get("channel") == suppress_channel)
                    ))
                )
                if etype in ("completion", "interact"):
                    self._run_end = etype
                if etype == "error":
                    yield {"type": "action_failed", "action": action, "iteration": iteration,
                           "message": _failure_reason(str(ev.get("message") or "")),
                           **({"message_code": ev["message_code"]} if ev.get("message_code") else {})}
                if not drop:
                    if etype == "result":
                        content = ev.get("content", {}) or {}
                        result = content.get("result") or {}
                        completed_steps.append({
                            "display_instruction": content.get("question", ""),
                            "code": result.get("code", ""),
                        })
                    elif etype == "interact":
                        # Pauses need trajectory and step count for resume.
                        ev.setdefault("trajectory", self._strip_images(trajectory))
                        ev.setdefault("completed_step_count", len(completed_steps))
                    yield ev
                ev = gen.send(None)
        except StopIteration as stop:
            return stop.value  # the skill's observation string (or None)
        finally:
            gen.close()

    def _set_action_observation(
        self, messages: list[dict], tool_call_id: str | None, observation: str | None,
    ) -> None:
        """Feed an action's observation back as its tool-call result.

        The committing action was recorded as an assistant tool call answered by
        an empty placeholder ``tool`` message (see ``_commit_action``); fill that
        placeholder with the skill's observation so the agent reads it exactly
        like an inspection tool result. Falls back to appending a user message if
        the id is missing (safety).
        """
        text = observation if observation else "ok"
        if tool_call_id:
            for msg in reversed(messages):
                if msg.get("role") == "tool" and msg.get("tool_call_id") == tool_call_id:
                    msg["content"] = text
                    return
        messages.append({"role": "user", "content": text})

    # ------------------------------------------------------------------
    # Runtime facade — execution substrate exposed to skills via ctx.runtime
    # ------------------------------------------------------------------

    def run_visualize_code(self, **kwargs) -> dict[str, Any]:
        """Public alias so skills can run visualize code via ``ctx.runtime``."""
        return self._run_visualize_code(**kwargs)

    def register_run_chart(
        self,
        transform_result: dict[str, Any],
        chart_spec: dict[str, Any],
    ) -> None:
        """Register a chart created mid-run so gated skills (e.g. report) can
        reference and inspect it within the same run.

        The entry mirrors the shape the frontend forwards for pre-existing charts
        (``chart_id`` / ``chart_type`` / ``encodings`` / ``table_ref``), so a report
        edit may embed it. The agent reads the chart as ``session://charts/<id>``
        (added to the session layer below). The mutation lands on
        ``self._run_payload['charts']`` so the next dispatched skill ctx sees it.
        """
        chart_id = transform_result.get("chart_id")
        self._last_run_chart_id = chart_id
        if not chart_id:
            return
        content = transform_result.get("content", {}) or {}
        table_name = (content.get("virtual", {}) or {}).get("table_name", "")
        charts = self._run_payload.setdefault("charts", [])
        if any(c.get("chart_id") == chart_id for c in charts):
            return
        charts.append({
            "chart_id": chart_id,
            "chart_type": chart_spec.get("type") or chart_spec.get("chart_type") or "Unknown",
            "encodings": dict(chart_spec.get("encodings", {}) or {}),
            "table_ref": table_name,
        })
        # Editable as a session file for the rest of the run (when its type is a catalog name).
        from data_formulator.analyst.session_edits import chart_catalog
        from data_formulator.analyst.session_layer import session_layer
        chart_type = chart_spec.get("chart_type") or chart_spec.get("type")
        layer = session_layer(self._run_payload)
        if layer is not None and chart_type in chart_catalog()["chart_types"]:
            goal = transform_result.get("refined_goal", {}) or {}
            encodings = {channel: (value if isinstance(value, dict) else {"field": value})
                         for channel, value in (chart_spec.get("encodings") or {}).items() if value}
            spec = {"chart_type": chart_type, "table": table_name,
                    **{key: goal[key] for key in ("title", "subtitle") if goal.get(key)},
                    "encodings": encodings, **({"config": chart_spec["config"]} if chart_spec.get("config") else {})}
            layer.add_run_chart(chart_id, spec, [str(column) for column in goal.get("output_fields") or []])

    def run_explore_code(
        self, code: str, input_tables: list[dict[str, Any]], output_variable: str | None = None,
    ) -> dict[str, Any]:
        """Public alias so skills can run explore code via ``ctx.runtime``."""
        return self._run_explore_code(code, input_tables, output_variable=output_variable)

    def materialize_memory_table(
        self,
        code: str,
        output_variable: str,
        name: str,
        sources: list[MemorySource],
        *,
        description: str | None = None,
        memory_id: str | None = None,
    ) -> dict[str, Any]:
        """Run code and persist one named DataFrame as workspace memory."""
        from data_formulator.sandbox import create_sandbox

        code, _, _ = ensure_output_variable_in_code(code, output_variable)
        try:
            from flask import current_app
            sandbox_mode = current_app.config.get("CLI_ARGS", {}).get("sandbox", "local")
        except (ImportError, RuntimeError):
            sandbox_mode = "local"

        try:
            result = create_sandbox(sandbox_mode).run_python_code(
                code=code,
                workspace=self.workspace,
                output_variable=output_variable,
            )
            if result.get("status") != "ok":
                return {
                    "status": "error",
                    "error": self._with_path_hint(result.get("content", "Unknown error")),
                }
            frame = result.get("content")
            if not isinstance(frame, pd.DataFrame):
                return {
                    "status": "error",
                    "error": f"{output_variable} must be a pandas DataFrame",
                }
            memory = self.workspace.write_memory_table(
                frame,
                name,
                sources=sources,
                description=description,
                memory_id=memory_id,
            )
            return {
                "status": "ok",
                "memory": {
                    "id": memory.id,
                    "name": memory.name,
                    "kind": memory.kind,
                    "path": f"memory/{memory.filename}",
                    "content_hash": memory.content_hash,
                    "row_count": memory.row_count,
                    "columns": [column.name for column in memory.columns],
                    "source_count": len(memory.sources),
                },
            }
        except Exception as exc:
            logger.warning("[AnalystAgent] Saving table memory failed", exc_info=exc)
            return {"status": "error", "error": str(exc)}

    # ------------------------------------------------------------------
    # Sandbox execution substrate
    # ------------------------------------------------------------------

    def _run_explore_code(
        self,
        code: str,
        input_tables: list[dict[str, Any]],
        output_variable: str | None = None,
    ) -> dict[str, Any]:
        """Run explore code in sandbox, capturing stdout."""
        capture_code = (
            "import io as _io, sys as _sys, pandas as _pd\n"
            "_old_stdout = _sys.stdout\n"
            "_sys.stdout = _captured = _io.StringIO()\n"
            "\n"
            f"{code}\n"
            "\n"
            "_sys.stdout = _old_stdout\n"
            "_pack = {\n"
            "    'stdout': _captured.getvalue(),\n"
            + (f"    'output': globals()[{output_variable!r}],\n" if output_variable else "") +
            "}\n"
        )

        try:
            with self.workspace.local_dir() as local_path:
                import os as _os
                workspace_path = _os.path.abspath(str(local_path))
                allowed_objects = {"_pack": None}
                from data_formulator.sandbox.session_imports import with_session_imports
                capture_code = with_session_imports(capture_code, self.workspace, workspace_path)

                session = getattr(self, "_explore_session", None)
                if session is not None:
                    raw = session.execute(capture_code, allowed_objects, workspace_path)
                else:
                    from data_formulator.sandbox import create_sandbox
                    try:
                        from flask import current_app
                        sandbox_mode = current_app.config.get('CLI_ARGS', {}).get('sandbox', 'local')
                    except (ImportError, RuntimeError):
                        sandbox_mode = 'local'
                    sandbox = create_sandbox(sandbox_mode)
                    raw = sandbox._run_in_warm_subprocess(
                        capture_code, allowed_objects, workspace_path
                    )

            if raw.get("status") == "ok":
                allowed = raw.get("allowed_objects") or {}
                if not isinstance(allowed, dict):
                    allowed = {}
                pack = allowed.get("_pack", {})
                stdout = pack.get("stdout", "") if isinstance(pack, dict) else ""
                if not isinstance(stdout, str):
                    stdout = str(stdout)
                if len(stdout) > 8000:
                    stdout = stdout[:8000] + "\n... (truncated)"
                return {"status": "ok", "stdout": stdout,
                    **({"output": pack.get("output")} if output_variable else {})}
            elif raw.get("status") == "interrupted":
                return {"status": "interrupted", "error": raw.get("error_message", "Python execution interrupted."),
                        "stdout": raw.get("stdout", "")}
            else:
                err = self._with_path_hint(raw.get("error_message", raw.get("content", "Unknown error")))
                logger.warning(
                    "[AnalystAgent] explore code failed: %s\n--- code ---\n%s",
                    err, code[:2000],
                )
                return {
                    "status": "error",
                    "error": err,
                    "stdout": "",
                }
        except Exception as e:
            logger.error("[AnalystAgent] Sandbox execution error", exc_info=e)
            return {"status": "error", "error": "Code execution failed", "stdout": ""}

    def _run_visualize_code(
        self,
        code: str,
        output_variable: str,
        chart_spec: dict,
        field_metadata: dict,
        field_display_names: dict,
        display_instruction: str,
        title: str = "",
        subtitle: str = "",
        messages: list[dict] | None = None,
    ) -> dict[str, Any]:
        """Run visualize code in sandbox and assemble chart."""
        from data_formulator.sandbox import create_sandbox

        try:
            from flask import current_app
            sandbox_mode = current_app.config.get('CLI_ARGS', {}).get('sandbox', 'local')
            from data_formulator.configuration import effective_limit
            max_display_rows = effective_limit('max_display_rows')
        except (ImportError, RuntimeError):
            sandbox_mode = 'local'
            max_display_rows = 5000

        code, was_patched, detected_var = ensure_output_variable_in_code(code, output_variable)
        if was_patched:
            logger.info(f"[AnalystAgent] patched output_variable: {output_variable} = {detected_var}")

        sandbox = create_sandbox(sandbox_mode)

        try:
            execution_result = sandbox.run_python_code(
                code=code,
                workspace=self.workspace,
                output_variable=output_variable,
            )

            if execution_result['status'] != 'ok':
                error_message = execution_result.get('content', 'Unknown error')
                logger.warning(
                    "[AnalystAgent] visualize code failed: %s\n--- code ---\n%s",
                    error_message, code[:2000],
                )
                return {"status": "error", "error_message": self._with_path_hint(error_message)}

            full_df = execution_result['content']
            # Pivots often yield int/float labels (years); workspace storage and
            # chart encodings address columns by string name.
            if hasattr(full_df, "columns") and not all(isinstance(c, str) for c in full_df.columns):
                full_df = full_df.rename(columns=str)
            row_count = len(full_df)

            chart_encodings = chart_spec.get("encodings", {})
            # Charts show tooltips for all fields automatically; a multi-field
            # tooltip list is not a channel encoding, so drop it rather than fail.
            if isinstance(chart_encodings, dict) and isinstance(chart_encodings.get("tooltip"), list):
                chart_encodings = {k: v for k, v in chart_encodings.items() if k != "tooltip"}
                chart_spec = {**chart_spec, "encodings": chart_encodings}

            def _missing_encoding(field: Any) -> bool:
                # field is normally a column-name string. Weak models sometimes
                # emit a dict ({"field": "col"}), a list, or other non-string;
                # turn those into a clean, repairable "not found" instead of an
                # unhashable-type crash on the membership test below.
                if not field:
                    return False  # empty / None -> optional channel, skip
                if isinstance(field, dict):
                    field = field.get("field")
                    if not field:
                        return False
                if not isinstance(field, str):
                    return True  # list / number / etc. -> invalid single column
                return field not in full_df.columns

            missing_fields = [
                f"{channel}: '{field}'"
                for channel, field in chart_encodings.items()
                if _missing_encoding(field)
            ]
            if missing_fields:
                available = list(full_df.columns)
                if any(isinstance(field, list) for field in chart_encodings.values()):
                    missing_fields.append("(each channel takes one field, not a list)")
                return {
                    "status": "error",
                    "error_message": (
                        f"Chart encoding fields not found in output DataFrame: "
                        f"{', '.join(missing_fields)}. "
                        f"Available columns: {available}"
                    ),
                    "error_code": "agent.fieldsNotFound",
                    "error_params": {
                        "missing": ", ".join(missing_fields),
                        "available": str(available),
                    },
                }

            if row_count == 0:
                return {
                    "status": "error",
                    "error_message": "Output DataFrame is empty (0 rows). Check filters or data loading.",
                    "error_code": "agent.emptyDataframe",
                }

            output_table_name = self.workspace.get_fresh_name(f"d-{output_variable}")
            self.workspace.write_parquet(full_df, output_table_name)

            if row_count > max_display_rows:
                query_output = full_df.head(max_display_rows)
            else:
                query_output = full_df
            query_output = query_output.loc[:, ~query_output.columns.duplicated()]

            refined_goal = {
                "display_instruction": display_instruction,
                "title": title,
                "subtitle": subtitle,
                "output_variable": output_variable,
                "output_fields": list(query_output.columns),
                "chart": chart_spec,
                "field_metadata": field_metadata,
                "field_display_names": field_display_names or {},
            }

            transform_result = {
                "status": "ok",
                # Backend-minted, run-stable chart id. Forwarded to the frontend
                # in the ``result`` event so it adopts this id verbatim — the same
                # id the agent can embed in a same-run report and read, as ``session://charts/<id>``.
                # NOT derived from the table name
                # (one table may back many charts).
                "chart_id": f"chart-{uuid.uuid4().hex[:12]}",
                "code": code,
                "content": {
                    "rows": df_to_safe_records(query_output),
                    "virtual": {
                        "table_name": output_table_name,
                        "row_count": row_count,
                    },
                },
                "refined_goal": refined_goal,
                "dialog": self._snapshot_dialog(messages),
                "agent": "AnalystAgent",
            }

            return {
                "status": "ok",
                "transform_result": transform_result,
            }

        except Exception as e:
            logger.error("[AnalystAgent] Visualize execution error", exc_info=e)
            from data_formulator.security.sanitize import sanitize_error_message
            return {"status": "error", "error_message": "Visualization execution failed: "
                    + sanitize_error_message(f"{type(e).__name__}: {e}")[:300]}

    # ------------------------------------------------------------------
    # Message construction
    # ------------------------------------------------------------------

    def _build_system_prompt(
        self,
        has_attached_images: bool = False,
    ) -> str:
        rules_block = ""
        if self.agent_exploration_rules and self.agent_exploration_rules.strip():
            rules_block = (
                "\n## Additional exploration rules\n\n"
                + self.agent_exploration_rules.strip()
                + "\n\nPlease follow the above rules when exploring data."
            )

        context_lines = [
            "- The request shows the session as files, each under its path: **[SESSION INDEX]** "
            "(everything in the session once — threads, tables, charts, reports, connected-source "
            "references, workspace and scratch files — with what the user is looking at and flags such "
            "as \"used by a report\" or \"cannot replace\"), **[SESSION NOTES]** (your notes), "
            "**[ON THE CANVAS]** (what the user is looking at), **[ITS DATA]** (the tables behind it), and "
            "**[THE THREAD YOU ARE CONTINUING]** "
            "(its latest steps), then **[USER QUESTION]**. They are the same files read_file returns; read "
            "or search the others for detail.",
            "- Requests in a session continue one conversation. A later request (and a paused run when it "
            "resumes) starts with **[SESSION CHANGES]**: what changed since your last look — including your own "
            "new work and the user's edits — and where the user is now (canvas and thread), with what is on the "
            "canvas when it is new or changed, and the focused thread's latest steps when it changed or you switched "
            "threads. Only what it lists changed: reuse what you already read and computed, "
            "and reread only changed items you rely on. The user may switch threads between requests; work from "
            "where they are now.",
            "- Charts in the session already exist: build on them or reference them; do not re-create an "
            "equivalent chart. When asked to deliver a report or narrative document, write it with `write_report` "
            "and embed those charts by id rather than producing equivalent visualizations. An ordinary "
            "summary can be answered directly without report delivery.",
            "- Cite inputs by the name you see (a table name or `session://tables/<name>`, a `files/...` or "
            "`scratch/...` path).",
        ]
        context_lines.append(
            "- **[USER ATTACHMENT(S)]**, when present, are images the user attached to the request. "
            "Refer to them when relevant to the user's question."
        )
        context_lines.append(
            "- **[NOW]** is the user's date, time and time zone when they sent the request. Use it for \"today\", "
            "\"this year\", \"last quarter\" and other relative dates, for how current data is, and for dates in "
            "searches and queries; you do not need to look the date up."
        )
        context_guide = "\n".join(context_lines)

        # The skill catalog is static capability config (fixed at agent build,
        # independent of the user's question), so it belongs in the frame next to
        # the skills mechanism — not in the per-run user message. The only truly
        # dynamic skill data is a loaded skill body, which arrives as a
        # ``load_skill`` tool result.
        skills_block = self.registry.render_registry_block() or "_(no loadable skills)_"

        # Fill the system frame's slots via plain substitution (brace-safe: any
        # other braces in the text stay literal). The frame is the agent's own
        # contract — identity, tools-vs-actions, skills mechanism, budget.
        substitutions = {
            "{context_guide}": context_guide,
            "{skills_block}": skills_block,
            "{agent_exploration_rules}": rules_block,
        }
        prompt = SYSTEM_PROMPT
        for slot, value in substitutions.items():
            prompt = prompt.replace(slot, value)

        # Append the always-loaded ``meta`` bundle body, composed by the registry
        # from its cross-capability guidance and included capability bodies. It is
        # framed with the same ``[SKILL: <name>]`` header as on-demand skills (see
        # _load_skill_into_context) so every capability bundle reads as one family:
        # meta is the always-active baseline; gated skills announce themselves when
        # loaded.
        meta_body = self.registry.load_body(_META_SKILL)
        prompt += (
            f"\n\n[SKILL: {_META_SKILL}] Always-on baseline — these tools and "
            f"actions are active for the whole run.\n\n{meta_body}"
        )
        # Only skills fixed for the deployment belong here, so the prompt is the same on every request of a
        # session (a provider caches the conversation only up to the first difference). Skills a request
        # needs up front arrive as skill messages (``_preload_messages``), like skills loaded on demand.
        for name in sorted(self._system_skills()):
            body = self.registry.load_body(name)
            prompt += (
                f"\n\n[SKILL: {name}] Preloaded for this run — its tools and "
                f"actions are active now.\n\n{body}"
            )

        if self.agent_coding_rules and self.agent_coding_rules.strip():
            prompt += (
                "\n\n## Agent Coding Rules\n\n"
                + self.agent_coding_rules.strip()
            )

        if self.language_instruction:
            prompt = prompt + "\n\n" + self.language_instruction
        return prompt

    def _build_initial_messages(
        self,
        user_question: str,
        attached_images: list[str] | None = None,
        scratch_files: list[str] | None = None,
        history: list[dict] | None = None,
        preloads: list[dict] | None = None,
        full_context: bool = False,
    ) -> list[dict]:
        """The system prompt, then one message: the session as files (design-docs/61), then the request.
        Continuing a session's conversation (design-docs/63), the stored ``history`` comes before the message,
        which then holds only what changed and where the user is. ``preloads`` are skill messages for this
        request, placed just before it."""
        from types import SimpleNamespace

        ctx = SimpleNamespace(workspace=self.workspace, payload=getattr(self, "_run_payload", None) or {})
        context = (render_turn_context(ctx, history) if history is not None and not full_context
                   else render_session_context(ctx))
        user_content = f"{context}\n\n" if context else ""

        # Non-image attachments were uploaded to the workspace scratch/ folder
        # (raw bytes), including large text pastes (pasted-text-N.*). Surface
        # them by path only, so their content is read on demand with the file
        # tools rather than resent on every model call.
        if scratch_files:
            file_list = "\n".join(f"- {p}" for p in scratch_files)
            user_content += (
                "[ATTACHED FILES]\n\n"
                "The user attached file(s), saved in the workspace scratch/ "
                "folder:\n"
                f"{file_list}\n\n"
                "pasted-text-* files hold text the user pasted into the chat; "
                "treat them as part of the request. Inspect attachments with "
                "read_file (large ones are paged; read the parts you need) and "
                "search, and parse or compute over them with "
                "execute_python_script (e.g. pd.read_excel('scratch/<name>'), "
                "pd.read_csv('scratch/<name>') or json.load) to use as "
                "temporary context for your analysis. Use create_data for "
                "reusable workspace datasets "
                "and update_data for explicit revisions to agent-created data. "
                "Use create_file/edit_file for durable workspace documents and exports. "
                "Prioritize relevant user-managed sources.\n\n"
            )

        if self._references:
            user_content += self._reference_note(context)
        user_content += self._background_task_note()
        user_content += now_note(getattr(self, "_timezone", None))

        # The request comes last.
        user_content += f"[USER QUESTION]\n\n{user_question}"

        system_prompt = self._build_system_prompt(has_attached_images=bool(attached_images))

        has_images = bool(attached_images) and len(attached_images) > 0

        if has_images:
            content_parts: list[dict] = [{"type": "text", "text": user_content}]
            label = "[USER ATTACHMENT]" if len(attached_images) == 1 else "[USER ATTACHMENTS]"
            content_parts.append({"type": "text", "text": f"\n{label} (image(s) provided by the user):"})
            for img in attached_images:
                if img.startswith("data:"):
                    content_parts.append({"type": "image_url", "image_url": {"url": img, "detail": "low"}})
            question: dict = {"role": "user", "content": content_parts}
        else:
            question = {"role": "user", "content": user_content}
        return [{"role": "system", "content": system_prompt}, *(history or []), *(preloads or []), question]

    # ------------------------------------------------------------------
    # LLM interaction (with internal tool-calling loop)
    # ------------------------------------------------------------------

    def _get_next_action(
        self,
        trajectory: list[dict],
        input_tables: list[dict[str, Any]] | None = None,
        outer_iteration: int = 0,
    ) -> Generator[dict[str, Any], None, None]:
        """Call the LLM with tools, run the inspection tool rounds internally,
        and surface the single committing action the turn ends with (as an
        ``agent_action`` event)."""
        messages = trajectory
        llm_calls_in_cycle = 0

        rlog = self._reasoning_log

        from data_formulator.sandbox.local_sandbox import SandboxSession
        ns_dir = self._explore_ns_dir()
        ws_path = str(self.workspace.confined_scratch.root.parent)

        with SandboxSession(ws_path) as explore_session:
            self._explore_session = explore_session

            if ns_dir.exists():
                ok = SandboxSession.restore_namespace(explore_session, ns_dir, ws_path)
                if ok:
                    logger.info("[AnalystAgent] Restored explore namespace from %s", ns_dir)
                import shutil
                shutil.rmtree(ns_dir, ignore_errors=True)

            yield from self._tool_loop(
                messages, llm_calls_in_cycle, rlog, input_tables, outer_iteration,
            )

            self._explore_session = None

    def _reset_progress_reminder(self, messages: list[dict]) -> None:
        self._progress_scope_start = self._progress_reminder_start = len(messages)

    def _remind_progress_if_due(self, messages: list[dict], scope: str, escalation: str) -> bool:
        """Append a soft reminder after every interval of model rounds; it never restricts tools or stops the run."""
        def rounds(start: int) -> int:
            return sum(message.get("role") == "assistant" for message in messages[start:])
        if rounds(self._progress_reminder_start) < _PROGRESS_REMINDER_INTERVAL:
            return False
        messages.append({"role": "user", "content": _PROGRESS_REMINDER.format(
            scope=scope, turns=rounds(self._progress_scope_start), escalation=escalation)})
        self._progress_reminder_start = len(messages)
        return True

    def _take_check_in(self) -> bool:
        """Whether the user asked this run for an update (the Check in button) since its last step."""
        conversation = (getattr(self, "_run_payload", None) or {}).get("conversation_id")
        if not self.identity_id or not self.workspace_id or not conversation:
            return False
        try:
            from data_formulator.analyst.background_tasks import task_manager
            return task_manager().take_nudge(self.identity_id, self.workspace_id, conversation)
        except Exception:  # a check-in must never break a run
            return False

    def _background_task_note(self) -> str:
        """The session's background tasks: those still running, and those that ended recently (maybe while no run was there)."""
        try:
            from data_formulator.analyst.background_tasks import describe_tasks, task_manager
            from data_formulator.workspace_factory import get_active_workspace_id
            owner, workspace_id = self.identity_id, get_active_workspace_id()
            if not owner or not workspace_id:
                return ""
            recent = time.time() - 6 * 3600
            tasks = [task for task in task_manager().list(owner, workspace_id) if task.running or (task.ended or 0) > recent][-8:]
        except Exception:  # task bookkeeping must never block a request
            return ""
        if not tasks:
            return ""
        # The agent hears of these endings now, so they wake no follow-up.
        task_manager().tell(tasks)
        return ("[BACKGROUND TASKS]\n\nLong commands started in this session (they run apart from any agent run; the user "
                "can stop them). Use wait_tasks (terminal skill) or their logs to follow up when relevant; do not restart one the user stopped "
                "unless they ask.\n" + describe_tasks(tasks, lines=3) + "\n\n")

    def _reference_note(self, shown: str = "") -> str:
        """What the request is about: an earlier result in its thread, as it is now (unless ``shown`` already holds
        it whole), and the run's one chance to start a new thread."""
        payload = getattr(self, "_run_payload", None) or {}
        layer = payload.get("session_layer")
        files = SessionFiles(SimpleNamespace(workspace=self.workspace, payload=payload)) if layer is not None else None
        items = []
        for item in self._references:
            path = layer.output_path(str(item["id"])) if layer is not None else str(item["id"])
            label = str(item.get("label") or "").strip()
            items.append(f"- `{path}`" + (f' "{label}"' if label else ""))
            if files is not None and f"[ON THE CANVAS] `{path}`" not in shown and (now := outline(path, files)):
                items.append("\n".join("  " + line for line in now.splitlines()))
        return (
            "[REFERENCE]\n\n"
            "The user asked this about an earlier result in their thread:\n"
            + "\n".join(items) + "\n\n"
            "This result is the subject of the request (\"this\", \"it\"), even when later steps follow it in the "
            "thread. A change to how it looks (layout, style, size, wording) is made to it in place, keeping its "
            "form unless the user asks for a different one.\n\n"
            "The request is added at the end of that thread. If it starts a separate line of analysis rather "
            "than continuing the thread, write the line `New thread: <a few words>` at the start of your first "
            "message; it then opens a thread of its own from that result.\n\n"
        )

    def _read_placement(self, content: str) -> Generator[Event, None, str]:
        """The first message may ask for a new thread (see _reference_note); later ones cannot."""
        if not self._placement_open:
            return content
        self._placement_open = False
        match = _NEW_THREAD_LINE.search(content or "")
        if not match:
            return content
        yield {"type": "placement", "new_thread": True, "title": match.group(1).rstrip(" \t*_").strip()}
        return (content[:match.start()] + content[match.end():]).strip()

    def _read_plan(self, content: str) -> Generator[Event, None, str]:
        """Take a checklist the agent wrote as its plan (design-docs/64); return the remaining narration."""
        items, title, narration = read_plan(content)
        if items is not None:
            self._plan.revise(items, title)
            yield self._plan.event(revised=True)
        return narration

    def _remind_open_plan(self, messages: list[dict], content: str, choice) -> bool:
        """Before a run ends with plan steps open, ask once to continue or strike them."""
        reminder = self._plan.reminder()
        if reminder is None:
            return False
        if content.strip():
            reply: dict[str, Any] = {"role": "assistant", "content": content}
            attach_reasoning_content(reply, choice.message)
            messages.append(reply)
        messages.append({"role": "user", "content": reminder})
        return True

    def _current_tools(self) -> list[dict[str, Any]]:
        """The tool set offered this turn: baseline inspection tools plus
        load_skill + loaded skills' tools) plus the committing **action**
        tools of loaded skills (visualize/ask_user always; write_report
        always on). The model gathers with inspection tools
        and acts with at most one action per turn."""
        extra_tools = self.registry.tools_for(self._loaded_skills)
        action_tools = self.registry.action_tools_for(self._loaded_skills)
        return build_tools(
            self.registry.gated_skill_names(),
            extra_tools,
            action_tools=action_tools,
        )

    def _loaded_skill_tool_map(self) -> dict[str, Any]:
        """Map ``tool_name -> skill instance`` for inspection tools unlocked by
        loaded skills. Tool names come from the registry's ``tools.json`` specs;
        the value is the skill processor that handles them."""
        mapping: dict[str, Any] = {}
        for name in self.registry.expanded_names(self._loaded_skills):
            skill = self.registry.get_skill(name)
            if skill is None:
                continue
            for spec in self.registry._specs_split(name)[0]:
                fn_name = spec.get("function", {}).get("name")
                if fn_name:
                    mapping[fn_name] = skill
        return mapping

    def _tool_loop(
        self,
        messages,
        llm_calls_in_cycle, rlog, input_tables, outer_iteration,
    ):
        """Inner tool-calling loop, wrapped by _get_next_action in a
        SandboxSession context manager."""
        empty_responses = 0
        stalled = 0
        filtered = False
        for round_idx in count():
            llm_calls_in_cycle += 1
            if self._remind_progress_if_due(messages, "this request", "ask the user"):
                rlog.log("progress_reminder", iteration=outer_iteration, round=round_idx + 1)
            if self._take_check_in():
                messages.append({"role": "user", "content": _CHECK_IN_NOTE})
                rlog.log("check_in", iteration=outer_iteration, round=round_idx + 1)
            tools = self._current_tools()
            if self._fit_before_sending(messages, tools):
                tools = self._current_tools()
            tool_parameters = {spec["function"]["name"]: spec["function"].get("parameters")
                               for spec in tools if isinstance(spec.get("function"), dict)}
            rlog.log("llm_request", iteration=outer_iteration,
                     round=round_idx + 1,
                     messages_count=len(messages),
                     tools_available=[t["function"]["name"] for t in tools])
            llm_t0 = time.time()
            try:
                response = yield from self._stream_llm(messages, tools)
            except ModelStreamStalled as exc:
                # Nothing shown to the user yet (no live report text): the round can simply be asked again.
                if not self._streamed_channels and stalled < 2:
                    stalled += 1
                    logger.warning("[AnalystAgent] %s Retrying the round (%d).", exc, stalled)
                    continue
                llm_latency = int((time.time() - llm_t0) * 1000)
                logger.error("[AnalystAgent] LLM call stalled", exc_info=exc)
                yield {"type": "agent_action", "action_data": None, "reason": "llm_error",
                       "error_message": "The model stopped responding. Please retry.", "llm_calls": llm_calls_in_cycle}
                return
            except Exception as exc:
                # A request found too long once streaming began: smaller, the round can be asked again.
                if not self._streamed_channels and self._is_context_window_error(exc):
                    context_budget.learn(self.client.model, exc, self._request_tokens(messages, tools))
                    if self._fit_context(messages):
                        logger.warning("[AnalystAgent] Context window exceeded mid-stream; retrying with a smaller request")
                        continue
                # A reply the content filter stopped, often over nothing: asked once more, if none of it was shown.
                from data_formulator.security.sanitize import llm_error_text
                if (not self._streamed_channels and not self._answer_streamed and not filtered
                        and _FILTERED_REPLY in llm_error_text(exc)):
                    filtered = True
                    logger.warning("[AnalystAgent] The content filter stopped the reply; retrying the round once")
                    continue
                llm_latency = int((time.time() - llm_t0) * 1000)
                rlog.log("llm_response", iteration=outer_iteration,
                         round=round_idx + 1,
                         latency_ms=llm_latency, finish_reason="error",
                         error=type(exc).__name__)
                logger.error("[AnalystAgent] LLM call failed", exc_info=exc)
                from data_formulator.error_handler import classify_and_wrap_llm_error
                from data_formulator.errors import ErrorCode
                error = classify_and_wrap_llm_error(exc)
                yield {
                    "type": "agent_action",
                    "action_data": None,
                    "reason": "llm_error",
                    "error_message": error.message,
                    # Unknown errors keep their message (it can be more specific than the generic code's).
                    "error_code": None if error.code == ErrorCode.LLM_UNKNOWN_ERROR else error.code,
                    "llm_calls": llm_calls_in_cycle,
                }
                return

            llm_latency = int((time.time() - llm_t0) * 1000)

            if not response.choices:
                rlog.log("llm_response", iteration=outer_iteration,
                         round=round_idx + 1,
                         latency_ms=llm_latency, finish_reason="empty")
                yield {"type": "agent_action", "action_data": None, "reason": "llm_error",
                       "error_message": "LLM returned empty response",
                       "llm_calls": llm_calls_in_cycle}
                return

            choice = response.choices[0]
            content = choice.message.content or ""
            tool_calls = getattr(choice.message, 'tool_calls', None)
            finish_reason = getattr(choice, "finish_reason", "stop")

            if tool_calls:
                rlog.log("llm_response", iteration=outer_iteration,
                         round=round_idx + 1,
                         latency_ms=llm_latency, finish_reason="tool_calls",
                         tool_calls=[{"name": tc.function.name} for tc in tool_calls])
            else:
                rlog.log("llm_response", iteration=outer_iteration,
                         round=round_idx + 1,
                         latency_ms=llm_latency, finish_reason=finish_reason)

            # --- tool calls: partition into committing actions vs inspection ---
            if tool_calls:
                if self._answer_streamed:
                    # Text streamed as the answer was followed by a tool call: it was a note after all.
                    yield {"type": "answer_retracted"}
                content = yield from self._read_placement(content)
                narration = yield from self._read_plan(content)
                if narration:
                    yield {"type": "thinking_text", "content": narration}

                # A committing action is a tool call (visualize / delegate /
                # write_report). Inspection tools (execute_python_script /
                # read_file / search / load_skill) gather. A turn
                # ends with exactly ONE action; the harness enforces that here.
                action_names = self.registry.action_names()
                action_calls = [tc for tc in tool_calls
                                if tc.function.name in action_names]
                readonly_calls = [tc for tc in tool_calls
                                  if tc.function.name not in action_names]

                # ── Action present → cardinality guard (first-wins) ───────────
                if action_calls:
                    committed = yield from self._commit_action(
                        action_calls, readonly_calls, messages, content, choice,
                        rlog, outer_iteration, llm_calls_in_cycle,
                    )
                    if committed:
                        return
                    # Not committed (e.g. missing required fields) → a correction
                    # tool-result was appended; loop and let the model retry.
                    continue

                # ── Only inspection tools → execute all and loop ───────────────
                assistant_msg: dict[str, Any] = {
                    "role": "assistant",
                    "content": content or None,
                }
                attach_reasoning_content(assistant_msg, choice.message)
                assistant_msg["tool_calls"] = [
                    {
                        "id": tc.id,
                        "type": "function",
                        "function": {
                            "name": tc.function.name,
                            "arguments": tc.function.arguments,
                        },
                    }
                    for tc in readonly_calls
                ]
                messages.append(assistant_msg)

                # Tools unlocked by currently-loaded skills (name -> instance).
                skill_tool_owners = self._loaded_skill_tool_map()
                # Images returned by skill tools are attached as a single
                # follow-up vision message after all tool results this round.
                pending_images: list[str] = []
                # Skill bodies unlocked via load_skill this round. They are
                # `user` turns and MUST land AFTER every tool result — an
                # assistant `tool_calls` turn must be immediately followed by its
                # tool responses (Azure/OpenAI reject any other message in
                # between). So we defer them past the per-tc loop.
                pending_skill_bodies: list[dict] = []

                def batches():
                    # Other tools can mutate the workspace, sandbox or loaded skills.
                    # A connector may also reuse a single non-thread-safe live loader.
                    batch = []
                    sources = set()
                    for tc in readonly_calls:
                        name = tc.function.name
                        args, problem = prepare_tool_arguments(tc.function.arguments, tool_parameters.get(name))
                        call = (tc, args, problem)
                        parallel = not problem and name in skill_tool_owners and (
                            name in {"list_files", "read_file", "search", "probe_data", "list_sessions", "refresh_catalog"}
                            or (name == "past_sessions" and "copy" not in args)
                        )
                        source = str(args.get("source_id") or "").strip() if name in {"probe_data", "refresh_catalog"} else None
                        if batch and (not parallel or source in sources):
                            yield batch
                            batch = []
                            sources.clear()
                        if parallel:
                            batch.append(call)
                            if source is not None:
                                sources.add(source)
                        else:
                            yield [call]
                    if batch:
                        yield batch

                def start_tool(tc, tool_args):
                    tool_name = tc.function.name
                    yield {
                        "type": "tool_start",
                        "tool": tool_name,
                        "tool_call_id": tc.id,
                        "args": _tool_progress_args(tool_name, tool_args),
                        "purpose": tool_args.get("purpose") if tool_name == "execute_python_script" else None,
                        "code": tool_args.get("code") if tool_name == "execute_python_script" else None,
                        "skill": tool_args.get("name") if tool_name == "load_skill" else None,
                        "query": tool_args.get("query") if tool_name == "search" else None,
                    }

                    return time.time()

                def run_skill_tool(name, args):
                    check_cancelled()
                    ctx = SkillContext(
                        client=self.client, workspace=self.workspace,
                        language_instruction=self.language_instruction, trajectory=messages,
                        payload=dict(self._run_payload), runtime=self,
                    )
                    result = skill_tool_owners[name].handle_tool(name, args, ctx)
                    if name in {"create_data", "update_data", "create_file", "edit_file", "delete_items", "move_file"}:
                        self._run_payload["workspace_inputs"] = ctx.payload["workspace_inputs"]
                    return result

                def finish_tool(tc, tool_args, argument_problem, tool_t0, future=None):
                    tool_name = tc.function.name
                    images = ()
                    tool_status = "ok"

                    if argument_problem:
                        tool_content = f"[ARGUMENTS NOT USABLE] {argument_problem}"
                        tool_status = "error"
                        yield {
                            "type": "tool_result",
                            "tool": tool_name,
                            "tool_call_id": tc.id,
                            "status": tool_status,
                            "error": tool_content,
                            "record": tool_call_record(
                                call_id=tc.id, tool=tool_name, args=tool_args, output=None,
                                error=tool_content, status=tool_status, started=tool_t0, ended=time.time()),
                        }
                    elif tool_name == "execute_python_script":
                        result = self._run_explore_code(
                            tool_args.get("code", ""),
                            input_tables or [],
                        )
                        tool_content = result.get("stdout", "")
                        tool_status = result.get("status", "ok")
                        if result.get("error"):
                            tool_content += f"\n\nError: {result['error']}"
                        yield {
                            "type": "tool_result",
                            "tool": tool_name,
                            "tool_call_id": tc.id,
                            "status": tool_status,
                            "stdout": result.get("stdout", ""),
                            "error": result.get("error"),
                            "record": tool_call_record(
                                call_id=tc.id, tool=tool_name, args=tool_args, output=result.get("stdout", ""),
                                error=result.get("error"), status=tool_status, started=tool_t0, ended=time.time()),
                        }
                    elif tool_name == "load_skill":
                        skill_name = self.registry.canonical_name(tool_args.get("name", ""))
                        ok, message, body_msg = self._build_skill_body_message(skill_name)
                        tool_status = "ok" if ok else "error"
                        tool_content = message
                        # The skill body is a `user` turn that must be appended
                        # AFTER this round's tool results (see pending_skill_bodies);
                        # the tool result here just confirms the load.
                        if ok and body_msg is not None:
                            pending_skill_bodies.append(body_msg)
                        if ok:
                            yield {
                                "type": "skill_loaded",
                                "skill": skill_name,
                                "unlocks": list(
                                    self.registry.metas[skill_name].action_names
                                ) if self.registry.has(skill_name) else [],
                            }
                        yield {
                            "type": "tool_result",
                            "tool": tool_name,
                            "tool_call_id": tc.id,
                            "status": tool_status,
                            "stdout": message,
                            "error": None if ok else message,
                            "record": tool_call_record(
                                call_id=tc.id, tool=tool_name, args=tool_args, output=message if ok else None,
                                error=None if ok else message, status=tool_status, started=tool_t0, ended=time.time()),
                        }
                    elif tool_name in skill_tool_owners:
                        try:
                            result = future.result() if future is not None else run_skill_tool(tool_name, tool_args)
                        except Exception as exc:
                            logger.warning("[AnalystAgent] Skill tool %r failed", tool_name, exc_info=exc)
                            result = ToolResult(text=f"Tool '{tool_name}' failed: {exception_text(exc)}")
                            tool_status = "error"
                        tool_content = result.text
                        images = result.images
                        yield {
                            "type": "tool_result",
                            "tool": tool_name,
                            "tool_call_id": tc.id,
                            "status": tool_status,
                            "stdout": tool_content,
                            "record": tool_call_record(
                                call_id=tc.id, tool=tool_name, args=tool_args, output=tool_content,
                                error=None, status=tool_status, started=tool_t0, ended=time.time()),
                        }
                    else:
                        tool_content = f"Unknown tool: {tool_name}"
                        tool_status = "error"
                        yield {
                            "type": "tool_result",
                            "tool": tool_name,
                            "tool_call_id": tc.id,
                            "status": tool_status,
                            "error": tool_content,
                            "record": tool_call_record(
                                call_id=tc.id, tool=tool_name, args=tool_args, output=None,
                                error=tool_content, status=tool_status, started=tool_t0, ended=time.time()),
                        }

                    if tool_status not in ("ok", "interrupted"):
                        self._log_failure(tool_name, tool_content, tool_args, tc.id)
                    tool_latency = int((time.time() - tool_t0) * 1000)
                    output_summary = (tool_content[:200] + "...") if len(tool_content) > 200 else tool_content
                    rlog.log("tool_execution", iteration=outer_iteration,
                             tool=tool_name,
                             input_summary=tool_args.get("purpose", "")[:200],
                             output_summary=output_summary,
                             latency_ms=tool_latency, status=tool_status)

                    return tool_content, images

                for batch in batches():
                    if len(batch) == 1:
                        tc, args, problem = batch[0]
                        started = yield from start_tool(tc, args)
                        results = [(yield from finish_tool(tc, args, problem, started))]
                    else:
                        # Stream completions immediately, but keep history and images in request order.
                        results = [None] * len(batch)
                        probes = sum(tc.function.name == "probe_data" for tc, _, _ in batch)
                        scope = independent_query_workers() if probes > 1 else nullcontext()
                        with scope, ThreadPoolExecutor(max_workers=MAX_READ_WORKERS, thread_name_prefix="analyst-read") as pool:
                            pending = {}
                            for index, (tc, args, _) in enumerate(batch):
                                started = yield from start_tool(tc, args)
                                future = submit_read(pool, run_skill_tool, tc.function.name, args)
                                pending[future] = (index, started)
                            for future in as_completed(pending):
                                index, started = pending[future]
                                results[index] = yield from finish_tool(*batch[index], started, future)
                    for (tc, _, _), (content, images) in zip(batch, results):
                        messages.append({"role": "tool", "tool_call_id": tc.id, "content": content})
                        pending_images.extend(images)

                # Attach any skill-tool images as a single follow-up vision turn
                # (tool-result messages can't carry image content on most providers).
                if pending_images:
                    image_blocks: list[dict[str, Any]] = [{
                        "type": "text",
                        "text": (
                            "[INSPECTED IMAGE(S)] Rendered images for the tool "
                            "call(s) you just made, in request order:"
                        ),
                    }]
                    for url in pending_images:
                        image_blocks.append({
                            "type": "image_url",
                            "image_url": {"url": url, "detail": "high"},
                        })
                    messages.append({"role": "user", "content": image_blocks})

                # Now that every tool result is in place, land any skill bodies
                # unlocked this round (deferred so the assistant tool_calls turn
                # stays immediately followed by its tool responses).
                for body_msg in pending_skill_bodies:
                    messages.append(body_msg)

                logger.info("[AnalystAgent] Executed %d inspection tool call(s), looping back to LLM", len(readonly_calls))
                continue

            # A stream with neither text nor tool calls is a provider failure
            # (e.g. throttled Responses streams end silently), not an answer.
            if not content.strip() and getattr(self, "_delivered", False):
                if self._plan.finish():
                    yield self._plan.event(revised=False)
                if self._remind_open_plan(messages, content, choice):
                    continue
                if self._plan.settle():
                    yield self._plan.event(revised=False)
                # After a delivered chart, report, or app the request can be complete with nothing more to say.
                logger.info("[AnalystAgent] Empty reply after a delivery ends the run")
                yield {"type": "agent_action", "action_data": None, "reason": "done", "final_text": "",
                       "llm_calls": llm_calls_in_cycle}
                return
            if not content.strip():
                empty_responses += 1
                if empty_responses <= self.execution_config.empty_response_retries:
                    logger.warning("[AnalystAgent] Empty LLM response; retrying (%d)", empty_responses)
                    time.sleep(self.execution_config.empty_response_backoff_seconds * empty_responses)
                    continue
                yield {"type": "agent_action", "action_data": None, "reason": "llm_error",
                   "error_message": "The model returned an empty response, possibly due to provider rate limits. Please retry shortly.",
                       "llm_calls": llm_calls_in_cycle}
                return

            # --- no tool calls — the model gave a plain-text answer ----------
            # In this turn model, committing no action is the NORMAL way to end
            # the run: the agent has nothing more to do and answers in prose.
            # That final text is the run's completion (the frontend renders it
            # as the summary). Record it as a plain assistant turn and signal
            # "done" to the outer loop.
            logger.info("[AnalystAgent] No action committed; final text ends the run")
            content = yield from self._read_placement(content)
            final_text = yield from self._read_plan(content)
            if self._plan.finish():
                yield self._plan.event(revised=False)
            if self._remind_open_plan(messages, content, choice):
                if self._answer_streamed:
                    # The run goes on to finish its plan, so the streamed text was not the end.
                    yield {"type": "answer_retracted"}
                    if final_text.strip():
                        yield {"type": "thinking_text", "content": final_text}
                continue
            if self._plan.settle():
                yield self._plan.event(revised=False)
            final_msg: dict[str, Any] = {"role": "assistant", "content": content or None}
            attach_reasoning_content(final_msg, choice.message)
            messages.append(final_msg)
            yield {"type": "agent_action", "action_data": None, "reason": "done",
                   "final_text": final_text, "llm_calls": llm_calls_in_cycle}
            return


    def _commit_action(
        self,
        action_calls: list,
        readonly_calls: list,
        messages: list[dict],
        content: str,
        choice,
        rlog,
        outer_iteration: int,
        llm_calls_in_cycle: int,
    ) -> Generator[Event, None, bool]:
        """Apply the one-action-per-turn cardinality guard and commit.

        A turn ends with exactly one committing action. When the model emits
        more than one action (or mixes an action with inspection calls in the
        same response), we take the **first** action and discard the rest —
        first-wins, never reject-the-whole-turn (mirrors Claude's
        serialize-don't-refuse). The trajectory is kept provider-valid by
        recording an assistant message carrying *only* the chosen action's
        tool call (so there are no orphaned ``tool_calls`` to answer), plus its
        single ``ok`` tool result; any drop is noted so the model learns the
        rule.

        Yields the ``agent_action`` event with the chosen action's arguments
        (the ``run`` loop then gates + dispatches it to the owning skill) and
        returns ``True`` when committed. Returns ``False`` without committing if
        the chosen action is missing required fields — after appending a
        correction so the caller can loop and let the model retry.
        """
        chosen = action_calls[0]
        chosen_name = chosen.function.name
        dropped_actions = [tc.function.name for tc in action_calls[1:]]
        dropped_readonly = [tc.function.name for tc in readonly_calls]

        argument_problem = None
        if chosen_name in self.registry.external_actions:
            try:
                action_data = json.loads(chosen.function.arguments)
            except json.JSONDecodeError:
                action_data = {}
            if not isinstance(action_data, dict):
                action_data = {}
            # A third party's schema: keep the arguments exactly as written, apart from our own fields.
            action_data = {"action": chosen_name, "arguments": action_data}
        else:
            action_data, argument_problem = prepare_tool_arguments(
                chosen.function.arguments, self.registry.action_parameters(chosen_name))
            _rescue_unpack_json_strings(action_data)
            action_data["action"] = chosen_name

        # Record the commitment as an assistant turn carrying ONLY the chosen
        # action's tool call — dropping siblings keeps the trajectory valid for
        # any disposition (a CONTINUE action will make another LLM call).
        assistant_msg: dict[str, Any] = {"role": "assistant", "content": content or None}
        attach_reasoning_content(assistant_msg, choice.message)
        assistant_msg["tool_calls"] = [{
            "id": chosen.id,
            "type": "function",
            "function": {
                "name": chosen_name,
                "arguments": chosen.function.arguments,
            },
        }]
        messages.append(assistant_msg)

        # Pre-dispatch completeness check (belt-and-suspenders on top of the
        # skill handler's own validation). Missing fields → correct + retry.
        required = self.registry.action_required_fields(chosen_name)
        missing = _missing_action_fields(required, action_data)
        if argument_problem or missing:
            correction = argument_problem or (
                f"The '{chosen_name}' action is missing required field(s): "
                f"{', '.join(missing)}. Call it again with those fields filled in."
            )
            messages.append({
                "role": "tool",
                "tool_call_id": chosen.id,
                "content": f"ERROR: {correction}",
            })
            rlog.log("tool_execution", iteration=outer_iteration, tool=chosen_name,
                     input_summary="action_arguments_not_usable" if argument_problem else "action_missing_fields",
                     output_summary=argument_problem or ", ".join(missing), latency_ms=0, status="error")
            logger.warning("[AnalystAgent] Action '%s' %s, requesting retry", chosen_name,
                           f"arguments not usable: {argument_problem}" if argument_problem else f"missing fields {missing}")
            self._log_failure(chosen_name, correction, action_data, chosen.id)
            yield {"type": "tool_result", "tool": chosen_name, "status": "error",
                   "error": argument_problem or f"Missing fields: {', '.join(missing)}"}
            return False

        # Answer the action's tool call with a placeholder so the trajectory is
        # well-formed during dispatch; the run loop overwrites this with the
        # skill's observation (see _set_action_observation) once the action has
        # rendered. This is what makes an action's result ride the same lane as
        # an inspection tool result.
        messages.append({
            "role": "tool",
            "tool_call_id": chosen.id,
            "content": "",
        })

        # If we dropped anything, teach the one-action rule so the model
        # converges (the note rides along on the next CONTINUE turn's context).
        if dropped_actions or dropped_readonly:
            dropped_desc: list[str] = []
            if dropped_actions:
                dropped_desc.append(
                    f"additional action call(s) ({', '.join(dropped_actions)})"
                )
            if dropped_readonly:
                dropped_desc.append(
                    f"inspection call(s) ({', '.join(dropped_readonly)}) made alongside it"
                )
            messages.append({
                "role": "user",
                "content": (
                    f"[SYSTEM] A turn commits exactly one action. Kept "
                    f"'{chosen_name}'; ignored {' and '.join(dropped_desc)}. Do any "
                    "inspection in its own round before the action, and "
                    "emit only one action per turn."
                ),
            })
            logger.info(
                "[AnalystAgent] Cardinality guard: kept '%s', dropped actions=%s readonly=%s",
                chosen_name, dropped_actions, dropped_readonly,
            )

        rlog.log("tool_execution", iteration=outer_iteration, tool=chosen_name,
                 input_summary="action_committed", output_summary="ok",
                 latency_ms=0, status="ok")
        yield {"type": "agent_action", "action_data": action_data, "reason": "ok",
               "tool_call_id": chosen.id, "llm_calls": llm_calls_in_cycle,
               "narration": split_plan(content)[1]}
        return True

    @staticmethod
    def _is_rate_limit_error(exc: Exception) -> bool:
        msg = str(exc).lower()
        return ("rate limit" in msg or "rate_limit" in msg or "429" in msg
                or "ratelimit" in type(exc).__name__.lower())

    @staticmethod
    def _is_transient_error(exc: Exception) -> bool:
        msg = str(exc).lower()
        if _FILTERED_REPLY in msg:
            # LiteLLM names it a connection error; the round retries it once (_tool_loop).
            return False
        if any(kw in msg for kw in (
            "timeout", "timed out", "rate limit", "rate_limit",
            "429", "503", "502", "connection", "reset by peer",
        )):
            return True
        name = type(exc).__name__.lower()
        return any(kw in name for kw in ("timeout", "ratelimit", "connection"))

    def _open_stream(self, messages: list[dict], tools: list[dict]):
        """Open a *streaming* LLM call with tool definitions, retrying on
        transient errors *before* any tokens are consumed.

        ``stream=True`` is what makes live report streaming possible: the loop's
        LLM call always streams, and the agent forwards a streaming action's
        argument as it arrives (design-docs/36 §5). ``PARALLEL_TOOL_CALLS`` lets
        one response carry several independent calls (reads, searches, a skill
        load), saving a model turn each. Actions stay one per turn: the first-wins
        cardinality guard commits the first action and tells the model what it
        dropped. Providers that don't support the flag drop it (``drop_params=True``).
        """
        max_attempts = self.execution_config.stream_open_retries + 1
        cancel = getattr(self, "cancel", None)
        attempt = 0
        while True:
            if cancel is not None and cancel.is_set():
                raise InterruptedError("Model request interrupted.")
            try:
                source = self.client.get_completion_with_tools(
                    messages, tools=tools, stream=True,
                    reasoning_effort=reasoning_effort_for(_AGENT_ID, self.client.model, getattr(self.client, "reasoning_effort", None)),
                    parallel_tool_calls=self.PARALLEL_TOOL_CALLS,
                    # Opening the stream can block too (the provider holds the request); without this the
                    # HTTP default of 600 s applies before the stream deadlines below start.
                    timeout=_first_chunk_deadline(),
                )
                # Responses streams send the request lazily, so request errors surface on the first chunk.
                return _PrimedStream(source, deadline=_first_chunk_deadline())
            except Exception as e:
                if self._is_context_window_error(e):
                    context_budget.learn(self.client.model, e, self._request_tokens(messages, tools))
                    if self._fit_context(messages):
                        logger.warning("[AnalystAgent] Context window exceeded; retrying with a smaller request")
                        continue
                attempt += 1
                rate_limited = self._is_rate_limit_error(e)
                limit = self.execution_config.rate_limit_retries + 1 if rate_limited else max_attempts
                if self._is_transient_error(e) and attempt < limit:
                    backoff = (self.execution_config.rate_limit_backoff_seconds if rate_limited
                               else self.execution_config.stream_open_backoff_seconds)
                    wait = backoff * 2 ** (attempt - 1)
                    asked = _retry_after_seconds(e) if rate_limited else None
                    if asked is not None:
                        wait = min(max(asked, 1.0), _MAX_RETRY_AFTER_SECONDS)
                    logger.warning(
                        "[AnalystAgent] Transient LLM error (attempt %d/%d), "
                        "retrying in %gs%s: %s",
                        attempt, limit, wait, "" if asked is None else f" (provider asked for {asked:g}s)", e,
                    )
                    if rate_limited:
                        from data_formulator.error_handler import collect_stream_warning
                        collect_stream_warning(
                            f"The AI model is busy (rate limit reached). Retrying in {wait:.0f} seconds…",
                            message_code="LLM_RATE_LIMIT_RETRY",
                        )
                    if cancel is not None:
                        cancel.wait(wait)
                    else:
                        time.sleep(wait)
                    continue
                raise

    @staticmethod
    def _is_context_window_error(exc: Exception) -> bool:
        from data_formulator.error_handler import classify_and_wrap_llm_error
        from data_formulator.errors import ErrorCode
        return classify_and_wrap_llm_error(exc).code == ErrorCode.LLM_CONTEXT_TOO_LONG

    @staticmethod
    def _compact_tool_results(messages: list[dict], before: int | None = None) -> bool:
        """Shorten older tool results in place, keeping the latest two before
        touching them; False when nothing is left to shorten. With ``before``,
        only results before that index, all of them."""
        tool_indexes = [index for index, message in enumerate(messages)
                        if message.get("role") == "tool" and (before is None or index < before)]
        for keep in ((2, 0) if before is None else (0,)):
            changed = False
            for index in tool_indexes[:len(tool_indexes) - keep]:
                content = messages[index].get("content")
                if isinstance(content, str) and len(content) > 600 and not content.endswith(_COMPACTED_NOTE):
                    messages[index] = {**messages[index], "content": f"{content[:300]}\n...\n{_COMPACTED_NOTE}"}
                    changed = True
            if changed:
                return True
        return False

    def _request_tokens(self, messages: list[dict], tools: list[dict]) -> int:
        """About how many input tokens sending ``messages`` with ``tools`` takes."""
        if self._overhead is not None:
            return estimate_tokens(messages[1:]) + self._overhead
        return estimate_tokens(messages) + len(json.dumps(tools, ensure_ascii=False, default=str)) // 4

    def _fit_before_sending(self, messages: list[dict], tools: list[dict]) -> bool:
        """Make a request that would be near the model's limit smaller before it is sent; whether it was."""
        limit = context_budget.FIT_SHARE * context_budget.budget(self.client.model)
        fitted = False
        while self._request_tokens(messages, tools) > limit and self._fit_context(messages):
            fitted = True
        if fitted:
            logger.warning("[AnalystAgent] Request near the model's limit (%d tokens); made smaller to about %d",
                           int(limit), self._request_tokens(messages, tools))
        return fitted

    def _fit_context(self, messages: list[dict]) -> bool:
        """Make a request the model found too long smaller, in place; False when nothing is left to give up.
        What matters least goes first: the earlier conversation's tool output, then the earlier conversation
        itself (for its summary, then for nothing), then this request's older tool output."""
        with self._open_turn_lock:
            turn = self._open_turn if self._open_turn is not None and self._open_turn["trajectory"] is messages else None
        if turn is not None:
            if self._compact_tool_results(messages, before=turn.get("own_from", turn["start"])):
                return True
            if self._shrink_earlier(messages, turn):
                return True
        return self._compact_tool_results(messages)

    def _shrink_earlier(self, messages: list[dict], turn: dict[str, Any]) -> bool:
        """Replace the conversation before this request with less of it: the stored summary (and the turns after
        it), then a summary made now, then nothing. The session index comes back with the request when it goes,
        and the request then starts the session's conversation over (it is stored from the system prompt on)."""
        from data_formulator.analyst.history import summary_message, summary_text

        own_from = turn.get("own_from", turn["start"])
        earlier = messages[1:own_from]
        if not earlier:
            return False
        replacement = None
        while replacement is None and self._earlier_stage < 3:
            self._earlier_stage += 1
            try:
                if self._earlier_stage == 1 and (ready := turn["history"].ready_summary(earlier)):
                    replacement = [summary_message(ready[0]), *earlier[ready[1]:]]
                elif self._earlier_stage == 2:
                    ready = turn["history"].ready_summary(earlier)
                    previous, rest = (ready[0], earlier[ready[1]:]) if ready else (None, earlier)
                    if previous is None and rest and (text := summary_text(rest[0])) is not None:
                        previous, rest = text, rest[1:]
                    if rest:
                        replacement = [summary_message(summarize(self.client, previous, rest))]
                    elif previous is not None:
                        replacement = [summary_message(previous)]
                elif self._earlier_stage == 3:
                    replacement = []
            except Exception:
                logger.warning("[AnalystAgent] Could not summarize the earlier conversation", exc_info=True)
            if replacement is not None and estimate_tokens(replacement) >= estimate_tokens(earlier):
                replacement = None
        if replacement is None:
            return False

        messages[1:own_from] = replacement
        own_from = 1 + len(replacement)
        shift = own_from - (1 + len(earlier))
        if not has_seen_index(messages[1:]):
            ctx = SimpleNamespace(workspace=self.workspace, payload=getattr(self, "_run_payload", None) or {})
            messages.insert(own_from, {"role": "user", "content": render_session_context(ctx)})
            shift += 1
        self._progress_scope_start = max(own_from, self._progress_scope_start + shift)
        self._progress_reminder_start = max(own_from, self._progress_reminder_start + shift)
        # Skills whose bodies went with the earlier conversation are loaded again when needed.
        self._loaded_skills = set(self._base_skills)
        self._rehydrate_loaded_skills(messages)
        with self._open_turn_lock:
            if self._open_turn is turn:
                turn.update(start=1, continued=False, own_from=own_from)
        logger.warning("[AnalystAgent] Context window exceeded; the earlier conversation was %s",
                       "dropped" if not replacement else "summarized")
        return True

    def _stream_llm(
        self, messages: list[dict], tools: list[dict],
    ) -> Generator[Event, None, Any]:
        """Stream the LLM call, forwarding any *streaming* action's argument live,
        and return a reconstructed non-streaming-shaped response for the loop.

        The agent owns this generic forwarding envelope (design-docs/36 §5): it
        accumulates content / reasoning / tool-call deltas exactly as a buffered
        call would, but when a tool call's name is a streaming action (per
        ``registry.action_stream_spec``) it emits the action's ``action`` event
        once and then forwards the growing ``stream_field`` argument as
        ``text_delta``s on the skill's declared channel as the tokens arrive.
        The reconstructed response carries the *full* assembled tool calls, so
        the downstream partition / commit / dispatch path is byte-for-byte the
        same as the old buffered call — the only difference is that the report's
        text reached the frontend live. The skill's later (buffered) re-emission
        of the same content is suppressed by the router (see ``run`` /
        ``_route_skill_events``); on a provider without tool-arg streaming nothing
        is forwarded here and the buffered path delivers it instead.
        """
        # Each LLM call starts a fresh streamed-channel map; only the round that
        # actually commits a streaming action leaves an entry for the run loop.
        self._streamed_channels = {}
        self._streamed_report_ids = {}
        # Whether this call streamed text the provider marked as the final answer (``answer`` channel).
        self._answer_streamed = False

        # Status for the user while the model works (it is ~95% of a request): thinking until it writes,
        # then what it is writing (the tool's name arrives first), and its narration as it streams.
        yield {"type": "status", "phase": "thinking"}
        sent = estimate_tokens(messages[1:])
        stream = self._open_stream(messages, tools)
        announced: set[int] = set()
        narrated, narrated_at = "", 0.0

        content_parts: list[str] = []
        reasoning_acc: str | None = None
        reasoning_items: list[dict] = []
        finish_reason = "stop"
        # idx -> {"id", "name", "arguments"}
        tool_calls_acc: dict[int, dict[str, Any]] = {}
        # idx -> {"active", "channel", "extractor", "announced"} for streaming actions
        streamers: dict[int, dict[str, Any]] = {}
        # idx -> the masked preview of an app being written
        drafts: dict[int, _ArtifactDraftPreview] = {}
        available_tool_names = {tool["function"]["name"] for tool in tools}

        for chunk in stream:
            # The provider's count of what it took in (the last chunk, with include_usage).
            prompt_tokens = getattr(getattr(chunk, "usage", None), "prompt_tokens", None)
            if isinstance(prompt_tokens, int) and prompt_tokens > 0:
                self._overhead = prompt_tokens - sent
            if not getattr(chunk, "choices", None):
                continue
            choice0 = chunk.choices[0]
            delta = getattr(choice0, "delta", None)
            if delta is None:
                continue
            if getattr(choice0, "finish_reason", None):
                finish_reason = choice0.finish_reason

            reasoning_acc = accumulate_reasoning_content(reasoning_acc, delta)
            reasoning_items = accumulate_reasoning_items(reasoning_items, delta)

            content = getattr(delta, "content", None)
            if content:
                content_parts.append(content)
                # The answer streams to the user as it is written; notes before a tool call stay a status line.
                # Providers that mark a message's phase (OpenAI Responses) tell the two apart this early; for the
                # others, text with no tool call yet becomes the answer once it reads as one (see _looks_like_answer).
                phase = (getattr(delta, "provider_specific_fields", None) or {}).get("phase")
                if phase == "final_answer" or (phase is None and self._answer_streamed):
                    self._answer_streamed = True
                    yield {"type": "text_delta", "channel": "answer", "content": content}
                    continue
                if phase is None and not tool_calls_acc and _looks_like_answer("".join(content_parts)):
                    self._answer_streamed = True
                    yield {"type": "text_delta", "channel": "answer", "content": "".join(content_parts)}
                    continue
                line = _status_line("".join(content_parts))
                now = time.monotonic()
                if line and line != narrated and now - narrated_at >= _STATUS_INTERVAL:
                    narrated, narrated_at = line, now
                    yield {"type": "status", "phase": "narrating", "text": line}

            for tcd in getattr(delta, "tool_calls", None) or []:
                idx = getattr(tcd, "index", 0) or 0
                slot = tool_calls_acc.setdefault(
                    idx, {"id": None, "name": "", "arguments": ""},
                )
                if getattr(tcd, "id", None):
                    slot["id"] = tcd.id
                fn = getattr(tcd, "function", None)
                if fn is not None:
                    if getattr(fn, "name", None):
                        slot["name"] = fn.name
                        if idx not in announced and fn.name in available_tool_names:
                            announced.add(idx)
                            yield {"type": "status", "phase": "writing", "tool": fn.name}
                    arg_delta = getattr(fn, "arguments", None)
                    if arg_delta:
                        slot["arguments"] += arg_delta
                if slot["name"] in available_tool_names:
                    yield from self._forward_stream_delta(slot, streamers)
                    if slot["name"] in _DRAFT_FIELDS:
                        draft = drafts.setdefault(idx, _ArtifactDraftPreview(_DRAFT_FIELDS[slot["name"]]))
                        draft.feed(slot["arguments"])
                        yield from draft.event(slot["name"])

        for idx, draft in drafts.items():
            yield from draft.event(tool_calls_acc[idx]["name"], force=True)

        # Reconstruct a non-streaming-shaped response for the loop.
        tool_call_objs: list[Any] = []
        for i in sorted(tool_calls_acc):
            tc = tool_calls_acc[i]
            tool_call_objs.append(SimpleNamespace(
                id=tc["id"] or f"call_{i}",
                type="function",
                function=SimpleNamespace(name=tc["name"], arguments=tc["arguments"]),
            ))
        message = SimpleNamespace(
            content="".join(content_parts) or None,
            tool_calls=tool_call_objs or None,
            reasoning_content=reasoning_acc,
            reasoning_items=reasoning_items,
        )
        choice = SimpleNamespace(message=message, finish_reason=finish_reason)
        return SimpleNamespace(choices=[choice])

    def _forward_stream_delta(
        self, slot: dict[str, Any], streamers: dict[int, dict[str, Any]],
    ) -> Generator[Event, None, None]:
        """Forward a streaming action's growing argument as channel ``text_delta``s.

        Decides once per tool-call slot whether it is a streaming action (by
        name, via the registry); if so, emits the ``action`` commitment event the
        first time and then surfaces newly-decoded ``stream_field`` text as it
        arrives. No-ops for buffered actions and inspection tools.
        """
        name = slot.get("name") or ""
        if not name:
            return
        idx = id(slot)  # stable key for this slot within the call
        st = streamers.get(idx)
        if st is None:
            spec = self.registry.action_stream_spec(name)
            if spec is None:
                streamers[idx] = {"active": False}
                return
            field, channel = spec
            st = {
                "active": True,
                "channel": channel,
                "extractor": _StreamingArgExtractor(field),
                "announced": False,
            }
            streamers[idx] = st
        if not st["active"]:
            return

        if not st["announced"]:
            # Preserve the buffered order (action first, then report text).
            if name == "write_report":
                from data_formulator.analyst.skills.report.skill import new_report_id
                st["report_id"] = new_report_id()
            yield {"type": "action", "action": name, **({"report_id": st["report_id"]} if st.get("report_id") else {})}
            st["announced"] = True

        new_text = st["extractor"].feed(slot["arguments"])
        if new_text:
            yield {"type": "text_delta", "channel": st["channel"], "content": new_text}
            tcid = slot.get("id")
            if tcid:
                self._streamed_channels[tcid] = st["channel"]
                if st.get("report_id"):
                    self._streamed_report_ids[tcid] = st["report_id"]


    # ------------------------------------------------------------------
    # Helpers
    # ------------------------------------------------------------------

    @staticmethod
    def _strip_images(trajectory: list[dict]) -> list[dict]:
        """Return a copy of the trajectory with image_url blocks removed."""
        stripped: list[dict] = []
        for msg in trajectory:
            content = msg.get("content")
            if isinstance(content, list):
                text_parts = [p for p in content if p.get("type") == "text"]
                if text_parts:
                    stripped.append({**msg, "content": text_parts})
                else:
                    stripped.append({**msg, "content": "[image removed]"})
            else:
                stripped.append(msg)
        return stripped

    @staticmethod
    def _log_session_end(
        rlog,
        status: str,
        total_iterations: int,
        total_llm_calls: int,
        session_start_time: float,
    ) -> None:
        """Write ``session_end`` to the reasoning log (does not close it)."""
        rlog.log(
            "session_end",
            status=status,
            total_iterations=total_iterations,
            total_llm_calls=total_llm_calls,
            total_latency_ms=int((time.time() - session_start_time) * 1000),
        )

    @staticmethod
    def _error_event(
        iteration: int,
        message: str,
        *,
        display_instruction: str = "",
        message_code: str = "",
        message_params: dict | None = None,
        error_code: str | None = None,
    ) -> dict[str, Any]:
        """Build an ``"error"`` event dict for the streaming response. With ``error_code`` (an ErrorCode) the
        app shows the error in the user's language."""
        event: dict[str, Any] = {
            "type": "error",
            "iteration": iteration,
            "message": message,
        }
        if error_code:
            event["error"] = {"code": error_code, "message": message}
        if message_code:
            event["message_code"] = message_code
        if message_params:
            event["message_params"] = message_params
        if display_instruction:
            event["display_instruction"] = display_instruction
        return event

    @staticmethod
    def _snapshot_dialog(messages: list[dict] | None) -> list[dict]:
        """Snapshot the conversation for the Agent Log dialog."""
        if not messages:
            return []
        snapshot: list[dict] = []
        for msg in messages:
            role = msg.get("role", "")
            content = msg.get("content")

            if isinstance(content, list):
                content = "\n".join(
                    p.get("text", "") for p in content if p.get("type") == "text"
                )

            if role == "assistant" and msg.get("tool_calls"):
                tool_details = []
                for tc in msg["tool_calls"]:
                    fn = tc.get("function", {})
                    name = fn.get("name", "?")
                    args_str = fn.get("arguments", "{}")
                    try:
                        args_obj = json.loads(args_str)
                        if name == "execute_python_script" and "code" in args_obj:
                            tool_details.append(f"[tool: {name}]\n```python\n{args_obj['code']}\n```")
                        else:
                            formatted = json.dumps(args_obj, indent=2, ensure_ascii=False)
                            tool_details.append(f"[tool: {name}]\n```json\n{formatted}\n```")
                    except (json.JSONDecodeError, TypeError):
                        tool_details.append(f"[tool: {name}]\n{args_str}")
                text_part = content or ""
                combined = (text_part + "\n\n" + "\n\n".join(tool_details)).strip()
                snapshot.append({"role": role, "content": combined})

            elif role == "tool":
                tool_content = content or ""
                if isinstance(tool_content, str) and len(tool_content) > 3000:
                    tool_content = tool_content[:3000] + "\n... (truncated)"
                snapshot.append({"role": "assistant", "content": f"[tool result]\n{tool_content}"})

            elif content:
                if role != "system" and isinstance(content, str) and len(content) > 4000:
                    content = content[:4000] + "\n... (truncated)"
                snapshot.append({"role": role, "content": content})
        return snapshot
