from __future__ import annotations

import json
from pathlib import Path

import pandas as pd
import pytest

from data_formulator.analyst.skills import build_registry
from data_formulator.analyst.skills.base import SkillContext
from data_formulator.analyst.skills.map.geo import country_id, county_id, normalize_name, region_id, state_id
from data_formulator.analyst.skills.map.validate import check_structure, validate_map
from data_formulator.datalake.workspace import Workspace


pytestmark = [pytest.mark.backend]

REPO = Path(__file__).resolve().parents[3]


@pytest.fixture
def workspace(tmp_path):
    workspace = Workspace("test-user", root_dir=tmp_path)
    workspace.write_parquet(pd.DataFrame({
        "country": ["United States", "Congo, Dem. Rep.", "Côte d'Ivoire", "World", "KOR"],
        "year": [2019, 2020, 2020, 2020, 2020],
        "value": [1.0, 2.0, 3.0, 4.0, 5.0],
    }), "indicators")
    workspace.write_parquet(pd.DataFrame({
        "city": ["Seattle", "Austin"], "lon": [-122.3, -97.7], "lat": [47.6, 30.3], "pop": [0.7, 1.0],
    }), "cities")
    return workspace


def _map(**overrides):
    body = {
        "view": {},
        "data": {"ind": {"table": "indicators"}},
        "layers": [{"id": "ind", "type": "regions", "data": "ind", "key": "country", "color": {"field": "value"}}],
        "controls": [{"type": "slider", "field": "year", "data": "ind", "play": True}],
    }
    body.update(overrides)
    return body


def _run(workspace, spec):
    skill = build_registry().get_skill("map")
    ctx = SkillContext(client=None, workspace=workspace, payload={"input_tables": []})
    generator = skill.handle_action("write_map", spec, ctx)
    events = []
    try:
        while True:
            events.append(next(generator))
    except StopIteration as stop:
        return events, stop.value


def test_registry_exposes_write_map_and_routes_maps_to_it() -> None:
    registry = build_registry()
    assert registry.action_owner("write_map") == "map"
    schema = {tool["function"]["name"]: tool["function"] for tool in registry.action_tools_for(["map"])}["write_map"]
    assert set(schema["parameters"]["required"]) == {"path", "title", "map"}
    body = registry.load_body("map")
    assert all(term in body for term in ("write_map", "keyType", "bivariate", "selectionFilter", "dorling", "great-circle", "semanticType", "theme"))
    assert "load `map`" in registry.load_body("meta")


def test_country_and_state_keys_resolve_like_the_renderer() -> None:
    assert {country_id(value) for value in ["USA", "US", "840", 840, "United States", "united states of america"]} == {"USA"}
    assert country_id("Congo, Dem. Rep.") == "COD" and country_id("Côte d'Ivoire") == "CIV" and country_id("Cote d'Ivoire") == "CIV"
    assert country_id("Korea, Rep.") == "KOR" and country_id("UK") == "GBR" and country_id("Kosovo") == "XKX"
    assert country_id("World") is None and country_id("FR", "iso3") is None
    assert state_id("CA") == state_id("California") == state_id(6) == state_id("06") == "06"
    assert state_id("Washington DC") == "11" and state_id("99") is None
    assert county_id(6037) == "06037" and county_id("99001") is None
    assert region_id("Texas", "us-states") == "48" and region_id("48201", "us-counties") == "48201"
    assert normalize_name("The Gambia") == "gambia"


def test_country_table_matches_the_renderers_copy() -> None:
    python_copy = json.loads((REPO / "py-src/data_formulator/analyst/skills/map/countries.json").read_text(encoding="utf-8"))
    frontend_copy = json.loads((REPO / "src/maps/data/countries.json").read_text(encoding="utf-8"))
    assert python_copy == frontend_copy


