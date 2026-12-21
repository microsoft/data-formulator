# Copyright (c) Microsoft Corporation.
# Licensed under the MIT License.

"""Per-user model endpoint history and encrypted account connections."""

from __future__ import annotations

import base64
import hashlib
import json
import logging
import os
import secrets
import subprocess
import sys
import tempfile
import threading
import time
from pathlib import Path
from concurrent.futures import ThreadPoolExecutor
from uuid import UUID
from urllib.parse import urlencode, urlsplit

import requests as http
from filelock import FileLock
from flask import Blueprint, Response, request

from data_formulator.auth.github_device_flow import GitHubDeviceFlow, connection_lock, connection_vault
from data_formulator.auth.identity import get_identity_id, is_local_mode
from data_formulator.auth.vault import get_credential_vault
from data_formulator.datalake.workspace import get_data_formulator_home, get_user_home
from data_formulator.error_handler import json_ok
from data_formulator.errors import AppError, ErrorCode


model_endpoints_bp = Blueprint("model_endpoints", __name__, url_prefix="/api/model-endpoints")


@model_endpoints_bp.before_request
def enforce_user_model_creation_policy():
    from data_formulator.configuration import user_models_disabled
    if request.endpoint in {
        'model_endpoints.remember_model_endpoint',
        'model_endpoints.start_copilot_connection',
        'model_endpoints.poll_copilot_connection',
        'model_endpoints.start_chatgpt_connection',
        'model_endpoints.start_openrouter_connection',
        'model_endpoints.openrouter_connection_callback',
        'model_endpoints.list_provider_models',
    } and user_models_disabled():
        raise AppError(ErrorCode.ACCESS_DENIED, 'Custom models are disabled. Select a server-configured model.')


_FILENAME = "model_endpoints.json"
_MAX_ENTRIES = 20
_MAX_FIELD_LENGTH = 2048
_FIELDS = ("endpoint", "model", "api_base", "api_version", "auth_mode")
_lock = threading.Lock()
_OPENROUTER_BASE = "https://openrouter.ai/api/v1"
_CONNECTION_KEY = "model-connection:openrouter"
_FLOW_KEY = "model-connection-flow:openrouter"
_FLOW_INDEX = "model-oauth-callbacks"
_FLOW_TTL = 600
_COPILOT_CONNECTION_KEY = "model-connection:github_copilot"
_COPILOT_FLOW_KEY = "model-connection-flow:github_copilot"
_COPILOT_CLIENT_ID = "Iv1.b507a08c87ecfe98"
_COPILOT_FLOW = GitHubDeviceFlow(_COPILOT_FLOW_KEY, lambda: os.environ.get("GITHUB_COPILOT_CLIENT_ID", _COPILOT_CLIENT_ID),
                                 "read:user")
_CHATGPT_CONNECTION_KEY = "model-connection:chatgpt"
_CHATGPT_FLOW_KEY = "model-connection-flow:chatgpt"
_COPILOT_BASES = {"https://api.githubcopilot.com", "https://api.individual.githubcopilot.com",
                  "https://api.business.githubcopilot.com", "https://api.enterprise.githubcopilot.com"}


def _azure_catalog_cli(arguments: list[str]):
    from data_formulator.auth.azure_cli import find_azure_cli

    if not is_local_mode():
        raise AppError(ErrorCode.ACCESS_DENIED, "Azure CLI discovery is only available in local mode.")
    executable = find_azure_cli()
    if not executable:
        raise AppError(ErrorCode.CONNECTOR_ERROR, "Azure CLI was not found. Install it and sign in first.")
    options = {"creationflags": subprocess.CREATE_NO_WINDOW} if sys.platform == "win32" else {}
    try:
        result = subprocess.run(
            [executable, *arguments, "--only-show-errors", "--output", "json"],
            stdin=subprocess.DEVNULL, stdout=subprocess.PIPE, stderr=subprocess.PIPE,
            text=True, timeout=45, env=dict(os.environ, AZURE_CORE_NO_COLOR="true"), **options,
        )
    except (OSError, subprocess.TimeoutExpired):
        raise AppError(ErrorCode.SERVICE_UNAVAILABLE, "Azure discovery timed out or could not start. Retry or enter the endpoint manually.") from None
    if result.returncode:
        error = result.stderr.lower()
        if "authorizationfailed" in error or "forbidden" in error:
            raise AppError(ErrorCode.ACCESS_DENIED, "You do not have permission to list these Azure resources. You can still enter an endpoint manually.")
        if "az login" in error or "interaction_required" in error or "aadsts" in error:
            raise AppError(ErrorCode.AUTH_REQUIRED, "Sign in with Azure CLI for the intended tenant, then retry.")
        raise AppError(ErrorCode.SERVICE_UNAVAILABLE, "Could not list Azure resources. Retry or enter the endpoint manually.")
    try:
        return json.loads(result.stdout)
    except ValueError:
        raise AppError(ErrorCode.SERVICE_UNAVAILABLE, "Azure CLI returned an invalid discovery response.") from None


@model_endpoints_bp.route("/azure/subscriptions", methods=["POST"])
def list_azure_subscriptions():
    _connection_body()
    account = _azure_catalog_cli(["account", "show"])
    subscriptions = _azure_catalog_cli(["account", "list"])
    if not isinstance(account, dict) or not isinstance(subscriptions, list):
        raise AppError(ErrorCode.SERVICE_UNAVAILABLE, "Azure CLI returned an invalid subscription list.")
    return json_ok({"subscriptions": [
        {"id": item["id"], "name": item.get("name") or item["id"]}
        for item in subscriptions if isinstance(item, dict) and item.get("id")
        and item.get("state") == "Enabled" and item.get("tenantId") == account.get("tenantId")
    ], "default_subscription": account.get("id")})


@model_endpoints_bp.route("/azure/kusto-clusters", methods=["POST"])
def list_azure_kusto_clusters():
    body = _connection_body()
    try:
        subscription = str(UUID(body.get("subscription_id", "")))
    except (ValueError, TypeError, AttributeError):
        raise AppError(ErrorCode.INVALID_REQUEST, "Select a valid Azure subscription.") from None
    resource_path = f"/subscriptions/{subscription}/providers/Microsoft.Kusto/clusters"
    url = f"https://management.azure.com{resource_path}?api-version=2024-04-13"
    clusters = []
    seen = set()
    while url:
        parsed = urlsplit(url)
        if (parsed.scheme != "https" or parsed.netloc != "management.azure.com"
                or parsed.path.lower() != resource_path.lower() or url in seen or len(seen) >= 20):
            raise AppError(ErrorCode.SERVICE_UNAVAILABLE, "Azure cluster discovery returned invalid pagination. Enter a cluster URL manually.")
        seen.add(url)
        result = _azure_catalog_cli(["rest", "--method", "get", "--url", url])
        if not isinstance(result, dict) or not isinstance(result.get("value"), list):
            raise AppError(ErrorCode.SERVICE_UNAVAILABLE, "Azure returned an invalid cluster list.")
        for cluster in result["value"]:
            if not isinstance(cluster, dict):
                continue
            properties = cluster.get("properties") or {}
            if not isinstance(properties, dict):
                continue
            uri = properties.get("uri")
            if not isinstance(uri, str) or not uri.startswith("https://"):
                continue
            cluster_id = cluster.get("id")
            if not isinstance(cluster_id, str):
                continue
            segments = cluster_id.split("/")
            clusters.append({
                "id": cluster_id, "name": cluster.get("name") or uri,
                "uri": uri.rstrip("/"), "region": cluster.get("location") or "",
                "resource_group": segments[4] if len(segments) > 4 else "",
                "state": properties.get("state") or properties.get("provisioningState") or "",
            })
        url = result.get("nextLink")
        if url is not None and not isinstance(url, str):
            raise AppError(ErrorCode.SERVICE_UNAVAILABLE, "Azure returned invalid cluster pagination.")
    return json_ok({"clusters": sorted(clusters, key=lambda item: (item["name"].casefold(), item["id"]))})


