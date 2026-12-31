# Copyright (c) Microsoft Corporation.
# Licensed under the MIT License.

"""Validate a map spec before it is saved (the renderer's checks are in src/maps/spec.ts).

Errors refuse the write; warnings go back to the model with the saved file: fields that
are missing from a table, region keys that match no boundary, coordinates out of range,
controls whose field has a single value. Data checks read each source once through the
same read-only workspace SQL the map uses when it draws.
"""

from __future__ import annotations

import json
import logging
import math
import re
from collections import Counter
from typing import Any

from data_formulator.analyst.skills.map.geo import layer_geo_set, normalize_key, region_id
from data_formulator.analyst.skills.map.geo import country_id, state_id
from data_formulator.analyst.skills.map.legacy import normalize_map
from data_formulator.analyst.skills.map.view import STYLES, map_boundaries
from data_formulator.analyst.skills.map.templates import (colors_ok, compile_template, offered_columns,
                                                           size_domain_ok, size_range_ok, template_errors)

logger = logging.getLogger(__name__)

PROJECTIONS = ("equalEarth", "naturalEarth", "eckert4", "mercator", "equirectangular", "orthographic", "albersUsa",
               "albers", "conicEqualArea", "azimuthalEqualArea", "stereographic", "transverseMercator", "planar")
STREET_LOOKS = ("colour", "lines", "light", "dark")
OUTSIDES = ("faded", "hidden", "shown")
# Flint semantic types whose values add up across places (design-docs/70): on a choropleth they favour big regions.
ADDITIVE_TYPES = ("Count", "Amount", "Quantity", "Profit")
KEY_TYPES = ("auto", "iso3", "iso2", "iso-numeric", "country-name", "us-state", "fips", "property")
FLOW_DIRECTIONS = ("arrow", "taper", "animate", "none")
LAYER_TYPES = ("regions", "bubbles", "points", "heatmap", "hexbin", "flows", "spikes", "labels", "paths", "shapes", "vectors")
CLASS_METHODS = ("continuous", "quantile", "equal", "jenks", "threshold", "log")
AGGREGATES = ("sum", "mean", "median", "min", "max", "count", "first")
CONTROL_TYPES = ("slider", "select", "checkboxes", "range", "search", "layers", "details", "stats")
FILTER_OPS = ("==", "!=", ">", ">=", "<", "<=", "in", "between", "contains")
PARAM_CONTROLS = ("slider", "select", "checkboxes", "range")
# Past this many values a checkbox per value is noise.
MAX_FILTER_VALUES = 30
BUILT_IN_SETS = ("countries", "countries-detailed", "us-states", "us-counties")

MAX_LAYERS = 12
MAX_CONTROLS = 12
MAX_INLINE_ROWS = 2000
VALIDATION_ROWS = 20_000


# A categorical legend lists this many values (src/maps/scales.ts).
LEGEND_CATEGORIES = 24
# A diverging measure is badly skewed when its farthest value is this many times its 95th-percentile distance
# from the midpoint (SKEW_TRIGGER in src/maps/scales.ts); left to the map, it is then classed.
SKEW_TRIGGER = 3
DIVERGING_SCHEMES = {"rdbu", "rdylbu", "rdylgn", "brbg", "piyg", "puor", "prgn", "spectral"}


# Explicit thresholds (3+ breaks) that leave more than this share of the values in one class, apart from
# ties, hide their differences.
CROWDED_CLASS = 0.5


def _quantile(ordered: list[float], p: float) -> float:
    position = (len(ordered) - 1) * p
    low = int(position)
    return ordered[low] + (ordered[min(low + 1, len(ordered) - 1)] - ordered[low]) * (position - low)


def _skewed(values: list[float], mid: float) -> tuple[float, float] | None:
    """(95th-percentile distance, farthest distance) from the midpoint when the values are badly skewed."""
    if len(values) < 10:
        return None
    distances = sorted(abs(value - mid) for value in values)
    p95 = _quantile(distances, 0.95)
    return (p95, distances[-1]) if p95 > 0 and distances[-1] > SKEW_TRIGGER * p95 else None


def _fmt(value: float) -> str:
    """Three significant figures, with thousands separators past 1,000."""
    if abs(value) >= 1000:
        digits = int(math.floor(math.log10(abs(value)))) - 2
        return f"{round(value, -digits):,.0f}"
    return f"{value:.3g}"