@pytest.mark.parametrize("spec, message", [
    ({"layers": "x"}, "layers must be a list"),
    ({"layers": [{"type": "pie", "data": "d"}]}, "type must be one of"),
    ({"data": {"d": {"values": []}}, "layers": [{"type": "regions", "data": "d"}]}, "regions need key"),
    ({"data": {"d": {"values": []}}, "layers": [{"type": "points", "data": "d", "lon": "x"}]}, "need lon and lat"),
    ({"data": {"d": {"values": []}}, "layers": [{"type": "flows", "data": "d", "from": {"key": "a"}}]}, "flows need from and to"),
    ({"data": {"d": {"values": []}}, "layers": [{"type": "regions", "data": "e", "key": "k"}]}, "not defined in data"),
    ({"data": {"d": {"values": []}}, "layers": [{"type": "regions", "data": "d", "key": "k", "color": {"field": {"param": "m"}}}]},
     "which no control defines"),
    ({"data": {"d": {"values": []}}, "layers": [{"type": "regions", "data": "d", "key": "k", "color": {"type": "bivariate", "field": "a"}}]},
     "needs field and field2"),
    ({"data": {"d": {"values": []}}, "layers": [{"type": "regions", "data": "d", "key": "k", "when": {"param": "m"}}]},
     "when needs param and in"),
    ({"data": {"d": {"values": []}}, "layers": [{"type": "regions", "data": "d", "key": "k", "when": {"param": "m", "in": ["a"]}}]},
     "which no control defines"),
    ({"view": {"projection": "robinson"}, "layers": []}, "view.projection must be one of"),
    ({"data": {"d": {"values": []}}, "layers": [{"id": "a", "type": "points", "data": "d", "lon": "x", "lat": "y",
                                               "selectionFilter": {"layer": "zz", "field": "f"}}]}, "does not exist"),
])
def test_structure_errors_explain_the_fix(spec, message) -> None:
    errors, _ = check_structure(spec)
    assert any(message in error for error in errors), errors


def test_write_map_saves_validated_spec_and_reports_unmatched_keys(workspace) -> None:
    events, observation = _run(workspace, {"filename": "indicators.map.json", "title": "Indicators", "map": _map()})

    assert [event["type"] for event in events] == ["action"]
    assert events[0]["action"] == "write_map" and events[0]["file"]["path"] == "files/indicators.map.json"
    metadata, content = workspace.read_workspace_file("indicators.map.json")
    saved = json.loads(content)
    assert saved["title"] == "Indicators" and saved["version"] == 1 and saved["layers"][0]["key"] == "country"
    assert (metadata.media_type, metadata.display_name, metadata.origin) == ("application/json", "Indicators", "agent")
    result = json.loads(observation)
    assert result["status"] == "delivered" and result["tables"] == ["indicators"]
    assert len(result["warnings"]) == 1 and "1 of 5" in result["warnings"][0] and "'World'" in result["warnings"][0]


def test_legacy_us_boundaries_do_not_force_a_nationwide_view():
    from data_formulator.analyst.skills.map.legacy import normalize_view
    from data_formulator.analyst.skills.map.view import map_boundaries

    for places in ("us-states", "us-counties"):
        view = normalize_view({"basemap": places})
        assert view == {"boundaries": places} and map_boundaries(view, []) == places
        assert normalize_view({"borders": places}) == view
        assert normalize_view(view) == view
        assert normalize_view({"geography": places, "fit": "geography"}) == {"area": ["USA"]}
        assert normalize_view({"basemap": places, "area": ["US-WA"]}) == {"area": ["US-WA"]}


def test_write_map_saves_an_earlier_basemap_and_tiles_view_as_area_and_streets(workspace) -> None:
    legacy = _map(view={"basemap": "world", "tiles": "light", "fit": "basemap"})
    _run(workspace, {"filename": "legacy.map.json", "title": "Legacy", "map": legacy})
    _, content = workspace.read_workspace_file("legacy.map.json")
    assert json.loads(content)["view"] == {"area": "world", "streets": "light"}


def test_write_map_keeps_us_boundaries_separate_from_the_extent(workspace) -> None:
    legacy = {"template": "points", "view": {"basemap": "us-states", "style": "dark"},
              "data": {"values": [{"lon": -121.5, "lat": 47.8}]}, "encoding": {"lon": "lon", "lat": "lat"}}
    _run(workspace, {"filename": "hikes.map.json", "title": "Hikes", "map": legacy})
    _, content = workspace.read_workspace_file("hikes.map.json")
    assert json.loads(content)["view"] == {"boundaries": "us-states", "style": "dark"}


@pytest.mark.parametrize("change, message", [
    ({"layers": [{"type": "regions", "data": "ind", "key": "nation", "color": {"field": "value"}}]}, '"nation" is not a column'),
    ({"data": {"ind": {"table": "missing"}}}, "Unknown workspace tables: missing"),
    ({"controls": [{"type": "slider", "field": "decade", "data": "ind"}]}, '"decade" is not a column'),
])
def test_write_map_refuses_specs_that_do_not_fit_the_data(workspace, change, message) -> None:
    events, observation = _run(workspace, {"filename": "bad.map.json", "title": "Bad", "map": _map(**change)})
    assert events[0]["type"] == "error" and message in observation
    assert observation.startswith("[MAP NOT CREATED]")
    assert not [item for item in workspace.list_workspace_files() if item.name == "bad.map.json"]


