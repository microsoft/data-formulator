# Copyright (c) Microsoft Corporation.
# Licensed under the MIT License.

"""GET requests that follow redirects without losing SSRF protection.

``requests`` follows redirects automatically, and it only re-validates
nothing on the way: a portal that answers ``302`` to a cloud instance
metadata address (``http://169.254.169.254/...``) defeats the host check
that was run on the original URL, and a credential header set on the
session is re-sent to the redirect target.

This helper follows redirects manually, in the pattern
``CkanDataLoader._open`` already uses for file downloads:

* every hop, including the first, goes through
  ``reject_cloud_metadata_host`` before the request is made;
* credential headers are sent only when the hop's host is the host they
  were issued for, so a cross-origin redirect never carries them.
"""

from __future__ import annotations

import urllib.parse
from typing import Any

from data_formulator.security.url_allowlist import reject_cloud_metadata_host

_MAX_REDIRECTS = 5
_REDIRECT_STATUSES = frozenset((301, 302, 303, 307, 308))


def get_following_safe_redirects(
    session: Any,
    url: str,
    *,
    params: dict[str, Any] | None = None,
    headers: dict[str, str] | None = None,
    timeout: float | None = None,
    credential_headers: dict[str, str] | None = None,
    credential_host: str | None = None,
) -> Any:
    """GET *url*, following redirects manually with a metadata check per hop.

    *credential_headers* are added only on hops whose hostname equals
    *credential_host*; every other header in *headers* is sent on all hops.
    Raises ``ValueError`` when a hop targets a cloud metadata address or
    the redirect chain is too long.
    """
    current_url = url
    current_params = params
    credential_scheme = urllib.parse.urlparse(url).scheme
    for hop in range(_MAX_REDIRECTS + 1):
        parsed = urllib.parse.urlparse(current_url)
        if parsed.scheme not in ("http", "https"):
            raise ValueError(
                f"Cannot request {current_url!r}: only http and https URLs can be read.")
        reject_cloud_metadata_host(current_url)
        hop_headers = dict(headers or {})
        if credential_headers and credential_host:
            # Same-site means same host on the same scheme, as in
            # CkanDataLoader._open: an https -> http downgrade to the
            # same host must not receive the credential in plaintext.
            if parsed.hostname == credential_host and parsed.scheme == credential_scheme:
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
