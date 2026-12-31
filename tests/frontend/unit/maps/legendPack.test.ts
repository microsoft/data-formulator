import { describe, expect, it } from 'vitest';

import { listExtent, packLegends, type PackLegend } from '../../../../src/maps/legendPack';

const list = (count: number, width = 100): Extract<PackLegend, { kind: 'list' }> =>
    ({ kind: 'list', title: { width: 80, height: 15 }, entries: Array(count).fill(width), rowHeight: 19, columnGap: 6, toggle: 60 });
const room = (width: number, height: number) => ({ width, height, columnGap: 12, rowGap: 8 });

describe('packLegends', () => {
    it('keeps a short list in one column', () => {
        expect(packLegends([list(5)], room(360, 300)).columns).toEqual([1]);
    });

    it('splits a long list into columns rather than scrolling it', () => {
        const pack = packLegends([list(14)], room(360, 200));
        expect(pack.columns[0]).toBeGreaterThan(1);
        expect(pack.shown[0]).toBeUndefined();
        expect(pack.height).toBeLessThanOrEqual(200);
    });

    it('lays a list out as a line across when only a flat strip fits', () => {
        const pack = packLegends([list(6, 50)], room(400, 40));
        expect(pack.columns).toEqual([6]);
        expect(pack.shown[0]).toBeUndefined();
    });

    it('sets ramps and sizes beside a list when that is more compact', () => {
        const ramp: PackLegend = { kind: 'fixed', width: 180, height: 44 };
        const sizes: PackLegend = { kind: 'fixed', width: 130, height: 60 };
        const pack = packLegends([ramp, list(14), sizes], room(360, 260));
        expect(pack.height).toBeLessThanOrEqual(260);
        expect(pack.width).toBeLessThanOrEqual(360);
        // All 14 entries show: no list is cut.
        expect(pack.shown.every(shown => shown === undefined)).toBe(true);
    });

    it('cuts a list that cannot fit to its first entries and a toggle, never scrolling', () => {
        const pack = packLegends([list(40, 150)], room(160, 120), { truncate: true });
        expect(pack.columns).toEqual([1]);
        // Five rows fit under the title: four entries, then the toggle.
        expect(pack.shown).toEqual([4]);
        expect(pack.height).toBeLessThanOrEqual(120);
    });

    it('cuts in the arrangement that hides the fewest entries', () => {
        const pack = packLegends([list(40, 50)], room(400, 120), { truncate: true });
        expect(pack.columns[0]).toBeGreaterThan(1);
        expect(pack.shown[0]).toBe(5 * pack.columns[0] - 1);
    });

    it('without truncate shows every entry, however tall', () => {
        const pack = packLegends([list(40, 150)], room(160, 120));
        expect(pack.shown).toEqual([undefined]);
        expect(pack.height).toBe(15 + 40 * 19);
    });

    it('stacks short legends beside a tall one, balancing the columns', () => {
        const ramp: PackLegend = { kind: 'fixed', width: 180, height: 44 };
        const sizes: PackLegend = { kind: 'fixed', width: 130, height: 60 };
        // In order: ramp, sizes, ramp, a tall list, sizes; wrapping in order would leave gaps beside the list.
        const pack = packLegends([ramp, sizes, ramp, list(7), sizes], room(400, 400));
        expect(pack.stacks).toBeDefined();
        const column = pack.stacks!.find(members => members.includes(3))!;
        // The list's column is about as tall as the others: no column is a lone short legend.
        expect(pack.stacks!.every(members => members.length > 1 || members[0] === 3)).toBe(true);
        expect(column).toContain(3);
        expect(pack.height).toBeLessThan(44 + 8 + 15 + 7 * 19 + 8 + 60);
    });

    it('fills columns column by column, as wide as their widest entry', () => {
        const extent = listExtent({ ...list(5), entries: [40, 90, 30, 30, 60] }, 2);
        expect(extent.rows).toBe(3);
        expect(extent.width).toBe(90 + 6 + 60);
        // Cut to two rows: three entries, then the toggle (60) in the last place.
        const cut = listExtent({ ...list(5), entries: [40, 90, 30, 30, 60] }, 2, 2);
        expect(cut.shown).toBe(3);
        expect(cut.width).toBe(90 + 6 + 60);
    });
});
