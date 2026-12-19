# Copyright (c) Microsoft Corporation.
# Licensed under the MIT License.

import argparse
import sys
import os
import warnings
import mimetypes
mimetypes.add_type('application/javascript', '.js')
mimetypes.add_type('application/javascript', '.mjs')

# Suppress a noisy pydantic serializer warning emitted by litellm/openai
# when a Chat Completions ``usage`` dict (prompt_tokens / completion_tokens)
# gets serialized through a model whose field is typed as the Responses
# API ``ResponseAPIUsage``. The response itself is correct (HTTP 200);
# only the serializer's "may not be as expected" notice is misleading.
warnings.filterwarnings(
    "ignore",
    message=r"Pydantic serializer warnings",
    category=UserWarning,
    module=r"pydantic\..*",
)

import flask
from flask import Flask, request, send_from_directory
from flask import stream_with_context, Response

import webbrowser
import threading
import numpy as np
import time

import logging

import json
from pathlib import Path

from dotenv import load_dotenv
import secrets
import base64

APP_ROOT = Path(Path(__file__).parent).absolute()

# Load env files early so FLASK_SECRET_KEY is available before app setup.
load_dotenv(os.path.join(APP_ROOT, "..", "..", '.env'))
load_dotenv(os.path.join(APP_ROOT, '.env'))

# Create Flask app (lightweight, no heavy imports yet)
app = Flask(__name__, static_url_path='', static_folder=os.path.join(APP_ROOT, "dist"))
app.secret_key = os.environ.get("FLASK_SECRET_KEY") or secrets.token_hex(16)
app.json.sort_keys = False
app.json.ensure_ascii = False
app.config['MAX_CONTENT_LENGTH'] = 500 * 1024 * 1024  # 500 MB
app.config['PERMANENT_SESSION_LIFETIME'] = 60 * 60 * 24 * 365
app.config['SESSION_COOKIE_HTTPONLY'] = True
app.config['SESSION_COOKIE_SAMESITE'] = 'Lax'
# Secure (HTTPS-only) unless the server runs in single-user local mode, which
# configure_local_mode() decides once the listening host is known: the session
# backs SSO and service-token flows, which must not travel over plain HTTP on a
# deployment, while local and LAN instances are often plain HTTP.
# DF_SESSION_COOKIE_SECURE=true|false overrides either way.
from data_formulator.auth.identity import session_cookie_secure
app.config['SESSION_COOKIE_SECURE'] = session_cookie_secure()

# Server-side session via flask-session (filesystem / cachelib backend).
# Stores SSO tokens + service tokens without hitting the 4 KB cookie limit.
_data_home = os.environ.get(
    'DATA_FORMULATOR_HOME',
    str(Path.home() / '.data_formulator'),
)
_session_dir = os.path.join(_data_home, 'sessions')
os.makedirs(_session_dir, exist_ok=True)

app.config['SESSION_TYPE'] = 'cachelib'
app.config['SESSION_PERMANENT'] = True
app.config['SESSION_USE_SIGNER'] = True
app.config['SESSION_KEY_PREFIX'] = 'df_session:'
app.config['SESSION_CLEANUP_N_REQUESTS'] = 100

try:
    from cachelib import FileSystemCache
    app.config['SESSION_CACHELIB'] = FileSystemCache(
        cache_dir=_session_dir, threshold=500,
    )
    from flask_session import Session
    Session(app)
except ImportError:
    logging.getLogger(__name__).warning(
        "flask-session not installed; falling back to cookie sessions "
        "(TokenStore features will be limited)"
    )

class CustomJSONEncoder(json.JSONEncoder):
    def default(self, obj):
        if isinstance(obj, np.int64):
            return int(obj)
        if isinstance(obj, (bytes, bytearray)):
            return base64.b64encode(obj).decode('ascii')
        return super().default(obj)

app.json_encoder = CustomJSONEncoder

# Default config from env (can be overridden by CLI args)
# DISABLE_DATABASE=true is a convenience preset for multi-user anonymous deployments.
# It bundles: ephemeral workspace + no data connectors + no custom models + hide keys.
_disable_database = os.environ.get('DISABLE_DATABASE', 'false').lower() == 'true'
_default_ws_backend = os.environ.get('WORKSPACE_BACKEND', 'local')
if _disable_database and _default_ws_backend == 'local':
    _default_ws_backend = 'ephemeral'
