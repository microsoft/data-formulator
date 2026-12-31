"""The agent's conversation in a session (design-docs/63).

Requests in a session continue one conversation, as turns do in a chat: a request is the
stored history, then what changed in the session and where the user is working, then the
question. The provider caches the conversation up to the new turn, and the agent keeps what
it read, ran, and loaded.

The history lives in the session's workspace (``_internal/agent/history.json``, hidden from
the agent's file listings and left out of exports), so deleting the session deletes it.
Losing it is harmless: a missing, unreadable, or unwritable history means a fresh start,
which shows the whole session as files again.

Runs that start from the same history (concurrent requests) each append their turn when
they finish, in the order they finish; each sees the other's work as session changes on the
next turn.

A conversation outgrows what is worth resending (too large, or large once the provider's cache
has expired). It keeps a summary of its older turns ready, made in the background after a
request; a request that would otherwise start fresh continues from that summary and the latest
turns. Another model continues it too, without the previous model's own reasoning.
"""

from __future__ import annotations

import hashlib
import json
import logging
import os
import time
from typing import Any

logger = logging.getLogger(__name__)

HISTORY_FILE = "agent/history.json"
PAUSED_FILE = "agent/paused.json"
PAUSED_SECONDS = 7 * 24 * 3_600
VERSION = 1
# Older tool output is shortened once past COMPACT_TOKENS. Past MAX_TOKENS, or past IDLE_RESET_TOKENS after
# IDLE_SECONDS (the provider's cache is gone, so it would be paid for in full), the next request continues
# from the conversation's summary, or starts fresh when none is ready.
COMPACT_TOKENS = 100_000
MAX_TOKENS = 150_000
IDLE_SECONDS = 3_600
IDLE_RESET_TOKENS = 40_000
KEEP_RECENT_TURNS = 2
# Past SUMMARY_TOKENS a conversation keeps a summary of its turns before the last KEEP_RECENT_TURNS,
# refreshed once SUMMARY_REFRESH_TOKENS more are not in it.
SUMMARY_TOKENS = IDLE_RESET_TOKENS
SUMMARY_REFRESH_TOKENS = 20_000
# The same steps on a model with a small window: past these shares of what it takes in (context_budget.budget),
# counting what a request adds to the conversation (system prompt, tools; the "overhead" the agent measured).
SUMMARY_SHARE, COMPACT_SHARE, MAX_SHARE = 0.35, 0.5, 0.7
# A rough size for an image; its data is not text the model reads.
_IMAGE_TOKENS = 1_000
_COMPACTED = "[Shortened to keep the conversation small; rerun or reread for the full output.]"
# What a message holds that only the model that wrote it can read back.
_MODEL_FIELDS = ("reasoning_items", "reasoning_content")
SUMMARY_LABEL = "[CONVERSATION SUMMARY]"
_SUMMARY_INTRO = (f"{SUMMARY_LABEL}\nThe earlier requests of this session, summarized to keep the conversation small. "
                  "What they made is in the session (read it for detail); skills loaded then are loaded again when needed.")


def continuation_enabled() -> bool:
    return os.environ.get("DF_AGENT_CONTINUATION", "on").strip().lower() not in ("off", "0", "false", "no")


def estimate_tokens(messages: list[dict[str, Any]]) -> int:
    images = 0
    plain = []
    for message in messages:
        content = message.get("content")
        if isinstance(content, list) and any(isinstance(part, dict) and part.get("type") == "image_url" for part in content):
            images += sum(isinstance(part, dict) and part.get("type") == "image_url" for part in content)
            message = {**message, "content": [part for part in content
                                              if not (isinstance(part, dict) and part.get("type") == "image_url")]}
        plain.append(message)
    return len(json.dumps(plain, ensure_ascii=False, default=str)) // 4 + images * _IMAGE_TOKENS


