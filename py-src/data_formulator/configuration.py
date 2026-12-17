from __future__ import annotations

import copy
import json
import logging
import os
import sys
import tempfile
import threading
import uuid
from pathlib import Path

from filelock import FileLock
from flask import current_app, has_app_context

logger = logging.getLogger(__name__)


LIMITS = {
    'max_display_rows': ('MAX_DISPLAY_ROWS', 10000, 1, 1000000),
    'external_table_max_rows': ('EXTERNAL_TABLE_MAX_ROWS', 1000000, 0, 1000000000),
    'external_table_max_bytes': ('EXTERNAL_TABLE_MAX_SIZE_MB', 512 * 1024 * 1024, 0, 1024 ** 4),
    'scratch_max_bytes': ('SCRATCH_MAX_SIZE_MB', 1024 * 1024 * 1024, 1048576, 1024 ** 4),
    'scratch_max_file_bytes': ('SCRATCH_MAX_FILE_SIZE_MB', 20 * 1024 * 1024, 1048576, 1024 ** 3),
}


def configuration_path() -> Path:
    args = current_app.config.get('CLI_ARGS', {}) if has_app_context() else {}
    return Path(args.get('data_dir') or os.environ.get('DATA_FORMULATOR_HOME') or Path.home() / '.data_formulator') / 'configuration.json'


class ConfigurationConflict(ValueError):
    pass


def _empty_configuration() -> dict:
    return {'version': 1, 'revision': 0, 'overrides': {}}


def _parse_configuration(text: str) -> dict:
    document = json.loads(text)
    if (not isinstance(document, dict) or document.get('version') != 1
            or type(document.get('revision')) is not int or document['revision'] < 0):
        raise ValueError('Unsupported application configuration.')
    validate_overrides(document.get('overrides'))
    return document


def _read_local_configuration() -> dict | None:
    """The configuration document on local disk, or None when there is none."""
    path = configuration_path()
    if not path.exists():
        return None
    if path.is_symlink():
        raise ValueError('Configuration cannot be a symlink.')
    return _parse_configuration(path.read_text(encoding='utf-8'))


# ── Persistent store (hosted deployments) ────────────────────────────
#
# The local configuration file lives on the container's own filesystem, so in
# a hosted deployment every redeploy or replica replacement silently wipes
# the administrator's saved settings (the user-model policy, shared models,
# connector policy). When the workspace backend is Azure Blob - the backend
# whose whole purpose is persistence across replicas - the configuration
# document lives in the same container instead, under the blob name
# 'configuration.json' (the site-wide document is not per-user or per-space,
# mirroring the single local file). Local and desktop deployments keep the
# local file and never touch the store.

_CONFIGURATION_BLOB_NAME = 'configuration.json'


class _BlobConfigurationStore:
    """Reads and writes the configuration document as one blob.

    Azure failures surface as OSError (the configuration routes already turn
    OSError into a visible error for the administrator); a write that loses
    an etag race surfaces as ConfigurationConflict, the same signal the local
    revision check produces.
    """

    def __init__(self, container_client, blob_name: str = _CONFIGURATION_BLOB_NAME):
        self._blob = container_client.get_blob_client(blob_name)

    def read(self) -> tuple[str | None, str | None]:
        """Return (document text, etag), or (None, None) when no blob exists."""
        from azure.core.exceptions import AzureError, ResourceNotFoundError

        try:
            download = self._blob.download_blob()
            return download.readall().decode('utf-8'), download.properties.etag
        except ResourceNotFoundError:
            return None, None
        except AzureError as exc:
            raise OSError(f'The persistent configuration store is unavailable: {exc}') from exc

    def write(self, text: str, etag: str | None) -> None:
        """Upload the document; *etag* (from the read it is based on) guards the write."""
        from azure.core import MatchConditions
        from azure.core.exceptions import AzureError, ResourceModifiedError

        try:
            if etag is not None:
                self._blob.upload_blob(text.encode('utf-8'), overwrite=True,
                                       etag=etag, match_condition=MatchConditions.IfNotModified)
            else:
                self._blob.upload_blob(text.encode('utf-8'), overwrite=True)
        except ResourceModifiedError as exc:
            raise ConfigurationConflict('Configuration changed. Reload before saving.') from exc
        except AzureError as exc:
            raise OSError(f'Could not save the configuration to the persistent store: {exc}') from exc


