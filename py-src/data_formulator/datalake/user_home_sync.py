# Copyright (c) Microsoft Corporation.
# Licensed under the MIT License.

"""Persistent per-user home state for hosted (Azure Blob) deployments.

A user's home (``DATA_FORMULATOR_HOME/users/<safe_id>/``, or
``sites/<site>/users/<safe_id>/`` inside a space) holds small pieces of
state that are neither workspace content nor credentials:

- ``model_endpoints.json`` - the user's remembered model endpoints
  (``routes/model_endpoints.py``),
- ``workflows/*.yaml`` - the user's own workflow library
  (``workflows/instances.py`` :class:`WorkflowStore`),
- ``themes/<id>.json`` - the user's saved chart themes (``themes.py``),
- ``connector_preferences.json`` - disabled connector ids
  (``datalake/connector_preferences.py``),
- ``connectors/<source>.json`` - the user's connector definitions
  (``data_connector.py``),
- ``workflow_last_runs.json`` - the workflow continuity index
  (``workflows/continuity.py``).

On a hosted deployment that directory sits on the container's local disk,
so every redeploy or replica replacement silently wipes it - saved models,
workflows and themes vanish while their workspaces (blob-backed) survive.
When the workspace backend is Azure Blob, this module gives the
home the same treatment: the local directory stays the working copy, and
its durable copy lives in the same blob container under
``<space prefix>users/<safe_id>/home/`` - a sibling of the workspaces'
``users/<safe_id>/workspaces/`` prefix, so the two can never collide, and
clear of the container-root ``configuration.json`` and ``credentials.db``
blobs.

The sync contract:

- A home is hydrated before first use in a process: stored files the
  local disk lacks are downloaded, local files the store lacks are
  adopted with create-only uploads, and a file both sides hold with
  different bytes is re-uploaded only when the stored etag is the one
  this disk last synced (recorded in a manifest, ``.user-home-sync.json``,
  inside the home). Any other divergence raises OSError rather than
  discarding either side.
- After every mutation, the touched file is uploaded (or its blob
  deleted), guarded by the last synced etag. A failed upload raises
  OSError telling the caller the change is stored on this replica only
  and will not survive a restart, rather than pretending it persisted.
  Two pre-existing best-effort callers are carved out of that rule,
  deliberately: connector spec persist/remove in ``data_connector.py``
  and ``record_completed_run`` in ``workflows/continuity.py`` keep
  their logged-warning contracts, so a sync failure there is logged
  rather than raised.
- An unreachable store at hydration, when the local home holds no state
  at all, raises OSError instead of starting empty: a later upload from
  that empty home would silently overwrite the real stored home. When
  local state does exist, hydration is best-effort (logged warning); the
  local files stay authoritative for this process and the first guarded
  upload surfaces any divergence.
- The sync assumes a single running replica, as the hosted deployment
  runs (max 1); the etag guards turn a replica-replacement overlap into
  a visible failure instead of silent data loss, but running replicas
  concurrently remains unsupported.

Deliberately not synced: the ``workspaces/`` subtree (workspace content -
the workspace backend's own storage, blob-backed in this mode already)
and ``catalog_cache/`` (a derived, schema-versioned cache that rebuilds
from the sources). Transient ``*.lock`` and ``*.tmp`` files and the sync
manifest itself are likewise excluded. Every other backend keeps the
local directory alone, byte-identical: the hooks in the writer modules
call the two helpers below, which are no-ops unless the backend is
Azure Blob and the home is a real per-user home.
"""
from __future__ import annotations

import json
import logging
import os
import tempfile
import threading
from pathlib import Path, PurePosixPath

logger = logging.getLogger(__name__)

_MANIFEST_NAME = '.user-home-sync.json'
_EXCLUDED_TOP_LEVEL = frozenset({'workspaces', 'catalog_cache'})
_TRANSIENT_SUFFIXES = ('.lock', '.tmp')


def _workspace_backend() -> str:
    """The workspace backend, resolved exactly as configuration.py resolves it."""
    try:
        from flask import current_app, has_app_context

        args = current_app.config.get("CLI_ARGS", {}) if has_app_context() else {}
    except ImportError:
        args = {}
    return args.get('workspace_backend') or os.environ.get('WORKSPACE_BACKEND', 'local')


def _cli_args() -> dict:
    try:
        from flask import current_app, has_app_context

        return current_app.config.get("CLI_ARGS", {}) if has_app_context() else {}
    except ImportError:
        return {}


