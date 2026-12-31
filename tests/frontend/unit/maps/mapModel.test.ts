import { describe, expect, it } from 'vitest';

import * as d3 from 'd3';
import { areaMembership, countryDetail, countryId, countyId, customGeoSet, layerGeoSet, loadGeoSet, planarFrame, regionId, stateId } from '../../../../src/maps/geography';
import { pinJoins } from '../../../../src/maps/MapStylePanel';
import { buildLayer, controlDomain, sizeRangeFor, initialParams, matchesFilter, requiredGeoSets } from '../../../../src/maps/model';
import { colorScale, jenksBreaks, sizeScale, skewedBreaks } from '../../../../src/maps/scales';
import { mapGeoFiles, mapTables, parseMapSpec, type MapSpec } from '../../../../src/maps/spec';
import { sampleMaps } from '../../../../src/maps/samples';
import { compileTemplate } from '../../../../src/maps/templates';
import { viewProjection } from '../../../../src/maps/view';
import { paintLineStreets, placeNameExpression, scaleWidth, PLACE_RANKS, quietPlaceNames, vectorCamera, WATER_NAME_ZOOM, waterNamesWhenNear } from '../../../../src/maps/vectorTiles';

const spec = (body: Record<string, unknown>): MapSpec => {
    const parsed = parseMapSpec(JSON.stringify(body));
    if (!parsed.spec) throw new Error(parsed.errors.join('; '));
    return parsed.spec;
};