def past(tokens: int, overhead: int, limit: int, share: float, model: str | None) -> bool:
    """Whether a conversation of ``tokens`` is past ``limit``, or, with ``overhead``, past ``share`` of what
    ``model`` takes in."""
    from data_formulator.analyst.context_budget import budget
    return tokens > limit or tokens + overhead > share * budget(model)


def compact(messages: list[dict[str, Any]], starts: list[int]) -> list[dict[str, Any]]:
    """Shorten tool output older than the last KEEP_RECENT_TURNS turns (``starts``: where each turn begins)."""
    keep_from = starts[-KEEP_RECENT_TURNS] if len(starts) >= KEEP_RECENT_TURNS else 0
    compacted = []
    for index, message in enumerate(messages):
        content = message.get("content")
        if (index < keep_from and message.get("role") == "tool" and isinstance(content, str)
                and len(content) > 600 and not content.endswith(_COMPACTED)):
            message = {**message, "content": f"{content[:300]}\n...\n{_COMPACTED}"}
        compacted.append(message)
    return compacted


_UNANSWERED = "[No result: the run stopped before this call finished.]"


def close_unfinished(turn: list[dict[str, Any]], note: str) -> list[dict[str, Any]]:
    """A turn cut short (stopped or failed), made valid to continue from: every tool call gets a result
    right after its call, then ``note`` says how the run ended."""
    closed: list[dict[str, Any]] = []
    index = 0
    while index < len(turn):
        message = turn[index]
        index += 1
        if message.get("role") == "tool":
            # A result with no call before it cannot be sent.
            continue
        closed.append(message)
        calls = [call.get("id") for call in message.get("tool_calls") or [] if isinstance(call, dict)]
        if message.get("role") != "assistant" or not calls:
            continue
        answered = set()
        while index < len(turn) and turn[index].get("role") == "tool":
            result = turn[index]
            index += 1
            if result.get("tool_call_id") in calls and result.get("tool_call_id") not in answered:
                answered.add(result["tool_call_id"])
                closed.append(result if result.get("content") else {**result, "content": _UNANSWERED})
        closed += [{"role": "tool", "tool_call_id": call, "content": _UNANSWERED} for call in calls if call not in answered]
    return closed + [{"role": "user", "content": note}]


def without_reasoning(messages: list[dict[str, Any]]) -> list[dict[str, Any]]:
    """The conversation without what only its model can read back, so another model can continue it."""
    return [{key: value for key, value in message.items() if key not in _MODEL_FIELDS} for message in messages]


def fingerprint(messages: list[dict[str, Any]]) -> str:
    """Which messages these are; unchanged when older tool output is shortened (the start of each is kept)."""
    marks = [(message.get("role"), message.get("tool_call_id"), str(message.get("content"))[:200])
             for message in messages]
    return hashlib.sha256(json.dumps(marks, ensure_ascii=False, default=str).encode("utf-8")).hexdigest()


def summary_message(text: str) -> dict[str, Any]:
    return {"role": "user", "content": f"{_SUMMARY_INTRO}\n\n{text.strip()}"}


def summary_text(message: dict[str, Any]) -> str | None:
    """The text of a message made by ``summary_message``."""
    content = message.get("content")
    if message.get("role") == "user" and isinstance(content, str) and content.startswith(_SUMMARY_INTRO):
        return content[len(_SUMMARY_INTRO):].strip()
    return None


def _without_images(messages: list[dict[str, Any]]) -> list[dict[str, Any]]:
    out = []
    for message in messages:
        content = message.get("content")
        if isinstance(content, list):
            parts = [part for part in content if not (isinstance(part, dict) and part.get("type") == "image_url")]
            if len(parts) != len(content):
                parts.append({"type": "text", "text": "[Image omitted from the stored conversation.]"})
            message = {**message, "content": parts}
        out.append(message)
    return out