@model_endpoints_bp.route("/azure/deployments", methods=["POST"])
def list_azure_deployments():
    body = _connection_body()
    try:
        subscription = str(UUID(body.get("subscription_id", "")))
    except (ValueError, TypeError, AttributeError):
        raise AppError(ErrorCode.INVALID_REQUEST, "Select a valid Azure subscription.") from None
    accounts = _azure_catalog_cli(["cognitiveservices", "account", "list", "--subscription", subscription])
    if not isinstance(accounts, list):
        raise AppError(ErrorCode.SERVICE_UNAVAILABLE, "Azure CLI returned an invalid resource list.")
    resources = [account for account in accounts if isinstance(account, dict)
                 and account.get("kind") in ("OpenAI", "AIServices")]

    def discover(account):
        name, group = account.get("name"), account.get("resourceGroup")
        properties = account.get("properties") or {}
        endpoints = properties.get("endpoints") or {}
        candidates = [properties.get("endpoint"), *endpoints.values()]
        endpoint = next((value.rstrip("/") for value in candidates if isinstance(value, str)
                         and urlsplit(value).scheme == "https"
                         and (urlsplit(value).hostname or "").endswith(".openai.azure.com")), None)
        if endpoint is None:
            endpoint = next((value.rstrip("/") for value in candidates if isinstance(value, str)
                             and urlsplit(value).scheme == "https"
                             and (urlsplit(value).hostname or "").endswith(".services.ai.azure.com")), None)
        if not name or not group or not endpoint:
            return [], f"{name or 'Resource'}: no supported public Azure endpoint was found."
        try:
            deployments = _azure_catalog_cli([
                "cognitiveservices", "account", "deployment", "list",
                "--subscription", subscription, "--resource-group", group, "--name", name,
            ])
            if not isinstance(deployments, list):
                raise AppError(ErrorCode.SERVICE_UNAVAILABLE, "Invalid deployment list.")
        except AppError as error:
            return [], f"{name}: {error.message}"
        models = []
        for deployment in deployments:
            if not isinstance(deployment, dict):
                continue
            details = deployment.get("properties") or {}
            model = details.get("model") or {}
            if details.get("provisioningState") != "Succeeded" or model.get("format") != "OpenAI" or not deployment.get("name"):
                continue
            models.append({
                "id": deployment.get("id") or f"{account.get('id')}/{deployment['name']}",
                "deployment": deployment["name"], "model": model.get("name") or deployment["name"],
                "resource": name, "resource_group": group, "api_base": endpoint,
                "region": account.get("location", ""),
            })
        return models, None

    with ThreadPoolExecutor(max_workers=4) as executor:
        results = list(executor.map(discover, resources))
    return json_ok({
        "models": sorted([model for models, _ in results for model in models], key=lambda model: (model["resource"], model["deployment"])),
        "warnings": [warning for _, warning in results if warning],
    })


def _copilot_get(url: str, token: str) -> dict:
    from litellm.llms.github_copilot.common_utils import get_copilot_default_headers

    try:
        if url.startswith("https://api.github.com/"):
            headers = {
                "accept": "application/json",
                "content-type": "application/json",
                "editor-version": "vscode/1.85.1",
                "editor-plugin-version": "copilot/1.155.0",
                "user-agent": "GithubCopilot/1.155.0",
                "Authorization": "token " + token,
            }
        else:
            headers = get_copilot_default_headers(token)
        response = http.get(url, headers=headers, timeout=20, allow_redirects=False)
        if response.status_code in (401, 403):
            stage = ("Copilot token exchange" if url.endswith("/copilot_internal/v2/token")
                     else "GitHub profile lookup" if url == "https://api.github.com/user" else "Copilot model access")
            raise AppError(ErrorCode.AUTH_EXPIRED,
                           f"{stage} was rejected (HTTP {response.status_code}). "
                           "GitHub sign-in alone does not confirm Copilot access. Check account access and organization policies, then reconnect.")
        if response.status_code != 200:
            raise ValueError("Copilot unavailable")
        result = response.json()
        if not isinstance(result, dict):
            raise ValueError("Invalid Copilot response")
        return result
    except (http.RequestException, ValueError):
        raise AppError(ErrorCode.SERVICE_UNAVAILABLE, "Could not contact GitHub Copilot. Try again.") from None


def _copilot_credentials(access_token: str) -> dict:
    result = _copilot_get("https://api.github.com/copilot_internal/v2/token", access_token)
    endpoints = result.get("endpoints") or {}
    api_base = endpoints.get("api", "https://api.githubcopilot.com") if isinstance(endpoints, dict) else None
    if (not isinstance(api_base, str) or api_base not in _COPILOT_BASES
            or not isinstance(result.get("token"), str) or not result["token"]
            or not isinstance(result.get("expires_at"), int) or result["expires_at"] <= time.time() + 60):
        raise AppError(ErrorCode.SERVICE_UNAVAILABLE, "Invalid GitHub Copilot credentials or unsupported API host.")
    return {"api_key": result["token"], "expires_at": result["expires_at"], "api_base": api_base}


def _resolve_copilot_connection(model_config: dict) -> dict:
    if (model_config.get("connection_id") != "github_copilot" or model_config.get("endpoint") != "github_copilot"
            or any(model_config.get(field) for field in ("api_base", "api_key", "api_version"))):
        raise AppError(ErrorCode.ACCESS_DENIED, "Invalid model connection configuration")
    vault = _connection_vault()
    identity = get_identity_id()
    with _connection_lock():
        stored = vault.retrieve(identity, _COPILOT_CONNECTION_KEY)
    if not stored or not stored.get("access_token"):
        raise AppError(ErrorCode.AUTH_REQUIRED, "Connect GitHub Copilot in Select Model")
    if stored.get("expires_at", 0) <= time.time() + 60:
        credentials = _copilot_credentials(stored["access_token"])
        with _connection_lock():
            current = vault.retrieve(identity, _COPILOT_CONNECTION_KEY)
            if not current or current.get("id") != stored.get("id"):
                raise AppError(ErrorCode.AUTH_REQUIRED, "GitHub Copilot connection changed. Try again.")
            stored.update(credentials)
            vault.store(identity, _COPILOT_CONNECTION_KEY, stored)
    if stored.get("api_base") not in _COPILOT_BASES:
        raise AppError(ErrorCode.ACCESS_DENIED, "Invalid GitHub Copilot API host")
    resolved = {**model_config, "api_key": stored["api_key"], "api_base": stored["api_base"]}
    model = model_config.get("model")
    if model:
        api_types = stored.get("model_api_types", {})
        if model not in api_types:
            _, api_types = _load_copilot_catalog(resolved)
        if model not in api_types:
            raise AppError(ErrorCode.INVALID_REQUEST, "This Copilot model is unavailable or uses an unsupported API. Refresh the model list.")
        resolved["api_type"] = api_types[model]
    return resolved