_store_lock = threading.RLock()
_blob_store: _BlobConfigurationStore | None = None
_document_cache: dict = {'store': None, 'document': None}


def _workspace_backend() -> str:
    args = current_app.config.get('CLI_ARGS', {}) if has_app_context() else {}
    return args.get('workspace_backend') or os.environ.get('WORKSPACE_BACKEND', 'local')


def _configuration_store() -> _BlobConfigurationStore | None:
    """The persistent configuration store, or None when the local file is authoritative.

    Built once per process from the same Azure container client the workspace
    factory builds for user workspaces, so the configuration shares the
    workspaces' account, container and credential.
    """
    global _blob_store
    if _workspace_backend() != 'azure_blob':
        return None
    if _blob_store is None:
        from data_formulator.workspace_factory import _build_azure_container_client

        args = current_app.config.get('CLI_ARGS', {}) if has_app_context() else {}
        _blob_store = _BlobConfigurationStore(_build_azure_container_client(args))
    return _blob_store


def _load_persistent_configuration(store: _BlobConfigurationStore) -> tuple[dict, str | None]:
    """Load the configuration from the store, migrating a local document if needed.

    Returns (document, etag). When the store holds no document yet but a local
    configuration.json exists - a deployment that saved settings before the
    store existed, or one whose replica was replaced before its first save
    under this scheme - the local document is the starting state: it is used
    as-is and seeded into the store so later replicas see it too. Seeding is
    best-effort; the loaded document is authoritative for this process either
    way, and the next save persists it.

    A store that cannot be reached raises OSError rather than silently
    falling back to defaults or to the local file: the configuration carries
    security policy, so an unreadable store must fail visibly, never open a
    policy the administrator closed (compare connection_definitions, which
    likewise refuses to proceed when protected storage is unavailable).
    """
    text, etag = store.read()
    if text is not None:
        return _parse_configuration(text), etag
    local = _read_local_configuration()
    if local is None:
        return _empty_configuration(), None
    logger.info('Adopting the local configuration as the initial persistent configuration.')
    try:
        store.write(json.dumps(local, indent=2, ensure_ascii=False, allow_nan=False), None)
    except (OSError, ConfigurationConflict) as exc:
        logger.warning('Could not seed the persistent configuration store from the local configuration: %s', exc)
    return local, None


def read_configuration() -> dict:
    store = _configuration_store()
    if store is None:
        document = _read_local_configuration()
        return document if document is not None else _empty_configuration()
    if _document_cache['store'] is store and _document_cache['document'] is not None:
        return copy.deepcopy(_document_cache['document'])
    with _store_lock:
        if _document_cache['store'] is store and _document_cache['document'] is not None:
            return copy.deepcopy(_document_cache['document'])
        document, _etag = _load_persistent_configuration(store)
        _document_cache['store'] = store
        _document_cache['document'] = document
        return copy.deepcopy(document)


def is_managed_mode() -> bool:
    args = current_app.config.get('CLI_ARGS', {}) if has_app_context() else {}
    return bool(args.get('managed') or args.get('disable_database') or any(
        os.environ.get(name, 'false').lower() == 'true' for name in ('DF_MANAGED', 'DISABLE_DATABASE')))


def user_resource_policy(name: str) -> bool:
    document = read_configuration()
    return document['overrides'].get(name, is_managed_mode() and document['revision'] == 0)


def user_connectors_locked() -> bool:
    args = current_app.config.get('CLI_ARGS', {}) if has_app_context() else {}
    return bool(args.get('disable_data_connectors') or args.get('disable_database') or any(
        os.environ.get(name, 'false').lower() == 'true' for name in ('DISABLE_DATA_CONNECTORS', 'DISABLE_DATABASE')))