def _color_report(where: str, layer: dict[str, Any], color: dict[str, Any], field: str, rows: list[dict[str, Any]],
                  spec: dict[str, Any]) -> tuple[str | None, str | None]:
    """(a summary of the colour field's values and classes, a warning when explicit thresholds crowd one class)."""
    present = [row.get(field) for row in rows if row.get(field) not in (None, "")]
    if not present:
        return None, None
    if color.get("type") in ("categorical", "ordinal") or not all(_number(value) for value in present):
        return f"{where}: \"{field}\" colours {len({str(value) for value in present})} categories.", None
    ordered = sorted(float(value) for value in present)
    key = layer.get("key")
    keys = {row.get(key) for row in rows} if isinstance(key, str) else set()
    noun = "places" if keys and len(keys) == len(rows) else "points" if not key and layer.get("lon") else "rows"
    spread = (f"{_fmt(ordered[0])} … {_fmt(ordered[-1])} "
              f"(quartiles {', '.join(_fmt(_quantile(ordered, p)) for p in (0.25, 0.5, 0.75))})")
    summary = f"{where}: \"{field}\" has {len(ordered)} {noun}, {spread}"
    annotation = (spec.get("fields") or {}).get(field)
    breaks = color.get("thresholds") or (annotation.get("thresholds") if isinstance(annotation, dict) else None)
    # An encoding's thresholds draw only with no method or the threshold method (src/maps/scales.ts).
    if not (isinstance(breaks, list) and breaks and all(_number(value) for value in breaks)) \
            or color.get("method") not in (None, "threshold"):
        return summary + "; the map fits its classes to them.", None
    breaks = sorted(breaks)
    counts = [0] * (len(breaks) + 1)
    for value in ordered:
        counts[sum(value >= edge for edge in breaks)] += 1
    summary += f"; thresholds {breaks} put {' / '.join(map(str, counts))} {noun} in their {len(counts)} classes."
    fullest = max(range(len(counts)), key=counts.__getitem__)
    # Breaks cannot split equal values (many places at 0), so a class crowded only by one repeated value is left alone.
    inside = [value for value in ordered if sum(value >= edge for edge in breaks) == fullest]
    splittable = counts[fullest] - Counter(inside).most_common(1)[0][1]
    if len(ordered) < 10 or len(breaks) < 3 or splittable <= CROWDED_CLASS * len(ordered):
        return summary, None
    label = (f"below {_fmt(breaks[0])}" if fullest == 0 else f"{_fmt(breaks[-1])} and above" if fullest == len(breaks)
             else f"{_fmt(breaks[fullest - 1])} to {_fmt(breaks[fullest])}")
    return summary, (f"{where}: thresholds put {counts[fullest]} of {len(ordered)} {noun} "
                     f"({round(100 * counts[fullest] / len(ordered))}%) in one class ({label}), so they look alike. Unless the "
                     f"breaks mark meaningful cutoffs or match another map, choose breaks that split \"{field}\": "
                     f"it runs {spread}.")


def _number(value: Any) -> bool:
    return isinstance(value, (int, float)) and not isinstance(value, bool) and math.isfinite(value)


def _is_param(value: Any) -> bool:
    return isinstance(value, dict) and set(value) == {"param"} and isinstance(value["param"], str)


def _geo_file(value: Any) -> bool:
    return isinstance(value, str) and value.startswith("files/")


def _area_place(place: Any) -> bool:
    """A place an area can name: a country, or a US state as US-XX."""
    if not isinstance(place, str) or not place.strip():
        return False
    text = place.strip()
    if re.fullmatch(r"US-[A-Za-z]{2}", text):
        return state_id(text[3:]) is not None
    return country_id(text) is not None


def _quote(name: str) -> str:
    return '"' + name.replace('"', '""') + '"'


