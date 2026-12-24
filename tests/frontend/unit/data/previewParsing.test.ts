import { describe, expect, it } from 'vitest';

import {
    createTableFromText,
    loadTextDataWrapper,
} from '../../../../src/data/utils';

describe('bounded file preview parsing', () => {
    it('caps CSV preview rows without changing full parsing', () => {
        const text = [
            'id,value',
            ...Array.from({ length: 50 }, (_, index) => `${index},value-${index}`),
        ].join('\n');

        expect(createTableFromText('preview', text, 20)?.rows).toHaveLength(20);
        expect(createTableFromText('full', text)?.rows).toHaveLength(50);
    });

    it('caps JSON preview rows without changing full parsing', () => {
        const text = JSON.stringify(
            Array.from({ length: 50 }, (_, index) => ({ id: index, value: `value-${index}` })),
        );

        expect(loadTextDataWrapper('preview', text, 'application/json', 20)?.rows).toHaveLength(20);
        expect(loadTextDataWrapper('full', text, 'application/json')?.rows).toHaveLength(50);
    });

    it('treats whitespace-only cells as missing values, not as 0 or true', () => {
        const table = createTableFromText('blanks', 'name,score,passed\nA,10,true\nB, , \nC, 20 ,false');

        expect(table?.metadata).toEqual({
            name: { type: 'string', levels: [] },
            score: { type: 'integer', levels: [] },
            passed: { type: 'boolean', levels: [] },
        });
        expect(table?.rows).toEqual([
            { name: 'A', score: 10, passed: true },
            { name: 'B', score: null, passed: null },
            { name: 'C', score: 20, passed: false },
        ]);
    });

    it('keeps a column that the first row has no value for', () => {
        const text = JSON.stringify([{ id: 1 }, { id: 2, note: 'late' }, { note: 'no id', score: 3 }]);
        const table = loadTextDataWrapper('sparse', text, 'application/json');

        expect(table?.names).toEqual(['id', 'note', 'score']);
        expect(table?.rows).toEqual([
            { id: 1, note: null, score: null },
            { id: 2, note: 'late', score: null },
            { id: null, note: 'no id', score: 3 },
        ]);
    });

    it('keeps both columns when a cleaned-up name matches another column', () => {
        const table = createTableFromText('dots', 'sales.total,sales_total,c2,\n1,2,3,4\n5,6,7,8');

        expect(table?.names).toEqual(['sales_total_1', 'sales_total', 'c2', 'c3']);
        expect(table?.rows).toEqual([
            { sales_total_1: 1, sales_total: 2, c2: 3, c3: 4 },
            { sales_total_1: 5, sales_total: 6, c2: 7, c3: 8 },
        ]);
    });
});
