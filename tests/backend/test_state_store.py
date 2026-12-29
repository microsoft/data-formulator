"""The server state store: local files (today's layout) and Azure Blob (shared by replicas)."""

from __future__ import annotations

import json
import time
from types import SimpleNamespace
from unittest.mock import patch

import pytest
from azure.core import MatchConditions
from azure.core.exceptions import ResourceExistsError, ResourceModifiedError, ResourceNotFoundError
from cryptography.fernet import Fernet

from data_formulator import state_store
from data_formulator.state_store import AzureBlobStateStore, LocalStateStore, StateConflict

pytestmark = [pytest.mark.backend]


class FakeContainer:
    """An in-memory blob container with ETags, shared by every store built on it (like replicas)."""

    def __init__(self):
        self.blobs: dict[str, tuple[bytes, str]] = {}
        self._next = 0

    def get_blob_client(self, name):
        container = self

        class Blob:
            def download_blob(self):
                if name not in container.blobs:
                    raise ResourceNotFoundError("missing")
                data, etag = container.blobs[name]
                return SimpleNamespace(readall=lambda: data, properties=SimpleNamespace(etag=etag))

            def upload_blob(self, data, overwrite=False, etag=None, match_condition=None):
                current = container.blobs.get(name)
                if not overwrite and current:
                    raise ResourceExistsError("exists")
                if match_condition == MatchConditions.IfNotModified and (not current or current[1] != etag):
                    raise ResourceModifiedError("modified")
                container._next += 1
                container.blobs[name] = (bytes(data), f'"{container._next}"')
                return {"etag": container.blobs[name][1]}

            def delete_blob(self):
                if name not in container.blobs:
                    raise ResourceNotFoundError("missing")
                del container.blobs[name]

        return Blob()

    def list_blobs(self, name_starts_with=""):
        return [SimpleNamespace(name=name) for name in self.blobs if name.startswith(name_starts_with)]


@pytest.fixture(params=["local", "azure_blob"])
def store(request, tmp_path):
    return LocalStateStore(tmp_path) if request.param == "local" else AzureBlobStateStore(FakeContainer())


def test_conditional_writes_never_overwrite_a_newer_copy(store) -> None:
    first = store.write("configuration.json", b"one", expected=None)
    with pytest.raises(StateConflict):
        store.write("configuration.json", b"again", expected=None)
    second = store.write("configuration.json", b"two", expected=first)
    with pytest.raises(StateConflict):
        store.write("configuration.json", b"stale", expected=first)
    assert store.read("configuration.json").data == b"two"
    assert store.read("configuration.json").version == second


def test_paths_list_delete_and_stay_inside_the_store(store) -> None:
    store.write("shares/a.json", b"{}")
    store.write("shares/a.png", b"png")
    store.write("vault/u/k", b"secret")
    assert store.list("shares") == ["shares/a.json", "shares/a.png"]
    store.delete("shares/a.png")
    store.delete("shares/missing.png")
    assert store.list("shares") == ["shares/a.json"] and store.read("shares/a.png") is None
    for bad in ("../escape", "/abs", "a/../b", "a\\b", ""):
        with pytest.raises(ValueError):
            store.read(bad)


def test_local_files_keep_todays_layout_and_refuse_symlinks(tmp_path) -> None:
    store = LocalStateStore(tmp_path)
    store.write("configuration.json", b"{}", expected=None)
    assert (tmp_path / "configuration.json").read_bytes() == b"{}"
    (tmp_path / "outside.json").write_text("x")
    (tmp_path / "shares").mkdir()
    (tmp_path / "shares" / "link.json").symlink_to(tmp_path / "outside.json")
    with pytest.raises(ValueError, match="symlink"):
        store.read("shares/link.json")


def test_a_remote_read_cache_serves_recent_reads_and_sees_its_own_writes() -> None:
    container = FakeContainer()
    replica_a, replica_b = AzureBlobStateStore(container), AzureBlobStateStore(container)
    replica_a.write("configuration.json", b"v1")
    assert replica_b.read("configuration.json", max_age=60).data == b"v1"
    replica_a.write("configuration.json", b"v2")
    # Replica B answers from its recent read until it expires; a fresh read sees the change.
    assert replica_b.read("configuration.json", max_age=60).data == b"v1"
    assert replica_b.read("configuration.json").data == b"v2"
    replica_b.write("configuration.json", b"v3")
    assert replica_b.read("configuration.json", max_age=60).data == b"v3"