def check_structure(spec: Any) -> tuple[list[str], list[str]]:
    """Shape errors (which stop the map from drawing) and warnings."""
    errors: list[str] = []
    warnings: list[str] = []
    if not isinstance(spec, dict):
        return ["The map must be a JSON object."], warnings
    view = spec.get("view", {})
    if not isinstance(view, dict):
        errors.append("view must be an object.")
        view = {}
    for key, allowed in (("projection", PROJECTIONS), ("style", STYLES), ("streets", STREET_LOOKS), ("outside", OUTSIDES)):
        if key in view and view[key] not in allowed:
            errors.append(f"view.{key} must be one of {', '.join(allowed)}.")
    if "borders" in view and not isinstance(view["borders"], bool):
        errors.append("view.borders must be true or false.")
    if "boundaries" in view and view["boundaries"] not in ("us-states", "us-counties"):
        errors.append("view.boundaries must be us-states or us-counties.")
    area = view.get("area")
    if area is not None and not (area == "world" or _geo_file(area) or (isinstance(area, list) and area)):
        errors.append('view.area must be "world", a list of places (countries by ISO code or name, US states as US-XX), '
                      "or a workspace GeoJSON/TopoJSON file (files/…). To centre on a point, leave area unset (the map frames "
                      "the data) or set view.center [lon, lat] with view.zoom.")
    elif isinstance(area, list):
        unknown = [str(place) for place in area if not _area_place(place)]
        if unknown:
            errors.append(f"view.area: {', '.join(unknown[:5])} {'is' if len(unknown) == 1 else 'are'} not a country (ISO code or name) "
                          "or a US state (US-XX, such as US-WA).")
    if view.get("streets") is not None and area == "world":
        warnings.append("A street map is a local map (a city, a region, a state or country): for the world, use a drawn map (leave streets unset).")
    for key in ("center", "rotate"):
        value = view.get(key)
        if value is not None and not (isinstance(value, list) and 2 <= len(value) <= 3
                                      and all(isinstance(item, (int, float)) and not isinstance(item, bool) for item in value)):
            errors.append(f"view.{key} must be [longitude, latitude] numbers.")
    if "theme" in view and not isinstance(view["theme"], str):
        errors.append("view.theme must be a chart theme id (or \"none\").")
    if "labels" in view and not isinstance(view["labels"], bool):
        errors.append("view.labels must be true or false.")
    fields = spec.get("fields", {})
    if not isinstance(fields, dict):
        errors.append("fields must map field names to semantic annotations.")
        fields = {}
    for name, annotation in fields.items():
        if isinstance(annotation, str):
            continue
        if not isinstance(annotation, dict) or not isinstance(annotation.get("semanticType", ""), str):
            errors.append(f"fields.{name} must be a semantic type or {{\"semanticType\", \"unit\", \"displayName\", ...}}.")
        elif "divergingMidpoint" in annotation and not isinstance(annotation["divergingMidpoint"], (int, float)):
            errors.append(f"fields.{name}.divergingMidpoint must be a number.")
        elif "colors" in annotation and not colors_ok(annotation["colors"]):
            errors.append(f"fields.{name}.colors must map category values to colours or roles (positive, negative, neutral), e.g. {{\"Republican\": \"#d62728\", \"Excluded\": \"negative\"}}.")
        elif "thresholds" in annotation and not (isinstance(annotation["thresholds"], list) and annotation["thresholds"]
                                                 and all(_number(value) for value in annotation["thresholds"])):
            errors.append(f"fields.{name}.thresholds must list colour class breaks as numbers, such as [20, 40, 60, 80].")
        elif "sortOrder" in annotation and not (isinstance(annotation["sortOrder"], list) and annotation["sortOrder"]
                                                and all(isinstance(value, (str, int, float)) and not isinstance(value, bool)
                                                        for value in annotation["sortOrder"])):
            errors.append(f"fields.{name}.sortOrder must list the field's values in order, such as [\"Low\", \"Medium\", \"High\"].")
        elif "domain" in annotation and not (isinstance(annotation["domain"], list) and len(annotation["domain"]) == 2
                                             and all(_number(value) for value in annotation["domain"])
                                             and annotation["domain"][0] < annotation["domain"][1]):
            errors.append(f"fields.{name}.domain must be [min, max] numbers with min < max.")
    if view.get("projection") == "planar":
        if not _geo_file(area):
            errors.append("view.projection planar draws a plan's own x/y: set view.area to the plan's files/… GeoJSON.")
        if view.get("streets") is not None:
            warnings.append("A plan is a drawn map; the street map is left off.")

    data = spec.get("data", {})
    if not isinstance(data, dict):
        errors.append("data must be an object of named sources.")
        data = {}
    for name, source in data.items():
        if not isinstance(source, dict):
            errors.append(f"data.{name} must be an object.")
        elif isinstance(source.get("table"), str) and source["table"]:
            pass
        elif isinstance(source.get("sql"), str) and isinstance(source.get("tables"), list):
            pass
        elif isinstance(source.get("values"), list):
            if len(source["values"]) > MAX_INLINE_ROWS:
                errors.append(f"data.{name} embeds {len(source['values'])} rows; keep inline values under {MAX_INLINE_ROWS} "
                              "and read larger data from a workspace table.")
        else:
            errors.append(f"data.{name} needs a table, sql with tables, or inline values.")

    layers = spec.get("layers")
    if not isinstance(layers, list):
        errors.append("layers must be a list.")
        layers = []
    if len(layers) > MAX_LAYERS:
        errors.append(f"Use at most {MAX_LAYERS} layers.")
    ids: list[str] = []
    for index, layer in enumerate(layers):
        if not isinstance(layer, dict):
            errors.append(f"layers[{index}] must be an object.")
            continue
        where = f"layers[{index}]" + (f" ({layer['name']})" if isinstance(layer.get("name"), str) else "")
        kind = layer.get("type")
        if kind not in LAYER_TYPES:
            errors.append(f"{where}.type must be one of {', '.join(LAYER_TYPES)}.")
            continue
        ids.append(layer.get("id") if isinstance(layer.get("id"), str) and layer.get("id") else f"layer{index + 1}")
        if "data" in layer and layer["data"] not in data:
            errors.append(f"{where} reads data \"{layer['data']}\", which is not defined in data.")
        if kind != "shapes" and not layer.get("data"):
            errors.append(f"{where} needs data.")

        def located(location: Any) -> bool:
            return isinstance(location, dict) and (bool(location.get("key")) or (bool(location.get("lon")) and bool(location.get("lat"))))

        if kind == "flows":
            if not located(layer.get("from")) or not located(layer.get("to")):
                errors.append(f"{where}: flows need from and to, each a key or lon/lat.")
        elif kind == "regions":
            if not layer.get("key"):
                errors.append(f"{where}: regions need key, the field naming each row's region.")
        elif kind in ("points", "heatmap", "hexbin", "paths", "vectors"):
            if not layer.get("lon") or not layer.get("lat"):
                errors.append(f"{where}: {kind} need lon and lat fields.")
            if kind == "vectors" and not layer.get("angle") and not (layer.get("u") and layer.get("v")):
                errors.append(f"{where}: vectors need angle (degrees clockwise from north) or u and v (east and north components).")
        elif kind == "shapes":
            if not isinstance(layer.get("geo"), str):
                errors.append(f"{where}: shapes need geo, a built-in set or a files/… GeoJSON.")
        elif not located(layer):
            errors.append(f"{where}: {kind} need key or lon and lat.")
        if kind == "labels" and not layer.get("text"):
            errors.append(f"{where}: labels need text, the field to show.")
        for location in (layer, layer.get("from"), layer.get("to")):
            if isinstance(location, dict) and "keyType" in location and location["keyType"] not in KEY_TYPES:
                errors.append(f"{where}.keyType must be one of {', '.join(KEY_TYPES)}.")
        color = layer.get("color")
        if kind == "regions" and isinstance(color, dict) and isinstance(color.get("field"), str):
            declared = fields.get(color["field"])
            semantic = declared if isinstance(declared, str) else declared.get("semanticType") if isinstance(declared, dict) else None
            if semantic in ADDITIVE_TYPES:
                warnings.append(f"{where} colours regions by {color['field']}, a {semantic} that adds up: big regions dominate. "
                                "Map a rate (per capita, share) instead, or show the totals as bubbles.")
        if isinstance(color, dict):
            if "method" in color and color["method"] not in CLASS_METHODS:
                errors.append(f"{where}.color.method must be one of {', '.join(CLASS_METHODS)}.")
            if color.get("method") == "threshold" and not color.get("thresholds"):
                errors.append(f"{where}.color: the threshold method needs thresholds.")
            if color.get("type") == "bivariate" and (not color.get("field") or not color.get("field2")):
                errors.append(f"{where}.color: a bivariate colour needs field and field2.")
            if "colors" in color and not colors_ok(color["colors"]):
                errors.append(f"{where}.color.colors must map category values to CSS colours or roles (positive, negative, neutral), such as {{\"Republican\": \"#d62728\", \"Excluded\": \"negative\"}}.")
        if "curve" in layer and layer["curve"] not in ("arc", "great-circle", "straight"):
            errors.append(f"{where}.curve must be arc, great-circle, or straight.")
        if "legs" in layer and not isinstance(layer["legs"], bool):
            errors.append(f"{where}.legs must be true or false.")
        if "layout" in layer and layer["layout"] != "dorling":
            errors.append(f"{where}.layout must be dorling.")
        if "direction" in layer and layer["direction"] not in FLOW_DIRECTIONS:
            errors.append(f"{where}.direction must be one of {', '.join(FLOW_DIRECTIONS)}.")
        if ("u" in layer) != ("v" in layer):
            errors.append(f"{where}: u and v go together.")
        link = layer.get("selectionFilter")
        if link is not None and not (isinstance(link, dict) and isinstance(link.get("layer"), str) and isinstance(link.get("field"), str)):
            errors.append(f"{where}.selectionFilter needs layer and field.")
        when = layer.get("when")
        if when is not None and not (isinstance(when, dict) and isinstance(when.get("param"), str) and isinstance(when.get("in"), list)):
            errors.append(f"{where}.when needs param and in, the list of values that show the layer.")
        for encoding in (color, layer.get("size")):
            if isinstance(encoding, dict) and "aggregate" in encoding and encoding["aggregate"] not in AGGREGATES:
                errors.append(f"{where}: aggregate must be one of {', '.join(AGGREGATES)}.")
        size = layer.get("size")
        if isinstance(size, dict) and "domain" in size and not size_domain_ok(size["domain"]):
            errors.append(f"{where}.size.domain must be [low, high] numbers with 0 ≤ low < high.")
        if isinstance(size, dict) and "range" in size and not size_range_ok(size["range"]):
            errors.append(f"{where}.size.range must be [smallest, largest] pixel sizes with 0 ≤ smallest ≤ largest.")
        filters = layer.get("filter", [])
        if not isinstance(filters, list):
            errors.append(f"{where}.filter must be a list.")
        else:
            for item in filters:
                if not isinstance(item, dict) or not item.get("field"):
                    errors.append(f"{where}: each filter needs a field.")
                elif "op" in item and item["op"] not in FILTER_OPS:
                    errors.append(f"{where}: filter op must be one of {', '.join(FILTER_OPS)}.")
    for index, layer in enumerate(layers):
        link = layer.get("selectionFilter") if isinstance(layer, dict) else None
        if isinstance(link, dict) and isinstance(link.get("layer"), str) and link["layer"] not in ids:
            errors.append(f"layers[{index}].selectionFilter names layer \"{link['layer']}\", which does not exist.")
    duplicates = sorted({layer_id for layer_id in ids if ids.count(layer_id) > 1})
    if duplicates:
        errors.append(f"Layer id \"{duplicates[0]}\" is used twice.")

    controls = spec.get("controls", [])
    if not isinstance(controls, list):
        errors.append("controls must be a list.")
        controls = []
    if len(controls) > MAX_CONTROLS:
        errors.append(f"Use at most {MAX_CONTROLS} controls.")
    params: set[str] = set()
    for index, control in enumerate(controls):
        if not isinstance(control, dict) or control.get("type") not in CONTROL_TYPES:
            errors.append(f"controls[{index}].type must be one of {', '.join(CONTROL_TYPES)}.")
            continue
        kind = control["type"]
        if kind in PARAM_CONTROLS:
            param = control.get("param") or control.get("field")
            if not param:
                errors.append(f"controls[{index}] ({kind}) needs param or field.")
                continue
            params.add(param)
            if control.get("data") is not None and control["data"] not in data:
                errors.append(f"controls[{index}] reads data \"{control['data']}\", which is not defined.")
            if kind == "select" and not control.get("options") and not (control.get("field") and control.get("data")):
                errors.append(f"controls[{index}] (select) needs options, or field and data to list values from.")
        if kind in ("details", "stats", "search") and control.get("layer") and control["layer"] not in ids:
            errors.append(f"controls[{index}] ({kind}) names layer \"{control['layer']}\", which does not exist.")

    def check_ref(value: Any, where: str) -> None:
        if _is_param(value) and value["param"] not in params:
            errors.append(f"{where} uses param \"{value['param']}\", which no control defines.")

    for index, layer in enumerate(layers):
        if not isinstance(layer, dict):
            continue
        for key in ("color", "size"):
            if isinstance(layer.get(key), dict):
                check_ref(layer[key].get("field"), f"layers[{index}].{key}.field")
        if isinstance(layer.get("when"), dict) and isinstance(layer["when"].get("param"), str):
            check_ref({"param": layer["when"]["param"]}, f"layers[{index}].when")
        for item in layer.get("filter", []) if isinstance(layer.get("filter"), list) else []:
            if isinstance(item, dict):
                check_ref(item.get("field"), f"layers[{index}].filter")
                check_ref(item.get("value"), f"layers[{index}].filter")
    if not layers and not errors:
        warnings.append("The map has no layers; it shows only its places.")
    return errors, warnings


