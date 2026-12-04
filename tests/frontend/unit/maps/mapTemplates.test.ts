import { describe, expect, it } from 'vitest';

import * as d3 from 'd3';
import { colorScale } from '../../../../src/maps/scales';
import { parseMapSpec } from '../../../../src/maps/spec';
import { bindChannel, compatibleTemplates, compileTemplate, switchTemplate, templateErrors } from '../../../../src/maps/templates';

describe('map templates', () => {
    it('compiles a choropleth with time, filter, and interaction kit', () => {
        const compiled = compileTemplate({ template: 'choropleth', data: { table: 'indicators' },
            encoding: { region: 'country', color: 'gdp', time: 'year', filter: 'continent' }, properties: { geography: 'world', classes: 4 } });
        expect(compiled.data).toEqual({ main: { table: 'indicators' } });
        expect(compiled.layers[0]).toMatchObject({ type: 'regions', key: 'country', geo: 'countries', color: { field: 'gdp', classes: 4 }, tooltip: ['gdp'] });
        expect(compiled.controls.map(control => control.type)).toEqual(['slider', 'checkboxes', 'search', 'details']);
        expect(compiled.view).toEqual({ basemap: 'world' });
    });

    it('compiles flows, density, and cartograms', () => {
        expect(compileTemplate({ template: 'flows', data: { table: 't' }, encoding: { origin: 'from', destination: 'to', size: 'n' },
            properties: { curve: 'great-circle' } }).layers[0]).toMatchObject({ type: 'flows', from: { key: 'from' }, to: { key: 'to' }, curve: 'great-circle' });
        expect(compileTemplate({ template: 'density', data: { table: 't' }, encoding: { lat: 'y', lon: 'x' }, properties: { density: 'heatmap' } })
            .layers[0]).toMatchObject({ type: 'heatmap', lat: 'y', lon: 'x' });
        expect(compileTemplate({ template: 'cartogram', data: { table: 't' }, encoding: { region: 'state', size: 'pop' } }).layers[0])
            .toMatchObject({ type: 'bubbles', layout: 'dorling', text: 'state' });
    });

    it('compiles a route of stops into legged paths with arrows', () => {
        const routes = compileTemplate({ template: 'routes', data: { table: 't' }, encoding: { lat: 'y', lon: 'x', order: 'stop', label: 'place', size: 'crew' },
            properties: { curve: 'straight' } });
        expect(routes.layers[0]).toMatchObject({ type: 'paths', lon: 'x', lat: 'y', order: 'stop', legs: true, text: 'place', curve: 'straight', direction: 'arrow' });
        expect(routes.layers[0].group).toBeUndefined();
        // Named stops get no search box, as flows' places do not.
        expect(routes.controls.map(control => control.type)).toEqual(['details']);
        // Several routes by group are coloured by it unless a colour is bound.
        expect(compileTemplate({ template: 'routes', data: { table: 't' }, encoding: { lat: 'y', lon: 'x', order: 'stop', group: 'voyage' } }).layers[0])
            .toMatchObject({ group: 'voyage', color: { field: 'voyage' } });
        expect(templateErrors({ template: 'routes', data: { table: 't' }, encoding: { lat: 'y', lon: 'x' } })).toEqual(['Route map needs encoding.order.']);
        expect(compatibleTemplates({ lat: 'y', lon: 'x', order: 'stop' })).toContain('routes');
    });

    it('explains missing channels', () => {
        expect(templateErrors({ template: 'bubbles', data: { table: 't' }, encoding: { color: 'x' } })).toEqual([
            'Bubble map needs encoding.size.', 'Bubble map needs encoding.region, or encoding.lat and encoding.lon.']);
        expect(templateErrors({ template: 'pie', data: {}, encoding: {} })[0]).toMatch(/template must be one of/);
        expect(templateErrors({ template: 'choropleth', data: { table: 't' }, encoding: { region: 'r', color: 'c', colour: 'x' } })[0])
            .toMatch(/encoding.colour is not a channel/);
        expect(parseMapSpec(JSON.stringify({ template: 'choropleth', data: { table: 't' }, encoding: { region: 'r', color: 'c' }, layers: [] })).errors)
            .toContain('Give template (with encoding) or layers, not both.');
    });

    it('pins category colours from properties.colors', () => {
        const colors = { Republican: '#d62728', Democratic: '#1f5fbf' };
        const base = { template: 'choropleth', data: { table: 't' }, encoding: { region: 'state', color: 'winner' } };
        expect(compileTemplate({ ...base, properties: { colors } }).layers[0].color).toMatchObject({ field: 'winner', colors });
        expect(templateErrors({ ...base, properties: { colors: { Republican: 'not a colour!' } } })).toEqual([
            'properties.colors must map category values to CSS colours or roles (positive, negative, neutral), such as {"Republican": "#d62728", "Excluded": "negative"}.']);
        expect(templateErrors({ ...base, properties: { colors: { Excluded: 'negative' } } })).toEqual([]);
    });

    it('fixes colour breaks and size ranges, so a follow-up map compares with an earlier one', () => {
        const base = { template: 'bubbles', data: { table: 't' }, encoding: { region: 'country', color: 'rate', size: 'pop' } };
        const layer = compileTemplate({ ...base, properties: { thresholds: [5, 10, 20], sizeDomain: [0, 1e9] } }).layers[0];
        expect(layer.color).toMatchObject({ field: 'rate', method: 'threshold', thresholds: [5, 10, 20] });
        expect(layer.size).toMatchObject({ field: 'pop', domain: [0, 1e9] });
        expect(compileTemplate({ ...base, properties: { domain: [0, 50], method: 'continuous' } }).layers[0].color)
            .toMatchObject({ domain: [0, 50], method: 'continuous' });
        expect(templateErrors({ ...base, properties: { thresholds: [], domain: [5, 1], sizeDomain: [-1, 4] } })).toEqual([
            'properties.thresholds must list the colour class breaks as numbers, such as [10, 25, 50].',
            'properties.domain must be [min, max] numbers with min < max.',
            'properties.sizeDomain must be [low, high] numbers with 0 ≤ low < high.']);
    });

    it('parses a template map and keeps it for editing', () => {
        const parsed = parseMapSpec(JSON.stringify({ title: 'T', template: 'bubbles', data: { values: [{ x: 1, y: 2, n: 3 }] },
            encoding: { lat: 'y', lon: 'x', size: 'n' }, view: { style: 'dark' }, controls: [{ type: 'stats', layer: 'main' }] }));
        expect(parsed.errors).toEqual([]);
        expect(parsed.template?.template).toBe('bubbles');
        expect(parsed.spec?.view.style).toBe('dark');
        expect(parsed.spec?.controls.map(control => control.type)).toEqual(['details', 'stats']);
    });

    it('offers compatible map types and carries channels across a switch', () => {
        expect(compatibleTemplates({ region: 'state', color: 'rate' })).toEqual(['choropleth', 'bubbles', 'spikes', 'cartogram']);
        expect(compatibleTemplates({ lat: 'y', lon: 'x' })).toEqual(['points', 'density']);
        expect(compatibleTemplates({ origin: 'a', destination: 'b' })).toEqual(['flows']);
        expect(switchTemplate({ region: 'state', color: 'pop' }, 'bubbles')).toEqual({ region: 'state', color: 'pop', size: 'pop' });
        expect(switchTemplate({ region: 'state', size: 'pop', label: 'abbr' }, 'choropleth')).toEqual({ region: 'state', color: 'pop', label: 'abbr' });
    });

    it('turns offered columns into a switch and lets people pick among them', () => {
        const compiled = compileTemplate({ template: 'bubbles', data: { table: 't' }, encoding: {
            region: 'country', size: ['fossil', 'nuclear'], color: ['fossil', 'nuclear'], time: { options: ['year'] }, filter: { field: 'continent', options: ['income', 'continent'] },
        } });
        expect(compiled.layers[0]).toMatchObject({ size: { field: { param: 'color' } }, color: { field: { param: 'color' } }, tooltip: ['fossil', 'nuclear'] });
        // Color and size offered the same columns share one switch; time with no column shown has no slider.
        expect(compiled.controls.map(control => control.type)).toEqual(['select', 'checkboxes', 'search', 'details']);
        expect(compiled.controls[0]).toMatchObject({ param: 'color', value: 'fossil', options: [{ value: 'fossil' }, { value: 'nuclear' }] });
        expect(compiled.controls[1]).toMatchObject({ field: 'continent' });
        expect(parseMapSpec(JSON.stringify({ template: 'bubbles', data: { values: [{ c: 'USA', a: 1, b: 2 }] },
            encoding: { region: 'c', size: { field: 'b', options: ['a', 'b'] } } })).errors).toEqual([]);

        expect(bindChannel(['a', 'b'], 'a')).toEqual(['a', 'b']);
        expect(bindChannel(['a', 'b'], 'b')).toEqual({ field: 'b', options: ['a', 'b'] });
        expect(bindChannel(['year'], undefined)).toEqual({ options: ['year'] });
        expect(bindChannel(['year'], 'year')).toBe('year');

        expect(templateErrors({ template: 'choropleth', data: { table: 't' }, encoding: { region: ['a', 'b'], color: 'c' } })[0]).toMatch(/region must be one column/);
        expect(templateErrors({ template: 'choropleth', data: { table: 't' }, encoding: { region: 'r', color: { field: 'z', options: ['c'] } } }))
            .toContain('encoding.color.field must be one of its options.');
        expect(templateErrors({ template: 'choropleth', data: { table: 't' }, encoding: { region: 'r', color: { options: ['c'] } } }))
            .toContain('Choropleth needs encoding.color.');
        expect(compatibleTemplates({ region: 'r', color: { options: ['c'] } })).toEqual([]);
    });
});