def test_the_remote_cache_holds_only_cached_reads_and_never_goes_back_in_time() -> None:
    store = AzureBlobStateStore(FakeContainer())
    store.write("shares/a.png", b"x" * 1000)
    store.read("shares/a.png")
    store.write("vault/u/k", b"secret")
    assert store._cache == {}

    store.write("configuration.json", b"v1")
    started = time.monotonic()
    store.read("configuration.json", max_age=60)
    store.write("configuration.json", b"v2")
    # A read that began before the write finishes after it: it must not replace the newer entry.
    store._remember("configuration.json", state_store.Record(b"v1", '"1"'), started, add=True)
    assert store.read("configuration.json", max_age=60).data == b"v2"


@pytest.fixture()
def blob_state(monkeypatch, tmp_path):
    """DF_STATE_STORE=azure_blob over a fake container; the local home must stay untouched."""
    container = FakeContainer()
    monkeypatch.setenv("DATA_FORMULATOR_HOME", str(tmp_path))
    monkeypatch.setenv("DF_STATE_STORE", "azure_blob")
    monkeypatch.setenv("AZURE_BLOB_CONNECTION_STRING", "UseDevelopmentStorage=true")
    monkeypatch.setattr("data_formulator.workspace_factory._build_azure_container_client", lambda cfg: container)
    monkeypatch.setattr(state_store, "_remote", {})
    return container


def test_configuration_and_its_workflows_live_in_the_remote_store(blob_state, tmp_path) -> None:
    from data_formulator.configuration import ConfigurationConflict, read_configuration, save_configuration

    workflow = ("version: 1\nname: Team report\noverview: Review data\ndeliverables: [Report]\n"
                "steps:\n  - id: review\n    instructions: Review data\n")
    saved = save_configuration({"share_links": True, "workflows": {"server/team.yaml": {"content": workflow}}}, 0)
    reference = saved["overrides"]["workflows"]["server/team.yaml"]["file"]
    assert json.loads(blob_state.blobs["_server/configuration.json"][0])["revision"] == 1
    assert blob_state.blobs[f"_server/{reference}"][0].decode() == workflow
    assert read_configuration()["overrides"]["share_links"] is True
    assert not list(tmp_path.iterdir())
    with pytest.raises(ConfigurationConflict):
        save_configuration({"share_links": False}, 0)


def test_two_replicas_saving_at_once_cannot_overwrite_each_other(blob_state, monkeypatch) -> None:
    from data_formulator import configuration

    real_write = AzureBlobStateStore.write
    raced = False

    def racing_write(self, path, data, *, expected=state_store.ANY):
        nonlocal raced
        if path == "configuration.json" and not raced:
            raced = True
            # Another replica saves between this save's read and its write.
            other = AzureBlobStateStore(blob_state)
            other.write(path, json.dumps({"version": 1, "revision": 1, "overrides": {}}).encode(), expected=None)
        return real_write(self, path, data, expected=expected)

    monkeypatch.setattr(AzureBlobStateStore, "write", racing_write)
    workflow = ("version: 1\nname: Team report\noverview: Review data\ndeliverables: [Report]\n"
                "steps:\n  - id: review\n    instructions: Review data\n")
    with pytest.raises(configuration.ConfigurationConflict):
        configuration.save_configuration({"workflows": {"server/team.yaml": {"content": workflow}}}, 0)
    # The losing save leaves nothing behind: the other replica's configuration, and no orphan workflow file.
    assert json.loads(blob_state.blobs["_server/configuration.json"][0])["overrides"] == {}
    assert not any(name.startswith("_server/workflows/") for name in blob_state.blobs)


def test_shares_live_in_the_remote_store(blob_state, monkeypatch) -> None:
    from data_formulator import shares

    monkeypatch.setattr(shares, "_recent", {})
    png = shares.PNG_SIGNATURE + (13).to_bytes(4, "big") + b"IHDR" + (8).to_bytes(4, "big") * 2 + b"\x00" * 17
    record = shares.create(png, title="Map", caption="", space=None, owner="browser:a")
    assert shares.load(record["id"]) == (record, png)
    assert f"_server/shares/{record['id']}.png" in blob_state.blobs
    meta = f"_server/shares/{record['id']}.json"
    blob_state.blobs[meta] = (json.dumps({**record, "expires": time.time() - 1}).encode(), '"old"')
    assert shares.load(record["id"]) is None
    monkeypatch.setattr(shares, "_last_cleanup", 0.0)
    shares._cleanup(time.time())
    assert not any(name.startswith("_server/shares/") for name in blob_state.blobs)


