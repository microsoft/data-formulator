"""Setup files (design-docs/82): connections, MCP servers and workflows as workspace files.

A setup file says what should exist. :func:`check` validates its content when the agent writes it, and
:func:`status` compares it with the live system (the user's connections, MCP configuration and workflow
library) every time it is read. Status is never stored: it belongs to the user, while the file belongs to
the session, and a stored status would go stale when the connection, server or workflow changes.
"""

from __future__ import annotations

import json
import re
import threading
import time
from typing import Any

SUFFIXES = {".connection.json": "connection", ".mcp.json": "mcp", ".workflow.yaml": "workflow"}
MAX_CHARS = 48_000
NOT_SAVED = "[SETUP FILE NOT SAVED]"

_CONNECTION_KEYS = {"type", "name", "params", "auth"}
_MCP_ADD_KEYS = {"type", "url", "headers", "oauth", "command", "args", "env", "cwd"}
_MCP_CHANGE_KEYS = {"enabled", "tools"}
_ENV_NAME = re.compile(r"[A-Za-z_][A-Za-z0-9_]{0,127}")
_HEADER_NAME = re.compile(r"[A-Za-z0-9-]{1,64}")
MAX_MCP_SERVERS = 20


def setup_kind(name: str) -> str | None:
    """``connection``, ``mcp`` or ``workflow`` for a setup file's name, else ``None``."""
    lower = name.lower()
    return next((kind for suffix, kind in SUFFIXES.items() if lower.endswith(suffix)), None)


_KIND_WORDS = {"connection": "connection", "connections": "connection", "connector": "connection",
               "connectors": "connection", "mcp": "mcp", "mcpservers": "mcp", "mcp_servers": "mcp",
               "workflow": "workflow", "workflows": "workflow"}
_SUFFIX_OF = {kind: suffix for suffix, kind in SUFFIXES.items()}
_TEXT_EXTENSIONS = (".json", ".jsonc", ".yaml", ".yml")


def misnamed(name: str, content: Any, previous: Any = None) -> str | None:
    """A hint for a plain file that looks like a setup file, else ``None``; the file is saved either way.

    A setup file is recognised by its name alone, so a near miss is a plain file: unchecked and never shown as a
    form. Plain JSON and YAML are fine for any other purpose, so this only tells the agent, which decides. Two
    signals: a dotted name one step off a setup ending (``nyc.connections.json``, ``x.workflow.yml``, a bare
    ``mcp.json``), and content shaped like a setup file. An edit (``previous`` is the file's current text) keeps
    its name, so only its content counts, and only when the edit makes a plain file setup-shaped.
    """
    if setup_kind(name) is not None:
        return None
    folder, _, base = name.rpartition("/")
    lower = base.lower()
    extension = next((ext for ext in _TEXT_EXTENSIONS if lower.endswith(ext)), None)
    if extension is None:
        return None
    stem = base[: -len(extension)]
    head, dot, word = stem.rpartition(".")
    if previous is not None and _content_kind(extension, previous) is not None:
        return None
    kind = _KIND_WORDS.get(word.lower()) if previous is None else None
    if kind is None:
        kind, head = _content_kind(extension, content), re.sub(
            r"[._-]?(connections?|connectors?|mcp(_?servers)?|workflows?)$", "", stem, flags=re.I)
        if kind is None:
            return None
    suggestion = f"{folder + '/' if folder else ''}{head or 'setup'}{_SUFFIX_OF[kind]}"
    return (f"Saved as a plain file. If it is meant as {kind} setup for the user to confirm, it only becomes a "
            f"form under a *{_SUFFIX_OF[kind]} name: write it as files/{suggestion} (and delete this one).")


