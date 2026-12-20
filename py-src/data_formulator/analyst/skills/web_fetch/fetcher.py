# Copyright (c) Microsoft Corporation.
# Licensed under the MIT License.

"""The ``fetch_url`` fetch itself: one guarded GET and its rendering.

All network access goes through
:func:`data_formulator.data_loader.safe_http.request_following_safe_redirects`
— the redirect-following helper the data loaders use — with the
:mod:`...web_fetch.policy` check wired in as the helper's per-hop
validator, so the requested URL and every redirect target pass the
same policy before they are requested. The validator also resolves
each hop's host and records the checked addresses in a pin table, and
the session built for the fetch (see
:mod:`...web_fetch.pinned_http`) connects only to those addresses, so
the address the policy checked is the address connected to. And no
failure raises out of :func:`fetch`: every refusal, network error,
mid-download failure, and unusable response comes back as a
:class:`FetchError` with an agent-facing message.

Every fetch and every refusal is logged (one line each, at info and
warning level respectively) with the target's scheme, host, and path —
never its query string, which can carry secrets, and never any
userinfo, which the policy refuses outright.
"""

from __future__ import annotations

import codecs
import logging
import re
import time
from dataclasses import dataclass
from typing import Any
from urllib.parse import urlsplit

import requests

from data_formulator.analyst.skills.web_fetch.pinned_http import build_pinned_session
from data_formulator.analyst.skills.web_fetch.policy import (
    redacted_url,
    resolve_validated_addresses,
    validate_fetch_url,
)
from data_formulator.data_loader.safe_http import request_following_safe_redirects

logger = logging.getLogger(__name__)

# Per-request timeout (connect + read, per hop), matching the design's
# 15 seconds; a redirect chain gets that budget per hop.
TIMEOUT_SECONDS = 15
# The whole fetch — every hop and the body download — shares this
# budget, so a slow-dripping server or a long redirect chain cannot
# hold the fetch open indefinitely on per-hop timeouts alone.
TOTAL_TIMEOUT_SECONDS = 60
# The download stops at 2 MiB; a longer body is reported as truncated,
# never read to the end.
MAX_BODY_BYTES = 2 * 1024 * 1024
# What the agent is handed: extracted or raw text, cut here with a note.
MAX_TEXT_CHARS = 50_000
# How much HTML the readable-text extractor is fed. Parsing is the one
# step whose cost a hostile page controls (a small page of tiny nested
# elements parses slowly), and the returned text is capped far below
# this, so extraction reads at most this many characters of the page.
MAX_EXTRACT_CHARS = 1_000_000
# How much of an error response's body is read for its excerpt.
_ERROR_BODY_BYTES = 64 * 1024
_ERROR_EXCERPT_CHARS = 600

_USER_AGENT = "DataFormulator (+https://github.com/microsoft/data-formulator)"

_HTML_MEDIA_TYPES = frozenset(("text/html", "application/xhtml+xml"))
_TEXT_MEDIA_TYPES = frozenset((
    "application/json",
    "application/xml",
    "application/yaml",
    "application/x-yaml",
    "application/javascript",
))
# Tags whose content is page machinery, not readable text.
_NON_CONTENT_TAGS = (
    "script", "style", "noscript", "template", "iframe", "svg",
    "form", "button", "select", "textarea", "input",
)


class FetchError(ValueError):
    """A fetch that could not be completed, with an agent-facing reason."""


# A URL's userinfo (`scheme://user:password@host`) inside a message.
# The match runs greedily to the last @ before the path: a password
# can itself contain a raw @, and a match that stops at the first one
# leaves the password's tail behind in the message.
_USERINFO_RE = re.compile(r"(://)[^/\s]*@")


def _scrub_credentials(text: str) -> str:
    """Remove URL userinfo from *text* (propagated exception messages).

    The policy refuses credential-bearing URLs itself, but messages
    raised by the redirect helper or the HTTP stack can quote a
    redirect target before the policy sees it; nothing that reaches the
    agent or a log line may carry a password.
    """
    return _USERINFO_RE.sub(r"\1", text)


def _log_target(url: str) -> str:
    """*url* as logged: scheme, host, port, and path — never the query."""
    try:
        parsed = urlsplit(redacted_url(url))
    except ValueError:
        return "<unparseable URL>"
    host = parsed.hostname or ""
    if ":" in host and not host.startswith("["):
        host = f"[{host}]"
    try:
        port = parsed.port
    except ValueError:
        port = None
    netloc = f"{host}:{port}" if port else host
    return f"{parsed.scheme}://{netloc}{parsed.path or '/'}"


