from __future__ import annotations

import json
import re
from types import SimpleNamespace

import pytest

from data_formulator.analyst.skills.base import SkillContext
from data_formulator.analyst.skills.configure import setup_files
from data_formulator.analyst.skills.workspace.skill import WorkspaceSkill
from data_formulator.data_loader.external_data_loader import ExternalDataLoader
from data_formulator.datalake.workspace import Workspace

pytestmark = pytest.mark.backend

IDENTITY = "setup-user"


class Warehouse(ExternalDataLoader):
    DISPLAY_NAME = "Warehouse"
    IDENTITY_PARAMS = ("host",)

    @staticmethod
    def list_params():
        return [{"name": "host", "required": True, "tier": "connection"},
                {"name": "database", "tier": "connection"},
                {"name": "password", "tier": "auth", "sensitive": True}]

    @classmethod
    def auth_paths(cls):
        return [{"id": "password", "fields": ["password"]}, {"id": "sso", "fields": []}]


@pytest.fixture
def connectors(monkeypatch):
    """The user's live connections: what a connection file's status is computed from."""
    monkeypatch.setitem(__import__("data_formulator.data_loader", fromlist=["DATA_LOADERS"]).DATA_LOADERS, "warehouse", Warehouse)
    monkeypatch.setattr("data_formulator.configuration.user_connectors_disabled", lambda: False)
    live: list[SimpleNamespace] = []
    monkeypatch.setattr("data_formulator.data_connector._visible_connector_items",
                        lambda identity: [(item._source_id, item, False) for item in live])
    monkeypatch.setattr("data_formulator.data_connector._connector_connection_status",
                        lambda connector, identity, **_: (connector.connected, False, False))
    return live


@pytest.fixture
def ctx(tmp_path):
    return SkillContext(client=None, workspace=Workspace(IDENTITY, root_dir=tmp_path), payload={})


def _write(ctx, path, spec, **extra):
    return json.loads(WorkspaceSkill().handle_tool("create_file", {"path": path, "content": json.dumps(spec), **extra}, ctx).text)


def _read_status(ctx, path):
    return json.loads(WorkspaceSkill().handle_tool("read_file", {"path": path}, ctx).text)["files"][0]["setup_status"]


def test_connection_files_are_checked_before_they_are_saved(ctx, connectors):
    for spec, message in [
        ({"type": "oracle"}, "unavailable"),
        ({"type": "warehouse", "params": {"port": "5432"}}, "no setting 'port'"),
        ({"type": "warehouse", "params": {"password": "hunter2"}}, "password is a secret"),
        ({"type": "warehouse", "auth": "token"}, "auth must be one of"),
        ({"type": "", "params": {"host": "x"}}, "Choose a connector type"),
        ({"type": "warehouse", "host": "x"}, "Unknown key"),
    ]:
        with pytest.raises(ValueError, match=message):
            _write(ctx, "files/db.connection.json", spec)
    assert ctx.workspace.list_workspace_files() == []
    with pytest.raises(ValueError, match="live under files/"):
        _write(ctx, "scratch/db.connection.json", {"type": "warehouse"})
    # An empty secret names what the user types; an empty type lets the user choose in the form.
    assert _write(ctx, "files/db.connection.json", {"type": "warehouse", "params": {"password": ""}})["setup"]["kind"] == "connection"
    assert _write(ctx, "files/any.connection.json", {"type": ""})["setup"]["status"] == {
        "kind": "connection", "state": "incomplete", "note": "No connector type is chosen yet."}


