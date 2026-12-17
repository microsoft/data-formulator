# Copyright (c) Microsoft Corporation.
# Licensed under the MIT License.

from __future__ import annotations

import socket
from types import SimpleNamespace
from typing import Any

import pytest
import requests

from data_formulator.analyst.skills import build_registry
from data_formulator.analyst.skills.web_fetch.fetcher import (
    MAX_BODY_BYTES,
    MAX_TEXT_CHARS,
    FetchError,
    fetch,
    format_result,
)
from data_formulator.analyst.skills.web_fetch.policy import validate_fetch_url

pytestmark = [pytest.mark.backend]


# ---------------------------------------------------------------------------
# Registry: the skill is discovered with the right surface.
# ---------------------------------------------------------------------------


def test_registry_discovers_web_fetch() -> None:
    registry = build_registry()

    meta = registry.metas["web_fetch"]
    assert meta.tool_names == ("fetch_url",)
    assert meta.action_names == ()
    assert not meta.always_on
    assert registry.get_skill("web_fetch") is not None
    assert {
        spec["function"]["name"] for spec in registry.tools_for(["web_fetch"])
    } == {"fetch_url"}
    assert "fetch_url" in registry.load_body("web_fetch")


# ---------------------------------------------------------------------------
# URL policy. DNS is faked per host so the tests never touch the network:
# the fake answers for the name-resolution helpers (url_allowlist's
# metadata check and accounts' resolves_publicly share socket.getaddrinfo).
# ---------------------------------------------------------------------------

_PUBLIC = "93.184.216.34"        # example.com's address: global
_PRIVATE = "192.168.10.20"
_LOOPBACK = "127.0.0.1"
_LINK_LOCAL = "169.254.169.254"  # cloud IMDS
_METADATA = "168.63.129.16"      # Azure WireServer


def _addrinfo(address: str):
    family = socket.AF_INET6 if ":" in address else socket.AF_INET
    return [(family, socket.SOCK_STREAM, 6, "", (address, 443))]


@pytest.fixture
def fake_dns(monkeypatch: pytest.MonkeyPatch):
    table: dict[str, list[str]] = {}

    def getaddrinfo(host, port, *args, **kwargs):
        if host in table:
            return [entry for address in table[host] for entry in _addrinfo(address)]
        try:
            socket.inet_pton(socket.AF_INET, host)
            return _addrinfo(host)
        except OSError:
            pass
        try:
            socket.inet_pton(socket.AF_INET6, host)
            return _addrinfo(host)
        except OSError:
            raise socket.gaierror(f"unknown host {host}")

    monkeypatch.setattr(socket, "getaddrinfo", getaddrinfo)
    monkeypatch.delenv("DF_ALLOWED_API_BASES", raising=False)
    return table


def test_public_url_allowed_in_both_modes(fake_dns) -> None:
    fake_dns["data.example.com"] = [_PUBLIC]
    assert validate_fetch_url("https://data.example.com/x.csv", local_mode=False)
    assert validate_fetch_url("https://data.example.com/x.csv", local_mode=True)
    assert validate_fetch_url(f"https://{_PUBLIC}/x.csv", local_mode=False)


@pytest.mark.parametrize("address", [_LINK_LOCAL, _METADATA])
@pytest.mark.parametrize("local_mode", [True, False])
def test_metadata_and_link_local_rejected_in_every_mode(fake_dns, address, local_mode) -> None:
    with pytest.raises(ValueError, match="metadata"):
        validate_fetch_url(f"http://{address}/latest/meta-data/", local_mode=local_mode)


def test_hostname_resolving_to_metadata_rejected_in_local_mode(fake_dns) -> None:
    fake_dns["sneaky.example.com"] = [_LINK_LOCAL]
    with pytest.raises(ValueError, match="metadata"):
        validate_fetch_url("http://sneaky.example.com/", local_mode=True)


@pytest.mark.parametrize("address", [_PRIVATE, _LOOPBACK, "10.0.0.8", "172.16.5.4", "[::1]"])
def test_private_and_loopback_rejected_when_hosted(fake_dns, address) -> None:
    with pytest.raises(ValueError, match="public"):
        validate_fetch_url(f"http://{address}/data.csv", local_mode=False)


@pytest.mark.parametrize("address", [_PRIVATE, _LOOPBACK])
def test_private_and_loopback_allowed_in_local_mode(fake_dns, address) -> None:
    # The api_base posture: open mode keeps on-premises and local servers
    # reachable; only metadata / link-local are refused (covered above).
    assert validate_fetch_url(f"http://{address}/data.csv", local_mode=True)