app.config['CLI_ARGS'] = {
    'host': os.environ.get('HOST'),
    'managed': _disable_database or os.environ.get('DF_MANAGED', 'false').lower() == 'true',
    'disable_database': _disable_database,
    'sandbox': os.environ.get('SANDBOX', 'local'),
    'disable_display_keys': _disable_database or os.environ.get('DISABLE_DISPLAY_KEYS', 'false').lower() == 'true',
    'disable_data_connectors': _disable_database or os.environ.get('DISABLE_DATA_CONNECTORS', 'false').lower() == 'true',
    'disable_custom_models': _disable_database or os.environ.get('DISABLE_CUSTOM_MODELS', 'false').lower() == 'true',
    'max_display_rows': int(os.environ.get('MAX_DISPLAY_ROWS', '10000')),
    'scratch_max_bytes': int(os.environ.get('SCRATCH_MAX_SIZE_MB', '1024')) * 1024 * 1024,
    'scratch_max_file_bytes': int(os.environ.get('SCRATCH_MAX_FILE_SIZE_MB', '20')) * 1024 * 1024,
    'data_dir': os.environ.get('DATA_FORMULATOR_HOME', None),
    'dev': os.environ.get('DEV_MODE', 'false').lower() == 'true',
    'workspace_backend': _default_ws_backend,
    'azure_blob_connection_string': os.environ.get('AZURE_BLOB_CONNECTION_STRING', None),
    'azure_blob_account_url': os.environ.get('AZURE_BLOB_ACCOUNT_URL', None),
    'azure_blob_container': os.environ.get('AZURE_BLOB_CONTAINER', 'data-formulator'),
}

# Get logger for this module.
logger = logging.getLogger(__name__)

_LOG_FORMAT = '%(asctime)s - %(name)s - %(levelname)s - %(message)s'
# Marker attribute so we never attach the persistent file handler twice
# (configure_logging runs early; run_app re-checks once --data-dir is known).
_FILE_HANDLER_MARKER = '_df_persistent_file_handler'


def _resolve_data_home() -> Path:
    """Resolve the Data Formulator home directory for logging.

    Mirrors ``get_data_formulator_home()`` but is safe to call outside an
    application context (logging is configured before the app runs).
    Order: CLI_ARGS['data_dir'] > DATA_FORMULATOR_HOME env > ~/.data_formulator.
    """
    data_dir = app.config.get('CLI_ARGS', {}).get('data_dir')
    if data_dir:
        return Path(data_dir)
    env_home = os.getenv('DATA_FORMULATOR_HOME')
    if env_home:
        return Path(env_home)
    return Path.home() / '.data_formulator'


def configure_file_logging() -> None:
    """Attach a rotating file handler that persists all logs under
    ``<DATA_FORMULATOR_HOME>/logs/data_formulator.log``.

    This is the artifact users can send when reporting problems. Output is
    passed through :class:`SensitiveDataFilter` so API keys / tokens are
    redacted. The handler is idempotent — if the resolved path changes
    (e.g. ``--data-dir`` supplied after early configuration) the old handler
    is replaced.
    """
    from logging.handlers import RotatingFileHandler
    from data_formulator.security.log_sanitizer import SensitiveDataFilter

    try:
        log_dir = _resolve_data_home() / 'logs'
        log_dir.mkdir(parents=True, exist_ok=True)
        log_path = log_dir / 'data_formulator.log'
    except Exception as exc:  # pragma: no cover - filesystem edge cases
        logging.getLogger('data_formulator').warning(
            "Could not set up persistent file logging: %s", exc,
        )
        return

    root = logging.getLogger()

    # Skip if an identical handler is already attached; otherwise drop any
    # previous persistent handler so we don't duplicate output.
    for h in list(root.handlers):
        if getattr(h, _FILE_HANDLER_MARKER, False):
            if getattr(h, 'baseFilename', None) == str(log_path.resolve()):
                app.config['LOG_FILE_PATH'] = str(log_path)
                return
            root.removeHandler(h)
            try:
                h.close()
            except Exception:
                pass

    handler = RotatingFileHandler(
        log_path, maxBytes=10 * 1024 * 1024, backupCount=5, encoding='utf-8',
    )
    setattr(handler, _FILE_HANDLER_MARKER, True)
    handler.setLevel(logging.DEBUG)
    handler.setFormatter(logging.Formatter(_LOG_FORMAT))
    handler.addFilter(SensitiveDataFilter())
    root.addHandler(handler)

    # Mirror onto the Flask app logger too (its handlers are managed separately).
    if not any(getattr(h, _FILE_HANDLER_MARKER, False) for h in app.logger.handlers):
        app.logger.addHandler(handler)

    app.config['LOG_FILE_PATH'] = str(log_path)
    logging.getLogger('data_formulator').info(
        "Persistent logs: %s", log_path,
    )