def map_tables(spec: dict[str, Any]) -> list[str]:
    if "template" in spec and not template_errors(spec):
        spec = compile_template(spec)
    tables: list[str] = []
    for source in (spec.get("data") or {}).values():
        if isinstance(source, dict):
            if isinstance(source.get("table"), str):
                tables.append(source["table"])
            elif isinstance(source.get("tables"), list):
                tables.extend(table for table in source["tables"] if isinstance(table, str))
    return list(dict.fromkeys(tables))


def _load_rows(workspace: Any, source: dict[str, Any]) -> tuple[list[dict[str, Any]], list[str]]:
    from data_formulator.app_queries import run_app_sql
    if "values" in source:
        rows = [row for row in source["values"] if isinstance(row, dict)]
        return rows, sorted({key for row in rows for key in row})
    tables = source.get("tables") if "tables" in source else [source["table"]]
    sql = source.get("sql") or f"select * from {_quote(source['table'])}"
    result = run_app_sql(workspace, tables, sql, [], VALIDATION_ROWS)
    return result["rows"], list(result.get("columns") or (result["rows"][0].keys() if result["rows"] else []))


def _fields(layer: dict[str, Any]) -> list[tuple[str, str]]:
    """(field, role) pairs a layer reads from its rows."""
    found: list[tuple[str, str]] = []
    for role in ("key", "lon", "lat", "text", "group", "order", "weight", "angle", "u", "v"):
        if isinstance(layer.get(role), str) and (role != "key" or layer.get("type") != "shapes"):
            found.append((layer[role], role))
    for end in ("from", "to"):
        location = layer.get(end)
        if isinstance(location, dict):
            for role in ("key", "lon", "lat"):
                if isinstance(location.get(role), str):
                    found.append((location[role], f"{end}.{role}"))
    for encoding in ("color", "size"):
        value = layer.get(encoding)
        if isinstance(value, dict) and layer.get("type") != "shapes":
            for key in ("field", "field2"):
                if isinstance(value.get(key), str):
                    found.append((value[key], f"{encoding}.{key}"))
    link = layer.get("selectionFilter")
    if isinstance(link, dict) and isinstance(link.get("field"), str):
        found.append((link["field"], "selectionFilter.field"))
    tooltip = layer.get("tooltip")
    if isinstance(tooltip, list):
        for item in tooltip:
            field = item if isinstance(item, str) else item.get("field") if isinstance(item, dict) else None
            if isinstance(field, str):
                found.append((field, "tooltip"))
    for item in layer.get("filter", []) if isinstance(layer.get("filter"), list) else []:
        if isinstance(item, dict) and isinstance(item.get("field"), str):
            found.append((item["field"], "filter"))
    return found