@pytest.fixture()
def fresh_vault():
    import data_formulator.auth.vault as vault_mod
    vault_mod._vault, vault_mod._initialized = None, False
    yield
    vault_mod._vault, vault_mod._initialized = None, False


def test_a_remote_vault_needs_an_explicit_key(blob_state, fresh_vault, monkeypatch, tmp_path) -> None:
    from data_formulator.auth.vault import get_credential_vault

    monkeypatch.delenv("CREDENTIAL_VAULT_KEY", raising=False)
    monkeypatch.delenv("CREDENTIAL_VAULT", raising=False)
    assert get_credential_vault() is None
    assert not (tmp_path / ".vault_key").exists() and not (tmp_path / "credentials.db").exists()


def test_a_remote_vault_keeps_one_entry_per_credential_and_survives_a_redeploy(
        blob_state, fresh_vault, monkeypatch, tmp_path) -> None:
    import data_formulator.auth.vault as vault_mod
    from data_formulator.auth.vault import get_credential_vault

    key = Fernet.generate_key().decode()
    monkeypatch.setenv("CREDENTIAL_VAULT_KEY", key)
    monkeypatch.delenv("CREDENTIAL_VAULT", raising=False)
    vault = get_credential_vault()
    vault.store("user:alice@corp.com", "superset", {"password": "s1"})
    vault.store("user:alice@corp.com", "mcp:github", {"token": "t1"})
    vault.store("user:bob@corp.com", "superset", {"password": "s2"})
    entries = [name for name in blob_state.blobs if name.startswith("_server/vault/")]
    assert len(entries) == 3 and all(b"s1" not in blob_state.blobs[name][0] for name in entries)
    assert sorted(vault.list_sources("user:alice@corp.com")) == ["mcp:github", "superset"]
    vault.delete("user:alice@corp.com", "superset")
    assert vault.retrieve("user:alice@corp.com", "superset") is None

    # A redeploy: a new process, an empty disk, the same store and key.
    vault_mod._vault, vault_mod._initialized = None, False
    monkeypatch.setattr(state_store, "_remote", {})
    assert get_credential_vault().retrieve("user:bob@corp.com", "superset") == {"password": "s2"}
    assert not (tmp_path / ".vault_key").exists() and not (tmp_path / "credentials.db").exists()


def _redeploy(monkeypatch):
    """A new process on an empty disk: forget this process's store, cache and imports."""
    monkeypatch.setattr(state_store, "_remote", {})
    monkeypatch.setattr(state_store, "_imported", set())


def test_a_signed_in_users_home_lives_in_the_remote_store(blob_state, monkeypatch, tmp_path) -> None:
    from data_formulator.datalake.connector_preferences import connector_is_enabled, set_connector_enabled
    from data_formulator.datalake.workspace import get_user_home, sanitize_identity_dirname
    from data_formulator.routes import model_endpoints
    from data_formulator.themes import ThemeStore
    from data_formulator.workflows import continuity
    from data_formulator.workflows.instances import WorkflowStore

    identity = "user:alice@corp.com"
    home = get_user_home(identity)
    endpoint = model_endpoints._sanitize_entry({"endpoint": "openai", "model": "gpt-5"})
    model_endpoints._write_history(model_endpoints._history_path(identity), [endpoint])
    set_connector_enabled(home, "sales-db", False)
    workflow = ("version: 1\nname: Weekly\noverview: Review data\ndeliverables: [Report]\n"
                "steps:\n  - id: review\n    instructions: Review data\n")
    WorkflowStore(home).save("weekly.yaml", workflow)
    continuity.record_completed_run(identity, "weekly.yaml", "ws-1", "run-1")
    themes = ThemeStore(home)
    monkeypatch.setattr("data_formulator.themes.validate_theme", lambda theme, presets: theme)
    themes.save({"id": "ocean", "name": "Ocean"}, [])

    prefix = f"_server/users/{sanitize_identity_dirname(identity)}/"
    assert {name.removeprefix(prefix) for name in blob_state.blobs if name.startswith(prefix)} >= {
        "model_endpoints.json", "connector_preferences.json", "workflow_last_runs.json",
        "workflows/weekly.yaml", "themes/ocean.json"}
    assert not any(path.is_file() and not path.name.endswith(".lock") for path in tmp_path.rglob("*"))

    _redeploy(monkeypatch)
    assert model_endpoints._read_history(model_endpoints._history_path(identity)) == [endpoint]
    assert not connector_is_enabled(home, "sales-db")
    assert WorkflowStore(home).read("weekly.yaml") == workflow
    assert continuity.last_completed_run(identity, "weekly.yaml")["workspace_id"] == "ws-1"
    assert [theme["id"] for theme in ThemeStore(home).list()] == ["ocean"]