def test_validation_warns_about_swapped_coordinates_and_constant_controls(workspace) -> None:
    spec = {
        "data": {"c": {"table": "cities"}},
        "layers": [{"type": "points", "data": "c", "lon": "lat", "lat": "lon"}],
        "controls": [{"type": "checkboxes", "field": "city", "data": "c"}],
    }
    warnings = validate_map(spec, workspace)["warnings"]
    assert any("out-of-range" in warning and "swapped" in warning for warning in warnings)
    spec["layers"][0].update(lon="lon", lat="lat")
    assert validate_map(spec, workspace)["warnings"] == []


def test_validation_warns_when_a_time_slider_opens_on_a_nearly_empty_frame(workspace) -> None:
    months = [1] * 3 + [2] * 40 + [3] * 50 + [4] * 45 + [5] * 2
    workspace.write_parquet(pd.DataFrame({"month": months, "lon": [-97.0] * len(months), "lat": [31.0] * len(months),
                                          "damage": [1.0] * len(months)}), "hail")
    template = {"template": "bubbles", "data": {"table": "hail"},
                "encoding": {"lat": "lat", "lon": "lon", "size": "damage", "time": "month"}}
    warnings = validate_map(template, workspace)["warnings"]
    assert any("opens on its last frame, 5" in warning and '"value": 3' in warning for warning in warnings)
    # Opened on a fuller frame: no warning.
    started = {**template, "controls": [{"type": "slider", "field": "month", "value": 3}]}
    assert not any("last frame" in warning for warning in validate_map(started, workspace)["warnings"])


def test_validation_warns_when_a_set_view_frames_far_more_than_the_points_or_crops_them(workspace) -> None:
    # Seattle and Austin span about 25° of longitude.
    spec = {"data": {"c": {"table": "cities"}}, "layers": [{"type": "points", "data": "c", "lon": "lon", "lat": "lat"}]}
    world = validate_map({**spec, "view": {"center": [-110, 40], "zoom": 1}}, workspace)["warnings"]
    assert any("show small" in warning and "1 = the whole world" in warning for warning in world)
    cropped = validate_map({**spec, "view": {"center": [-110, 40], "zoom": 200}}, workspace)["warnings"]
    assert any("crops them" in warning for warning in cropped)
    assert validate_map({**spec, "view": {"center": [-110, 40], "zoom": 11}}, workspace)["warnings"] == []


def _square(name, west, south, size=1.0):
    ring = [[west, south], [west + size, south], [west + size, south + size], [west, south + size], [west, south]]
    return {"type": "Feature", "properties": {"name": name}, "geometry": {"type": "Polygon", "coordinates": [ring]}}


def test_a_workspace_geojson_file_is_a_geography_that_regions_join(workspace) -> None:
    hoods = {"type": "FeatureCollection", "features": [_square("Seattle", -123, 47), _square("Austin", -98, 30)]}
    workspace.save_workspace_text_file("hoods.geojson", json.dumps(hoods))
    points = {"view": {"area": "files/hoods.geojson"}, "data": {"c": {"table": "cities"}},
              "layers": [{"type": "points", "data": "c", "lon": "lon", "lat": "lat"}]}
    assert validate_map(points, workspace)["warnings"] == []
    # Regions without geo join the geography file by feature name.
    regions = {**points, "layers": [{"type": "regions", "data": "c", "key": "city", "color": {"field": "pop"}}]}
    assert validate_map(regions, workspace)["warnings"] == []
    # A template's file geography is the map's geography.
    template = {"template": "choropleth", "data": {"table": "cities"}, "encoding": {"region": "city", "color": "pop"},
                "properties": {"geography": "files/hoods.geojson", "featureKey": "name"}}
    assert validate_map(template, workspace)["warnings"] == []

    workspace.save_workspace_text_file("far.geojson", json.dumps({"type": "FeatureCollection", "features": [_square("Paris", 2, 48)]}))
    far = validate_map({**points, "view": {"area": "files/far.geojson"}}, workspace)["warnings"]
    assert any("lie outside files/far.geojson" in warning for warning in far)


@pytest.mark.parametrize("document, message", [
    (None, "does not exist"),
    ({"type": "FeatureCollection", "features": [_square("Block", 1_270_000, 220_000, 500)]}, "not longitude/latitude"),
    ({"type": "Polygon", "coordinates": []}, "is not GeoJSON or TopoJSON"),
])
def test_a_geography_file_must_be_lon_lat_geojson(workspace, document, message) -> None:
    if document is not None:
        workspace.save_workspace_text_file("base.geojson", json.dumps(document))
    spec = {"view": {"area": "files/base.geojson"}, "data": {"c": {"table": "cities"}},
            "layers": [{"type": "points", "data": "c", "lon": "lon", "lat": "lat"}]}
    with pytest.raises(ValueError, match=message):
        validate_map(spec, workspace)


