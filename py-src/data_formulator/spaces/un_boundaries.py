# Copyright (c) Microsoft Corporation.
# Licensed under the MIT License.

"""World boundaries from the United Nations, for spaces whose world maps follow the UN's own (profile ``boundaries``).

UN Geodata simplified (UN Geospatial, generalised from its 1:25 million data) is what the UN's world maps are drawn
from: map No. 4651 Rev.4 traces exactly its coastlines and boundaries, in Eckert IV centred on 11°E. Its terms let
anyone use it, crediting the United Nations, but not commercially, so it is downloaded when a space is installed
rather than kept in this repository.

``fetch()`` downloads its country polygons (layer 2, BNDA) and boundary lines (layer 1, BNDL) as GeoJSON;
``boundaries_document()`` turns them into the file the map draws (src/maps/geography.ts, ``boundarySet``), which
``write()`` saves gzipped (served as such by routes.py):

    {"areas": FeatureCollection, one feature per ISO alpha-3 (parts sharing a code merged), id = the code,
               properties {name, status}; areas of undetermined status keep their own ids ("NDLSA-…"),
     "lines": {"coast", "border", "undetermined", "control"}: MultiLineStrings by the UN's line type}

``status`` is the UN's: state, territory, nsgt (Non-Self-Governing Territory), opt (Occupied Palestinian
Territory), special (Hong Kong, Macao, Taiwan), undetermined, or antarctica.
"""

from __future__ import annotations

import gzip
import json
import urllib.parse
import urllib.request
from pathlib import Path
from typing import Any

SERVICE = "https://pro-ags2.dfs.un.org/arcgis/rest/services/Hosted/UN_Geodata_simplified/FeatureServer"
ITEM_URL = "https://geoportal.un.org/arcgis/home/item.html?id=fa74ef8499094e41bf0d025006e37fc9"
AREAS_LAYER, LINES_LAYER = 2, 1

# BNDA ``stscod``.
STATUS = {0: "antarctica", 1: "state", 2: "opt", 3: "nsgt", 4: "territory", 5: "special", 99: "undetermined"}
# BNDL ``bdytyp`` -> how it is drawn: 0 coastline; 1 international boundary; 2 special boundary line (the Golan) and
# 3 undetermined boundary, dashed; 4 the Line of Control in Jammu and Kashmir, dotted. 99 marks the edges of the
# projection's sheet (the antimeridian, the pole), which are not boundaries.
LINE_KINDS = {0: "coast", 1: "border", 2: "undetermined", 3: "undetermined", 4: "control"}
# Areas of undetermined status (``stscod`` 99) by their ``iso3cd``: the UN leaves most unnamed; the names are only
# for the map's tooltip.
UNDETERMINED = {
    "xjk": "Jammu and Kashmir", "xac": "Aksai Chin", "xap": "Arunachal Pradesh", "SDN": "Hala'ib Triangle",
    "EGY": "Bir Tawil", "SSD": "Ilemi Triangle", "RUS": "Southern Kuril Islands",
}
# Coordinates kept to 0.001° (about 100 m), well within the data's generalisation.
DIGITS = 3


def _query(layer: int, fields: str, timeout: float) -> dict[str, Any]:
    params = urllib.parse.urlencode({"where": "1=1", "outFields": fields, "outSR": 4326, "geometryPrecision": 4,
                                     "resultRecordCount": 2000, "f": "geojson"})
    with urllib.request.urlopen(f"{SERVICE}/{layer}/query?{params}", timeout=timeout) as response:
        collection = json.load(response)
    # ArcGIS reports failures (e.g. 503 while the service is down) in an HTTP 200 body.
    if "features" not in collection:
        raise ValueError(f"UN Geodata layer {layer}: {collection.get('error') or 'no features'}")
    if collection.get("exceededTransferLimit"):
        raise ValueError(f"UN Geodata layer {layer} has more features than one request returns")
    return collection


def fetch(timeout: float = 120) -> tuple[dict[str, Any], dict[str, Any]]:
    """The UN's country polygons and boundary lines, as GeoJSON in longitude/latitude."""
    return (_query(AREAS_LAYER, "iso3cd,nam_en,stscod", timeout), _query(LINES_LAYER, "bdytyp,iso3cd", timeout))


def _round(coordinates: Any) -> Any:
    """Coordinates rounded to ``DIGITS``, dropping points that then repeat."""
    if coordinates and isinstance(coordinates[0], (int, float)):
        return [round(coordinates[0], DIGITS), round(coordinates[1], DIGITS)]
    rounded = [_round(item) for item in coordinates]
    if rounded and isinstance(rounded[0][0], (int, float)):
        rounded = [point for index, point in enumerate(rounded) if index == 0 or point != rounded[index - 1]]
    return rounded


def _parts(geometry: dict[str, Any] | None, single: str) -> list[Any]:
    if not geometry:
        return []
    return [geometry["coordinates"]] if geometry["type"] == single else list(geometry["coordinates"])


def _slug(name: str) -> str:
    return "-".join("".join(char if char.isalnum() else " " for char in name.replace("'", "")).split())


def boundaries_document(areas: dict[str, Any], lines: dict[str, Any]) -> dict[str, Any]:
    """The map's boundaries file from the UN's polygons and lines (see the module docstring)."""
    merged: dict[str, dict[str, Any]] = {}
    for item in areas["features"]:
        properties = item.get("properties") or {}
        code = str(properties.get("iso3cd") or "").strip()
        status = STATUS.get(properties.get("stscod"), "territory")
        if not code:
            continue
        if status == "undetermined":
            name = UNDETERMINED.get(code) or str(properties.get("nam_en") or "").strip() or code
            key, name = f"NDLSA-{_slug(name)}", name
        else:
            key, name = code.upper(), str(properties.get("nam_en") or code).strip()
        entry = merged.setdefault(key, {"type": "Feature", "id": key, "properties": {"name": name, "status": status},
                                        "geometry": {"type": "MultiPolygon", "coordinates": []}})
        # Parts named on their own (Gaza, West Bank) go by their code together; the map names countries itself.
        if entry["properties"]["name"] != name:
            entry["properties"]["name"] = key
        entry["geometry"]["coordinates"] += [_round(polygon) for polygon in _parts(item.get("geometry"), "Polygon")]
    kinds: dict[str, list[Any]] = {kind: [] for kind in ("coast", "border", "undetermined", "control")}
    for item in lines["features"]:
        properties = item.get("properties") or {}
        kind = LINE_KINDS.get(properties.get("bdytyp"))
        # Antarctica's coast is drawn from its polygon, only when the data reaches it.
        if kind is None or (kind == "coast" and properties.get("iso3cd") == "ATA"):
            continue
        kinds[kind] += [_round(line) for line in _parts(item.get("geometry"), "LineString")]
    return {
        "areas": {"type": "FeatureCollection", "features": sorted(merged.values(), key=lambda item: item["id"])},
        "lines": {kind: {"type": "MultiLineString", "coordinates": parts} for kind, parts in kinds.items()},
    }


def write(path: Path, timeout: float = 120) -> Path:
    """Download the UN's boundaries and write the map's file to ``path``, gzipped (about 0.6 MB; 1.9 MB unpacked)."""
    document = boundaries_document(*fetch(timeout))
    path.parent.mkdir(parents=True, exist_ok=True)
    partial = path.with_name(path.name + ".part")
    partial.write_bytes(gzip.compress(json.dumps(document, separators=(",", ":")).encode("utf-8"), mtime=0))
    partial.replace(path)
    return path
