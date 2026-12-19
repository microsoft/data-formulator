# Copyright (c) Microsoft Corporation.
# Licensed under the MIT License.

"""Map templates (src/maps/templates.ts): a named kind of map bound to columns.

The renderer compiles templates; this mirror compiles them only so ``validate_map`` can check the
bound columns, region keys, and coordinates against the data like any layer spec.
"""

from __future__ import annotations

import math
import re
from typing import Any

TEMPLATES = ("choropleth", "bubbles", "points", "density", "spikes", "flows", "routes", "tracks", "bivariate", "cartogram", "vectors")
CHANNELS = ("region", "lat", "lon", "color", "color2", "size", "label", "time", "filter", "weight",
            "origin", "destination", "originLat", "originLon", "destinationLat", "destinationLon", "group", "order",
            "angle", "u", "v")

# Channels people choose among the agent's offered columns; the others (where marks go) the agent fixes.
CHOICE_CHANNELS = ("color", "color2", "size", "weight", "label", "time", "filter")
# Measures that get a switch on the map when offered several columns.
_SWITCH_CHANNELS = ("color", "size", "color2")

_WHERE = ("region", "lat", "lon")
# Templates whose marks sit at lat/lon, where a highlight can mark notable rows.
HIGHLIGHT_TEMPLATES = ("density", "points", "bubbles", "spikes")
_FILTER_OPS = ("==", "!=", ">", ">=", "<", "<=", "in", "between", "contains")
# (requirements: each a tuple of alternatives, channels, layer type)
TEMPLATE_DEFS: dict[str, tuple[tuple[tuple[str, ...], ...], tuple[str, ...], str]] = {
    "choropleth": ((("region",), ("color",)), ("region", "color", "label", "time", "filter"), "regions"),
    "bubbles": ((_WHERE, ("size",)), ("region", "lat", "lon", "size", "color", "label", "time", "filter"), "bubbles"),
    "points": ((("lat", "lon"),), ("lat", "lon", "color", "size", "label", "time", "filter"), "points"),
    "density": ((("lat", "lon"),), ("lat", "lon", "weight", "time", "filter"), "hexbin"),
    "spikes": ((_WHERE, ("size",)), ("region", "lat", "lon", "size", "color", "label", "time", "filter"), "spikes"),
    "flows": ((("origin", "originLat"), ("destination", "destinationLat")),
              ("origin", "destination", "originLat", "originLon", "destinationLat", "destinationLon", "size", "color", "time", "filter"), "flows"),
    "routes": ((("lat", "lon"), ("order",)), ("lat", "lon", "order", "group", "label", "color", "size", "time", "filter"), "paths"),
    "tracks": ((("lat", "lon"), ("group",)), ("lat", "lon", "group", "order", "color", "size", "time", "filter"), "paths"),
    "vectors": ((("lat", "lon"), ("angle", "u")), ("lat", "lon", "angle", "u", "v", "size", "color", "time", "filter"), "vectors"),
    "bivariate": ((("region",), ("color",), ("color2",)), ("region", "color", "color2", "label", "time", "filter"), "regions"),
    "cartogram": ((("region",), ("size",)), ("region", "size", "color", "label", "time", "filter"), "bubbles"),
}


def _text(value: Any) -> bool:
    return isinstance(value, str) and bool(value)


_CSS_COLOR = re.compile(r"^(#[0-9a-fA-F]{3,4}|#[0-9a-fA-F]{6}|#[0-9a-fA-F]{8}|(rgb|rgba|hsl|hsla)\([^()]*\)|[a-zA-Z]+)$")


def _css_color(value: Any) -> bool:
    """A hex, rgb()/hsl(), or named CSS colour (names are checked by the renderer)."""
    return isinstance(value, str) and bool(_CSS_COLOR.match(value.strip()))


def colors_ok(value: Any) -> bool:
    """Colours pinned to category values: CSS colours or theme roles, ``{"Republican": "#d62728", "Excluded": "negative"}``."""
    return isinstance(value, dict) and all(isinstance(key, str) and _css_color(color) for key, color in value.items())


