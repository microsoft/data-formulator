# Copyright (c) Microsoft Corporation.
# Licensed under the MIT License.

"""Requests that follow redirects without losing SSRF protection.

``requests`` follows redirects automatically, and it only re-validates
nothing on the way: a portal that answers ``302`` to a cloud instance
metadata address (``http://169.254.169.254/...``) defeats the host check
that was run on the original URL, and a credential header set on the
session is re-sent to the redirect target.

This helper follows redirects manually, in the pattern
``CkanDataLoader._open`` already uses for file downloads:

* every hop, including the first, goes through
  ``reject_cloud_metadata_host`` before the request is made;
* credential headers are sent only when the hop's origin (scheme, host,
  and effective port) is the origin they were issued for, so a
  cross-origin redirect never carries them.

A caller with a stricter policy than the metadata floor (the
``web_fetch`` skill rejects private-network targets in hosted mode) can
pass a ``hop_validator``: a callable invoked with each hop's URL, after
the metadata check and before the request is made, that raises
``ValueError`` to refuse the hop. The default is no extra validation, so
existing callers are unchanged.
"""

from __future__ import annotations

import urllib.parse
from typing import Any, Callable

from data_formulator.security.url_allowlist import reject_cloud_metadata_host

_MAX_REDIRECTS = 5
_REDIRECT_STATUSES = frozenset((301, 302, 303, 307, 308))
_DEFAULT_PORTS = {"http": 80, "https": 443}


def _effective_port(parsed: urllib.parse.ParseResult) -> int | None:
    """The port a URL's connection actually uses.

    The explicit port when one is present, otherwise the scheme's
    default. ``None`` when the port cannot be determined (an
    unparseable port, or a scheme with no default): a credential check
    comparing against ``None`` must fail closed, because ``None`` is
    never a match.
    """
    try:
        port = parsed.port
    except ValueError:
        return None
    if port is not None:
        return port
    return _DEFAULT_PORTS.get(parsed.scheme)


def get_following_safe_redirects(
    session: Any,
    url: str,
    *,
    params: dict[str, Any] | None = None,
    headers: dict[str, str] | None = None,
    timeout: float | None = None,
    credential_headers: dict[str, str] | None = None,
    credential_host: str | None = None,
    hop_validator: Callable[[str], None] | None = None,
) -> Any:
    """GET *url*, following redirects manually with a metadata check per hop.

    *credential_headers* are added only on hops that match the origin
    they were issued for: hostname equal to *credential_host*, and the
    same scheme and effective port as the initial URL. Every other
    header in *headers* is sent on all hops.
    *hop_validator*, when given, is called with each hop's URL after the
    metadata check and may raise ``ValueError`` to refuse that hop.
    Raises ``ValueError`` when a hop targets a cloud metadata address or
    the redirect chain is too long.
    """
    current_url = url
    current_params = params
    initial = urllib.parse.urlparse(url)
    credential_scheme = initial.scheme
    credential_port = _effective_port(initial)
    for hop in range(_MAX_REDIRECTS + 1):
        parsed = urllib.parse.urlparse(current_url)
        if parsed.scheme not in ("http", "https"):
            raise ValueError(
                f"Cannot request {current_url!r}: only http and https URLs can be read.")
        reject_cloud_metadata_host(current_url)
        if hop_validator is not None:
            hop_validator(current_url)
        hop_headers = dict(headers or {})
        if credential_headers and credential_host:
            # Same origin means same host, scheme, and effective port,
            # as in CkanDataLoader._open: an https -> http downgrade to
            # the same host must not receive the credential in plaintext,
            # and a service on a different port of the same host is a
            # different origin that must not receive it either. A port
            # that cannot be determined never matches (fail closed).
            if (credential_port is not None
                    and parsed.hostname == credential_host
                    and parsed.scheme == credential_scheme
                    and _effective_port(parsed) == credential_port):
                hop_headers.update(credential_headers)
        response = session.get(
            current_url,
            params=current_params,
            headers=hop_headers or None,
            timeout=timeout,
            allow_redirects=False,
        )
        location = response.headers.get("Location") if response.headers else None
        if response.status_code not in _REDIRECT_STATUSES or not location:
            return response
        close = getattr(response, "close", None)
        if callable(close):
            close()
        if hop == _MAX_REDIRECTS:
            raise ValueError(f"Too many redirects while requesting {url}.")
        # The redirect target carries its own query string; the original
        # params belong to the URL that redirected, not to the target.
        current_url = urllib.parse.urljoin(current_url, location)
        current_params = None
    raise ValueError(f"Too many redirects while requesting {url}.")  # pragma: no cover