def configure_logging():
    """Configure logging for the Flask application."""
    log_level_str = os.getenv("LOG_LEVEL", "INFO").strip().upper()
    app_log_level = getattr(logging, log_level_str, logging.INFO)

    from data_formulator.security.log_sanitizer import SensitiveDataFilter

    handler = logging.StreamHandler(sys.stdout)
    handler.addFilter(SensitiveDataFilter())

    logging.basicConfig(
        level=logging.WARNING,
        format=_LOG_FORMAT,
        handlers=[handler],
    )

    logging.getLogger('data_formulator').setLevel(app_log_level)

    logging.getLogger('httpx').setLevel(logging.WARNING)
    logging.getLogger('litellm').setLevel(logging.WARNING)
    logging.getLogger('openai').setLevel(logging.WARNING)

    app.logger.handlers = []
    for h in logging.getLogger().handlers:
        app.logger.addHandler(h)

    # Persist everything to a file under the DF home so users can send logs.
    configure_file_logging()

    logging.getLogger('data_formulator').info(
        "Log level: %s (sanitize=%s)", log_level_str,
        os.getenv("LOG_SANITIZE", "true"),
    )


_blueprints_registered = False

def _register_blueprints():
    """
    Import and register blueprints. This is where heavy imports happen.
    Called at module level (for gunicorn) and from run_app() (for CLI).
    Guarded to prevent double registration.
    """
    global _blueprints_registered
    if _blueprints_registered:
        return
    _blueprints_registered = True

    # Register unified error handlers and request-id middleware
    from data_formulator.error_handler import register_error_handlers
    register_error_handlers(app)

    from data_formulator._startup_spinner import spinner

    # Import tables routes (imports database connectors)
    with spinner("Loading data loader drivers"):
        from data_formulator.routes.tables import tables_bp

    # Import agent routes (imports AI/ML libraries: litellm, sklearn, etc.)
    with spinner("Loading AI agents"):
        from data_formulator.routes.agents import agent_bp
    
    # Import session routes
    from data_formulator.routes.sessions import session_bp

    # Import demo stream routes
    from data_formulator.routes.demo_stream import demo_stream_bp, limiter as demo_stream_limiter
    demo_stream_limiter.init_app(app)

    # Import server-log inspection routes (local-mode gated)
    from data_formulator.routes.logs import logs_bp
    from data_formulator.routes.model_endpoints import model_endpoints_bp
    from data_formulator.routes.workspace_files import workspace_files_bp
    from data_formulator.routes.apps import apps_bp
    from data_formulator.spaces.routes import space_bp
    from data_formulator.routes.shares import shares_bp

    # Register blueprints
    app.register_blueprint(tables_bp)
    app.register_blueprint(apps_bp)
    app.register_blueprint(agent_bp)
    app.register_blueprint(session_bp)
    app.register_blueprint(demo_stream_bp)
    app.register_blueprint(logs_bp)
    app.register_blueprint(model_endpoints_bp)
    app.register_blueprint(workspace_files_bp)
    app.register_blueprint(space_bp)
    app.register_blueprint(shares_bp)
    from data_formulator.spaces import warn_about_missing_spaces
    warn_about_missing_spaces()

    # Initialise pluggable authentication (reads AUTH_PROVIDER env var)
    from data_formulator.auth.identity import init_auth, get_active_provider
    init_auth(app)
    from data_formulator.data_loader import load_plugins
    load_plugins()

    # Register auth gateway blueprints for stateful providers (e.g. GitHub OAuth)
    provider = get_active_provider()
    if provider and provider.name == "github":
        from data_formulator.auth.gateways.github_gateway import github_bp
        app.register_blueprint(github_bp)

    # Register auth token management routes (always active)
    from data_formulator.auth.gateways.oidc_gateway import auth_tokens_bp
    app.register_blueprint(auth_tokens_bp)

    # Kusto and Dataverse delegated Microsoft sign-in are independent of application SSO.
    from data_formulator.auth.gateways.kusto_oauth_gateway import kusto_oauth_bp
    app.register_blueprint(kusto_oauth_bp)
    from data_formulator.auth.gateways.dataverse_oauth_gateway import dataverse_oauth_bp
    app.register_blueprint(dataverse_oauth_bp)

    # Register backend OIDC gateway (auto-detected: active when OIDC_CLIENT_SECRET is set)
    from data_formulator.auth.providers.oidc import is_backend_oidc_mode
    if is_backend_oidc_mode():
        from data_formulator.auth.gateways.oidc_gateway import oidc_bp, oidc_callback_bp
        app.register_blueprint(oidc_bp)
        app.register_blueprint(oidc_callback_bp)

    # Register credential vault API (safe even when vault is not configured)
    from data_formulator.routes.credentials import credential_bp
    app.register_blueprint(credential_bp)

    from data_formulator.routes.themes import themes_bp
    app.register_blueprint(themes_bp)

    from data_formulator.routes.workflows import workflow_bp
    app.register_blueprint(workflow_bp)
    from data_formulator.routes.tasks import task_bp
    app.register_blueprint(task_bp)

    from data_formulator.routes.configurations import configuration_bp
    app.register_blueprint(configuration_bp)
    from data_formulator.mcp_servers.routes import mcp_bp
    app.register_blueprint(mcp_bp)
    from data_formulator.accounts.routes import accounts_bp
    app.register_blueprint(accounts_bp)
    from data_formulator.routes.browser import browser_bp
    app.register_blueprint(browser_bp)

    with spinner("Loading data connectors"):
        from data_formulator.data_connector import register_data_connectors
        register_data_connectors(app)
    if app.config['CLI_ARGS'].get('disable_data_connectors'):
        print("  User-created connectors disabled (DISABLE_DATA_CONNECTORS=true) - administrator-configured sources remain available", flush=True)


