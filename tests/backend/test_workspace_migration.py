"""Contract tests for workspace migration (identity restore) and cleanup.

The same migrate scenario runs against BOTH workspace managers — the local
folder manager and the Azure Blob manager (over an in-memory container) —
because the blob manager once inherited the local manager's filesystem-only
``move_workspaces_from`` / ``delete_all_workspaces`` and crashed on them,
which made the post-login "Import" restore fail on every blob-backed
deployment.

Scenario: the anonymous (source) home holds two sessions. ``alpha`` is new
to the signed-in (target) home; ``beta`` exists in both, exercising the
merge rule (data files copied only when missing, ``workspace.yaml`` tables
merged by name, ``workspace_meta.json`` copied only when missing, the
destination's ``session_state.json`` kept).
"""
from __future__ import annotations

import json
from types import SimpleNamespace

import pytest
import yaml

pytestmark = [pytest.mark.backend]


# ── In-memory Azure Blob container (workspace-manager API surface) ──────

class _FakeBlobClient:
    def __init__(self, container: "_FakeWsContainer", name: str):
        self._container = container
        self._name = name

    @property
    def url(self) -> str:
        return f"https://fake.invalid/container/{self._name}"

    def get_blob_properties(self):
        from azure.core.exceptions import ResourceNotFoundError

        if self._name not in self._container.blobs:
            raise ResourceNotFoundError("no such blob")
        return SimpleNamespace(
            etag="etag-1",
            copy=SimpleNamespace(status="success"),
        )

    def upload_blob(self, data, overwrite=False):
        if isinstance(data, str):
            data = data.encode("utf-8")
        self._container.blobs[self._name] = bytes(data)
        return {"etag": "etag-1"}

    def start_copy_from_url(self, source_url: str):
        src_name = source_url.split("/container/", 1)[1]
        if src_name not in self._container.blobs:
            from azure.core.exceptions import ResourceNotFoundError

            raise ResourceNotFoundError("no such blob")
        self._container.blobs[self._name] = self._container.blobs[src_name]


class _FakeWsContainer:
    def __init__(self):
        self.blobs: dict[str, bytes] = {}

    def get_blob_client(self, name: str) -> _FakeBlobClient:
        return _FakeBlobClient(self, name)

    def download_blob(self, name: str):
        from azure.core.exceptions import ResourceNotFoundError

        if name not in self.blobs:
            raise ResourceNotFoundError("no such blob")
        data = self.blobs[name]
        return SimpleNamespace(readall=lambda: data)

    def delete_blob(self, name: str):
        from azure.core.exceptions import ResourceNotFoundError

        if name not in self.blobs:
            raise ResourceNotFoundError("no such blob")
        del self.blobs[name]

    def list_blobs(self, name_starts_with: str = ""):
        return [SimpleNamespace(name=name)
                for name in sorted(self.blobs)
                if name.startswith(name_starts_with)]


# ── Backend-agnostic seeding / reading ──────────────────────────────────

def _yaml_bytes(tables: dict) -> bytes:
    return yaml.dump({"tables": tables}, allow_unicode=True).encode("utf-8")


def _meta_bytes(display_name: str) -> bytes:
    return json.dumps({
        "id": display_name,
        "displayName": display_name,
        "createdAt": "2026-01-01T00:00:00+00:00",
        "updatedAt": "2026-01-01T00:00:00+00:00",
    }).encode("utf-8")


_ALPHA_FILES = {
    "workspace.yaml": _yaml_bytes({"t_alpha": {"rows": 1}}),
    "workspace_meta.json": _meta_bytes("alpha"),
    "session_state.json": b'{"origin": "source-alpha"}',
    "data/alpha.parquet": b"alpha-data",
}

_BETA_SOURCE_FILES = {
    "workspace.yaml": _yaml_bytes({
        "shared": {"origin": "source"},
        "src_only": {"rows": 2},
    }),
    "workspace_meta.json": _meta_bytes("beta-source"),
    "session_state.json": b'{"origin": "source-beta"}',
    "data/shared.parquet": b"shared-source",
    "data/src_only.parquet": b"src-only-data",
}

_BETA_TARGET_FILES = {
    "workspace.yaml": _yaml_bytes({
        "shared": {"origin": "target"},
        "dst_only": {"rows": 3},
    }),
    "workspace_meta.json": _meta_bytes("beta-target"),
    "session_state.json": b'{"origin": "target-beta"}',
    "data/shared.parquet": b"shared-target",
    "data/dst_only.parquet": b"dst-only-data",
}


class _Harness:
    """Uniform file access over a local root or a blob prefix."""

    def __init__(self, kind: str, root, container=None):
        self.kind = kind
        self.root = root  # Path for local, prefix str for blob
        self.container = container

    def put(self, ws_id: str, rel: str, data: bytes):
        if self.kind == "local":
            path = self.root / ws_id / rel
            path.parent.mkdir(parents=True, exist_ok=True)
            path.write_bytes(data)
        else:
            self.container.blobs[f"{self.root}{ws_id}/{rel}"] = data

    def get(self, ws_id: str, rel: str):
        if self.kind == "local":
            path = self.root / ws_id / rel
            return path.read_bytes() if path.exists() else None
        return self.container.blobs.get(f"{self.root}{ws_id}/{rel}")

    def workspace_ids(self) -> list[str]:
        if self.kind == "local":
            if not self.root.exists():
                return []
            return sorted(c.name for c in self.root.iterdir() if c.is_dir())
        ids = set()
        for name in self.container.blobs:
            if name.startswith(self.root):
                first = name[len(self.root):].split("/")[0]
                if first:
                    ids.add(first)
        return sorted(ids)

    def is_empty(self) -> bool:
        if self.kind == "local":
            return not self.root.exists() or not any(self.root.iterdir())
        return not any(n.startswith(self.root) for n in self.container.blobs)


