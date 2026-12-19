import * as ExcelJS from 'exceljs';
import { describe, expect, it } from 'vitest';
import { loadBinaryDataWrapper } from '../../../../src/data/utils';

const load = async (fill: (sheet: ExcelJS.Worksheet) => void) => {
    const workbook = new ExcelJS.Workbook();
    fill(workbook.addWorksheet('Sheet1'));
    const [table] = await loadBinaryDataWrapper('book', await workbook.xlsx.writeBuffer() as ArrayBuffer);
    return table;
};

describe('loading Excel formula cells', () => {
    it('reads every cell of a formula that was filled down a column', async () => {
        const table = await load(sheet => {
            sheet.addRows([['quantity', 'price', 'total'], [1, 10], [2, 10], [3, 10]]);
            sheet.fillFormula('C2:C4', 'A2*B2', [10, 20, 30]);
        });

        expect(table.metadata.total.type).toBe('integer');
        expect(table.rows.map(row => row.total)).toEqual([10, 20, 30]);
    });

    it('keeps formula results of 0 and FALSE', async () => {
        const table = await load(sheet => {
            sheet.addRow(['id', 'change', 'grew']);
            sheet.addRow([1, { formula: 'A2*5', result: 5 }, { formula: 'B2>0', result: true }]);
            sheet.addRow([2, { formula: 'A3-2', result: 0 }, { formula: 'B3>0', result: false }]);
        });

        expect(table.rows).toEqual([
            { id: 1, change: 5, grew: true },
            { id: 2, change: 0, grew: false },
        ]);
    });

    it('reads a merged formula cell, an error result and a plain value', async () => {
        const table = await load(sheet => {
            sheet.addRow(['label', 'a', 'b', 'ratio']);
            sheet.addRow(['x', { formula: '1-1', result: 0 }, null, { formula: '1/0', result: { error: '#DIV/0!' } as any }]);
            sheet.mergeCells('B2:C2');
        });

        expect(table.rows).toEqual([{ label: 'x', a: 0, b: 0, ratio: null }]);
    });
});