def test_a_floor_plan_draws_its_own_xy_with_the_planar_projection(workspace) -> None:
    plan = {"type": "FeatureCollection", "features": [_square("Lobby", 0, 0, 400), _square("Lab", 400, 0, 400)]}
    workspace.save_workspace_text_file("plan.geojson", json.dumps(plan))
    workspace.write_parquet(pd.DataFrame({"room": ["Lobby", "Lab"], "x": [120.0, 610.0], "y": [80.0, 300.0], "people": [4, 9]}), "sensors")
    spec = {"view": {"area": "files/plan.geojson", "projection": "planar"}, "data": {"s": {"table": "sensors"}},
            "layers": [{"type": "regions", "data": "s", "key": "room", "color": {"field": "people"}},
                       {"type": "bubbles", "data": "s", "lon": "x", "lat": "y", "size": {"field": "people"}}]}
    assert validate_map(spec, workspace)["warnings"] == []
    # Without planar, x/y in feet are not longitude/latitude, and the error points to planar.
    with pytest.raises(ValueError, match="set view.projection to planar"):
        validate_map({**spec, "view": {"area": "files/plan.geojson"}}, workspace)
    errors, _ = check_structure({**spec, "view": {"projection": "planar"}})
    assert any("set view.area to the plan" in error for error in errors)


def test_an_area_names_real_places_and_a_street_map_is_local() -> None:
    errors, _ = check_structure({"view": {"area": ["Kenya", "US-WA", "Narnia"]}, "data": {}, "layers": []})
    assert errors == ["view.area: Narnia is not a country (ISO code or name) or a US state (US-XX, such as US-WA)."]
    _, warnings = check_structure({"view": {"area": "world", "streets": "light"}, "data": {}, "layers": []})
    assert any("local map" in warning for warning in warnings)


def test_validation_warns_when_a_checkbox_filter_has_too_many_values(workspace) -> None:
    workspace.write_parquet(pd.DataFrame({
        "lon": [float(i) for i in range(40)], "lat": [float(i) for i in range(40)], "twh": [i + 0.5 for i in range(40)],
    }), "plants")
    spec = {
        "data": {"p": {"table": "plants"}},
        "layers": [{"type": "points", "data": "p", "lon": "lon", "lat": "lat"}],
        "controls": [{"type": "checkboxes", "field": "twh", "data": "p"}],
    }
    assert any("40 distinct values" in warning for warning in validate_map(spec, workspace)["warnings"])


def test_edit_file_validates_map_revisions_and_create_file_points_to_write_map(workspace) -> None:
    from data_formulator.analyst.skills.workspace.skill import WorkspaceSkill
    _run(workspace, {"filename": "indicators.map.json", "title": "Indicators", "map": _map()})
    ctx = SkillContext(client=None, workspace=workspace, payload={"input_tables": []})
    metadata, original = workspace.read_workspace_file("indicators.map.json")

    with pytest.raises(ValueError, match=r"\[MAP NOT UPDATED\].*\"nope\" is not a column"):
        WorkspaceSkill().handle_tool("edit_file", {"path": "files/indicators.map.json", "expected_content_hash": metadata.content_hash,
            "replacements": [{"old_text": '"field": "value"', "new_text": '"field": "nope"'}]}, ctx)
    assert workspace.read_workspace_file("indicators.map.json")[1] == original

    result = json.loads(WorkspaceSkill().handle_tool("edit_file", {"path": "files/indicators.map.json",
        "expected_content_hash": metadata.content_hash,
        "replacements": [{"old_text": '"title": "Indicators"', "new_text": '"title": "World indicators"'}]}, ctx).text)
    assert result["app"] is True and result["display_name"] == "World indicators" and result["tables"] == ["indicators"]

    with pytest.raises(ValueError, match="write_map"):
        WorkspaceSkill().handle_tool("create_file", {"filename": "x.map.json", "content": "{}"}, ctx)


def test_maps_count_as_apps_reading_their_tables(workspace) -> None:
    from data_formulator.analyst.skills.html_app.skill import read_app_manifest
    _run(workspace, {"filename": "indicators.map.json", "title": "Indicators", "map": _map()})
    text = workspace.read_workspace_file("indicators.map.json")[1].decode()
    assert read_app_manifest("indicators.map.json", text) == {"title": "Indicators", "tables": ["indicators"]}
    assert read_app_manifest("notes.json", text) is None