def _content_kind(extension: str, content: Any) -> str | None:
    if not isinstance(content, str) or len(content) > MAX_CHARS:
        return None
    try:
        data = json.loads(content) if extension in (".json", ".jsonc") else parse("workflow", content)
    except Exception:
        return None
    if not isinstance(data, dict):
        return None
    if isinstance(data.get("mcpServers"), dict):
        return "mcp"
    if extension in (".json", ".jsonc") and isinstance(data.get("type"), str) and isinstance(data.get("params"), dict) \
            and set(data) <= _CONNECTION_KEYS:
        from data_formulator.data_loader import DATA_LOADERS

        return "connection" if data["type"] in DATA_LOADERS else None
    if str(data.get("revises") or "").startswith("workflows://") or ("steps" in data and "deliverables" in data):
        return "workflow"
    return None


def check(name: str, content: Any) -> dict[str, Any] | None:
    """Validate a setup file the agent writes; ``None`` for other files.

    Returns ``{"kind", "title", "warnings"}``. Raises ``ValueError`` (prefixed ``[SETUP FILE NOT SAVED]``) so
    an invalid write is refused and the previous version stays on disk.
    """
    kind = setup_kind(name)
    if kind is None:
        return None
    try:
        if not isinstance(content, str):
            raise ValueError("A setup file must be UTF-8 text")
        if len(content) > MAX_CHARS:
            raise ValueError(f"A setup file must be under {MAX_CHARS:,} characters")
        parsed = parse(kind, content)
        title, warnings = _VALIDATORS[kind](parsed)
    except ValueError as error:
        raise ValueError(f"{NOT_SAVED} {error}") from error
    return {"kind": kind, "title": title, "warnings": warnings}


def parse(kind: str, content: str) -> Any:
    if kind == "workflow":
        from data_formulator.workflows.instances import load_workflow_yaml

        data = load_workflow_yaml(content)
        if not isinstance(data, dict):
            raise ValueError("A workflow file is a YAML mapping (name, overview, steps, deliverables, …)")
        return data
    try:
        return json.loads(content)
    except ValueError as error:
        raise ValueError(f"Not valid JSON: {error}") from error


def status(name: str, content: Any, identity: str | None) -> dict[str, Any] | None:
    """The setup file's status, computed now from the live system; ``None`` for other files."""
    kind = setup_kind(name)
    if kind is None:
        return None
    try:
        parsed = parse(kind, content if isinstance(content, str) else "")
        _VALIDATORS[kind](parsed)
        return {"kind": kind, **_STATUS[kind](parsed, identity)}
    except ValueError as error:
        return {"kind": kind, "state": "invalid", "error": str(error)}


# -- connections ------------------------------------------------------------------------------------

def _loader_class(source_type: str):
    from data_formulator.data_loader import DATA_LOADERS, DISABLED_LOADERS

    loader = DATA_LOADERS.get(source_type) if source_type != "sample_datasets" else None
    if loader is None:
        hint = DISABLED_LOADERS.get(source_type)
        raise ValueError(f"Connector type {source_type!r} is unavailable" + (f" (needs: {hint})" if hint else "")
                         + "; list_connectors lists the available types.")
    return loader


def loader_key(loader_class: type) -> str | None:
    from data_formulator.data_loader import DATA_LOADERS

    return next((key for key, value in DATA_LOADERS.items() if value is loader_class), None)


def _param_defs(loader) -> dict[str, dict[str, Any]]:
    from data_formulator.data_connector import without_server_side_params
    defs = {param["name"]: param for param in without_server_side_params(loader.list_params())
            if isinstance(param, dict) and param.get("name")}
    # Every connector form offers a table filter (DataConnector._TABLE_FILTER_PARAM).
    defs.setdefault("table_filter", {"name": "table_filter", "tier": "filter"})
    return defs


def _sensitive(definition: dict[str, Any]) -> bool:
    return bool(definition.get("sensitive")) or definition.get("type") == "password"


