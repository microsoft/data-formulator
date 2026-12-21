# Copyright (c) Microsoft Corporation.
# Licensed under the MIT License.

"""DataConnector — generic lifecycle wrapper for ExternalDataLoader.

Takes any ``ExternalDataLoader`` class and auto-generates a Flask Blueprint
with auth / catalog / data routes.  No per-connector code needed.

Usage::

    from data_formulator.data_connector import DataConnector

    connector = DataConnector.from_loader(
        PostgreSQLDataLoader,
        source_id="pg_prod",
        display_name="Production DB",
        default_params={"host": "db.corp", "database": "prod"},
    )
    app.register_blueprint(connector.create_blueprint())
"""

import dataclasses
import inspect
import json as _json
import logging
import re
import threading
import time
from pathlib import Path
from typing import Any
from uuid import uuid4

from flask import Blueprint, Flask, g, request

from data_formulator.error_handler import json_ok, stream_step
from data_formulator.errors import AppError, ErrorCode
from data_formulator.routes import configurations as _configurations

from data_formulator.data_loader.external_data_loader import (
    CatalogNode,
    ExternalDataLoader,
    SENSITIVE_PARAMS,
)
from data_formulator.data_loader.connector_errors import classify_connector_error
from data_formulator.datalake.parquet_utils import normalize_dtype_to_app_type, df_to_safe_records
from data_formulator.security.path_safety import ConfinedDir

logger = logging.getLogger(__name__)

# Registry of enabled DataConnector instances (populated at startup).
DATA_CONNECTORS: dict[str, "DataConnector"] = {}

_MAX_CATALOG_PAGE_SIZE = 1000
_USER_CONNECTOR_PREFIX = "user::"

# Auto-reconnect retry policy: retry the connection test a few times with
# exponential backoff to ride out transient failures (network blips, token
# exchange hiccups) before giving up / clearing stale credentials.
_RECONNECT_MAX_ATTEMPTS = 3
_RECONNECT_BACKOFF_BASE = 0.5  # seconds; delays: 0.5s, 1.0s between attempts


# ---------------------------------------------------------------------------
# Catalog progress registry
# ---------------------------------------------------------------------------
# While a catalog listing is in flight (e.g. Kusto enumerating databases one
# by one), the loader reports high-level progress via ``_report_progress``.
# We stash the latest message here keyed by connector id so the frontend can
# poll ``/api/connectors/get-catalog-progress`` and show it beside the spinner.
_CATALOG_PROGRESS: dict[str, dict[str, Any]] = {}
_CATALOG_PROGRESS_LOCK = threading.Lock()


def _set_catalog_progress(connector_id: str, message: str) -> None:
    with _CATALOG_PROGRESS_LOCK:
        _CATALOG_PROGRESS[connector_id] = {
            "message": message,
            "updated_at": time.time(),
        }


def _get_catalog_progress(connector_id: str) -> dict[str, Any] | None:
    with _CATALOG_PROGRESS_LOCK:
        entry = _CATALOG_PROGRESS.get(connector_id)
        return dict(entry) if entry else None


def _clear_catalog_progress(connector_id: str) -> None:
    with _CATALOG_PROGRESS_LOCK:
        _CATALOG_PROGRESS.pop(connector_id, None)



# ---------------------------------------------------------------------------
# Helpers
# ---------------------------------------------------------------------------

def classify_and_raise_connector_error(error: Exception, *, operation: str = "") -> None:
    """Classify a connector error and raise ``AppError``.

    Preserves the historical entry point while delegating classification to the
    shared DataLoader/connector classifier.
    """
    from data_formulator.data_loader.connector_errors import raise_connector_error

    logger.error("DataConnector error operation=%s", operation or "unknown", exc_info=error)
    raise_connector_error(error, operation=operation)


def _set_connector_enabled_or_raise(user_home, source_id: str, enabled: bool) -> None:
    """Persist a connector enable/disable, surfacing sync failures.

    On hosted deployments the preference write syncs to the persistent
    user home store; a failure there raises OSError from
    ``set_connector_enabled``. Convert it to the structured AppError,
    mirroring the route precedent (routes/credentials.py), instead of
    escaping as an HTML 500 or a misclassified connector error.
    """
    from data_formulator.datalake.connector_preferences import set_connector_enabled

    try:
        set_connector_enabled(user_home, source_id, enabled)
    except (ValueError, OSError) as exc:
        raise AppError(ErrorCode.INVALID_REQUEST, str(exc)) from exc


def _record_table_read(
    source: "DataConnector",
    identifier: str,
    error: Exception | None = None,
    *,
    operation: str = "",
    kept_copy: str = "",
) -> None:
    """Keep the catalog cache in step with a table read; on failure raise the classified error.

    A table the source confirms is gone leaves the catalog; one it lists but cannot read is
    flagged; a successful read clears that flag. ``kept_copy`` describes a loaded copy that the
    failure leaves in place (refreshes).
    """
    from data_formulator.data_loader.connector_errors import classify_connector_error
    from data_formulator.datalake.catalog_cache import note_table_outcome

    info = classify_connector_error(error, operation=operation) if error is not None else None
    changed = 0
    if identifier and (info is None or info.table_state):
        try:
            from data_formulator.datalake.workspace import get_user_home
            changed = note_table_outcome(
                get_user_home(source._get_identity()), source._source_id, identifier,
                table_state=info.table_state if info else "", reason=info.reason if info else "",
            )
        except Exception:
            logger.debug("Could not record the read of %s in %s", identifier, source._source_id, exc_info=True)
    if info is None:
        return
    logger.error("DataConnector error operation=%s", operation or "unknown", exc_info=error)
    notes = []
    if changed and info.table_state == "missing":
        notes.append("It was removed from the catalog.")
    if kept_copy and info.table_state == "missing":
        notes.append(kept_copy)
    if not notes:
        raise info.to_app_error() from error
    reason = " ".join([info.reason or info.message, *notes])
    message = reason if info.message == info.reason else f"{info.message}: {reason}"
    raise AppError(info.code, message, detail=info.detail or None, retry=info.retry, reason=reason) from error


def _sanitize_error(error: Exception) -> tuple[str, int]:
    """Legacy wrapper — prefer ``classify_and_raise_connector_error``."""
    from data_formulator.errors import AppError
    try:
        classify_and_raise_connector_error(error)
    except AppError as ae:
        return ae.message, ae.get_http_status()
    return "An unexpected error occurred", 500


def _node_to_dict(node: CatalogNode) -> dict[str, Any]:
    meta = node.metadata
    if meta is not None and node.node_type in ("table", "table_group"):
        if "source_metadata_status" not in meta:
            from data_formulator.data_loader.external_data_loader import (
                infer_source_metadata_status,
            )
            meta = {**meta, "source_metadata_status": infer_source_metadata_status(meta)}
    return {
        "name": node.name,
        "node_type": node.node_type,
        "path": node.path,
        "metadata": meta,
    }


def _hierarchy_dicts(levels: list[dict[str, str]]) -> list[dict[str, str]]:
    return [{"key": l["key"], "label": l["label"]} for l in levels]


def _catalog_pagination_args(data: dict[str, Any]) -> tuple[int | None, int]:
    """Parse optional catalog pagination args from a request body."""
    raw_limit = data.get("limit")
    if raw_limit is None:
        return None, 0
    try:
        limit = int(raw_limit)
        offset = int(data.get("offset") or 0)
    except (TypeError, ValueError):
        return None, 0
    if limit <= 0:
        return None, 0
    return min(limit, _MAX_CATALOG_PAGE_SIZE), max(0, offset)


def _relists_on_open(loader: Any) -> bool:
    """Whether opening this source's catalog lists it afresh instead of reading the cache.

    Local folders are cheap to scan, and free listings (the built-in samples) come from config, so a
    cached copy would hide files or datasets added or removed since.
    """
    from data_formulator.data_loader.local_folder_data_loader import LocalFolderDataLoader

    if isinstance(loader, LocalFolderDataLoader):
        return True
    policy = getattr(type(loader), "catalog_cache_policy", None)
    return bool(policy and policy().refresh_cost == "free")


def _filter_catalog_tables(
    tables: list[dict[str, Any]],
    name_filter: str | None,
) -> list[dict[str, Any]]:
    """Filter flat catalog tables without querying the source again."""
    needle = (name_filter or "").strip().lower()
    if not needle:
        return tables

    def _matches(table: dict[str, Any]) -> bool:
        meta = table.get("metadata") or {}
        haystacks = [
            table.get("name", ""),
            " ".join(str(p) for p in table.get("path", []) if p is not None),
            meta.get("description", ""),
            meta.get("source_description", ""),
        ]
        return any(needle in str(value).lower() for value in haystacks if value)

    return [table for table in tables if _matches(table)]


_TREE_COLUMN_LIMIT = 50


def _lightweight_tree_for_response(tree: list[dict[str, Any]]) -> list[dict[str, Any]]:
    """Trim heavy metadata fields from a catalog tree response."""
    result: list[dict[str, Any]] = []
    for node in tree:
        cloned = dict(node)
        meta = cloned.get("metadata")
        if isinstance(meta, dict) and meta.get("query_model") != "semantic":
            # Semantic fields are the model's only browsable content, so they stay whole.
            columns = meta.get("columns")
            cloned["metadata"] = {k: v for k, v in meta.items() if k != "columns"}
            if isinstance(columns, list) and columns:
                cloned["metadata"]["columns"] = [
                    {"name": column["name"], **({"type": column["type"]} if column.get("type") else {})}
                    for column in columns[:_TREE_COLUMN_LIMIT]
                    if isinstance(column, dict) and column.get("name")
                ]
                cloned["metadata"]["column_count"] = len(columns)
        children = cloned.get("children")
        if isinstance(children, list):
            cloned["children"] = _lightweight_tree_for_response(children)
        result.append(cloned)
    return result


def _merged_catalog_tables(
    user_home: Path | str,
    source_id: str,
    flat_tables: list[dict[str, Any]],
) -> list[dict[str, Any]]:
    """Return loader-produced catalog tables as-is.

    User annotations were removed in favor of source-system metadata only.
    This helper kept its name to avoid call-site churn; it's now a no-op
    pass-through around the loader output. Future automated metadata
    enrichers (LLM-generated descriptions, etc.) would hook in here.
    """
    del user_home, source_id  # unused
    return flat_tables


def _catalog_tree_payload(
    loader: ExternalDataLoader,
    flat_tables: list[dict[str, Any]],
) -> list[dict[str, Any]]:
    """Build the lightweight tree sent to the frontend."""
    tree = loader._tables_to_catalog_tree(flat_tables)
    return _lightweight_tree_for_response(tree)


def _scope_key() -> str:
    """The current scope's part of a user connector's registry key: empty in the standard app, ``site:<id>::`` (named before spaces were) in a
    space, whose user connectors are stored apart (``get_user_home``) and must not be mixed up in memory either."""
    from data_formulator.spaces import current_space
    space = current_space()
    return f"site:{space}::" if space else ""


def _user_connector_key(identity: str, source_id: str) -> str:
    """Return the internal registry key for a user-owned connector in the current scope."""
    return f"{_USER_CONNECTOR_PREFIX}{_scope_key()}{identity}::{source_id}"


def _is_user_connector_key(key: str) -> bool:
    return key.startswith(_USER_CONNECTOR_PREFIX)


def _public_connector_id(registry_key: str, connector: "DataConnector") -> str:
    """Return the public connector ID exposed to clients."""
    return connector._source_id


def _param_defs_by_name(loader_class: type[ExternalDataLoader]) -> dict[str, dict[str, Any]]:
    return {p.get("name", ""): p for p in loader_class.list_params()}


def _is_sensitive_or_auth_param(
    loader_class: type[ExternalDataLoader],
    name: str,
    *,
    include_auth_tier: bool = False,
) -> bool:
    """Return whether a loader parameter should not be exposed as pinned config."""
    param = _param_defs_by_name(loader_class).get(name, {})
    lower = name.lower()
    if param.get("sensitive") or param.get("type") == "password":
        return True
    if lower in SENSITIVE_PARAMS:
        return True
    if include_auth_tier and param.get("tier") == "auth":
        return True
    return False


def _connector_config_params(
    loader_class: type[ExternalDataLoader],
    params: dict[str, Any],
) -> dict[str, Any]:
    """Keep only non-sensitive params in persisted connector config.

    Auth-tier identifiers (e.g. ``user``) are kept; only truly sensitive
    fields (passwords, tokens, anything marked ``sensitive: True``) are
    stripped. Sensitive credentials live in the per-identity vault, not
    on disk.
    """
    return {
        k: v for k, v in (params or {}).items()
        if not _is_sensitive_or_auth_param(loader_class, k, include_auth_tier=False)
    }


def _loader_auth_mode(loader_class: type[ExternalDataLoader]) -> str:
    """Return the effective auth mode, preferring modern auth_config()."""
    config = loader_class.auth_config() if hasattr(loader_class, "auth_config") else None
    return config.get("mode") if config else loader_class.auth_mode()


def _admin_connector_visible(key: str) -> bool:
    """Whether the current request may use the admin connector ``key``: in the standard app, all but the spaces'
    data folders; in a space, those it shows (``spaces.current_space_connector_ids``)."""
    from data_formulator.spaces import current_space, current_space_connector_ids

    if key in _SPACE_FOLDER_CONNECTORS:
        return current_space() == _SPACE_FOLDER_CONNECTORS[key]
    allowed = current_space_connector_ids()
    return allowed is None or key in allowed


def visible_admin_connector_ids() -> set[str]:
    """The admin connector ids the current request may use (see ``_admin_connector_visible``)."""
    _sync_space_folder_connectors()
    return {key for key in _ADMIN_CONNECTOR_IDS if _admin_connector_visible(key)}


def _visible_connector_items(identity: str | None) -> list[tuple[str, "DataConnector", bool]]:
    """Return registry entries visible to the current identity.

    Admin connectors are global. User connectors are keyed by identity in the
    process registry. Raw non-admin entries are treated as legacy/test globals;
    newly created user connectors should use ``_user_connector_key``.

    When external connectors are disabled (browser-only / hosted mode), only
    built-in admin connectors (e.g. ``sample_datasets``) are exposed —
    previously-persisted user connectors on disk are hidden so the sidebar
    stays clean and consistent with the disabled-add-connector UI.
    """
    from data_formulator.configuration import user_connectors_disabled

    disabled = user_connectors_disabled()

    if identity and not disabled:
        load_connectors(identity)

    result = []
    user_prefix = f"{_USER_CONNECTOR_PREFIX}{_scope_key()}{identity}::" if identity else None
    from data_formulator.configuration import read_configuration
    _sync_installation_connectors()
    _sync_space_folder_connectors()
    configured_connectors = read_configuration()['overrides'].get('connectors', {})
    for key, connector in DATA_CONNECTORS.items():
        if key in _ADMIN_CONNECTOR_IDS:
            if not configured_connectors.get(key, {}).get('enabled', True) or not _admin_connector_visible(key):
                continue
            result.append((key, connector, True))
        elif disabled:
            # Skip user / legacy connectors entirely when disabled.
            continue
        elif user_prefix and key.startswith(user_prefix):
            result.append((key, connector, False))
        elif not _is_user_connector_key(key):
            result.append((key, connector, key in _ADMIN_CONNECTOR_IDS))
    return result


