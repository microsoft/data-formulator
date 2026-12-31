"""User-supplied connector hosts must not reach cloud instance metadata (SSRF)."""
from __future__ import annotations

import json
from unittest.mock import Mock

import pytest
from flask import Flask

from data_formulator import data_connector
from data_formulator.errors import AppError, ErrorCode

pytestmark = [pytest.mark.backend]


@pytest.fixture()
def source(monkeypatch):
    loader_class = Mock()
    connector = data_connector.DataConnector(loader_class, "user-db", default_params={})
    monkeypatch.setattr(connector, "_get_identity", lambda: "user:test")
    monkeypatch.setattr(connector, "_inject_credentials", lambda params: None)
    monkeypatch.setattr(connector, "_uses_configured_params", lambda: False)
    return connector


@pytest.mark.parametrize("params", [
    {"host": "169.254.169.254"},
    {"server": "tcp:169.254.169.254,1433"},
    {"url": "http://169.254.169.254/latest/meta-data/"},
    {"api_url": "http://168.63.129.16/machine"},
    {"endpoint": "http://[fd00:ec2::254]/"},
    # Loaders that name their host parameter differently (finding 1):
    # Socrata, Databricks, and Kusto.
    {"domain": "169.254.169.254"},
    {"server_hostname": "169.254.169.254"},
    {"kusto_cluster": "https://169.254.169.254/"},
])
def test_connect_rejects_metadata_hosts(source, params):
    with Flask(__name__).test_request_context():
        with pytest.raises(AppError) as exc:
            source._connect({**params, "port": "80"})
    assert exc.value.code == ErrorCode.ACCESS_DENIED
    source._loader_class.assert_not_called()


@pytest.mark.parametrize("host", ["db.internal.example", "10.1.2.3", "localhost", "192.168.0.10:5432"])
def test_connect_allows_ordinary_and_private_hosts(source, host):
    with Flask(__name__).test_request_context():
        assert source._connect({"host": host}) is source._loader_class.return_value


def test_administrator_configured_hosts_are_not_checked(source, monkeypatch):
    monkeypatch.setattr(source, "_uses_configured_params", lambda: True)
    source._default_params = {"host": "configured-host"}
    with Flask(__name__).test_request_context():
        source._connect({"host": "169.254.169.254"})
    source._loader_class.assert_called_with({"host": "configured-host"})


def test_discover_options_rejects_metadata_hosts(monkeypatch):
    from data_formulator.data_loader import DATA_LOADERS
    from data_formulator.error_handler import register_error_handlers

    loader_class = Mock()
    monkeypatch.setitem(DATA_LOADERS, "metadata_test", loader_class)
    monkeypatch.setattr("data_formulator.configuration.user_connectors_disabled", lambda: False)
    app = Flask(__name__)
    app.register_blueprint(data_connector.connectors_bp)
    register_error_handlers(app)
    response = app.test_client().post("/api/data-loaders/discover-options", json={
        "loader_type": "metadata_test", "param_name": "database", "params": {"host": "169.254.169.254"},
    })
    assert response.get_json()["error"]["code"] == ErrorCode.ACCESS_DENIED
    loader_class.discover_param_options.assert_not_called()


# Finding 1 happened because _HOST_PARAMS is a hand-maintained list of
# parameter names that drifted from the loaders. This test is the guard
# against that drift: any loader parameter whose name names a network
# host must either be checked (_HOST_PARAMS) or be exempt here, with the
# reason recorded. A new loader that adds a host parameter under a new
# name fails this test until a reviewer makes that call explicitly.
_HOST_NAMING_PARAMS = {
    "host", "server", "endpoint", "url", "api_url", "domain",
    "server_hostname", "kusto_cluster", "environment_url", "site_url",
    "base_url", "hostname", "cluster", "server_url", "service_url",
    "connection_string",
}

_HOST_PARAM_EXEMPTIONS = {
    # Dataverse validates the host itself: its normalizer only accepts
    # known Dataverse suffixes.
    "environment_url": "suffix-allowlisted by the loader's own normalizer",
    # Search Console's site_url is a Google property identifier sent to
    # Google's API, not a host the server connects to.
    "site_url": "a property identifier, not a network host",
    # A connection string can embed endpoints; the generic connector
    # check cannot parse it, but the Azure Blob loader parses its own
    # connection string and runs the metadata check on every endpoint
    # component.
    "connection_string": "embeds endpoints; the Azure Blob loader checks them itself",
}