@dataclass(frozen=True)
class FetchResult:
    url: str            # the URL that was asked for
    final_url: str      # where the (possibly redirected) response came from
    status: int
    content_type: str   # the raw Content-Type header, "" when absent
    body_bytes: int     # bytes read (the cap, when the download was cut)
    download_truncated: bool
    kind: str           # "html" (extracted text) or "text" (content as-is)
    text: str           # what the agent is handed, already cut to the cap
    text_total_chars: int  # the text's length before the return cap


def _media_type(content_type: str) -> str:
    return content_type.split(";", 1)[0].strip().lower()


def _classify(media_type: str, body: bytes) -> str:
    """``"html"``, ``"text"``, or ``"binary"`` for a response body."""
    if media_type in _HTML_MEDIA_TYPES:
        return "html"
    if media_type.startswith("text/") or media_type in _TEXT_MEDIA_TYPES \
            or media_type.endswith("+json"):
        return "text"
    if not media_type:
        # No type declared: text unless the body plainly is not.
        return "binary" if b"\x00" in body[:8192] else "text"
    return "binary"


def _decode(body: bytes, content_type: str) -> str:
    charset = ""
    for part in content_type.split(";")[1:]:
        key, _, value = part.partition("=")
        if key.strip().lower() == "charset":
            charset = value.strip().strip("\"'")
    if charset:
        try:
            codecs.lookup(charset)
        except LookupError:
            charset = ""
    try:
        return body.decode(charset or "utf-8", errors="replace")
    except (LookupError, TypeError, ValueError):
        # A declared charset can name a codec that exists but is not a
        # text encoding (charset=hex names the bytes-to-bytes hex
        # codec: codecs.lookup finds it, so the check above passes,
        # and the decode itself raises LookupError). Probing with an
        # empty decode does not catch that either (an empty body
        # decodes without invoking the codec), so the decode is what
        # gets the fallback: an unusable declared charset decodes as
        # UTF-8 instead of escaping fetch() as a raw LookupError.
        return body.decode("utf-8", errors="replace")


def extract_readable_text(html: str) -> str:
    """A page's readable text: title first, machinery removed, lines kept."""
    from bs4 import BeautifulSoup

    soup = BeautifulSoup(html, "html.parser")
    title = soup.title.get_text(strip=True) if soup.title else ""
    for tag in soup(_NON_CONTENT_TAGS):
        tag.decompose()
    lines = [line.strip() for line in soup.get_text(separator="\n").splitlines()]
    body = "\n".join(line for line in lines if line)
    body = re.sub(r"\n{3,}", "\n\n", body)
    if title and not body.startswith(title):
        body = f"{title}\n\n{body}" if body else title
    return body


def _read_capped(response: Any, cap: int, deadline: float) -> tuple[bytes, bool]:
    """Read a streamed response up to *cap* bytes; also whether it went past.

    The per-read timeout alone does not bound a slow-dripping body, so
    the fetch's overall deadline is checked between chunks.
    """
    chunks: list[bytes] = []
    total = 0
    for chunk in response.iter_content(chunk_size=65536):
        if time.monotonic() > deadline:
            raise FetchError(
                f"The download did not finish within the fetch's "
                f"{TOTAL_TIMEOUT_SECONDS}-second overall budget."
            )
        if not chunk:
            continue
        chunks.append(chunk)
        total += len(chunk)
        if total > cap:
            return b"".join(chunks)[:cap], True
    return b"".join(chunks), False


def fetch(url: str, *, local_mode: bool, session: Any = None) -> FetchResult:
    """Fetch *url* under the fetch policy; raise :class:`FetchError` on failure.

    ``session`` is injectable for tests; otherwise a session is built
    whose connections are pinned to the addresses the policy checks
    (see :mod:`...web_fetch.pinned_http`). ``local_mode`` is the
    caller's ``is_local_mode()`` result (see
    :mod:`...web_fetch.policy` for the two postures).
    """
    try:
        result = _fetch_inner(url, local_mode=local_mode, session=session)
    except FetchError as exc:
        logger.warning(
            "web_fetch failed for %s: %s", _log_target(url), _scrub_credentials(str(exc)))
        raise
    logger.info(
        "web_fetch fetched %s: HTTP %s, %d bytes",
        _log_target(result.final_url), result.status, result.body_bytes,
    )
    return result