def test_hostname_resolving_to_private_rejected_when_hosted(fake_dns) -> None:
    fake_dns["intranet.example.com"] = [_PRIVATE]
    with pytest.raises(ValueError, match="public"):
        validate_fetch_url("https://intranet.example.com/", local_mode=False)
    assert validate_fetch_url("https://intranet.example.com/", local_mode=True)


def test_unresolvable_host_rejected_when_hosted_but_not_local(fake_dns) -> None:
    # Hosted fails closed (resolves_publicly); local keeps the api_base
    # posture, where the connection attempt itself is what fails.
    with pytest.raises(ValueError, match="public"):
        validate_fetch_url("https://no-such-host.invalid/", local_mode=False)
    assert validate_fetch_url("https://no-such-host.invalid/", local_mode=True)


def test_allowlist_binds_both_modes(fake_dns, monkeypatch: pytest.MonkeyPatch) -> None:
    fake_dns["data.example.com"] = [_PUBLIC]
    fake_dns["other.example.com"] = [_PUBLIC]
    monkeypatch.setenv("DF_ALLOWED_API_BASES", "https://data.example.com/*")
    assert validate_fetch_url("https://data.example.com/x.csv", local_mode=True)
    with pytest.raises(ValueError, match="allowlist"):
        validate_fetch_url("https://other.example.com/x.csv", local_mode=True)
    with pytest.raises(ValueError, match="allowlist"):
        validate_fetch_url("https://other.example.com/x.csv", local_mode=False)


@pytest.mark.parametrize("url", ["ftp://example.com/x", "file:///etc/passwd", "example.com/x", "https://", ""])
def test_non_http_or_hostless_urls_rejected(fake_dns, url) -> None:
    with pytest.raises(ValueError):
        validate_fetch_url(url, local_mode=True)


# ---------------------------------------------------------------------------
# The fetch itself, through a fake transport. The fake session speaks the
# session.request interface safe_http uses, so redirects, the per-hop
# policy, and streaming all run for real.
# ---------------------------------------------------------------------------


class _FakeResponse:
    def __init__(self, status: int, body: bytes = b"", content_type: str = "",
                 location: str | None = None, url: str = ""):
        self.status_code = status
        self.headers = {"Content-Type": content_type} if content_type else {}
        if location:
            self.headers["Location"] = location
        self._body = body
        self.url = url
        self.closed = False
        self.chunks_served = 0

    def iter_content(self, chunk_size: int = 1):
        for offset in range(0, len(self._body), chunk_size):
            self.chunks_served += 1
            yield self._body[offset:offset + chunk_size]

    def close(self) -> None:
        self.closed = True


class _FakeSession:
    """Routes exact URLs to canned responses; records every request."""

    def __init__(self, routes: dict[str, Any]):
        self._routes = routes
        self.calls: list[str] = []

    def request(self, method, url, **kwargs):
        self.calls.append(url)
        outcome = self._routes[url]
        if isinstance(outcome, Exception):
            raise outcome
        outcome.url = url
        return outcome


def _fetch(url: str, routes: dict[str, Any], *, local_mode: bool = False):
    session = _FakeSession(routes)
    return fetch(url, local_mode=local_mode, session=session), session


def test_redirect_to_metadata_blocked_mid_chain(fake_dns) -> None:
    start = "https://data.example.com/start"
    session = _FakeSession({start: _FakeResponse(302, location="http://169.254.169.254/latest/meta-data/")})
    with pytest.raises(FetchError, match="metadata"):
        fetch(start, local_mode=True, session=session)
    # The metadata hop was refused before it was ever requested.
    assert session.calls == [start]


def test_redirect_to_private_blocked_mid_chain_when_hosted(fake_dns) -> None:
    fake_dns["data.example.com"] = [_PUBLIC]
    start = "https://data.example.com/start"
    session = _FakeSession({start: _FakeResponse(302, location="http://192.168.10.20/admin")})
    with pytest.raises(FetchError, match="public"):
        fetch(start, local_mode=False, session=session)
    assert session.calls == [start]


def test_redirect_to_private_followed_in_local_mode(fake_dns) -> None:
    fake_dns["data.example.com"] = [_PUBLIC]
    start = "https://data.example.com/start"
    target = "http://192.168.10.20/data.csv"
    _, session = _fetch(start, {
        start: _FakeResponse(302, location=target),
        target: _FakeResponse(200, b"a,b\n1,2\n", "text/csv"),
    }, local_mode=True)
    assert session.calls == [start, target]