def _coordinates_box(value: Any, box: list[float]) -> None:
    """Grow ``box`` ([west, south, east, north]) over nested GeoJSON coordinates."""
    if isinstance(value, list) and len(value) >= 2 and _number(value[0]) and _number(value[1]):
        box[0], box[1] = min(box[0], value[0]), min(box[1], value[1])
        box[2], box[3] = max(box[2], value[0]), max(box[3], value[1])
    elif isinstance(value, list):
        for item in value:
            _coordinates_box(item, box)


def _geometry_box(geometry: Any, box: list[float]) -> None:
    if not isinstance(geometry, dict):
        return
    if geometry.get("type") == "GeometryCollection":
        for item in geometry.get("geometries") or []:
            _geometry_box(item, box)
    else:
        _coordinates_box(geometry.get("coordinates"), box)


def _read_geo(workspace: Any, path: str, planar: bool = False) -> tuple[list[dict[str, Any]] | None, tuple[float, ...] | None, str | None]:
    """A workspace GeoJSON/TopoJSON file's features (id and properties), its bounds, or a problem.

    Coordinates must be longitude/latitude unless the map is a ``planar`` plan, whose x/y are its own units.
    """
    name = path.removeprefix("files/")
    try:
        if not hasattr(workspace, "read_workspace_file"):
            return None, None, None
        _, content = workspace.read_workspace_file(name)
        document = json.loads(content.decode("utf-8"))
    except FileNotFoundError:
        return None, None, f"{path} does not exist; save the boundaries as a workspace file first (create_file)."
    except Exception as error:  # noqa: BLE001 - any parse problem is reported to the model
        return None, None, f"{path} is not readable GeoJSON or TopoJSON ({error})."
    box = [math.inf, math.inf, -math.inf, -math.inf]
    if isinstance(document, dict) and document.get("type") == "Topology" and isinstance(document.get("objects"), dict):
        first = next(iter(document["objects"].values()), {})
        features = [{"id": item.get("id"), "properties": item.get("properties") or {}} for item in first.get("geometries", [])]
        # Quantized arcs only say where they are through the transform; the file's bbox does.
        bbox = document.get("bbox")
        if not document.get("transform") and isinstance(document.get("arcs"), list):
            _coordinates_box(document["arcs"], box)
        elif isinstance(bbox, list) and len(bbox) >= 4 and all(_number(value) for value in bbox[:4]):
            box = [float(value) for value in bbox[:4]]
    elif isinstance(document, dict) and document.get("type") in ("FeatureCollection", "Feature"):
        features = [item for item in (document.get("features") or [] if document["type"] == "FeatureCollection" else [document])
                    if isinstance(item, dict)]
        for item in features:
            _geometry_box(item.get("geometry"), box)
    else:
        return None, None, f"{path} is not GeoJSON or TopoJSON (a FeatureCollection, Feature, or Topology)."
    if not features:
        return None, None, f"{path} has no features."
    if not math.isfinite(box[0]):
        return features, None, None
    if not planar and (box[0] < -180.5 or box[2] > 360.5 or box[1] < -90.5 or box[3] > 90.5):
        return None, None, (f"{path} has coordinates up to ({_fmt(box[2])}, {_fmt(box[3])}), which are not longitude/latitude. "
                            "A place on the earth in a projected coordinate system: get it as WGS84 longitude/latitude "
                            "(EPSG:4326) — most portals export GeoJSON that way (ArcGIS: f=geojson&outSR=4326). A plan "
                            "that is not on the earth (floor plan, seating chart): set view.projection to planar.")
    return features, tuple(box), None


