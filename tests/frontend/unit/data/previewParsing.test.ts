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
});
