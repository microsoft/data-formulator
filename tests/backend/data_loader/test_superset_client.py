from types import SimpleNamespace

import pytest
import requests

from data_formulator.data_loader import superset_client
from data_formulator.data_loader.superset_client import SupersetClient
from data_formulator.data_loader.superset_data_loader import SupersetLoader

pytestmark = [pytest.mark.backend]


class _Response:
    def __init__(self, payload=None, status=200, location=None):
        self._payload = payload or {}
        self.status_code = status
        self.headers = {"Location": location} if location else {}

    def json(self):
        return self._payload

    def raise_for_status(self):
        if self.status_code >= 400:
            raise requests.HTTPError(f"status {self.status_code}", response=self)


def _install_fake_requests(monkeypatch, responses):
    calls = []
    queue = list(responses)

    def fake_request(method, url, **kwargs):
        calls.append((method, url, kwargs))
        return queue.pop(0)

    monkeypatch.setattr(
        superset_client, "requests",
        SimpleNamespace(request=fake_request, HTTPError=requests.HTTPError))
    return calls


def test_client_redirect_to_a_metadata_address_is_rejected(monkeypatch):
    _install_fake_requests(monkeypatch, [
        _Response(status=302, location="http://169.254.169.254/")])
    client = SupersetClient("https://superset.test")
    with pytest.raises(ValueError, match="metadata"):
        client.list_datasets("token")


def test_client_sends_the_bearer_token_to_the_configured_host(monkeypatch):
    calls = _install_fake_requests(monkeypatch, [_Response({"result": []})])
    client = SupersetClient("https://superset.test")
    assert client.list_datasets("token") == {"result": []}
    assert calls[0][2]["headers"] == {"Authorization": "Bearer token"}


def test_scheme_less_superset_url_defaults_to_http():
    # Superset's own default (and a local install's) is plain HTTP on 8088; an explicit https:// is kept.
    loader = SupersetLoader({"url": "superset.test:8088", "access_token": "token"})
    assert loader.url == "http://superset.test:8088"
    assert SupersetLoader({"url": "https://superset.test", "access_token": "token"}).url == "https://superset.test"