def _validate_connection(spec: Any) -> tuple[str, list[str]]:
    from data_formulator.configuration import user_connectors_disabled

    if not isinstance(spec, dict):
        raise ValueError('A connection file is a JSON object: {"type": ..., "params": {...}}')
    unknown = sorted(set(spec) - _CONNECTION_KEYS)
    if unknown:
        raise ValueError(f"Unknown key(s) {unknown}; a connection file has type, name, params and auth")
    if user_connectors_disabled():
        raise ValueError("User-created connections are disabled in this deployment")
    source_type, params = spec.get("type") or "", spec.get("params") or {}
    if not isinstance(source_type, str) or not isinstance(params, dict):
        raise ValueError("type must be a connector type key and params an object of settings")
    name = spec.get("name")
    if name is not None and (not isinstance(name, str) or len(name) > 120 or "\n" in name):
        raise ValueError("name must be a single line of at most 120 characters")
    if not source_type:
        if params or spec.get("auth"):
            raise ValueError("Choose a connector type before its settings; list_connectors lists the types")
        return name or "New connection", []
    loader = _loader_class(source_type)
    defs = _param_defs(loader)
    for key, value in params.items():
        definition = defs.get(key)
        if definition is None:
            from data_formulator.data_connector import _SERVER_SIDE_PARAMS
            if key in _SERVER_SIDE_PARAMS and key in {param.get("name") for param in loader.list_params()}:
                raise ValueError(f"{key} would use the server's own files or credentials, which only an "
                                 f"administrator can set here. {_SERVER_SIDE_PARAMS[key]}")
            raise ValueError(f"{source_type} has no setting {key!r}; its settings are {sorted(defs)}")
        if value is not None and not isinstance(value, (str, int, float, bool)):
            raise ValueError(f"{key} must be a string, number or boolean")
        if _sensitive(definition) and value not in (None, ""):
            raise ValueError(f"{key} is a secret: leave it out of the file; the user types it in the form")
    auth = spec.get("auth")
    if auth not in (None, ""):
        ids = [path.get("id") for path in (loader.auth_paths() or [])]
        if auth not in ids:
            raise ValueError(f"auth must be one of {ids}")
    return name or loader.DISPLAY_NAME or source_type, []


def _identity_string(loader, params: dict[str, Any]) -> str:
    return loader.connection_identity({key: value for key, value in params.items() if value not in (None, "")})


def _connection_status(spec: dict[str, Any], identity: str | None) -> dict[str, Any]:
    source_type = spec.get("type") or ""
    if not source_type:
        return {"state": "incomplete", "note": "No connector type is chosen yet."}
    loader = _loader_class(source_type)
    params = {key: value for key, value in (spec.get("params") or {}).items() if value not in (None, "")}
    defs = _param_defs(loader)
    missing = [name for name, definition in defs.items()
               if definition.get("required") and not _sensitive(definition) and definition.get("tier") != "auth"
               and name not in params]
    wanted = _identity_string(loader, params)
    from data_formulator.data_connector import _connector_connection_status, _visible_connector_items

    for _key, connector, _admin in _visible_connector_items(identity):
        if connector._loader_class is not loader or _identity_string(loader, connector._default_params or {}) != wanted:
            continue
        connected = _connector_connection_status(connector, identity)[0]
        return {"state": "connected" if connected else "not_connected",
                "connector_id": connector._source_id, "name": connector._display_name}
    error = last_connect_error(identity, source_type, wanted)
    result: dict[str, Any] = {"state": "failed", "error": error} if error else {"state": "not_connected"}
    if missing:
        result["missing"] = missing
    if any(definition.get("required") and _sensitive(definition) for definition in defs.values()):
        result["needs_secret"] = True
    return result


def connects_on_write(status: dict[str, Any] | None) -> bool:
    """Whether the chat's form connects this just-written connection by itself: it needs nothing from the user, and
    the user's tools approval mode is auto (ask leaves the click to the user, as for any tool; hosted is off)."""
    from data_formulator.configuration import tools_mode

    return bool(status) and status.get("kind") == "connection" and status.get("state") == "not_connected" \
        and not status.get("missing") and not status.get("needs_secret") and tools_mode() == "auto"


# The connect route records why a connection failed: the only fact about a connection the live system does not
# keep. Per identity and connection identity, in memory; it matters only while the user and agent work on it.
_CONNECT_ERRORS: dict[tuple[str, str, str], tuple[str, float]] = {}
_CONNECT_ERRORS_LOCK = threading.Lock()
_MAX_CONNECT_ERRORS = 500