def user_connectors_disabled() -> bool:
    """The deployment's policy (flags and settings), the same in the standard app and every space
    (design-docs/77): it also turns off the terminal and MCP servers."""
    return user_connectors_locked() or user_resource_policy('disable_user_connectors')


def terminal_available() -> bool:
    from data_formulator.auth.identity import is_local_mode

    return is_local_mode() and sys.platform in {'darwin', 'linux', 'win32'} and not user_connectors_disabled()


def tools_mode() -> str:
    """The approval mode the agent's local tools share (the terminal and the user's MCP servers): off, ask or auto.

    Stored as ``terminal_mode`` (and locked by ``DF_TERMINAL_MODE``), where it lived before tools were unified.
    """
    from data_formulator.auth.identity import is_local_mode

    if not is_local_mode() or user_connectors_disabled():
        return 'off'
    mode = os.environ.get('DF_TERMINAL_MODE', read_configuration()['overrides'].get('terminal_mode', 'ask'))
    return mode if mode in ('off', 'ask', 'auto') else 'off'


def terminal_enabled() -> bool:
    """The terminal's own switch in the tools settings; the shared mode still applies when it is on."""
    return read_configuration()['overrides'].get('terminal_enabled', True) is not False


def terminal_mode() -> str:
    if not terminal_available() or not terminal_enabled():
        return 'off'
    return tools_mode()


# auto picks the user's default browser on macOS (Edge, Chrome or Safari, with their sign-ins) and
# Edge elsewhere; profile drives the installed Edge with Data Formulator's own browser profile.
BROWSER_CHOICES = ('auto', 'edge', 'chrome', 'safari', 'profile')


def browser_available() -> bool:
    """The agent can use a browser on this computer: local mode on macOS or Windows (Linux through Playwright)."""
    return terminal_available()


def browser_enabled() -> bool:
    """The browser's own switch; off until the user opts in."""
    return read_configuration()['overrides'].get('browser_enabled', False) is True


def browser_choice() -> str:
    choice = read_configuration()['overrides'].get('browser_name', 'auto')
    return choice if choice in BROWSER_CHOICES else 'auto'


def browser_allowed_sites() -> list[str]:
    return list(read_configuration()['overrides'].get('browser_allowed_sites', []))


def browser_mode() -> str:
    """The browser's approval mode for the agent; off while its switch is off or its last check failed."""
    if not browser_available() or not browser_enabled():
        return 'off'
    from data_formulator.browser.service import browser_ready

    if browser_ready() is False:
        return 'off'
    return tools_mode()


def user_models_locked() -> bool:
    args = current_app.config.get('CLI_ARGS', {}) if has_app_context() else {}
    return bool(args.get('disable_custom_models') or args.get('disable_database') or any(
        os.environ.get(name, 'false').lower() == 'true' for name in ('DISABLE_CUSTOM_MODELS', 'DISABLE_DATABASE')))


def user_models_disabled() -> bool:
    # User models are open by default, in managed mode too: a fresh deployment ships
    # no shared models or credentials, so disabling user models until an administrator
    # opts out would leave the instance with no model anyone can use. Only a persisted
    # administrator choice or a deployment lock (user_models_locked) disables them.
    return user_models_locked() or read_configuration()['overrides'].get('disable_user_models', False)


def resource_enabled(section: str, identifier: str) -> bool:
    return read_configuration()['overrides'].get(section, {}).get(identifier, {}).get('enabled', True)


