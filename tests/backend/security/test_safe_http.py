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
