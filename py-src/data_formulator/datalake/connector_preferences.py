"""Per-user connector availability preferences."""

from __future__ import annotations

import json
import logging
from pathlib import Path

from data_formulator.state_store import HomeFiles

logger = logging.getLogger(__name__)

_PREFERENCES_FILE = "connector_preferences.json"


def _disabled(value: object) -> set[str]:
    values = value.get("disabled_connector_ids", []) if isinstance(value, dict) else []
    return {item for item in values if isinstance(item, str) and item}


def disabled_connector_ids(user_home: Path | str) -> set[str]:
    try:
        text = HomeFiles(user_home).read_text(_PREFERENCES_FILE)
        return _disabled(json.loads(text)) if text else set()
    except Exception:
        logger.warning("Failed to read connector preferences", exc_info=True)
        return set()


def connector_is_enabled(user_home: Path | str, source_id: str) -> bool:
    return source_id not in disabled_connector_ids(user_home)


def set_connector_enabled(user_home: Path | str, source_id: str, enabled: bool) -> None:
    def change(current: object) -> dict:
        disabled = _disabled(current)
        if enabled:
            disabled.discard(source_id)
        else:
            disabled.add(source_id)
        return {"disabled_connector_ids": sorted(disabled)}

    HomeFiles(user_home).update_json(_PREFERENCES_FILE, change, {})