def test_styles_themes_and_field_annotations_validate() -> None:
    errors, warnings = check_structure({
        "view": {"style": "dark", "theme": "nyt", "labels": False},
        "fields": {"pop": "Count", "rate": {"semanticType": "Percentage", "divergingMidpoint": 10}},
        "data": {"d": {"values": []}},
        "layers": [{"type": "regions", "data": "d", "key": "k", "color": {"field": "pop"}},
                   {"type": "regions", "data": "d", "key": "k", "color": {"field": "rate"}}],
    })
    assert errors == []
    # Totals on a choropleth favour big regions; rates do not.
    assert len(warnings) == 1 and "pop" in warnings[0] and "bubbles" in warnings[0]
    # A field may carry its own colour scale, so maps and switch options that compare share it.
    errors, _ = check_structure({"fields": {"rate": {"semanticType": "Percentage", "thresholds": [20, 40, 60, 80]},
                                            "share": {"domain": [0, 100]}}, "layers": []})
    assert errors == []
    errors, _ = check_structure({"fields": {"rate": {"thresholds": []}, "share": {"domain": [100, 0]}}, "layers": []})
    assert any("fields.rate.thresholds" in error for error in errors) and any("fields.share.domain" in error for error in errors)
    errors, _ = check_structure({"view": {"style": "neon", "labels": "yes"}, "fields": {"x": 3}, "layers": []})
    assert any("view.style" in error for error in errors)
    assert any("view.labels" in error for error in errors)
    assert any("fields.x" in error for error in errors)


def test_template_maps_validate_against_the_data(workspace) -> None:
    from data_formulator.analyst.skills.map.templates import compile_template, template_errors
    template = {"template": "choropleth", "data": {"table": "indicators"},
                "encoding": {"region": "country", "color": "value", "time": "year"}}
    compiled = compile_template(template)
    assert compiled["layers"][0]["type"] == "regions" and compiled["controls"][0]["field"] == "year"
    assert template_errors({"template": "bubbles", "data": {}, "encoding": {"color": "x"}}) == [
        "bubbles needs encoding.region, or encoding.lat and encoding.lon.", "bubbles needs encoding.size."]

    events, observation = _run(workspace, {"filename": "t.map.json", "title": "Template", "map": template})
    assert events[0]["type"] == "action"
    saved = json.loads(workspace.read_workspace_file("t.map.json")[1])
    # The file keeps the template; the renderer compiles it.
    assert saved["template"] == "choropleth" and "layers" not in saved
    assert json.loads(observation)["tables"] == ["indicators"]

    events, observation = _run(workspace, {"filename": "bad.map.json", "title": "Bad",
                                           "map": {**template, "encoding": {"region": "nation", "color": "value"}}})
    assert events[0]["type"] == "error" and '"nation" is not a column' in observation


def test_template_highlight_marks_notable_rows() -> None:
    from data_formulator.analyst.skills.map.templates import compile_template, template_errors
    quakes = {"template": "density", "data": {"table": "q"}, "encoding": {"lat": "lat", "lon": "lon", "weight": "mag"},
              "properties": {"highlight": {"field": "mag", "op": ">=", "value": 7, "label": "M7+"}}}
    assert template_errors(quakes) == []
    compiled = compile_template(quakes)
    assert [layer["id"] for layer in compiled["layers"]] == ["main", "highlight"]
    assert compiled["layers"][1]["filter"] == [{"field": "mag", "op": ">=", "value": 7}]
    assert compiled["controls"][-1] == {"type": "layers"}
    assert any("needs field and value" in error for error in template_errors({**quakes, "properties": {"highlight": {"field": "mag"}}}))
    assert any("placed by lat and lon" in error for error in template_errors(
        {"template": "choropleth", "data": {"table": "q"}, "encoding": {"region": "c", "color": "mag"}, "properties": quakes["properties"]}))