def validate_overrides(overrides: dict) -> None:
    if not isinstance(overrides, dict) or set(overrides) - {'models', 'connectors', 'workflows', 'default_model', 'limits', 'allowed_api_bases', 'connections', 'disable_user_connectors', 'disable_user_models', 'app_name', 'app_tagline', 'terminal_mode', 'terminal_enabled', 'sandbox',
                                                             'browser_enabled', 'browser_name', 'browser_allowed_sites', 'share_links'}:
        raise ValueError('Unknown configuration fields.')
    if 'sandbox' in overrides:
        sandbox = overrides['sandbox']
        if not isinstance(sandbox, dict) or set(sandbox) != {'filesystem'}:
            raise ValueError('Sandbox settings must contain filesystem.allowWrite.')
        filesystem = sandbox['filesystem']
        if not isinstance(filesystem, dict) or set(filesystem) != {'allowWrite'}:
            raise ValueError('Sandbox filesystem settings must contain allowWrite.')
        paths = filesystem['allowWrite']
        if (not isinstance(paths, list) or len(paths) > 64
                or any(not isinstance(path, str) or not path or len(path) > 2000 or '\0' in path
                       or not os.path.isabs(os.path.expanduser(path)) for path in paths)):
            raise ValueError('sandbox.filesystem.allowWrite must contain at most 64 absolute paths (or ~/ paths).')
        home = Path.home().resolve()
        protected = configuration_path().parent.resolve()
        for path in paths:
            resolved = Path(os.path.realpath(os.path.expanduser(path)))
            if resolved == home or resolved in home.parents or protected.is_relative_to(resolved):
                raise ValueError('Sandbox write paths cannot cover the home, filesystem root, or application configuration.')
    if 'terminal_mode' in overrides and overrides['terminal_mode'] not in ('off', 'ask', 'auto'):
        raise ValueError('Terminal mode must be off, ask, or auto.')
    if 'terminal_enabled' in overrides and not isinstance(overrides['terminal_enabled'], bool):
        raise ValueError('terminal_enabled must be true or false.')
    if 'browser_enabled' in overrides and not isinstance(overrides['browser_enabled'], bool):
        raise ValueError('browser_enabled must be true or false.')
    if 'browser_name' in overrides and overrides['browser_name'] not in BROWSER_CHOICES:
        raise ValueError(f'browser_name must be one of: {", ".join(BROWSER_CHOICES)}.')
    if 'browser_allowed_sites' in overrides:
        sites = overrides['browser_allowed_sites']
        if (not isinstance(sites, list) or len(sites) > 500
                or any(not isinstance(site, str) or not site or len(site) > 253 or site != site.strip().lower() for site in sites)):
            raise ValueError('browser_allowed_sites must list lower-case host names.')
    for name, maximum in (('app_name', 80), ('app_tagline', 300)):
        if name in overrides and (not isinstance(overrides[name], str) or len(overrides[name]) > maximum):
            raise ValueError(f'{name} must be text of at most {maximum} characters.')
    if 'disable_user_connectors' in overrides and type(overrides['disable_user_connectors']) is not bool:
        raise ValueError('Disable user connectors must be a boolean.')
    if 'disable_user_models' in overrides and type(overrides['disable_user_models']) is not bool:
        raise ValueError('Disable user models must be a boolean.')
    if 'share_links' in overrides and type(overrides['share_links']) is not bool:
        raise ValueError('Share links must be a boolean.')
    connections = overrides.get('connections', {})
    if not isinstance(connections, dict) or set(connections) - {'models', 'connectors'}:
        raise ValueError('Invalid connection collections.')
    for section, entries in connections.items():
        if not isinstance(entries, dict) or len(entries) > 100:
            raise ValueError('Invalid connections.')
        for identifier, reference in entries.items():
            import re
            credential_ref = reference.get('credential_ref') if isinstance(reference, dict) else reference
            if (not re.fullmatch(r'installation-[a-f0-9]{32}', identifier)
                    or not isinstance(credential_ref, str) or not re.fullmatch(r'[a-f0-9]{32}', credential_ref)):
                raise ValueError('Invalid installation connection reference.')
            if isinstance(reference, dict):
                definition = {key: value for key, value in reference.items() if key != 'credential_ref'}
                if public_connection_definition(section, definition) != definition:
                    raise ValueError('Connection settings cannot contain credentials or unknown fields.')
    if 'allowed_api_bases' in overrides:
        patterns = overrides['allowed_api_bases']
        if (not isinstance(patterns, list) or len(patterns) > 100
                or any(not isinstance(pattern, str) or not pattern.strip() or len(pattern) > 1000 for pattern in patterns)):
            raise ValueError('Endpoint allowlist must contain URL patterns.')
    if len(json.dumps(overrides)) > 1000000:
        raise ValueError('Configuration exceeds 1 MB.')
    if 'default_model' in overrides and (not isinstance(overrides['default_model'], str) or len(overrides['default_model']) > 256):
        raise ValueError('Invalid default model.')
    for section in ('models', 'connectors', 'workflows'):
        entries = overrides.get(section, {})
        if not isinstance(entries, dict) or len(entries) > 500:
            raise ValueError(f'Invalid {section}.')
        for identifier, entry in entries.items():
            if not isinstance(identifier, str) or not identifier or len(identifier) > 256:
                raise ValueError('Invalid resource ID.')
            allowed = {'enabled', 'display_name', 'description'} if section == 'connectors' else {'enabled', 'display_name', 'reasoning_effort'}
            if section == 'workflows':
                allowed = {'enabled', 'content', 'file'}
            if not isinstance(entry, dict) or set(entry) - allowed:
                raise ValueError(f'Unknown {section} fields; credentials are not accepted.')
            if 'enabled' in entry and type(entry['enabled']) is not bool:
                raise ValueError('Enabled must be a boolean.')
            if section == 'models' and entry.get('reasoning_effort', 'low') not in ('', 'low', 'medium', 'high'):
                raise ValueError('Thinking must be low, medium, or high.')
            for field in ('display_name', 'description'):
                if field in entry and (not isinstance(entry[field], str) or len(entry[field]) > 1000):
                    raise ValueError(f'Invalid {field}.')
            if section == 'workflows':
                from data_formulator.workflows.instances import WorkflowStore, parse_workflow
                if not identifier.startswith(('demo/', 'server/')):
                    raise ValueError('Use a demo/ or server/ workflow ID.')
                WorkflowStore.validate_name(identifier.split('/', 1)[1])
                if 'file' in entry:
                    workflow_file_path(entry['file'])
                if 'content' in entry:
                    if not isinstance(entry['content'], str):
                        raise ValueError('Workflow content must be text.')
                    parse_workflow(entry['content'])
    limits = overrides.get('limits', {})
    if not isinstance(limits, dict) or set(limits) - LIMITS.keys():
        raise ValueError('Unknown limits.')
    for name, value in limits.items():
        _, _, minimum, maximum = LIMITS[name]
        if type(value) is not int or not minimum <= value <= maximum:
            raise ValueError(f'{name} must be between {minimum} and {maximum}.')