def _resolve_connector_with_key(data: dict[str, Any]) -> tuple[str, "DataConnector"]:
    """Look up a connector visible to the current request identity."""
    from data_formulator.errors import AppError, ErrorCode

    connector_id = data.get("connector_id")
    if not connector_id:
        raise AppError(ErrorCode.INVALID_REQUEST, "connector_id is required")

    try:
        identity = DataConnector._get_identity()
    except Exception as exc:
        raise AppError(ErrorCode.INVALID_REQUEST, "Identity is required") from exc

    # Ensure this identity's user connectors are lazily restored from disk
    # specs into the in-process registry. Without this, a fresh server
    # process can fail with "Connector not found" on the first import/preview
    # call when the frontend hasn't yet fetched the connector list.
    from data_formulator.configuration import user_connectors_disabled

    if not user_connectors_disabled():
        load_connectors(identity)

    # Admin/global connector IDs are public registry keys.
    _sync_installation_connectors()
    _sync_space_folder_connectors()
    if connector_id in _ADMIN_CONNECTOR_IDS and connector_id in DATA_CONNECTORS:
        from data_formulator.configuration import resource_enabled
        if not resource_enabled('connectors', connector_id):
            raise AppError(ErrorCode.ACCESS_DENIED, 'This connector is disabled by the administrator.')
        if not _admin_connector_visible(connector_id):
            raise AppError(ErrorCode.ACCESS_DENIED, 'This space does not offer this connector.')
        return connector_id, DATA_CONNECTORS[connector_id]

    if user_connectors_disabled():
        raise AppError(ErrorCode.ACCESS_DENIED, 'Only administrator-configured connectors are allowed.')

    user_key = _user_connector_key(identity, connector_id)
    if user_key in DATA_CONNECTORS:
        return user_key, DATA_CONNECTORS[user_key]

    # Backward-compatible fallback for tests and pre-existing process-local
    # globals. API-created user connectors no longer use this path.
    legacy = DATA_CONNECTORS.get(connector_id)
    if legacy is not None and not _is_user_connector_key(connector_id):
        return connector_id, legacy

    raise AppError(ErrorCode.CONNECTOR_ERROR, "Connector not found")


# Connector parameters that name a network host or URL, under every loader's own name for it
# (Socrata domain, Databricks server_hostname, Kusto kusto_cluster); unlisted names skip the metadata check.
_HOST_PARAMS = (
    "host", "server", "endpoint", "url", "api_url",
    "domain", "server_hostname", "kusto_cluster",
)


# Parameters that make the server use its own files or credentials. Outside local mode only an administrator may
# set them; other users do not see them in connector forms.
_SERVER_SIDE_PARAMS = {
    "credentials_path": "Use the server's application default credentials, or run in local mode.",
    "aws_profile": "Enter AWS access keys, or run in local mode.",
}


def server_side_params_allowed() -> bool:
    """Whether this request may set _SERVER_SIDE_PARAMS: in local mode, or as an installation administrator."""
    from data_formulator.auth.identity import is_local_mode

    if is_local_mode():
        return True
    try:
        return _configurations.can_configure()
    except Exception:
        return False


def without_server_side_params(params: list[dict[str, Any]]) -> list[dict[str, Any]]:
    """A loader's form fields, leaving out _SERVER_SIDE_PARAMS for someone who may not set them."""
    if server_side_params_allowed():
        return params
    return [param for param in params if param.get("name") not in _SERVER_SIDE_PARAMS]


def _reject_server_side_params(user_params: dict[str, Any]) -> None:
    """Refuse user-supplied parameters that would use the server's own files or credentials."""
    if server_side_params_allowed():
        return
    for name, instead in _SERVER_SIDE_PARAMS.items():
        if user_params.get(name):
            raise AppError(ErrorCode.ACCESS_DENIED,
                           f"{name} is not available in hosted (multi-user) mode: it would use the server's own "
                           f"files or credentials. {instead}")


def _reject_metadata_hosts(user_params: dict[str, Any]) -> None:
    """Refuse user-supplied hosts that reach cloud instance metadata (SSRF)."""
    from data_formulator.security.url_allowlist import reject_cloud_metadata_host

    for key in _HOST_PARAMS:
        value = user_params.get(key)
        if isinstance(value, str) and value.strip():
            try:
                reject_cloud_metadata_host(value)
            except ValueError as e:
                raise AppError(ErrorCode.ACCESS_DENIED, str(e)) from e


# ---------------------------------------------------------------------------
# DataConnector
# ---------------------------------------------------------------------------

class DataConnector:
    """Generic lifecycle wrapper for an ExternalDataLoader.

    Provides connect / disconnect / status, catalog browsing, and
    data import / preview / refresh — all driven by the underlying
    loader's existing methods.

    Routes live on the shared ``connectors_bp`` blueprint; this class
    is a plain Python object (no per-instance blueprint).
    """

    def __init__(
        self,
        loader_class: type[ExternalDataLoader],
        source_id: str,
        display_name: str | None = None,
        default_params: dict[str, Any] | None = None,
        icon: str | None = None,
    ) -> None:
        self._loader_class = loader_class
        self._source_id = source_id
        self._display_name = display_name or source_id
        self._default_params = default_params or {}
        self._icon = icon or source_id

        # Per-identity loader instances: identity_id → ExternalDataLoader
        # In-process cache; cleared on disconnect.
        self._loaders: dict[str, ExternalDataLoader] = {}
        self._loaders_configured_only = False
        # Admin connectors marked auto_connect connect with their configured (host) credentials when listed.
        self._auto_connect = False
        self._auto_connect_failed: dict[str, float] = {}
        self._auto_connecting: set[str] = set()
        # One reconnect at a time per connector: a use that arrives mid-reconnect waits for it.
        self._reconnect_lock = threading.Lock()

    # -- Factory -----------------------------------------------------------

    @classmethod
    def from_loader(
        cls,
        loader_class: type[ExternalDataLoader],
        source_id: str,
        display_name: str | None = None,
        default_params: dict[str, Any] | None = None,
        icon: str | None = None,
    ) -> "DataConnector":
        return cls(
            loader_class=loader_class,
            source_id=source_id,
            display_name=display_name,
            default_params=default_params,
            icon=icon,
        )

    # -- Manifest / config interface ----------------------------------------

    def _manifest(self) -> dict[str, Any]:
        return {
            "id": self._source_id,
            "name": self._display_name,
            "icon": self._icon,
            "env_prefix": f"DF_{self._source_id.upper()}",
            "required_env": [],
            "auth_modes": [self._loader_class.auth_mode()],
            "capabilities": ["tables", "catalog", "refresh"],
        }

    # Common filter-tier param appended to every loader's form
    _TABLE_FILTER_PARAM = {
        "name": "table_filter",
        "type": "string",
        "required": False,
        "default": "",
        "tier": "filter",
        "description": "Filter table by keywords (e.g. 'sales')",
    }

    def _uses_configured_params(self) -> bool:
        from data_formulator.configuration import user_connectors_disabled
        return bool(getattr(self, '_installation_reference', None) or getattr(self, '_space_id', None) or (
            self._source_id in _ADMIN_CONNECTOR_IDS and user_connectors_disabled()))

    def get_frontend_config(self, include_pinned_in_form: bool = False) -> dict[str, Any]:
        """Build the frontend payload describing this connector's form.

        Args:
            include_pinned_in_form: When True, params that have saved
                values in ``_default_params`` are still emitted in
                ``params_form`` so the user can edit them. Used for
                user-owned connectors where the user *is* the admin.
                When False (default, admin-pinned connectors), pinned
                params are hidden from the form and only their value
                is surfaced via ``pinned_params`` for display.
        """
        shared = self._uses_configured_params()
        all_params = without_server_side_params(self._loader_class.list_params())
        form_fields: list[dict] = []
        pinned_params: dict[str, Any] = {}

        for param in all_params:
            if shared:
                continue
            name = param["name"]
            if name in self._default_params:
                # Surface non-sensitive values (incl. usernames in the auth
                # tier) as pinned_params so the edit form can pre-populate
                # them. Only truly sensitive params (passwords, tokens) are
                # withheld — those keep the masked placeholder treatment.
                if not _is_sensitive_or_auth_param(self._loader_class, name, include_auth_tier=False):
                    pinned_params[name] = self._default_params[name]
                if include_pinned_in_form:
                    form_fields.append(param)
            else:
                form_fields.append(param)

        # Append common table_filter param
        form_fields.append(self._TABLE_FILTER_PARAM)

        full_hierarchy = self._loader_class.catalog_hierarchy()
        effective = [
            level for level in full_hierarchy
            if not self._default_params.get(level["key"])
        ]

        return {
            "source_id": self._source_id,
            "source_type": self._source_id,
            "name": self._display_name,
            "icon": self._icon,
            "params_form": form_fields,
            "pinned_params": pinned_params,
            "configured_params": {
                param['name']: ('********' if _is_sensitive_or_auth_param(self._loader_class, param['name'], include_auth_tier=False)
                                else self._default_params[param['name']])
                for param in all_params if param['name'] in self._default_params
            } if shared else None,
            "connection_identity": '' if shared else self._loader_class.connection_identity(self._default_params),
            "hierarchy": _hierarchy_dicts(full_hierarchy),
            "effective_hierarchy": _hierarchy_dicts(effective),
            "auth_instructions": '' if shared else self._loader_class.auth_instructions(),
            "auth_mode": 'connection' if shared else self._loader_class.auth_mode(),
            "auth_paths": [] if shared else self._loader_class.auth_paths(),
            "delegated_login": None if shared else self._resolve_delegated_login(),
        }

    def _resolve_delegated_login(self) -> dict[str, Any] | None:
        """Resolve delegated login config, converting relative URLs to absolute."""
        raw = self._loader_class.delegated_login_config()
        if raw is None:
            return None
        login_url = raw.get("login_url", "")
        # Resolve relative URLs to the connector's API prefix
        if login_url and not login_url.startswith(("http", "/")):
            login_url = f"/api/connectors/{self._source_id}/{login_url}"
        # Only send safe fields to the frontend
        return {
            "login_url": login_url,
            "label": raw.get("label", ""),
            "params": list(raw.get("params", [])),
        }

    # -- Identity + Loader Management --------------------------------------

    @staticmethod
    def _get_identity() -> str:
        from data_formulator.auth.identity import get_identity_id
        return get_identity_id()

    @staticmethod
    def _get_vault():
        """Return the credential vault (or None if unavailable)."""
        from data_formulator.auth.vault import get_credential_vault
        return get_credential_vault()

    def _vault_owner(self, identity: str) -> str:
        """Whose credentials these are: a space's own (user) connection keeps them apart from the standard app's;
        an admin connection's sign-in is the user's in every scope."""
        space = getattr(self, "_owner_space", None)
        return f"{identity}@site:{space}" if space else identity

    def _vault_store(self, identity: str, user_params: dict[str, Any]) -> bool:
        """Encrypt and persist user_params for this source. Returns True on success."""
        vault = self._get_vault()
        if vault is None:
            return False
        try:
            vault.store(self._vault_owner(identity), self._source_id, {
                "user_params": user_params,
                "source_id": self._source_id,
            })
            return True
        except Exception as exc:
            logger.warning("Failed to store credentials for %s/%s: %s",
                           identity[:16], self._source_id, exc)
            return False

    def _vault_retrieve(self, identity: str) -> dict[str, Any] | None:
        """Retrieve stored user_params from the vault. Returns None if absent."""
        vault = self._get_vault()
        if vault is None:
            return None
        try:
            data = vault.retrieve(self._vault_owner(identity), self._source_id)
            if data and "user_params" in data:
                return data["user_params"]
            return None
        except Exception as exc:
            logger.warning("Failed to retrieve credentials for %s/%s: %s",
                           identity[:16], self._source_id, exc)
            return None

    def _vault_delete(self, identity: str) -> None:
        """Delete stored credentials from the vault."""
        vault = self._get_vault()
        if vault is None:
            return
        try:
            vault.delete(self._vault_owner(identity), self._source_id)
        except Exception as exc:
            logger.warning("Failed to delete credentials for %s/%s: %s",
                           identity[:16], self._source_id, exc)

    def has_stored_credentials(self, identity: str) -> bool:
        """Check if the vault has credentials for this identity+source."""
        vault = self._get_vault()
        if vault is None:
            return False
        try:
            return self._source_id in vault.list_sources(self._vault_owner(identity))
        except Exception as e:
            logger.debug("Could not check stored credentials for %s", self._source_id, exc_info=e)
            return False

    def _get_loader(self, identity: str | None = None) -> ExternalDataLoader | None:
        identity = identity or self._get_identity()
        configured_only = self._uses_configured_params()
        if configured_only and not self._loaders_configured_only:
            self._loaders.clear()
        self._loaders_configured_only = configured_only
        return self._loaders.get(identity)

    def _connect(self, user_params: dict[str, Any], persist: bool = True) -> ExternalDataLoader:
        """Instantiate a loader with merged params (default + user).

        Note: This only creates the loader and caches it in-memory.
        Vault persistence is handled separately by the caller after
        connection verification succeeds.
        """
        identity = self._get_identity()
        self._get_loader(identity)
        configured_only = self._uses_configured_params()
        if not configured_only:
            _reject_metadata_hosts(user_params)
            _reject_server_side_params(user_params)
        merged = dict(self._default_params) if configured_only else {**self._default_params, **user_params}
        self._inject_credentials(merged)

        # Pre-validate: skip auth-tier params when tokens are present (SSO flow)
        has_token = bool(merged.get("access_token") or merged.get("sso_access_token"))
        self._loader_class.validate_params(merged, skip_auth_tier=has_token)

        loader = self._loader_class(merged)
        self._loaders[identity] = loader
        return loader

    def _persist_credentials(self, user_params: dict[str, Any]) -> bool:
        """Store credentials in the vault for the current identity."""
        identity = self._get_identity()
        return self._vault_store(identity, user_params)

    def _delete_credentials(self) -> None:
        """Delete: clear in-memory loader AND vault credentials."""
        identity = self._get_identity()
        self._loaders.pop(identity, None)
        self._vault_delete(identity)

    def _try_auto_reconnect(self, identity: str) -> ExternalDataLoader | None:
        """Attempt to restore a connection from vault credentials.

        Retries the connection test up to ``_RECONNECT_MAX_ATTEMPTS`` times with
        exponential backoff to ride out transient failures. Stale vault
        credentials are only cleared once every attempt has failed.

        Returns the loader on success, or None on failure.
        """
        stored_params = self._vault_retrieve(identity)
        if stored_params is None:
            # No vault creds — try SSO token exchange as last resort
            return self._try_sso_auto_connect(identity)
        if not self._uses_configured_params():
            try:
                _reject_server_side_params(stored_params)
            except AppError as exc:
                logger.info("Not reconnecting '%s' for %s: %s", self._source_id, identity[:16], exc)
                return None

        for attempt in range(_RECONNECT_MAX_ATTEMPTS):
            if attempt:
                time.sleep(_RECONNECT_BACKOFF_BASE * (2 ** (attempt - 1)))
            try:
                merged = dict(self._default_params) if self._uses_configured_params() else {**self._default_params, **stored_params}
                self._inject_credentials(merged)
                loader = self._loader_class(merged)
                if loader.test_connection():
                    self._loaders[identity] = loader
                    logger.info("Auto-reconnected '%s' for %s (attempt %d/%d)",
                                self._source_id, identity[:16],
                                attempt + 1, _RECONNECT_MAX_ATTEMPTS)
                    return loader
                logger.info("Auto-reconnect test failed for '%s'/%s (attempt %d/%d)",
                            self._source_id, identity[:16],
                            attempt + 1, _RECONNECT_MAX_ATTEMPTS)
            except Exception as exc:
                logger.warning("Auto-reconnect failed for '%s'/%s (attempt %d/%d): %s",
                               self._source_id, identity[:16],
                               attempt + 1, _RECONNECT_MAX_ATTEMPTS, exc)

        logger.info("Auto-reconnect exhausted for '%s'/%s, clearing stale credentials",
                    self._source_id, identity[:16])
        self._vault_delete(identity)
        return None

    def _try_ambient_reconnect(self, identity: str) -> ExternalDataLoader | None:
        """Reconnect using only the connector's pinned connection params.

        Some connectors authenticate with *ambient*, host-provided credentials
        rather than anything stored per-user — e.g. Kusto via
        ``DefaultAzureCredential`` (``az login`` / Managed Identity), or any
        service-principal whose secret lives in ``_default_params``. For these
        there is nothing in the vault to restore, yet the connection params
        persisted with the connector definition are enough to rebuild a working
        loader. This is the fallback that lets "refresh" transparently
        reconnect after the in-memory loader is dropped (server restart,
        identity refresh, cache eviction).

        Only attempted for connection/credentials-mode loaders — token/SSO
        modes are handled by :meth:`_try_sso_auto_connect`. Retries with
        exponential backoff and never persists anything.
        """
        mode = _loader_auth_mode(self._loader_class)
        if mode in ("token", "sso_exchange", "delegated", "oauth2"):
            return None

        with self._reconnect_lock, stream_step("connecting", self._display_name):
            if identity in self._loaders:
                return self._loaders[identity]
            return self._ambient_reconnect_attempts(identity)

    def _ambient_reconnect_attempts(self, identity: str) -> ExternalDataLoader | None:
        for attempt in range(_RECONNECT_MAX_ATTEMPTS):
            if attempt:
                time.sleep(_RECONNECT_BACKOFF_BASE * (2 ** (attempt - 1)))
            try:
                merged = {**self._default_params}
                self._inject_credentials(merged)
                loader = self._loader_class(merged)
                if loader.test_connection():
                    self._loaders[identity] = loader
                    logger.info("Ambient auto-reconnect succeeded for '%s'/%s (attempt %d/%d)",
                                self._source_id, identity[:16],
                                attempt + 1, _RECONNECT_MAX_ATTEMPTS)
                    return loader
                logger.info("Ambient auto-reconnect test failed for '%s'/%s (attempt %d/%d)",
                            self._source_id, identity[:16],
                            attempt + 1, _RECONNECT_MAX_ATTEMPTS)
            except Exception as exc:
                logger.debug("Ambient auto-reconnect failed for '%s' (attempt %d/%d): %s",
                             self._source_id, attempt + 1,
                             _RECONNECT_MAX_ATTEMPTS, exc)
        return None

    def _inject_credentials(self, params: dict[str, Any]) -> None:
        """Inject the best available credentials via TokenStore.

        Falls back to the legacy SSO token injection when TokenStore
        is unavailable (e.g. outside a request context).
        """
        if params.get("access_token") or params.get("sso_access_token"):
            return

        config = (self._loader_class.auth_config()
                  if hasattr(self._loader_class, "auth_config") else None)
        mode = config.get("mode") if config else self._loader_class.auth_mode()

        if mode in ("credentials", "connection"):
            return

        try:
            from data_formulator.auth.token_store import TokenStore
            token_store = TokenStore()
            if token_store.is_sso_reconnect_blocked(self._source_id):
                return
            credentials = token_store.get_loader_credentials(self._source_id)
            if credentials:
                params.update(credentials)
                return
        except Exception as exc:
            logger.debug("TokenStore lookup failed for %s: %s",
                         self._source_id, exc)

        # Legacy fallback: inject raw SSO token for exchange
        try:
            from data_formulator.auth.identity import get_sso_token
            from data_formulator.auth.token_store import TokenStore
            if TokenStore().is_sso_reconnect_blocked(self._source_id):
                return
            sso_token = get_sso_token()
            if sso_token:
                params["sso_access_token"] = sso_token
        except Exception as e:
            logger.debug("SSO token injection failed for %s",
                         self._source_id, exc_info=e)

    # Backward-compatible alias
    _inject_sso_token = _inject_credentials

    def _try_sso_auto_connect(self, identity: str) -> ExternalDataLoader | None:
        """Try to auto-connect using TokenStore or the current SSO token.

        Only applies to token/sso_exchange-mode loaders when no vault
        credentials exist.
        """
        config = (self._loader_class.auth_config()
                  if hasattr(self._loader_class, "auth_config") else None)
        mode = config.get("mode") if config else self._loader_class.auth_mode()

        if mode not in ("token", "sso_exchange", "delegated"):
            return None

        merged = {**self._default_params}
        self._inject_credentials(merged)

        if not (merged.get("access_token") or merged.get("sso_access_token")):
            return None
        for attempt in range(_RECONNECT_MAX_ATTEMPTS):
            if attempt:
                time.sleep(_RECONNECT_BACKOFF_BASE * (2 ** (attempt - 1)))
            try:
                loader = self._loader_class(merged)
                if loader.test_connection():
                    self._loaders[identity] = loader
                    logger.info("Auto-connect succeeded for '%s'/%s (attempt %d/%d)",
                                self._source_id, identity[:16],
                                attempt + 1, _RECONNECT_MAX_ATTEMPTS)
                    return loader
                logger.info("Auto-connect test failed for '%s'/%s (attempt %d/%d)",
                            self._source_id, identity[:16],
                            attempt + 1, _RECONNECT_MAX_ATTEMPTS)
            except Exception as exc:
                logger.debug("Auto-connect failed for '%s' (attempt %d/%d): %s",
                             self._source_id, attempt + 1,
                             _RECONNECT_MAX_ATTEMPTS, exc)
        return None

    def _require_loader(self) -> ExternalDataLoader:
        from data_formulator.configuration import resource_enabled
        from data_formulator.errors import AppError, ErrorCode
        if self._source_id in _ADMIN_CONNECTOR_IDS and not resource_enabled('connectors', self._source_id):
            raise AppError(ErrorCode.ACCESS_DENIED, 'This connector is disabled by the administrator.')
        identity = self._get_identity()
        from data_formulator.datalake.connector_preferences import connector_is_enabled
        from data_formulator.datalake.workspace import get_user_home
        if not connector_is_enabled(get_user_home(identity), self._source_id):
            raise ValueError("Connector is disconnected. Please connect first.")
        loader = self._get_loader(identity)
        if loader is not None:
            return loader
        # Enabled no-auth connectors need no setup, so lazily instantiate and
        # cache the loader on first use. The preference check above keeps a
        # user-disconnected built-in unavailable to both UI and agent paths.
        if _loader_auth_mode(self._loader_class) == "none":
            loader = self._loader_class()
            self._loaders[identity] = loader
            return loader
        # Try auto-reconnect from vault
        loader = self._try_auto_reconnect(identity)
        if loader is not None:
            return loader
        # Last resort: connectors with ambient / host-provided auth (e.g. Kusto
        # via DefaultAzureCredential, or a service principal pinned in the
        # connector config) can reconnect from their persisted connection params
        # alone — no stored user credentials required.
        loader = self._try_ambient_reconnect(identity)
        if loader is not None:
            return loader
        raise ValueError("Not connected. Please connect first.")


