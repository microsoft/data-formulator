# Copyright (c) Microsoft Corporation.
# Licensed under the MIT License.

"""Where the server keeps its own state: installation configuration, its workflow files, share
links and (on Azure Blob) the credential vault. See design-docs/83-server-state-store.md.

``DF_STATE_STORE`` picks the backend:

* ``local`` (default): files under ``DATA_FORMULATOR_HOME``, exactly where they have always been.
* ``azure_blob``: the same relative paths under ``DF_STATE_BLOB_PREFIX`` (default ``_server/``) in
  the workspace blob container (or ``DF_STATE_BLOB_CONTAINER``), so state survives redeploys and is
  shared by replicas.

Writes can be conditional: ``expected=None`` creates only, a version string writes only if the
stored version still matches, and the default writes unconditionally. A lost race raises
:class:`StateConflict` instead of overwriting.
"""

from __future__ import annotations

import hashlib
import os
import tempfile
import threading
import time
from abc import ABC, abstractmethod
from dataclasses import dataclass
from pathlib import Path, PurePosixPath
from typing import Any

from filelock import FileLock


class StateConflict(Exception):
    """A conditional write lost: the stored copy is not the version the caller read."""


class _Any:
    def __repr__(self) -> str:
        return "ANY"


ANY: Any = _Any()


@dataclass(frozen=True)
class Record:
    data: bytes
    version: str


def _clean(path: str) -> str:
    """A relative POSIX path inside the store; never absolute, never climbing out."""
    if not isinstance(path, str) or not path or "\\" in path or "\x00" in path:
        raise ValueError("Invalid state path.")
    parts = PurePosixPath(path).parts
    if PurePosixPath(path).is_absolute() or any(part in ("", ".", "..") for part in parts):
        raise ValueError("Invalid state path.")
    return "/".join(parts)


class StateStore(ABC):
    @abstractmethod
    def read(self, path: str, *, max_age: float = 0) -> Record | None:
        """The stored bytes and their version, or None. ``max_age`` lets a remote store answer from a recent read."""

    @abstractmethod
    def write(self, path: str, data: bytes, *, expected: str | None = ANY) -> str:
        """Store *data*; returns the new version. Raises :class:`StateConflict` when *expected* no longer holds."""

    @abstractmethod
    def delete(self, path: str) -> None:
        """Remove *path*; nothing happens when it is absent."""

    @abstractmethod
    def list(self, prefix: str) -> list[str]:
        """Paths under the folder *prefix* (recursively), relative to the store."""


class LocalStateStore(StateStore):
    """Files under a root folder (``DATA_FORMULATOR_HOME`` unless given)."""

    def __init__(self, root: Path | None = None):
        self._root = root

    @property
    def root(self) -> Path:
        if self._root is not None:
            return self._root
        from data_formulator.datalake.workspace import get_data_formulator_home
        return get_data_formulator_home()

    def path(self, path: str) -> Path:
        target = self.root / _clean(path)
        if target.is_symlink():
            raise ValueError(f"{PurePosixPath(path).name} cannot be a symlink.")
        return target

    @staticmethod
    def _version(data: bytes) -> str:
        return hashlib.sha256(data).hexdigest()

    def read(self, path: str, *, max_age: float = 0) -> Record | None:
        target = self.path(path)
        try:
            data = target.read_bytes()
        except FileNotFoundError:
            return None
        return Record(data, self._version(data))

    def _replace(self, target: Path, data: bytes) -> None:
        target.parent.mkdir(parents=True, exist_ok=True)
        descriptor, temporary = tempfile.mkstemp(prefix=f".{target.stem}-", dir=target.parent)
        try:
            with os.fdopen(descriptor, "wb") as stream:
                stream.write(data)
                stream.flush()
                os.fsync(stream.fileno())
            os.replace(temporary, target)
        finally:
            Path(temporary).unlink(missing_ok=True)

    def write(self, path: str, data: bytes, *, expected: str | None = ANY) -> str:
        target = self.path(path)
        if expected is ANY:
            self._replace(target, data)
            return self._version(data)
        target.parent.mkdir(parents=True, exist_ok=True)
        with FileLock(str(target) + ".lock", timeout=10):
            current = self.read(path)
            if (current.version if current else None) != expected:
                raise StateConflict(f"{path} changed since it was read.")
            self._replace(target, data)
        return self._version(data)

    def delete(self, path: str) -> None:
        self.path(path).unlink(missing_ok=True)

    def list(self, prefix: str) -> list[str]:
        folder = self.root / _clean(prefix)
        if not folder.is_dir() or folder.is_symlink():
            return []
        return sorted(str(PurePosixPath(_clean(prefix)) / item.relative_to(folder).as_posix())
                      for item in folder.rglob("*")
                      if item.is_file() and not item.is_symlink() and not item.name.endswith(".lock")
                      and not item.name.startswith("."))