def workflow_file_path(reference: str) -> Path:
    from data_formulator.workflows import instances
    from data_formulator.security.path_safety import ConfinedDir
    if not isinstance(reference, str):
        raise ValueError('Workflow file reference must be text.')
    if reference.startswith('builtin:'):
        filename = reference.removeprefix('builtin:')
        root = Path(instances.__file__).parent
    elif reference.startswith('workflows/'):
        filename = reference.removeprefix('workflows/')
        root = configuration_path().parent / 'workflows'
    else:
        raise ValueError('Use a workflows/ or builtin: file reference.')
    instances.WorkflowStore.validate_name(filename)
    if root.is_symlink() or (root / filename).is_symlink():
        raise ValueError('Workflow files cannot be symlinks.')
    return ConfinedDir(root, mkdir=False).resolve(filename)


def workflow_content(identifier: str, options: dict) -> str:
    from data_formulator.workflows.instances import parse_workflow
    if 'content' in options:
        content = options['content']
    else:
        reference = options.get('file')
        if reference is None and identifier.startswith('demo/'):
            reference = 'builtin:' + identifier.split('/', 1)[1]
        if reference is None:
            raise ValueError('Unknown server workflow.')
        path = workflow_file_path(reference)
        with path.open(encoding='utf-8') as stream:
            content = stream.read(48001)
    parse_workflow(content)
    return content