# ---------------------------------------------------------------------------
# Shared action routes — connector_id in JSON body
# ---------------------------------------------------------------------------

def _resolve_connector(data: dict[str, Any]) -> DataConnector:
    """Look up a DataConnector from the request body's ``connector_id``.

    Returns the connector or raises ``AppError``.
    """
    _, connector = _resolve_connector_with_key(data)
    return connector


def get_query_capabilities(source_id: str) -> dict[str, str]:
    try:
        _, connector = _resolve_connector_with_key({"connector_id": source_id})
        return connector._loader_class.query_capabilities()
    except Exception:
        logger.debug("Query capabilities unavailable for %s", source_id, exc_info=True)
        return ExternalDataLoader.query_capabilities()


def resolve_live_loader(source_id: str) -> "ExternalDataLoader":
    """Resolve a live, connected loader for ``source_id`` in the current identity.

    Mirrors the request-route resolution path (``_resolve_connector_with_key``
    + ``_require_loader``) so callers running inside a Flask request context —
    notably the data-loading agent's live tools — can turn a ``source_id`` into
    a connected :class:`ExternalDataLoader` mid-turn.

    Raises ``AppError`` if the source is unknown to the identity, or
    ``ValueError`` if it is known but not connected.
    """
    _, connector = _resolve_connector_with_key({"connector_id": source_id})
    return connector._require_loader()


def resolve_catalog_refresh_target(
    source_id: str,
) -> "tuple[type[ExternalDataLoader], ExternalDataLoader | None]":
    """Resolve policy and an existing loader without reconnecting credentials."""
    if source_id in _ADMIN_CONNECTOR_IDS and source_id in DATA_CONNECTORS:
        from data_formulator.configuration import resource_enabled
        from data_formulator.errors import AppError, ErrorCode
        if not resource_enabled('connectors', source_id):
            raise AppError(ErrorCode.ACCESS_DENIED, 'This connector is disabled by the administrator.')
        if not _admin_connector_visible(source_id):
            raise AppError(ErrorCode.ACCESS_DENIED, 'This space does not offer this connector.')
        connector = DATA_CONNECTORS[source_id]
    else:
        _, connector = _resolve_connector_with_key({"connector_id": source_id})
    loader_class = connector._loader_class
    loader = None
    if hasattr(connector, "_get_identity") and hasattr(connector, "_get_loader"):
        identity = connector._get_identity()
        loader = connector._get_loader(identity)
    try:
        auth_mode = _loader_auth_mode(loader_class)
    except AttributeError:
        auth_mode = (
            "credentials"
            if any(param.get("required") for param in loader_class.list_params())
            else "none"
        )
    if loader is None and auth_mode == "none":
        loader = loader_class(connector._default_params or {})
        if hasattr(connector, "_loaders") and 'identity' in locals():
            connector._loaders[identity] = loader
    return loader_class, loader


_AUTO_CONNECT_RETRY_SECONDS = 60


def _auto_connect_now(connector: DataConnector, identity: str, *, wait: bool = True) -> bool:
    """Connect an auto_connect admin connector with its configured credentials; after a failure, wait a minute
    before trying again so listing connectors stays fast.

    With ``wait=False`` the connect runs in the background and the connector counts as available
    meanwhile (a slow source must not hold up an agent run); using it waits for that connect.
    """
    if time.time() - connector._auto_connect_failed.get(identity, 0) < _AUTO_CONNECT_RETRY_SECONDS:
        return False
    if not wait:
        if identity not in connector._auto_connecting:
            connector._auto_connecting.add(identity)
            threading.Thread(target=_auto_connect_in_background, args=(connector, identity),
                             name=f"auto-connect-{connector._source_id}", daemon=True).start()
        return True
    if connector._try_ambient_reconnect(identity) is not None:
        connector._auto_connect_failed.pop(identity, None)
        return True
    connector._auto_connect_failed[identity] = time.time()
    logger.info("Auto-connect failed for '%s'; retrying in %ds", connector._source_id, _AUTO_CONNECT_RETRY_SECONDS)
    return False


def _auto_connect_in_background(connector: DataConnector, identity: str) -> None:
    try:
        _auto_connect_now(connector, identity)
    except Exception:
        logger.debug("Background auto-connect failed for '%s'", connector._source_id, exc_info=True)
    finally:
        connector._auto_connecting.discard(identity)


def _connector_connection_status(
    connector: DataConnector,
    identity: str | None,
    *,
    sso_token: Any = None,
    token_store: Any = None,
    wait: bool = True,
) -> tuple[bool, bool, bool]:
    """Return ``(connected, has_stored_credentials, sso_auto_connect)``; ``wait`` as in :func:`_auto_connect_now`."""
    enabled = True
    if identity:
        from data_formulator.datalake.connector_preferences import connector_is_enabled
        from data_formulator.datalake.workspace import get_user_home
        enabled = connector_is_enabled(get_user_home(identity), connector._source_id)
    if not enabled:
        return False, False, False

    auth_mode = _loader_auth_mode(connector._loader_class)
    if auth_mode == "none":
        return True, False, False
    if not identity:
        return False, False, False

    has_stored = connector.has_stored_credentials(identity)
    connected = connector._get_loader(identity) is not None or has_stored
    if connected:
        return True, has_stored, False
    if getattr(connector, "_auto_connect", False) is True and _auto_connect_now(connector, identity, wait=wait):
        return True, False, False

    sso_auto = False
    if sso_token is not None and auth_mode in ("token", "sso_exchange", "delegated"):
        if token_store is None:
            from data_formulator.auth.token_store import TokenStore
            token_store = TokenStore()
        sso_auto = (
            not token_store.is_sso_reconnect_blocked(connector._source_id)
            and bool(connector._default_params.get("url"))
        )
    return False, has_stored, sso_auto


def connector_is_available(source_id: str) -> bool | None:
    """Whether ``source_id`` could be loaded from right now, without touching it.

    Deliberately avoids ``test_connection`` so discovery can screen every source
    cheaply: a live loader, stored credentials, or usable SSO all count, since
    each lets the load path reconnect on demand. Returns ``None`` when this
    can't be determined (no request context, connectors disabled, unknown id) —
    callers must not treat that as unavailable.
    """
    try:
        _, connector = _resolve_connector_with_key({"connector_id": source_id})
    except Exception:
        return None
    try:
        identity = connector._get_identity()
        from data_formulator.auth.identity import get_sso_token
        connected, _has_stored, sso_auto = _connector_connection_status(
            connector,
            identity,
            sso_token=get_sso_token(),
        )
        return connected or sso_auto
    except Exception:
        logger.debug("availability check failed for %s", source_id, exc_info=True)
        return None