def _is_syncable(relpath: str) -> bool:
    """Whether a home-relative path is durable state worth syncing."""
    parts = PurePosixPath(relpath).parts
    if not parts or parts[0] in _EXCLUDED_TOP_LEVEL:
        return False
    name = parts[-1]
    # Dot-prefixed names are never durable state: the sync manifest and
    # the writers' temp files (``.model_endpoints.json.<random>`` from
    # mkstemp, which carries no .tmp suffix) all live behind a dot, and
    # an orphaned temp must not be adopted as litter at hydration.
    if name.startswith('.'):
        return False
    return name != _MANIFEST_NAME and not name.endswith(_TRANSIENT_SUFFIXES)


class BlobUserHomeStore:
    """Reads and writes one user's home files as blobs under a prefix.

    Reads return each blob's etag alongside its bytes, and writes are
    guarded by the etag the caller based them on, so a write that
    loses a race against another replica surfaces as OSError instead of
    silently replacing the newer file. Azure failures surface as
    OSError, so a caller can never mistake a failed sync for a
    persisted file.
    """

    def __init__(self, container_client, prefix: str):
        self._container = container_client
        self._prefix = prefix

    def _blob(self, relpath: str):
        return self._container.get_blob_client(self._prefix + relpath)

    def list_files(self) -> dict[str, str]:
        """Map every stored home file's relative path to its etag."""
        from azure.core.exceptions import AzureError

        try:
            found = {}
            for blob in self._container.list_blobs(name_starts_with=self._prefix):
                relpath = blob.name[len(self._prefix):]
                if _is_syncable(relpath):
                    found[relpath] = blob.etag
            return found
        except AzureError as exc:
            raise OSError(f'The persistent user home store is unavailable: {exc}') from exc

    def download(self, relpath: str) -> tuple[bytes | None, str | None]:
        """Return (file bytes, etag), or (None, None) when no blob exists."""
        from azure.core.exceptions import AzureError, ResourceNotFoundError

        try:
            download = self._blob(relpath).download_blob()
            return download.readall(), download.properties.etag
        except ResourceNotFoundError:
            return None, None
        except AzureError as exc:
            raise OSError(f'The persistent user home store is unavailable: {exc}') from exc

    def upload(self, relpath: str, data: bytes, etag: str | None) -> str | None:
        """Replace the stored file with *data*, guarded by *etag*.

        *etag* is the etag of the stored copy this write is based on
        (from :meth:`download`, :meth:`list_files` or a previous upload);
        the write lands only if the stored copy is still that version.
        ``None`` means the store held no such file when read, so the
        write is create-only. Returns the new etag. A lost race raises
        OSError: overwriting a file another replica wrote would silently
        discard its changes.
        """
        from azure.core import MatchConditions
        from azure.core.exceptions import AzureError, ResourceModifiedError

        try:
            if etag is not None:
                result = self._blob(relpath).upload_blob(
                    data, overwrite=True, etag=etag,
                    match_condition=MatchConditions.IfNotModified)
            else:
                result = self._blob(relpath).upload_blob(
                    data, overwrite=True,
                    match_condition=MatchConditions.IfMissing)
        except ResourceModifiedError as exc:
            raise OSError(
                f'The persistent user home store copy of {relpath} changed since '
                'this replica read it; refusing to overwrite a file stored by '
                'another replica.'
            ) from exc
        except AzureError as exc:
            raise OSError(
                f'Could not save {relpath} to the persistent user home store: {exc}'
            ) from exc
        if isinstance(result, dict):
            return result.get('etag')
        return getattr(result, 'etag', None)

    def delete(self, relpath: str, etag: str | None) -> None:
        """Delete the stored file, guarded by *etag* when one is known.

        A stored file that is already gone is a successful delete. A
        lost race raises OSError, like :meth:`upload`.
        """
        from azure.core import MatchConditions
        from azure.core.exceptions import AzureError, ResourceModifiedError, ResourceNotFoundError

        try:
            if etag is not None:
                self._blob(relpath).delete_blob(
                    etag=etag, match_condition=MatchConditions.IfNotModified)
            else:
                self._blob(relpath).delete_blob()
        except ResourceNotFoundError:
            return
        except ResourceModifiedError as exc:
            raise OSError(
                f'The persistent user home store copy of {relpath} changed since '
                'this replica read it; refusing to delete a file stored by '
                'another replica.'
            ) from exc
        except AzureError as exc:
            raise OSError(
                f'Could not delete {relpath} from the persistent user home store: {exc}'
            ) from exc