def _fetch_inner(url: str, *, local_mode: bool, session: Any = None) -> FetchResult:
    deadline = time.monotonic() + TOTAL_TIMEOUT_SECONDS
    pins: dict[str, tuple[str, ...]] = {}

    def validate_hop(hop: str) -> None:
        if time.monotonic() > deadline:
            raise ValueError(
                f"The fetch exceeded its {TOTAL_TIMEOUT_SECONDS}-second "
                "overall budget (too many slow hops)."
            )
        validate_fetch_url(hop, local_mode=local_mode)
        addresses = resolve_validated_addresses(hop, local_mode=local_mode)
        if addresses:
            host = (urlsplit(hop).hostname or "").rstrip(".")
            if host:
                pins[host] = addresses

    try:
        target = validate_fetch_url(url, local_mode=local_mode)
    except ValueError as exc:
        raise FetchError(_scrub_credentials(str(exc))) from exc
    if session is None:
        session = build_pinned_session(pins)
    try:
        response = request_following_safe_redirects(
            session,
            "GET",
            target,
            headers={"User-Agent": _USER_AGENT},
            timeout=TIMEOUT_SECONDS,
            stream=True,
            hop_validator=validate_hop,
        )
    except ValueError as exc:
        raise FetchError(_scrub_credentials(str(exc))) from exc
    except requests.Timeout as exc:
        raise FetchError(
            f"{target} did not answer within {TIMEOUT_SECONDS} seconds."
        ) from exc
    except requests.ConnectionError as exc:
        raise FetchError(f"Could not reach {target} (connection failed).") from exc
    except requests.RequestException as exc:
        raise FetchError(
            f"The request to {target} failed ({type(exc).__name__})."
        ) from exc
    try:
        status = int(response.status_code)
        content_type = str((response.headers or {}).get("Content-Type") or "")
        final_url = str(getattr(response, "url", "") or target)
        if not 200 <= status < 300:
            body, _ = _read_capped(response, _ERROR_BODY_BYTES, deadline)
            excerpt = ""
            if _classify(_media_type(content_type), body) != "binary":
                excerpt = _decode(body, content_type).strip()[:_ERROR_EXCERPT_CHARS]
            message = f"The server answered HTTP {status} for {target}."
            if excerpt:
                message += f" Its response begins: {excerpt}"
            raise FetchError(message)
        body, download_truncated = _read_capped(response, MAX_BODY_BYTES, deadline)
    except requests.RequestException as exc:
        # A failure mid-body (a reset or a read timeout while streaming)
        # is a fetch failure like any other, not an exception that
        # escapes: the no-failure-raises contract covers the download,
        # not just obtaining the response.
        raise FetchError(
            f"The download from {target} did not complete "
            f"({type(exc).__name__})."
        ) from exc
    finally:
        close = getattr(response, "close", None)
        if callable(close):
            close()
    kind = _classify(_media_type(content_type), body)
    if kind == "binary":
        raise FetchError(
            f"{target} answered with {content_type or 'an undeclared content type'}, "
            "which fetch_url cannot return as text. It fetches HTML pages and "
            "CSV, TSV, JSON or plain-text data; use a connected source or, in "
            "local mode, the browser or terminal for other content."
        )
    text = _decode(body, content_type)
    if kind == "html":
        try:
            text = extract_readable_text(text[:MAX_EXTRACT_CHARS])
        except Exception as exc:
            raise FetchError(
                f"The page at {target} could not be reduced to readable text."
            ) from exc
    total_chars = len(text)
    if total_chars > MAX_TEXT_CHARS:
        text = text[:MAX_TEXT_CHARS]
    return FetchResult(
        url=target,
        final_url=final_url,
        status=status,
        content_type=content_type,
        body_bytes=len(body),
        download_truncated=download_truncated,
        kind=kind,
        text=text,
        text_total_chars=total_chars,
    )


def format_result(result: FetchResult) -> str:
    """The tool result the agent reads: provenance header, then the content."""
    final_url = _scrub_credentials(result.final_url)
    asked_url = _scrub_credentials(result.url)
    lines = [
        f"Fetched: {final_url}",
        f"Status: {result.status}",
        f"Content-Type: {result.content_type or '(none declared)'}",
        f"Bytes read: {result.body_bytes:,}",
    ]
    if result.final_url != result.url:
        lines[0] = f"Fetched: {final_url} (redirected from {asked_url})"
    if result.download_truncated:
        lines.append(
            f"The download stopped at the {MAX_BODY_BYTES:,}-byte cap; "
            "the page or file continues beyond what was read."
        )
    if result.kind == "html":
        lines.append("The page's readable text follows (scripts and page machinery removed).")
    lines.append("")
    lines.append(result.text)
    if result.text_total_chars > MAX_TEXT_CHARS:
        lines.append(
            f"[Truncated: showing the first {MAX_TEXT_CHARS:,} of "
            f"{result.text_total_chars:,} characters.]"
        )
    return "\n".join(lines)