def list_available_connector_ids(*, wait: bool = False) -> list[str]:
    """Return connector IDs the current identity can load from.

    Auto-connect sources still connecting count as available unless ``wait`` (see :func:`_auto_connect_now`).
    """
    try:
        identity = DataConnector._get_identity()
    except Exception:
        return []

    sso_token = None
    token_store = None
    try:
        from data_formulator.auth.identity import get_sso_token
        sso_token = get_sso_token()
        if sso_token is not None:
            from data_formulator.auth.token_store import TokenStore
            token_store = TokenStore()
    except Exception:
        logger.debug("SSO status unavailable for connector inventory", exc_info=True)

    available: list[str] = []
    for registry_key, connector, _is_admin in _visible_connector_items(identity):
        public_id = _public_connector_id(registry_key, connector)
        try:
            connected, _has_stored, sso_auto = _connector_connection_status(
                connector,
                identity,
                sso_token=sso_token,
                token_store=token_store,
                wait=wait,
            )
        except Exception:
            logger.debug("availability check failed for %s", public_id, exc_info=True)
            continue
        if connected or sso_auto:
            available.append(public_id)
    return available


def _parse_source_table(raw: Any) -> tuple[str, str]:
    """Normalise the ``source_table`` value from a request body.

    Accepts two shapes:
    - **structured** ``{"id": "42", "name": "orders_fact"}`` — id is the
      opaque identifier the loader needs, name is human-readable.
    - **plain string** ``"public.users"`` — used as both id and name
      (backward-compatible for simple DB loaders).

    Returns ``(source_id, source_name)``.
    """
    if isinstance(raw, dict):
        sid = str(raw.get("id") or raw.get("name") or "")
        sname = str(raw.get("name") or raw.get("id") or "")
        return sid, sname
    return str(raw), str(raw)


def _cached_source_metadata(source: Any, source_table_id: str) -> dict[str, Any] | None:
    """Look up a table's metadata (columns + description) from the synced
    catalog cache.

    Lets load/refresh enrich persisted ``TableMetadata`` without a live
    source round-trip — the columns and descriptions were already collected in
    bulk at sync time. Returns ``None`` when the catalog has nothing usable for
    this table (caller then falls back to a live fetch).
    """
    if not source_table_id:
        return None
    try:
        from data_formulator.datalake.workspace import get_user_home
        from data_formulator.datalake.catalog_cache import load_catalog
        identity = source._get_identity()
        user_home = get_user_home(identity)
        catalog = load_catalog(user_home, source._source_id) or []
        for entry in catalog:
            if entry.get("name") == source_table_id or entry.get("table_key") == source_table_id:
                meta = entry.get("metadata") or {}
                if meta.get("columns") or meta.get("description"):
                    return meta
                return None
    except Exception as e:
        logger.debug("Catalog metadata lookup failed for %s", source_table_id, exc_info=e)
    return None


# ---------------------------------------------------------------------------
# Global connector management routes
# ---------------------------------------------------------------------------

connectors_bp = Blueprint("connectors_global", __name__)


@connectors_bp.route("/api/data-loaders", methods=["GET"])
def list_data_loaders():
    """Return available loader types + their param definitions.

    This is the discovery endpoint — tells the frontend what kinds of
    connectors can be created.
    """
    from data_formulator.data_loader import (
        DATA_LOADERS, DISABLED_LOADERS, PLUGIN_LOADERS, PLUGIN_ERRORS, PLUGIN_DIR,
    )
    from data_formulator.data_loader import _plugin_scanning_enabled  # type: ignore[attr-defined]
    from data_formulator.auth.identity import is_local_mode

    loaders = []
    plugin_loaded_summary = []
    is_local = is_local_mode()
    for key, loader_class in DATA_LOADERS.items():
        # sample_datasets is a built-in, always-available admin connector with
        # nothing to configure — it's surfaced as a connected source elsewhere,
        # so there's no connection to "create". Hide it from the catalog.
        if key == "sample_datasets":
            continue
        # local_folder browses a folder on the host machine, so it only makes
        # sense in local mode — hide it in hosted/shared deployments.
        if key == "local_folder" and not is_local:
            continue
        params = without_server_side_params(loader_class.list_params())
        # Append common table_filter param (same as DataConnector.get_frontend_config)
        params.append(DataConnector._TABLE_FILTER_PARAM)
        plugin_path = PLUGIN_LOADERS.get(key)
        display_name = loader_class.DISPLAY_NAME or key.replace("_", " ").title()
        loaders.append({
            "type": key,
            "name": display_name,
            "params": params,
            "hierarchy": _hierarchy_dicts(loader_class.catalog_hierarchy()),
            "auth_mode": loader_class.auth_mode(),
            "auth_paths": loader_class.auth_paths(),
            "auth_instructions": loader_class.auth_instructions(),
            "delegated_login": loader_class.delegated_login_config(),
            "source": "plugin" if plugin_path else "builtin",
            "source_path": plugin_path,
        })
        if plugin_path:
            plugin_loaded_summary.append({
                "type": key, "name": display_name, "source_path": plugin_path,
            })

    disabled = {
        name: {"install_hint": hint}
        for name, hint in DISABLED_LOADERS.items()
    }

    enabled, reason = _plugin_scanning_enabled()
    plugins_info = {
        "dir": PLUGIN_DIR,
        "enabled": enabled,
        "reason": reason,
        "loaded": plugin_loaded_summary,
        "errors": list(PLUGIN_ERRORS),
    }

    return json_ok({"loaders": loaders, "disabled": disabled, "plugins": plugins_info})


@connectors_bp.route("/api/data-loaders/discover-options", methods=["POST"])
def discover_data_loader_options():
    """Discover values for one loader parameter after an explicit UI action."""
    from data_formulator.data_loader import DATA_LOADERS
    from data_formulator.configuration import user_connectors_disabled

    data = request.get_json() or {}
    if user_connectors_disabled() and not data.get('connector_id'):
        raise AppError(ErrorCode.ACCESS_DENIED, 'Only administrator-configured connectors are allowed.')
    loader_type = str(data.get("loader_type") or "").strip()
    param_name = str(data.get("param_name") or "").strip()
    loader_class = DATA_LOADERS.get(loader_type)
    if loader_class is None:
        raise AppError(ErrorCode.INVALID_REQUEST, f"Unknown loader type: {loader_type}")
    if not param_name:
        raise AppError(ErrorCode.INVALID_REQUEST, "param_name is required")

    params = dict(data.get("params") or {})
    connector_id = data.get("connector_id")
    configured_only = False
    if connector_id:
        source = _resolve_connector({"connector_id": connector_id})
        if source._loader_class is not loader_class:
            raise AppError(ErrorCode.INVALID_REQUEST, "Connector type does not match loader type")
        identity = source._get_identity()
        stored = source._vault_retrieve(identity) or {}
        supplied = {k: v for k, v in params.items() if v not in (None, "")}
        configured_only = source._uses_configured_params()
        params = dict(source._default_params) if configured_only else {**source._default_params, **stored, **supplied}
    if not configured_only:
        _reject_metadata_hosts(dict(data.get("params") or {}))
        _reject_server_side_params(dict(data.get("params") or {}))

    try:
        options = loader_class.discover_param_options(param_name, params)
        return json_ok({"param_name": param_name, "options": options})
    except AppError:
        raise
    except Exception as exc:
        classify_and_raise_connector_error(exc, operation="connect")


@connectors_bp.route("/api/local/pick-directory", methods=["POST"])
def pick_local_directory():
    """Open a native OS directory picker and return the selected path.

    Only available in local deployment mode (backend bound to localhost).

    Strategy per platform (each uses tools that ship with the OS):

    - **macOS**: ``osascript`` (AppleScript) — ships with every Mac.
    - **Windows**: PowerShell ``System.Windows.Forms.FolderBrowserDialog``
      — built into Windows 10+.
    - **Linux**: tries in order: ``zenity`` (GNOME), ``kdialog`` (KDE),
      ``tkinter`` (Python stdlib, if compiled with Tk).

    If no dialog tool is available (headless server, minimal container),
    returns ``501`` so the frontend can fall back to a text input.
    """
    import platform
    import shutil
    import subprocess

    from data_formulator.auth.identity import is_local_mode

    if not is_local_mode():
        raise AppError(ErrorCode.ACCESS_DENIED, "Not available in server mode")

    folder: str | None = None
    system = platform.system()

    try:
        if system == "Darwin":
            # macOS: use osascript (AppleScript) — always available
            script = (
                'tell application "System Events"\n'
                '  activate\n'
                '  set theFolder to choose folder with prompt "Select data folder"\n'
                '  return POSIX path of theFolder\n'
                'end tell'
            )
            result = subprocess.run(
                ["osascript", "-e", script],
                capture_output=True, text=True, timeout=120,
            )
            if result.returncode == 0 and result.stdout.strip():
                folder = result.stdout.strip().rstrip("/")
            # returncode != 0 means user cancelled

        elif system == "Windows":
            # Windows: PowerShell folder browser dialog
            ps_script = (
                "Add-Type -AssemblyName System.Windows.Forms; "
                "$f = New-Object System.Windows.Forms.FolderBrowserDialog; "
                "$f.Description = 'Select data folder'; "
                "if ($f.ShowDialog() -eq 'OK') { $f.SelectedPath } else { '' }"
            )
            result = subprocess.run(
                ["powershell", "-NoProfile", "-Command", ps_script],
                capture_output=True, text=True, timeout=120,
            )
            if result.returncode == 0 and result.stdout.strip():
                folder = result.stdout.strip()

        else:
            # Linux: try zenity (GNOME) → kdialog (KDE) → tkinter
            if shutil.which("zenity"):
                result = subprocess.run(
                    ["zenity", "--file-selection", "--directory",
                     "--title=Select data folder"],
                    capture_output=True, text=True, timeout=120,
                )
                if result.returncode == 0 and result.stdout.strip():
                    folder = result.stdout.strip()
            elif shutil.which("kdialog"):
                result = subprocess.run(
                    ["kdialog", "--getexistingdirectory", ".",
                     "--title", "Select data folder"],
                    capture_output=True, text=True, timeout=120,
                )
                if result.returncode == 0 and result.stdout.strip():
                    folder = result.stdout.strip()
            else:
                try:
                    import tkinter as tk
                    from tkinter import filedialog
                    root = tk.Tk()
                    root.withdraw()
                    root.attributes("-topmost", True)
                    folder = filedialog.askdirectory(
                        title="Select data folder") or None
                    root.destroy()
                except (ImportError, Exception):
                    raise AppError(
                        ErrorCode.CONNECTOR_ERROR,
                        "No dialog tool available. Install zenity, kdialog, or python3-tk.",
                    )

    except subprocess.TimeoutExpired:
        raise AppError(ErrorCode.CONNECTOR_ERROR, "Dialog timed out")
    except Exception as exc:
        logger.warning("Failed to open directory picker: %s", exc)
        raise AppError(ErrorCode.CONNECTOR_ERROR, "Failed to open directory picker")

    if not folder:
        return json_ok({"path": None})  # user cancelled
    return json_ok({"path": folder})


def _az_account_summary() -> dict[str, Any] | None:
    """Return the currently signed-in Azure CLI account, or None.

    Runs ``az account show`` (no shell) and parses the JSON output. Returns
    ``None`` when the CLI is missing, the user is not signed in, or the call
    fails/times out.
    """
    import json as _json
    import subprocess
    import sys

    from data_formulator.auth.azure_cli import expose_azure_cli

    azure_cli = expose_azure_cli()
    if azure_cli is None:
        return None
    options = {"creationflags": subprocess.CREATE_NO_WINDOW} if sys.platform == "win32" else {}
    try:
        result = subprocess.run(
            [azure_cli, "account", "show", "--only-show-errors", "-o", "json"],
            stdin=subprocess.DEVNULL, capture_output=True, text=True, timeout=15, **options,
        )
    except (subprocess.TimeoutExpired, OSError):
        return None
    if result.returncode != 0 or not result.stdout.strip():
        return None
    try:
        data = _json.loads(result.stdout)
    except ValueError:
        return None
    user = data.get("user") or {}
    return {
        "user": user.get("name"),
        "subscription": data.get("name"),
        "tenant_id": data.get("tenantId"),
    }


@connectors_bp.route("/api/local/azure-status", methods=["POST"])
def azure_cli_status():
    """Report whether the local Azure CLI is installed and signed in.

    Only available in local deployment mode. Used by connectors that support
    Microsoft Entra ID auth (e.g. SQL Server) to show the current sign-in
    state next to an in-app "Sign in with Azure CLI" button.
    """
    from data_formulator.auth.azure_cli import expose_azure_cli
    from data_formulator.auth.identity import is_local_mode

    if not is_local_mode():
        raise AppError(ErrorCode.ACCESS_DENIED, "Not available in server mode")

    if expose_azure_cli() is None:
        return json_ok({"installed": False, "signed_in": False, "account": None})

    account = _az_account_summary()
    return json_ok({
        "installed": True,
        "signed_in": account is not None,
        "account": account,
    })


@connectors_bp.route("/api/local/azure-login", methods=["POST"])
def azure_cli_login():
    """Run ``az login`` on the local machine, opening the system browser.

    Only available in local deployment mode (the backend runs on the user's
    own machine, so the browser opens for them). Blocks until the interactive
    sign-in completes or times out. On success returns the signed-in account.
    """
    import subprocess

    from data_formulator.auth.azure_cli import expose_azure_cli
    from data_formulator.auth.identity import is_local_mode

    if not is_local_mode():
        raise AppError(ErrorCode.ACCESS_DENIED, "Not available in server mode")

    azure_cli = expose_azure_cli()
    if azure_cli is None:
        raise AppError(
            ErrorCode.CONNECTOR_ERROR,
            "Azure CLI ('az') is not installed. Install it (e.g. "
            "`brew install azure-cli`) or run `az login` in a terminal.",
        )

    # Already signed in — treat as success without opening a browser.
    existing = _az_account_summary()
    if existing is not None:
        return json_ok({"signed_in": True, "account": existing})

    try:
        result = subprocess.run(
            [azure_cli, "login", "--only-show-errors", "-o", "json"],
            capture_output=True, text=True, timeout=300,
        )
    except subprocess.TimeoutExpired:
        raise AppError(
            ErrorCode.CONNECTOR_ERROR,
            "Azure sign-in timed out. Complete the browser prompt and retry.",
        )
    except OSError as exc:
        logger.warning("Failed to launch az login: %s", exc)
        raise AppError(ErrorCode.CONNECTOR_ERROR, "Failed to launch Azure CLI sign-in")

    if result.returncode != 0:
        detail = (result.stderr or "").strip().splitlines()
        message = detail[-1] if detail else "Azure sign-in failed or was cancelled."
        raise AppError(ErrorCode.CONNECTOR_ERROR, message)

    account = _az_account_summary()
    return json_ok({"signed_in": account is not None, "account": account})