@model_endpoints_bp.route("/connections/github_copilot/poll", methods=["POST"])
def poll_copilot_connection():
    body = _connection_body()
    vault = _connection_vault()
    identity = get_identity_id()

    def connect(access_token: str, _response: dict | None = None) -> dict:
        credentials = _copilot_credentials(access_token)
        profile = _copilot_get("https://api.github.com/user", access_token)
        return {"access_token": access_token, **credentials,
                "login": profile.get("login") if isinstance(profile.get("login"), str) else None}

    def commit(connection: dict) -> None:
        vault.store(identity, _COPILOT_CONNECTION_KEY, {"id": body.get("flow_id"), **connection})

    flow = _COPILOT_FLOW.poll(identity, body.get("flow_id"), connect, commit)
    return json_ok({"id": "github_copilot", "flow": flow})


def _load_copilot_catalog(config: dict) -> tuple[list[dict], dict[str, str]]:
    result = _copilot_get(config["api_base"] + "/models", config["api_key"])
    if not isinstance(result.get("data"), list):
        raise AppError(ErrorCode.SERVICE_UNAVAILABLE, "Could not load GitHub Copilot models. Try again.")
    models = []
    api_types = {}
    for model in result["data"]:
        if not isinstance(model, dict) or not isinstance(model.get("id"), str) or not model["id"]:
            continue
        capabilities = model.get("capabilities") or {}
        supports = capabilities.get("supports") if isinstance(capabilities, dict) else None
        endpoints = model.get("supported_endpoints")
        policy = model.get("policy") or {}
        if (isinstance(supports, dict) and capabilities.get("type") == "chat" and supports.get("tool_calls") is True
                and isinstance(endpoints, list) and any(endpoint in endpoints for endpoint in ("/chat/completions", "/responses"))
                and isinstance(policy, dict) and policy.get("state") != "disabled"):
            models.append({"id": model["id"], "name": model["name"] if isinstance(model.get("name"), str) else model["id"]})
            api_types[model["id"]] = "chat_completions" if "/chat/completions" in endpoints else "responses"
    return models, api_types


@model_endpoints_bp.route("/connections/github_copilot/models", methods=["GET"])
def list_copilot_models():
    config = _resolve_copilot_connection({"endpoint": "github_copilot", "connection_id": "github_copilot"})
    vault = _connection_vault()
    identity = get_identity_id()
    with _connection_lock():
        before = vault.retrieve(identity, _COPILOT_CONNECTION_KEY)
    models, api_types = _load_copilot_catalog(config)
    with _connection_lock():
        stored = vault.retrieve(identity, _COPILOT_CONNECTION_KEY)
        if (not stored or not before or stored.get("id") != before.get("id")
            or before.get("api_key") != config["api_key"]):
            raise AppError(ErrorCode.AUTH_REQUIRED, "GitHub Copilot connection changed. Try again.")
        stored["model_api_types"] = api_types
        vault.store(identity, _COPILOT_CONNECTION_KEY, stored)
    return json_ok({"models": sorted(models, key=lambda model: model["name"].casefold()),
                    "connection": {"login": stored.get("login") if stored else None,
                                   "settings_url": "https://github.com/settings/copilot"}})


@model_endpoints_bp.route("/connections/github_copilot/start", methods=["POST"])
def start_copilot_connection():
    _connection_body()
    return json_ok(_COPILOT_FLOW.start(get_identity_id()))


@model_endpoints_bp.route("/connections/github_copilot", methods=["GET"])
def copilot_connection_status():
    identity = get_identity_id()
    flow = _COPILOT_FLOW.current(identity)
    with _connection_lock():
        connected = bool(_connection_vault().retrieve(identity, _COPILOT_CONNECTION_KEY))
    return json_ok({"id": "github_copilot", "connected": connected,
                    "flow": {"id": flow["id"], "status": flow["status"]} if flow else None})


@model_endpoints_bp.route("/connections/github_copilot/cancel", methods=["POST"])
def cancel_copilot_connection():
    body = _connection_body()
    _COPILOT_FLOW.cancel(get_identity_id(), body.get("flow_id"))
    return json_ok({})


@model_endpoints_bp.route("/connections/github_copilot/disconnect", methods=["POST"])
def disconnect_copilot_connection():
    _connection_body()
    vault = _connection_vault()
    identity = get_identity_id()
    with _connection_lock():
        vault.delete(identity, _COPILOT_FLOW_KEY)
        vault.delete(identity, _COPILOT_CONNECTION_KEY)
    return json_ok({})


_connection_lock = connection_lock


@model_endpoints_bp.after_request
def protect_model_connection_response(response):
    if "/connections/" in request.path:
        response.headers["Cache-Control"] = "no-store"
        response.headers["Referrer-Policy"] = "no-referrer"
    return response


_connection_vault = connection_vault


def resolve_model_connection(model_config: dict) -> dict:
    if model_config.get("endpoint") == "chatgpt" or model_config.get("connection_id") == "chatgpt":
        return _resolve_chatgpt_connection(model_config)
    if model_config.get("endpoint") == "github_copilot" or model_config.get("connection_id") == "github_copilot":
        return _resolve_copilot_connection(model_config)
    if not model_config.get("connection_id") and model_config.get("auth_mode") != "account":
        return model_config
    if (model_config.get("connection_id") != "openrouter"
            or model_config.get("endpoint") != "openrouter"
            or model_config.get("api_base") not in (None, "", _OPENROUTER_BASE)
            or model_config.get("api_key") or model_config.get("api_version")):
        raise AppError(ErrorCode.ACCESS_DENIED, "Invalid model connection configuration")
    stored = _connection_vault().retrieve(get_identity_id(), _CONNECTION_KEY)
    if not stored or not stored.get("api_key"):
        raise AppError(ErrorCode.AUTH_REQUIRED, "Connect your OpenRouter account in Select Model")
    return {**model_config, "api_key": stored["api_key"], "api_base": _OPENROUTER_BASE}


