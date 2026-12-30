# Copyright (c) Microsoft Corporation.
# Licensed under the MIT License.

"""Shared helpers for sanitizing error messages before they reach the client."""

from __future__ import annotations

import html
import logging
import re
from typing import Any, Optional

from flask import jsonify
from requests.exceptions import HTTPError

from data_formulator.errors import ErrorCode

logger = logging.getLogger(__name__)

_GENERIC_5XX = "An unexpected error occurred"
_GENERIC_502 = "Upstream service unavailable"
_GENERIC_4XX = "Bad request"


def _extract_traceback_summary(message: str) -> str:
    """Return the final exception line from a Python traceback when possible."""
    if "Traceback (most recent call last):" not in message:
        return message

    for line in reversed(message.splitlines()):
        stripped = line.strip()
        if not stripped:
            continue
        if stripped.startswith("Traceback (most recent call last):"):
            continue
        if stripped.startswith("File "):
            continue
        if stripped.startswith("^"):
            continue
        if re.match(r"^[\w.]+(?:Error|Exception|Warning|Interrupt|Exit)\b", stripped):
            return stripped
    return ""

_HTTP_CLIENT_MESSAGES: dict[int, str] = {
    400: "Bad request",
    401: "Authentication required",
    403: "Access denied",
    404: "Resource not found",
    409: "Conflict",
    429: "Too many requests",
}


def _structured_error_response(code: str, message: str, status_code: int):
    return jsonify({
        "status": "error",
        "error": {
            "code": code,
            "message": message,
            "retry": False,
        },
    }), status_code


def safe_error_response(
    exc: BaseException,
    status_code: int = 500,
    *,
    client_message: Optional[str] = None,
    log_message: Optional[str] = None,
    log_level: int = logging.WARNING,
):
    """Build a sanitized JSON error response for the client.

    Strategy by *status_code*:

    * **5xx** — never expose exception details; return a fixed generic message
      and log the full exception server-side.
    * **502 (HTTPError from upstream)** — return "Upstream service unavailable".
    * **4xx** — if *client_message* is provided, use it directly (caller
      asserts the message is safe); otherwise select a canned message based
      on the upstream HTTP status, falling back to a generic "Bad request".
      Exception details are **never** derived from the exception object.

    For ``HTTPError`` exceptions the upstream HTTP status is used to choose
    a safe canned message when the resulting *status_code* is 4xx.
    """
    if log_message:
        logger.log(log_level, "%s: %s", log_message, exc)
    else:
        logger.log(log_level, "%s", exc)

    if status_code >= 500 and status_code != 502:
        return _structured_error_response(ErrorCode.INTERNAL_ERROR, _GENERIC_5XX, status_code)

    if status_code == 502:
        return _structured_error_response(ErrorCode.SERVICE_UNAVAILABLE, _GENERIC_502, 502)

    # 4xx — caller-supplied safe message takes priority
    if client_message:
        code = ErrorCode.ACCESS_DENIED if status_code == 403 else ErrorCode.INVALID_REQUEST
        return _structured_error_response(code, client_message, status_code)

    # HTTPError with known upstream status → canned message
    if isinstance(exc, HTTPError) and exc.response is not None:
        upstream_code = exc.response.status_code
        canned = _HTTP_CLIENT_MESSAGES.get(upstream_code)
        if canned:
            code = ErrorCode.ACCESS_DENIED if upstream_code == 403 else ErrorCode.INVALID_REQUEST
            return _structured_error_response(code, canned, status_code)

    return _structured_error_response(ErrorCode.INVALID_REQUEST, _GENERIC_4XX, status_code)


_LLM_ERROR_GENERIC = "Model request failed"

# A request too long for the model, in the words providers use for it. The agent makes a request smaller and
# asks again only when its error matches here.
CONTEXT_TOO_LONG_PATTERN = (
    r"context.{0,10}(length|window|size)|input tokens exceed|(input|prompt) (is )?too long|too many tokens|"
    r"max.{0,10}tokens|token limit|maximum context|"
    r"(input|prompt) token count.{0,40}(exceeds|only supports)|"  # Gemini, GitHub Copilot
    r"range of input length|"  # Qwen
    r"prompt exceeds max|"  # GLM
    r"maximum prompt length"  # xAI
)