describe('vector maps and flow direction', () => {
    it('compiles vectors from u/v or an angle, and gives lines a direction', () => {
        const uv = compileTemplate({ template: 'vectors', data: { table: 'w' }, encoding: { lat: 'lat', lon: 'lon', u: 'u', v: 'v', color: 'speed' } });
        expect(uv.layers[0]).toMatchObject({ type: 'vectors', u: 'u', v: 'v', color: { field: 'speed' }, tooltip: ['speed', 'u', 'v'] });
        expect(compileTemplate({ template: 'vectors', data: { table: 'w' }, encoding: { lat: 'lat', lon: 'lon', angle: 'heading' } }).layers[0])
            .toMatchObject({ angle: 'heading' });
        expect(templateErrors({ template: 'vectors', data: { table: 'w' }, encoding: { lat: 'lat', lon: 'lon', u: 'u' } }))
            .toContain('encoding.u and encoding.v go together (east and north components).');
        expect(compatibleTemplates({ lat: 'y', lon: 'x', angle: 'a' })).toContain('vectors');
        expect(compileTemplate({ template: 'flows', data: { table: 't' }, encoding: { origin: 'a', destination: 'b' } }).layers[0].direction).toBe('arrow');
        expect(compileTemplate({ template: 'tracks', data: { table: 't' }, encoding: { lat: 'y', lon: 'x', group: 'g' } }).layers[0].direction).toBe('arrow');
        expect(compileTemplate({ template: 'flows', data: { table: 't' }, encoding: { origin: 'a', destination: 'b' }, properties: { direction: 'animate' } })
            .layers[0].direction).toBe('animate');
    });
});

