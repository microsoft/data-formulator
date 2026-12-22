# Copyright (c) Microsoft Corporation.
# Licensed under the MIT License.

"""Canonical map view settings and boundary resolution (mirrors src/maps/view.ts)."""

import re
from typing import Any

STYLES = ("light", "muted", "atlas", "dark", "minimal")
_US_NAMES = {"usa", "us", "840", "united states", "united states of america"}


def is_us_place(place: Any) -> bool:
    """The United States, or one of its states (``US-CA``)."""
    return isinstance(place, str) and (bool(re.fullmatch(r"US-[A-Za-z]{2}", place.strip())) or place.strip().lower() in _US_NAMES)


def is_us_area(area: Any) -> bool:
    """An area within the US: a US map (states drawn, Albers USA on a drawn map)."""
    return isinstance(area, list) and bool(area) and all(is_us_place(place) for place in area)


def map_boundaries(view: dict[str, Any], layers: list[Any]) -> str:
    """Explicit areas supply their own geography; data-fitted views can select US boundaries."""
    if view.get("borders") is False:
        return "none"
    area = view.get("area")
    if isinstance(area, str) and area.startswith("files/"):
        return area
    if area is None and view.get("boundaries") == "us-counties":
        return "us-counties"
    if is_us_area(area) or (area is None and view.get("boundaries") == "us-states"):
        joins_counties = any(isinstance(location, dict) and location.get("key")
                             and (location.get("geo") == "us-counties" or (not location.get("geo") and location.get("keyType") == "fips"))
                             for layer in layers if isinstance(layer, dict) for location in (layer, layer.get("from"), layer.get("to")))
        return "us-counties" if joins_counties else "us-states"
    return "world"