def _custom_keys(features: list[dict[str, Any]], path: str, feature_key: str | None) -> tuple[set[str] | None, str | None]:
    """The normalized keys of a geo file's features, or an error."""
    keys: set[str] = set()
    for index, item in enumerate(features):
        properties = item.get("properties") or {}
        if feature_key:
            if feature_key not in properties:
                return None, (f"{path} features have no \"{feature_key}\" property; properties include "
                              f"{', '.join(list(properties)[:12]) or 'none'}.")
            raw = properties[feature_key]
        else:
            raw = item.get("id", properties.get("id", properties.get("name", properties.get("NAME", index))))
        keys.add(normalize_key(raw))
    return keys, None


def check_data(spec: dict[str, Any], workspace: Any,
               offered: list[tuple[str, str]] | None = None) -> tuple[list[str], list[str], list[str]]:
    """Check fields and joins against the data: (errors, warnings, colour scale summaries).

    ``offered`` lists a template's (channel, column) choices, checked against its ``main`` data.
    """
    errors: list[str] = []
    warnings: list[str] = []
    scales: list[str] = []
    rows_by_source: dict[str, list[dict[str, Any]]] = {}
    columns_by_source: dict[str, list[str]] = {}
    for name, source in (spec.get("data") or {}).items():
        try:
            rows, columns = _load_rows(workspace, source)
        except (ValueError, FileNotFoundError) as error:
            errors.append(f"data.{name}: {error}")
            continue
        rows_by_source[name] = rows
        columns_by_source[name] = columns
        if name == "main":
            for channel, column in offered or []:
                if column not in columns:
                    errors.append(f"encoding.{channel}: \"{column}\" is not a column of the data (columns: {', '.join(columns[:30])}).")
        if not rows:
            warnings.append(f"data.{name} has no rows.")
    view = spec.get("view") or {}
    geography = map_boundaries(view, spec.get("layers") or [])
    planar = view.get("projection") == "planar"
    geo_cache: dict[str, tuple[list[dict[str, Any]] | None, tuple[float, ...] | None, str | None]] = {}

    def read_geo(path: str) -> tuple[list[dict[str, Any]] | None, tuple[float, ...] | None, str | None]:
        if path not in geo_cache:
            geo_cache[path] = _read_geo(workspace, path, planar)
        return geo_cache[path]

    def custom_keys(path: str, feature_key: str | None) -> tuple[set[str] | None, str | None]:
        features, _, problem = read_geo(path)
        return (None, problem) if problem or features is None else _custom_keys(features, path, feature_key)

    geography_box = None
    if _geo_file(geography):
        _, geography_box, problem = read_geo(geography)
        if problem:
            errors.append(f"view.area: {problem}")

    # The shown layers' point longitudes, to check a set view against the data it frames.
    longitudes: list[float] = []
    for index, layer in enumerate(spec.get("layers") or []):
        where = f"layers[{index}]" + (f" ({layer['name']})" if isinstance(layer.get("name"), str) else "")
        source = layer.get("data")
        if layer.get("type") == "shapes":
            geo = layer.get("geo")
            if _geo_file(geo):
                keys, problem = custom_keys(geo, layer.get("featureKey"))
                if problem:
                    errors.append(f"{where}: {problem}")
            continue
        if source not in columns_by_source:
            continue
        columns = columns_by_source[source]
        rows = rows_by_source[source]
        missing = [(field, role) for field, role in _fields(layer) if field not in columns]
        for field, role in missing:
            errors.append(f"{where}.{role}: \"{field}\" is not a column of data.{source} (columns: {', '.join(columns[:30])}).")
        if missing or not rows:
            continue
        for location, label in ((layer, ""), (layer.get("from"), "from "), (layer.get("to"), "to ")):
            if not isinstance(location, dict):
                continue
            if location.get("key"):
                key_field = location["key"]
                geo = layer_geo_set(location.get("geo"), location.get("keyType"), geography)
                values = list(dict.fromkeys(row.get(key_field) for row in rows if row.get(key_field) not in (None, "")))
                if not values:
                    warnings.append(f"{where}: {label}key \"{key_field}\" is empty in every row.")
                    continue
                if geo in BUILT_IN_SETS:
                    unmatched = [value for value in values if region_id(value, geo, location.get("keyType", "auto")) is None]
                elif geo.startswith("files/"):
                    keys, problem = custom_keys(geo, location.get("featureKey"))
                    if problem:
                        errors.append(f"{where}: {problem}")
                        continue
                    unmatched = [] if keys is None else [value for value in values if normalize_key(value) not in keys]
                else:
                    errors.append(f"{where}.geo must be countries, us-states, us-counties, or a files/… GeoJSON path.")
                    continue
                if unmatched:
                    share = len(unmatched) / len(values)
                    sample = ", ".join(repr(value) for value in unmatched[:8])
                    message = (f"{where}: {len(unmatched)} of {len(values)} {label}key values in \"{key_field}\" match no {geo} region "
                               f"(e.g. {sample}).")
                    if share > 0.5:
                        message += (" Check keyType and geo: countries take ISO codes or names, us-states take names, "
                                    "abbreviations, or FIPS, us-counties take 5-digit FIPS.")
                    else:
                        message += " Rename them in the data (or ignore aggregates like 'World' and regions) if they should show."
                    warnings.append(message)
            elif location.get("lon") and location.get("lat"):
                bad = 0
                outside = 0
                for row in rows:
                    try:
                        lon, lat = float(row.get(location["lon"])), float(row.get(location["lat"]))
                    except (TypeError, ValueError):
                        bad += 1
                        continue
                    if not planar and (abs(lat) > 90 or abs(lon) > 180):
                        bad += 1
                        continue
                    if layer.get("visible") is not False:
                        longitudes.append(lon)
                    if geography_box and not (geography_box[0] <= lon <= geography_box[2] and geography_box[1] <= lat <= geography_box[3]):
                        outside += 1
                if bad:
                    warnings.append(f"{where}: {bad} of {len(rows)} rows have missing or out-of-range {label}coordinates "
                                    f"({location['lon']}, {location['lat']}); check that lon and lat are not swapped.")
                if outside > 0.5 * len(rows):
                    axes = ("x", "y") if planar else ("lon", "lat")
                    warnings.append(f"{where}: {outside} of {len(rows)} {label}points lie outside {geography}, which spans "
                                    f"{axes[0]} {_fmt(geography_box[0])} … {_fmt(geography_box[2])}, {axes[1]} {_fmt(geography_box[1])} … "
                                    f"{_fmt(geography_box[3])}; " + ("check that the data's x/y use the plan's units." if planar
                                                                   else "use boundaries that cover the data."))
        color = layer.get("color")
        color_field = color.get("field") if isinstance(color, dict) else None
        order = ((spec.get("fields") or {}).get(color_field) or {}) if isinstance(color_field, str) else {}
        order = order.get("sortOrder") if isinstance(order, dict) else None
        if isinstance(order, list) and order:
            listed = {str(value).strip().lower() for value in order}
            left = list(dict.fromkeys(str(row.get(color_field)) for row in rows
                                      if row.get(color_field) not in (None, "") and str(row.get(color_field)).strip().lower() not in listed))
            if left:
                sample = ", ".join(repr(value) for value in left[:8])
                warnings.append(f"fields.{color_field}.sortOrder leaves out {len(left)} value(s) of the data ({sample}): they take other "
                                "colours, outside the order. List them, unless they are missing answers (No data, Unknown), which are grey.")
        forced = isinstance(color, dict) and (color.get("method") == "continuous" or color.get("domain") is not None)
        if forced and isinstance(color_field, str) and color_field in columns:
            numbers = [row[color_field] for row in rows if _number(row.get(color_field))]
            annotation = (spec.get("fields") or {}).get(color_field)
            mid = annotation.get("divergingMidpoint", 0) if isinstance(annotation, dict) else 0
            scheme = str(color.get("scheme") or "").lower()
            # A named one-way scheme keeps the scale one-way (as in src/maps/semantics.ts colorDefaults).
            diverging = (color.get("type") == "diverging" or scheme in DIVERGING_SCHEMES
                         or (not scheme and bool(numbers) and min(numbers) < mid < max(numbers)))
            skew = _skewed(numbers, mid) if diverging else None
            if skew:
                warnings.append(f"{where}: \"{color_field}\" is skewed: 95% of values lie within {skew[0]:.3g} of the midpoint but the "
                                f"farthest is {skew[1]:.3g} away, so a continuous scale washes most places out. Leave method and domain "
                                "unset (the map then classes it up to the 95th percentile) or set thresholds.")
        if isinstance(color_field, str) and color_field in columns:
            summary, crowded = _color_report(where, layer, color, color_field, rows, spec)
            scales.extend([summary] if summary else [])
            warnings.extend([crowded] if crowded else [])
            distinct = {str(row.get(color_field)) for row in rows if row.get(color_field) not in (None, "")}
            categorical = color.get("type") in ("categorical", "ordinal") or not all(_number(row.get(color_field)) for row in rows
                                                                          if row.get(color_field) not in (None, ""))
            if categorical and len(distinct) > LEGEND_CATEGORIES:
                warnings.append(f"{where}: colours {len(distinct)} categories of \"{color_field}\"; the legend lists "
                                f"{LEGEND_CATEGORIES} and colours repeat. Keep the leading values and group the rest as \"Other\".")
        if len(rows) >= VALIDATION_ROWS and layer.get("type") in ("regions", "bubbles", "spikes", "labels"):
            warnings.append(f"{where}: data.{source} has {VALIDATION_ROWS:,}+ rows; aggregate it per place with sql for a faster map.")

    for index, control in enumerate(spec.get("controls") or []):
        field = control.get("field")
        if not isinstance(field, str) or control.get("type") not in PARAM_CONTROLS:
            continue
        sources = [control["data"]] if control.get("data") else [name for name, columns in columns_by_source.items() if field in columns]
        if not sources:
            errors.append(f"controls[{index}]: no data source has the field \"{field}\".")
            continue
        for name in sources:
            if name in columns_by_source and field not in columns_by_source[name]:
                errors.append(f"controls[{index}]: \"{field}\" is not a column of data.{name}.")
            elif name in rows_by_source:
                distinct = {str(row.get(field)) for row in rows_by_source[name] if row.get(field) not in (None, "")}
                if len(distinct) < 2:
                    warnings.append(f"controls[{index}]: \"{field}\" has {len(distinct)} distinct value(s); the control does nothing.")
                elif control.get("type") == "checkboxes" and len(distinct) > MAX_FILTER_VALUES:
                    warnings.append(
                        f"controls[{index}]: \"{field}\" has {len(distinct)} distinct values, too many to tick one by one; "
                        "filter on a short category column, or use a range control for a number."
                    )
                elif control.get("type") == "slider" and control.get("value") is None:
                    sparse = _sparse_opening(rows_by_source[name], field)
                    if sparse:
                        warnings.append(f"The time slider on \"{field}\" {sparse}")
    view_warning = _view_frame_warning(view, longitudes)
    if view_warning:
        warnings.append(view_warning)
    return errors, warnings, scales


