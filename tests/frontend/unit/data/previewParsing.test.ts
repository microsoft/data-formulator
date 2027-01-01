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

    it('reads cells copied from a spreadsheet when one holds line breaks', () => {
        const table = createTableFromText('notes', 'id\tnote\n1\t"first\nsecond\nthird"\n2\tshort');

        expect(table?.names).toEqual(['id', 'note']);
        expect(table?.rows).toEqual([
            { id: 1, note: 'first\nsecond\nthird' },
            { id: 2, note: 'short' },
        ]);
    });

    it('reads a tab-separated header that holds a line break or a comma', () => {
        expect(createTableFromText('wrapped', '"Unit\nprice"\tQty\n5\t2')?.names).toEqual(['Unit\nprice', 'Qty']);
        expect(createTableFromText('comma', 'City, State\tQty\n"Boston, MA"\t2')?.names).toEqual(['City, State', 'Qty']);
    });

    it('keeps tabs inside the cells of a comma-separated table', () => {
        const table = createTableFromText('tabs', 'id,note\n1,"a\tb"\n2,c\td');

        expect(table?.rows).toEqual([{ id: 1, note: 'a\tb' }, { id: 2, note: 'c\td' }]);
    });

    it.each([['comma', ','], ['tab', '\t']])('skips blank lines in %s-separated text', (_, delimiter) => {
        const lines = ['', `id${delimiter}note`, `1${delimiter}a`, '', `${delimiter}`, `2${delimiter}b`, '', ''];

        expect(createTableFromText('blank', lines.join('\n'))?.rows).toEqual([
            { id: 1, note: 'a' }, { id: null, note: null }, { id: 2, note: 'b' },
        ]);
    });

    it.each([['a blank line', ''], ['an empty quoted cell', '""']])('keeps %s as a row in a one-column table', (_, line) => {
        expect(createTableFromText('names', `\nName\nAlice\n${line}\nBob\n`)?.rows).toEqual([
            { Name: 'Alice' }, { Name: null }, { Name: 'Bob' },
        ]);
    });

    it('reads a tab-separated header with an unclosed quote after a comma', () => {
        const table = createTableFromText('sizes', 'Size,"XL\tQty\n1\t2');

        expect(table?.names).toEqual(['Size,"XL', 'Qty']);
        expect(table?.rows).toEqual([{ 'Size,"XL': 1, Qty: 2 }]);
    });

    it('returns nothing for text with only an empty quoted cell', () => {
        expect(createTableFromText('empty', '""')).toBeUndefined();
    });
});