def test_an_anonymous_visitors_home_and_a_space_home(blob_state, monkeypatch, tmp_path) -> None:
    from data_formulator.datalake.connector_preferences import set_connector_enabled
    from data_formulator.datalake.workspace import get_user_home

    visitor = get_user_home("browser:550e8400-e29b-41d4-a716-446655440000")
    set_connector_enabled(visitor, "sales-db", False)
    assert (visitor / "connector_preferences.json").is_file()
    assert not any("browser" in name for name in blob_state.blobs)

    with patch("data_formulator.spaces.current_space", return_value="neurips"):
        member = get_user_home("user:bob@corp.com")
    set_connector_enabled(member, "sales-db", False)
    assert any(name.startswith("_server/sites/neurips/users/") and name.endswith("connector_preferences.json")
               for name in blob_state.blobs)


def test_existing_local_files_are_imported_once_and_never_resurrected(blob_state, monkeypatch, tmp_path) -> None:
    from data_formulator.datalake.workspace import get_user_home
    from data_formulator.themes import ThemeStore

    home = get_user_home("user:carol@corp.com")
    (home / "themes").mkdir(parents=True)
    (home / "themes" / "old.json").write_text(json.dumps({"id": "old", "name": "Old"}))
    assert [theme["id"] for theme in ThemeStore(home).list()] == ["old"]
    assert ThemeStore(home).delete("old")

    _redeploy(monkeypatch)
    # The local copy is still on this disk, but the store already imported this home: the deletion holds.
    assert ThemeStore(home).list() == []


def test_concurrent_updates_to_one_file_are_both_kept(blob_state, monkeypatch) -> None:
    from data_formulator.datalake.connector_preferences import disabled_connector_ids, set_connector_enabled
    from data_formulator.datalake.workspace import get_user_home

    home = get_user_home("user:dan@corp.com")
    real_write = AzureBlobStateStore.write
    raced = False

    def racing_write(self, path, data, *, expected=state_store.ANY):
        nonlocal raced
        if path.endswith("connector_preferences.json") and not raced:
            raced = True
            # Another replica disables a connector between this update's read and its write.
            other = state_store.HomeFiles(home)
            other._store = AzureBlobStateStore(blob_state)
            other.update_json("connector_preferences.json",
                              lambda current: {"disabled_connector_ids": ["crm"]}, {})
        return real_write(self, path, data, expected=expected)

    monkeypatch.setattr(AzureBlobStateStore, "write", racing_write)
    set_connector_enabled(home, "sales-db", False)
    _redeploy(monkeypatch)
    assert disabled_connector_ids(home) == {"crm", "sales-db"}


def test_a_completed_run_is_not_failed_by_its_run_history(blob_state, monkeypatch) -> None:
    from data_formulator.workflows import continuity

    def fail(*args, **kwargs):
        raise StateConflict("busy")

    monkeypatch.setattr(state_store.HomeFiles, "update_json", fail)
    continuity.record_completed_run("user:erin@corp.com", "weekly.yaml", "ws-1", "run-1")


def test_a_workflow_save_checks_and_writes_the_same_version(blob_state, monkeypatch) -> None:
    from data_formulator.datalake.workspace import get_user_home
    from data_formulator.workflows.instances import WorkflowStore
    import hashlib

    workflow = ("version: 1\nname: Weekly\noverview: Review data\ndeliverables: [Report]\n"
                "steps:\n  - id: review\n    instructions: Review data\n")
    store = WorkflowStore(get_user_home("user:frank@corp.com"))
    store.save("weekly.yaml", workflow)
    seen = []
    stale = hashlib.sha256(workflow.encode()).hexdigest()
    # Another replica changes the file; this replica's cached copy still shows the old text.
    AzureBlobStateStore(blob_state).write(store.files._path("weekly.yaml"), workflow.replace("Weekly", "Daily").encode())
    with pytest.raises(ValueError, match="changed"):
        store.save_if_unchanged("weekly.yaml", workflow, stale, check=seen.append)
    assert seen == []
    fresh = hashlib.sha256(workflow.replace("Weekly", "Daily").encode()).hexdigest()
    store.save_if_unchanged("weekly.yaml", workflow, fresh, check=seen.append)
    assert seen == [workflow.replace("Weekly", "Daily")]