class SessionHistory:
    """The stored conversation of one session's workspace."""

    def __init__(self, workspace: Any):
        self.workspace = workspace

    def _path(self):
        return self.workspace.confined_internal.resolve(HISTORY_FILE)

    def _lock(self):
        from data_formulator.datalake.workspace import WorkspaceLock
        return WorkspaceLock(self.workspace.confined_internal.resolve("agent"))

    def load(self) -> dict[str, Any] | None:
        try:
            data = json.loads(self._path().read_text(encoding="utf-8"))
        except FileNotFoundError:
            return None
        except Exception:
            logger.warning("Unreadable agent history; starting fresh", exc_info=True)
            return None
        if not isinstance(data, dict) or data.get("version") != VERSION or not isinstance(data.get("messages"), list):
            return None
        return data

    def _save(self, data: dict[str, Any]) -> None:
        path = self._path()
        path.parent.mkdir(parents=True, exist_ok=True)
        temporary = path.with_name(f".{path.name}.{os.getpid()}.tmp")
        temporary.write_text(json.dumps(data, ensure_ascii=False, default=str), encoding="utf-8")
        os.replace(temporary, path)

    def continuable(self, model: str) -> tuple[list[dict[str, Any]] | None, str]:
        """The stored messages to continue from, or None and why the request starts fresh. They are sent
        exactly as stored, so the provider's cache covers them; for another model, without the previous
        model's reasoning. A conversation too large to resend continues from its summary ("summarized"),
        which then replaces the turns it covers."""
        if not continuation_enabled():
            return None, "continuation off"
        data = self.load()
        if not data or not data["messages"]:
            return None, "no history"
        other_model = data.get("model") != model
        tokens = estimate_tokens(data["messages"])
        overhead = int(data.get("overhead") or 0)
        idle = time.time() - float(data.get("updated_at") or 0) > IDLE_SECONDS and tokens > IDLE_RESET_TOKENS
        if idle or past(tokens, overhead, MAX_TOKENS, MAX_SHARE, model):
            messages = self._continue_from_summary()
            if messages is None:
                return None, "idle with a large history" if idle else "history too large"
            return (without_reasoning(messages) if other_model else messages), "summarized"
        if other_model:
            return without_reasoning(data["messages"]), "continuing from another model"
        return data["messages"], "continuing"

    def _continue_from_summary(self) -> list[dict[str, Any]] | None:
        """Replace the turns the summary covers with it, if it still matches them; the conversation after."""
        try:
            with self._lock():
                data = self.load()
                summary = (data or {}).get("summary") or {}
                covers = summary.get("covers")
                if (not isinstance(covers, int) or not 0 < covers <= len(data["messages"])
                        or summary.get("fingerprint") != fingerprint(data["messages"][:covers])):
                    return None
                messages = [summary_message(str(summary.get("text") or ""))] + data["messages"][covers:]
                starts = [0] + [start - covers + 1 for start in data.get("turn_starts") or [] if start >= covers]
                self._save({**{key: value for key, value in data.items() if key != "summary"},
                            "messages": messages, "turn_starts": starts, "updated_at": time.time()})
                return messages
        except Exception:
            logger.warning("Could not continue from the conversation's summary", exc_info=True)
            return None

    def ready_summary(self, messages: list[dict[str, Any]]) -> tuple[str, int] | None:
        """The stored summary's text and how many of ``messages`` (a conversation as sent) it covers, if it
        was made from their start."""
        summary = (self.load() or {}).get("summary") or {}
        covers = summary.get("covers")
        if (isinstance(covers, int) and 0 < covers <= len(messages) and summary.get("text")
                and summary.get("fingerprint") == fingerprint(messages[:covers])):
            return str(summary["text"]), covers
        return None

    def summary_due(self) -> dict[str, Any] | None:
        """What a new or refreshed summary would take in: the previous summary and the turns after it, up to
        the last KEEP_RECENT_TURNS (which stay as they are). None when the current one still serves."""
        data = self.load()
        if not data or not past(estimate_tokens(data["messages"]), int(data.get("overhead") or 0),
                                SUMMARY_TOKENS, SUMMARY_SHARE, data.get("model")):
            return None
        starts = data.get("turn_starts") or []
        if len(starts) <= KEEP_RECENT_TURNS or starts[-KEEP_RECENT_TURNS] <= 0:
            return None
        cut = starts[-KEEP_RECENT_TURNS]
        messages = data["messages"]
        previous = data.get("summary") or {}
        covered = previous.get("covers") if isinstance(previous.get("covers"), int) else 0
        if not (0 < covered <= cut and previous.get("fingerprint") == fingerprint(messages[:covered])):
            previous, covered = {}, 0
        new = messages[covered:cut]
        if previous and estimate_tokens(new) < SUMMARY_REFRESH_TOKENS:
            return None
        return {"previous": previous.get("text"), "messages": new, "covers": cut,
                "fingerprint": fingerprint(messages[:cut])}

    def store_summary(self, text: str, covers: int, made_from: str) -> None:
        """Keep a summary of the first ``covers`` messages, if they are still the ones it was made from."""
        try:
            with self._lock():
                data = self.load()
                if not data or covers > len(data["messages"]) or fingerprint(data["messages"][:covers]) != made_from:
                    return
                self._save({**data, "summary": {"text": text, "covers": covers, "fingerprint": made_from}})
        except Exception:
            logger.warning("Could not store the conversation's summary", exc_info=True)

    def commit(self, model: str, turn: list[dict[str, Any]], *, continued: bool, overhead: int | None = None) -> None:
        """Add a finished turn. A continued turn is appended to the stored conversation as it is now (other
        turns may have been added meanwhile); a fresh one replaces it. Past COMPACT_TOKENS, older tool
        output is shortened in this one step, so the stored conversation stays what the next request sends.
        ``overhead`` is what the run measured a request to add to its conversation (kept from before if None)."""
        if not continuation_enabled() or not turn:
            return
        turn = _without_images(turn)
        try:
            with self._lock():
                data = self.load() if continued else None
                if data is not None and data.get("model") != model:
                    # Continued by another model: the previous model's reasoning is left behind.
                    data = {**data, "messages": without_reasoning(data["messages"])}
                messages = (data["messages"] if data else []) + turn
                starts = (list(data.get("turn_starts") or []) if data else []) + [len(messages) - len(turn)]
                overhead = overhead if overhead is not None else (data or {}).get("overhead")
                if past(estimate_tokens(messages), int(overhead or 0), COMPACT_TOKENS, COMPACT_SHARE, model):
                    messages = compact(messages, starts)
                self._save({"version": VERSION, "model": model, "updated_at": time.time(),
                            **({"overhead": int(overhead)} if overhead is not None else {}),
                            "revision": int((data or {}).get("revision") or 0) + 1,
                            "turn_starts": starts, "messages": messages,
                            # Shortening keeps the start of each message, so a summary still matches its turns.
                            **({"summary": data["summary"]} if data and data.get("summary") else {})})
        except Exception:
            logger.warning("Could not store the agent conversation; the next request starts fresh", exc_info=True)

    def clear(self) -> None:
        try:
            self._path().unlink(missing_ok=True)
        except Exception:
            logger.debug("Could not clear the agent conversation", exc_info=True)

    # A paused run (waiting on the user) commits when its resumed run finishes; until then the
    # history keeps where its turn began in the trajectory the client holds.

    def _paused_path(self):
        return self.workspace.confined_internal.resolve(PAUSED_FILE)

    def _paused(self) -> dict[str, Any]:
        try:
            data = json.loads(self._paused_path().read_text(encoding="utf-8"))
            return data if isinstance(data, dict) else {}
        except Exception:
            return {}

    def remember_paused(self, conversation_id: str, start: int, continued: bool) -> None:
        if not continuation_enabled() or not conversation_id:
            return
        try:
            with self._lock():
                now = time.time()
                paused = {key: value for key, value in self._paused().items()
                          if now - float(value.get("at") or 0) < PAUSED_SECONDS}
                paused[conversation_id] = {"start": start, "continued": continued, "at": now}
                path = self._paused_path()
                path.parent.mkdir(parents=True, exist_ok=True)
                path.write_text(json.dumps(paused), encoding="utf-8")
        except Exception:
            logger.debug("Could not record a paused run", exc_info=True)

    def take_paused(self, conversation_id: str) -> dict[str, Any] | None:
        """Where a paused run's turn began, removed from the record (a run resumes once)."""
        if not conversation_id:
            return None
        try:
            with self._lock():
                paused = self._paused()
                entry = paused.pop(conversation_id, None)
                if entry is not None:
                    self._paused_path().write_text(json.dumps(paused), encoding="utf-8")
                return entry
        except Exception:
            return None


