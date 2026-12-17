# Copyright (c) Microsoft Corporation.
# Licensed under the MIT License.

from types import SimpleNamespace

import pytest

from data_formulator.data_loader.safe_http import (
    get_following_safe_redirects,
    request_following_safe_redirects,
)

pytestmark = [pytest.mark.backend, pytest.mark.security]


class _FakeSession:
    def __init__(self, responses):
        self._responses = list(responses)
        self.calls = []

    def request(self, method, url, **kwargs):
        self.calls.append((method, url, kwargs))
        return self._responses.pop(0)


def _response(status, location=None):
    return SimpleNamespace(
        status_code=status,
        headers={"Location": location} if location else {},
        close=lambda: None,
    )


def test_post_redirect_to_a_metadata_address_is_rejected():
    session = _FakeSession([_response(307, "http://169.254.169.254/latest/meta-data/")])
    with pytest.raises(ValueError, match="metadata"):
        request_following_safe_redirects(
            session, "POST", "https://api.example.com/load", json={"query": {}})
    assert len(session.calls) == 1


def test_post_302_becomes_a_get_and_drops_the_body():
    session = _FakeSession([
        _response(302, "https://api.example.com/moved"),
        _response(200),
    ])
    response = request_following_safe_redirects(
        session, "POST", "https://api.example.com/load", json={"query": {}})
    assert response.status_code == 200
    assert session.calls[0][0] == "POST"
    assert session.calls[1][0] == "GET"
    assert "json" not in session.calls[1][2]


def test_post_307_replays_method_and_body_to_the_checked_target():
    session = _FakeSession([
        _response(307, "https://api.example.com/other"),
        _response(200),
    ])
    request_following_safe_redirects(
        session, "POST", "https://api.example.com/load", json={"query": {"x": 1}})
    assert session.calls[1][0] == "POST"
    assert session.calls[1][2]["json"] == {"query": {"x": 1}}


def test_credential_headers_follow_only_the_issuing_host_and_scheme():
    session = _FakeSession([
        _response(302, "https://other.example.com/target"),
        _response(200),
    ])
    request_following_safe_redirects(
        session, "GET", "https://api.example.com/data",
        credential_headers={"Authorization": "Bearer tok"},
        credential_host="api.example.com")
    assert session.calls[0][2]["headers"] == {"Authorization": "Bearer tok"}
    assert not session.calls[1][2]["headers"]


def test_params_are_sent_only_on_the_first_hop():
    session = _FakeSession([
        _response(302, "https://api.example.com/moved?own=1"),
        _response(200),
    ])
    request_following_safe_redirects(
        session, "GET", "https://api.example.com/data", params={"q": "x"})
    assert session.calls[0][2]["params"] == {"q": "x"}
    assert session.calls[1][2]["params"] is None


def test_credential_headers_are_withheld_on_a_scheme_downgrade():
    session = _FakeSession([
        _response(302, "http://api.example.com/target"),
        _response(200),
    ])
    request_following_safe_redirects(
        session, "GET", "https://api.example.com/data",
        credential_headers={"Authorization": "Bearer tok"},
        credential_host="api.example.com")
    assert session.calls[0][2]["headers"] == {"Authorization": "Bearer tok"}
    assert not session.calls[1][2]["headers"]


def test_post_303_becomes_a_get_and_drops_the_body():
    session = _FakeSession([
        _response(303, "https://api.example.com/see-other"),
        _response(200),
    ])
    request_following_safe_redirects(
        session, "POST", "https://api.example.com/submit", json={"a": 1})
    assert session.calls[1][0] == "GET"
    assert "json" not in session.calls[1][2]


def test_redirect_chain_is_capped():
    session = _FakeSession([
        _response(302, "https://api.example.com/next") for _ in range(6)
    ])
    with pytest.raises(ValueError, match="Too many redirects"):
        request_following_safe_redirects(session, "GET", "https://api.example.com/start")


def test_hop_validator_sees_every_hop_and_can_refuse_a_redirect_target():
    seen = []

    def validator(url):
        seen.append(url)
        if "private" in url:
            raise ValueError("refused by policy")

    session = _FakeSession([
        _response(302, "https://api.example.com/private"),
        _response(200),
    ])
    with pytest.raises(ValueError, match="refused by policy"):
        request_following_safe_redirects(
            session, "GET", "https://api.example.com/start", hop_validator=validator)
    # The validator ran on the first hop and on the redirect target, and
    # the refused target was never requested.
    assert seen == ["https://api.example.com/start", "https://api.example.com/private"]
    assert len(session.calls) == 1


def test_hop_validator_runs_on_the_get_helper_too():
    class _GetSession:
        def __init__(self, responses):
            self._responses = list(responses)
            self.calls = []

        def get(self, url, **kwargs):
            self.calls.append(url)
            return self._responses.pop(0)

    seen = []
    session = _GetSession([_response(302, "https://api.example.com/moved"), _response(200)])
    response = get_following_safe_redirects(
        session, "https://api.example.com/start", hop_validator=seen.append)
    assert response.status_code == 200
    assert seen == ["https://api.example.com/start", "https://api.example.com/moved"]


# ---------------------------------------------------------------------------
# Effective-port credential gating (finding 25)
#
# A service on a different port of the same host is a different origin:
# credentials issued for one port must not follow a redirect to another.
# ---------------------------------------------------------------------------

_CREDENTIALS = {"Authorization": "Bearer <redacted>"}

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


class _FakeGetSession:
    def __init__(self, responses):
        self._responses = list(responses)
        self.calls = []

    def get(self, url, **kwargs):
        self.calls.append((url, kwargs))
        return self._responses.pop(0)


@pytest.mark.parametrize("start_url,location,forwarded", _PORT_MATRIX)
def test_request_helper_credentials_respect_the_effective_port(
        start_url, location, forwarded):
    session = _FakeSession([_response(302, location), _response(200)])
    request_following_safe_redirects(
        session, "GET", start_url,
        credential_headers=_CREDENTIALS, credential_host="svc.example.com")
    assert session.calls[0][2]["headers"] == _CREDENTIALS
    hop_headers = session.calls[1][2]["headers"] or {}
    assert ("Authorization" in hop_headers) is forwarded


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


def test_request_helper_never_attaches_credentials_for_an_unparseable_port():
    # The initial URL's port cannot be determined, so the credential
    # check fails closed: the credential is withheld even on hop one.
    session = _FakeSession([_response(200)])
    request_following_safe_redirects(
        session, "GET", "https://svc.example.com:notaport/start",
        credential_headers=_CREDENTIALS, credential_host="svc.example.com")
    assert not session.calls[0][2]["headers"]


def test_get_helper_never_attaches_credentials_for_an_unparseable_port():
    session = _FakeGetSession([_response(200)])
    get_following_safe_redirects(
        session, "https://svc.example.com:notaport/start",
        credential_headers=_CREDENTIALS, credential_host="svc.example.com")
    assert not session.calls[0][1]["headers"]


def test_request_helper_withholds_credentials_from_an_unparseable_port_hop():
    session = _FakeSession([
        _response(302, "https://svc.example.com:notaport/target"),
        _response(200),
    ])
    request_following_safe_redirects(
        session, "GET", "https://svc.example.com/start",
        credential_headers=_CREDENTIALS, credential_host="svc.example.com")
    assert session.calls[0][2]["headers"] == _CREDENTIALS
    assert not session.calls[1][2]["headers"]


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
