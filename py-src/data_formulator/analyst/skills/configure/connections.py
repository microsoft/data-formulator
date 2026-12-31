"""Connector discovery for the configure skill; connections themselves are setup files (design-docs/82)."""

from __future__ import annotations

import re

from typing import Any

CONNECTORS_DISABLED_NOTE = (
    "User-created connections are disabled in this deployment. Use administrator-configured "
    "sources, file upload, or built-in sample datasets instead."
)


def connectors_disabled() -> bool:
    from data_formulator.configuration import user_connectors_disabled
    return user_connectors_disabled()


def list_connectors(args: dict[str, Any] | None = None) -> dict[str, Any]:
    """Connector types, and with ``source_type`` (a type key or name) the matching type's setup fields."""
    if connectors_disabled():
        return {"connectors": [], "unavailable": [], "note": CONNECTORS_DISABLED_NOTE}
    wanted = str((args or {}).get("source_type") or "").strip()
    if wanted:
        listed = list_connectors()
        details = describe_connector({"source_type": _match_connector_type(wanted, listed["connectors"])})
        if "error" not in details:
            return {"connector": details, "connectors": [{"type": item["type"], "name": item["name"]}
                                                         for item in listed["connectors"]]}
        listed["note"] = f"No connector type matches {wanted!r}; choose a type from this list."
        return listed

    from data_formulator.data_loader import DATA_LOADERS, DISABLED_LOADERS

    connectors = []
    for key, loader_class in DATA_LOADERS.items():
        if key == "sample_datasets":
            continue
        try:
            auth_mode = loader_class.auth_mode()
        except Exception:
            auth_mode = None
        connectors.append({
            "type": key,
            "name": loader_class.DISPLAY_NAME or key.replace("_", " ").title(),
            "summary": loader_class.DESCRIPTION or "",
            "auth_mode": auth_mode,
            "available": True,
        })
    return {
        "connectors": connectors,
        "unavailable": [
            {"type": key, "name": key.replace("_", " ").title(), "install_hint": hint}
            for key, hint in DISABLED_LOADERS.items()
            if key != "sample_datasets"
        ],
        "next_action": (
            "If the user requested one of these connector types, write its files/<name>.connection.json "
            "now. Do not end the turn by saying you will open a form."
        ),
    }


def _match_connector_type(wanted: str, connectors: list[dict[str, Any]]) -> str:
    """The connector type ``wanted`` names: its key or display name, exactly or as the only partial match."""
    def norm(text: str) -> str:
        return re.sub(r"[^a-z0-9]", "", text.lower())
    target = norm(wanted)
    for item in connectors:
        if target in (norm(item["type"]), norm(item["name"])):
            return item["type"]
    partial = [item["type"] for item in connectors
               if target and (target in norm(item["type"]) or target in norm(item["name"])
                              or norm(item["type"]) in target)]
    return partial[0] if len(partial) == 1 else wanted


def describe_connector(args: dict[str, Any]) -> dict[str, Any]:
    if connectors_disabled():
        return {"error": CONNECTORS_DISABLED_NOTE}

    from data_formulator.data_loader import DATA_LOADERS, DISABLED_LOADERS

    source_type = str(args.get("source_type") or "").strip()
    loader_class = DATA_LOADERS.get(source_type)
    if loader_class is None:
        hint = DISABLED_LOADERS.get(source_type)
        detail = f" (needs: {hint})" if hint else ""
        return {"error": f"Connector {source_type!r} is unavailable{detail}. Call list_connectors without source_type."}

    def safe(callable_):
        try:
            return callable_()
        except Exception:
            return None

    return {
        "type": source_type,
        "name": loader_class.DISPLAY_NAME or source_type.replace("_", " ").title(),
        "summary": loader_class.DESCRIPTION or "",
        "auth_mode": safe(loader_class.auth_mode),
        "auth_paths": safe(loader_class.auth_paths),
        "auth_instructions": safe(loader_class.auth_instructions),
        "params": [
            {
                "name": param.get("name"),
                "required": bool(param.get("required")),
                "tier": param.get("tier"),
                "sensitive": bool(param.get("sensitive") or param.get("type") == "password"),
                "description": param.get("description"),
            }
            for param in (safe(loader_class.list_params) or [])
            if isinstance(param, dict)
        ],
        "next_action": (
            "Write files/<name>.connection.json now with this type and its non-sensitive settings; it opens "
            "the form. Describing the requirements in text does not open it."
        ),
    }
