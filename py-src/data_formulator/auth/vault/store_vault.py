# Copyright (c) Microsoft Corporation.
# Licensed under the MIT License.

"""Fernet-encrypted credentials kept in the server's state store, one entry per (user, source key).

Used when the state store is remote (``DF_STATE_STORE=azure_blob``): each entry is its own small
object under ``vault/``, so writes touch only that entry and replicas never overwrite one another's
credentials. The key comes only from ``CREDENTIAL_VAULT_KEY``, never from the store.
"""
from __future__ import annotations

import base64
import hashlib
import json
import logging
from typing import Optional

from cryptography.fernet import Fernet

from data_formulator.state_store import StateStore

from .base import CredentialVault

logger = logging.getLogger(__name__)


def _user_folder(user_id: str) -> str:
    return "vault/" + hashlib.sha256(user_id.encode("utf-8")).hexdigest()


def _entry_name(source_key: str) -> str:
    return base64.urlsafe_b64encode(source_key.encode("utf-8")).decode("ascii").rstrip("=")


def _source_key(name: str) -> str:
    return base64.urlsafe_b64decode(name + "=" * (-len(name) % 4)).decode("utf-8")


class StoreCredentialVault(CredentialVault):
    def __init__(self, store: StateStore, encryption_key: str) -> None:
        self._store = store
        self._fernet = Fernet(encryption_key.encode() if isinstance(encryption_key, str) else encryption_key)

    def _path(self, user_id: str, source_key: str) -> str:
        return f"{_user_folder(user_id)}/{_entry_name(source_key)}"

    def store(self, user_id: str, source_key: str, credentials: dict) -> None:
        encrypted = self._fernet.encrypt(json.dumps(credentials).encode("utf-8"))
        self._store.write(self._path(user_id, source_key), encrypted)
        logger.debug("Stored credentials for %s / %s", user_id[:16], source_key)

    def retrieve(self, user_id: str, source_key: str) -> Optional[dict]:
        record = self._store.read(self._path(user_id, source_key))
        if record is None:
            return None
        try:
            return json.loads(self._fernet.decrypt(record.data).decode("utf-8"))
        except Exception as exc:
            logger.warning("Failed to decrypt credentials for %s / %s: %s", user_id[:16], source_key, exc)
            return None

    def delete(self, user_id: str, source_key: str) -> None:
        self._store.delete(self._path(user_id, source_key))

    def list_sources(self, user_id: str) -> list[str]:
        folder = _user_folder(user_id) + "/"
        return [_source_key(path[len(folder):]) for path in self._store.list(_user_folder(user_id))
                if path.startswith(folder) and "/" not in path[len(folder):]]
