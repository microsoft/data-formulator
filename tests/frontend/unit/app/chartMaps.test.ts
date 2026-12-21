import { describe, expect, it } from 'vitest';
import { assembleVegaLite } from 'flint-chart';

import { choroplethRegion } from '../../../../src/app/chartMaps';

const rows = [{ map_id: 4, value: 40 }, { map_id: 566, value: 25 }, { map_id: 12, value: 3 }];
const encodings = { id: { field: 'map_id' }, color: { field: 'value' } };

describe('choroplethRegion', () => {
    it('draws numeric country codes on the world map', () => {
        expect(choroplethRegion('Choropleth', encodings, rows)).toEqual({ region: 'world' });
        expect(choroplethRegion('Choropleth', encodings, rows, { region: 'auto', colorScheme: 'blues' })).toEqual({ region: 'world', colorScheme: 'blues' });
    });

    it('leaves US FIPS codes, an explicit region and other charts alone', () => {
        expect(choroplethRegion('Choropleth', encodings, [{ map_id: 6, value: 1 }, { map_id: 48, value: 2 }])).toBeUndefined();
        expect(choroplethRegion('Choropleth', encodings, rows, { region: 'us' })).toEqual({ region: 'us' });
        expect(choroplethRegion('Bar Chart', { x: { field: 'map_id' } }, rows)).toBeUndefined();
    });

    it('gives Flint a world base map', () => {
        const spec = assembleVegaLite({ data: { values: rows }, semantic_types: {}, chart_spec: {
            chartType: 'Choropleth', encodings: { id: { field: 'map_id' }, color: { field: 'value', type: 'quantitative' } },
            chartProperties: choroplethRegion('Choropleth', encodings, rows),
        } } as any) as any;
        expect(JSON.stringify(spec)).toMatch(/geo\/v1\/world-bank-[a-z]+\.json/);
    });
});