def _error_key(identity: str | None, loader_class: type, params: dict[str, Any]) -> tuple[str, str, str] | None:
    key = loader_key(loader_class)
    if not identity or key is None:
        return None
    return identity, key, _identity_string(loader_class, params or {})


def record_connect_error(identity: str | None, loader_class: type, params: dict[str, Any], message: str) -> None:
    key = _error_key(identity, loader_class, params)
    if key is None:
        return
    with _CONNECT_ERRORS_LOCK:
        if len(_CONNECT_ERRORS) >= _MAX_CONNECT_ERRORS:
            _CONNECT_ERRORS.pop(min(_CONNECT_ERRORS, key=lambda item: _CONNECT_ERRORS[item][1]))
        _CONNECT_ERRORS[key] = (str(message)[:600], time.time())


def clear_connect_error(identity: str | None, loader_class: type, params: dict[str, Any]) -> None:
    key = _error_key(identity, loader_class, params)
    if key is not None:
        with _CONNECT_ERRORS_LOCK:
            _CONNECT_ERRORS.pop(key, None)


def last_connect_error(identity: str | None, source_type: str, connection_identity: str) -> str | None:
    with _CONNECT_ERRORS_LOCK:
        entry = _CONNECT_ERRORS.get((identity or "", source_type, connection_identity))
    return entry[0] if entry else None


# -- MCP servers ------------------------------------------------------------------------------------

def _mcp_location(server: dict[str, Any]) -> str:
    if server.get("transport") == "stdio":
        return " ".join([server.get("command", ""), *server.get("args", [])])
    return server.get("url", "")


def _secret_names(values: Any, what: str, pattern: re.Pattern) -> list[str]:
    if values is None:
        return []
    if not isinstance(values, dict) or len(values) > 64:
        raise ValueError(f"{what} must map names to empty strings")
    for key, value in values.items():
        if not isinstance(key, str) or not pattern.fullmatch(key):
            raise ValueError(f"Invalid {what} name {key!r}")
        if value not in ("", None):
            raise ValueError(f"Leave {what} values empty ({key}); the user types secrets in the form")
    return list(values)


def mcp_server_definition(name: str, entry: dict[str, Any]) -> dict[str, Any]:
    """A server to add, from an ``mcpServers`` entry, as ``normalize_server`` checks it (no secrets)."""
    from data_formulator.mcp_servers import config as mcp_config

    unknown = sorted(set(entry) - _MCP_ADD_KEYS)
    if unknown:
        raise ValueError(f"{name}: unknown key(s) {unknown}")
    if "command" in entry:
        definition: dict[str, Any] = {"name": name, "transport": "stdio", "command": entry.get("command"),
                                      "args": entry.get("args") or []}
        if entry.get("cwd"):
            definition["cwd"] = entry["cwd"]
        _secret_names(entry.get("env"), "env", _ENV_NAME)
    else:
        kind = entry.get("type")
        if kind not in (None, "http", "streamable-http", "sse"):
            raise ValueError(f"{name}: type must be http or sse")
        definition = {"name": name, "transport": "sse" if kind == "sse" else "http", "url": entry.get("url")}
        headers = _secret_names(entry.get("headers"), "headers", _HEADER_NAME)
        if len(headers) > 1:
            raise ValueError(f"{name}: name one header; the form takes one key")
        oauth = entry.get("oauth")
        if oauth is not None and (not isinstance(oauth, dict) or set(oauth) - {"client_id", "scope"}):
            raise ValueError(f"{name}: oauth takes client_id and scope only")
        definition["auth"] = ({"type": "header", "header": headers[0]} if headers
                              else {"type": "oauth", **oauth} if oauth is not None else {"type": "none"})
    try:
        server = mcp_config.normalize_server(definition, server_id="proposed")
    except mcp_config.McpConfigError as error:
        raise ValueError(f"{name}: {error}") from None
    if entry.get("env"):
        server["env_names"] = list(entry["env"])
    return server