@pytest.fixture(params=["local", "blob"])
def backends(request, tmp_path):
    """(source_mgr, target_mgr, source_harness, target_harness)."""
    from data_formulator.datalake.workspace_manager import WorkspaceManager

    if request.param == "local":
        src_root = tmp_path / "source"
        dst_root = tmp_path / "target"
        src_root.mkdir()
        dst_root.mkdir()
        yield (
            WorkspaceManager(src_root),
            WorkspaceManager(dst_root),
            _Harness("local", src_root),
            _Harness("local", dst_root),
        )
    else:
        from data_formulator.datalake.azure_blob_workspace_manager import (
            AzureBlobWorkspaceManager,
        )

        container = _FakeWsContainer()
        src_prefix = "users/browseranon/workspaces/"
        dst_prefix = "users/useralice/workspaces/"
        yield (
            AzureBlobWorkspaceManager(container, src_prefix),
            AzureBlobWorkspaceManager(container, dst_prefix),
            _Harness("blob", src_prefix, container),
            _Harness("blob", dst_prefix, container),
        )


def _seed(source_h: _Harness, target_h: _Harness):
    for rel, data in _ALPHA_FILES.items():
        source_h.put("alpha", rel, data)
    for rel, data in _BETA_SOURCE_FILES.items():
        source_h.put("beta", rel, data)
    for rel, data in _BETA_TARGET_FILES.items():
        target_h.put("beta", rel, data)


def test_migrate_contract(backends):
    source_mgr, target_mgr, source_h, target_h = backends
    _seed(source_h, target_h)

    moved = target_mgr.move_workspaces_from(source_mgr.root)

    assert sorted(moved) == ["alpha", "beta"]

    # alpha: copied wholesale.
    for rel, data in _ALPHA_FILES.items():
        assert target_h.get("alpha", rel) == data, rel

    # beta: merged by the local manager's rule.
    assert target_h.get("beta", "data/shared.parquet") == b"shared-target"
    assert target_h.get("beta", "data/src_only.parquet") == b"src-only-data"
    assert target_h.get("beta", "data/dst_only.parquet") == b"dst-only-data"
    assert target_h.get("beta", "workspace_meta.json") == _BETA_TARGET_FILES["workspace_meta.json"]
    assert target_h.get("beta", "session_state.json") == b'{"origin": "target-beta"}'
    merged = yaml.safe_load(target_h.get("beta", "workspace.yaml"))
    assert merged["tables"] == {
        "shared": {"origin": "target"},
        "dst_only": {"rows": 3},
        "src_only": {"rows": 2},
    }

    # Source is emptied by the move; a second migrate is a no-op success.
    assert source_h.is_empty()
    assert target_mgr.move_workspaces_from(source_mgr.root) == []


def test_delete_all_workspaces_contract(backends):
    source_mgr, _target_mgr, source_h, _target_h = backends
    for rel, data in _ALPHA_FILES.items():
        source_h.put("alpha", rel, data)
    for rel, data in _BETA_SOURCE_FILES.items():
        source_h.put("beta", rel, data)
    assert source_h.workspace_ids() == ["alpha", "beta"]

    deleted = source_mgr.delete_all_workspaces()

    assert deleted == 2
    assert source_h.is_empty()
    assert source_mgr.delete_all_workspaces() == 0


# ── Route regression: POST /api/sessions/migrate on the blob backend ────

def test_migrate_route_succeeds_on_blob_backend(monkeypatch):
    from flask import Flask

    from data_formulator.error_handler import register_error_handlers
    from data_formulator.routes import sessions
    from data_formulator.datalake.azure_blob_workspace_manager import (
        AzureBlobWorkspaceManager,
    )

    container = _FakeWsContainer()
    src_prefix = "users/browseranon/workspaces/"
    dst_prefix = "users/useralice/workspaces/"
    source_h = _Harness("blob", src_prefix, container)
    target_h = _Harness("blob", dst_prefix, container)
    _seed(source_h, target_h)

    managers = {
        "browser:anon": AzureBlobWorkspaceManager(container, src_prefix),
        "user:alice": AzureBlobWorkspaceManager(container, dst_prefix),
    }
    monkeypatch.setattr(sessions, "get_identity_id", lambda: "user:alice")
    monkeypatch.setattr(
        sessions, "get_workspace_manager", lambda identity_id: managers[identity_id]
    )

    app = Flask(__name__)
    register_error_handlers(app)
    app.register_blueprint(sessions.session_bp)
    client = app.test_client()

    resp = client.post(
        "/api/sessions/migrate",
        json={"source_identity": "browser:anon"},
    )

    assert resp.status_code == 200
    body = resp.get_json()
    assert body["status"] == "success", body
    assert sorted(body["data"]["moved"]) == ["alpha", "beta"]
    assert source_h.is_empty()
    assert target_h.get("alpha", "data/alpha.parquet") == b"alpha-data"