def _finite(value: Any) -> bool:
    return isinstance(value, (int, float)) and not isinstance(value, bool) and math.isfinite(value)


def size_domain_ok(value: Any) -> bool:
    """The values sizes span, ``[low, high]`` with ``0 <= low < high``."""
    return isinstance(value, list) and len(value) == 2 and all(_finite(item) for item in value) and 0 <= value[0] < value[1]


def size_range_ok(value: Any) -> bool:
    """Mark sizes in pixels, ``[smallest, largest]`` with ``0 <= smallest <= largest`` and ``largest > 0``."""
    return isinstance(value, list) and len(value) == 2 and all(_finite(item) for item in value) and 0 <= value[0] <= value[1] and value[1] > 0


def _merge_controls(compiled: list[dict[str, Any]], extra: list[Any]) -> list[Any]:
    """The template's controls, then the spec's; a spec slider on a field the template already steps refines that slider."""
    merged: list[Any] = list(compiled)
    for control in extra:
        index = next((i for i, item in enumerate(merged) if isinstance(control, dict) and control.get("type") == "slider"
                      and isinstance(control.get("field"), str) and isinstance(item, dict) and item.get("type") == "slider"
                      and item.get("field") == control["field"]), None)
        if index is None:
            merged.append(control)
        else:
            merged[index] = {**merged[index], **control}
    return merged


def channel_binding(value: Any) -> tuple[str | None, list[str]]:
    """A channel's shown column and the columns offered for it.

    A channel is a column, a list of columns (the first is shown), or ``{"field", "options"}``
    (no ``field``: offered but not shown).
    """
    if _text(value):
        return value, [value]
    if isinstance(value, list):
        options = [item for item in value if _text(item)]
        return (options[0] if options else None), options
    if isinstance(value, dict):
        options = [item for item in value.get("options") or [] if _text(item)] if isinstance(value.get("options"), list) else []
        field = value.get("field") if _text(value.get("field")) else None
        if field and field not in options:
            options = [field, *options]
        return field, options
    return None, []


def offered_columns(spec: dict[str, Any]) -> list[tuple[str, str]]:
    """(channel, column) for every column a template offers, shown or not."""
    encoding = spec.get("encoding") if isinstance(spec.get("encoding"), dict) else {}
    channels = TEMPLATE_DEFS.get(spec.get("template"), ((), (), ""))[1]
    return [(channel, column) for channel in channels for column in channel_binding(encoding.get(channel))[1]]