# ── ChatGPT: Sign in with ChatGPT (open-source plan usage) ──────────────
# https://developers.openai.com/siwc/token-sharing-open-source/sign-in
# First sign-in registers this installation as its own client with
# `dynamic_agent_client`; OpenAI returns an issued client ID that every later
# sign-in for that account reuses. The browser returns to a loopback callback
# on this server, so this works only when Data Formulator runs locally.
# Inference goes to the public Responses API with store=false and stream=true.

_SIWC_ISSUER = "https://auth.openai.com"
_SIWC_AUTHORIZE_URL = _SIWC_ISSUER + "/api/accounts/authorize"
_SIWC_TOKEN_URL = _SIWC_ISSUER + "/api/accounts/oauth/token"
_SIWC_JWKS_URL = _SIWC_ISSUER + "/.well-known/jwks.json"
SIWC_API_BASE = "https://api.openai.com/v1"
_SIWC_SCOPES = "openid profile email offline_access resource.invoke chatgpt.tokens.use.direct"
_SIWC_PLAN_SCOPE = "chatgpt.tokens.use.direct"
# OpenAI fixes the loopback path; only the port may vary. In the local app nothing
# else serves /auth/callback (DF's own OIDC callback exists only in backend-OIDC mode).
_SIWC_CALLBACK_PATH = "/auth/callback"
_SIWC_AGENT_NAME = "Data Formulator"
_SIWC_REGISTRATION_KEY = "model-connection-registration:chatgpt"
_SIWC_REGISTRATION_VERSION = 2
_siwc_jwks_client = None
_siwc_logger = logging.getLogger("data_formulator.chatgpt_sign_in")


def _siwc_redirect_uri(origin: str) -> str:
    """Loopback callback on this server: OpenAI accepts only http://127.0.0.1 with a varying port."""
    parsed = urlsplit(_callback_origin(origin))
    if not is_local_mode() or parsed.hostname not in {"localhost", "127.0.0.1", "::1"}:
        raise AppError(ErrorCode.ACCESS_DENIED, "Sign in with ChatGPT works only in the local Data Formulator app.")
    port = parsed.port or (443 if parsed.scheme == "https" else 80)
    return f"http://127.0.0.1:{port}{_SIWC_CALLBACK_PATH}"


def _siwc_token_request(payload: dict) -> dict:
    try:
        response = http.post(_SIWC_TOKEN_URL, data={**payload, "resource": SIWC_API_BASE},
                             timeout=20, allow_redirects=False)
        if response.status_code in (400, 401, 403):
            # The error body names the rejected field; the fingerprint shows what was sent, without secrets.
            sent = {key: (value if key in ("grant_type", "client_id", "redirect_uri") else f"<{len(value)} chars>")
                    for key, value in payload.items()}
            _siwc_logger.warning("ChatGPT token request rejected: HTTP %s %s; sent %s",
                                 response.status_code, response.text[:500], sent)
            raise AppError(ErrorCode.AUTH_REQUIRED, "ChatGPT sign-in expired. Sign in with ChatGPT again.")
        if response.status_code != 200:
            raise ValueError(f"Token endpoint HTTP {response.status_code}")
        result = response.json()
        if not isinstance(result, dict) or not isinstance(result.get("access_token"), str):
            raise ValueError("Token response has no access token")
        return result
    except (http.RequestException, ValueError):
        raise AppError(ErrorCode.SERVICE_UNAVAILABLE, "Could not contact ChatGPT. Try again.") from None


def _siwc_claims(id_token: str, client_id: str, nonce: str | None = None) -> dict:
    """Verify an ID token's signature, issuer, audience, expiry and (on sign-in) nonce."""
    import jwt

    global _siwc_jwks_client
    try:
        if _siwc_jwks_client is None:
            _siwc_jwks_client = jwt.PyJWKClient(_SIWC_JWKS_URL, cache_keys=True)
        key = _siwc_jwks_client.get_signing_key_from_jwt(id_token).key
        claims = jwt.decode(id_token, key, algorithms=["RS256"], audience=client_id, issuer=_SIWC_ISSUER)
    except jwt.PyJWTError as error:
        _siwc_logger.warning("ChatGPT ID token rejected: %s: %s", type(error).__name__, error)
        raise AppError(ErrorCode.AUTH_REQUIRED, "ChatGPT sign-in could not be verified. Try again.") from None
    if (nonce is not None and claims.get("nonce") != nonce) or not isinstance(claims.get("sub"), str):
        _siwc_logger.warning("ChatGPT ID token rejected: nonce %s, subject %s",
                             "matches" if claims.get("nonce") == nonce else "missing or different",
                             "present" if isinstance(claims.get("sub"), str) else "missing")
        raise AppError(ErrorCode.AUTH_REQUIRED, "ChatGPT sign-in could not be verified. Try again.")
    return claims


def _siwc_credentials(tokens: dict, previous: dict | None = None) -> dict:
    scopes = (tokens.get("scope") or " ".join((previous or {}).get("scopes", []))).split()
    expires_in = tokens.get("expires_in")
    if not isinstance(expires_in, (int, float)) or expires_in <= 60:
        raise AppError(ErrorCode.SERVICE_UNAVAILABLE, "Invalid ChatGPT credentials")
    refresh = tokens.get("refresh_token") or (previous or {}).get("refresh_token")
    if not isinstance(refresh, str) or not refresh:
        raise AppError(ErrorCode.SERVICE_UNAVAILABLE, "Invalid ChatGPT credentials")
    return {"access_token": tokens["access_token"], "refresh_token": refresh,
            "expires_at": time.time() + expires_in, "scopes": scopes}


def _chatgpt_connection_details(stored: dict) -> dict:
    label = next((value for value in (stored.get("email"), stored.get("name"))
                  if isinstance(value, str) and value.strip()), None)
    return {"settings_url": "https://chatgpt.com/#settings", "account_label": label}


def _siwc_connection(stored: dict | None) -> dict | None:
    """A connection from this sign-in flow; credentials from the retired device-code flow don't count."""
    return stored if stored and stored.get("client_id") and stored.get("subject") else None


def _resolve_chatgpt_connection(model_config: dict) -> dict:
    if (model_config.get("endpoint") != "chatgpt" or model_config.get("connection_id") != "chatgpt"
            or any(model_config.get(field) for field in ("api_base", "api_key", "api_version"))):
        raise AppError(ErrorCode.ACCESS_DENIED, "Invalid model connection configuration")
    with _connection_lock():
        vault = _connection_vault()
        identity = get_identity_id()
        stored = _siwc_connection(vault.retrieve(identity, _CHATGPT_CONNECTION_KEY))
        if not stored:
            raise AppError(ErrorCode.AUTH_REQUIRED, "Sign in with ChatGPT in Select Model")
        if stored["expires_at"] <= time.time() + 60:
            tokens = _siwc_token_request({"grant_type": "refresh_token", "client_id": stored["client_id"],
                                          "refresh_token": stored["refresh_token"]})
            stored.update(_siwc_credentials(tokens, stored))
            vault.store(identity, _CHATGPT_CONNECTION_KEY, stored)
        if _SIWC_PLAN_SCOPE not in stored["scopes"]:
            raise AppError(ErrorCode.AUTH_REQUIRED, "Allow ChatGPT plan usage for Data Formulator, then sign in again.")
    # The public Responses API, authorized by the user's OAuth token; every request streams.
    return {**model_config, "endpoint": "openai", "api_key": stored["access_token"],
            "api_base": SIWC_API_BASE, "api_type": "responses", "stream_only": True}