class UserHomeSync:
    """Keeps one per-user home directory reconciled with its blob copy.

    The local directory is the working copy; see the module docstring
    for the hydration and mutation contracts. Provenance - the etag of
    the stored copy this disk last synced, per file - is kept in a
    manifest inside the home so a process restart on the same replica
    can still tell the stored copies it wrote itself from ones another
    replica replaced.
    """

    def __init__(self, home: Path, store: BlobUserHomeStore) -> None:
        self._home = Path(home)
        self._store = store
        self._lock = threading.RLock()
        self._hydrated = False
        self._etags: dict[str, str | None] = {}

    # ── Manifest (per-file synced etags, kept beside the state) ──────

    def _manifest_path(self) -> Path:
        return self._home / _MANIFEST_NAME

    def _load_manifest(self) -> None:
        try:
            data = json.loads(self._manifest_path().read_text(encoding='utf-8'))
        except (OSError, ValueError):
            data = {}
        if isinstance(data, dict):
            self._etags = {str(key): str(value) for key, value in data.items()
                           if isinstance(value, str) and _is_syncable(str(key))}

    def _save_manifest(self) -> None:
        payload = {key: etag for key, etag in sorted(self._etags.items()) if etag}
        try:
            self._home.mkdir(parents=True, exist_ok=True)
            descriptor, temporary = tempfile.mkstemp(
                dir=self._home, prefix=_MANIFEST_NAME + '.', suffix='.tmp')
            try:
                with os.fdopen(descriptor, 'w', encoding='utf-8') as handle:
                    json.dump(payload, handle, ensure_ascii=False, indent=2)
                    handle.write('\n')
                os.replace(temporary, self._manifest_path())
            except BaseException:
                try:
                    os.unlink(temporary)
                except OSError:
                    pass
                raise
        except OSError as exc:
            logger.warning('Could not record the synced user home etags: %s', exc)

    # ── Local scan / write ───────────────────────────────────────────

    def _scan_local(self) -> dict[str, Path]:
        found: dict[str, Path] = {}
        if not self._home.is_dir():
            return found
        for path in sorted(self._home.rglob('*')):
            if path.is_symlink() or not path.is_file():
                continue
            relpath = path.relative_to(self._home).as_posix()
            if _is_syncable(relpath):
                found[relpath] = path
        return found

    def _write_local(self, relpath: str, data: bytes) -> None:
        """Write a downloaded file beside its target and rename, so a
        crash mid-download can never leave a truncated file in place."""
        path = self._home / relpath
        path.parent.mkdir(parents=True, exist_ok=True)
        descriptor, temporary = tempfile.mkstemp(
            dir=path.parent, prefix=path.name + '.', suffix='.tmp')
        try:
            with os.fdopen(descriptor, 'wb') as handle:
                handle.write(data)
            os.replace(temporary, path)
        except BaseException:
            try:
                os.unlink(temporary)
            except OSError:
                pass
            raise

    # ── Hydration ────────────────────────────────────────────────────

    def ensure_hydrated(self) -> None:
        """Reconcile the local home with the store, once per process.

        See the module docstring for the etag rule. A failure leaves the
        home un-hydrated, so a later call retries instead of serving a
        home whose provenance was never established.
        """
        if self._hydrated:
            return
        with self._lock:
            if self._hydrated:
                return
            self._load_manifest()
            local = self._scan_local()
            try:
                stored = self._store.list_files()
            except OSError as exc:
                if local:
                    logger.warning(
                        'Could not check the persistent user home store: %s', exc)
                    self._hydrated = True
                    return
                raise
            for relpath, stored_etag in stored.items():
                path = local.get(relpath)
                if path is None:
                    data, etag = self._store.download(relpath)
                    if data is None:
                        continue  # deleted between the list and the download
                    self._write_local(relpath, data)
                    self._etags[relpath] = etag
                    continue
                data, etag = self._store.download(relpath)
                if data is None or data == path.read_bytes():
                    self._etags[relpath] = etag if data is not None else stored_etag
                    continue
                if stored_etag is not None and self._etags.get(relpath) == stored_etag:
                    # The local file advanced past a copy this disk itself
                    # synced (a mutation whose upload failed, then a restart
                    # on the same replica): re-upload, guarded, and heal.
                    self._etags[relpath] = self._store.upload(
                        relpath, path.read_bytes(), stored_etag)
                    logger.info(
                        'Re-uploaded the local %s over the stored copy this '
                        'disk last synced.', relpath)
                    continue
                raise OSError(
                    f'The persistent user home store holds a copy of {relpath} '
                    'this replica did not sync (it may have been written by '
                    'another replica). Refusing to start from either copy and '
                    'discard the other; no files were changed.'
                )
            for relpath, path in local.items():
                if relpath not in stored:
                    # State stored on local disk before the store held it
                    # (or written by a path that never synced): adopt it
                    # with a create-only upload.
                    self._etags[relpath] = self._store.upload(
                        relpath, path.read_bytes(), None)
                    logger.info('Adopted the local %s into the persistent '
                                'user home store.', relpath)
            self._save_manifest()
            self._hydrated = True

    # ── Mutation sync ────────────────────────────────────────────────

    def sync_file(self, relpath: str) -> None:
        """Upload (or delete) the stored copy of one mutated home file.

        Failure is raised, never hidden: the local change stands and is
        usable for this replica's lifetime, but the caller is told it
        will not survive a restart.
        """
        relpath = PurePosixPath(relpath).as_posix()
        if not _is_syncable(relpath):
            return
        self.ensure_hydrated()
        with self._lock:
            path = self._home / relpath
            try:
                if path.is_file() and not path.is_symlink():
                    new_etag = self._store.upload(
                        relpath, path.read_bytes(), self._etags.get(relpath))
                    self._etags[relpath] = new_etag
                elif relpath in self._etags:
                    self._store.delete(relpath, self._etags.get(relpath))
                    self._etags.pop(relpath, None)
                else:
                    return  # never synced and absent locally: nothing to do
            except OSError as exc:
                raise OSError(
                    f'{exc} The change is stored on this replica only and '
                    'will not survive a restart.'
                ) from exc
            self._save_manifest()