def template_errors(spec: dict[str, Any]) -> list[str]:
    name = spec.get("template")
    if name not in TEMPLATES:
        return [f"template must be one of {', '.join(TEMPLATES)}."]
    requires, channels, _ = TEMPLATE_DEFS[name]
    errors: list[str] = []
    if not isinstance(spec.get("data"), dict):
        errors.append("A template map needs data: a table, sql with tables, or inline values.")
    encoding = spec.get("encoding")
    if not isinstance(encoding, dict):
        errors.append("A template map needs encoding: the columns it maps.")
        encoding = {}
    for channel, value in encoding.items():
        if channel == "tooltip":
            if not isinstance(value, list) or not all(isinstance(item, str) for item in value):
                errors.append("encoding.tooltip must list column names.")
        elif channel not in CHANNELS:
            errors.append(f"encoding.{channel} is not a channel; {name} takes {', '.join(channels)}.")
        elif _text(value):
            continue
        elif channel not in CHOICE_CHANNELS:
            errors.append(f"encoding.{channel} must be one column name; only {', '.join(CHOICE_CHANNELS)} take a list of options.")
        else:
            options = value if isinstance(value, list) else value.get("options") if isinstance(value, dict) else None
            field = value.get("field") if isinstance(value, dict) else None
            if not isinstance(options, list) or not options or not all(_text(item) for item in options):
                errors.append(f"encoding.{channel} must be a column name, a list of column names, "
                              "or {\"field\", \"options\"} with options listing column names.")
            elif field is not None and not (_text(field) and field in options):
                errors.append(f"encoding.{channel}.field must be one of its options.")

    def has(channel: str) -> bool:
        return channel_binding(encoding.get(channel))[0] is not None

    for options in requires:
        if options is _WHERE:
            if not has("region") and not (has("lat") and has("lon")):
                errors.append(f"{name} needs encoding.region, or encoding.lat and encoding.lon.")
        elif not any(has(option) for option in options):
            errors.append(f"{name} needs encoding.{' or encoding.'.join(options)}.")
    if "lat" in channels and has("lat") != has("lon"):
        errors.append("encoding.lat and encoding.lon go together.")
    if name == "vectors" and has("u") != has("v"):
        errors.append("encoding.u and encoding.v go together (east and north components).")
    properties = spec.get("properties") if isinstance(spec.get("properties"), dict) else {}
    if "color" in properties and not _css_color(properties["color"]):
        errors.append('properties.color must be a CSS colour, such as "#4e79a7" or "darkslategray".')
    if "colors" in properties and not colors_ok(properties["colors"]):
        errors.append('properties.colors must map category values to CSS colours or roles (positive, negative, neutral), such as {"Republican": "#d62728", "Excluded": "negative"}.')
    if "thresholds" in properties and not (isinstance(properties["thresholds"], list) and properties["thresholds"]
                                           and all(_finite(item) for item in properties["thresholds"])):
        errors.append("properties.thresholds must list the colour class breaks as numbers, such as [10, 25, 50].")
    domain = properties.get("domain")
    if "domain" in properties and not (isinstance(domain, list) and len(domain) == 2 and all(_finite(item) for item in domain)
                                       and domain[0] < domain[1]):
        levels = isinstance(domain, list) and any(isinstance(item, str) for item in domain)
        errors.append("properties.domain must be [min, max] numbers with min < max"
                      + ("; to order category levels, list them in fields.<column>.sortOrder." if levels else "."))
    if "reverse" in properties and not isinstance(properties["reverse"], bool):
        errors.append("properties.reverse must be true or false.")
    if "colorType" in properties and properties["colorType"] not in ("categorical", "ordinal"):
        errors.append('properties.colorType must be "ordinal" (levels on a ramp) or "categorical".')
    if "sizeDomain" in properties and not size_domain_ok(properties["sizeDomain"]):
        errors.append("properties.sizeDomain must be [low, high] numbers with 0 ≤ low < high.")
    if "sizeRange" in properties and not size_range_ok(properties["sizeRange"]):
        errors.append("properties.sizeRange must be [smallest, largest] pixel sizes with 0 ≤ smallest ≤ largest.")
    if "markSize" in properties and not (_finite(properties["markSize"]) and properties["markSize"] > 0):
        errors.append("properties.markSize must be a positive number of pixels.")
    highlight = properties.get("highlight")
    if highlight is not None:
        if not isinstance(highlight, dict) or not _text(highlight.get("field")) or "value" not in highlight:
            errors.append('properties.highlight needs field and value (and op, default "=="), '
                          'e.g. {"field": "magnitude", "op": ">=", "value": 7}.')
        else:
            if highlight.get("op", "==") not in _FILTER_OPS:
                errors.append(f"properties.highlight.op must be one of {' '.join(_FILTER_OPS)}.")
            if "color" in highlight and not _css_color(highlight["color"]):
                errors.append("properties.highlight.color must be a CSS colour.")
        if name not in HIGHLIGHT_TEMPLATES or not (has("lat") and has("lon")):
            errors.append(f"properties.highlight works on maps placed by lat and lon: {', '.join(HIGHLIGHT_TEMPLATES)}.")
    if spec.get("layers") is not None:
        errors.append("Give template (with encoding) or layers, not both.")
    return errors


def _geo(properties: dict[str, Any]) -> dict[str, Any]:
    geography = properties.get("geography")
    built_in = {"world": "countries", "us-states": "us-states", "us-counties": "us-counties"}.get(geography or "")
    out: dict[str, Any] = {}
    if built_in:
        out["geo"] = built_in
    elif isinstance(geography, str) and geography.startswith("files/"):
        out["geo"] = geography
    for key in ("featureKey", "keyType"):
        if properties.get(key):
            out[key] = properties[key]
    return out