@connectors_bp.route("/api/connectors", methods=["GET"])
def list_connectors():
    """List all registered connector instances (admin + user) with connection status."""
    from data_formulator.auth.identity import get_identity_id, get_sso_token

    try:
        identity = get_identity_id()
    except Exception as e:
        logger.debug("Identity unavailable for connector list", exc_info=e)
        identity = None

    sso_token = None
    token_store = None
    try:
        sso_token = get_sso_token() if identity else None
        if sso_token is not None:
            from data_formulator.auth.token_store import TokenStore
            token_store = TokenStore()
    except Exception as e:
        logger.debug("SSO token unavailable for connector list", exc_info=e)

    result = []
    for registry_key, connector, is_admin in _visible_connector_items(identity):
        connected, has_stored, sso_auto = _connector_connection_status(
            connector,
            identity,
            sso_token=sso_token,
            token_store=token_store,
        )
        cfg = connector.get_frontend_config(include_pinned_in_form=not is_admin)
        public_id = _public_connector_id(registry_key, connector)
        from data_formulator.configuration import resource_options
        options = resource_options('connectors', public_id) if is_admin else {}
        result.append({
            "id": public_id,
            "source": "admin" if is_admin else "user",
            "deletable": not is_admin,
            "source_type": connector._loader_class.__name__,
            "type_name": connector._loader_class.DISPLAY_NAME or connector._icon,
            "display_name": options.get('display_name') or connector._display_name,
            "description": options.get('description', ''),
            "icon": connector._icon,
            "connected": connected,
            "has_stored_credentials": has_stored,
            "sso_auto_connect": sso_auto,
            "params_form": cfg["params_form"],
            "pinned_params": cfg["pinned_params"],
            "configured_params": cfg.get("configured_params"),
            "connection_identity": cfg["connection_identity"],
            "hierarchy": cfg["hierarchy"],
            "effective_hierarchy": cfg["effective_hierarchy"],
            "auth_mode": cfg["auth_mode"],
            "auth_paths": cfg["auth_paths"],
            "delegated_login": cfg.get("delegated_login"),
        })

    return json_ok({"connectors": result})


@connectors_bp.route("/api/connectors", methods=["POST"])
def create_connector():
    """Create a new user connector instance from a loader type.

    Request body::

        {
            "loader_type": "mysql",
            "display_name": "MySQL · prod",
            "params": {"host": "...", "port": "3306", ...},
            "icon": "mysql",
            "persist": true
        }

    Persists to ``DATA_FORMULATOR_HOME/users/<identity>/connectors/<source_id>.json``.
    """
    from data_formulator.data_loader import DATA_LOADERS
    from data_formulator.configuration import user_connectors_disabled

    if user_connectors_disabled():
        raise AppError(ErrorCode.ACCESS_DENIED, 'Creating user connectors is disabled by the administrator.')

    data = request.get_json() or {}
    loader_type = data.get("loader_type")
    if not loader_type:
        raise AppError(ErrorCode.INVALID_REQUEST, "loader_type is required")

    loader_class = DATA_LOADERS.get(loader_type)
    if not loader_class:
        raise AppError(ErrorCode.INVALID_REQUEST, f"Unknown loader type: {loader_type}")

    display_name = data.get("display_name")
    icon = data.get("icon", loader_type)
    raw_params = data.get("params", {})
    default_params = _connector_config_params(loader_class, raw_params)

    if not display_name:
        # A connector is its type plus which instance it points at, so name it
        # that way unless the user said otherwise.
        type_name = loader_class.DISPLAY_NAME or loader_type.replace("_", " ").title()
        identity = loader_class.connection_identity(default_params)
        display_name = f"{type_name} · {identity}" if identity else type_name

    try:
        identity = DataConnector._get_identity()
    except Exception as e:
        logger.warning("Cannot create connector without identity: %s", type(e).__name__)
        raise AppError(ErrorCode.INVALID_REQUEST, "Identity is required") from e

    # Generate instance ID: loader_type:slug
    import re
    slug = re.sub(r'[^a-z0-9\-]', '-', display_name.lower()).strip('-')
    slug = re.sub(r'-+', '-', slug)
    instance_id = f"{loader_type}:{slug}" if slug else loader_type

    # Avoid collision with existing admin connectors and this identity's connectors.
    def _connector_exists(candidate: str) -> bool:
        return (
            candidate in _ADMIN_CONNECTOR_IDS
            or _user_connector_key(identity, candidate) in DATA_CONNECTORS
            or (candidate in DATA_CONNECTORS and not _is_user_connector_key(candidate))
        )

    if _connector_exists(instance_id):
        for i in range(2, 100):
            candidate = f"{instance_id}-{i}"
            if not _connector_exists(candidate):
                instance_id = candidate
                display_name = f"{display_name} ({i})"
                break
        else:
            raise AppError(ErrorCode.VALIDATION_ERROR, "Too many connectors with this name")

    connector = DataConnector.from_loader(
        loader_class,
        source_id=instance_id,
        display_name=display_name,
        default_params=default_params,
        icon=icon,
    )
    from data_formulator.spaces import current_space
    connector._owner_space = current_space()
    registry_key = _user_connector_key(identity, instance_id)
    DATA_CONNECTORS[registry_key] = connector

    try:
        _persist_user_connector(identity, SourceSpec(
            source_id=instance_id,
            loader_type=loader_type,
            display_name=display_name,
            default_params=default_params,
            icon=icon,
            source="user",
        ))
    except Exception as e:
        logger.warning("Failed to persist connector '%s' to user config: %s", instance_id, e)
        persist_warning = "Connector created but could not be saved to config"
    else:
        persist_warning = None

    # Auto-connect if params were provided
    result_data: dict[str, Any] = {
        "status": "created",
        "id": instance_id,
        "display_name": display_name,
        "source": "user",
        "deletable": True,
    }

    connect_params = data.get("connect_params", raw_params)
    if connect_params:
        try:
            persist = data.get("persist", True)
            loader = connector._connect(connect_params)
            if loader.test_connection():
                if persist:
                    connector._persist_credentials(connect_params)
                result_data["connected"] = True
            else:
                identity_c = connector._get_identity()
                connector._loaders.pop(identity_c, None)
                result_data["connected"] = False
                result_data["connect_error"] = "Connection test failed"
                result_data["connection_error"] = {
                    "code": ErrorCode.DB_CONNECTION_FAILED,
                    "message": "Data source connection failed",
                    "retry": True,
                }
        except Exception as e:
            try:
                identity_c = connector._get_identity()
                connector._loaders.pop(identity_c, None)
            except Exception:
                pass
            result_data["connected"] = False
            error_info = classify_connector_error(e, operation="connect")
            result_data["connect_error"] = error_info.message
            result_data["connection_error"] = error_info.to_error_dict()

    if persist_warning:
        result_data["persist_warning"] = persist_warning

    logger.info("Created user connector '%s' (type=%s)", instance_id, loader_type)
    return json_ok(result_data, status_code=201)


def _connectors_dir(identity: str) -> Path:
    """Return ``DATA_FORMULATOR_HOME/users/<identity>/connectors/``."""
    from data_formulator.datalake.workspace import get_user_home
    return get_user_home(identity) / "connectors"


def _connectors_jail(identity: str, *, mkdir: bool = True) -> ConfinedDir:
    """Return a confined view of the per-user connectors directory."""
    return ConfinedDir(_connectors_dir(identity), mkdir=mkdir)


_CONNECTOR_ID_RE = re.compile(r"^[A-Za-z0-9_.:-]{1,120}$")


def _validate_connector_id_for_fs(connector_id: str) -> str:
    """Validate connector id before any filesystem-derived usage.

    Allows stable connector IDs used by this app (alnum plus ``_.:-``),
    rejects separators/whitespace and other special characters.
    """
    value = str(connector_id).strip()
    if not _CONNECTOR_ID_RE.fullmatch(value):
        raise AppError(
            ErrorCode.VALIDATION_ERROR,
            "Invalid connector_id format",
        )
    return value


def _safe_source_filename(source_id: str) -> str:
    """Sanitise a source_id into a safe, collision-resistant filename component.

    Delegates to :func:`datalake.naming.safe_source_id` — the single source
    of truth shared with :mod:`datalake.catalog_cache`.
    """
    from data_formulator.datalake.naming import safe_source_id
    return safe_source_id(source_id)


def _persist_user_connector(identity: str, spec: "SourceSpec") -> None:
    """Write a single connector spec to ``connectors/<source_id>.json``."""
    jail = _connectors_jail(identity)
    filename = f"{_safe_source_filename(spec.source_id)}.json"
    path = jail.resolve(filename)
    entry = {
        "source_id": spec.source_id,
        "loader_type": spec.loader_type,
        "display_name": spec.display_name,
        "default_params": spec.default_params,
        "icon": spec.icon,
    }
    try:
        with open(path, "w", encoding="utf-8") as f:
            _json.dump(entry, f, ensure_ascii=False, indent=2)
        # Hosted deployments: sync to the persistent user home store. A
        # sync failure lands in the same warning as a local write failure
        # (this function is best-effort by design; the connector itself
        # is live in memory either way).
        from data_formulator.datalake.user_home_sync import sync_user_home_file

        sync_user_home_file(_connectors_dir(identity).parent, f"connectors/{filename}")
        logger.info("Persisted connector spec '%s' to %s", spec.source_id, path)
    except Exception as e:
        logger.warning("Failed to persist connector spec '%s': %s", spec.source_id, e)


def _remove_user_connector(identity: str, connector_id: str) -> None:
    """Remove a connector spec from ``connectors/<source_id>.json``."""
    try:
        jail = _connectors_jail(identity, mkdir=False)
        filename = f"{_safe_source_filename(connector_id)}.json"
        path = jail.resolve(filename)
        if path.exists():
            jail.unlink(filename)
            from data_formulator.datalake.user_home_sync import sync_user_home_file

            sync_user_home_file(_connectors_dir(identity).parent, f"connectors/{filename}")
            logger.info("Removed connector spec '%s'", connector_id)
    except Exception as e:
        logger.warning("Failed to remove connector spec '%s': %s", connector_id, e)


def _update_user_connector_display_name(identity: str, connector_id: str, display_name: str) -> None:
    connector_id = _validate_connector_id_for_fs(connector_id)
    jail = _connectors_jail(identity, mkdir=False)
    filename = f"{_safe_source_filename(connector_id)}.json"
    if not jail.exists(filename):
        raise AppError(ErrorCode.CONNECTOR_ERROR, f"Connector config not found: {connector_id}")
    entry = _json.loads(jail.read_text(filename))
    entry["display_name"] = display_name
    jail.write_text(filename, _json.dumps(entry, ensure_ascii=False, indent=2))
    # Hosted deployments: an upload failure raises OSError, like the
    # write itself would (no-op for local storage).
    from data_formulator.datalake.user_home_sync import sync_user_home_file

    sync_user_home_file(_connectors_dir(identity).parent, f"connectors/{filename}")


@connectors_bp.route("/api/connectors/<path:connector_id>", methods=["PATCH"])
def update_connector(connector_id: str):
    """Rename a user connector without changing its stable source ID."""
    if connector_id in _ADMIN_CONNECTOR_IDS:
        raise AppError(ErrorCode.ACCESS_DENIED, "Admin connectors cannot be renamed")
    connector_id = _validate_connector_id_for_fs(connector_id)

    display_name = str((request.get_json() or {}).get("display_name", "")).strip()
    if not display_name:
        raise AppError(ErrorCode.INVALID_REQUEST, "display_name is required")
    if len(display_name) > 120:
        raise AppError(ErrorCode.VALIDATION_ERROR, "display_name must be 120 characters or fewer")

    _registry_key, connector = _resolve_connector_with_key({"connector_id": connector_id})
    identity = DataConnector._get_identity()
    try:
        _update_user_connector_display_name(identity, connector._source_id, display_name)
    except OSError as exc:
        raise AppError(ErrorCode.INVALID_REQUEST, str(exc)) from exc
    connector._display_name = display_name
    return json_ok({"id": connector_id, "display_name": display_name})


@connectors_bp.route("/api/connectors/<path:connector_id>", methods=["DELETE"])
def delete_connector(connector_id: str):
    """Delete a **user** connector instance, clear vault credentials, and remove from config.

    Admin connectors cannot be deleted (returns 403).
    """

    if connector_id in _ADMIN_CONNECTOR_IDS:
        raise AppError(ErrorCode.ACCESS_DENIED, "Admin connectors cannot be deleted")

    try:
        registry_key, connector = _resolve_connector_with_key({"connector_id": connector_id})
    except AppError:
        raise
    except Exception:
        raise AppError(ErrorCode.CONNECTOR_ERROR, f"Unknown connector: {connector_id}")

    # Full cleanup: in-memory loader + vault credentials
    try:
        connector._delete_credentials()
    except Exception as e:
        logger.warning("Failed to delete credentials for connector '%s'", connector_id, exc_info=e)

    # Clean up catalog cache
    try:
        from data_formulator.datalake.catalog_cache import delete_catalog
        from data_formulator.datalake.catalog_refresh import cancel_catalog_discovery
        from data_formulator.auth.identity import get_identity_id
        from data_formulator.datalake.workspace import get_user_home
        user_home = get_user_home(get_identity_id())
        # The registered connector's id, not the URL's: the same key catalog discovery used.
        cancel_catalog_discovery(user_home, connector._source_id)
        delete_catalog(user_home, connector._source_id)
    except Exception:
        logger.debug("Failed to delete catalog cache for '%s'", connector_id, exc_info=True)

    # Remove from user connectors/
    try:
        identity = DataConnector._get_identity()
        _remove_user_connector(identity, connector_id)
    except Exception as e:
        logger.warning("Failed to remove connector '%s' from user config: %s", connector_id, e)
    DATA_CONNECTORS.pop(registry_key, None)

    logger.info("Deleted user connector '%s'", connector_id)
    return json_ok({"id": connector_id})


# ---------------------------------------------------------------------------
# Action routes (shared — connector_id in JSON body)
# ---------------------------------------------------------------------------