describe('map spec', () => {
    it('parses every sample map without errors', () => {
        for (const sample of sampleMaps()) {
            const parsed = parseMapSpec(JSON.stringify(sample.spec));
            expect(parsed.errors, sample.id).toEqual([]);
        }
    });

    it('explains what is wrong with a broken spec', () => {
        expect(parseMapSpec('{').errors[0]).toMatch(/not valid JSON/);
        const { errors } = parseMapSpec(JSON.stringify({
            data: { d: { values: [] } },
            layers: [{ type: 'regions', data: 'd' }, { type: 'points', data: 'nope', lon: 'x', lat: 'y' },
                { type: 'bubbles', data: 'd', key: 'k', color: { field: { param: 'metric' } } },
                { type: 'bubbles', data: 'd', key: 'k', when: { param: 'other' } }, { type: 'bubbles', data: 'd', key: 'k', when: { param: 'gone', in: [1] } }],
            controls: [{ type: 'select', param: 'other' }],
        }));
        expect(errors).toEqual(expect.arrayContaining([
            expect.stringMatching(/when needs param and in/),
            expect.stringMatching(/param "gone", which no control defines/),
            expect.stringMatching(/regions need key/),
            expect.stringMatching(/reads data "nope"/),
            expect.stringMatching(/param "metric", which no control defines/),
            expect.stringMatching(/select\) needs options/),
        ]));
    });

    it('lists the tables and boundary files a map reads', () => {
        const parsed = spec({
            data: { a: { table: 'sales' }, b: { sql: 'select 1', tables: ['sales', 'stores'] }, c: { values: [] } },
            layers: [{ type: 'shapes', geo: 'files/zones.geojson' }, { type: 'regions', data: 'a', key: 'zone', geo: 'files/zones.geojson', featureKey: 'NAME' }],
        });
        expect(mapTables(parsed)).toEqual(['sales', 'stores']);
        expect(mapGeoFiles(parsed)).toEqual(['files/zones.geojson']);
        expect(requiredGeoSets(parsed)).toEqual(['countries', 'files/zones.geojson', 'files/zones.geojson#NAME']);
    });

    it('reads earlier views in today\'s terms: places become the area, tiles or a background the street map', () => {
        expect(spec({ view: { basemap: 'world-detailed', tiles: 'dark', fit: 'basemap' }, data: {}, layers: [] }).view)
            .toEqual({ area: 'world', streets: 'dark' });
        expect(spec({ view: { geography: 'none', background: 'plain', style: 'atlas' }, data: {}, layers: [] }).view)
            .toEqual({ borders: false, style: 'atlas' });
        // An earlier US-counties map keeps its regions on counties.
        const counties = spec({ view: { geography: 'us-counties' }, data: { d: { values: [] } }, layers: [{ type: 'regions', data: 'd', key: 'fips' }] });
        expect(counties.view).toEqual({ boundaries: 'us-counties' });
        expect(counties.layers[0].geo).toBe('us-counties');
        expect(counties.boundaries).toBe('us-counties');
    });

    it('fits legacy US basemaps to data unless a whole geography or specific area was requested', () => {
        const us = (extra: object) => spec({ view: { basemap: 'us-states', ...extra }, data: {}, layers: [] });
        expect(us({}).view.area).toBeUndefined();
        expect(us({}).boundaries).toBe('us-states');
        expect(viewProjection(us({}).view)).toBe('albersUsa');
        expect(viewProjection(us({ projection: 'mercator' }).view)).toBe('mercator');
        expect(us({ fit: 'basemap' }).view.area).toEqual(['USA']);
        expect(us({ fit: 'geography' }).view.area).toEqual(['USA']);
        expect(us({ area: ['US-WA'] }).view.area).toEqual(['US-WA']);
    });

    it('reads all US point-map formats into the same data-fitted view before compiling the template', () => {
        const points = (view: object) => spec({ template: 'points', view, data: { table: 'hikes' }, encoding: { lat: 'lat', lon: 'lon' } });
        const canonical = points({ boundaries: 'us-states' });
        expect(points({ basemap: 'us-states' })).toEqual(canonical);
        expect(points({ borders: 'us-states' })).toEqual(canonical);
        expect(requiredGeoSets(canonical)).toEqual(['us-states']);
        const hidden = points({ boundaries: 'us-states', borders: false });
        expect(hidden.boundaries).toBe('none');
        expect(viewProjection(hidden.view)).toBe('albersUsa');
    });

    it('isolates a few places: the area picks the boundaries, the projection, and which regions are in it', () => {
        const kenya = spec({ view: { area: ['Kenya', 'TZA'] }, data: {}, layers: [] });
        expect([kenya.boundaries, viewProjection(kenya.view)]).toEqual(['world', 'mercator']);
        const inEastAfrica = areaMembership(kenya.view.area, 'countries')!;
        expect(['KEN', 'TZA', 'UGA'].map(inEastAfrica)).toEqual([true, true, false]);
        const west = spec({ view: { area: ['US-WA', 'US-OR'] }, data: {}, layers: [] });
        expect([west.boundaries, viewProjection(west.view)]).toEqual(['us-states', 'albersUsa']);
        const inWest = areaMembership(west.view.area, 'us-counties')!;
        expect(['53033', '41051', '06037'].map(inWest)).toEqual([true, true, false]);
        expect(areaMembership(['USA'], 'us-states')!('06')).toBe(true);
        // A street map is Web Mercator, and a local one: the world is a drawn map's.
        expect(viewProjection(spec({ view: { area: ['USA'], streets: 'colour' }, data: {}, layers: [] }).view)).toBe('mercator');
        expect(parseMapSpec(JSON.stringify({ view: { area: 'world', streets: 'light' }, layers: [] })).warnings.join(' ')).toMatch(/local map/);
        expect(parseMapSpec(JSON.stringify({ view: { area: 'Kenya' }, layers: [] })).errors[0]).toMatch(/view.area/);
    });

    it('draws a workspace geo file as the area: regions join it, and the map is flat', () => {
        const parsed = spec({
            view: { area: 'files/hoods.geojson' },
            data: { a: { table: 'parks' } },
            layers: [{ type: 'regions', data: 'a', key: 'hood', featureKey: 'S_HOOD' }, { type: 'points', data: 'a', lon: 'lon', lat: 'lat' }],
        });
        expect(mapGeoFiles(parsed)).toEqual(['files/hoods.geojson']);
        expect(requiredGeoSets(parsed)).toEqual(['files/hoods.geojson', 'files/hoods.geojson#S_HOOD']);
        expect(viewProjection(parsed.view)).toBe('mercator');
        expect(parseMapSpec(JSON.stringify({ view: { area: 'hoods.geojson' }, layers: [] })).errors[0]).toMatch(/files\//);
        expect(compileTemplate({ template: 'points', data: { table: 'parks' }, encoding: { lat: 'lat', lon: 'lon' },
            properties: { geography: 'files/hoods.geojson' } }).view.area).toBe('files/hoods.geojson');
        // The file's own shapes frame it; places are named only when the file names them.
        const square = [[0, 0], [1, 0], [1, 1], [0, 1], [0, 0]];
        const named = customGeoSet('files/hoods.geojson', { type: 'FeatureCollection', features: [
            { type: 'Feature', properties: { name: 'Ballard' }, geometry: { type: 'Polygon', coordinates: [square] } }] });
        const unnamed = customGeoSet('files/lots.geojson', { type: 'FeatureCollection', features: [
            { type: 'Feature', properties: {}, geometry: { type: 'Polygon', coordinates: [square] } }] });
        expect(named.outline).toEqual({ type: 'FeatureCollection', features: named.features });
        expect([named.named, unnamed.named]).toEqual([true, false]);
    });

    it('draws a plan in its own x/y: the file and the data share one flat frame', () => {
        const room = (name: string, x: number) => ({ type: 'Feature', properties: { name },
            geometry: { type: 'Polygon', coordinates: [[[x, 0], [x + 400, 0], [x + 400, 400], [x, 400], [x, 0]]] } });
        const document = { type: 'FeatureCollection', features: [room('Lobby', 0), room('Lab', 400)] };
        const frame = planarFrame(document);
        expect(frame).toEqual({ x: 400, y: 200, k: 1 / 800 });
        const plan = customGeoSet('files/plan.geojson', document, undefined, frame);
        const map = spec({ view: { area: 'files/plan.geojson', projection: 'planar' }, data: { s: { table: 'sensors' } },
            layers: [{ type: 'regions', data: 's', key: 'room' }, { type: 'points', data: 's', lon: 'x', lat: 'y' }] });
        expect(viewProjection(map.view)).toBe('planar');
        const rows = [{ room: 'Lab', x: 600, y: 200 }];
        // The room's centre and the point at the same x/y land on the same spot, in the plan's degree round 0°, 0°.
        const regions = buildLayer(map, map.layers[0], { s: rows }, {}, { 'files/plan.geojson': plan });
        const points = buildLayer(map, map.layers[1], { s: rows }, {}, { 'files/plan.geojson': plan });
        expect(points.marks[0].at).toEqual([0.25, 0]);
        expect(regions.marks[0].at![0]).toBeCloseTo(0.25, 6);
        expect(regions.marks[0].at![1]).toBeCloseTo(0, 6);
        expect(parseMapSpec(JSON.stringify({ view: { projection: 'planar' }, layers: [] })).errors[0]).toMatch(/plan's files/);
    });
});

describe('vector street maps', () => {
    it('put MapLibre\'s camera where the d3 Mercator view is: the panel\'s centre, and a world as wide', () => {
        for (const rotate of [0, -160]) {
            const projection = d3.geoMercator().rotate([rotate, 0]).scale(83443).translate([178589, 79458]);
            const camera = vectorCamera(projection.scale(), projection.translate() as [number, number], rotate, 805, 775);
            const [lon, lat] = projection.invert!([402.5, 387.5])!;
            expect(camera.center[0]).toBeCloseTo(((lon + 540) % 360) - 180, 6);
            expect(camera.center[1]).toBeCloseTo(lat, 6);
            expect(512 * 2 ** camera.zoom).toBeCloseTo(2 * Math.PI * 83443, 3);
        }
    });

    it('letter the street map\'s own place names quietly, each level only at the zooms it is about, cities by importance', () => {
        const layers = [{ id: 'label_country_1', 'source-layer': 'place', maxzoom: 9, layout: { 'text-field': '{name}', 'text-font': ['Noto Sans Bold'] } },
            { id: 'label_state', 'source-layer': 'place', minzoom: 5, maxzoom: 8, layout: { 'text-field': '{name}' } },
            { id: 'label_city', 'source-layer': 'place', minzoom: 3, filter: ['==', ['get', 'class'], 'city'], layout: { 'text-field': '{name}' } },
            { id: 'label_village', 'source-layer': 'place', minzoom: 9, layout: { 'text-field': '{name}' } },
            { id: 'label_other', 'source-layer': 'place', minzoom: 8, layout: { 'text-field': '{name}' } },
            { id: 'water', 'source-layer': 'water' }];
        const ranges: [string, number, number][] = [];
        const layout: Record<string, Record<string, unknown>> = {};
        const filters: Record<string, unknown> = {};
        quietPlaceNames({ getStyle: () => ({ layers }), setPaintProperty: () => undefined,
            setLayoutProperty: (id, name, value) => { (layout[id] ??= {})[name] = value; },
            setLayerZoomRange: (id, min, max) => ranges.push([id, min, max]), setFilter: (id, filter) => { filters[id] = filter; } }, false);
        // Levels overlap (cities join the countries); states, cities and towns start at the map's own thresholds.
        expect(ranges).toEqual([['label_country_1', 0, 7], ['label_state', 3.5, 8], ['label_city', 2.5, 24], ['label_village', 2, 24], ['label_other', 12, 24]]);
        // Cities come in by rank as the map closes in: the style's filter, then the rank allowed at each zoom.
        expect(filters.label_city).toEqual(['all', ['==', ['get', 'class'], 'city'], ['<=', ['coalesce', ['get', 'rank'], 99],
            ['step', ['zoom'], ...PLACE_RANKS.city!.flatMap(([zoom, rank], index) => index ? [zoom, rank] : [rank])]]]);
        expect(layout.label_city['symbol-sort-key']).toEqual(['coalesce', ['get', 'rank'], 99]);
        expect([layout.label_country_1['text-transform'], layout.label_city['text-transform']]).toEqual(['uppercase', 'none']);
        expect(layout.label_country_1['text-font']).toEqual(['Noto Sans Regular']);
        expect(layout.water).toBeUndefined();
    });

    it('turn Positron into a line map: no land use or casings, each road one grey line', () => {
        const layers = [{ id: 'background', type: 'background' }, { id: 'park', type: 'fill' }, { id: 'landuse_residential', type: 'fill' },
            { id: 'water', type: 'fill' }, { id: 'highway_major_casing', type: 'line' }, { id: 'highway_major_inner', type: 'line', paint: { 'line-width': 2 } }];
        const hidden: string[] = [];
        const paint: Record<string, Record<string, unknown>> = {};
        paintLineStreets({ getStyle: () => ({ layers }), setLayoutProperty: (id, name, value) => { if (name === 'visibility' && value === 'none') hidden.push(id); },
            setPaintProperty: (id, name, value) => { (paint[id] ??= {})[name] = value; } });
        expect(hidden).toEqual(['park', 'landuse_residential', 'highway_major_casing']);
        expect([paint.background['background-color'], paint.water['fill-color']]).toEqual(['#ffffff', '#e4e4e4']);
        expect([paint.highway_major_inner['line-color'], paint.highway_major_inner['line-width']]).toEqual(['#d9d9d9', 1.1]);
        // Roads finer than Positron's, along the same zoom curve.
        expect(scaleWidth(['interpolate', ['exponential', 1.3], ['zoom'], 10, 2, 20, 20], 0.5)).toEqual(['interpolate', ['exponential', 1.3], ['zoom'], 10, 1, 20, 10]);
        // Never finer than a line that still reads as one; a zero width (a line not yet drawn) stays zero.
        expect(scaleWidth(['interpolate', ['linear'], ['zoom'], 5.8, 0, 6, 1.2], 0.5)).toEqual(['interpolate', ['linear'], ['zoom'], 5.8, 0, 6, 0.8]);
        expect(scaleWidth(['step', ['zoom'], 2, 10, 4], 0.5)).toEqual(['step', ['zoom'], 1, 10, 2]);
        expect(scaleWidth(3, 0.5)).toBe(1.5);
    });

    it('name seas only once the map is on them, and each place once, in the app\'s language', () => {
        const ranges: [string, number, number][] = [];
        waterNamesWhenNear({ getStyle: () => ({ layers: [{ id: 'water_name_point_label', 'source-layer': 'water_name' },
            { id: 'lake', 'source-layer': 'water_name', minzoom: 8 }, { id: 'waterway_label', 'source-layer': 'waterway' }] }),
            setLayerZoomRange: (id, min, max) => ranges.push([id, min, max]) });
        expect(ranges).toEqual([['water_name_point_label', WATER_NAME_ZOOM, 24], ['lake', 8, 24]]);
        expect(placeNameExpression('zh')).toEqual(['coalesce', ['get', 'name:zh-Hans'], ['get', 'name:zh'], ['get', 'name'], ['get', 'name:latin']]);
        expect(placeNameExpression('en-US').slice(0, 3)).toEqual(['coalesce', ['get', 'name:en'], ['get', 'name_en']]);
    });
});

describe('region keys', () => {
    it('resolves country codes and name variants', () => {
        for (const value of ['USA', 'US', 'us', 840, '840', 'United States', 'United States of America']) expect(countryId(value)).toBe('USA');
        expect(countryId('Congo, Dem. Rep.')).toBe('COD');
        expect(countryId("Côte d'Ivoire")).toBe('CIV');
        expect(countryId('Türkiye')).toBe('TUR');
        expect(countryId('UK')).toBe('GBR');
        expect(countryId('World')).toBeNull();
        expect(countryId('FR', 'iso3')).toBeNull();
    });

    it('resolves US states and counties', () => {
        expect([stateId('CA'), stateId('california'), stateId(6), stateId('06')]).toEqual(['06', '06', '06', '06']);
        expect(stateId('Washington DC')).toBe('11');
        expect(countyId(6037)).toBe('06037');
    });

    it('joins built-in and custom boundaries', async () => {
        const world = await loadGeoSet('countries');
        expect(world.byId.get('FRA')?.properties.name).toBe('France');
        expect(regionId('Kosovo', world)).toBe('XKX');
        const states = await loadGeoSet('us-states');
        expect(regionId('TX', states)).toBe('48');
        const zones = customGeoSet('files/z.geojson', {
            type: 'FeatureCollection', features: [
                { type: 'Feature', properties: { NAME: 'North' }, geometry: { type: 'Point', coordinates: [0, 1] } },
                { type: 'Feature', properties: { NAME: 'South' }, geometry: { type: 'Point', coordinates: [0, -1] } },
            ],
        }, 'NAME');
        expect(regionId(' north ', zones)).toBe('north');
        expect(regionId('East', zones)).toBeNull();
    });

    it('rewinds counter-clockwise (RFC 7946) polygons so they draw as regions, not the whole globe', () => {
        const square = [[0, 0], [1, 0], [1, 1], [0, 1], [0, 0]];
        const set = customGeoSet('files/sq.geojson', { type: 'FeatureCollection', features: [
            { type: 'Feature', properties: { name: 'sq' }, geometry: { type: 'Polygon', coordinates: [square] } },
        ] });
        const area = d3.geoArea(set.features[0] as never);
        expect(area).toBeLessThan(0.001);
        expect(d3.geoCentroid(set.features[0] as never)[0]).toBeCloseTo(0.5, 1);
    });
});

describe('scales', () => {
    it('draws values that name missing data as the map\'s own no-data places, one legend entry', () => {
        const values = ['Yes', 'No', 'No data', 'Unknown', 'Yes'];
        const scale = colorScale({ field: 'v', type: 'categorical' }, values, 'v', undefined, { noData: '#333333' });
        expect(scale.color('No data')).toBe('#333333');
        expect(scale.color('Unknown')).toBe('#333333');
        expect(scale.gaps).toBe(true);
        expect(scale.legend?.kind === 'categories' && scale.legend.items.map(item => item.value)).toEqual(['No', 'Yes']);
        // Even a colour the map gives it: two greys and two "No data" entries would say two different things.
        const own = colorScale({ field: 'v', type: 'categorical', colors: { 'No data': '#777777' } }, values, 'v', undefined, { noData: '#333333' });
        expect(own.color('No data')).toBe('#333333');
    });

    it('reads blank-space cells as no data: a numeric column stays numeric, a category list skips them', () => {
        expect(colorScale({ field: 'v' }, [1, ' ', 5], 'v').categorical).toBe(false);
        const scale = colorScale({ field: 'v', type: 'categorical' }, ['Yes', ' ', 'No'], 'v', undefined, { noData: '#333333' });
        expect(scale.color(' ')).toBe('#333333');
        expect(scale.categoryDomain).toEqual(['No', 'Yes']);
    });

    it('reads a template\'s colour column as levels when its colorType is ordinal', () => {
        const map = compileTemplate({ template: 'choropleth', data: { table: 't' }, encoding: { region: 'c', color: 'band' }, properties: { colorType: 'ordinal' } } as never);
        expect(map.layers[0].color?.type).toBe('ordinal');
        expect(colorScale({ field: 'band', type: 'ordinal' }, ['a', 'b'], 'band').categorical).toBe(true);
    });

    it('places ordered levels along a ramp the map names for them', () => {
        const levels = ['Under $25k', '$25–50k', '$50–75k', '$75–100k'];
        const scale = colorScale({ field: 'v', type: 'categorical', scheme: 'viridis' }, ['$50–75k', 'Under $25k', '$75–100k'], 'v', undefined, { order: levels });
        const lightness = ['Under $25k', '$50–75k', '$75–100k'].map(level => d3.lab(scale.color(level)).l);
        expect(lightness[0] < lightness[1] && lightness[1] < lightness[2]).toBe(true);
        // Positions come from the full order, so a level keeps its colour when others are absent.
        const fewer = colorScale({ field: 'v', type: 'categorical', scheme: 'viridis' }, ['$50–75k'], 'v', undefined, { order: levels });
        expect(fewer.color('$50–75k')).toBe(scale.color('$50–75k'));
    });

    it('keeps pinned colours and role names when the map names a categorical scheme', () => {
        const scale = colorScale({ field: 'v', type: 'categorical', scheme: 'set2', colors: { Lost: 'negative' } }, ['Gained', 'Lost', 'Other'], 'v', undefined,
            { pins: { Gained: 'positive' }, roles: { positive: '#2f6b9a', negative: '#c2352b' } });
        expect(scale.color('Gained')).toBe('#2f6b9a');
        expect(scale.color('Lost')).toBe('#c2352b');
    });

    it('classes numbers into quantiles with a legend', () => {
        const scale = colorScale({ field: 'v', classes: 4 }, [1, 2, 3, 4, 5, 6, 7, 8], 'v');
        expect(scale.legend?.kind).toBe('classes');
        expect(scale.color(1)).not.toBe(scale.color(8));
        expect(scale.color(null)).toBe('#e3e3e3');
    });

    it('starts a ramp at its floor, so the lightest colour is not near white', () => {
        const plain = colorScale({ field: 'v', method: 'continuous', scheme: 'blues' }, [0, 10], 'v');
        const floored = colorScale({ field: 'v', method: 'continuous', scheme: 'blues' }, [0, 10], 'v', undefined, {}, { floor: 0.3 });
        const lightness = (color: string) => d3.hsl(color).l;
        expect(lightness(floored.color(0))).toBeLessThan(lightness(plain.color(0)));
        expect(floored.color(10)).toBe(plain.color(10));
    });

    it('finds natural breaks', () => {
        expect(jenksBreaks([1, 1, 2, 2, 10, 11, 12, 50, 51], 3)).toEqual([10, 50]);
    });

    it('classes a badly skewed diverging measure by quantiles up to its 95th percentile, unless the map chose its scale', () => {
        const values = [...d3.range(40).map(index => (index - 20) / 20), 10];
        const scale = colorScale({ field: 'm', type: 'diverging', midpoint: 0 }, values, 'm');
        expect(scale.legend?.kind).toBe('classes');
        // Values up to ±1 spread over the classes; the far value sits in the end class, darker than the bulk.
        expect(scale.color(0.5)).not.toBe(scale.color(0.1));
        expect(scale.color(10)).toBe(scale.color(1.5));
        expect(scale.legend?.kind === 'classes' && scale.legend.items[scale.legend.items.length - 1].label).toBe('≥ 0.9');
        // As many classes as the map asks for, fewer for few values; breaks rounded no closer than they must be.
        const many = [...d3.range(200).map(index => (index - 100) / 100), 10];
        expect(skewedBreaks(many, 0)).toHaveLength(6);
        expect(skewedBreaks(many, 0, 9)).toHaveLength(8);
        expect(skewedBreaks([...d3.range(19).map(index => (index - 9) / 9), 10], 0, 9)).toHaveLength(4);
        expect(new Set(skewedBreaks([...d3.range(60).map(index => 0.03 + index / 6000), 10], 0)).size).toBe(6);
        // A theme's class count (for one-way ramps) does not set the diverging classes; the map's own does.
        expect(colorScale({ field: 'm', type: 'diverging', midpoint: 0 }, many, 'm', undefined, { classes: 5 }).legend)
            .toMatchObject({ kind: 'classes', items: { length: 7 } });
        // Not skewed, or the map chose: continuous.
        expect(colorScale({ field: 'm', type: 'diverging', midpoint: 0 }, d3.range(40).map(index => index - 20), 'm').legend?.kind).toBe('gradient');
        expect(colorScale({ field: 'm', type: 'diverging', midpoint: 0, method: 'continuous' }, values, 'm').legend?.kind).toBe('gradient');
    });

    it('centres diverging scales on the midpoint', () => {
        const scale = colorScale({ field: 'm', type: 'diverging', midpoint: 0 }, [-10, 30], 'm');
        expect(scale.legend).toMatchObject({ kind: 'gradient', domain: [-30, 30], midpoint: 0 });
    });

    it('colours text and bivariate pairs', () => {
        const categories = colorScale({ field: 'kind' }, ['b', 'a', 'b'], 'kind');
        expect(categories.categorical).toBe(true);
        expect(categories.legend).toMatchObject({ kind: 'categories', items: [{ value: 'a' }, { value: 'b' }] });
        const bivariate = colorScale({ field: 'x', field2: 'y', type: 'bivariate' }, [[1, 1], [5, 5], [9, 9]], 'x', 'y');
        expect(bivariate.legend?.kind).toBe('bivariate');
        expect(bivariate.color([1, 1])).toBe('#e8e8e8');
        expect(bivariate.color([9, 9])).not.toBe(bivariate.color([1, 9]));
    });

    it('sizes bubbles by area', () => {
        const scale = sizeScale({ field: 'p', max: 20 }, [0, 25, 100], 'p', 'circle', { min: 1, max: 32, value: 6 });
        expect(scale.size(100)).toBeCloseTo(20);
        expect(scale.size(25)).toBeCloseTo(10);
        expect(scale.legend?.kind).toBe('sizes');
    });

    it('sizes over a fixed domain, so two maps of the same measure compare', () => {
        const world = sizeScale({ field: 'p', max: 20, domain: [0, 400] }, [0, 25, 400], 'p', 'circle', { min: 1, max: 32, value: 6 });
        const europe = sizeScale({ field: 'p', max: 20, domain: [0, 400] }, [0, 25, 100], 'p', 'circle', { min: 1, max: 32, value: 6 });
        expect(europe.size(100)).toBeCloseTo(world.size(100));
        expect(europe.size(100)).toBeCloseTo(10);
        // Lines span the domain's low end to its high end; beyond it they clamp.
        const lines = sizeScale({ field: 'p', domain: [10, 110] }, [50], 'p', 'line', { min: 1, max: 11, value: 2 });
        expect(lines.size(60)).toBeCloseTo(6);
        expect(lines.size(500)).toBeCloseTo(11);
        expect(parseMapSpec(JSON.stringify({ data: { d: { values: [] } }, layers: [{ type: 'bubbles', data: 'd', lon: 'x', lat: 'y',
            size: { field: 'p', domain: [5, 1] } }] })).errors).toContain('layers[0].size.domain must be [low, high] numbers with 0 ≤ low < high.');
    });
});

describe('layer model', () => {
    const rows = [
        { country: 'France', year: 2000, v: 1, group: 'a' }, { country: 'FRA', year: 2010, v: 9, group: 'a' },
        { country: 'Germany', year: 2000, v: 2, group: 'b' }, { country: 'DEU', year: 2010, v: 4, group: 'b' },
        { country: 'Atlantis', year: 2010, v: 5, group: 'b' }, { country: 'Antarctica', year: 2010, v: 3, group: 'b' },
    ];

    it('joins rows to regions, filters by controls, and keeps one colour domain across frames', async () => {
        const geoSets = { countries: await loadGeoSet('countries') };
        const map = spec({
            data: { d: { values: rows } },
            layers: [{ id: 'r', type: 'regions', data: 'd', key: 'country', color: { field: 'v', method: 'continuous' } }],
            controls: [{ type: 'slider', field: 'year', data: 'd' }],
        });
        const params = initialParams(map.controls, { d: rows });
        expect(params.year).toBe(2010);
        const model = buildLayer(map, map.layers[0], { d: rows }, params, geoSets);
        expect(model.marks.map(mark => mark.regionId).sort()).toEqual(['DEU', 'FRA']);
        expect(model.unplaced.map(row => row.country)).toEqual(['Atlantis']);
        // Antarctica is a real place the world basemap does not draw.
        expect(model.undrawn.map(row => row.country)).toEqual(['Antarctica']);
        // The 2000 frame's France (1) still gets the lightest colour of the 1–9 domain shared by all frames.
        const earlier = buildLayer(map, map.layers[0], { d: rows }, { year: 2000 }, geoSets);
        const france2000 = earlier.marks.find(mark => mark.regionId === 'FRA')!;
        expect(earlier.color.color(france2000.colorValue)).toBe(model.color.color(1));
        expect(model.color.legend).toMatchObject({ kind: 'gradient', domain: [1, 9] });
    });

    it('recomputes the shared frame domain when another param filters the rows', async () => {
        const geoSets = { countries: await loadGeoSet('countries') };
        const map = spec({
            data: { d: { values: rows } },
            layers: [{ id: 'r', type: 'regions', data: 'd', key: 'country', filter: [{ field: 'v', op: '>=', value: { param: 'minV' } }],
                color: { field: 'v', method: 'continuous' } }],
            controls: [{ type: 'slider', field: 'year', data: 'd' }, { type: 'slider', param: 'minV', min: 0, max: 10 }],
        });
        const all = buildLayer(map, map.layers[0], { d: rows }, { year: 2010, minV: 0 }, geoSets);
        const high = buildLayer(map, map.layers[0], { d: rows }, { year: 2010, minV: 4 }, geoSets);
        expect(all.color.legend).toMatchObject({ domain: [1, 9] });
        expect(high.color.legend).toMatchObject({ domain: [4, 9] });
        // Moving the stepped slider itself reuses the domain.
        expect(buildLayer(map, map.layers[0], { d: rows }, { year: 2000, minV: 4 }, geoSets).color.legend).toMatchObject({ domain: [4, 9] });
    });

    it('fits the largest bubble to the data, between 40% of the default and the default, unless the spec sets a range', () => {
        const giants = [1000, 5, 3, 2, 1];
        const similar = Array.from({ length: 300 }, (_, index) => 90 + (index % 10));
        const bubbles = { min: 1.5, max: 32 };
        const largest = (size: Record<string, unknown>, values: unknown[], panelSide = 800, frames = 1) =>
            sizeRangeFor({ field: 'v', ...size }, bubbles, { fit: true, panelSide, values, frames }).max;
        // A few giants among small values leave room: the default size.
        expect(largest({}, giants)).toBe(32);
        // Hundreds of similar values cover about 15% of the panel, bounded below by 40% of the default.
        const crowded = largest({}, similar);
        expect(crowded).toBeLessThan(32);
        expect(crowded).toBeGreaterThanOrEqual(0.4 * 32);
        expect(largest({}, Array.from({ length: 30000 }, () => 1))).toBeCloseTo(0.4 * 32);
        // Several time frames count per frame.
        expect(largest({}, [...similar, ...similar], 800, 2)).toBeCloseTo(crowded);
        // A range the spec sets is kept, its largest shrunk only with a small panel; older maps' max reads the same.
        expect(sizeRangeFor({ field: 'v', range: [4, 20] }, bubbles, { fit: true, panelSide: 800, values: similar })).toEqual({ min: 4, max: 20 });
        expect(sizeRangeFor({ field: 'v', range: [4, 20] }, bubbles, { fit: true, panelSide: 400, values: similar })).toEqual({ min: 4, max: 10 });
        expect(largest({ max: 20 }, similar)).toBe(20);
        // Maps meant to compare (a fixed domain) keep the default; so do marks that do not fit (spikes, flows), shrunk with the panel.
        expect(largest({ domain: [0, 100] }, similar)).toBe(32);
        expect(sizeRangeFor({ field: 'v' }, { min: 0, max: 120 }, { fit: false, panelSide: 400, values: similar })).toEqual({ min: 0, max: 60 });
    });

    it('fits bubbles on a panel but leaves a cartogram, whose circles spread apart, at the default size', () => {
        const rows = Array.from({ length: 300 }, (_, index) => ({ lon: index % 60, lat: Math.floor(index / 60), v: 90 + (index % 10) }));
        const layer = (layout?: string) => spec({ data: { d: { values: rows } }, layers: [{ id: 'b', type: 'bubbles', data: 'd', lon: 'lon', lat: 'lat', size: { field: 'v' }, ...(layout ? { layout } : {}) }] });
        const largest = (layout?: string) => { const map = layer(layout); return buildLayer(map, map.layers[0], { d: rows }, {}, {}, null, { panelSide: 800 }).size.size(99); };
        expect(largest()).toBeLessThan(32);
        expect(largest('dorling')).toBeCloseTo(32);
    });

    it('merges a spec slider on the time field into the template slider', () => {
        const map = spec({ template: 'choropleth', data: { values: [{ fips: '01001', v: 1, year: 2020 }] }, encoding: { region: 'fips', color: 'v', time: 'year' },
            properties: { geography: 'us-counties', keyType: 'fips' }, controls: [{ type: 'slider', field: 'year', value: 2021 }] });
        const sliders = map.controls.filter(control => control.type === 'slider');
        expect(sliders).toHaveLength(1);
        expect(sliders[0]).toMatchObject({ field: 'year', value: 2021 });
    });

    it('frames the places of every time frame, so a frame with few points does not zoom onto them', async () => {
        const sightings = [{ lon: 116, lat: -32, year: 1990 }, { lon: 150, lat: -25, year: 1990 }, { lon: 117, lat: -31, year: 2023 }];
        const map = spec({
            data: { s: { values: sightings } },
            layers: [{ id: 'p', type: 'points', data: 's', lon: 'lon', lat: 'lat' }],
            controls: [{ type: 'slider', field: 'year', data: 's' }],
        });
        const model = buildLayer(map, map.layers[0], { s: sightings }, { year: 2023 }, {});
        expect(model.marks).toHaveLength(1);
        expect(model.fitMarks?.map(mark => mark.at)).toEqual(expect.arrayContaining([[116, -32], [150, -25], [117, -31]]));
    });

    it('aggregates rows per region and follows another layer’s selection', async () => {
        const geoSets = { countries: await loadGeoSet('countries') };
        const map = spec({
            data: { d: { values: rows } },
            layers: [
                { id: 'r', type: 'regions', data: 'd', key: 'country', color: { field: 'v', aggregate: 'sum' } },
                { id: 'p', type: 'bubbles', data: 'd', key: 'country', size: { field: 'v' }, selectionFilter: { layer: 'r', field: 'group' } },
            ],
        });
        const regions = buildLayer(map, map.layers[0], { d: rows }, {}, geoSets);
        expect(regions.marks.find(mark => mark.regionId === 'FRA')?.colorValue).toBe(10);
        const selected = { layerId: 'r', rows: regions.marks.find(mark => mark.regionId === 'DEU')!.rows };
        const linked = buildLayer(map, map.layers[1], { d: rows }, {}, geoSets, selected);
        expect(linked.marks.map(mark => mark.regionId)).toEqual(['DEU']);
    });

    it('places flows and lists control values', async () => {
        const geoSets = { countries: await loadGeoSet('countries') };
        const flows = [{ from: 'MEX', to: 'USA', n: 5 }, { from: 'Nowhere', to: 'USA', n: 1 }];
        const map = spec({ data: { f: { values: flows } }, layers: [{ type: 'flows', data: 'f', from: { key: 'from' }, to: { key: 'to' }, size: { field: 'n' } }],
            controls: [{ type: 'checkboxes', field: 'from', data: 'f' }] });
        const model = buildLayer(map, map.layers[0], { f: flows }, initialParams(map.controls, { f: flows }), geoSets);
        expect(model.marks).toHaveLength(1);
        expect(model.marks[0].label).toBe('MEX → USA');
        expect(model.unplaced).toHaveLength(1);
        expect(controlDomain(map.controls[0], { f: flows })).toEqual(['MEX', 'Nowhere']);
    });

    it('splits a route of stops into legs, each carrying the row it leaves', () => {
        const stops = [{ stop: 3, name: 'C', lon: 20, lat: 0, crew: 10, leg: 'b' }, { stop: 1, name: 'A', lon: 0, lat: 0, crew: 30, leg: 'a' },
            { stop: 2, name: 'B', lon: 10, lat: 0, crew: 20, leg: 'a' }, { stop: 4, name: 'C again', lon: 20, lat: 0, crew: 5, leg: 'b' }];
        const map = spec({ data: { s: { values: stops } }, layers: [{ type: 'paths', data: 's', lon: 'lon', lat: 'lat', order: 'stop', legs: true, text: 'name',
            color: { field: 'leg' }, size: { field: 'crew' } }] });
        const model = buildLayer(map, map.layers[0], { s: stops }, {}, {});
        // Ordered by stop; the leg that stays put (C to C again) is left out.
        expect(model.marks.map(mark => [mark.at, mark.to])).toEqual([[[0, 0], [10, 0]], [[10, 0], [20, 0]]]);
        expect(model.marks.map(mark => [mark.label, mark.colorValue, mark.sizeValue])).toEqual([['A → B', 'a', 30], ['B → C', 'a', 20]]);
        expect(model.marks[0].ends).toEqual(['A', 'B']);
        expect(new Set(model.marks.map(mark => mark.key)).size).toBe(2);
        expect(parseMapSpec(JSON.stringify({ ...map, layers: [{ ...map.layers[0], legs: 'yes' }] })).errors).toEqual([expect.stringMatching(/legs must be true or false/)]);
    });

    it('matches filters with params, ranges, and dates', () => {
        const row = { year: 2010, kind: 'Taxi', when: '2020-05-01' };
        expect(matchesFilter(row, { field: 'year', op: 'between', value: { param: 'range' } }, { range: [2000, 2015] })).toBe(true);
        expect(matchesFilter(row, { field: 'kind', op: 'in', value: ['Bike'] }, {})).toBe(false);
        expect(matchesFilter(row, { field: 'when', op: '>=', value: '2020-01-01' }, {})).toBe(true);
        expect(matchesFilter(row, { field: 'kind', value: { param: 'unset' } }, {})).toBe(true);
    });
});

describe('boundaries across areas and zoom', () => {
    it('keeps a layer joined to US states when the area becomes the world', () => {
        const draft = { view: { area: ['USA'] }, layers: [
            { type: 'regions', key: 'state' }, { type: 'regions', key: 'iso3', keyType: 'iso3' },
            { type: 'flows', from: { key: 'a' }, to: { lon: 'x', lat: 'y' } }, { type: 'points', lon: 'x', lat: 'y' }] };
        pinJoins(draft, 'us-states', 'world');
        expect(draft.layers.map(layer => (layer as { geo?: string }).geo)).toEqual(['us-states', undefined, undefined, undefined]);
        expect((draft.layers[2] as { from: { geo?: string } }).from.geo).toBe('us-states');
        // Between world areas the countries join needs no pin.
        const world = { layers: [{ type: 'regions', key: 'country' }] };
        pinJoins(world, 'world', 'world');
        expect((world.layers[0] as { geo?: string }).geo).toBeUndefined();
        expect(layerGeoSet(undefined, 'fips', 'world')).toBe('us-counties');
    });

    it('picks finer world boundaries as the map zooms in', () => {
        expect(countryDetail(1200)).toBe(0);
        expect(countryDetail(6000)).toBe(1);
        expect(countryDetail(40000)).toBe(2);
    });
});

describe('sample data', () => {
    it('places each country in its real region, so a region filter picks real places', async () => {
        const { worldIndicators } = await import('../../../../src/maps/samples');
        const regionOf = (iso3: string) => worldIndicators().find(row => row.iso3 === iso3)?.region;
        expect(['USA', 'CAN', 'BRA'].map(regionOf)).toEqual(['Americas', 'Americas', 'Americas']);
        expect(['NGA', 'EGY', 'CHN', 'IND', 'FRA', 'RUS', 'AUS'].map(regionOf)).toEqual(['Africa', 'Africa', 'Asia', 'Asia', 'Europe', 'Europe', 'Oceania']);
        expect(worldIndicators().filter(row => row.iso3 !== 'WLD').every(row => row.region)).toBe(true);
    });
});