@model_endpoints_bp.route("/connections/chatgpt/start", methods=["POST"])
def start_chatgpt_connection():
    body = _connection_body()
    redirect_uri = _siwc_redirect_uri(str(body.get("origin", "")))
    identity, vault = get_identity_id(), _connection_vault()
    state, nonce, verifier = secrets.token_urlsafe(32), secrets.token_urlsafe(32), secrets.token_urlsafe(32)
    challenge = base64.urlsafe_b64encode(hashlib.sha256(verifier.encode("ascii")).digest()).rstrip(b"=").decode("ascii")
    with _connection_lock():
        registration = vault.retrieve(identity, _SIWC_REGISTRATION_KEY) or {}
        if registration.get("version") != _SIWC_REGISTRATION_VERSION:
            # Clients registered before DF stopped sending ext_agent_host_id can't complete an exchange.
            registration = {}
        flow = vault.retrieve(identity, _CHATGPT_FLOW_KEY)
        if flow:
            vault.delete(_FLOW_INDEX, flow["id"])
        vault.store(identity, _CHATGPT_FLOW_KEY, {
            "id": state, "nonce": nonce, "verifier": verifier, "redirect_uri": redirect_uri,
            "client_id": registration.get("client_id"), "expires_at": time.time() + _FLOW_TTL, "status": "pending",
        })
        vault.store(_FLOW_INDEX, state, {"identity": identity, "provider": "chatgpt"})
    params = {
        "response_type": "code", "redirect_uri": redirect_uri, "scope": _SIWC_SCOPES, "resource": SIWC_API_BASE,
        "state": state, "nonce": nonce, "code_challenge_method": "S256", "code_challenge": challenge,
    }
    # No ext_agent_host_id: OpenAI's reference client sends it only for "a compatible authorization
    # deployment", and with it the public authorization server rejected the code exchange (invalid_grant).
    if registration.get("client_id"):
        params["client_id"] = registration["client_id"]
        if registration.get("email"):
            params["login_hint"] = registration["email"]
    else:
        params.update(client_id="dynamic_agent_client", agent_name_hint=_SIWC_AGENT_NAME)
    return json_ok({"flow_id": state, "authorization_url": _SIWC_AUTHORIZE_URL + "?" + urlencode(params),
                    "expires_in": _FLOW_TTL})


def _auth_callback_page(title: str, message: str, flow_id: str, success: bool) -> Response:
    nonce = secrets.token_urlsafe(16)
    channel_name = json.dumps(f"df-model-auth:{flow_id}").replace("<", "\\u003c")
    script = f"""
history.replaceState(null, '', location.pathname);
try {{
    const channel = new BroadcastChannel({channel_name});
    channel.postMessage({{type: 'complete'}});
    channel.close();
}} catch {{}}
if ({json.dumps(success)}) window.close();
"""
    return Response(
        '<!doctype html><html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width">'
        f'<title>{title}</title></head><body><p>' + message + '</p>'
        '<a href="/">Return to Data Formulator</a>'
        f'<script nonce="{nonce}">{script}</script></body></html>',
        content_type="text/html; charset=utf-8",
        headers={"Cache-Control": "no-store", "Referrer-Policy": "no-referrer",
                 "Content-Security-Policy": f"default-src 'none'; script-src 'nonce-{nonce}'; base-uri 'none'; frame-ancestors 'none'"},
    )


chatgpt_callback_bp = Blueprint("chatgpt_callback", __name__)


@chatgpt_callback_bp.route(_SIWC_CALLBACK_PATH, methods=["GET"])
def chatgpt_connection_callback():
    from data_formulator.configuration import user_models_disabled
    if user_models_disabled():
        raise AppError(ErrorCode.ACCESS_DENIED, 'Custom models are disabled. Select a server-configured model.')
    vault = _connection_vault()
    state = request.args.get("state", "")
    with _connection_lock():
        index = vault.retrieve(_FLOW_INDEX, state) if state else None
        identity = index.get("identity") if index and index.get("provider") == "chatgpt" else None
        flow = vault.retrieve(identity, _CHATGPT_FLOW_KEY) if identity else None
        if not flow or flow["id"] != state or flow["expires_at"] < time.time() or flow["status"] != "pending":
            raise AppError(ErrorCode.INVALID_REQUEST, "Authorization expired or was cancelled. Start again in Select Model.")
        flow["status"] = "exchanging"
        vault.store(identity, _CHATGPT_FLOW_KEY, flow)
        vault.delete(_FLOW_INDEX, state)
        registration = vault.retrieve(identity, _SIWC_REGISTRATION_KEY) or {}
    connection, message = None, "ChatGPT sign-in failed. Return to Select Model and try again."
    try:
        if request.args.get("error"):
            if request.args.get("error") == "access_denied":
                message = ("ChatGPT sign-in was cancelled. Using your plan in Data Formulator needs a ChatGPT "
                           "Plus or Pro plan; other plans and workspaces can't allow it yet.")
            raise ValueError("Authorization denied")
        code = request.args.get("code", "")
        returned_client = request.args.get("client_id", "")
        client_id = flow.get("client_id") or returned_client
        if flow.get("client_id") and returned_client and returned_client != flow["client_id"]:
            raise ValueError("Client mismatch")
        if not code or len(code) > 4096 or not client_id or client_id == "dynamic_agent_client":
            raise ValueError("Incomplete authorization")
        if not flow.get("client_id"):
            # Keep the new registration even if the exchange fails, so a retry reuses it.
            with _connection_lock():
                vault.store(identity, _SIWC_REGISTRATION_KEY, {"version": _SIWC_REGISTRATION_VERSION, "client_id": client_id})
            registration = {"client_id": client_id}
        tokens = _siwc_token_request({"grant_type": "authorization_code", "client_id": client_id, "code": code,
                                      "code_verifier": flow["verifier"], "redirect_uri": flow["redirect_uri"]})
        if not isinstance(tokens.get("id_token"), str):
            raise ValueError("Missing ID token")
        claims = _siwc_claims(tokens["id_token"], client_id, flow["nonce"])
        if registration.get("subject") and registration.get("client_id") == client_id and registration["subject"] != claims["sub"]:
            raise ValueError("A different ChatGPT account")
        credentials = _siwc_credentials(tokens)
        if _SIWC_PLAN_SCOPE not in credentials["scopes"]:
            message = "ChatGPT plan usage wasn't allowed. Return to Select Model and allow it to use your plan."
            raise ValueError("Plan usage not granted")
        connection = {"client_id": client_id, "subject": claims["sub"], "email": claims.get("email"),
                      "name": claims.get("name"), "id_token": tokens["id_token"], **credentials}
    except (AppError, ValueError, KeyError, TypeError) as error:
        _siwc_logger.warning("ChatGPT sign-in failed: %s: %s", type(error).__name__, error)
        connection = None
    with _connection_lock():
        current = vault.retrieve(identity, _CHATGPT_FLOW_KEY)
        if not current or current["id"] != state:
            raise AppError(ErrorCode.INVALID_REQUEST, "Authorization was cancelled")
        if connection:
            vault.store(identity, _CHATGPT_CONNECTION_KEY, connection)
            vault.store(identity, _SIWC_REGISTRATION_KEY, {
                "version": _SIWC_REGISTRATION_VERSION, "client_id": connection["client_id"],
                "subject": connection["subject"], "email": connection["email"]})
        current["status"] = "connected" if connection else "error"
        for secret in ("verifier", "nonce"):
            current.pop(secret, None)
        vault.store(identity, _CHATGPT_FLOW_KEY, current)
    if connection:
        message = "ChatGPT connected. Returning to Data Formulator..."
    return _auth_callback_page("ChatGPT", message, state, bool(connection))