def test_template_channels_offer_column_options(workspace) -> None:
    from data_formulator.analyst.skills.map.templates import compile_template, template_errors
    workspace.write_parquet(pd.DataFrame({
        "country": ["USA", "FRA"], "fossil": [1.0, 2.0], "nuclear": [3.0, 4.0], "continent": ["NA", "EU"], "year": [2020, 2021],
    }), "energy")
    template = {"template": "bubbles", "data": {"table": "energy"}, "encoding": {
        "region": "country", "size": ["fossil", "nuclear"], "color": ["fossil", "nuclear"],
        "time": {"options": ["year"]}, "filter": {"field": "continent", "options": ["continent"]}}}
    compiled = compile_template(template)
    layer = compiled["layers"][0]
    assert layer["size"]["field"] == layer["color"]["field"] == {"param": "color"}
    assert layer["tooltip"] == ["fossil", "nuclear"]
    # One shared switch; time is offered but not shown, so no slider.
    assert [control["type"] for control in compiled["controls"]] == ["select", "checkboxes"]
    assert validate_map(template, workspace)["warnings"] == []

    assert template_errors({**template, "encoding": {"region": ["country"], "size": "fossil"}})[0].startswith(
        "encoding.region must be one column name")
    assert "encoding.size.field must be one of its options." in template_errors(
        {**template, "encoding": {"region": "country", "size": {"field": "x", "options": ["fossil"]}}})
    with pytest.raises(ValueError, match='encoding.time: "yr" is not a column'):
        validate_map({**template, "encoding": {**template["encoding"], "time": {"options": ["yr"]}}}, workspace)


def test_vector_maps_and_flow_direction_validate(workspace) -> None:
    from data_formulator.analyst.skills.map.templates import compile_template, template_errors
    workspace.write_parquet(pd.DataFrame({
        "lon": [-40.0, -37.0], "lat": [45.0, 48.0], "u": [5.0, -3.0], "v": [1.0, 4.0], "speed": [5.1, 5.0],
    }), "wind")
    template = {"template": "vectors", "data": {"table": "wind"},
                "encoding": {"lat": "lat", "lon": "lon", "u": "u", "v": "v", "color": "speed"}}
    layer = compile_template(template)["layers"][0]
    assert layer["type"] == "vectors" and (layer["u"], layer["v"]) == ("u", "v")
    assert validate_map(template, workspace)["warnings"] == []
    assert "encoding.u and encoding.v go together (east and north components)." in template_errors(
        {**template, "encoding": {"lat": "lat", "lon": "lon", "u": "u"}})
    assert any("needs encoding.angle or encoding.u" in error for error in template_errors(
        {**template, "encoding": {"lat": "lat", "lon": "lon"}}))
    with pytest.raises(ValueError, match='"heading" is not a column'):
        validate_map({**template, "encoding": {"lat": "lat", "lon": "lon", "angle": "heading"}}, workspace)

    flows = compile_template({"template": "flows", "data": {"table": "t"}, "encoding": {"origin": "a", "destination": "b"}})
    assert flows["layers"][0]["direction"] == "arrow"
    errors, _ = check_structure({"data": {"t": {"table": "t"}}, "layers": [
        {"type": "flows", "data": "t", "from": {"key": "a"}, "to": {"key": "b"}, "direction": "sideways"}]})
    assert any("direction must be one of" in error for error in errors)


def test_routes_template_draws_legs() -> None:
    from data_formulator.analyst.skills.map.templates import compile_template, template_errors
    from data_formulator.analyst.skills.map.validate import check_structure
    routes = {"template": "routes", "data": {"table": "t"}, "encoding": {"lat": "lat", "lon": "lon", "order": "stop", "label": "place"}}
    assert template_errors(routes) == []
    layer = compile_template(routes)["layers"][0]
    assert layer["type"] == "paths" and layer["legs"] is True and layer["order"] == "stop" and layer["direction"] == "arrow"
    assert "group" not in layer
    assert template_errors({**routes, "encoding": {"lat": "lat", "lon": "lon"}}) == ["routes needs encoding.order."]
    errors, _ = check_structure({"data": {"t": {"table": "t"}}, "layers": [
        {"type": "paths", "data": "t", "lon": "lon", "lat": "lat", "legs": "yes"}]})
    assert any("legs must be true or false" in error for error in errors)


def test_template_colour_property_is_checked() -> None:
    from data_formulator.analyst.skills.map.templates import template_errors
    base = {"template": "flows", "data": {"table": "t"}, "encoding": {"origin": "a", "destination": "b"}}
    assert template_errors({**base, "properties": {"color": "#e15759"}}) == []
    assert template_errors({**base, "properties": {"color": "darkslategray"}}) == []
    assert template_errors({**base, "properties": {"color": "not a colour!"}}) == [
        'properties.color must be a CSS colour, such as "#4e79a7" or "darkslategray".']