def _prepare_document(overrides: dict, revision: int, current: dict) -> dict:
    """Build the next configuration document from *overrides* against *current*.

    Shared by the local-file and persistent-store saves: the revision check,
    the managed-mode first-save seeding and the connection/workflow expansion
    are policy, identical wherever the document ends up living.
    """
    if type(revision) is not int or revision != current['revision']:
        raise ConfigurationConflict('Configuration changed. Reload before saving.')
    if is_managed_mode() and current['revision'] == 0:
        overrides = {'disable_user_connectors': True, **overrides}
    if 'connections' in overrides:
        from data_formulator.auth.vault import get_credential_vault
        overrides = inline_connection_settings(overrides)
        vault = get_credential_vault()
        for section, entries in overrides['connections'].items():
            for identifier, entry in entries.items():
                stored = vault.retrieve('installation:configuration', entry['credential_ref'])
                if 'definition' in stored:
                    definition = stored['definition']
                    reference = uuid.uuid4().hex
                    vault.store('installation:configuration', reference,
                                {'section': section, 'id': identifier, 'secrets': connection_secrets(section, definition)})
                    entry['credential_ref'] = reference
    if 'workflows' in overrides:
        workflows = {identifier: dict(options) for identifier, options in overrides['workflows'].items()}
        defaults = {}
        contents = {}
        for identifier, options in workflows.items():
            if identifier.startswith('demo/'):
                try:
                    defaults[identifier] = workflow_content(identifier, {})
                except FileNotFoundError:
                    if identifier not in current['overrides'].get('workflows', {}):
                        raise
                    reference = 'builtin:' + identifier.split('/', 1)[1]
                    if 'content' not in options and options.get('file', reference) == reference:
                        continue
            contents[identifier] = workflow_content(identifier, options)
        for identifier, content in contents.items():
            options = workflows[identifier]
            if identifier in defaults and content == defaults[identifier]:
                options.pop('content', None)
                options['file'] = 'builtin:' + identifier.split('/', 1)[1]
            elif 'content' in options:
                filename = f"{Path(identifier).stem[:80]}-{uuid.uuid4().hex}.yaml"
                reference = 'workflows/' + filename
                target = workflow_file_path(reference)
                target.parent.mkdir(parents=True, exist_ok=True)
                with target.open('x', encoding='utf-8') as stream:
                    stream.write(options.pop('content'))
                    stream.flush()
                    os.fsync(stream.fileno())
                options['file'] = reference
        overrides = {**overrides, 'workflows': workflows}
    document = {'version': 1, 'revision': revision + 1, 'overrides': overrides}
    return document


def save_configuration(overrides: dict, revision: int) -> dict:
    validate_overrides(overrides)
    for name, locked in (('disable_user_connectors', user_connectors_locked()),
                         ('disable_user_models', user_models_locked())):
        if locked and overrides.get(name) is False:
            raise ValueError(f'{name} is controlled by the deployment and cannot be disabled.')
    store = _configuration_store()
    if store is not None:
        return _save_configuration_persistent(store, overrides, revision)
    path = configuration_path()
    path.parent.mkdir(parents=True, exist_ok=True)
    with FileLock(str(path) + '.lock', timeout=10):
        document = _prepare_document(overrides, revision, read_configuration())
        descriptor, temporary = tempfile.mkstemp(prefix='.configuration-', dir=path.parent)
        try:
            with os.fdopen(descriptor, 'w', encoding='utf-8') as stream:
                json.dump(document, stream, indent=2, ensure_ascii=False, allow_nan=False)
                stream.flush()
                os.fsync(stream.fileno())
            os.replace(temporary, path)
        finally:
            Path(temporary).unlink(missing_ok=True)
        return document


def _save_configuration_persistent(store: _BlobConfigurationStore, overrides: dict, revision: int) -> dict:
    """Save through the persistent store; a failed write changes nothing.

    The current document is re-read from the store rather than the read cache,
    so the revision check runs against what is actually persisted, and the
    write is etag-guarded against a save from another replica landing in
    between. The document is never written to local disk as a fallback: a
    local copy would silently diverge from the store and be wiped on the next
    redeploy, recreating the defect the store exists to fix. A failed write
    raises OSError, which the configuration routes surface to the caller.
    """
    with _store_lock:
        current, etag = _load_persistent_configuration(store)
        document = _prepare_document(overrides, revision, current)
        store.write(json.dumps(document, indent=2, ensure_ascii=False, allow_nan=False), etag)
        _document_cache['store'] = store
        _document_cache['document'] = copy.deepcopy(document)
        return document