describe('template colours', () => {
    it('uses the given colour or scheme, else the theme', () => {
        const flows = { template: 'flows' as const, data: { table: 't' }, encoding: { origin: 'a', destination: 'b' } };
        expect(compileTemplate({ ...flows, properties: { color: '#e15759' } }).layers[0].color).toEqual({ value: '#e15759' });
        expect(compileTemplate(flows).layers[0].color).toBeUndefined();
        // A colour column wins over the constant.
        expect(compileTemplate({ ...flows, encoding: { ...flows.encoding, color: 'kind' }, properties: { color: '#e15759' } }).layers[0].color)
            .toEqual({ field: 'kind' });
        // Tracks colour by group unless given one colour.
        const tracks = { template: 'tracks' as const, data: { table: 't' }, encoding: { lat: 'y', lon: 'x', group: 'g' } };
        expect(compileTemplate(tracks).layers[0].color).toEqual({ field: 'g' });
        expect(compileTemplate({ ...tracks, properties: { color: 'darkslategray' } }).layers[0].color).toEqual({ value: 'darkslategray' });
        // Density takes the scheme for its counts.
        expect(compileTemplate({ template: 'density', data: { table: 't' }, encoding: { lat: 'y', lon: 'x' }, properties: { scheme: 'ylOrRd' } }).layers[0].color)
            .toEqual({ scheme: 'ylOrRd' });
        expect(templateErrors({ ...flows, properties: { color: 'not a colour' } })).toContain('properties.color must be a CSS colour, such as "#4e79a7" or "darkslategray".');
    });

    it('runs a scheme the other way with properties.reverse', () => {
        const anomaly = (reverse: boolean) => compileTemplate({ template: 'choropleth', data: { table: 't' },
            encoding: { region: 'state', color: 'anom' },
            properties: { geography: 'us-states', keyType: 'us-state', scheme: 'rdBu', domain: [-4, 4], method: 'continuous', reverse } }).layers[0].color!;
        expect(anomaly(true)).toMatchObject({ scheme: 'rdBu', reverse: true });
        expect(anomaly(false)).not.toHaveProperty('reverse');
        // rdBu is red for low values; reversed, a cooler-than-normal −4 is blue and a warmer +4 red.
        const redness = (color: string) => { const rgb = d3.rgb(color); return rgb.r - rgb.b; };
        const plain = colorScale(anomaly(false), [-4, 4], 'anom');
        const reversed = colorScale(anomaly(true), [-4, 4], 'anom');
        expect(redness(plain.color(-4))).toBeGreaterThan(0);
        expect(redness(reversed.color(-4))).toBeLessThan(0);
        expect(redness(reversed.color(4))).toBeGreaterThan(0);
        // Density ramps flip too; a reverse that is not true or false is refused.
        expect(compileTemplate({ template: 'density', data: { table: 't' }, encoding: { lat: 'y', lon: 'x' }, properties: { reverse: true } }).layers[0].color)
            .toEqual({ reverse: true });
        expect(templateErrors({ template: 'choropleth', data: { table: 't' }, encoding: { region: 's', color: 'v' }, properties: { reverse: 'yes' } }))
            .toContain('properties.reverse must be true or false.');
    });

    it('highlights notable rows as points above the map, with layer toggles', () => {
        const quakes = { template: 'density' as const, data: { table: 'q' }, encoding: { lat: 'lat', lon: 'lon', weight: 'mag', time: 'year' },
            properties: { density: 'heatmap' as const, highlight: { field: 'mag', op: '>=' as const, value: 7, label: 'M7+' } } };
        const compiled = compileTemplate(quakes);
        expect(compiled.layers.map(layer => [layer.id, layer.type, layer.name])).toEqual([['main', 'heatmap', 'Density'], ['highlight', 'points', 'M7+']]);
        expect(compiled.layers[1]).toMatchObject({ data: 'main', lon: 'lon', lat: 'lat', filter: [{ field: 'mag', op: '>=', value: 7 }], size: { field: 'mag', max: 6 } });
        expect(compiled.layers[1].tooltip).toEqual(['mag', 'year']);
        expect(compiled.controls.map(control => control.type)).toEqual(['slider', 'layers']);
        // The default name says the condition.
        expect(compileTemplate({ ...quakes, properties: { highlight: { field: 'mag', op: '>=', value: 7 } } }).layers[1].name).toBe('mag >= 7');
        // Ignored where marks are not at lat/lon, so switching the map type keeps working.
        const choropleth = compileTemplate({ template: 'choropleth', data: { table: 'q' }, encoding: { region: 'country', color: 'mag' }, properties: quakes.properties });
        expect(choropleth.layers).toHaveLength(1);
        expect(templateErrors({ ...quakes, properties: { highlight: { field: 'mag' } } })[0]).toMatch(/needs field and value/);
        expect(templateErrors({ ...quakes, properties: { highlight: { field: 'mag', op: '~', value: 7 } } })[0]).toMatch(/op must be one of/);
    });
});
