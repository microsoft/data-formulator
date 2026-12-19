"""The server state store: local files (today's layout) and Azure Blob (shared by replicas)."""

from __future__ import annotations

import json
import time
from types import SimpleNamespace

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

    save = configuration.save_configuration
    real_write = AzureBlobStateStore.write

    def racing_write(self, path, data, *, expected=state_store.ANY):
        if path == "configuration.json" and not getattr(racing_write, "raced", False):
            racing_write.raced = True
            # Another replica saves between this save's read and its write.
            other = AzureBlobStateStore(blob_state)
            other.write(path, json.dumps({"version": 1, "revision": 1, "overrides": {}}).encode(),
                        expected=other.read(path).version if other.read(path) else None)
        return real_write(self, path, data, expected=expected)

    monkeypatch.setattr(AzureBlobStateStore, "write", racing_write)
    workflow = ("version: 1\nname: Team report\noverview: Review data\ndeliverables: [Report]\n"
                "steps:\n  - id: review\n    instructions: Review data\n")
    with pytest.raises(configuration.ConfigurationConflict):
        save({"workflows": {"server/team.yaml": {"content": workflow}}}, 0)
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