def test_csv_content_returned_as_is(fake_dns) -> None:
    fake_dns["data.example.com"] = [_PUBLIC]
    url = "https://data.example.com/wine.csv"
    result, _ = _fetch(url, {url: _FakeResponse(200, b"state,tons\nCA,10\n", "text/csv; charset=utf-8")})
    assert result.kind == "text"
    assert "state,tons" in result.text and "CA,10" in result.text
    rendered = format_result(result)
    assert "Fetched:" in rendered and "Status: 200" in rendered


def test_json_content_returned_as_is(fake_dns) -> None:
    fake_dns["data.example.com"] = [_PUBLIC]
    url = "https://data.example.com/api"
    result, _ = _fetch(url, {url: _FakeResponse(200, b'{"a": 1}', "application/json")})
    assert result.text == '{"a": 1}'


def test_html_is_reduced_to_readable_text(fake_dns) -> None:
    fake_dns["data.example.com"] = [_PUBLIC]
    url = "https://data.example.com/page"
    html = (b"<html><head><title>Wine by state</title>"
            b"<script>var secret = 'tracker';</script><style>.x{}</style></head>"
            b"<body><nav>Menu</nav><h1>Production</h1>"
            b"<p>California leads with 85 percent.</p></body></html>")
    result, _ = _fetch(url, {url: _FakeResponse(200, html, "text/html; charset=utf-8")})
    assert result.kind == "html"
    assert result.text.startswith("Wine by state")
    assert "California leads with 85 percent." in result.text
    assert "tracker" not in result.text


def test_download_stops_at_the_body_cap(fake_dns) -> None:
    fake_dns["data.example.com"] = [_PUBLIC]
    url = "https://data.example.com/big.csv"
    body = b"x" * (MAX_BODY_BYTES + 500_000)
    response = _FakeResponse(200, body, "text/csv")
    result, _ = _fetch(url, {url: response})
    assert result.download_truncated
    assert result.body_bytes == MAX_BODY_BYTES
    # The stream was abandoned at the cap, not read to the end.
    assert response.chunks_served < len(body) // 65536
    assert "download stopped" in format_result(result)


def test_returned_text_is_capped_with_a_note(fake_dns) -> None:
    fake_dns["data.example.com"] = [_PUBLIC]
    url = "https://data.example.com/long.txt"
    body = ("a" * (MAX_TEXT_CHARS + 5_000)).encode()
    result, _ = _fetch(url, {url: _FakeResponse(200, body, "text/plain")})
    assert len(result.text) == MAX_TEXT_CHARS
    assert result.text_total_chars == MAX_TEXT_CHARS + 5_000
    assert "Truncated" in format_result(result)


def test_binary_content_type_is_refused(fake_dns) -> None:
    fake_dns["data.example.com"] = [_PUBLIC]
    url = "https://data.example.com/chart.png"
    with pytest.raises(FetchError, match="cannot return as text"):
        _fetch(url, {url: _FakeResponse(200, b"\x89PNG\r\n", "image/png")})


def test_http_error_status_is_a_structured_error_not_an_exception(fake_dns) -> None:
    fake_dns["data.example.com"] = [_PUBLIC]
    url = "https://data.example.com/missing"
    with pytest.raises(FetchError, match="HTTP 404"):
        _fetch(url, {url: _FakeResponse(404, b"no such dataset", "text/plain")})


def test_timeout_is_a_structured_error(fake_dns) -> None:
    fake_dns["data.example.com"] = [_PUBLIC]
    url = "https://data.example.com/slow"
    with pytest.raises(FetchError, match="did not answer within"):
        _fetch(url, {url: requests.Timeout()})


def test_handler_reports_errors_as_observations(fake_dns) -> None:
    from data_formulator.analyst.skills.base import SkillContext
    from data_formulator.analyst.skills.web_fetch.skill import get_skill

    skill = get_skill()
    result = skill.handle_tool(
        "fetch_url", {"url": "http://169.254.169.254/latest/meta-data/"},
        SkillContext(client=None, workspace=None))
    assert "fetch_url failed" in result.text and "metadata" in result.text
    assert "no tool" in skill.handle_tool(
        "other", {}, SkillContext(client=None, workspace=None)).text