STYLES = ("light", "muted", "atlas", "dark", "minimal")
_LEGACY_STREETS = {"streets": "colour", "light": "light", "dark": "dark", "light-streets": "light", "dark-streets": "dark"}
_LEGACY_KEYS = ("basemap", "geography", "tiles", "background", "base", "fit")
_US_NAMES = {"usa", "us", "840", "united states", "united states of america"}


def is_us_place(place: Any) -> bool:
    """The United States, or one of its states (``US-CA``)."""
    return isinstance(place, str) and (bool(re.fullmatch(r"US-[A-Za-z]{2}", place.strip())) or place.strip().lower() in _US_NAMES)


def is_us_area(area: Any) -> bool:
    """An area within the US: a US map (states drawn, Albers USA on a drawn map)."""
    return isinstance(area, list) and bool(area) and all(is_us_place(place) for place in area)


def normalize_view(view: dict[str, Any]) -> dict[str, Any]:
    """A view in today's terms: area, style, streets (mirrors ``normalizeView`` in src/maps/spec.ts).

    Earlier maps named their places ``basemap`` or ``geography`` (world, US states or counties, a file, none), their
    street map ``tiles`` or ``background``, and framed the whole geography with ``fit``.
    """
    if not any(key in view for key in _LEGACY_KEYS):
        return view
    rest = {key: value for key, value in view.items() if key not in _LEGACY_KEYS}
    places = view.get("geography", view.get("basemap"))
    if "area" not in rest:
        if places in ("us-states", "us-counties"):
            rest["area"] = ["USA"]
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
    if not isinstance(view, dict) or not any(key in view for key in _LEGACY_KEYS):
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


def map_boundaries(view: dict[str, Any], layers: list[Any]) -> str:
    """The boundaries a map draws (mirrors ``mapBoundaries``): a file area's shapes, a US area's states (counties when
    a layer joins them), else the world's countries; ``none`` with ``borders: false``."""
    if view.get("borders") is False:
        return "none"
    area = view.get("area")
    if isinstance(area, str) and area.startswith("files/"):
        return area
    if is_us_area(area):
        joins_counties = any(isinstance(location, dict) and location.get("key")
                             and (location.get("geo") == "us-counties" or (not location.get("geo") and location.get("keyType") == "fips"))
                             for layer in layers if isinstance(layer, dict) for location in (layer, layer.get("from"), layer.get("to")))
        return "us-counties" if joins_counties else "us-states"
    return "world"