def _sparse_opening(rows: list[dict[str, Any]], field: str) -> str | None:
    """Why a time slider's opening frame (its last, as the map orders them) would show little, or None.

    It opens on the last value: sorted as numbers when all are numeric, else as text with numbers in order.
    """
    counts: dict[str, int] = {}
    originals: dict[str, Any] = {}
    for row in rows:
        value = row.get(field)
        if value is None or (isinstance(value, str) and not value.strip()):
            continue
        key = str(value)
        counts[key] = counts.get(key, 0) + 1
        originals.setdefault(key, value)
    if len(counts) < 3:
        return None
    numeric = all(_number(value) or (isinstance(value, str) and _numeric_text(value)) for value in originals.values())
    natural = lambda key: [int(part) if part.isdigit() else part for part in re.split(r"(\d+)", key)]
    ordered = sorted(counts, key=(lambda key: float(key)) if numeric else natural)
    last = ordered[-1]
    typical = sorted(counts.values())[len(counts) // 2]
    if counts[last] * 4 > typical:
        return None
    busiest = max(ordered, key=lambda key: counts[key])
    return (f"opens on its last frame, {last}, which has {counts[last]:,} of {sum(counts.values()):,} rows (a typical frame has "
            f"{typical:,}), so the map opens nearly empty. If the latest frame is not the point, open on a fuller one: "
            f"give the slider a value, e.g. {{\"type\": \"slider\", \"field\": \"{field}\", \"value\": {json.dumps(originals[busiest], default=str)}}} "
            f"in controls ({counts[busiest]:,} rows).")


def _numeric_text(value: str) -> bool:
    try:
        float(value)
        return True
    except ValueError:
        return False


def _view_frame_warning(view: dict[str, Any], longitudes: list[float]) -> str | None:
    """A set center and zoom that frames far more than the points (they show small in the middle) or crops them.

    zoom 1 fits the whole world (360° of longitude) in the panel; zoom multiplies that scale.
    """
    zoom = view.get("zoom")
    if not view.get("center") or not _number(zoom) or zoom <= 0 or len(longitudes) < 2:
        return None
    if view.get("projection") in ("orthographic", "albersUsa", "planar"):
        return None
    span = max(max(longitudes) - min(longitudes), 0.01)
    frame = 360 / zoom
    fit = 360 / (span * 1.3)
    if frame > 8 * span:
        return (f"view.zoom {_fmt(zoom)} frames about {_fmt(frame)}° of longitude, but the points span {_fmt(span)}°: they show "
                f"small in the middle. zoom multiplies the whole world's scale (1 = the whole world), not the area's. Leave "
                f"view.center and view.zoom unset so the map frames the data, or use a zoom near {_fmt(fit)}.")
    if frame < 0.7 * span:
        return (f"view.zoom {_fmt(zoom)} frames about {_fmt(frame)}° of longitude, but the points span {_fmt(span)}°: the "
                f"view crops them. Leave view.center and view.zoom unset so the map frames the data, or use a zoom near {_fmt(fit)}.")
    return None


def validate_map(spec: Any, workspace: Any | None) -> dict[str, Any]:
    """Validate a spec; raise ValueError listing errors, else return tables, warnings and colour scale summaries.

    A template map is checked as the layer spec it compiles to. ``color_scales`` describes each coloured
    layer's values (spread, and places per class under explicit thresholds) so the model can judge its scale.
    """
    offered: list[tuple[str, str]] = []
    if isinstance(spec, dict):
        spec = normalize_map(spec)
    if isinstance(spec, dict) and "template" in spec:
        problems = template_errors(spec)
        if problems:
            raise ValueError("; ".join(problems[:12]))
        offered = offered_columns(spec)
        spec = compile_template(spec)
    errors, warnings = check_structure(spec)
    if errors:
        raise ValueError("; ".join(errors[:12]))
    tables = map_tables(spec)
    scales: list[str] = []
    if workspace is not None:
        available = set(workspace.list_tables())
        missing = [table for table in tables if table not in available]
        if missing:
            listed = ", ".join(sorted(available)[:30]) or "none"
            raise ValueError(f"Unknown workspace tables: {', '.join(missing)}. Load or create them first. Available: {listed}")
        data_errors, data_warnings, scales = check_data(spec, workspace, offered)
        if data_errors:
            raise ValueError("; ".join(data_errors[:12]))
        warnings.extend(data_warnings)
    return {"tables": tables, "warnings": warnings, "color_scales": scales}