# ---------------------------------------------------------------------------
# Embedded credentials: refused outright, and never echoed anywhere.
# ---------------------------------------------------------------------------

_SECRET = "s3cr3tpass"


@pytest.mark.parametrize("local_mode", [True, False])
@pytest.mark.parametrize("url", [
    f"https://user:{_SECRET}@data.example.com/x.csv",
    "https://user@data.example.com/x.csv",
    f"http://user:{_SECRET}@192.168.10.20/x.csv",
])
def test_userinfo_urls_are_refused_and_never_echoed(fake_dns, url, local_mode) -> None:
    fake_dns["data.example.com"] = [_PUBLIC]
    with pytest.raises(ValueError, match="embedded credentials") as excinfo:
        validate_fetch_url(url, local_mode=local_mode)
    assert _SECRET not in str(excinfo.value)


def test_scheme_refusal_does_not_echo_credentials(fake_dns) -> None:
    with pytest.raises(ValueError) as excinfo:
        validate_fetch_url(f"ftp://user:{_SECRET}@data.example.com/x", local_mode=True)
    assert _SECRET not in str(excinfo.value)


def test_redirect_to_a_userinfo_url_is_refused_without_echoing(fake_dns) -> None:
    fake_dns["data.example.com"] = [_PUBLIC]
    start = "https://data.example.com/start"
    session = _FakeSession({
        start: _FakeResponse(302, location=f"https://user:{_SECRET}@data.example.com/x.csv"),
    })
    with pytest.raises(FetchError, match="embedded credentials") as excinfo:
        fetch(start, local_mode=True, session=session)
    assert _SECRET not in str(excinfo.value)
    assert session.calls == [start]


def test_redirect_scheme_refusal_scrubs_a_password_containing_an_at_sign(fake_dns) -> None:
    # The redirect target's scheme is refused by the redirect helper,
    # whose error message quotes the target. A password containing a
    # raw @ must be scrubbed whole: a scrub that stops at the first @
    # leaves the password's tail in the message, dressed as a user name.
    fake_dns["data.example.com"] = [_PUBLIC]
    start = "https://data.example.com/start"
    session = _FakeSession({
        start: _FakeResponse(302, location="ftp://user:p@ssw0rd@evil.example.com/x"),
    })
    with pytest.raises(FetchError) as excinfo:
        fetch(start, local_mode=True, session=session)
    message = str(excinfo.value)
    assert "p@ssw0rd" not in message
    assert "ssw0rd" not in message
    assert "ftp://evil.example.com/x" in message
    assert session.calls == [start]


# ---------------------------------------------------------------------------
# Mid-body and extraction failures are FetchErrors, not raw exceptions.
# ---------------------------------------------------------------------------


class _ExplodingResponse(_FakeResponse):
    def __init__(self, failure: Exception, **kwargs: Any):
        super().__init__(200, b"partial body that never finishes", "text/csv", **kwargs)
        self._failure = failure

    def iter_content(self, chunk_size: int = 1):
        yield b"partial "
        raise self._failure


@pytest.mark.parametrize("failure", [
    requests.exceptions.ChunkedEncodingError("stream broke"),
    requests.exceptions.ReadTimeout("read timed out"),
    requests.ConnectionError("connection reset"),
])
def test_mid_body_failure_is_a_fetch_error(fake_dns, failure) -> None:
    fake_dns["data.example.com"] = [_PUBLIC]
    url = "https://data.example.com/data.csv"
    with pytest.raises(FetchError, match="did not complete"):
        _fetch(url, {url: _ExplodingResponse(failure)})


def test_extraction_failure_is_a_fetch_error(fake_dns, monkeypatch: pytest.MonkeyPatch) -> None:
    import data_formulator.analyst.skills.web_fetch.fetcher as fetcher_module

    def explode(html: str) -> str:
        raise RuntimeError("parser blew up")

    monkeypatch.setattr(fetcher_module, "extract_readable_text", explode)
    fake_dns["data.example.com"] = [_PUBLIC]
    url = "https://data.example.com/page"
    with pytest.raises(FetchError, match="could not be reduced to readable text"):
        _fetch(url, {url: _FakeResponse(200, b"<html><body>hi</body></html>", "text/html")})


