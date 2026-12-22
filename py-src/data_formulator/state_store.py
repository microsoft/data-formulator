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
import json
import os
import tempfile
import threading
import time
from abc import ABC, abstractmethod
from dataclasses import dataclass
from pathlib import Path, PurePosixPath
from typing import Any, Callable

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
        if self.root.exists() and not target.parent.resolve().is_relative_to(self.root.resolve()):
            raise ValueError("Invalid state path.")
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


def state_backend() -> str:
    return os.environ.get("DF_STATE_STORE", "").strip().lower() or "local"


def get_state_store() -> StateStore:
    backend = state_backend()
    if backend == "local":
        return _LOCAL
    if backend != "azure_blob":
        raise ValueError(f"Unknown DF_STATE_STORE {backend!r}; use 'local' or 'azure_blob'.")
    container = os.environ.get("DF_STATE_BLOB_CONTAINER", "").strip()
    prefix = os.environ.get("DF_STATE_BLOB_PREFIX", "").strip() or "_server/"
    with _remote_lock:
        if (container, prefix) not in _remote:
            from flask import current_app, has_app_context
            from data_formulator.workspace_factory import _build_azure_container_client

            # The account comes from the workspace blob settings (--azure-blob-* flags or their env variables).
            cfg = dict(current_app.config.get("CLI_ARGS", {}) if has_app_context() else {})
            if container:
                cfg["azure_blob_container"] = container
            _remote[(container, prefix)] = AzureBlobStateStore(_build_azure_container_client(cfg), prefix)
        return _remote[(container, prefix)]


# -- User homes ----------------------------------------------------------------------------------------------------

# What a user's home holds that must outlive the server's disk (design-docs/83). Workspaces have their own backend;
# catalog_cache/ is rebuilt from the sources; lock and temporary files are the process's own.
_HOME_FILES = ("model_endpoints.json", "connector_preferences.json", "workflow_last_runs.json")
_HOME_FOLDERS = {"workflows": (".yaml", ".yml"), "themes": (".json",), "connectors": (".json",)}
_IMPORTED = ".imported"
_imported: set[str] = set()
_imported_lock = threading.Lock()


def _remote_home(folder: Path) -> tuple[str, str] | None:
    """(the folder's path in the store, its user home's path) when a remote store keeps it, else None.

    A remote store keeps the homes of signed-in users (and the local owner) under ``DATA_FORMULATOR_HOME``; an
    anonymous visitor's home (``browser:`` identities) stays on local disk, like its ephemeral workspaces.
    """
    if state_backend() == "local":
        return None
    from data_formulator.datalake.workspace import get_data_formulator_home

    try:
        relative = PurePosixPath(Path(folder).relative_to(get_data_formulator_home()).as_posix())
    except ValueError:
        return None
    parts = relative.parts
    if "users" not in parts:
        return None
    index = parts.index("users")
    if index + 1 >= len(parts) or parts[index + 1].startswith("browser"):
        return None
    return relative.as_posix(), "/".join(parts[:index + 2])


def _import_local_home(store: StateStore, home: str) -> None:
    """Copy a user home's files that exist only on local disk into the remote store, once (create-only, so a
    stored copy is never replaced). After that the local copies are no longer read."""
    with _imported_lock:
        if home in _imported:
            return
    if store.read(f"{home}/{_IMPORTED}") is None:
        local = LocalStateStore()
        names = [f"{home}/{name}" for name in _HOME_FILES]
        for folder, suffixes in _HOME_FOLDERS.items():
            names += [path for path in local.list(f"{home}/{folder}")
                      if path.endswith(suffixes) and "/" not in path[len(f"{home}/{folder}/"):]]
        for name in names:
            try:
                record = local.read(name)
            except ValueError:
                continue
            if record is not None:
                try:
                    store.write(name, record.data, expected=None)
                except StateConflict:
                    pass
        try:
            store.write(f"{home}/{_IMPORTED}", b"", expected=None)
        except StateConflict:
            pass
    with _imported_lock:
        _imported.add(home)


class HomeFiles:
    """A folder in a user's home, read and written through the state store.

    Locally (and for anonymous visitors, or a folder outside ``DATA_FORMULATOR_HOME``) it is the folder on disk, as
    always. With ``DF_STATE_STORE=azure_blob`` a signed-in user's home lives in the store at the same path under
    ``DATA_FORMULATOR_HOME``, so it survives redeploys and is shared by replicas. Names are plain file names.
    """

    # A remote read may be answered from this process's copy this recent; this process's own writes show at once.
    MAX_AGE = 5.0

    def __init__(self, folder: Path | str):
        remote = _remote_home(Path(folder))
        if remote is None:
            self._store, self._prefix, self._max_age = LocalStateStore(Path(folder)), "", 0.0
        else:
            self._store, self._prefix, self._max_age = get_state_store(), remote[0] + "/", self.MAX_AGE
            _import_local_home(self._store, remote[1])

    def _path(self, name: str) -> str:
        name = _clean(name)
        if "/" in name:
            raise ValueError("Invalid file name.")
        return self._prefix + name

    def read(self, name: str, *, fresh: bool = False) -> Record | None:
        return self._store.read(self._path(name), max_age=0 if fresh else self._max_age)

    def read_text(self, name: str) -> str | None:
        record = self.read(name)
        return record.data.decode("utf-8") if record else None

    def write_text(self, name: str, text: str, *, expected: str | None = ANY) -> str:
        """Write *name*; with *expected* (a version from :meth:`read`, or None for "must not exist") only if unchanged,
        else :class:`StateConflict`."""
        return self._store.write(self._path(name), text.encode("utf-8"), expected=expected)

    def delete(self, name: str) -> None:
        self._store.delete(self._path(name))

    def exists(self, name: str) -> bool:
        return self.read_text(name) is not None

    def names(self, suffixes: tuple[str, ...]) -> list[str]:
        """File names directly in this folder that end with one of *suffixes*."""
        folder = self._prefix.rstrip("/") if self._prefix else ""
        if not folder:
            root = self._store.root
            if not root.is_dir():
                return []
            return sorted(item.name for item in root.iterdir()
                          if item.is_file() and not item.is_symlink() and item.name.endswith(suffixes))
        return sorted(path[len(folder) + 1:] for path in self._store.list(folder)
                      if "/" not in path[len(folder) + 1:] and path.endswith(suffixes))

    def update_json(self, name: str, change: Callable[[Any], Any], default: Any) -> Any:
        """Read-modify-write a JSON file; *change* gets the current value (or *default*) and returns the new one.
        The write lands only if no one else wrote the file meanwhile; otherwise it is redone on the newer value."""
        path = self._path(name)
        for _ in range(5):
            record = self._store.read(path)
            try:
                current = json.loads(record.data.decode("utf-8")) if record else default
            except ValueError:
                current = default
            value = change(current)
            data = json.dumps(value, ensure_ascii=False, indent=2).encode("utf-8") + b"\n"
            try:
                self._store.write(path, data, expected=record.version if record else None)
                return value
            except StateConflict:
                continue
        raise StateConflict(f"{name} kept changing; try again.")
