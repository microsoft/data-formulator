# Copyright (c) Microsoft Corporation.
# Licensed under the MIT License.

"""Read older map files in the current schema (mirrors src/maps/legacy.ts)."""

from typing import Any

from data_formulator.analyst.skills.map.view import STYLES

_LEGACY_STREETS = {"streets": "colour", "light": "light", "dark": "dark", "light-streets": "light", "dark-streets": "dark"}
_LEGACY_KEYS = ("basemap", "geography", "tiles", "background", "base", "fit")


def normalize_view(view: dict[str, Any]) -> dict[str, Any]:
    """A view in today's terms: area, boundaries, style and streets.

    Earlier maps named their places ``basemap`` or ``geography`` (world, US states or counties, a file, none), their
    street map ``tiles`` or ``background``, and framed the whole geography with ``fit``.
    """
    rest = {key: value for key, value in view.items() if key not in _LEGACY_KEYS}
    if rest.get("borders") in ("us-states", "us-counties"):
        rest.setdefault("boundaries", rest.pop("borders"))
    places = view.get("geography", view.get("basemap"))
    if "area" not in rest:
        if places in ("us-states", "us-counties"):
            if view.get("fit") in ("geography", "basemap"):
                rest["area"] = ["USA"]
            else:
                rest.setdefault("boundaries", places)
        elif isinstance(places, str) and places.startswith("files/"):
            rest["area"] = places
        elif view.get("fit") in ("geography", "basemap"):
            rest["area"] = "world"
    if places == "none" and "borders" not in rest:
        rest["borders"] = False
    street = next((value for value in (view.get("background"), view.get("tiles"), view.get("base"))
                   if isinstance(value, str) and value in _LEGACY_STREETS), None)
    if "streets" not in rest and street:
        rest["streets"] = _LEGACY_STREETS[street]
    if "style" not in rest and view.get("base") in STYLES:
        rest["style"] = view["base"]
    return rest


def normalize_map(spec: dict[str, Any]) -> dict[str, Any]:
    """A map in today's terms (mirrors ``normalizeMap``): its view, and on an earlier US-counties map, region layers
    that joined the counties by default keep joining them."""
    view = spec.get("view")
    if not isinstance(view, dict):
        return spec

    def pin(location: Any) -> Any:
        if isinstance(location, dict) and location.get("key") and not location.get("geo") and not location.get("keyType"):
            return {**location, "geo": "us-counties"}
        return location

    layers = spec.get("layers")
    if view.get("geography", view.get("basemap")) == "us-counties" and isinstance(layers, list):
        layers = [{**pin(layer), **({"from": pin(layer["from"])} if layer.get("from") else {}), **({"to": pin(layer["to"])} if layer.get("to") else {})}
                  if isinstance(layer, dict) else layer for layer in layers]
    return {**spec, "view": normalize_view(view), **({"layers": layers} if layers is not None else {})}
