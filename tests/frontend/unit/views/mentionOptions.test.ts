import { describe, expect, it } from 'vitest';

import type { DictTable } from '../../../../src/components/ComponentType';
import { rankMentionTables } from '../../../../src/views/mentionOptions';

const table = (id: string, sources?: string[]) =>
    ({ id, displayId: id, ...(sources ? { derive: { source: sources } } : {}) }) as unknown as DictTable;

// sales → by_region → top_regions (the thread in view); targets is unrelated; old_summary derives from targets.
const tables = [
    table('sales'), table('targets'), table('by_region', ['sales']),
    table('old_summary', ['targets']), table('by_month', ['sales']), table('top_regions', ['by_region']),
    table('regions_raw'),
];

describe('rankMentionTables', () => {
    it('orders by where the user is: in view, its lineage, its thread newest first, then the rest', () => {
        const ranked = rankMentionTables(tables, 'by_region', [], '');
        expect(ranked.map(candidate => [candidate.name, candidate.group])).toEqual([
            ['by_region', 'view'], ['sales', 'lineage'],
            ['top_regions', 'thread'], ['by_month', 'thread'],
            ['targets', 'source'], ['regions_raw', 'source'], ['old_summary', 'derived'],
        ]);
    });

    it('keeps tables already in context, marked, so the menu never looks empty', () => {
        const ranked = rankMentionTables(tables, 'sales', ['sales'], '');
        expect(ranked.find(candidate => candidate.id === 'sales')).toMatchObject({ inContext: true, group: 'view' });
        expect(ranked.filter(candidate => !candidate.inContext)).toHaveLength(6);
    });

    it('puts names starting with the typed text ahead of names that only contain it', () => {
        // regions_raw is unrelated but starts with "reg"; the in-thread matches only contain it.
        const ranked = rankMentionTables(tables, 'by_region', [], 'reg');
        expect(ranked.map(candidate => candidate.name)).toEqual(['regions_raw', 'by_region', 'top_regions']);
    });
});