@model_endpoints_bp.route("/connections/chatgpt", methods=["GET"])
def chatgpt_connection_status():
    vault, identity = _connection_vault(), get_identity_id()
    with _connection_lock():
        flow = vault.retrieve(identity, _CHATGPT_FLOW_KEY)
        if flow and flow["expires_at"] <= time.time():
            vault.delete(_FLOW_INDEX, flow["id"])
            vault.delete(identity, _CHATGPT_FLOW_KEY)
            flow = None
        stored = _siwc_connection(vault.retrieve(identity, _CHATGPT_CONNECTION_KEY))
    return json_ok({"id": "chatgpt", "connected": bool(stored),
                    "connection": _chatgpt_connection_details(stored) if stored else None,
                    "flow": {"id": flow["id"], "status": flow["status"]} if flow else None})


@model_endpoints_bp.route("/connections/chatgpt/cancel", methods=["POST"])
def cancel_chatgpt_connection():
    body = _connection_body()
    vault, identity = _connection_vault(), get_identity_id()
    with _connection_lock():
        flow = vault.retrieve(identity, _CHATGPT_FLOW_KEY)
        if flow and flow["id"] == body.get("flow_id"):
            vault.delete(_FLOW_INDEX, flow["id"])
            vault.delete(identity, _CHATGPT_FLOW_KEY)
    return json_ok({})


@model_endpoints_bp.route("/connections/chatgpt/models", methods=["GET"])
def list_chatgpt_models():
    config = _resolve_chatgpt_connection({"endpoint": "chatgpt", "connection_id": "chatgpt"})
    try:
        response = http.get(SIWC_API_BASE + "/models", headers={"Authorization": "Bearer " + config["api_key"]},
                            timeout=20, allow_redirects=False)
        if response.status_code in (401, 403):
            raise AppError(ErrorCode.AUTH_REQUIRED, "ChatGPT model access was rejected. Sign in with ChatGPT again.")
        if response.status_code != 200:
            raise ValueError("Catalog unavailable")
        result = response.json()
        if not isinstance(result, dict) or not isinstance(result.get("models"), list):
            raise ValueError("Invalid catalog")
        # The account's catalog, in the server's order; only models meant for a picker.
        models = [{"id": model["slug"], "name": model.get("display_name") or model["slug"]}
                  for model in result["models"]
                  if isinstance(model, dict) and isinstance(model.get("slug"), str) and model["slug"]
                  and model.get("visibility", "list") == "list"]
        if not models:
            raise ValueError("Empty catalog")
    except (http.RequestException, ValueError):
        raise AppError(ErrorCode.SERVICE_UNAVAILABLE, "Could not load ChatGPT models. Try again.") from None
    with _connection_lock():
        stored = _connection_vault().retrieve(get_identity_id(), _CHATGPT_CONNECTION_KEY) or {}
    return json_ok({"models": models, "connection": _chatgpt_connection_details(stored)})


@model_endpoints_bp.route("/connections/chatgpt/disconnect", methods=["POST"])
def disconnect_chatgpt_connection():
    _connection_body()
    with _connection_lock():
        vault, identity = _connection_vault(), get_identity_id()
        flow = vault.retrieve(identity, _CHATGPT_FLOW_KEY)
        if flow:
            vault.delete(_FLOW_INDEX, flow["id"])
        vault.delete(identity, _CHATGPT_FLOW_KEY)
        # The registration stays, so signing in again reuses this installation's client.
        vault.delete(identity, _CHATGPT_CONNECTION_KEY)
    return json_ok({})


def _connection_body() -> dict:
    if not request.is_json or request.headers.get("X-Model-Connection") != "1":
        raise AppError(ErrorCode.INVALID_REQUEST, "Invalid model connection request")
    body = request.get_json()
    if not isinstance(body, dict):
        raise AppError(ErrorCode.INVALID_REQUEST, "Invalid model connection request")
    return body


def _callback_origin(value: str) -> str:
    parsed = urlsplit(value)
    configured = {origin.strip().rstrip("/") for origin in os.environ.get(
        "MODEL_CONNECTION_ALLOWED_ORIGINS", ""
    ).split(",") if origin.strip()}
    local = is_local_mode() and parsed.hostname in {"localhost", "127.0.0.1", "::1"}
    if (parsed.username or parsed.password or not parsed.netloc
            or parsed.path or parsed.query or parsed.fragment
            or (parsed.scheme != "https" and not (local and parsed.scheme == "http"))
            or (value != request.host_url.rstrip("/") and value not in configured and not local)):
        raise AppError(ErrorCode.ACCESS_DENIED, "Data Formulator callback origin is not allowed")
    return value


def _clear_connection_flow(vault, identity: str) -> None:
    flow = vault.retrieve(identity, _FLOW_KEY)
    if flow:
        vault.delete(_FLOW_INDEX, flow["id"])
    vault.delete(identity, _FLOW_KEY)


@model_endpoints_bp.route("/connections/openrouter/start", methods=["POST"])
def start_openrouter_connection():
    body = _connection_body()
    origin = _callback_origin(str(body.get("origin", "")))
    identity = get_identity_id()
    vault = _connection_vault()
    verifier = secrets.token_urlsafe(48)
    flow_id = secrets.token_urlsafe(32)
    challenge = base64.urlsafe_b64encode(hashlib.sha256(verifier.encode("ascii")).digest()).rstrip(b"=").decode("ascii")
    with _connection_lock():
        _clear_connection_flow(vault, identity)
        vault.store(identity, _FLOW_KEY, {
            "id": flow_id, "verifier": verifier,
            "expires_at": time.time() + _FLOW_TTL, "status": "pending",
        })
        vault.store(_FLOW_INDEX, flow_id, {"identity": identity})
    callback = origin + "/api/model-endpoints/connections/openrouter/callback?" + urlencode({"state": flow_id})
    return json_ok({
        "flow_id": flow_id,
        "authorization_url": "https://openrouter.ai/auth?" + urlencode({
            "callback_url": callback, "code_challenge": challenge, "code_challenge_method": "S256",
        }),
        "expires_in": _FLOW_TTL,
    })