@connectors_bp.route("/api/connectors/connect", methods=["POST"])
def connector_connect():
    """(Re)connect / authenticate a connector instance.

    Accepts ``connector_id`` plus two modes:

    **Credential mode** (default)::

        {"connector_id": "mysql:prod", "params": {...}, "persist": true}

    **Token mode** (delegated/SSO)::

        {"connector_id": "...", "mode": "token", "access_token": "eyJ...",
         "refresh_token": "...", "user": {...}, "params": {...}, "persist": true}
    """
    data = request.get_json() or {}
    source = _resolve_connector(data)

    identity = source._get_identity()
    from data_formulator.datalake.workspace import get_user_home

    # No-auth connectors have no form to submit. Connecting simply re-enables
    # access to the existing loader and preserved catalog.
    if _loader_auth_mode(source._loader_class) == "none":
        _set_connector_enabled_or_raise(get_user_home(identity), source._source_id, True)
        loader = source._loader_class()
        source._loaders[identity] = loader
        return json_ok({
            "status": "connected",
            "persisted": False,
            "params": loader.get_safe_params(),
            "hierarchy": _hierarchy_dicts(loader.catalog_hierarchy()),
            "effective_hierarchy": _hierarchy_dicts(loader.effective_hierarchy()),
            "pinned_scope": loader.pinned_scope(),
        })

    user_params: dict[str, Any] = {}
    try:
        mode = data.get("mode", "credentials")
        persist = data.get("persist", True)

        if mode == "token":
            access_token = data.get("access_token")
            if not access_token:
                raise AppError(ErrorCode.INVALID_REQUEST, "Missing access_token")
            extra_params = data.get("params", {})
            user_params = {
                **extra_params,
                "access_token": access_token,
                "refresh_token": data.get("refresh_token", ""),
                "token_expires_at": time.time() + float(data.get("expires_in") or 3600),
            }
        else:
            user_params = data.get("params", {})
            # An explicit connect is a fresh intent: lift any block left by a
            # previous disconnect so SSO exchange can run again.
            if not user_params.get("access_token") and not user_params.get("sso_access_token"):
                from data_formulator.auth.token_store import TokenStore
                TokenStore().allow_sso_reconnect(source._source_id)

        loader = source._connect(user_params)

        if not loader.test_connection():
            identity = source._get_identity()
            source._loaders.pop(identity, None)
            raise AppError(ErrorCode.DB_CONNECTION_FAILED, "Connection test failed")

        _set_connector_enabled_or_raise(get_user_home(identity), source._source_id, True)

        persisted = False
        if persist:
            persisted = source._persist_credentials(user_params)
        else:
            identity = source._get_identity()
            source._vault_delete(identity)

        safe = loader.get_safe_params()

        result = {
            "status": "connected",
            "persisted": persisted,
            "params": safe,
            "hierarchy": _hierarchy_dicts(loader.catalog_hierarchy()),
            "effective_hierarchy": _hierarchy_dicts(loader.effective_hierarchy()),
            "pinned_scope": loader.pinned_scope(),
        }
        if mode == "token" and data.get("user"):
            result["user"] = data["user"]
        _remember_connect_outcome(source, identity, user_params)
        return json_ok(result)
    except AppError as error:
        _remember_connect_outcome(source, identity, user_params, error)
        raise
    except Exception as e:
        try:
            identity = source._get_identity()
            source._loaders.pop(identity, None)
        except Exception:
            pass
        try:
            classify_and_raise_connector_error(e, operation="connect")
        except AppError as error:
            _remember_connect_outcome(source, identity, user_params, error)
            raise


def _remember_connect_outcome(source: "DataConnector", identity: str | None, user_params: dict[str, Any],
                              error: AppError | None = None) -> None:
    """Keep why a connection failed, for the setup file that proposed it (design-docs/82); clear it on success."""
    from data_formulator.analyst.skills.configure import setup_files

    params = {**(source._default_params or {}), **(user_params or {})}
    try:
        if error is None:
            setup_files.clear_connect_error(identity, source._loader_class, params)
        else:
            message = error.message + (f": {error.reason}" if error.reason else "")
            setup_files.record_connect_error(identity, source._loader_class, params, message)
    except Exception:
        logger.debug("Could not record the connection outcome", exc_info=True)


@connectors_bp.route("/api/connectors/disconnect", methods=["POST"])
def connector_disconnect():
    """Disconnect a connector for the current identity.

    This clears the in-memory loader and stored credentials for this connector,
    but keeps the connector definition itself so it can be reconnected later.
    """
    data = request.get_json() or {}
    source = _resolve_connector(data)

    try:
        identity = source._get_identity()
        from data_formulator.datalake.workspace import get_user_home
        _set_connector_enabled_or_raise(get_user_home(identity), source._source_id, False)
        source._loaders.pop(identity, None)
        if _loader_auth_mode(source._loader_class) != "none":
            source._vault_delete(identity)
        try:
            from data_formulator.auth.token_store import TokenStore
            TokenStore().clear_service_token(source._source_id)
        except Exception as exc:
            logger.debug("TokenStore disconnect cleanup failed for %s: %s",
                         source._source_id, type(exc).__name__)
        # catalog_cache is intentionally preserved on disconnect so that
        # Agent search can still use cached metadata for offline discovery.
        # Only delete-connector deletes the cache.
        return json_ok(None)
    except AppError:
        raise
    except Exception as e:
        classify_and_raise_connector_error(e, operation="disconnect")


@connectors_bp.route("/api/connectors/get-status", methods=["POST"])
def connector_get_status():
    """Check connection status (no side effects — no auto-reconnect)."""
    data = request.get_json() or {}
    source = _resolve_connector(data)

    identity = source._get_identity()
    from data_formulator.datalake.connector_preferences import connector_is_enabled
    from data_formulator.datalake.workspace import get_user_home

    if _loader_auth_mode(source._loader_class) == "none":
        enabled = connector_is_enabled(get_user_home(identity), source._source_id)
        if not enabled:
            return json_ok({"connected": False, "persisted": False})
        loader = source._loader_class()
        return json_ok({
            "connected": True,
            "persisted": False,
            "params": loader.get_safe_params(),
            "hierarchy": _hierarchy_dicts(loader.catalog_hierarchy()),
            "effective_hierarchy": _hierarchy_dicts(loader.effective_hierarchy()),
            "pinned_scope": loader.pinned_scope(),
        })

    identity = source._get_identity()
    loader = source._get_loader(identity)
    if loader is None:
        has_stored = source.has_stored_credentials(identity)
        sso_available = False
        try:
            from data_formulator.auth.identity import get_sso_token
            from data_formulator.auth.token_store import TokenStore
            auth_mode = _loader_auth_mode(source._loader_class)
            sso_available = (
                auth_mode in ("token", "sso_exchange", "delegated")
                and not TokenStore().is_sso_reconnect_blocked(source._source_id)
                and get_sso_token() is not None
            )
        except Exception as e:
            logger.debug("SSO availability check failed", exc_info=e)
        return json_ok({
            "connected": False,
            "has_stored_credentials": has_stored,
            "sso_available": sso_available,
            "params_form": source.get_frontend_config()["params_form"],
        })
    try:
        alive = loader.test_connection()
        error_info = None
    except Exception as e:
        logger.warning("Connection test failed for connector", exc_info=e)
        alive = False
        error_info = classify_connector_error(e, operation="status")
    if not alive:
        source._loaders.pop(identity, None)
        result = {
            "connected": False,
            "has_stored_credentials": source.has_stored_credentials(identity),
            "params_form": source.get_frontend_config()["params_form"],
        }
        if error_info is not None:
            result["connection_error"] = error_info.to_error_dict()
        return json_ok(result)
    return json_ok({
        "connected": True,
        "persisted": source._get_vault() is not None,
        "params": loader.get_safe_params(),
        "hierarchy": _hierarchy_dicts(loader.catalog_hierarchy()),
        "effective_hierarchy": _hierarchy_dicts(loader.effective_hierarchy()),
        "pinned_scope": loader.pinned_scope(),
    })


@connectors_bp.route("/api/connectors/get-catalog", methods=["POST"])
def connector_get_catalog():
    """Browse a catalog node (merged ls + metadata)."""
    data = request.get_json() or {}
    source = _resolve_connector(data)

    try:
        loader = source._require_loader()
        path = data.get("path", [])
        name_filter = data.get("filter")
        limit, offset = _catalog_pagination_args(data)

        if limit is None:
            nodes = loader.ls(path=path, filter=name_filter)
            has_more = False
            next_offset = None
        else:
            page_size = limit + 1
            if "limit" in inspect.signature(loader.ls).parameters:
                raw_nodes = loader.ls(path=path, filter=name_filter, limit=page_size, offset=offset)
                nodes = raw_nodes[:limit]
                has_more = len(raw_nodes) > limit
            else:
                raw_nodes = loader.ls(path=path, filter=name_filter)
                nodes = raw_nodes[offset:offset + limit]
                has_more = len(raw_nodes) > offset + limit
            next_offset = offset + limit if has_more else None
        result: dict[str, Any] = {
            "hierarchy": _hierarchy_dicts(loader.catalog_hierarchy()),
            "effective_hierarchy": _hierarchy_dicts(loader.effective_hierarchy()),
            "path": path,
            "nodes": [_node_to_dict(n) for n in nodes],
            "has_more": has_more,
            "next_offset": next_offset,
        }
        if path:
            # Cache-first metadata. Columns, description, row_count and size are
            # all collected in bulk at sync time and live in the catalog cache,
            # so serve them from there instead of re-fetching per table (a live
            # per-table fetch can cost several round-trips — e.g. Kusto's
            # `.show table details` extent scan). We only fall back to a lean
            # live fetch to fill a *missing structural gap* (columns absent,
            # e.g. cluster-wide browse that skipped per-database schema), and
            # never let that clobber cached stats/description.
            metadata: dict[str, Any] = {}
            try:
                from data_formulator.datalake.workspace import get_user_home
                from data_formulator.datalake.catalog_cache import load_catalog
                identity = source._get_identity()
                user_home = get_user_home(identity)
                catalog = load_catalog(user_home, source._source_id) or []
                for entry in catalog:
                    if entry.get("path") == path:
                        metadata = dict(entry.get("metadata") or {})
                        break
            except Exception as e:
                logger.debug("Catalog cache lookup failed for path %s", path, exc_info=e)

            if not metadata.get("columns"):
                try:
                    live = loader.get_metadata(path)
                    for key, value in (live or {}).items():
                        if value is not None and not metadata.get(key):
                            metadata[key] = value
                except Exception as e:
                    logger.debug("Metadata gap-fill failed for path %s", path, exc_info=e)

            if metadata:
                result["metadata"] = metadata
        return json_ok(result)
    except AppError:
        raise
    except Exception as e:
        classify_and_raise_connector_error(e, operation="catalog")


@connectors_bp.route("/api/connectors/get-catalog-tree", methods=["POST"])
def connector_get_catalog_tree():
    """Build nested tree from cache, falling back to live lightweight listing."""
    data = request.get_json() or {}
    source = _resolve_connector(data)
    # Key progress by the same id the frontend polls with.
    progress_key = data.get("connector_id") or source._source_id

    try:
        if data.get("background"):
            from data_formulator.datalake.catalog_refresh import catalog_discovery_status, start_catalog_discovery
            from data_formulator.datalake.catalog_cache import _load_catalog_raw
            from data_formulator.datalake.workspace import get_user_home

            user_home = get_user_home(source._get_identity())
            discovery = catalog_discovery_status(user_home, source._source_id)
            raw = _load_catalog_raw(user_home, source._source_id)
            if discovery["status"] == "running":
                return json_ok({"discovery": discovery})
            if discovery["status"] in ("failed", "interrupted") and not data.get("retry"):
                return json_ok({"discovery": discovery})
            loader = source._require_loader()
            if raw is None or (
                not data.get("poll") and (
                    data.get("refresh")
                    or _relists_on_open(loader)
                    or discovery["status"] in ("failed", "interrupted")
                )
            ):
                discovery = start_catalog_discovery(user_home, source._source_id, loader)
                return json_ok({"discovery": discovery})
            flat_tables = _filter_catalog_tables(raw.get("tables", []), data.get("filter"))
            flat_tables = _merged_catalog_tables(user_home, source._source_id, flat_tables)
            return json_ok({
                "discovery": {"status": "complete"},
                "hierarchy": _hierarchy_dicts(loader.catalog_hierarchy()),
                "effective_hierarchy": _hierarchy_dicts(loader.effective_hierarchy()),
                "tree": _catalog_tree_payload(loader, flat_tables),
            })

        loader = source._require_loader()
        name_filter = data.get("filter")

        from data_formulator.datalake.workspace import get_user_home
        from data_formulator.datalake.catalog_cache import _load_catalog_raw, save_catalog

        identity = source._get_identity()
        user_home = get_user_home(identity)
        raw = _load_catalog_raw(user_home, source._source_id)

        # Local folders and built-in samples: always re-list. Listing is cheap
        # and the on-disk snapshot otherwise goes stale (e.g. new files added
        # after connect are invisible to agent search).
        relist = _relists_on_open(loader)

        if raw and raw.get("tables") and not relist:
            flat_tables = _filter_catalog_tables(raw.get("tables", []), name_filter)
            flat_tables = _merged_catalog_tables(user_home, source._source_id, flat_tables)
        else:
            # Attach a progress sink so slow live listings (e.g. Kusto
            # enumerating databases) can report which source they're querying.
            loader.progress_callback = (
                lambda msg: _set_catalog_progress(progress_key, msg))
            try:
                flat_tables = loader.list_tables(table_filter=name_filter)
            finally:
                loader.progress_callback = None
            loader.ensure_table_keys(flat_tables)
            flat_tables = _merged_catalog_tables(user_home, source._source_id, flat_tables)
            if relist and not name_filter:
                # Persist the fresh listing so agent search stays in sync.
                try:
                    save_catalog(
                        user_home, source._source_id, flat_tables,
                        mode="replace",
                        refresh_kind="listing",
                    )
                except Exception:
                    logger.debug(
                        "Failed to refresh re-listed catalog cache for '%s'",
                        source._source_id, exc_info=True,
                    )

        tree = _catalog_tree_payload(loader, flat_tables)

        return json_ok({
            "hierarchy": _hierarchy_dicts(loader.catalog_hierarchy()),
            "effective_hierarchy": _hierarchy_dicts(loader.effective_hierarchy()),
            "tree": tree,
        })
    except AppError:
        raise
    except Exception as e:
        classify_and_raise_connector_error(e, operation="catalog")
    finally:
        _clear_catalog_progress(progress_key)


@connectors_bp.route("/api/connectors/get-catalog-progress", methods=["POST"])
def connector_get_catalog_progress():
    """Return the latest catalog-listing progress message for a connector.

    Polled by the frontend while a live ``get-catalog-tree`` request is in
    flight so it can show which database/source is being queried alongside the
    spinner. Returns an empty message when nothing is in progress.
    """
    data = request.get_json() or {}
    connector_id = data.get("connector_id")
    entry = _get_catalog_progress(connector_id) if connector_id else None
    return json_ok({"message": (entry or {}).get("message", "")})



@connectors_bp.route("/api/connectors/get-cached-catalog-tree", methods=["POST"])
def connector_get_cached_catalog_tree():
    """Return the catalog tree from the **disk cache** without querying the source.

    Used by the frontend when expanding a connector after page reload.
    Falls back to ``status: "miss"`` when no cache exists so the frontend
    can decide whether to trigger a live sync.

    Response (hit)::

        {"status": "ok", "tree": [...], "hierarchy": [...],
         "effective_hierarchy": [...], "synced_at": "..."}

    Response (miss)::

        {"status": "miss"}
    """
    from data_formulator.datalake.catalog_cache import _load_catalog_raw

    data = request.get_json() or {}
    source = _resolve_connector(data)

    try:
        from data_formulator.datalake.workspace import get_user_home

        identity = source._get_identity()
        user_home = get_user_home(identity)
        raw = _load_catalog_raw(user_home, source._source_id)

        if raw is None:
            return json_ok({"cache_hit": False})

        flat_tables = raw.get("tables", [])
        if not flat_tables:
            return json_ok({"cache_hit": False})

        loader = source._require_loader()
        flat_tables = _merged_catalog_tables(user_home, source._source_id, flat_tables)
        tree = _catalog_tree_payload(loader, flat_tables)

        return json_ok({
            "cache_hit": True,
            "hierarchy": _hierarchy_dicts(loader.catalog_hierarchy()),
            "effective_hierarchy": _hierarchy_dicts(loader.effective_hierarchy()),
            "tree": tree,
            "synced_at": raw.get("synced_at"),
        })
    except AppError:
        raise
    except Exception as e:
        logger.debug("get-cached-catalog-tree failed for '%s'", source._source_id, exc_info=True)
        return json_ok({
            "cache_hit": False,
            "warning": classify_connector_error(e, operation="cache").to_error_dict(),
        })