# -- summaries -------------------------------------------------------------------------------

SUMMARY_PROMPT = """You keep a data analysis agent's conversation small. Below is a transcript of earlier requests in a
session (and, if given, the summary of the requests before them). Write the summary the agent will continue from in
place of these messages, so that it can carry on as if it remembered them.

Keep:
- What the user asked, in order, and what they want next; their exact words for preferences, instructions and
  constraints (formats, units, colours, wording, what to avoid).
- What was made or changed, by its path or name (tables, charts, reports, apps, maps, files), and what each is for.
- Findings, with their key numbers and caveats.
- Decisions and why; what failed and what worked instead.
- What was left open or unfinished.

Leave out what the session keeps in full (item contents, code, data rows, the session index) and content hashes
(they change with every edit): name the path instead.
Write plain text in short sections, at most about 1,200 words. Do not address the user."""
MAX_TRANSCRIPT_CHARS = 240_000


def _text(content: Any) -> str:
    if isinstance(content, str):
        return content
    return "\n".join(part.get("text", "") for part in content or [] if isinstance(part, dict))


def _clip(text: str, limit: int) -> str:
    text = text.strip()
    return text if len(text) <= limit else text[:limit] + f" … [{len(text) - limit:,} more characters]"


def transcript(messages: list[dict[str, Any]]) -> str:
    """The messages as a readable transcript: context and tool output clipped, skill bodies left out."""
    lines = []
    for message in messages:
        role, text = message.get("role"), _text(message.get("content"))
        if role == "user":
            if text.startswith("[SKILL"):
                lines.append(f"[{text.split(']', 1)[0].strip('[')}]")
                continue
            question = text.rsplit("[USER QUESTION]", 1)
            if len(question) == 2:
                lines.append(f"CONTEXT: {_clip(question[0], 1_500)}\nUSER: {_clip(question[1], 4_000)}")
            else:
                lines.append(f"USER/APP: {_clip(text, 3_000)}")
        elif role == "assistant":
            if text.strip():
                lines.append(f"AGENT: {_clip(text, 4_000)}")
            for call in message.get("tool_calls") or []:
                function = call.get("function") or {}
                lines.append(f"AGENT CALLS {function.get('name')}: {_clip(str(function.get('arguments') or ''), 800)}")
        elif role == "tool":
            lines.append(f"RESULT: {_clip(text, 1_200)}")
    joined = "\n\n".join(lines)
    return joined if len(joined) <= MAX_TRANSCRIPT_CHARS else "…\n" + joined[-MAX_TRANSCRIPT_CHARS:]


def summarize(client: Any, previous: str | None, messages: list[dict[str, Any]]) -> str:
    """A summary of ``messages`` (after the ``previous`` summary), written by the session's model."""
    body = (f"SUMMARY OF THE REQUESTS BEFORE THESE:\n{previous.strip()}\n\n" if previous else "") + \
        f"TRANSCRIPT:\n{transcript(messages)}"
    response = client.get_completion([{"role": "system", "content": SUMMARY_PROMPT}, {"role": "user", "content": body}],
                                     reasoning_effort="low")
    text = (response.choices[0].message.content or "").strip()
    if not text:
        raise ValueError("The model returned an empty summary")
    return text