def test_ordered_levels_are_declared_by_sort_order(workspace) -> None:
    from data_formulator.analyst.skills.map.templates import template_errors
    workspace.write_parquet(pd.DataFrame({"country": ["France", "Brazil", "Chad"], "band": ["90%+", "75–90%", "No data"]}), "bands")
    spec = {"template": "choropleth", "data": {"table": "bands"}, "encoding": {"region": "country", "color": "band"},
            "fields": {"band": {"sortOrder": ["Under 50%", "75–90%", "90%+"]}}}
    assert validate_map(spec, workspace)["warnings"] and "No data" in validate_map(spec, workspace)["warnings"][0]
    full = {**spec, "fields": {"band": {"sortOrder": ["Under 50%", "75–90%", "90%+", "No data"]}}}
    assert validate_map(full, workspace)["warnings"] == []
    errors, _ = check_structure({"fields": {"band": {"sortOrder": "Under 50%"}}, "layers": []})
    assert any("fields.band.sortOrder" in error for error in errors)
    assert any("colorType" in error for error in template_errors({**spec, "properties": {"colorType": "levels"}}))
    from data_formulator.analyst.skills.map.templates import compile_template
    assert compile_template({**spec, "properties": {"colorType": "ordinal"}})["layers"][0]["color"]["type"] == "ordinal"
    # Ordering categories through properties.domain points to sortOrder.
    assert any("sortOrder" in error for error in template_errors({**spec, "properties": {"domain": ["Under 50%", "90%+"]}}))


def test_a_forced_continuous_scale_on_skewed_data_is_flagged(workspace) -> None:
    workspace.write_parquet(pd.DataFrame({"country": [f"C{i}" for i in range(41)],
                                          "change": [(i - 20) / 20 for i in range(40)] + [10.0]}), "changes")
    spec = {"template": "choropleth", "data": {"table": "changes"}, "encoding": {"region": "country", "color": "change"},
            "properties": {"scheme": "rdBu", "method": "continuous"}}
    assert any("skewed" in warning for warning in validate_map(spec, workspace)["warnings"])
    left = {**spec, "properties": {"scheme": "rdBu"}}
    assert not any("skewed" in warning for warning in validate_map(left, workspace)["warnings"])
    # A named one-way scheme keeps the scale one-way: not a diverging measure, so no skew warning.
    one_way = {**spec, "properties": {"scheme": "viridis", "method": "continuous"}}
    assert not any("skewed" in warning for warning in validate_map(one_way, workspace)["warnings"])


def test_thresholds_that_crowd_one_class_are_flagged_with_the_spread(workspace) -> None:
    workspace.write_parquet(pd.DataFrame({"country": [f"C{i}" for i in range(20)],
                                          "change": [-30.0, -5.0, 5.0, 20.0] + [100.0 + 50 * i for i in range(16)]}), "growth")
    spec = {"template": "choropleth", "data": {"table": "growth"}, "encoding": {"region": "country", "color": "change"},
            "properties": {"thresholds": [-10, 0, 10, 50]}}
    result = validate_map(spec, workspace)
    assert any("16 of 20 places (80%) in one class (50 and above)" in warning for warning in result["warnings"])
    assert "put 1 / 1 / 1 / 1 / 16 places" in result["color_scales"][0]
    split = {**spec, "properties": {"thresholds": [0, 200, 400, 600]}}
    result = validate_map(split, workspace)
    assert not any("one class" in warning for warning in result["warnings"])
    assert "quartiles" in result["color_scales"][0]
    # Breaks cannot split ties: a class crowded by one repeated value is not flagged.
    workspace.write_parquet(pd.DataFrame({"country": [f"C{i}" for i in range(20)],
                                          "change": [0.0] * 14 + [20.0, 60.0, 120.0, 300.0, 600.0, 900.0]}), "growth")
    assert not any("one class" in warning for warning in validate_map(spec, workspace)["warnings"])


def test_too_many_map_categories_are_flagged(workspace) -> None:
    workspace.write_parquet(pd.DataFrame({"lon": [float(i) for i in range(30)], "lat": [0.0] * 30,
                                          "org": [f"Org {i}" for i in range(30)]}), "orgs")
    spec = {"template": "points", "data": {"table": "orgs"}, "encoding": {"lon": "lon", "lat": "lat", "color": "org"}}
    assert any("30 categories" in warning for warning in validate_map(spec, workspace)["warnings"])