class AzureBlobStateStore(StateStore):
    """The same relative paths as blobs under *prefix*, versioned by ETag."""

    def __init__(self, container_client, prefix: str = "_server/"):
        self._container = container_client
        self._prefix = prefix.strip("/") + "/" if prefix.strip("/") else ""
        self._cache: dict[str, tuple[float, Record | None]] = {}
        self._cache_lock = threading.Lock()

    def _name(self, path: str) -> str:
        return self._prefix + _clean(path)

    def _remember(self, path: str, record: Record | None, stamp: float, *, add: bool = False) -> None:
        """Keep *record* for reads with ``max_age``. Only paths read that way are cached (share images and vault
        entries never are: ``add`` is set only by such reads), and an older stamp never replaces a newer entry,
        so a read that started before a write cannot bring back what the write replaced."""
        with self._cache_lock:
            cached = self._cache.get(path)
            if (cached is not None or add) and (cached is None or cached[0] <= stamp):
                self._cache[path] = (stamp, record)

    def read(self, path: str, *, max_age: float = 0) -> Record | None:
        from azure.core.exceptions import ResourceNotFoundError

        path = _clean(path)
        started = time.monotonic()
        if max_age > 0:
            with self._cache_lock:
                cached = self._cache.get(path)
            if cached and started - cached[0] < max_age:
                return cached[1]
        try:
            download = self._container.get_blob_client(self._name(path)).download_blob()
            record = Record(download.readall(), download.properties.etag)
        except ResourceNotFoundError:
            record = None
        self._remember(path, record, started, add=max_age > 0)
        return record

    def write(self, path: str, data: bytes, *, expected: str | None = ANY) -> str:
        from azure.core import MatchConditions
        from azure.core.exceptions import ResourceExistsError, ResourceModifiedError

        path = _clean(path)
        blob = self._container.get_blob_client(self._name(path))
        try:
            if expected is ANY:
                result = blob.upload_blob(data, overwrite=True)
            elif expected is None:
                result = blob.upload_blob(data, overwrite=False)
            else:
                result = blob.upload_blob(data, overwrite=True, etag=expected,
                                          match_condition=MatchConditions.IfNotModified)
        except (ResourceExistsError, ResourceModifiedError) as exc:
            with self._cache_lock:
                self._cache.pop(path, None)
            raise StateConflict(f"{path} changed since it was read.") from exc
        version = result.get("etag") if isinstance(result, dict) else getattr(result, "etag", None)
        self._remember(path, Record(data, version), time.monotonic())
        return version

    def delete(self, path: str) -> None:
        from azure.core.exceptions import ResourceNotFoundError

        path = _clean(path)
        try:
            self._container.get_blob_client(self._name(path)).delete_blob()
        except ResourceNotFoundError:
            pass
        self._remember(path, None, time.monotonic())

    def list(self, prefix: str) -> list[str]:
        start = self._name(prefix).rstrip("/") + "/"
        return sorted(blob.name[len(self._prefix):] for blob in self._container.list_blobs(name_starts_with=start))


_LOCAL = LocalStateStore()
_remote: dict[tuple, StateStore] = {}
_remote_lock = threading.Lock()


def _setting(cfg: dict, name: str, env: str, default: str = "") -> str:
    return str(cfg.get(name) or os.environ.get(env, default)).strip()


def state_backend() -> str:
    from flask import current_app, has_app_context

    cfg = current_app.config.get("CLI_ARGS", {}) if has_app_context() else {}
    return _setting(cfg, "state_store", "DF_STATE_STORE", "local").lower() or "local"


def get_state_store() -> StateStore:
    from flask import current_app, has_app_context

    backend = state_backend()
    if backend == "local":
        return _LOCAL
    if backend != "azure_blob":
        raise ValueError(f"Unknown DF_STATE_STORE {backend!r}; use 'local' or 'azure_blob'.")
    cfg = dict(current_app.config.get("CLI_ARGS", {}) if has_app_context() else {})
    container = _setting(cfg, "state_blob_container", "DF_STATE_BLOB_CONTAINER")
    if container:
        cfg["azure_blob_container"] = container
    prefix = _setting(cfg, "state_blob_prefix", "DF_STATE_BLOB_PREFIX", "_server/")
    key = (cfg.get("azure_blob_connection_string") or os.environ.get("AZURE_BLOB_CONNECTION_STRING"),
           cfg.get("azure_blob_account_url") or os.environ.get("AZURE_BLOB_ACCOUNT_URL"),
           cfg.get("azure_blob_container") or os.environ.get("AZURE_BLOB_CONTAINER", "data-formulator"), prefix)
    with _remote_lock:
        if key not in _remote:
            from data_formulator.workspace_factory import _build_azure_container_client
            _remote[key] = AzureBlobStateStore(_build_azure_container_client(cfg), prefix)
        return _remote[key]
