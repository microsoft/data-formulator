# Copyright (c) Microsoft Corporation.
# Licensed under the MIT License.

"""A ``requests`` session whose connections use policy-checked addresses.

The fetch policy resolves a hop's host and checks every address in the
answer (see :func:`...web_fetch.policy.resolve_validated_addresses`).
Checking is not enough on its own: a plain ``requests`` call resolves
the name again at connect time, and a DNS answer that changes between
the two lookups (rebinding) would send the connection to an address
the policy never saw. This module closes that gap:

* the session's adapter pools connections of classes whose
  ``_new_conn`` connects to one of the pinned addresses recorded for
  the connection's host, trying each checked address in answer order,
  and never resolves the name itself. A connection attempted for a
  host with no pinned address fails instead of resolving — the pin
  degrades closed, never silently back to unchecked resolution;
* only the socket target changes. The connection's host stays the
  URL's host name, so the ``Host`` header, the TLS server name (SNI),
  and certificate hostname verification all use the name, exactly as
  an unpinned connection's would;
* the session ignores environment variables (``trust_env`` off), so a
  proxy named in ``HTTP_PROXY`` / ``HTTPS_PROXY`` cannot reroute the
  connection around the pin — with a proxy, the proxy would resolve
  the name and the checked address would no longer be the connected
  one.

The pin table is a plain dict shared between the fetcher (which
records a hop's checked addresses in its per-hop validator, immediately
before that hop is requested) and the connection classes (which read
it at connect time). A fetch is sequential — validate, request, next
hop — and each fetch builds its own session and table, so no locking
is needed and concurrent fetches never share pins.
"""

from __future__ import annotations

import sys
from socket import timeout as SocketTimeout
from typing import Any

import requests
import urllib3.connection
import urllib3.util.connection
from requests.adapters import HTTPAdapter
from urllib3.connectionpool import HTTPConnectionPool, HTTPSConnectionPool
from urllib3.exceptions import ConnectTimeoutError, NewConnectionError

# host name (lowercase, no trailing dot) -> the checked addresses the
# connection may use, in the resolver's answer order.
PinTable = dict[str, tuple[str, ...]]


def _connect_to_pinned(conn: Any, pins: PinTable) -> Any:
    """``_new_conn`` for a pinned connection: connect to a checked address.

    Mirrors ``urllib3.connection.HTTPConnection._new_conn`` — same
    timeout and error translation — except the connect target is one of
    the pinned addresses for ``conn.host`` instead of a fresh DNS
    lookup of the name.
    """
    addresses = pins.get(conn.host)
    if not addresses:
        raise NewConnectionError(
            conn,
            f"No policy-checked address is pinned for {conn.host!r}; "
            "refusing to resolve the name at connect time.",
        )
    last_error: OSError | None = None
    for address in addresses:
        try:
            sock = urllib3.util.connection.create_connection(
                (address, conn.port),
                conn.timeout,
                source_address=conn.source_address,
                socket_options=conn.socket_options,
            )
        except SocketTimeout as exc:
            raise ConnectTimeoutError(
                conn,
                f"Connection to {conn.host} timed out. "
                f"(connect timeout={conn.timeout})",
            ) from exc
        except OSError as exc:
            # This checked address did not answer; try the next one,
            # as an ordinary resolver-driven connect would.
            last_error = exc
            continue
        sys.audit("http.client.connect", conn, conn.host, conn.port)
        return sock
    raise NewConnectionError(
        conn, f"Failed to establish a new connection: {last_error}"
    ) from last_error


def _pinned_connection_classes(
    pins: PinTable,
) -> tuple[type, type]:
    """The HTTP and HTTPS connection classes bound to *pins*."""

    class PinnedHTTPConnection(urllib3.connection.HTTPConnection):
        def _new_conn(self):  # noqa: D102 - behavior described in the module docstring
            return _connect_to_pinned(self, pins)

    class PinnedHTTPSConnection(urllib3.connection.HTTPSConnection):
        def _new_conn(self):  # noqa: D102 - behavior described in the module docstring
            return _connect_to_pinned(self, pins)

    return PinnedHTTPConnection, PinnedHTTPSConnection


def _pinned_pool_classes(pins: PinTable) -> dict[str, type]:
    """Connection pools that build the pinned connection classes.

    urllib3 takes a pool's connection class from the pool class itself,
    so the per-scheme pool classes are how the pinned classes reach the
    pool manager (passing a class through the pool manager's keyword
    arguments would land it in the pool key instead, which rejects it).
    """
    http_connection, https_connection = _pinned_connection_classes(pins)

    class PinnedHTTPConnectionPool(HTTPConnectionPool):
        ConnectionCls = http_connection

    class PinnedHTTPSConnectionPool(HTTPSConnectionPool):
        ConnectionCls = https_connection

    return {"http": PinnedHTTPConnectionPool, "https": PinnedHTTPSConnectionPool}


class _PinnedAdapter(HTTPAdapter):
    """An adapter whose pool manager builds pinned connections."""

    def __init__(self, pool_classes: dict[str, type]) -> None:
        # Set before super().__init__ runs init_poolmanager.
        self._pool_classes = pool_classes
        super().__init__()

    def init_poolmanager(self, connections, maxsize, block=False, **pool_kwargs):
        super().init_poolmanager(connections, maxsize, block=block, **pool_kwargs)
        self.poolmanager.pool_classes_by_scheme = dict(self._pool_classes)


def build_pinned_session(pins: PinTable) -> requests.Session:
    """A session that connects only to the addresses in *pins*."""
    session = requests.Session()
    session.trust_env = False
    adapter = _PinnedAdapter(_pinned_pool_classes(pins))
    session.mount("http://", adapter)
    session.mount("https://", adapter)
    return session
