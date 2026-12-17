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

When the workspace backend is Azure Blob, the local database is synced to
the workspace blob container (see :class:`LocalCredentialVault`), so stored
credentials survive redeploys and replica replacements; any other backend
keeps the local file alone.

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



def _workspace_backend() -> str:
    """The workspace backend, resolved exactly as configuration.py resolves it."""
    try:
        from flask import current_app, has_app_context

        args = current_app.config.get("CLI_ARGS", {}) if has_app_context() else {}
    except ImportError:
        args = {}
    return args.get('workspace_backend') or os.environ.get('WORKSPACE_BACKEND', 'local')


def _vault_sync_store():
    """The persistent store for the vault database, or None for the local file alone.

    Built from the same Azure container client the workspace factory builds
    for user workspaces, so the vault database shares the workspaces'
    account, container and credential - mirroring the site-wide
    configuration store. Only the Azure Blob backend is persistent across
    replicas; every other backend keeps today's local-file behavior.
    """
    if _workspace_backend() != 'azure_blob':
        return None
    from data_formulator.workspace_factory import _build_azure_container_client

    try:
        from flask import current_app, has_app_context

        args = current_app.config.get('CLI_ARGS', {}) if has_app_context() else {}
    except ImportError:
        args = {}
    from .local_vault import BlobVaultFileStore

    return BlobVaultFileStore(_build_azure_container_client(args))

def get_credential_vault() -> Optional[CredentialVault]:
    """Return the global :class:`CredentialVault` singleton.

    Returns ``None`` when the vault is disabled (``CREDENTIAL_VAULT=off``
    or the demo preset) or when no key is available.

    Construction failure is fail-closed and retryable: any exception
    raised while building the vault - an unreadable persistent store
    (OSError), a workspace backend whose blob client cannot be built
    because no connection string or account URL is configured
    (ValueError), or anything else - propagates to the caller and leaves
    the factory un-latched, so a later call retries instead of serving a
    permanently disabled vault for the process lifetime.

    Note the blast radius, accepted by design: ``app.py`` calls this
    factory while building the app configuration, so a construction
    failure takes down the app-config response as well, not just the
    credential features. Reporting a working vault (or a vault-less app)
    when the vault's store cannot be read would hide exactly the failure
    this prevents.
    """
    global _vault, _initialized
    if _initialized:
        return _vault

    _initialized = True
    try:
        vault_type = os.environ.get("CREDENTIAL_VAULT", "off" if _demo_preset() else "local").strip().lower()
        if vault_type in ("off", "none", "disabled", "false", "0"):
            # Deployments that keep no credentials (e.g. a public demo) need no key or database on disk.
            logger.info("Credential vault disabled (CREDENTIAL_VAULT=%s)", vault_type)
            return None

        home = get_data_formulator_home()
        key = _resolve_key(home)
        if not key:
            logger.info("Credential vault disabled (no key available)")
            return None

        if vault_type == "local":
            from .local_vault import LocalCredentialVault

            db_path = home / "credentials.db"
            db_path.parent.mkdir(parents=True, exist_ok=True)
            sync_store = _vault_sync_store()
            _vault = LocalCredentialVault(db_path, key, sync_store=sync_store)
            logger.info("Credential vault initialized: local (%s)", db_path)
        else:
            logger.warning("Unknown credential vault type: %s", vault_type)
    except Exception:
        # Any construction failure leaves the factory un-latched, so a
        # later call retries: latching a transient failure would silently
        # disable the vault for the process lifetime.
        _initialized = False
        logger.error('Credential vault unavailable: construction failed; a later call will retry.',
                     exc_info=True)
        raise

    return _vault