def resource_options(section: str, identifier: str) -> dict:
    return read_configuration()['overrides'].get(section, {}).get(identifier, {})


def public_connection_definition(section: str, definition: dict) -> dict:
    if section == 'models':
        allowed = {'endpoint', 'model', 'small_model', 'api_base', 'api_version', 'auth_mode', 'managed_identity_client_id'}
        if (not isinstance(definition.get('endpoint'), str) or not isinstance(definition.get('model'), str)
                or not definition['endpoint'].strip() or not definition['model'].strip()
                or any(not isinstance(value, str) for value in definition.values())):
            raise ValueError('Invalid model connection settings.')
        return {key: value for key, value in definition.items() if key in allowed}
    from data_formulator.data_loader import DATA_LOADERS
    loader = DATA_LOADERS.get(definition.get('type')) if isinstance(definition.get('type'), str) else None
    if (loader is None or not isinstance(definition.get('display_name'), str)
            or not isinstance(definition.get('params'), dict)):
        raise ValueError('Invalid connector settings.')
    public_names = {param['name'] for param in loader.list_params()
                    if not param.get('sensitive') and param.get('type') != 'password'}
    return {'type': definition['type'], 'display_name': definition['display_name'],
            'params': {key: value for key, value in definition['params'].items() if key in public_names}}


def connection_secrets(section: str, definition: dict) -> dict:
    if section == 'models':
        return {'api_key': definition['api_key']} if definition.get('api_key') else {}
    public = public_connection_definition(section, definition)
    return {key: value for key, value in definition['params'].items() if key not in public['params']}


def inline_connection_settings(overrides: dict) -> dict:
    connections = {}
    for section, entries in overrides.get('connections', {}).items():
        definitions = connection_definitions(section, overrides)
        connections[section] = {identifier: {**public_connection_definition(section, definitions[identifier]),
            'credential_ref': entry if isinstance(entry, str) else entry['credential_ref']}
            for identifier, entry in entries.items()}
    return {**overrides, 'connections': connections} if 'connections' in overrides else overrides


def connection_definitions(section: str, overrides: dict | None = None) -> dict:
    from data_formulator.auth.vault import get_credential_vault
    references = (overrides if overrides is not None else read_configuration()['overrides']).get('connections', {}).get(section, {})
    if not references:
        return {}
    vault = get_credential_vault()
    if vault is None:
        raise ValueError('Protected connection storage is unavailable.')
    definitions = {}
    for identifier, entry in references.items():
        reference = entry if isinstance(entry, str) else entry['credential_ref']
        stored = vault.retrieve('installation:configuration', reference)
        if not stored or stored.get('section') != section or stored.get('id') != identifier:
            raise ValueError('Saved connection is unavailable; test the connection again.')
        if isinstance(entry, str):
            if 'definition' not in stored:
                raise ValueError('Connection settings are missing; test the connection again.')
            definitions[identifier] = stored['definition']
        else:
            definition = {key: value for key, value in entry.items() if key != 'credential_ref'}
            if 'definition' in stored:
                secrets = connection_secrets(section, stored['definition'])
            else:
                secrets = stored['secrets']
            definitions[identifier] = ({**definition, 'params': {**definition['params'], **secrets}}
                                       if section == 'connectors' else {**definition, **secrets})
    return definitions


def effective_limit(name: str, configured: bool = True) -> int:
    env, fallback, _, _ = LIMITS[name]
    args = current_app.config.get('CLI_ARGS', {}) if has_app_context() else {}
    baseline = args.get(name, fallback)
    if env in os.environ:
        return baseline if name in args else int(os.environ[env]) * (1048576 if env.endswith('_MB') else 1)
    return read_configuration()['overrides'].get('limits', {}).get(name, baseline) if configured else baseline