# ── Factory ──────────────────────────────────────────────────────────

_syncs: dict[str, UserHomeSync] = {}
_syncs_lock = threading.Lock()


def _blob_prefix_for_home(home: Path) -> str | None:
    """The blob prefix mirroring *home*, or None when *home* is not a
    per-user home under the data directory.

    The local layout ``users/<safe_id>/`` (or ``sites/<site>/users/
    <safe_id>/`` for a space) maps to ``users/<safe_id>/home/`` - beside
    the workspaces' ``users/<safe_id>/workspaces/`` prefix, never inside
    it, so home state and workspace content cannot collide.
    """
    from data_formulator.datalake.workspace import get_data_formulator_home

    try:
        relative = Path(home).resolve().relative_to(
            get_data_formulator_home().resolve())
    except (OSError, ValueError):
        return None
    parts = relative.parts
    if len(parts) == 2 and parts[0] == 'users':
        return f'users/{parts[1]}/home/'
    if len(parts) == 4 and parts[0] == 'sites' and parts[2] == 'users':
        return f'sites/{parts[1]}/users/{parts[3]}/home/'
    return None


def user_home_sync_for(home: Path | str) -> UserHomeSync | None:
    """The sync for *home*, or None when this deployment keeps homes local.

    Only the Azure Blob workspace backend is persistent across replicas;
    every other backend - and any directory that is not a per-user home -
    keeps today's local behavior exactly.
    """
    if _workspace_backend() != 'azure_blob':
        return None
    prefix = _blob_prefix_for_home(Path(home))
    if prefix is None:
        return None
    key = str(Path(home))
    with _syncs_lock:
        sync = _syncs.get(key)
        if sync is None:
            from data_formulator.workspace_factory import _build_azure_container_client

            try:
                container = _build_azure_container_client(_cli_args())
            except Exception as exc:
                # The builder raises ValueError when azure_blob is
                # configured without a connection string or account
                # URL; translate it so construction failures surface
                # as OSError like every other store failure, as the
                # helpers below document. Nothing is cached on this
                # path, so a later call retries instead of latching.
                raise OSError(
                    'Could not build the persistent user home store '
                    f'client: {exc}') from exc
            store = BlobUserHomeStore(container, prefix)
            sync = UserHomeSync(Path(home), store)
            _syncs[key] = sync
        return sync


def ensure_user_home_hydrated(home: Path | str) -> None:
    """Hydrate *home* from the persistent store before first use.

    No-op unless the Azure Blob backend applies (see
    :func:`user_home_sync_for`). Hydration failures surface as OSError,
    following the contract in the module docstring.
    """
    sync = user_home_sync_for(home)
    if sync is not None:
        sync.ensure_hydrated()


def sync_user_home_file(home: Path | str, relpath: str) -> None:
    """Sync one mutated file of *home* to the persistent store.

    No-op unless the Azure Blob backend applies. An upload or delete
    failure raises OSError: the caller is told the change is stored on
    this replica only, rather than believing it persisted.
    """
    sync = user_home_sync_for(home)
    if sync is not None:
        sync.sync_file(relpath)