def _safety_checks():
    """Warn about dangerous configuration combinations at startup."""
    cli = app.config.get('CLI_ARGS', {})
    from data_formulator.configuration import configuration_path, is_managed_mode
    with app.app_context():
        if cli.get('disable_database'):
            logger.warning('--disable-database / DISABLE_DATABASE is deprecated. It enables managed mode with the legacy demo restrictions and ephemeral storage. Use --managed and explicit deployment settings for new installations.')
        if not is_managed_mode() and configuration_path().exists():
            logger.warning('Saved installation configuration remains active. Start with --managed or DF_MANAGED=true to access Administration.')
        if is_managed_mode():
            from data_formulator.auth.identity import get_active_provider, is_local_mode
            provider = get_active_provider()
            local_mode = is_local_mode()
            emails = [value.strip() for value in os.environ.get('DF_ADMIN_EMAILS', '').split(',') if value.strip()]
            identities = [value.strip() for value in os.environ.get('DF_ADMIN_IDENTITIES', '').split(',')
                          if value.strip().startswith('user:') and len(value.strip()) > 5]
            email_supported = provider is not None and provider.name == 'azure_easyauth'
            valid_emails = [value for value in emails if value.count('@') == 1
                            and all(value.split('@')) and not any(character.isspace() for character in value)]
            if emails and not email_supported:
                logger.warning('DF_ADMIN_EMAILS requires active Azure EasyAuth; email-based administrator access is unavailable.')
            if len(valid_emails) != len(emails):
                logger.warning('DF_ADMIN_EMAILS contains invalid sign-in addresses. Use full addresses, not short aliases.')
            if not local_mode and (provider is None or not (identities or (email_supported and valid_emails))):
                logger.warning('Managed mode has no usable administrator access configuration. Configure authentication and DF_ADMIN_EMAILS or DF_ADMIN_IDENTITIES.')
            host = cli.get('host') or os.environ.get('HOST', '')
            if local_mode and (host not in ('127.0.0.1', 'localhost', '::1')
                               or os.environ.get('WEBSITE_INSTANCE_ID') or os.environ.get('WEBSITE_HOSTNAME')):
                logger.critical('SECURITY WARNING: Managed mode uses local-owner administrator identity on a hosted or non-loopback server. Configure verified authentication before exposing this server.')
    backend = cli.get('workspace_backend', 'local')
    sandbox = cli.get('sandbox', 'not_a_sandbox')
    multi_user = backend != 'local'

    if sandbox == 'local':
        from data_formulator.sandbox.confinement import confinement_kind, describe
        from data_formulator.sandbox.local_sandbox import _os_sandbox_required
        # A data_formulator logger: under `gunicorn --chdir .../data_formulator app:app` this
        # module is the top-level `app`, whose INFO records would not reach the configured handler.
        sandbox_log = logging.getLogger('data_formulator.sandbox')
        isolation = describe()
        if confinement_kind() is None and _os_sandbox_required():
            sandbox_log.critical('Python sandbox isolation: %s. DF_REQUIRE_OS_SANDBOX is set, so generated code will not run.', isolation)
        elif confinement_kind() is None and multi_user:
            sandbox_log.warning('Python sandbox isolation: %s. Native libraries (DuckDB, pyarrow) can read files beyond the workspace.', isolation)
        else:
            sandbox_log.info('Python sandbox isolation: %s', isolation)

    if multi_user and sandbox == 'not_a_sandbox':
        logger.critical(
            "SECURITY WARNING: Multi-user mode with no sandbox is dangerous. "
            "LLM-generated code can read/write arbitrary files on the server. "
            "Set SANDBOX=docker or SANDBOX=local for production deployments."
        )


