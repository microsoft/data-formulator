# Copyright (c) Microsoft Corporation.
# Licensed under the MIT License.

"""URL policy for the ``web_fetch`` skill's ``fetch_url`` tool.

One policy function, applied to the requested URL and — through the
safe-redirect helper's per-hop validator — to every redirect target
before it is requested, so a public URL cannot redirect the fetch into
a refused address mid-chain:

* Cloud metadata and link-local targets are always rejected, in every
  mode, with no override. That is the first step of
  :func:`data_formulator.security.url_allowlist.validate_api_base`
  (``reject_cloud_metadata_host``), the same check that guards model
  ``api_base`` values.
* When the operator configured ``DF_ALLOWED_API_BASES``, the URL must
  match the allowlist — again ``validate_api_base``, unchanged.
* In hosted mode (anything but single-user local mode) the target must
  also resolve to public addresses only, so loopback, RFC 1918, and
  every other non-global address are rejected. In single-user local
  mode the ``api_base`` posture applies as-is: a local or on-premises
  server stays reachable, exactly as it does for a local model
  endpoint, because the operator has vouched that only they can reach
  this server.
* A URL with embedded credentials (userinfo — a user name or password
  before the host) is rejected in every mode: the fetcher must never
  authenticate to an arbitrary address with credentials it was handed
  in the URL, and credential material must never reach an error
  message, a result, or a log line.

The addresses the policy checks are the addresses the fetcher connects
to: :func:`resolve_validated_addresses` resolves a hop's host once,
applies the address rules to that answer, and returns it, and the
fetcher pins its connections to the returned addresses (see
``pinned_http``). A DNS answer that changes between the check and the
connection (rebinding) therefore cannot redirect a fetch to an address
the policy never saw.
"""

from __future__ import annotations

import ipaddress
import socket
from urllib.parse import urlsplit

from data_formulator.security.url_allowlist import (
    _is_metadata_address,
    host_of,
    validate_api_base,
)


def redacted_url(url: str) -> str:
    """*url* with any userinfo removed, safe to quote in messages.

    Everything else (scheme, host, port, path, query) is preserved; the
    point is only that a password embedded in a URL can never be echoed
    back in an error, a result, or a log line.
    """
    try:
        parsed = urlsplit(str(url or ""))
    except ValueError:
        return "<unparseable URL>"
    if not parsed.username and not parsed.password:
        return str(url or "")
    host = parsed.hostname or ""
    if ":" in host and not host.startswith("["):
        host = f"[{host}]"
    try:
        port = parsed.port
    except ValueError:
        port = None
    netloc = f"{host}:{port}" if port else host
    return parsed._replace(netloc=netloc).geturl()


def reject_non_public_host(url: str) -> None:
    """Raise ``ValueError`` unless *url*'s host resolves to public addresses only.

    Reuses :func:`data_formulator.accounts.specs.resolves_publicly`, the
    check the accounts fetch applies to hosts off a sign-in spec's own
    list: every resolved address must be global and not multicast, and
    an unresolvable host fails closed.
    """
    from data_formulator.accounts.specs import resolves_publicly

    host = host_of(url)
    if not host:
        raise ValueError(f"Cannot fetch {redacted_url(url)!r}: the URL has no host.")
    if not resolves_publicly(host):
        raise ValueError(
            f"Refusing to fetch {redacted_url(url)!r}: {host} does not resolve to a public "
            "address. In a hosted deployment fetch_url reaches public web "
            "addresses only; loopback and private-network targets are not "
            "fetched."
        )


def resolve_validated_addresses(url: str, *, local_mode: bool) -> tuple[str, ...] | None:
    """Resolve *url*'s host once, check the answer, and return its addresses.

    This is the resolution the fetcher pins its connection to, so the
    addresses checked here are the addresses connected to — a later DNS
    answer is never consulted at connect time. Every returned address
    is checked, not just the first:

    * a cloud metadata or link-local address (including an IPv4-mapped
      IPv6 form) raises ``ValueError`` in every mode;
    * in hosted mode any non-global or multicast address raises
      ``ValueError``, and an unresolvable host fails closed;
    * in local mode an unresolvable host returns ``None`` — no pin is
      recorded and the connection attempt reports the failure, as it
      did before pinning — while a resolvable host returns its
      addresses so the connection uses exactly the checked answer.
    """
    host = host_of(url)
    if not host:
        raise ValueError(f"Cannot fetch {redacted_url(url)!r}: the URL has no host.")
    try:
        infos = socket.getaddrinfo(host, None, proto=socket.IPPROTO_TCP)
    except OSError:
        infos = []
    addresses: list[str] = []
    for info in infos:
        address = str(info[4][0]).split("%", 1)[0]
        if address not in addresses:
            addresses.append(address)
    if not addresses:
        if local_mode:
            return None
        raise ValueError(
            f"Refusing to fetch {redacted_url(url)!r}: {host} does not resolve to a public "
            "address. In a hosted deployment fetch_url reaches public web "
            "addresses only; loopback and private-network targets are not "
            "fetched."
        )
    for address in addresses:
        if _is_metadata_address(address):
            raise ValueError(
                "This address is reserved for cloud instance metadata and cannot be used."
            )
        ip = ipaddress.ip_address(address)
        if isinstance(ip, ipaddress.IPv6Address) and ip.ipv4_mapped is not None:
            ip = ip.ipv4_mapped
        if not local_mode and (not ip.is_global or ip.is_multicast):
            raise ValueError(
                f"Refusing to fetch {redacted_url(url)!r}: {host} does not resolve to a public "
                "address. In a hosted deployment fetch_url reaches public web "
                "addresses only; loopback and private-network targets are not "
                "fetched."
            )
    return tuple(addresses)


def validate_fetch_url(url: str, *, local_mode: bool) -> str:
    """Validate *url* for ``fetch_url``; return it stripped.

    Raises ``ValueError`` with a user-facing message on any refusal.
    ``local_mode`` is the caller's ``is_local_mode()`` result, passed in
    so the policy is testable without request state.
    """
    candidate = str(url or "").strip()
    if not candidate:
        raise ValueError("fetch_url needs a URL.")
    parsed = urlsplit(candidate)
    shown = redacted_url(candidate)
    if parsed.scheme not in ("http", "https"):
        raise ValueError(
            f"Cannot fetch {shown!r}: only http and https URLs can be fetched."
        )
    if not parsed.hostname:
        raise ValueError(f"Cannot fetch {shown!r}: the URL has no host.")
    if parsed.username or parsed.password:
        raise ValueError(
            f"Cannot fetch {shown!r}: URLs with embedded credentials "
            "(a user name or password before the host) are not fetched. "
            "Data behind a sign-in belongs to a connected source or, in "
            "local mode, the browser."
        )
    # The api_base machinery, unchanged: metadata / link-local always
    # rejected; the operator allowlist enforced when configured.
    validate_api_base(candidate)
    if not local_mode:
        reject_non_public_host(candidate)
    return candidate