@connectors_bp.route("/api/connectors/sync-catalog-metadata", methods=["POST"])
def connector_sync_catalog_metadata():
    """Full metadata sync — enriched catalog for agent search and tree display.

    Calls ``loader.sync_catalog_metadata()`` which returns all tables with
    as-complete-as-possible column info, writes the result to
    ``catalog_cache``, and returns the full tree for the frontend to render.

    Response::

        {
            "status": "ok",
            "tree": [...],
            "sync_summary": {"synced": N, "partial": N, "failed": N, "total": N}
        }
    """
    from data_formulator.errors import AppError, ErrorCode

    data = request.get_json() or {}
    source = _resolve_connector(data)

    try:
        loader = source._require_loader()
        name_filter = data.get("filter")

        try:
            flat_tables = loader.sync_catalog_metadata(table_filter=name_filter)
        except TimeoutError:
            raise AppError(
                ErrorCode.CATALOG_SYNC_TIMEOUT,
                "Catalog metadata sync timed out",
                retry=True,
            )

        # Compute sync summary from per-table source_metadata_status
        summary = {"synced": 0, "partial": 0, "failed": 0, "total": len(flat_tables)}
        for t in flat_tables:
            status = (t.get("metadata") or {}).get("source_metadata_status", "")
            if status == "synced":
                summary["synced"] += 1
            elif status == "partial":
                summary["partial"] += 1
            elif status == "unavailable":
                summary["failed"] += 1

        merged_tables = flat_tables

        # Persist to catalog_cache for agent search
        try:
            from data_formulator.datalake.catalog_cache import save_catalog
            from data_formulator.datalake.workspace import get_user_home
            identity = source._get_identity()
            user_home = get_user_home(identity)
            save_catalog(user_home, source._source_id, flat_tables)
            merged_tables = _merged_catalog_tables(user_home, source._source_id, flat_tables)
        except Exception:
            logger.debug(
                "Failed to save catalog cache for '%s'", source._source_id,
                exc_info=True,
            )

        tree = _catalog_tree_payload(loader, merged_tables)

        is_partial = summary["failed"] > 0 or summary["partial"] > 0
        if is_partial:
            msg = "Catalog sync partially completed — some metadata may be missing"
            msg_code = "catalog.syncPartial"
        else:
            msg = "Catalog sync complete"
            msg_code = "catalog.syncComplete"

        return json_ok({
            "message": msg,
            "message_code": msg_code,
            "message_params": {
                "synced": summary["synced"],
                "failed": summary["failed"],
                "total": summary["total"],
            },
            "hierarchy": _hierarchy_dicts(loader.catalog_hierarchy()),
            "effective_hierarchy": _hierarchy_dicts(loader.effective_hierarchy()),
            "tree": tree,
            "sync_summary": summary,
        })
    except AppError:
        raise
    except Exception as e:
        classify_and_raise_connector_error(e, operation="catalog")


@connectors_bp.route("/api/connectors/search-catalog", methods=["POST"])
def connector_search_catalog():
    """Search a connected connector's catalog without reconnecting."""
    data = request.get_json() or {}
    source = _resolve_connector(data)

    try:
        loader = source._require_loader()
        query = str(data.get("query") or "").strip()
        try:
            limit = int(data.get("limit") or 100)
        except (TypeError, ValueError):
            limit = 100
        limit = min(max(limit, 1), _MAX_CATALOG_PAGE_SIZE)

        result = loader.search_catalog(query=query, limit=limit)
        return json_ok({
            "connector_id": source._source_id,
            "query": query,
            "tree": result.get("tree", []),
            "truncated": bool(result.get("truncated", False)),
        })
    except AppError:
        raise
    except Exception as e:
        classify_and_raise_connector_error(e, operation="catalog")


@connectors_bp.route("/api/connectors/import-file", methods=["POST"])
@connectors_bp.route("/api/connectors/preview-file", methods=["POST"])
def connector_import_file():
    data = request.get_json() or {}
    source = _resolve_connector(data)
    try:
        from pathlib import Path
        from data_formulator.data_loader.local_folder_data_loader import LocalFolderDataLoader
        from data_formulator.auth.identity import get_identity_id
        from data_formulator.workspace_factory import get_workspace
        from data_formulator.routes.workspace_files import _serialize

        loader = source._require_loader()
        if not isinstance(loader, LocalFolderDataLoader):
            raise AppError(ErrorCode.INVALID_REQUEST, "This connector does not support file imports")
        source_path = data.get("source_path")
        if not isinstance(source_path, str) or not source_path:
            raise AppError(ErrorCode.INVALID_REQUEST, "source_path is required")
        if request.path.endswith("/preview-file"):
            import io
            import mimetypes
            from flask import send_file
            from data_formulator.datalake.workspace_file_content import MAX_FILE_BYTES

            content = loader.read_file(source_path, max_bytes=MAX_FILE_BYTES)
            return send_file(io.BytesIO(content), as_attachment=True,
                             download_name=Path(source_path).name,
                             mimetype=mimetypes.guess_type(source_path)[0] or "application/octet-stream")
        workspace = get_workspace(get_identity_id())
        content = loader.read_file(source_path)
        workspace_file = workspace.save_workspace_file(content, Path(source_path).name)
        return json_ok(_serialize(workspace_file))
    except AppError:
        raise
    except Exception as exc:
        classify_and_raise_connector_error(exc, operation="import")


@connectors_bp.route("/api/connectors/import-data", methods=["POST"])
def connector_import_data():
    data = request.get_json() or {}
    source = _resolve_connector(data)
    source_id = ""

    try:
        loader = source._require_loader()

        raw_source = data.get("source_table")
        if not raw_source:
            raise AppError(ErrorCode.INVALID_REQUEST, "source_table is required")

        source_id, source_name = _parse_source_table(raw_source)
        table_name = data.get("table_name") or source_name
        import_options = data.get("import_options", {})

        from data_formulator.auth.identity import get_identity_id
        from data_formulator.workspace_factory import get_workspace
        from data_formulator.datalake.parquet_utils import sanitize_table_name

        workspace = get_workspace(get_identity_id())

        safe_name = sanitize_table_name(table_name)

        if data.get("full_copy") is True:
            from data_formulator.data_loader.external_data_loader import MAX_IMPORT_ROWS

            count_table = loader.query_data_as_arrow(
                source_id, {"aggregates": [{"op": "count", "as": "total_rows"}]}, 1,
            )
            expected_rows = count_table.column("total_rows")[0].as_py()
            if not isinstance(expected_rows, int) or expected_rows < 0:
                raise AppError(ErrorCode.INVALID_REQUEST, "Could not verify the source row count")
            if expected_rows > MAX_IMPORT_ROWS:
                raise AppError(ErrorCode.INVALID_REQUEST,
                               f"Workspace copies are limited to {MAX_IMPORT_ROWS:,} rows. Keep this source virtual or import a filtered table.")
            arrow_table = loader.query_data_as_arrow(source_id, {}, expected_rows + 1)
            if arrow_table.num_rows != expected_rows:
                raise AppError(ErrorCode.INVALID_REQUEST,
                               "The source changed or returned incomplete data. No workspace copy was saved; please retry.")
            meta = workspace.write_parquet_from_arrow(
                table=arrow_table, table_name=f"{safe_name}_copy_{uuid4().hex[:12]}",
            )
            return json_ok({"table_name": meta.name, "row_count": meta.row_count, "refreshable": False})

        meta = loader.ingest_to_workspace(
            workspace=workspace,
            table_name=safe_name,
            source_table=source_id,
            import_options=import_options or None,
            source_metadata=_cached_source_metadata(source, source_id),
        )
        _record_table_read(source, source_id)
        return json_ok({
            "table_name": meta.name,
            "row_count": meta.row_count,
            "refreshable": True,
        })
    except AppError:
        raise
    except Exception as e:
        _record_table_read(source, source_id, e, operation="import")


@connectors_bp.route("/api/connectors/refresh-data", methods=["POST"])
def connector_refresh_data():
    data = request.get_json() or {}
    source = _resolve_connector(data)
    meta = None

    try:
        loader = source._require_loader()
        table_name = data.get("table_name")
        if not table_name:
            raise AppError(ErrorCode.INVALID_REQUEST, "table_name is required")

        from data_formulator.auth.identity import get_identity_id
        from data_formulator.workspace_factory import get_workspace

        workspace = get_workspace(get_identity_id())
        meta = workspace.get_table_metadata(table_name)
        if meta is None or not meta.source_table:
            raise AppError(ErrorCode.INVALID_REQUEST, f"No refreshable source for '{table_name}'")

        structured_query = (meta.import_options or {}).get("structured_query")
        if structured_query is not None:
            from data_formulator.data_operations import LoadQuery
            from data_formulator.data_operations.executor import execute_aggregate_query
            arrow_table = execute_aggregate_query(loader, meta.source_table, LoadQuery.from_dict(structured_query))
        else:
            arrow_table = loader.fetch_data_as_arrow(
                source_table=meta.source_table,
                import_options=meta.import_options,
            )
        new_meta, data_changed = workspace.refresh_parquet_from_arrow(table_name, arrow_table)

        # Best-effort: refresh source metadata (table/column descriptions).
        try:
            from data_formulator.data_loader.external_data_loader import _merge_source_metadata
            source_meta = {} if structured_query is not None else (
                _cached_source_metadata(source, meta.source_table) or loader.get_column_types(meta.source_table)
            )
            if source_meta:
                _merge_source_metadata(new_meta, source_meta)
                workspace.add_table_metadata(new_meta)
        except Exception:
            pass  # keep existing descriptions if refresh fails
        _record_table_read(source, meta.source_table)

        return json_ok({
            "table_name": table_name,
            "row_count": new_meta.row_count,
            "data_changed": data_changed,
        })
    except AppError:
        raise
    except Exception as e:
        synced = getattr(meta, "last_synced", None)
        _record_table_read(
            source, getattr(meta, "source_table", "") or "", e, operation="refresh",
            kept_copy="The loaded copy is kept" + (f" as of {synced:%Y-%m-%d %H:%M} UTC." if synced else "."),
        )


@connectors_bp.route("/api/connectors/preview-data", methods=["POST"])
def connector_preview_data():
    request_id = getattr(g, "request_id", None) or str(uuid4())
    started_at = time.monotonic()
    logger.info("[ConnectorPreview] start request_id=%s", request_id)
    source = None
    try:
        data = request.get_json() or {}
        source = _resolve_connector(data)
        loader = source._require_loader()
        raw_source = data.get("source_table")
        if not raw_source:
            raise AppError(ErrorCode.INVALID_REQUEST, "source_table is required")

        source_id, _source_name = _parse_source_table(raw_source)

        import_options = data.get("import_options", {})
        if not import_options:
            size = data.get("limit", 10)
            import_options = {"size": size}

        preview = loader.preview_data(
            source_table=source_id,
            import_options=import_options,
        )
        rows = preview["rows"]
        columns = preview["columns"]

        # Preview returns *content only*. Source-level column types and
        # descriptions are metadata: fetching them live here (via
        # get_column_types → get_metadata) costs several extra round-trips to
        # the source per preview (e.g. Kusto runs `.show table schema`,
        # `.show table details`, and a redundant sample). The frontend
        # already holds this metadata in the catalog and merges it into the
        # preview columns, so we keep this path lean and just return data.

        result = {"status": "success", **preview}
        if loader.query_model(source_id) == "semantic":
            result["query_model"] = "semantic"
            # The preview samples a few fields; the agents need the model's full field list.
            try:
                model = loader.get_metadata([source_id])
                result["semantic_fields"] = model.get("columns") or []
                result["relationships"] = model.get("relationships") or []
            except Exception:
                logger.debug("semantic field lookup failed", exc_info=True)
        cluster = getattr(loader, "kusto_cluster", None)
        database = getattr(loader, "kusto_database", None)
        if isinstance(cluster, str) and cluster:
            from urllib.parse import urlsplit

            address = urlsplit(cluster if "://" in cluster else f"https://{cluster}")
            if address.scheme in {"http", "https"} and address.hostname:
                result["source_location"] = {
                    "address": f"{address.scheme}://{address.hostname}" + (f":{address.port}" if address.port else ""),
                    "database": database if isinstance(database, str) else "",
                }
        response = json_ok(result)
        logger.info(
            "[ConnectorPreview] success request_id=%s duration_s=%.3f rows=%d columns=%d",
            request_id, time.monotonic() - started_at, len(rows), len(columns),
        )
        return response
    except AppError as error:
        logger.warning(
            "[ConnectorPreview] failure request_id=%s duration_s=%.3f error_code=%s",
            request_id, time.monotonic() - started_at, error.code,
        )
        raise
    except Exception as e:
        logger.warning(
            "[ConnectorPreview] failure request_id=%s duration_s=%.3f error_type=%s",
            request_id, time.monotonic() - started_at, type(e).__name__,
        )
        raw_source = (request.get_json(silent=True) or {}).get("source_table")
        if source is None:
            classify_and_raise_connector_error(e, operation="preview")
        _record_table_read(source, _parse_source_table(raw_source)[0] if raw_source else "", e, operation="preview")


@connectors_bp.route("/api/connectors/column-values", methods=["POST"])
def connector_column_values():
    """Return distinct values for a dataset column (smart filter support)."""
    data = request.get_json() or {}
    source = _resolve_connector(data)

    try:
        loader = source._require_loader()
        raw_source = data.get("source_table")
        if not raw_source:
            raise AppError(ErrorCode.INVALID_REQUEST, "source_table is required")
        source_id, _source_name = _parse_source_table(raw_source)

        column_name = (data.get("column_name") or "").strip()
        if not column_name:
            raise AppError(ErrorCode.INVALID_REQUEST, "column_name is required")

        keyword = (data.get("keyword") or "").strip()
        limit = int(data.get("limit", 50))
        offset = int(data.get("offset", 0))

        result = loader.get_column_values(
            source_table=source_id,
            column_name=column_name,
            keyword=keyword,
            limit=limit,
            offset=offset,
        )
        return json_ok(result)
    except AppError:
        raise
    except Exception as e:
        classify_and_raise_connector_error(e, operation="column_values")