# Register blueprints at module level so WSGI servers (gunicorn) pick up all routes.
# The guard inside _register_blueprints() prevents double registration when run via CLI.
configure_logging()
_register_blueprints()
_safety_checks()


@app.before_request
def ensure_workflow_scheduler():
    if not app.testing:
        from data_formulator.workflows.scheduler import start_scheduler
        start_scheduler(app)


@app.route("/", defaults={"path": ""})
@app.route("/configurations", defaults={"path": "configurations"})
def index_alt(path):
    logger.info(app.static_folder)
    return send_from_directory(app.static_folder, "index.html")

@app.route('/api/auth/info', methods=['GET'])
def get_auth_info():
    """Return authentication configuration for the frontend.

    The response tells the frontend how to initiate login based on the
    active provider (OIDC PKCE, GitHub redirect, transparent, or none).
    """
    from data_formulator.auth.identity import get_active_provider
    from data_formulator.error_handler import json_ok
    provider = get_active_provider()
    if provider:
        return json_ok(provider.get_auth_info())
    return json_ok({"action": "none"})


def _app_version() -> str:
    """The installed Data Formulator's version (pyproject.toml), or "" when it is not installed as a package."""
    from data_formulator.updates import current_version
    return current_version()


def _share_links() -> bool:
    from data_formulator.shares import shares_available
    return shares_available()


@app.route('/api/update-check', methods=['GET'])
def get_update_check():
    """Whether a newer Data Formulator is out (see updates.py). Only a person's own copy asks: a shared server
    is updated by whoever runs it."""
    from data_formulator.auth.identity import is_local_mode
    from data_formulator.error_handler import json_ok
    from data_formulator.updates import check, install_kind
    if not (is_local_mode() or install_kind() == 'desktop'):
        return json_ok({"current": _app_version(), "update_available": False})
    return json_ok(check())