def compile_template(spec: dict[str, Any]) -> dict[str, Any]:
    """The layer spec a template map stands for (what the renderer draws)."""
    name = spec["template"]
    raw: dict[str, Any] = spec.get("encoding") or {}
    channels = TEMPLATE_DEFS[name][1]
    encoding: dict[str, Any] = {channel: channel_binding(raw.get(channel))[0] for channel in channels}
    encoding = {channel: field for channel, field in encoding.items() if field}
    properties: dict[str, Any] = spec.get("properties") or {}
    # A measure offered several columns gets a switch; color and size offered the same columns share one.
    switches: list[dict[str, Any]] = []
    refs: dict[str, Any] = {}
    for channel in _SWITCH_CHANNELS:
        field, options = channel_binding(raw.get(channel))
        if channel not in encoding or len(options) < 2:
            continue
        same = next((control for control in switches
                     if control["value"] == field and [option["value"] for option in control["options"]] == options), None)
        if same:
            refs[channel] = {"param": same["param"]}
            continue
        switches.append({"type": "select", "param": channel, "options": [{"value": option} for option in options], "value": field})
        refs[channel] = {"param": channel}

    def field_of(channel: str) -> Any:
        return refs.get(channel, encoding.get(channel))

    layer: dict[str, Any] = {"id": "main", "type": TEMPLATE_DEFS[name][2], "data": "main"}
    if name == "flows":
        layer["from"] = {"key": encoding["origin"], **_geo(properties)} if encoding.get("origin") else \
            {"lon": encoding.get("originLon"), "lat": encoding.get("originLat")}
        layer["to"] = {"key": encoding["destination"], **_geo(properties)} if encoding.get("destination") else \
            {"lon": encoding.get("destinationLon"), "lat": encoding.get("destinationLat")}
    elif name == "routes":
        # Stops in order, each leg its own arrow, coloured and sized by the row it leaves.
        layer.update({"lon": encoding.get("lon"), "lat": encoding.get("lat"), "order": encoding.get("order"), "legs": True})
        if encoding.get("group"):
            layer["group"] = encoding["group"]
    elif name == "tracks":
        layer.update({"lon": encoding.get("lon"), "lat": encoding.get("lat"), "group": encoding.get("group")})
        if encoding.get("order"):
            layer["order"] = encoding["order"]
    elif encoding.get("region"):
        layer.update({"key": encoding["region"], **_geo(properties)})
    else:
        layer.update({"lon": encoding.get("lon"), "lat": encoding.get("lat")})
    # Lines show which way they go with arrowheads, the cue readers decode best.
    if name in ("flows", "routes", "tracks"):
        layer["direction"] = properties.get("direction") or "arrow"
    if name == "vectors":
        layer.update({"angle": encoding["angle"]} if encoding.get("angle") else {"u": encoding.get("u"), "v": encoding.get("v")})
    if name == "density":
        layer["type"] = properties.get("density") or "hexbin"
        if encoding.get("weight"):
            layer["weight"] = encoding["weight"]
    if name == "bivariate":
        layer["color"] = {"type": "bivariate", "field": field_of("color"), "field2": field_of("color2")}
    elif encoding.get("color"):
        layer["color"] = {"field": field_of("color"), **({"type": properties["colorType"]} if properties.get("colorType") else {}),
                          **{key: properties[key] for key in ("method", "domain", "thresholds", "scheme") if key in properties}}
    if encoding.get("size"):
        layer["size"] = {"field": field_of("size")}
    if encoding.get("label"):
        layer["text"] = encoding["label"]
    # Tooltips list every measure a switch can show, so switching never hides a value.
    measures = [column for key in ("color", "color2", "size", "weight") if encoding.get(key)
                for column in (channel_binding(raw.get(key))[1] if key in refs else [encoding[key]])]
    headings = [encoding[key] for key in ("angle", "u", "v") if name == "vectors" and encoding.get(key)]
    tooltip = [*(raw.get("tooltip") or []), *measures, *headings]
    if tooltip:
        layer["tooltip"] = list(dict.fromkeys(tooltip))
    controls: list[dict[str, Any]] = list(switches)
    if encoding.get("time"):
        controls.append({"type": "slider", "field": encoding["time"], "data": "main"})
    if encoding.get("filter"):
        controls.append({"type": "checkboxes", "field": encoding["filter"], "data": "main"})
    layers = [layer]
    highlight = properties.get("highlight")
    if isinstance(highlight, dict) and _text(highlight.get("field")) and name in HIGHLIGHT_TEMPLATES and layer.get("lat") and layer.get("lon"):
        size = encoding.get("weight") or encoding.get("size")
        layers.append({"id": "highlight", "type": "points", "data": "main", "lon": layer["lon"], "lat": layer["lat"],
                       "filter": [{"field": highlight["field"], "op": highlight.get("op", "=="), "value": highlight.get("value")}],
                       "size": {"field": size} if size else {"value": 4}})
        controls.append({"type": "layers"})
    geography = properties.get("geography")
    area: Any = ["USA"] if geography in ("us-states", "us-counties") else geography if isinstance(geography, str) and geography.startswith("files/") else None
    extra_view = spec.get("view")
    view = {**({"area": area} if area else {}), **(normalize_view(extra_view) if isinstance(extra_view, dict) else {})}
    compiled = {key: value for key, value in spec.items() if key not in ("template", "encoding", "properties")}
    compiled.update({"view": view, "data": {"main": spec.get("data")}, "layers": layers,
                     "controls": _merge_controls(controls, list(spec.get("controls") or []))})
    return compiled