def test_every_host_naming_loader_param_is_checked_or_exempt():
    from data_formulator.data_loader import DATA_LOADERS

    unchecked = []
    for loader_type, loader_class in sorted(DATA_LOADERS.items()):
        for param in loader_class.list_params():
            name = param.get("name")
            if name in _HOST_NAMING_PARAMS:
                if name not in data_connector._HOST_PARAMS and name not in _HOST_PARAM_EXEMPTIONS:
                    unchecked.append(f"{loader_type}.{name}")
    assert unchecked == []


@pytest.mark.parametrize("params", [{"credentials_path": "/etc/service-account.json"}, {"aws_profile": "prod"}])
def test_users_cannot_point_a_hosted_server_at_its_own_credentials(source, monkeypatch, params):
    monkeypatch.setattr("data_formulator.auth.identity.is_local_mode", lambda: False)
    with Flask(__name__).test_request_context():
        with pytest.raises(AppError) as exc:
            source._connect(params)
    assert exc.value.code == ErrorCode.ACCESS_DENIED and "hosted" in exc.value.message
    source._loader_class.assert_not_called()

    monkeypatch.setattr("data_formulator.auth.identity.is_local_mode", lambda: True)
    with Flask(__name__).test_request_context():
        source._connect(params)
    source._loader_class.assert_called_with(params)


def test_an_administrators_server_credentials_work_on_a_hosted_server(source, monkeypatch):
    monkeypatch.setattr("data_formulator.auth.identity.is_local_mode", lambda: False)
    source._default_params = {"project_id": "p", "credentials_path": "/keys/sa.json"}
    with Flask(__name__).test_request_context():
        source._connect({"dataset": "sales"})
    source._loader_class.assert_called_with({"project_id": "p", "credentials_path": "/keys/sa.json", "dataset": "sales"})


def test_a_stored_server_credential_is_not_reconnected_on_a_hosted_server(source, monkeypatch):
    monkeypatch.setattr("data_formulator.auth.identity.is_local_mode", lambda: False)
    monkeypatch.setattr(source, "_vault_retrieve", lambda identity: {"aws_profile": "prod"})
    monkeypatch.setattr(source, "_vault_delete", Mock())
    assert source._try_auto_reconnect("user:test") is None
    source._loader_class.assert_not_called()


@pytest.mark.parametrize("local, admin, shown", [(True, False, True), (False, True, True), (False, False, False)])
def test_server_credential_fields_are_offered_only_to_those_who_may_set_them(monkeypatch, local, admin, shown):
    from data_formulator.analyst.skills.configure import setup_files
    from data_formulator.data_loader import DATA_LOADERS
    from data_formulator.error_handler import register_error_handlers

    monkeypatch.setattr("data_formulator.auth.identity.is_local_mode", lambda: local)
    monkeypatch.setattr("data_formulator.routes.configurations.can_configure", lambda: admin)
    app = Flask(__name__)
    app.register_blueprint(data_connector.connectors_bp)
    register_error_handlers(app)
    loaders = {entry["type"]: entry for entry in app.test_client().get("/api/data-loaders").get_json()["data"]["loaders"]}
    assert ("credentials_path" in {p["name"] for p in loaders["bigquery"]["params"]}) is shown
    assert ("aws_profile" in {p["name"] for p in loaders["athena"]["params"]}) is shown

    connector = data_connector.DataConnector(DATA_LOADERS["bigquery"], "bq", default_params={})
    with app.test_request_context():
        assert ("credentials_path" in {p["name"] for p in connector.get_frontend_config()["params_form"]}) is shown

    # The agent's connection files follow the same rule, and say why.
    content = json.dumps({"type": "bigquery", "params": {"project_id": "p", "credentials_path": "/keys/sa.json"}})
    if shown:
        setup_files.check("bq.connection.json", content)
    else:
        with pytest.raises(ValueError, match="administrator"):
            setup_files.check("bq.connection.json", content)


def test_an_administrator_may_connect_with_server_credentials_on_a_hosted_server(source, monkeypatch):
    monkeypatch.setattr("data_formulator.auth.identity.is_local_mode", lambda: False)
    monkeypatch.setattr("data_formulator.routes.configurations.can_configure", lambda: True)
    with Flask(__name__).test_request_context():
        source._connect({"credentials_path": "/keys/sa.json"})
    source._loader_class.assert_called_with({"credentials_path": "/keys/sa.json"})