@connectors_bp.route("/api/connectors/import-group", methods=["POST"])
def connector_import_group():
    """Import all tables from a table_group with shared filters."""
    data = request.get_json() or {}
    source = _resolve_connector(data)

    try:
        loader = source._require_loader()

        tables = data.get("tables")
        if not tables or not isinstance(tables, list):
            raise AppError(ErrorCode.INVALID_REQUEST, "tables list is required")

        row_limit = data.get("row_limit", -1)
        source_filters = data.get("source_filters", [])
        group_name = data.get("group_name", "")

        from data_formulator.auth.identity import get_identity_id
        from data_formulator.workspace_factory import get_workspace
        from data_formulator.datalake.parquet_utils import sanitize_table_name

        workspace = get_workspace(get_identity_id())
        results = []

        for table_entry in tables:
            ds_id = table_entry.get("dataset_id")
            ds_name = table_entry.get("name", f"dataset_{ds_id}")
            if not ds_id:
                continue

            table_filters = [
                f for f in source_filters
                if not f.get("applies_to") or ds_id in f.get("applies_to", [])
            ]

            import_options: dict = {}
            if row_limit > 0:
                import_options["size"] = row_limit
            if table_filters:
                import_options["source_filters"] = table_filters

            source_table = str(ds_id)
            table_name = f"{group_name} / {ds_name}" if group_name else ds_name
            safe_name = sanitize_table_name(table_name)

            try:
                meta = loader.ingest_to_workspace(
                    workspace=workspace,
                    table_name=safe_name,
                    source_table=source_table,
                    import_options=import_options or None,
                    source_metadata=_cached_source_metadata(source, source_table),
                )
                results.append({
                    "status": "success",
                    "dataset_id": ds_id,
                    "table_name": meta.name,
                    "row_count": meta.row_count,
                })
            except Exception as e:
                logger.warning("import-group: failed to load dataset %s: %s", ds_id, type(e).__name__)
                error_info = classify_connector_error(e, operation="import")
                results.append({
                    "status": "error",
                    "dataset_id": ds_id,
                    "table_name": ds_name,
                    "message": error_info.message,
                    "error": error_info.to_error_dict(),
                })

        return json_ok({"results": results})
    except AppError:
        raise
    except Exception as e:
        classify_and_raise_connector_error(e, operation="import")



# ---------------------------------------------------------------------------
# Configuration loading — connectors.yaml (admin + user)
# ---------------------------------------------------------------------------

@dataclasses.dataclass
class SourceSpec:
    """A single connector entry from config (YAML or env vars)."""
    source_id: str
    loader_type: str          # registry key in DATA_LOADERS (e.g. "mysql")
    display_name: str
    default_params: dict[str, Any] = dataclasses.field(default_factory=dict)
    icon: str = ""
    auto_connect: bool = False
    source: str = "admin"     # "admin" or "user"


def _resolve_env_refs(params: dict[str, Any]) -> dict[str, Any]:
    """Resolve ``${ENV_VAR}`` references in param values."""
    import os
    resolved = {}
    for k, v in params.items():
        if isinstance(v, str) and v.startswith("${") and v.endswith("}"):
            env_name = v[2:-1]
            resolved[k] = os.environ.get(env_name, "")
        else:
            resolved[k] = v
    return resolved


def _get_df_home() -> Path:
    """Return DATA_FORMULATOR_HOME as a Path."""
    from data_formulator.datalake.workspace import get_data_formulator_home
    return get_data_formulator_home()


def _load_connectors_yaml(path: "Path") -> list[dict]:
    """Load a connectors.yaml file and return the list of connector entries."""
    if not path.is_file():
        return []
    try:
        import yaml
        with open(path, encoding="utf-8") as f:
            data = yaml.safe_load(f) or {}
        entries = data.get("connectors", [])
        if not isinstance(entries, list):
            logger.warning("connectors.yaml at %s: 'connectors' must be a list", path)
            return []
        logger.info("Loaded %d connector(s) from %s", len(entries), path)
        return entries
    except Exception as e:
        logger.warning("Failed to parse %s: %s", path, e)
        return []



def _load_admin_specs() -> list[SourceSpec]:
    """Load admin connectors from DATA_FORMULATOR_HOME/connectors.yaml + env vars."""
    import os

    specs: list[SourceSpec] = []

    # 1. Env vars (DF_SOURCES__<id>__<key>=<value>) — highest priority
    prefix = "DF_SOURCES__"
    raw: dict[str, dict[str, str]] = {}
    for env_key, env_val in os.environ.items():
        # Windows env vars are case-insensitive; normalise for consistent IDs.
        if not env_key.upper().startswith(prefix):
            continue
        rest = env_key[len(prefix):]
        parts = rest.split("__", 1)
        if len(parts) != 2:
            continue
        instance_id, field = parts[0].lower(), parts[1].lower()
        raw.setdefault(instance_id, {})[field] = env_val

    for instance_id, fields in raw.items():
        loader_type = fields.pop("type", "")
        if not loader_type:
            logger.warning("DF_SOURCES__%s has no 'type' field, skipping", instance_id)
            continue
        name = fields.pop("name", loader_type.replace("_", " ").title())
        icon = fields.pop("icon", "")
        auto_connect = fields.pop("auto_connect", "").strip().lower() in ("1", "true", "yes", "on")
        params: dict[str, str] = {}
        other: dict[str, str] = {}
        for k, v in fields.items():
            if k.startswith("params__"):
                params[k[len("params__"):]] = v
            else:
                other[k] = v
        params.update(other)
        specs.append(SourceSpec(
            source_id=instance_id,
            loader_type=loader_type,
            display_name=name,
            default_params=params,
            icon=icon,
            auto_connect=auto_connect,
            source="admin",
        ))

    env_ids = {s.source_id for s in specs}

    # 1b. PLG_SUPERSET_URL shortcut — auto-register Superset when set
    superset_url = os.environ.get("PLG_SUPERSET_URL", "").strip()
    if superset_url and "superset" not in env_ids:
        specs.append(SourceSpec(
            source_id="superset",
            loader_type="superset",
            display_name="Superset",
            default_params={"url": superset_url.rstrip("/")},
            icon="superset",
            source="admin",
        ))
        env_ids.add("superset")

    # 2. connectors.yaml in DATA_FORMULATOR_HOME
    try:
        admin_path = _get_df_home() / "connectors.yaml"
    except Exception as e:
        logger.debug("Could not resolve DATA_FORMULATOR_HOME", exc_info=e)
        admin_path = Path("__nonexistent__")

    for i, entry in enumerate(_load_connectors_yaml(admin_path)):
        loader_type = entry.get("type", "")
        if not loader_type:
            continue
        sid = entry.get("id") or (f"{loader_type}_{i}" if i > 0 else loader_type)
        if sid in env_ids:
            continue  # env var overrides
        specs.append(SourceSpec(
            source_id=sid,
            loader_type=loader_type,
            display_name=entry.get("name", loader_type.replace("_", " ").title()),
            default_params=_resolve_env_refs(entry.get("params", {})),
            icon=entry.get("icon", ""),
            auto_connect=entry.get("auto_connect", False),
            source="admin",
        ))

    return specs


def _load_user_specs(identity: str) -> list[SourceSpec]:
    """Load user connectors from ``connectors/`` directory."""
    try:
        cdir = _connectors_dir(identity)
    except Exception as e:
        logger.debug("Could not resolve connectors dir for %s", identity[:16], exc_info=e)
        return []

    # Hosted deployments keep the durable copy in the workspace backend;
    # hydrate before the read (no-op for local storage).
    from data_formulator.datalake.user_home_sync import ensure_user_home_hydrated

    ensure_user_home_hydrated(cdir.parent)

    specs: list[SourceSpec] = []
    if cdir.is_dir():
        for json_file in sorted(cdir.glob("*.json")):
            try:
                with open(json_file, "r", encoding="utf-8") as f:
                    entry = _json.load(f)
                specs.append(SourceSpec(
                    source_id=entry["source_id"],
                    loader_type=entry["loader_type"],
                    display_name=entry.get("display_name", ""),
                    default_params=_resolve_env_refs(entry.get("default_params", {})),
                    icon=entry.get("icon", ""),
                    source="user",
                ))
            except Exception as e:
                logger.warning("Failed to read connector spec %s: %s", json_file, e)

    return specs


# Track which connector IDs came from admin config (immutable by users).
_ADMIN_CONNECTOR_IDS: set[str] = set()


def _sync_installation_connectors():
    from data_formulator.configuration import connection_definitions, read_configuration
    overrides = read_configuration()['overrides']
    references = overrides.get('connections', {}).get('connectors', {})
    for identifier in list(_ADMIN_CONNECTOR_IDS):
        if identifier.startswith('installation-') and identifier not in references:
            DATA_CONNECTORS.pop(identifier, None)
            _ADMIN_CONNECTOR_IDS.discard(identifier)
    if all(getattr(DATA_CONNECTORS.get(identifier), '_installation_reference', None) == reference
           for identifier, reference in references.items()):
        return
    from data_formulator.data_loader import DATA_LOADERS
    for identifier, definition in connection_definitions('connectors', overrides).items():
        if getattr(DATA_CONNECTORS.get(identifier), '_installation_reference', None) == references[identifier]:
            continue
        connector = DataConnector.from_loader(DATA_LOADERS[definition['type']], identifier,
                                              display_name=definition['display_name'], default_params=definition['params'],
                                              icon=definition['type'])
        connector._installation_reference = references[identifier]
        DATA_CONNECTORS[identifier] = connector
        _ADMIN_CONNECTOR_IDS.add(identifier)

# Spaces' data folders (spaces.space_folder_sources), by connector id: the space each belongs to.
_SPACE_FOLDER_CONNECTORS: dict[str, str] = {}


def _sync_space_folder_connectors() -> None:
    """Register the current request's space data folders as admin connectors: read-only local folders the server
    chose, so not subject to the local-folder loader's local-mode limit, and offered only in that space."""
    from data_formulator.spaces import current_space, space_folder_sources

    space = current_space()
    if space is None:
        return
    from data_formulator.data_loader.local_folder_data_loader import LocalFolderDataLoader

    for identifier, label, path in space_folder_sources(space):
        existing = DATA_CONNECTORS.get(identifier)
        if existing is not None and existing._default_params.get("root_dir") == str(path):
            continue
        connector = DataConnector.from_loader(LocalFolderDataLoader, identifier, display_name=label,
                                              default_params={"root_dir": str(path), "recursive": True}, icon="local_folder")
        connector._auto_connect = True
        connector._space_id = space
        DATA_CONNECTORS[identifier] = connector
        _ADMIN_CONNECTOR_IDS.add(identifier)
        _SPACE_FOLDER_CONNECTORS[identifier] = space


# Track identities whose user connectors have been loaded.
_LOADED_USER_IDENTITIES: set[tuple[str | None, str]] = set()


def load_connectors(identity: str | None = None) -> None:
    """Ensure DATA_CONNECTORS contains admin + user connectors for *identity*.

    Admin connectors are loaded at startup by :func:`register_data_connectors`.
    Calling this with an identity lazily adds the user's connectors on first
    request.  Subsequent calls for the same identity are no-ops.
    """
    from data_formulator.data_loader import DATA_LOADERS
    from data_formulator.spaces import current_space

    # Each scope (the standard app, each space) has its own user connectors on disk (get_user_home).
    loaded = (current_space(), identity)
    if not identity or loaded in _LOADED_USER_IDENTITIES:
        return

    _LOADED_USER_IDENTITIES.add(loaded)

    user_specs = _load_user_specs(identity)
    for spec in user_specs:
        if spec.source_id in _ADMIN_CONNECTOR_IDS:
            continue  # admin connector takes precedence
        registry_key = _user_connector_key(identity, spec.source_id)
        if registry_key in DATA_CONNECTORS:
            continue
        loader_class = DATA_LOADERS.get(spec.loader_type)
        if not loader_class:
            continue
        source = DataConnector.from_loader(
            loader_class,
            source_id=spec.source_id,
            display_name=spec.display_name,
            default_params=spec.default_params,
            icon=spec.icon or spec.loader_type,
        )
        source._owner_space = current_space()
        DATA_CONNECTORS[registry_key] = source
        logger.info("Loaded user connector '%s' (type=%s)", spec.source_id, spec.loader_type)


# ---------------------------------------------------------------------------
# Registration
# ---------------------------------------------------------------------------

def register_admin_connectors() -> None:
    """Register the admin connectors (``connectors.yaml`` and ``DF_SOURCES__*``) not registered yet.

    Run again after plugins load, so an admin connector whose loader is a plugin is registered too: the
    first run, at import, comes before the CLI knows it is in single-user mode and may load plugins.
    """
    from data_formulator.data_loader import DATA_LOADERS, DISABLED_LOADERS

    for spec in _load_admin_specs():
        if spec.source_id in DATA_CONNECTORS:
            continue
        loader_class = DATA_LOADERS.get(spec.loader_type)
        if not loader_class:
            if spec.loader_type in DISABLED_LOADERS:
                logger.info(
                    "Source '%s' (type=%s) not available: %s",
                    spec.source_id, spec.loader_type, DISABLED_LOADERS[spec.loader_type],
                )
            else:
                logger.warning("Unknown source type '%s' for '%s'", spec.loader_type, spec.source_id)
            continue

        source = DataConnector.from_loader(
            loader_class,
            source_id=spec.source_id,
            display_name=spec.display_name,
            default_params=spec.default_params,
            icon=spec.icon or spec.loader_type,
        )
        source._auto_connect = bool(getattr(spec, "auto_connect", False))
        DATA_CONNECTORS[spec.source_id] = source
        _ADMIN_CONNECTOR_IDS.add(spec.source_id)
        logger.info(
            "Registered admin connector '%s' (type=%s%s)",
            spec.source_id,
            spec.loader_type,
            f", pinned={list(spec.default_params.keys())}" if spec.default_params else "",
        )


def register_data_connectors(app: Flask) -> None:
    """Register the global connectors blueprint + admin-provisioned connectors.

    Called from ``app.py`` during startup.

    - Registers ``connectors_bp`` with all shared routes.
    - Loads admin connectors from ``DATA_FORMULATOR_HOME/connectors.yaml``
      and ``DF_SOURCES__*`` env vars.
    - User connectors are loaded lazily on first request (need identity).
    """
    from data_formulator.data_loader import DATA_LOADERS, DISABLED_LOADERS

    # 1. Register the global management blueprint
    app.register_blueprint(connectors_bp)

    register_admin_connectors()

    for key, reason in DISABLED_LOADERS.items():
        if key not in DATA_CONNECTORS:
            logger.info("Source '%s' not available: %s", key, reason)

    # 3. Always register the built-in sample datasets connector. This is
    #    the one data source that remains available even in
    #    ``--disable_database`` mode — it has no auth, no external
    #    dependency beyond ``requests``, and gives users a zero-config
    #    way to explore Data Formulator.
    sample_loader_class = DATA_LOADERS.get("sample_datasets")
    if sample_loader_class and "sample_datasets" not in DATA_CONNECTORS:
        DATA_CONNECTORS["sample_datasets"] = DataConnector.from_loader(
            sample_loader_class,
            source_id="sample_datasets",
            display_name="Example Datasets",
            icon="dataset",
        )
        _ADMIN_CONNECTOR_IDS.add("sample_datasets")
        logger.info("Registered built-in 'sample_datasets' connector")