def test_connection_status_is_computed_from_the_users_connections(ctx, connectors):
    written = _write(ctx, "files/db.connection.json", {"type": "warehouse", "name": "Sales DB", "auth": "sso",
                                                       "params": {"host": "db.example.com"}})
    assert written["display_name"] == "Sales DB"
    assert written["setup"]["status"] == {"kind": "connection", "state": "not_connected"}

    # Connecting elsewhere (the form, the sidebar) shows in the same file, which is never rewritten.
    connectors.append(SimpleNamespace(_loader_class=Warehouse, _default_params={"host": "db.example.com"},
                                      _source_id="warehouse:sales", _display_name="Sales DB", connected=True))
    content_hash = written["content_hash"]
    assert _read_status(ctx, "files/db.connection.json") == {
        "kind": "connection", "state": "connected", "connector_id": "warehouse:sales", "name": "Sales DB"}
    assert ctx.workspace.read_workspace_file("db.connection.json")[0].content_hash == content_hash

    connectors[0].connected = False
    assert _read_status(ctx, "files/db.connection.json")["state"] == "not_connected"
    # Another host is another connection.
    other = _write(ctx, "files/other.connection.json", {"type": "warehouse", "params": {"host": "other.example.com"}})
    assert other["setup"]["status"]["state"] == "not_connected" and "connector_id" not in other["setup"]["status"]
    missing = _write(ctx, "files/blank.connection.json", {"type": "warehouse"})
    assert missing["setup"]["status"]["missing"] == ["host"]


def test_the_result_says_when_the_form_connects_by_itself(ctx, connectors, monkeypatch):
    note = lambda written: written["setup"].get("note", "")
    spec = {"type": "warehouse", "params": {"host": "db.example.com"}}
    # Only when the user lets tools run automatically; ask leaves the click to the user.
    monkeypatch.setattr("data_formulator.configuration.tools_mode", lambda: "ask")
    assert "auto_connect" not in _write(ctx, "files/asked.connection.json", spec)["setup"]
    monkeypatch.setattr("data_formulator.configuration.tools_mode", lambda: "auto")
    written = _write(ctx, "files/db.connection.json", spec)
    assert written["setup"]["auto_connect"] is True and "connecting" in note(written)
    # The user still has a setting or a secret to give: the form waits for them.
    assert note(_write(ctx, "files/blank.connection.json", {"type": "warehouse"})) == ""

    class Vault(Warehouse):
        @staticmethod
        def list_params():
            return [{"name": "host", "required": True}, {"name": "token", "required": True, "sensitive": True}]

    monkeypatch.setitem(__import__("data_formulator.data_loader", fromlist=["DATA_LOADERS"]).DATA_LOADERS, "vault", Vault)
    locked = _write(ctx, "files/vault.connection.json", {"type": "vault", "params": {"host": "vault.example.com"}})
    assert locked["setup"]["status"]["needs_secret"] is True and note(locked) == ""


def test_a_failed_connect_is_reported_until_it_succeeds(ctx, connectors):
    _write(ctx, "files/db.connection.json", {"type": "warehouse", "params": {"host": "db.example.com"}})
    setup_files.record_connect_error(IDENTITY, Warehouse, {"host": "db.example.com", "password": "x"}, "Connection test failed")
    # Another user's failure is theirs.
    setup_files.record_connect_error("someone-else", Warehouse, {"host": "db.example.com"}, "Denied")
    assert _read_status(ctx, "files/db.connection.json") == {
        "kind": "connection", "state": "failed", "error": "Connection test failed"}
    setup_files.clear_connect_error(IDENTITY, Warehouse, {"host": "db.example.com"})
    assert _read_status(ctx, "files/db.connection.json")["state"] == "not_connected"


