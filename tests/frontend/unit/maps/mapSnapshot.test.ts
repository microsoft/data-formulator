import { describe, expect, it } from 'vitest';

import { keptSnapshotRows } from '../../../../src/maps/MapSnapshot';

describe('keptSnapshotRows', () => {
    it('keeps the header band above the map, the cropped map rows, and the legend strip below', () => {
        const rows = keptSnapshotRows({
            bounds: [20, 90, 620, 410],
            viewTop: 52,
            mapHeight: 520,
            totalHeight: 640,
            headerInView: false,
            titleEnd: 0,
        });
        expect(rows).toEqual([
            [0, 52],
            [130, 474],
            [572, 640],
        ]);
    });

    it('returns null when unused margin above and below the map is minimal', () => {
        const rows = keptSnapshotRows({
            bounds: [0, 12, 640, 508],
            viewTop: 52,
            mapHeight: 520,
            totalHeight: 640,
            headerInView: false,
            titleEnd: 0,
        });
        expect(rows).toBeNull();
    });
});
