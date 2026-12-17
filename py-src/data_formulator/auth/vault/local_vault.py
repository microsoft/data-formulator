# Copyright (c) Microsoft Corporation.
# Licensed under the MIT License.

"""SQLite + Fernet encrypted credential vault.

Storage location: ``DATA_FORMULATOR_HOME/credentials.db``

Generate a Fernet key::

    python -c "from cryptography.fernet import Fernet; print(Fernet.generate_key().decode())"

Hosted deployments whose workspace backend is Azure Blob pass a
:class:`BlobVaultFileStore`: the SQLite file stays the working store, but
its durable copy lives in the workspace blob container, because the
container's local disk does not survive a redeploy or replica replacement
(the same defect the site-wide configuration persistence fixed for
``configuration.json``). See :class:`LocalCredentialVault` for the sync
contract.
"""
from __future__ import annotations

import json
import logging
import os
import sqlite3
import tempfile
import threading
from pathlib import Path
from typing import Optional

from cryptography.fernet import Fernet

from .base import CredentialVault

logger = logging.getLogger(__name__)


# ── Persistent store (hosted deployments) ────────────────────────────
#
# The vault database lives on the container's own filesystem, so in a
# hosted deployment every redeploy or replica replacement silently wipes
# every stored credential (user model keys, shared-connection secrets).
# When the workspace backend is Azure Blob - the backend whose whole
# purpose is persistence across replicas - the database's durable copy
# lives in the same container instead, under the blob name
# 'credentials.db' (one site-wide vault database, mirroring the single
# local file and the 'configuration.json' blob beside it). Local and
# desktop deployments keep the local file alone and never touch the store.

_VAULT_BLOB_NAME = 'credentials.db'


class BlobVaultFileStore:
    """Reads and writes the vault database file as one blob.

    Reads return the blob's etag alongside its bytes, and writes are
    guarded by the etag the caller based them on - the same discipline
    the site-wide configuration store uses - so a write that loses a
    race against another replica surfaces as OSError instead of silently
    replacing the newer database. Azure failures surface as OSError, so
    a caller can never mistake a failed sync for a persisted credential.
    """

    def __init__(self, container_client, blob_name: str = _VAULT_BLOB_NAME):
        self._blob = container_client.get_blob_client(blob_name)

    def download(self) -> tuple[bytes | None, str | None]:
        """Return (database bytes, etag), or (None, None) when no blob exists."""
        from azure.core.exceptions import AzureError, ResourceNotFoundError

        try:
            download = self._blob.download_blob()
            return download.readall(), download.properties.etag
        except ResourceNotFoundError:
            return None, None
        except AzureError as exc:
            raise OSError(f'The persistent credential vault store is unavailable: {exc}') from exc

    def upload(self, data: bytes, etag: str | None) -> str | None:
        """Replace the stored database with *data*, guarded by *etag*.

        *etag* is the etag of the stored copy this write is based on
        (from :meth:`download` or a previous upload); the write lands
        only if the stored copy is still that version. ``None`` means
        the store held no database when read, so the write is
        create-only. Returns the new etag. A lost race raises OSError:
        overwriting a database another replica wrote would silently
        discard its credentials.
        """
        from azure.core import MatchConditions
        from azure.core.exceptions import AzureError, ResourceModifiedError

        try:
            if etag is not None:
                result = self._blob.upload_blob(
                    data, overwrite=True, etag=etag,
                    match_condition=MatchConditions.IfNotModified)
            else:
                result = self._blob.upload_blob(
                    data, overwrite=True,
                    match_condition=MatchConditions.IfMissing)
        except ResourceModifiedError as exc:
            raise OSError(
                'The persistent credential vault store changed since this replica '
                'read it; refusing to overwrite credentials stored by another replica.'
            ) from exc
        except AzureError as exc:
            raise OSError(f'Could not save the credential vault to the persistent store: {exc}') from exc
        if isinstance(result, dict):
            return result.get('etag')
        return getattr(result, 'etag', None)