def _validate_mcp(spec: Any) -> tuple[str, list[str]]:
    from data_formulator.mcp_servers import config as mcp_config

    if not mcp_config.mcp_available():
        raise ValueError("MCP servers are available only in the single-user local app")
    if not isinstance(spec, dict):
        raise ValueError('An MCP file is a JSON object: {"mcpServers": {...}}')
    unknown = sorted(set(spec) - {"mcpServers", "approval"})
    if unknown:
        raise ValueError(f"Unknown key(s) {unknown}; an MCP file has mcpServers and approval")
    servers = spec.get("mcpServers") or {}
    if not isinstance(servers, dict) or len(servers) > MAX_MCP_SERVERS:
        raise ValueError(f"mcpServers must be an object of at most {MAX_MCP_SERVERS} servers")
    approval = spec.get("approval")
    if approval is not None and approval not in mcp_config.MODES:
        raise ValueError(f"approval must be one of {list(mcp_config.MODES)}")
    if not servers and approval is None:
        raise ValueError("Name a server to add or change, or an approval mode")
    warnings = []
    for name, entry in servers.items():
        if not isinstance(name, str) or not name.strip() or len(name) > 64:
            raise ValueError("Each server needs a name of up to 64 characters")
        if not isinstance(entry, dict):
            raise ValueError(f"{name}: each server is an object")
        if "url" in entry or "command" in entry:
            server = mcp_server_definition(name, entry)
            if server["transport"] == "stdio":
                warnings.append(f"{name} runs a local command on the user's machine, outside any sandbox.")
            continue
        unknown = sorted(set(entry) - _MCP_CHANGE_KEYS)
        if unknown or not entry:
            raise ValueError(f"{name}: a server to add needs url or command; a change to an existing server "
                             "has only enabled and tools")
        if "enabled" in entry and not isinstance(entry["enabled"], bool):
            raise ValueError(f"{name}: enabled must be true or false")
        tools = entry.get("tools", {})
        if not isinstance(tools, dict) or any(not isinstance(value, bool) for value in tools.values()):
            raise ValueError(f"{name}: tools maps tool names to true or false")
    names = list(servers)
    if len(names) == 1:
        entry = servers[names[0]]
        title = f"Add {names[0]}" if "url" in entry or "command" in entry else names[0]
    else:
        title = "MCP servers" if names else "Tools approval"
    return title, warnings


def _mcp_status(spec: dict[str, Any], identity: str | None) -> dict[str, Any]:
    from data_formulator.mcp_servers import config as mcp_config

    config = mcp_config.read_config()
    existing = list(config["servers"].values())
    by_location = {_mcp_location(server): server for server in existing}
    by_name = {server["name"].lower(): server for server in existing}
    items = []
    for name, entry in (spec.get("mcpServers") or {}).items():
        if "url" in entry or "command" in entry:
            server = by_location.get(_mcp_location(mcp_server_definition(name, entry)))
            items.append({"name": name, "action": "add", "state": "added" if server else "to_add",
                          **({"server_id": server["id"], "server_status": server.get("status") or "not connected"}
                             if server else {}),
                          **({"error": str(server["error"])[:600]} if server and server.get("error") else {})})
            continue
        server = by_name.get(name.lower()) or config["servers"].get(name)
        if server is None:
            items.append({"name": name, "action": "change", "state": "unknown",
                          "note": "No MCP server has this name; list_mcp_servers lists them."})
            continue
        tools = {tool["name"]: tool for tool in server.get("tools", [])}
        unknown = [tool for tool in entry.get("tools", {}) if tool not in tools]
        pending = ("enabled" in entry and entry["enabled"] != server.get("enabled", True)) or any(
            tool in tools and enabled != tools[tool].get("enabled", True) for tool, enabled in entry.get("tools", {}).items())
        items.append({"name": name, "action": "change", "server_id": server["id"],
                      "state": "pending" if pending else "applied",
                      **({"unknown_tools": unknown} if unknown else {})})
    result: dict[str, Any] = {"servers": items}
    if spec.get("approval") is not None:
        current = mcp_config.mcp_mode()
        result["approval"] = {"wanted": spec["approval"], "current": current,
                              "state": "applied" if current == spec["approval"] else "pending"}
    done = all(item["state"] in ("added", "applied") for item in items) and \
        result.get("approval", {}).get("state", "applied") == "applied"
    result["state"] = "applied" if done else "pending"
    return result