@app.route('/api/app-config', methods=['GET'])
def get_app_config():
    """Provide frontend configuration settings from CLI arguments"""
    from data_formulator.configuration import browser_available, browser_enabled, browser_mode, effective_limit, is_managed_mode, read_configuration, terminal_available, terminal_enabled, terminal_mode, tools_mode, user_connectors_disabled, user_models_disabled
    from data_formulator.browser.service import browser_ready as _browser_ready
    from data_formulator.mcp_servers.config import mcp_available, mcp_servers_on
    args = app.config['CLI_ARGS']
    
    workspace_backend = args.get('workspace_backend', 'local')
    overrides = read_configuration()['overrides']
    config = {
        "APP_NAME": overrides.get('app_name', '').strip(),
        "APP_TAGLINE": overrides.get('app_tagline', '').strip(),
        "MANAGED_MODE": is_managed_mode(),
        "SANDBOX": args['sandbox'],
        "DISABLE_DISPLAY_KEYS": args['disable_display_keys'],
        "DISABLE_DATA_CONNECTORS": user_connectors_disabled(),
        "TERMINAL_MODE": terminal_mode(),
        "TERMINAL_AVAILABLE": terminal_available(),
        "TERMINAL_CONFIG_LOCKED": 'DF_TERMINAL_MODE' in os.environ,
        "TERMINAL_ENABLED": terminal_enabled(),
        "TOOLS_MODE": tools_mode(),
        "BROWSER_AVAILABLE": browser_available(),
        "BROWSER_ENABLED": browser_enabled() and _browser_ready() is not False,
        "BROWSER_MODE": browser_mode(),
        "MCP_AVAILABLE": mcp_available(),
        "MCP_SERVERS_ON": mcp_servers_on(),
        "DISABLE_CUSTOM_MODELS": user_models_disabled(),
        "MAX_DISPLAY_ROWS": effective_limit('max_display_rows'),
        "EXTERNAL_TABLE_MAX_ROWS": effective_limit('external_table_max_rows'),
        "EXTERNAL_TABLE_MAX_BYTES": effective_limit('external_table_max_bytes'),
        "DEV_MODE": args.get('dev', False),
        "WORKSPACE_BACKEND": workspace_backend,
        "VERSION": _app_version(),
        "SHARE_LINKS": _share_links(),
    }

    from data_formulator.spaces import current_space, default_space, space_status, space_frontend_config
    from data_formulator.spaces.install import can_install, listed_spaces
    config["DEFAULT_SPACE"] = default_space()
    config["SPACES"] = listed_spaces()
    config["STANDARD_APP_NAME"] = config["APP_NAME"]
    space = current_space()
    if space:
        space_config = space_frontend_config(space)
        space_config["status"] = space_status(space)
        space_config["can_install"] = can_install(space)
        config["SPACE"] = space_config
        config["APP_NAME"] = space_config["name"] or config["APP_NAME"]
        config["APP_TAGLINE"] = space_config["tagline"] or config["APP_TAGLINE"]

    from data_formulator.auth.identity import is_local_mode
    config["IS_LOCAL_MODE"] = is_local_mode()
    from data_formulator import session_wormhole
    config["SESSION_WORMHOLE_AVAILABLE"] = session_wormhole.enabled()
    from data_formulator.analyst.skills.configure.automation import workflows_unavailable
    config["WORKFLOWS_AVAILABLE"] = workflows_unavailable() is None
    from data_formulator.routes.configurations import can_configure
    config["CAN_CONFIGURE"] = can_configure()

    if workspace_backend == 'local':
        from data_formulator.datalake.workspace import get_data_formulator_home
        config["DATA_FORMULATOR_HOME"] = str(get_data_formulator_home())

    from data_formulator.auth.identity import get_active_provider
    provider = get_active_provider()
    if provider:
        config["AUTH_PROVIDER"] = provider.name
        config["AUTH_INFO"] = provider.get_auth_info()

    # Return the server-assigned identity so the frontend can use it.
    # For localhost mode this is the fixed local:<os_username> identity;
    # for anonymous mode the server echoes back the browser-provided UUID.
    identity = None
    try:
        from data_formulator.auth.identity import get_identity_id
        identity = get_identity_id()
        id_type, _, id_value = identity.partition(':')
        config["IDENTITY"] = {"type": id_type, "id": id_value}
    except Exception:
        pass  # No identity available (e.g. during startup)

    # Expose credential vault availability to the frontend
    from data_formulator.auth.vault import get_credential_vault
    config["CREDENTIAL_VAULT_ENABLED"] = get_credential_vault() is not None

    # Expose data connectors to the frontend
    from data_formulator.data_connector import _public_connector_id, _visible_connector_items
    visible_connectors = _visible_connector_items(identity)
    if visible_connectors:
        connectors_info: list[dict] = []
        for registry_key, src, _is_admin in visible_connectors:
            connectors_info.append(src.get_frontend_config())
            connectors_info[-1]["source_id"] = _public_connector_id(registry_key, src)
        config["CONNECTORS"] = connectors_info

    # Tell the frontend which connectors the current user has vault credentials for
    # so it can render "Connected" vs "Available" without N status calls.
    if identity:
        connected_ids: list[str] = []
        for registry_key, src, _is_admin in visible_connectors:
            if src.has_stored_credentials(identity) or src._get_loader(identity) is not None:
                connected_ids.append(_public_connector_id(registry_key, src))
        if connected_ids:
            config["CONNECTED_CONNECTORS"] = connected_ids

    # Expose disabled data sources (missing deps) so UI can show greyed-out entries
    from data_formulator.data_loader import DISABLED_LOADERS
    if DISABLED_LOADERS:
        config["DISABLED_SOURCES"] = {
            name: {"install_hint": hint}
            for name, hint in DISABLED_LOADERS.items()
        }

    from data_formulator.error_handler import json_ok
    return json_ok(config)