def test_pinned_category_colours_are_checked() -> None:
    from data_formulator.analyst.skills.map.templates import template_errors
    from data_formulator.analyst.skills.map.validate import check_structure
    base = {"template": "choropleth", "data": {"table": "t"}, "encoding": {"region": "state", "color": "winner"}}
    assert template_errors({**base, "properties": {"colors": {"Republican": "#d62728", "Democratic": "#1f5fbf"}}}) == []
    assert template_errors({**base, "properties": {"colors": {"Excluded": "negative", "Included": "positive"}}}) == []
    assert template_errors({**base, "properties": {"colors": ["#d62728"]}}) == [
        'properties.colors must map category values to CSS colours or roles (positive, negative, neutral), such as {"Republican": "#d62728", "Excluded": "negative"}.']
    errors, _ = check_structure({"data": {"t": {"table": "t"}}, "layers": [
        {"type": "regions", "data": "t", "key": "state", "color": {"field": "winner", "colors": {"Republican": 3}}}]})
    assert any("color.colors must map category values" in error for error in errors)


def test_fixed_scales_for_comparable_maps_are_checked() -> None:
    from data_formulator.analyst.skills.map.templates import template_errors
    from data_formulator.analyst.skills.map.validate import check_structure
    base = {"template": "bubbles", "data": {"table": "t"}, "encoding": {"region": "country", "color": "rate", "size": "pop"}}
    assert template_errors({**base, "properties": {"thresholds": [5, 10, 20], "domain": [0, 50], "sizeDomain": [0, 1e9]}}) == []
    assert template_errors({**base, "properties": {"thresholds": [], "domain": [5, 1], "sizeDomain": [-1, 4]}}) == [
        "properties.thresholds must list the colour class breaks as numbers, such as [10, 25, 50].",
        "properties.domain must be [min, max] numbers with min < max.",
        "properties.sizeDomain must be [low, high] numbers with 0 ≤ low < high."]
    errors, _ = check_structure({"data": {"t": {"table": "t"}}, "layers": [
        {"type": "bubbles", "data": "t", "key": "country", "size": {"field": "pop", "domain": [0, True]}}]})
    assert any("size.domain must be [low, high]" in error for error in errors)


def test_a_reversed_scheme_is_true_or_false() -> None:
    from data_formulator.analyst.skills.map.templates import template_errors
    base = {"template": "choropleth", "data": {"table": "t"}, "encoding": {"region": "state", "color": "anomaly"}}
    assert template_errors({**base, "properties": {"scheme": "rdBu", "reverse": True}}) == []
    assert template_errors({**base, "properties": {"reverse": "yes"}}) == ["properties.reverse must be true or false."]


def test_size_range_and_mark_size_are_checked() -> None:
    from data_formulator.analyst.skills.map.templates import template_errors
    from data_formulator.analyst.skills.map.validate import check_structure
    base = {"template": "bubbles", "data": {"table": "t"}, "encoding": {"region": "country", "size": "pop"}}
    assert template_errors({**base, "properties": {"sizeRange": [2, 24], "markSize": 4}}) == []
    # Older maps' sizeMax still passes.
    assert template_errors({**base, "properties": {"sizeMax": 20}}) == []
    assert template_errors({**base, "properties": {"sizeRange": [24, 2], "markSize": 0}}) == [
        "properties.sizeRange must be [smallest, largest] pixel sizes with 0 ≤ smallest ≤ largest.",
        "properties.markSize must be a positive number of pixels."]
    errors, _ = check_structure({"data": {"t": {"table": "t"}}, "layers": [
        {"type": "bubbles", "data": "t", "key": "country", "size": {"field": "pop", "range": [-1, 10]}}]})
    assert any("size.range must be [smallest, largest]" in error for error in errors)


def test_a_spec_slider_on_the_time_field_refines_the_templates_slider() -> None:
    from data_formulator.analyst.skills.map.templates import compile_template
    compiled = compile_template({"template": "choropleth", "data": {"table": "t"}, "encoding": {"region": "fips", "color": "v", "time": "year"},
                                 "controls": [{"type": "slider", "field": "year", "value": 2021}, {"type": "stats"}]})
    sliders = [control for control in compiled["controls"] if control.get("type") == "slider"]
    assert sliders == [{"type": "slider", "field": "year", "data": "main", "value": 2021}]


def test_write_map_schema_offers_every_template() -> None:
    import json
    from pathlib import Path
    from data_formulator.analyst.skills.map import templates
    tools = json.loads((Path(templates.__file__).parent / "tools.json").read_text(encoding="utf-8"))

    def enums(node):
        if isinstance(node, dict):
            if isinstance(node.get("template"), dict) and "enum" in node["template"]:
                yield node["template"]["enum"]
            for value in node.values():
                yield from enums(value)
        elif isinstance(node, list):
            for value in node:
                yield from enums(value)

    assert [sorted(enum) for enum in enums(tools)] == [sorted(templates.TEMPLATES)]