_LLM_ERROR_PATTERNS: list[tuple[str, str]] = [
    # (regex matched against llm_error_text(exception), safe client message)
    # Status codes are matched as whole numbers: a token count (140123) can contain one.
    # — A response the provider ended early, for the reason it gave (client_utils raises these)
    (r'response incomplete: \{"reason": "content_filter"',
     "The model's content filter blocked this request. It sometimes flags harmless requests — try again or rephrase."),
    (r'response incomplete: \{"reason": "max_output_tokens"',
     "The model's reply was too long and was cut off — try again, or ask for less at once."),
    # — Authentication / credentials
    (r"\b401\b|unauthorized|invalid.{0,15}api.?key|invalid.{0,15}key|auth\w*.{0,10}fail",
     "Authentication failed — please check your API key"),
    # — Rate limiting
    (r"\b429\b|rate.?limit|too many requests|quota",
     "Rate limit exceeded — please wait and try again"),
    # — Context / token length
    (CONTEXT_TOO_LONG_PATTERN,
     "Input too long — please reduce the data size or prompt length"),
    # — Model not found / not available
    (r"model.{0,20}not.{0,5}found|model.{0,20}does not exist|no such model|decommissioned|deprecated model",
     "Model not found — please check the model name"),
    # — Timeout / connectivity
    (r"timeout|timed?\s*out|connect.{0,10}error|connection.{0,10}refused|unreachable|econnrefused|name.{0,15}resolution",
     "Request timed out — please check connectivity and try again"),
    # — Server-side (upstream 5xx)
    (r"\b50[0-9]\b|bad gateway|service.{0,10}unavailable|internal server error|server.{0,10}error",
     "The model service returned an error — please try again later"),
    # — Content filtering / safety
    (r"content.?filter|content.?policy|responsible.?ai|safety|flagged",
     "The model's content filter blocked this request. It sometimes flags harmless requests — try again or rephrase."),
    # — Permission / access
    (r"\b403\b|forbidden|access.?denied|not.?allowed|insufficient.{0,10}permission",
     "Access denied — you do not have permission to use this model"),
    # — Invalid request shape
    (r"\b400\b|bad request|invalid.{0,10}request|malformed",
     "Invalid request — please check your input and try again"),
]


def llm_error_text(exc: Exception) -> str:
    """The lowercased text of a model error to classify: without the stream chunk LiteLLM appends to a
    chunk it could not read, whose dump (request settings, tool descriptions) would match anything."""
    return str(exc).split("Received chunk:", 1)[0].lower()


def classify_llm_error(exc: Exception) -> str:
    """Return a safe, user-friendly message for an LLM / external-API error.

    The function matches ``str(exc)`` against known error patterns and
    returns a **pre-defined** human-readable message.  No text from the
    original exception is ever included in the return value.

    Falls back to a generic ``"Model request failed"`` for unknown errors.
    The caller is responsible for logging the full exception server-side.
    """
    text = llm_error_text(exc)
    for pattern, safe_msg in _LLM_ERROR_PATTERNS:
        if re.search(pattern, text):
            return safe_msg
    return _LLM_ERROR_GENERIC


def sanitize_error_message(error_message: str) -> str:
    """Sanitize error messages before sending to client.

    Strips stack traces, file paths, API keys, and other potentially
    sensitive implementation details so that only a human-readable
    summary is returned to the browser.
    """
    # Cap input length first to prevent ReDoS on crafted payloads.
    message = html.escape(_extract_traceback_summary(error_message[:2000]))

    # Remove credentials and tokens from key=value-style messages.
    message = re.sub(
        r'(api[-_]?key|api[-_]?token|access[-_]?token|refresh[-_]?token|token|password|passwd|pwd|secret|client[-_]?secret|connection[-_]?string)[=:]\s*[^\s&]+',
        r'\1=<redacted>', message, flags=re.IGNORECASE,
    )

    # Strip Python stack-trace blocks ("Traceback (most recent call last): ...")
    # Use an atomic-style pattern: match non-T chars or T-not-starting-a-new-
    # traceback header, avoiding catastrophic backtracking.
    message = re.sub(
        r'Traceback \(most recent call last\):'
        r'[^T]*(?:T(?!raceback \(most recent call last\):)[^T]*)*',
        '', message, flags=re.IGNORECASE,
    )

    # Strip individual "File "/path/...", line N" references
    message = re.sub(r'File\s+"[^"]+",\s+line\s+\d+[^\n]*', '', message)

    # Strip Unix-style absolute paths (/home/..., /opt/..., etc.)
    message = re.sub(
        r'(?<!\w)/(?:home|opt|usr|tmp|var|etc|srv|root|app|workspace)[/\\]\S+',
        '<path>', message,
    )

    # Strip Windows-style absolute paths (C:\..., D:\..., etc.)
    message = re.sub(r'[A-Za-z]:[/\\]{1,2}\S+', '<path>', message)

    # Collapse successive blank lines left after stripping
    message = re.sub(r'\n{3,}', '\n\n', message).strip()

    if len(message) > 500:
        message = message[:500] + "..."

    return message