def parse_args() -> argparse.Namespace:
    parser = argparse.ArgumentParser(description="Data Formulator")
    parser.add_argument("-p", "--port", type=int, default=5567, help="The port number you want to use")
    parser.add_argument("--managed", action='store_true', default=os.environ.get('DF_MANAGED', 'false').lower() == 'true',
        help="Enable administrator-managed resources, policies, and the Administration page. "
             "Does not select authentication, workspace storage, or sandbox settings.")
    parser.add_argument("--host", type=str, default=os.environ.get('HOST', '127.0.0.1'),
        help="Network interface to bind to (default: 127.0.0.1). "
             "Use 0.0.0.0 to accept connections from other machines.")
    parser.add_argument("--sandbox", type=str, default=os.environ.get('SANDBOX', 'local'),
        choices=['local', 'docker'],
        help="Python code execution backend: 'local' (default, isolated subprocess with audit hooks), "
             "'docker' (maximum isolation, requires Docker)")
    parser.add_argument("--disable-display-keys", action='store_true', default=os.environ.get('DISABLE_DISPLAY_KEYS', 'false').lower() == 'true',
        help="Whether disable displaying keys in the frontend UI, recommended to turn on if you host the app not just for yourself.")
    parser.add_argument("--disable-database", action='store_true', default=os.environ.get('DISABLE_DATABASE', 'false').lower() == 'true',
        help="Deprecated demo preset: enables managed mode and ephemeral workspace, disables user-created data connectors, "
             "disables custom LLM endpoints, and hides API keys. Equivalent to setting "
             "--workspace-backend=ephemeral --disable-data-connectors --disable-custom-models --disable-display-keys.")
    parser.add_argument("--disable-data-connectors", action='store_true', default=os.environ.get('DISABLE_DATA_CONNECTORS', 'false').lower() == 'true',
           help="Allow only administrator-configured data connectors; block creation and use of personal connectors. "
               "Configured sources remain available with server-controlled connection parameters.")
    parser.add_argument("--disable-custom-models", action='store_true', default=os.environ.get('DISABLE_CUSTOM_MODELS', 'false').lower() == 'true',
        help="Prevent users from adding custom LLM endpoints via the UI. "
             "Only server-configured models will be available.")
    parser.add_argument("--max-display-rows", type=int,
        default=int(os.environ.get('MAX_DISPLAY_ROWS', '10000')),
        help="Maximum number of rows to send to the frontend for display (default: 10000)")
    parser.add_argument("--scratch-max-size-mb", type=int,
        default=int(os.environ.get('SCRATCH_MAX_SIZE_MB', '1024')),
        help="Max total size (MB) of a workspace's agent scratch dir before LRU eviction (default: 1024)")
    parser.add_argument("--scratch-max-file-size-mb", type=int,
        default=int(os.environ.get('SCRATCH_MAX_FILE_SIZE_MB', '20')),
        help="Max size (MB) of a single agent-written scratch file, e.g. a fetch_url download (default: 20)")
    parser.add_argument("--data-dir", type=str, default=None,
        help="Data Formulator home directory for workspaces and sessions (default: ~/.data_formulator)")
    parser.add_argument("--dev", action='store_true', default=False,
        help="Launch the app in development mode (prevents the app from opening the browser automatically)")
    parser.add_argument("--workspace-backend", type=str,
        default=os.environ.get('WORKSPACE_BACKEND', 'local'),
        choices=['local', 'azure_blob', 'ephemeral'],
           help="Workspace storage backend: 'local' (default, durable filesystem without TTL cleanup), "
               "'azure_blob' (Azure Blob Storage), or 'ephemeral' "
               "(temporary server-local storage with TTL/LRU cleanup)")
    parser.add_argument("--azure-blob-connection-string", type=str,
        default=os.environ.get('AZURE_BLOB_CONNECTION_STRING'),
        help="Azure Blob Storage connection string (mutually exclusive with --azure-blob-account-url)")
    parser.add_argument("--azure-blob-account-url", type=str,
        default=os.environ.get('AZURE_BLOB_ACCOUNT_URL'),
        help="Azure Blob Storage account URL for Entra ID auth, e.g. https://<account>.blob.core.windows.net "
             "(uses DefaultAzureCredential; mutually exclusive with --azure-blob-connection-string)")
    parser.add_argument("--azure-blob-container", type=str,
        default=os.environ.get('AZURE_BLOB_CONTAINER', 'data-formulator'),
        help="Azure Blob Storage container name (default: data-formulator)")
    return parser.parse_args()


