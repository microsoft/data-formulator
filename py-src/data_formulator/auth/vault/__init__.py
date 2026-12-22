# Copyright (c) Microsoft Corporation.
# Licensed under the MIT License.

"""Credential Vault factory — returns the global vault instance.

Key resolution (first match wins):

1. ``CREDENTIAL_VAULT_KEY`` env var  — explicit key (server deployments)
2. ``DATA_FORMULATOR_HOME/.vault_key`` file — auto-generated on first run
3. Neither → vault disabled, plugins fall back to session-only storage

``CREDENTIAL_VAULT=off`` disables the vault outright: no key file or
database is created, and credentials last only for the session. It is the
default under ``DISABLE_DATABASE``; set ``CREDENTIAL_VAULT=local`` to keep it.

With a remote state store (``DF_STATE_STORE=azure_blob``) the vault keeps
one encrypted entry per credential in that store instead of
``credentials.db``, and needs ``CREDENTIAL_VAULT_KEY``: no key file is
generated.

For local single-user mode the vault is **zero-config**: a Fernet key is
auto-generated on first access and persisted to the data directory.  Server
admins who want deterministic keys (e.g. for Docker volume mounts) can set
``CREDENTIAL_VAULT_KEY`` explicitly.
"""
from __future__ import annotations

import logging
import os
from pathlib import Path
from typing import Optional

from .base import CredentialVault

logger = logging.getLogger(__name__)

_vault: Optional[CredentialVault] = None
_initialized = False


def get_data_formulator_home() -> Path:
    """Lazy import to avoid circular deps at module load time."""
    from data_formulator.datalake.workspace import get_data_formulator_home as _home
    return _home()


def _resolve_key(home: Path) -> Optional[str]:
    """Resolve the Fernet encryption key.

    Priority:
    1. CREDENTIAL_VAULT_KEY env var (explicit, for server deployments)
    2. Auto-generated key file at ``home/.vault_key``
    """
    env_key = os.environ.get("CREDENTIAL_VAULT_KEY", "").strip()
    if env_key:
        return env_key

    key_file = home / ".vault_key"
    if key_file.exists():
        _restrict_to_owner(key_file)
        stored = key_file.read_text(encoding="utf-8").strip()
        if stored:
            return stored

    # Auto-generate a new key for local use
    try:
        from cryptography.fernet import Fernet

        new_key = Fernet.generate_key().decode()
        key_file.parent.mkdir(parents=True, exist_ok=True)
        descriptor = os.open(key_file, os.O_WRONLY | os.O_CREAT | os.O_TRUNC, 0o600)
        with os.fdopen(descriptor, "w", encoding="utf-8") as handle:
            handle.write(new_key + "\n")
        _restrict_to_owner(key_file)
        logger.info("Generated new vault key: %s", key_file)
        return new_key
    except Exception as exc:
        logger.warning("Failed to auto-generate vault key: %s", exc)
        return None


def _restrict_to_owner(path: Path) -> None:
    """Keep the vault key unreadable by other accounts (it decrypts every stored credential)."""
    if os.name != "posix":
        return
    try:
        if path.stat().st_mode & 0o077:
            path.chmod(0o600)
    except OSError as exc:
        logger.warning("Could not restrict permissions of %s: %s", path, exc)


def _demo_preset() -> bool:
    """``DISABLE_DATABASE`` / ``--disable-database``: a public demo keeps no credentials,
    so the vault is off unless ``CREDENTIAL_VAULT`` is set explicitly."""
    if os.environ.get("DISABLE_DATABASE", "false").strip().lower() == "true":
        return True
    try:
        from flask import current_app, has_app_context
        return has_app_context() and bool(current_app.config.get("CLI_ARGS", {}).get("disable_database"))
    except ImportError:
        return False


def _remote_vault() -> Optional[CredentialVault]:
    """The vault in a remote state store (``DF_STATE_STORE=azure_blob``).

    Its key must come from ``CREDENTIAL_VAULT_KEY``: a key generated on this server's disk is lost
    on the next redeploy, and stored beside the credentials it would protect nothing.
    """
    global _vault
    key = os.environ.get("CREDENTIAL_VAULT_KEY", "").strip()
    if not key:
        logger.error("Credential vault disabled: DF_STATE_STORE keeps credentials remotely, "
                     "which needs CREDENTIAL_VAULT_KEY set (a generated key would not survive a redeploy).")
        return None
    try:
        from data_formulator.state_store import get_state_store
        from .store_vault import StoreCredentialVault

        _vault = StoreCredentialVault(get_state_store(), key)
    except Exception:
        logger.error("Credential vault disabled: the state store could not be opened.", exc_info=True)
        return None
    logger.info("Credential vault initialized: state store")
    return _vault


def get_credential_vault() -> Optional[CredentialVault]:
    """Return the global :class:`CredentialVault` singleton.

    Returns ``None`` when:
    - Key resolution fails
    """
    global _vault, _initialized
    if _initialized:
        return _vault

    _initialized = True

    vault_type = os.environ.get("CREDENTIAL_VAULT", "off" if _demo_preset() else "local").strip().lower()
    if vault_type in ("off", "none", "disabled", "false", "0"):
        # Deployments that keep no credentials (e.g. a public demo) need no key or database on disk.
        logger.info("Credential vault disabled (CREDENTIAL_VAULT=%s)", vault_type)
        return None

    if vault_type == "local":
        from data_formulator.state_store import state_backend

        if state_backend() != "local":
            return _remote_vault()

    home = get_data_formulator_home()
    key = _resolve_key(home)
    if not key:
        logger.info("Credential vault disabled (no key available)")
        return None

    if vault_type == "local":
        from .local_vault import LocalCredentialVault

        db_path = home / "credentials.db"
        db_path.parent.mkdir(parents=True, exist_ok=True)
        _vault = LocalCredentialVault(db_path, key)
        logger.info("Credential vault initialized: local (%s)", db_path)
    else:
        logger.warning("Unknown credential vault type: %s", vault_type)

    return _vault
