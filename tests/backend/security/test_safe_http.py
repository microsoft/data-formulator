# Copyright (c) Microsoft Corporation.
# Licensed under the MIT License.

from types import SimpleNamespace

import pytest

from data_formulator.data_loader.safe_http import get_following_safe_redirects

pytestmark = [pytest.mark.backend, pytest.mark.security]


class _FakeGetSession:
    def __init__(self, responses):
        self._responses = list(responses)
        self.calls = []

    def get(self, url, **kwargs):
        self.calls.append((url, kwargs))
        return self._responses.pop(0)


def _response(status, location=None):
    return SimpleNamespace(
        status_code=status,
        headers={"Location": location} if location else {},
        close=lambda: None,
    )


_CREDENTIALS = {"Authorization": "Bearer <redacted>"}


def test_credential_headers_follow_only_the_issuing_host_and_scheme():
    session = _FakeGetSession([
        _response(302, "https://other.example.com/target"),
        _response(200),
    ])
    get_following_safe_redirects(
        session, "https://api.example.com/data",
        credential_headers=_CREDENTIALS, credential_host="api.example.com")
    assert session.calls[0][1]["headers"] == _CREDENTIALS
    assert not session.calls[1][1]["headers"]


def test_credential_headers_are_withheld_on_a_scheme_downgrade():
    session = _FakeGetSession([
        _response(302, "http://api.example.com/target"),
        _response(200),
    ])
    get_following_safe_redirects(
        session, "https://api.example.com/data",
        credential_headers=_CREDENTIALS, credential_host="api.example.com")
    assert session.calls[0][1]["headers"] == _CREDENTIALS
    assert not session.calls[1][1]["headers"]


# ---------------------------------------------------------------------------
# Effective-port credential gating (finding 25)
#
# A service on a different port of the same host is a different origin:
# credentials issued for one port must not follow a redirect to another.
# ---------------------------------------------------------------------------

_PORT_MATRIX = [
    # A mismatched port withholds the credential on the redirect hop.
    ("https://svc.example.com:8443/start", "https://svc.example.com:9443/target", False),
    ("https://svc.example.com:8443/start", "https://svc.example.com/target", False),
    ("https://svc.example.com/start", "https://svc.example.com:8443/target", False),
    ("http://svc.example.com:8080/start", "http://svc.example.com:9090/target", False),
    # The same effective port keeps the credential, whether the port is
    # spelled out on both hops or only on one.
    ("https://svc.example.com:8443/start", "https://svc.example.com:8443/target", True),
    ("https://svc.example.com:443/start", "https://svc.example.com/target", True),
    ("http://svc.example.com:80/start", "http://svc.example.com/target", True),
]


@pytest.mark.parametrize("start_url,location,forwarded", _PORT_MATRIX)
def test_get_helper_credentials_respect_the_effective_port(
        start_url, location, forwarded):
    session = _FakeGetSession([_response(302, location), _response(200)])
    get_following_safe_redirects(
        session, start_url,
        credential_headers=_CREDENTIALS, credential_host="svc.example.com")
    assert session.calls[0][1]["headers"] == _CREDENTIALS
    hop_headers = session.calls[1][1]["headers"] or {}
    assert ("Authorization" in hop_headers) is forwarded


def test_get_helper_never_attaches_credentials_for_an_unparseable_port():
    # The initial URL's port cannot be determined, so the credential
    # check fails closed: the credential is withheld even on hop one.
    session = _FakeGetSession([_response(200)])
    get_following_safe_redirects(
        session, "https://svc.example.com:notaport/start",
        credential_headers=_CREDENTIALS, credential_host="svc.example.com")
    assert not session.calls[0][1]["headers"]


def test_get_helper_withholds_credentials_from_an_unparseable_port_hop():
    session = _FakeGetSession([
        _response(302, "https://svc.example.com:notaport/target"),
        _response(200),
    ])
    get_following_safe_redirects(
        session, "https://svc.example.com/start",
        credential_headers=_CREDENTIALS, credential_host="svc.example.com")
    assert session.calls[0][1]["headers"] == _CREDENTIALS
    assert not session.calls[1][1]["headers"]