def run_app():
    print("Starting Data Formulator...", flush=True)
    
    configure_logging()
    args = parse_args()
    
    # --disable-database is a convenience preset for multi-user anonymous deployments.
    # It bundles: ephemeral workspace + no data connectors + no custom models + hide keys.
    workspace_backend = args.workspace_backend
    if args.disable_database:
        args.managed = True
        if workspace_backend == 'local':
            workspace_backend = 'ephemeral'
        args.disable_data_connectors = True
        args.disable_custom_models = True
        args.disable_display_keys = True

    # Override config from CLI args
    app.config['CLI_ARGS'] = {
        'host': args.host,
        'managed': args.managed,
        'disable_database': args.disable_database,
        'sandbox': args.sandbox,
        'disable_display_keys': args.disable_display_keys,
        'disable_data_connectors': args.disable_data_connectors,
        'disable_custom_models': args.disable_custom_models,
        'max_display_rows': args.max_display_rows,
        'scratch_max_bytes': args.scratch_max_size_mb * 1024 * 1024,
        'scratch_max_file_bytes': args.scratch_max_file_size_mb * 1024 * 1024,
        'data_dir': args.data_dir,
        'dev': args.dev,
        'workspace_backend': workspace_backend,
        'azure_blob_connection_string': args.azure_blob_connection_string,
        'azure_blob_account_url': args.azure_blob_account_url,
        'azure_blob_container': args.azure_blob_container,
    }
    
    # Now that --data-dir is applied, ensure the persistent log file lives
    # under the resolved DF home (re-points if it differs from the default).
    configure_file_logging()

    # Single-user mode and plugins were first decided at import, before --host was known.
    if os.environ.get('AUTH_PROVIDER', '').strip().lower() in ('', 'anonymous'):
        from data_formulator.auth.identity import configure_local_mode
        configure_local_mode(app)
    from data_formulator.data_loader import load_plugins
    load_plugins()

    # Register blueprints (this is where heavy imports happen)
    _register_blueprints()
    # Admin connectors were registered at import, before plugins could load: add those a plugin provides.
    from data_formulator.data_connector import register_admin_connectors
    with app.app_context():
        register_admin_connectors()
    _safety_checks()

    from data_formulator.workflows.scheduler import start_scheduler
    if not args.dev or os.environ.get('WERKZEUG_RUN_MAIN') == 'true':
        start_scheduler(app)

    url = "http://localhost:{0}".format(args.port)
    print(f"Ready! Open {url} in your browser.", flush=True)
    
    if not args.dev and os.environ.get('DATA_FORMULATOR_DESKTOP') != '1':
        threading.Timer(1.5, lambda: webbrowser.open(url, new=2)).start()

    debug_mode = args.dev
    try:
        app.run(host=args.host, port=args.port, debug=debug_mode, use_reloader=debug_mode)
    finally:
        from data_formulator.workflows.scheduler import stop_scheduler
        stop_scheduler(app)

if __name__ == '__main__':
    run_app()