def request_following_safe_redirects(
    session: Any,
    method: str,
    url: str,
    *,
    params: dict[str, Any] | None = None,
    headers: dict[str, str] | None = None,
    timeout: float | None = None,
    credential_headers: dict[str, str] | None = None,
    credential_host: str | None = None,
    hop_validator: Callable[[str], None] | None = None,
    **kwargs: Any,
) -> Any:
    """Request *url* with *method*, following redirects manually.

    The general form of :func:`get_following_safe_redirects` for loaders
    whose APIs need POST as well as GET (Cube, Superset): every hop,
    including the first, goes through ``reject_cloud_metadata_host``
    before the request is made, and *credential_headers* are sent only
    when the hop's host, scheme, and effective port are the ones they
    were issued for.

    Redirect method handling mirrors ``requests`` for the methods the
    loaders use: 301/302 turn a POST into a GET and drop the body, 303
    turns any method except HEAD into a GET and drops the body, and
    307/308 replay the method and body unchanged (to the checked target
    only). Other methods keep their method and body across 301/302,
    where ``requests`` would convert them; no current caller sends
    them. When a conversion drops the body, the content headers go with
    it, as in ``requests``. Extra keyword arguments (``json=``,
    ``data=``, ...) are passed to ``session.request`` and, for a body
    dropped by a method conversion, removed. *hop_validator*, when
    given, is called with each hop's URL after the metadata check and
    may raise ``ValueError`` to refuse that hop. Raises ``ValueError``
    when a hop targets a cloud metadata address or the redirect chain
    is too long.
    """
    current_method = method.upper()
    current_url = url
    current_params = params
    current_kwargs = dict(kwargs)
    body_dropped = False
    initial = urllib.parse.urlparse(url)
    credential_scheme = initial.scheme
    credential_port = _effective_port(initial)
    for hop in range(_MAX_REDIRECTS + 1):
        parsed = urllib.parse.urlparse(current_url)
        if parsed.scheme not in ("http", "https"):
            raise ValueError(
                f"Cannot request {current_url!r}: only http and https URLs can be read.")
        reject_cloud_metadata_host(current_url)
        if hop_validator is not None:
            hop_validator(current_url)
        hop_headers = dict(headers or {})
        if body_dropped:
            for content_header in ("Content-Type", "Content-Length", "Transfer-Encoding"):
                hop_headers.pop(content_header, None)
        if credential_headers and credential_host:
            # Same origin means same host, scheme, and effective port:
            # see get_following_safe_redirects. A port that cannot be
            # determined never matches (fail closed).
            if (credential_port is not None
                    and parsed.hostname == credential_host
                    and parsed.scheme == credential_scheme
                    and _effective_port(parsed) == credential_port):
                hop_headers.update(credential_headers)
        response = session.request(
            current_method,
            current_url,
            params=current_params,
            headers=hop_headers or None,
            timeout=timeout,
            allow_redirects=False,
            **current_kwargs,
        )
        response_headers = getattr(response, "headers", None)
        location = response_headers.get("Location") if response_headers else None
        if response.status_code not in _REDIRECT_STATUSES or not location:
            return response
        close = getattr(response, "close", None)
        if callable(close):
            close()
        if hop == _MAX_REDIRECTS:
            raise ValueError(f"Too many redirects while requesting {url}.")
        # The redirect target carries its own query string; the original
        # params belong to the URL that redirected, not to the target.
        current_url = urllib.parse.urljoin(current_url, location)
        current_params = None
        if response.status_code == 303:
            if current_method != "HEAD":
                current_method = "GET"
                current_kwargs.pop("json", None)
                current_kwargs.pop("data", None)
                body_dropped = True
        elif response.status_code in (301, 302) and current_method == "POST":
            current_method = "GET"
            current_kwargs.pop("json", None)
            current_kwargs.pop("data", None)
            body_dropped = True
    raise ValueError(f"Too many redirects while requesting {url}.")  # pragma: no cover