@model_endpoints_bp.route("/connections/openrouter/callback", methods=["GET"])
def openrouter_connection_callback():
    vault = _connection_vault()
    flow_id = request.args.get("state", "")
    with _connection_lock():
        index = vault.retrieve(_FLOW_INDEX, flow_id) if flow_id else None
        identity = index.get("identity") if index else None
        flow = vault.retrieve(identity, _FLOW_KEY) if identity else None
        if not flow or flow["id"] != flow_id or flow["expires_at"] < time.time() or flow["status"] != "pending":
            raise AppError(ErrorCode.INVALID_REQUEST, "Authorization expired or was cancelled. Start again in Select Model.")
        verifier = flow.pop("verifier")
        flow["status"] = "exchanging"
        vault.store(identity, _FLOW_KEY, flow)
        vault.delete(_FLOW_INDEX, flow_id)
    api_key = None
    try:
        code = request.args.get("code", "")
        if not code or len(code) > 4096:
            raise ValueError("Missing authorization code")
        response = http.post(
            _OPENROUTER_BASE + "/auth/keys",
            json={"code": code, "code_verifier": verifier, "code_challenge_method": "S256"},
            timeout=30, allow_redirects=False,
        )
        if response.status_code != 200:
            raise ValueError("Authorization failed")
        api_key = response.json().get("key")
        if not isinstance(api_key, str) or not api_key.strip():
            raise ValueError("Missing authorization key")
    except (http.RequestException, ValueError, AttributeError):
        api_key = None
    with _connection_lock():
        current = vault.retrieve(identity, _FLOW_KEY)
        if not current or current["id"] != flow_id or current["expires_at"] < time.time():
            raise AppError(ErrorCode.INVALID_REQUEST, "Authorization was cancelled")
        if api_key:
            vault.store(identity, _CONNECTION_KEY, {"api_key": api_key})
        flow["status"] = "connected" if api_key else "error"
        vault.store(identity, _FLOW_KEY, flow)
    message = "OpenRouter connected. Returning to Data Formulator..." if api_key else "OpenRouter authorization failed. Return to Select Model and try again."
    nonce = secrets.token_urlsafe(16)
    # The stored flow's id (equal to the request's state, checked above), so no request text reaches the page.
    channel_name = json.dumps(f"df-model-auth:{flow['id']}").replace("<", "\\u003c")
    script = f"""
history.replaceState(null, '', location.pathname);
try {{
    const channel = new BroadcastChannel({channel_name});
    channel.postMessage({{type: 'complete'}});
    channel.close();
}} catch {{}}
if ({json.dumps(bool(api_key))}) window.close();
"""
    return Response(
        '<!doctype html><html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width">'
        '<title>OpenRouter</title></head><body><p>' + message + '</p>'
        '<a href="/">Return to Data Formulator</a>'
        f'<script nonce="{nonce}">{script}</script></body></html>',
        content_type="text/html; charset=utf-8",
        headers={"Cache-Control": "no-store", "Referrer-Policy": "no-referrer",
                 "Content-Security-Policy": f"default-src 'none'; script-src 'nonce-{nonce}'; base-uri 'none'; frame-ancestors 'none'"},
    )


@model_endpoints_bp.route("/connections/openrouter", methods=["GET"])
def openrouter_connection_status():
    identity = get_identity_id()
    vault = _connection_vault()
    with _connection_lock():
        flow = vault.retrieve(identity, _FLOW_KEY)
        if flow and flow["expires_at"] < time.time():
            _clear_connection_flow(vault, identity)
            flow = None
        connected = bool(vault.retrieve(identity, _CONNECTION_KEY))
    return json_ok({
        "id": "openrouter", "provider": "openrouter", "connected": connected,
        "flow": {"id": flow["id"], "status": flow["status"]} if flow else None,
    })


@model_endpoints_bp.route("/connections/openrouter/cancel", methods=["POST"])
def cancel_openrouter_connection():
    body = _connection_body()
    identity = get_identity_id()
    vault = _connection_vault()
    with _connection_lock():
        flow = vault.retrieve(identity, _FLOW_KEY)
        if flow and flow["id"] == body.get("flow_id"):
            _clear_connection_flow(vault, identity)
    return json_ok({})


@model_endpoints_bp.route("/connections/openrouter/disconnect", methods=["POST"])
def disconnect_openrouter_connection():
    _connection_body()
    identity = get_identity_id()
    vault = _connection_vault()
    with _connection_lock():
        _clear_connection_flow(vault, identity)
        vault.delete(identity, _CONNECTION_KEY)
    return json_ok({})


@model_endpoints_bp.route("/connections/openrouter/models", methods=["GET"])
def list_openrouter_models():
    config = resolve_model_connection({"endpoint": "openrouter", "connection_id": "openrouter"})
    try:
        key_response = http.get(
            _OPENROUTER_BASE + "/key",
            headers={"Authorization": "Bearer " + config["api_key"]},
            timeout=20, allow_redirects=False,
        )
        if key_response.status_code in (401, 403):
            raise AppError(ErrorCode.AUTH_EXPIRED, "OpenRouter authorization is no longer valid. Connect again.")
        if key_response.status_code != 200:
            raise ValueError("Account verification failed")
        key_info = key_response.json()["data"]
        creator_id = key_info.get("creator_user_id")
        connection = {
            "creator_user_id": creator_id if isinstance(creator_id, str) else None,
            "settings_url": "https://openrouter.ai/keys/" + hashlib.sha256(config["api_key"].encode()).hexdigest(),
        }
        response = http.get(
            _OPENROUTER_BASE + "/models",
            headers={"Authorization": "Bearer " + config["api_key"]},
            params={"supported_parameters": "tools", "output_modalities": "text"},
            timeout=20, allow_redirects=False,
        )
        if response.status_code in (401, 403):
            raise AppError(ErrorCode.AUTH_EXPIRED, "OpenRouter authorization is no longer valid. Connect again.")
        if response.status_code != 200:
            raise ValueError("Model discovery failed")
        models = [{"id": model["id"], "name": model.get("name", model["id"])}
                  for model in response.json()["data"]
                  if "tools" in (model.get("supported_parameters") or [])
                  and "text" in (model.get("architecture", {}).get("output_modalities") or [])]
    except (http.RequestException, ValueError, KeyError, TypeError, AttributeError):
        raise AppError(ErrorCode.SERVICE_UNAVAILABLE, "Could not load OpenRouter models. Try again.") from None
    return json_ok({"models": sorted(models, key=lambda model: model["name"].casefold()), "connection": connection})


# Providers whose models can be listed with the key the user just typed. Azure has no
# key-based deployment listing; sign-in providers list through their own routes above.
_LISTING_DEFAULT_BASES = {
    "openai": "https://api.openai.com/v1",
    "orcarouter": "https://api.orcarouter.ai/v1",
    "cheaperinference": "https://api.cheaperinference.com/v1",
    "deepseek": "https://api.deepseek.com",
    "qwen": "https://dashscope-intl.aliyuncs.com/compatible-mode/v1",
    "moonshot": "https://api.moonshot.ai/v1",
    "zhipu": "https://api.z.ai/api/paas/v4",
    "anthropic": "https://api.anthropic.com/v1",
    "gemini": "https://generativelanguage.googleapis.com/v1beta",
    "ollama": "http://localhost:11434",
}