def test_extraction_input_is_capped(fake_dns, monkeypatch: pytest.MonkeyPatch) -> None:
    import data_formulator.analyst.skills.web_fetch.fetcher as fetcher_module

    seen: list[int] = []

    def measure(html: str) -> str:
        seen.append(len(html))
        return "text"

    monkeypatch.setattr(fetcher_module, "extract_readable_text", measure)
    fake_dns["data.example.com"] = [_PUBLIC]
    url = "https://data.example.com/huge"
    body = b"<html><body>" + b"<p>x</p>" * 200_000 + b"</body></html>"
    result, _ = _fetch(url, {url: _FakeResponse(200, body, "text/html")})
    assert result.kind == "html"
    assert seen == [fetcher_module.MAX_EXTRACT_CHARS]


def test_non_text_charset_falls_back_to_utf8(fake_dns) -> None:
    # charset=hex names a bytes-to-bytes codec, not a text encoding:
    # codecs.lookup finds it, but decoding text with it raises
    # LookupError. The decode must fall back to UTF-8, not escape
    # fetch() as a raw LookupError.
    fake_dns["data.example.com"] = [_PUBLIC]
    url = "https://data.example.com/data.csv"
    result, _ = _fetch(url, {url: _FakeResponse(200, b"a,b\n1,2\n", "text/csv; charset=hex")})
    assert result.text == "a,b\n1,2\n"


def test_non_text_charset_in_an_error_body_stays_a_fetch_error(fake_dns) -> None:
    # The error-excerpt path decodes too; the same unusable charset
    # there must still surface as the structured FetchError.
    fake_dns["data.example.com"] = [_PUBLIC]
    url = "https://data.example.com/missing"
    with pytest.raises(FetchError, match="HTTP 404") as excinfo:
        _fetch(url, {url: _FakeResponse(404, b"no such dataset", "text/plain; charset=hex")})
    assert "no such dataset" in str(excinfo.value)


def test_total_budget_stops_the_fetch_before_the_first_request(
        fake_dns, monkeypatch: pytest.MonkeyPatch) -> None:
    import data_formulator.analyst.skills.web_fetch.fetcher as fetcher_module

    monkeypatch.setattr(fetcher_module, "TOTAL_TIMEOUT_SECONDS", -1)
    fake_dns["data.example.com"] = [_PUBLIC]
    url = "https://data.example.com/data.csv"
    session = _FakeSession({url: _FakeResponse(200, b"a,b\n", "text/csv")})
    with pytest.raises(FetchError, match="overall budget"):
        fetch(url, local_mode=True, session=session)
    assert session.calls == []


# ---------------------------------------------------------------------------
# Audit logging: one line per fetch or refusal, host and path only.
# ---------------------------------------------------------------------------


def test_fetch_and_refusal_are_logged_without_query_or_credentials(
        fake_dns, caplog: pytest.LogCaptureFixture) -> None:
    import logging

    fake_dns["data.example.com"] = [_PUBLIC]
    url = "https://data.example.com/data.csv?token=sekrit"
    with caplog.at_level(logging.INFO, logger="data_formulator.analyst.skills.web_fetch.fetcher"):
        _fetch(url, {url: _FakeResponse(200, b"a,b\n1,2\n", "text/csv")})
        with pytest.raises(FetchError):
            fetch("http://169.254.169.254/latest/meta-data/?token=sekrit",
                  local_mode=False, session=_FakeSession({}))
    assert "data.example.com/data.csv" in caplog.text
    assert "169.254.169.254/latest/meta-data/" in caplog.text
    assert "sekrit" not in caplog.text


# ---------------------------------------------------------------------------
# Address pinning: the checked address is the connected address.
# ---------------------------------------------------------------------------


def test_pinned_session_ignores_environment_and_uses_pinned_adapters() -> None:
    from data_formulator.analyst.skills.web_fetch.pinned_http import (
        _PinnedAdapter,
        build_pinned_session,
    )

    session = build_pinned_session({})
    assert session.trust_env is False
    assert isinstance(session.adapters["http://"], _PinnedAdapter)
    assert isinstance(session.adapters["https://"], _PinnedAdapter)


