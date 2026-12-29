# Copyright (c) Microsoft Corporation.
# Licensed under the MIT License.

"""Follow HTTP redirects without losing SSRF protection.

``requests`` follows redirects on its own: a portal answering ``302`` with a cloud metadata address would get past
the host check made on the first URL, and a credential header would be re-sent to wherever it points. These helpers
follow redirects one hop at a time, check every hop with ``reject_cloud_metadata_host``, and send
*credential_headers* only to the origin (scheme, host and port) they were issued for.
"""

from __future__ import annotations

import urllib.parse
from typing import Any, Callable

from data_formulator.security.url_allowlist import reject_cloud_metadata_host

_MAX_REDIRECTS = 5
_REDIRECT_STATUSES = frozenset((301, 302, 303, 307, 308))
_DEFAULT_PORTS = {"http": 80, "https": 443}


def _origin(url: str) -> tuple[str, str | None, int | None]:
    """Scheme, host and effective port; the port is None when it cannot be determined, which never matches."""
    parsed = urllib.parse.urlparse(url)
    try:
        port = parsed.port or _DEFAULT_PORTS.get(parsed.scheme)
    except ValueError:
        port = None
    return parsed.scheme, parsed.hostname, port


def _follow(send: Callable[..., Any], method: str, url: str, *, params, headers, timeout,
            credential_headers, credential_host, **kwargs: Any) -> Any:
    scheme, _, port = _origin(url)
    trusted = (scheme, credential_host, port) if credential_headers and credential_host and port else None
    method = method.upper()
    body_dropped = False
    for hop in range(_MAX_REDIRECTS + 1):
        if urllib.parse.urlparse(url).scheme not in ("http", "https"):
            raise ValueError(f"Cannot request {url!r}: only http and https URLs can be read.")
        reject_cloud_metadata_host(url)
        hop_headers = dict(headers or {})
        if body_dropped:
            for name in ("Content-Type", "Content-Length", "Transfer-Encoding"):
                hop_headers.pop(name, None)
        if trusted and _origin(url) == trusted:
            hop_headers.update(credential_headers)
        response = send(method, url, params=params, headers=hop_headers or None, timeout=timeout,
                        allow_redirects=False, **kwargs)
        location = (getattr(response, "headers", None) or {}).get("Location")
        if response.status_code not in _REDIRECT_STATUSES or not location:
            return response
        close = getattr(response, "close", None)
        if callable(close):
            close()
        if hop == _MAX_REDIRECTS:
            break
        # The target carries its own query string; the first URL's params do not follow it.
        url = urllib.parse.urljoin(url, location)
        params = None
        # As in requests: 303 turns anything but HEAD into a GET, and 301/302 turn a POST into a GET, dropping
        # the body; 307/308 replay the method and body.
        if (response.status_code == 303 and method != "HEAD") or (response.status_code in (301, 302)
                                                                  and method == "POST"):
            method = "GET"
            kwargs.pop("json", None)
            kwargs.pop("data", None)
            body_dropped = True
    raise ValueError(f"Too many redirects while requesting {url}.")


def request_following_safe_redirects(session: Any, method: str, url: str, *, params: dict[str, Any] | None = None,
                                     headers: dict[str, str] | None = None, timeout: float | None = None,
                                     credential_headers: dict[str, str] | None = None,
                                     credential_host: str | None = None, **kwargs: Any) -> Any:
    """``session.request(method, url, ...)``, following redirects safely; extra keyword arguments (``json=``,
    ``data=``, ``stream=`` ...) go to the request. Raises ``ValueError`` for a metadata address or too many hops."""
    return _follow(lambda verb, target, **options: session.request(verb, target, **options), method, url,
                   params=params, headers=headers, timeout=timeout, credential_headers=credential_headers,
                   credential_host=credential_host, **kwargs)


def get_following_safe_redirects(session: Any, url: str, *, params: dict[str, Any] | None = None,
                                 headers: dict[str, str] | None = None, timeout: float | None = None,
                                 credential_headers: dict[str, str] | None = None,
                                 credential_host: str | None = None, **kwargs: Any) -> Any:
    """``session.get(url, ...)``, following redirects safely (see :func:`request_following_safe_redirects`)."""
    return _follow(lambda verb, target, **options: session.get(target, **options), "GET", url,
                   params=params, headers=headers, timeout=timeout, credential_headers=credential_headers,
                   credential_host=credential_host, **kwargs)