class LocalCredentialVault(CredentialVault):
    """Fernet-encrypted credentials backed by a local SQLite database.

    With *sync_store* (hosted Azure Blob deployments), the local file is a
    working copy of the database held in the store, reconciled by etag so
    no replica can silently overwrite another replica's credentials:

    - At startup, when a stored database exists and the local file does
      not, the stored copy is downloaded before the database is opened -
      the normal case after a redeploy or replica replacement.
    - The etag of the stored copy this disk last synced (a download, an
      adoption, or the last successful upload) is kept in a sidecar file
      beside the database. When the store holds no database but a local
      file exists (a deployment that stored credentials before the store
      existed), the local database is adopted with a create-only upload.
    - When both a local file and a stored copy exist and they differ,
      the local database is re-uploaded only when the stored etag is
      the one this disk last synced: that is exactly the case where the
      local file advanced past a copy this disk itself wrote (a mutation
      whose upload failed, then a restart on the same replica). Any
      other divergence means another replica wrote the stored copy (or
      its provenance is unknown), and startup raises OSError rather
      than discarding either side.
    - After every mutation (store / delete) the database file is uploaded
      back, guarded by the last synced etag. An upload failure - Azure
      error or lost etag race - raises OSError: the credential is
      committed locally and usable for this replica's lifetime, but the
      caller is told the save failed rather than believing it persisted -
      it will not survive a restart, and the error says so.
    - An unreachable store at startup, when there is no local database
      to fall back on, raises OSError instead of starting from an empty
      vault: a later upload from that empty vault would silently
      overwrite the real stored database. When a local database does
      exist, the startup store check is best-effort (logged warning);
      the local database stays authoritative for this process and the
      first mutation's guarded upload surfaces any divergence.
    """

    def __init__(self, db_path: str | Path, encryption_key: str,
                 sync_store: BlobVaultFileStore | None = None) -> None:
        self._db_path = str(db_path)
        self._fernet = Fernet(
            encryption_key.encode() if isinstance(encryption_key, str) else encryption_key,
        )
        self._sync_store = sync_store
        self._sync_lock = threading.RLock()
        # Etag of the stored database as this process last saw it
        # (downloaded, adopted, or uploaded); uploads are guarded by it.
        self._store_etag: str | None = None
        if sync_store is not None:
            with self._sync_lock:
                self._restore_from_store()
                self._init_db()
                self._adopt_local_database()
        else:
            self._init_db()

    # ── Blob sync ────────────────────────────────────────────────────

    def _etag_sidecar_path(self) -> Path:
        """Sidecar recording the stored etag this disk last synced.

        Kept beside the database so a process restart on the same replica
        can still tell the stored copy it wrote itself from one another
        replica replaced.
        """
        return Path(self._db_path + '.etag')

    def _read_synced_etag(self) -> str | None:
        try:
            etag = self._etag_sidecar_path().read_text(encoding='utf-8').strip()
        except OSError:
            return None
        return etag or None

    def _record_synced_etag(self, etag: str | None) -> None:
        self._store_etag = etag
        if etag is None:
            return
        try:
            self._etag_sidecar_path().write_text(etag + '\n', encoding='utf-8')
        except OSError as exc:
            logger.warning('Could not record the synced credential vault etag: %s', exc)

    def _restore_from_store(self) -> None:
        """Download the stored database when the local file is absent.

        A store that cannot be reached raises OSError (from the store)
        rather than letting the vault start empty; see the class docstring.
        """
        if Path(self._db_path).exists():
            return
        data, etag = self._sync_store.download()
        if data is None:
            return
        path = Path(self._db_path)
        path.parent.mkdir(parents=True, exist_ok=True)
        # Write beside the target and rename, so a crash mid-download can
        # never leave a truncated database at the real path.
        descriptor, temporary = tempfile.mkstemp(dir=path.parent, prefix=path.name + '.', suffix='.tmp')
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
        self._record_synced_etag(etag)
        logger.info('Restored the credential vault database from the persistent store.')

    def _adopt_local_database(self) -> None:
        """Reconcile the local database with the stored copy at startup.

        See the class docstring for the etag rule: the local database is
        uploaded only when the store holds no database (create-only) or
        when the stored copy is still the version this disk last synced;
        any other divergence raises OSError, leaving both sides intact.
        A store that cannot be read leaves the local database
        authoritative for this process, with the last synced etag from
        the sidecar guarding the next upload.
        """
        try:
            stored, stored_etag = self._sync_store.download()
        except OSError as exc:
            logger.warning('Could not check the persistent credential vault store: %s', exc)
            self._store_etag = self._read_synced_etag()
            return
        local_bytes = Path(self._db_path).read_bytes()
        if stored is None:
            self._record_synced_etag(self._sync_store.upload(local_bytes, None))
            logger.info('Adopted the local credential vault database into the persistent store.')
            return
        if stored == local_bytes:
            self._record_synced_etag(stored_etag)
            return
        if stored_etag is not None and stored_etag == self._read_synced_etag():
            self._record_synced_etag(self._sync_store.upload(local_bytes, stored_etag))
            logger.info('Re-uploaded the local credential vault database over the '
                        'stored copy this disk last synced.')
            return
        raise OSError(
            'The persistent credential vault store holds a database this replica '
            'did not sync (it may have been written by another replica). Refusing '
            'to start from either copy and discard the other; no credentials '
            'were changed.'
        )

    def _upload_to_store(self) -> None:
        """Upload the database after a mutation; failure is raised, never hidden."""
        try:
            new_etag = self._sync_store.upload(
                Path(self._db_path).read_bytes(), self._store_etag)
        except OSError as exc:
            raise OSError(
                f'{exc} The change is stored on this replica only and will not '
                'survive a restart.'
            ) from exc
        self._record_synced_etag(new_etag)

    def _init_db(self) -> None:
        with sqlite3.connect(self._db_path) as conn:
            conn.execute("""
                CREATE TABLE IF NOT EXISTS credentials (
                    user_id      TEXT NOT NULL,
                    source_key   TEXT NOT NULL,
                    encrypted_data BLOB NOT NULL,
                    updated_at   TIMESTAMP DEFAULT CURRENT_TIMESTAMP,
                    PRIMARY KEY (user_id, source_key)
                )
            """)

    # ------------------------------------------------------------------

    def store(self, user_id: str, source_key: str, credentials: dict) -> None:
        encrypted = self._fernet.encrypt(json.dumps(credentials).encode("utf-8"))
        if self._sync_store is None:
            self._store_row(user_id, source_key, encrypted)
        else:
            with self._sync_lock:
                self._store_row(user_id, source_key, encrypted)
                self._upload_to_store()
        logger.debug("Stored credentials for %s / %s", user_id[:16], source_key)

    def _store_row(self, user_id: str, source_key: str, encrypted: bytes) -> None:
        with sqlite3.connect(self._db_path) as conn:
            conn.execute(
                "INSERT OR REPLACE INTO credentials "
                "(user_id, source_key, encrypted_data, updated_at) "
                "VALUES (?, ?, ?, CURRENT_TIMESTAMP)",
                (user_id, source_key, encrypted),
            )

    def retrieve(self, user_id: str, source_key: str) -> Optional[dict]:
        with sqlite3.connect(self._db_path) as conn:
            row = conn.execute(
                "SELECT encrypted_data FROM credentials "
                "WHERE user_id = ? AND source_key = ?",
                (user_id, source_key),
            ).fetchone()
        if not row:
            return None
        try:
            decrypted = self._fernet.decrypt(row[0])
            return json.loads(decrypted.decode("utf-8"))
        except Exception as exc:
            logger.warning(
                "Failed to decrypt credentials for %s / %s: %s",
                user_id[:16], source_key, exc,
            )
            return None

    def delete(self, user_id: str, source_key: str) -> None:
        if self._sync_store is None:
            self._delete_row(user_id, source_key)
        else:
            with self._sync_lock:
                self._delete_row(user_id, source_key)
                self._upload_to_store()

    def _delete_row(self, user_id: str, source_key: str) -> None:
        with sqlite3.connect(self._db_path) as conn:
            conn.execute(
                "DELETE FROM credentials WHERE user_id = ? AND source_key = ?",
                (user_id, source_key),
            )

    def list_sources(self, user_id: str) -> list[str]:
        with sqlite3.connect(self._db_path) as conn:
            rows = conn.execute(
                "SELECT source_key FROM credentials WHERE user_id = ?",
                (user_id,),
            ).fetchall()
        return [r[0] for r in rows]