# -- workflows --------------------------------------------------------------------------------------

def _workflow_definition(spec: dict[str, Any]) -> dict[str, Any]:
    from data_formulator.workflows.instances import validate_workflow_definition

    return validate_workflow_definition({key: value for key, value in spec.items() if key != "revises"}, authored=True)


def _validate_workflow(spec: Any) -> tuple[str, list[str]]:
    from data_formulator.analyst.skills.configure.automation import _schedule_issues, workflows_unavailable

    if workflows_unavailable():
        raise ValueError("Workflows require local or managed mode")
    revises = spec.get("revises")
    if revises is not None and (not isinstance(revises, str) or not revises.strip()):
        raise ValueError("revises must be the workflows:// path of the user's saved workflow")
    definition = _workflow_definition(spec)
    warnings: list[str] = []
    if "schedule" in definition:
        issues, error = _schedule_issues(definition)
        if error:
            raise ValueError(error)
        warnings.extend(issues)
    return definition["name"], warnings


def _matches(draft: dict[str, Any], saved: dict[str, Any], *, revising: bool) -> bool:
    """Whether a saved definition is the draft, allowing what the Save dialog may change: the name, and the
    schedule's machine values (timezone, model, language) the draft leaves out. A draft revising a saved
    workflow without a schedule removes it."""
    def body(definition: dict[str, Any]) -> dict[str, Any]:
        return {key: value for key, value in definition.items() if key not in ("name", "schedule")}

    if body(draft) != body(saved):
        return False
    if "schedule" not in draft:
        return not (revising and "schedule" in saved)
    saved_schedule = saved.get("schedule") or {}
    if "every" in draft["schedule"]:
        # Omitting restrictions means all day, every day, not the saved schedule's previous window.
        for key in ("start_time", "end_time", "weekdays"):
            if draft["schedule"].get(key) != saved_schedule.get(key):
                return False
    return "schedule" in saved and all(saved_schedule.get(key) == value for key, value in draft["schedule"].items())


def _workflow_status(spec: dict[str, Any], identity: str | None) -> dict[str, Any]:
    from data_formulator.analyst.skills.configure.automation import store_path
    from data_formulator.datalake.workspace import get_user_home
    from data_formulator.workflows.instances import WorkflowStore, parse_definition

    if not identity:
        return {"state": "not_saved"}
    store = WorkflowStore(get_user_home(identity))
    saved = {item["path"]: item for item in store.list_all() if item.get("origin") == "user" and "error" not in item}
    # A proposal is not a saved definition yet: the dialog supplies the model and timezone.
    draft = _workflow_definition(spec)
    revises = store_path(spec.get("revises")) if spec.get("revises") else None

    def same(path: str) -> bool:
        try:
            return _matches(draft, parse_definition(store.read(path)), revising=revises is not None)
        except (ValueError, OSError):
            return False

    if revises:
        target = saved.get(revises)
        if target is None:
            return {"state": "unknown_target", "revises": spec["revises"],
                    "note": "Not one of the user's saved workflows; list workflows:// to find it."}
        return {"state": "saved" if same(revises) else "unsaved", "path": f"workflows://{revises}", "name": target["name"]}
    match = next((path for path in saved if same(path)), None)
    return {"state": "saved", "path": f"workflows://{match}", "name": saved[match]["name"]} if match else {"state": "not_saved"}


_VALIDATORS = {"connection": _validate_connection, "mcp": _validate_mcp, "workflow": _validate_workflow}
_STATUS = {"connection": _connection_status, "mcp": _mcp_status, "workflow": _workflow_status}