def test_agent_edits_are_checked_like_new_files(ctx, connectors):
    written = _write(ctx, "files/db.connection.json", {"type": "warehouse", "params": {"host": "db.example.com"}})
    with pytest.raises(ValueError, match="SETUP FILE NOT SAVED"):
        WorkspaceSkill().handle_tool("edit_file", {"path": "files/db.connection.json", "expected_content_hash": written["content_hash"],
                                                   "content": json.dumps({"type": "warehouse", "params": {"password": "x"}})}, ctx)
    edited = json.loads(WorkspaceSkill().handle_tool("edit_file", {
        "path": "files/db.connection.json", "expected_content_hash": written["content_hash"],
        "content": json.dumps({"type": "warehouse", "params": {"host": "db.example.com", "database": "sales"}})}, ctx).text)
    assert edited["setup"]["status"]["state"] == "not_connected"
    # The user's edits in the form follow the same rules.
    with pytest.raises(ValueError, match="secret"):
        setup_files.check("db.connection.json", json.dumps({"type": "warehouse", "params": {"password": "x"}}))
    assert setup_files.check("notes.md", "anything") is None


def test_a_plain_file_that_looks_like_setup_saves_with_a_hint(ctx, connectors):
    write = lambda path, content: json.loads(WorkspaceSkill().handle_tool(
        "create_file", {"path": path, "content": content}, ctx).text)
    connection = json.dumps({"type": "warehouse", "params": {"host": "db.example.com"}})
    cases = [
        ("files/nyc.connections.json", connection, "files/nyc.connection.json"),
        ("files/tools.mcp.yaml", "mcpServers: {}", "files/tools.mcp.json"),
        ("files/mcp.json", '{"mcpServers": {}}', "files/setup.mcp.json"),
        ("files/daily.workflow.yml", "name: Daily", "files/daily.workflow.yaml"),
        # Content shaped like a setup file, under a plain name.
        ("files/nyc_connection.json", connection, "files/nyc.connection.json"),
        ("files/servers.json", '{"mcpServers": {"docs": {"url": "https://example.com/mcp"}}}', "files/servers.mcp.json"),
        ("files/notes/report.yaml", "revises: workflows://daily.yaml\nname: Daily", "files/notes/report.workflow.yaml"),
    ]
    for path, content, suggestion in cases:
        assert suggestion in write(path, content)["setup_hint"]
    # JSON for any other purpose saves as it is, with nothing to say.
    for path, content in [("files/flight_connections.json", '[{"from": "SEA", "to": "JFK"}]'),
                          ("files/settings.json", json.dumps({"type": "oracle", "params": {}}))]:
        assert "setup_hint" not in write(path, content)
    assert len(ctx.workspace.list_workspace_files()) == len(cases) + 2


def test_renaming_into_a_setup_file_reports_its_status(ctx, connectors):
    skill = WorkspaceSkill()
    skill.handle_tool("create_file", {"path": "files/notes.json", "content": '{"todo": []}'}, ctx)
    moved = json.loads(skill.handle_tool("move_file", {"path": "files/notes.json", "new_path": "files/notes.connection.json"}, ctx).text)
    assert moved["setup_status"]["state"] == "invalid"
    _write(ctx, "files/db.connection.json", {"type": "warehouse", "params": {"host": "db.example.com"}})
    plain = json.loads(skill.handle_tool("move_file", {"path": "files/db.connection.json", "new_path": "files/db.json"}, ctx).text)
    assert plain["moved"]["to"] == "files/db.json" and "setup_status" not in plain


def test_an_edit_that_makes_a_plain_file_setup_shaped_gets_the_hint(ctx, connectors):
    skill = WorkspaceSkill()
    skill.handle_tool("create_file", {"path": "files/notes.json", "content": '{"todo": {}}'}, ctx)
    content_hash = json.loads(skill.handle_tool("read_file", {"path": "files/notes.json"}, ctx).text)["files"][0]["content_hash"]
    edited = json.loads(skill.handle_tool("edit_file", {
        "path": "files/notes.json", "replacements": [{"old_text": '"todo"', "new_text": '"mcpServers"'}],
        "expected_content_hash": content_hash}, ctx).text)
    assert "files/notes.mcp.json" in edited["setup_hint"]
    # A file that already had the shape (made for another app) is not reminded on every edit.
    assert setup_files.misnamed("claude_desktop_config.json", '{"mcpServers": {"a": {}}}', '{"mcpServers": {}}') is None