def _listing_base(endpoint: str, api_base: str) -> str:
    base = (api_base or _LISTING_DEFAULT_BASES[endpoint]).rstrip("/")
    # Anthropic's SDK takes the host alone; its REST paths live under /v1.
    if endpoint == "anthropic" and not base.endswith("/v1"):
        base += "/v1"
    return base


def _fetch_provider_models(endpoint: str, api_key: str, base: str) -> list[dict]:
    def get(url: str, **kwargs):
        response = http.get(url, timeout=15, allow_redirects=False, **kwargs)
        if response.status_code in (401, 403):
            raise AppError(ErrorCode.LLM_AUTH_FAILED, "The provider did not accept this API key.")
        if response.status_code != 200:
            raise ValueError("Model listing failed")
        return response.json()

    if endpoint == "ollama":
        return [{"id": model["name"], "name": model["name"]} for model in get(base + "/api/tags")["models"]]
    if endpoint == "anthropic":
        data = get(base + "/models", params={"limit": 1000},
                   headers={"x-api-key": api_key, "anthropic-version": "2023-06-01"})["data"]
        return [{"id": model["id"], "name": model.get("display_name") or model["id"],
                 "created": model.get("created_at")} for model in data]
    if endpoint == "gemini":
        models, token = [], None
        for _ in range(10):
            page = get(base + "/models", headers={"x-goog-api-key": api_key},
                       params={"pageSize": 1000, **({"pageToken": token} if token else {})})
            models += [{"id": model["name"].removeprefix("models/"), "name": model.get("displayName") or model["name"]}
                       for model in page.get("models", [])]
            token = page.get("nextPageToken")
            if not token:
                break
        return models
    data = get(base + "/models", headers={"Authorization": "Bearer " + api_key})["data"]
    return [{"id": model["id"], "name": model["id"], "created": model.get("created")} for model in data]


@model_endpoints_bp.route("/list-models", methods=["POST"])
def list_provider_models():
    """List a provider's models with a typed key, so the form can offer them. Not filtered yet."""
    body = request.get_json(silent=True) or {}
    endpoint = body.get("endpoint")
    api_key = body.get("api_key") or ""
    api_base = (body.get("api_base") or "").strip()
    if endpoint not in _LISTING_DEFAULT_BASES or not isinstance(api_key, str) or not isinstance(api_base, str):
        raise AppError(ErrorCode.INVALID_REQUEST, "This provider cannot list its models.")
    if endpoint != "ollama" and not api_key.strip():
        raise AppError(ErrorCode.INVALID_REQUEST, "Enter an API key to load models.")
    from data_formulator.security.url_allowlist import validate_api_base
    try:
        validate_api_base(api_base or None)
    except ValueError as e:
        raise AppError(ErrorCode.ACCESS_DENIED, str(e)) from e
    try:
        models = _fetch_provider_models(endpoint, api_key.strip(), _listing_base(endpoint, api_base))
    except (http.RequestException, ValueError, KeyError, TypeError, AttributeError):
        raise AppError(ErrorCode.SERVICE_UNAVAILABLE, "Could not load models from this provider.") from None
    unique = {model["id"]: model for model in models if isinstance(model.get("id"), str) and model["id"]}
    # Newest first where the provider says; otherwise by name.
    ordered = sorted(unique.values(), key=lambda model: model["name"].casefold())
    ordered.sort(key=lambda model: str(model.get("created") or ""), reverse=True)
    return json_ok({"models": [{"id": model["id"], "name": model["name"]} for model in ordered]})


def _history_path(identity_id: str) -> Path:
    path = get_user_home(identity_id) / _FILENAME
    # Hosted deployments keep the durable copy in the workspace backend;
    # hydrate before the first read or write (no-op for local storage).
    from data_formulator.datalake.user_home_sync import ensure_user_home_hydrated

    ensure_user_home_hydrated(path.parent)
    return path


def _sanitize_entry(value: object) -> dict[str, str]:
    if not isinstance(value, dict):
        raise AppError(ErrorCode.INVALID_REQUEST, "Invalid model endpoint configuration")
    entry = {field: str(value.get(field) or "").strip() for field in _FIELDS}
    if not entry["endpoint"] or not entry["model"]:
        raise AppError(ErrorCode.INVALID_REQUEST, "Provider and model are required")
    if any(len(field_value) > _MAX_FIELD_LENGTH for field_value in entry.values()):
        raise AppError(ErrorCode.INVALID_REQUEST, "Model endpoint configuration is too long")
    return entry


def _read_history(path: Path) -> list[dict[str, str]]:
    try:
        data = json.loads(path.read_text(encoding="utf-8"))
    except (FileNotFoundError, json.JSONDecodeError, OSError):
        return []
    if not isinstance(data, list):
        return []
    result: list[dict[str, str]] = []
    for item in data:
        try:
            result.append(_sanitize_entry(item))
        except AppError:
            continue
    return result[:_MAX_ENTRIES]


def _write_history(path: Path, entries: list[dict[str, str]]) -> None:
    path.parent.mkdir(parents=True, exist_ok=True)
    fd, temp_path = tempfile.mkstemp(prefix=f".{_FILENAME}.", dir=path.parent)
    try:
        with os.fdopen(fd, "w", encoding="utf-8") as handle:
            json.dump(entries, handle, ensure_ascii=False, indent=2)
            handle.write("\n")
        os.replace(temp_path, path)
    finally:
        if os.path.exists(temp_path):
            os.unlink(temp_path)
    # An upload failure raises OSError: the caller is told the save is
    # local-only rather than believing it persisted (hosted deployments).
    from data_formulator.datalake.user_home_sync import sync_user_home_file

    sync_user_home_file(path.parent, _FILENAME)


@model_endpoints_bp.route("", methods=["GET"])
def list_model_endpoints():
    try:
        with _lock:
            entries = _read_history(_history_path(get_identity_id()))
    except OSError as exc:
        raise AppError(ErrorCode.INVALID_REQUEST, str(exc)) from exc
    return json_ok(entries)


@model_endpoints_bp.route("", methods=["POST"])
def remember_model_endpoint():
    if not request.is_json:
        raise AppError(ErrorCode.INVALID_REQUEST, "Invalid request format")
    entry = _sanitize_entry(request.get_json())
    try:
        path = _history_path(get_identity_id())
        with _lock:
            entries = _read_history(path)
            entries = [existing for existing in entries if existing != entry]
            entries.insert(0, entry)
            entries = entries[:_MAX_ENTRIES]
            _write_history(path, entries)
    except OSError as exc:
        raise AppError(ErrorCode.INVALID_REQUEST, str(exc)) from exc
    return json_ok(entry)