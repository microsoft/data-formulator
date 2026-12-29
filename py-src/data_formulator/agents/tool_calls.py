# Copyright (c) Microsoft Corporation.
# Licensed under the MIT License.

"""Fit a model's tool-call arguments to the tool's schema before the tool runs, and word tool errors.

Models sometimes send an array or object argument as JSON text, or garble a long call so that tool-call markup
lands inside a string and the arguments after it are lost. Text that parses as the declared type is used as that
value; anything else is refused with a reason the model can act on, instead of running the tool on partial
arguments that then fail with an unrelated error.
"""

from __future__ import annotations

import json
import re
from typing import Any

# Markup of a tool-call format other than JSON, which a garbled call leaves inside an argument's text.
_MARKUP = re.compile(r'<(?:parameter|invoke) name="[^"]*">|</(?:parameter|invoke)>')
_KINDS = {"array": (list, "an array"), "object": (dict, "an object")}
RETRY = ("Nothing ran. Call the tool again with each argument as its own JSON field, and arrays and objects as JSON "
         "values rather than quoted text.")


def _excerpt(text: str, position: int, width: int = 40) -> str:
    start = max(0, position - width // 2)
    return text[start:start + width].replace("\n", "\\n")


def _declared(schema: Any) -> tuple[type, str] | None:
    """The container type a parameter schema declares, unless it also allows text."""
    kind = schema.get("type") if isinstance(schema, dict) else None
    kinds = kind if isinstance(kind, list) else [kind]
    if "string" in kinds:
        return None
    found = [_KINDS[item] for item in kinds if item in _KINDS]
    return found[0] if len(found) == 1 else None


def _markup(value: Any) -> str | None:
    if isinstance(value, str):
        match = _MARKUP.search(value)
        return match.group(0) if match else None
    items = value.values() if isinstance(value, dict) else value if isinstance(value, list) else ()
    return next((found for item in items if (found := _markup(item))), None)


def prepare_tool_arguments(raw: str | None, parameters: dict[str, Any] | None) -> tuple[dict[str, Any], str | None]:
    """The call's arguments fitted to ``parameters`` (the tool's JSON schema), and why they cannot be used, if so."""
    try:
        args = json.loads(raw) if raw and raw.strip() else {}
    except json.JSONDecodeError as exc:
        return {}, (f"The arguments are not valid JSON ({exc.msg} at character {exc.pos}: "
                    f"`{_excerpt(exc.doc, exc.pos)}`). {RETRY}")
    if not isinstance(args, dict):
        return {}, f"The arguments must be a JSON object. {RETRY}"
    properties = (parameters or {}).get("properties") or {}
    problems: dict[str, str] = {}
    for key, value in args.items():
        # Leaked markup is the cause of whatever else is wrong with the argument, so it is named first.
        if found := _markup(value):
            problems[key] = (f"`{key}` contains tool-call markup (`{found}`): the call was garbled and the arguments "
                             "after it were lost")
            continue
        declared = _declared(properties.get(key))
        if declared is None or not isinstance(value, str):
            continue
        expected, noun = declared
        try:
            parsed = json.loads(value)
        except json.JSONDecodeError as exc:
            problems[key] = (f"`{key}` must be {noun} but arrived as text that is not valid JSON "
                             f"({exc.msg} near `{_excerpt(value, exc.pos)}`)")
            continue
        if isinstance(parsed, expected):
            args[key] = parsed
        else:
            problems[key] = f"`{key}` must be {noun}, not text"
    if problems:
        return args, "; ".join(problems.values()) + f". {RETRY}"
    return args, None


def exception_text(exc: BaseException) -> str:
    """A tool error for the model: a ValueError's message is written for it; other exceptions (KeyError,
    FileNotFoundError, ...) often carry only a key or path, so their type is named too."""
    text = str(exc).strip()
    if isinstance(exc, ValueError) and text:
        return text
    return f"{type(exc).__name__}: {text}" if text else type(exc).__name__