def test_pinned_connection_connects_to_the_checked_address_not_a_fresh_lookup(
        monkeypatch: pytest.MonkeyPatch) -> None:
    import urllib3.util.connection
    from urllib3.exceptions import NewConnectionError

    from data_formulator.analyst.skills.web_fetch.pinned_http import (
        _pinned_connection_classes,
    )

    pins = {"rebind.example.com": ("93.184.216.34",)}
    _, https_cls = _pinned_connection_classes(pins)
    connected: list[tuple] = []

    class _Sock:
        pass

    def fake_create_connection(address, timeout=None, source_address=None,
                               socket_options=None):
        connected.append(address)
        return _Sock()

    monkeypatch.setattr(
        urllib3.util.connection, "create_connection", fake_create_connection)
    # The resolver now answers with a private address (the rebind). The
    # connection must not consult it: it dials the pinned, checked one.
    def rebound_getaddrinfo(host, port, *args, **kwargs):
        return _addrinfo(_PRIVATE)

    monkeypatch.setattr(socket, "getaddrinfo", rebound_getaddrinfo)
    conn = https_cls("rebind.example.com", 443)
    conn._new_conn()
    assert connected == [("93.184.216.34", 443)]
    # The host name is untouched, so SNI and certificate verification
    # still use the name, not the address.
    assert conn.host == "rebind.example.com"

    # A host with no pin fails closed instead of resolving.
    http_cls, _ = _pinned_connection_classes({})
    with pytest.raises(NewConnectionError):
        http_cls("never-validated.example.com", 80)._new_conn()


# ---------------------------------------------------------------------------
# End-to-end rebinding, through a real local server and a real session:
# the resolver answers the checked address at validation time and a
# different (dead) address at connect time. Without pinning the fetch
# would dial the dead address; with pinning it uses the checked one.
# ---------------------------------------------------------------------------


class _CsvHandler:
    """Builds a BaseHTTPRequestHandler serving one CSV body (or a redirect)."""

    @staticmethod
    def make(body: bytes = b"", location: str | None = None):
        from http.server import BaseHTTPRequestHandler

        class Handler(BaseHTTPRequestHandler):
            def do_GET(self):  # noqa: N802 - http.server's name
                if location:
                    self.send_response(302)
                    self.send_header("Location", location)
                    self.end_headers()
                    return
                self.send_response(200)
                self.send_header("Content-Type", "text/csv")
                self.send_header("Content-Length", str(len(body)))
                self.end_headers()
                self.wfile.write(body)

            def log_message(self, *args):  # keep the test output quiet
                pass

        return Handler


@pytest.fixture
def rebinding_dns(monkeypatch: pytest.MonkeyPatch):
    """getaddrinfo that flips its answer at connect time.

    Validation-time lookups (port None or 443, as the policy and the
    metadata check make them) answer 127.0.0.1 for the test names;
    a lookup of a test *name* at a server port — what an unpinned
    connect would do — answers 127.0.0.2, where nothing listens.
    Literal addresses pass through to the real resolver.
    """
    real_getaddrinfo = socket.getaddrinfo
    server_ports: set[int] = set()

    def getaddrinfo(host, port, *args, **kwargs):
        if host in ("data.example.com", "other.example.com"):
            if port in server_ports:
                return _addrinfo("127.0.0.2")
            return _addrinfo("127.0.0.1")
        return real_getaddrinfo(host, port, *args, **kwargs)

    monkeypatch.setattr(socket, "getaddrinfo", getaddrinfo)
    monkeypatch.delenv("DF_ALLOWED_API_BASES", raising=False)
    return server_ports


def _serve(handler) -> tuple[Any, int]:
    import threading
    from http.server import ThreadingHTTPServer

    server = ThreadingHTTPServer(("127.0.0.1", 0), handler)
    thread = threading.Thread(target=server.serve_forever, daemon=True)
    thread.start()
    return server, server.server_address[1]


def test_fetch_uses_the_checked_address_when_dns_rebinds(rebinding_dns) -> None:
    server, port = _serve(_CsvHandler.make(body=b"a,b\n1,2\n"))
    rebinding_dns.add(port)
    try:
        result = fetch(f"http://data.example.com:{port}/data.csv", local_mode=True)
    finally:
        server.shutdown()
    assert result.status == 200
    assert "a,b" in result.text


def test_redirect_hop_is_pinned_to_its_own_checked_address(rebinding_dns) -> None:
    target_server, target_port = _serve(_CsvHandler.make(body=b"x,y\n3,4\n"))
    start_server, start_port = _serve(_CsvHandler.make(
        location=f"http://other.example.com:{target_port}/data.csv"))
    rebinding_dns.update({start_port, target_port})
    try:
        result = fetch(f"http://data.example.com:{start_port}/start", local_mode=True)
    finally:
        start_server.shutdown()
        target_server.shutdown()
    assert result.status == 200
    assert "x,y" in result.text
    assert f"other.example.com:{target_port}" in result.final_url
