import * as ExcelJS from 'exceljs';
import { describe, expect, it } from 'vitest';
import { createTableFromText, loadBinaryDataWrapper } from '../../../../src/data/utils';

describe('Excel column names on refresh', () => {
    it('matches CSV for repeated headers, even when a suffix is already in use', async () => {
        const workbook = new ExcelJS.Workbook();
        const sheet = workbook.addWorksheet('Sales');
        sheet.addRow(['store', 'units', 'units_1', 'units']);
        sheet.addRow(['West', 20, 30, 40]);
        sheet.addRow(['East', 50, 60, null]);

        const [table] = await loadBinaryDataWrapper('book', await workbook.xlsx.writeBuffer() as ArrayBuffer);
        const csv = createTableFromText('sales', 'store,units,units_1,units\nWest,20,30,40\nEast,50,60,');

        expect(table.names).toEqual(['store', 'units', 'units_1', 'units_2']);
        expect(table.rows).toEqual([
            { store: 'West', units: 20, units_1: 30, units_2: 40 },
            { store: 'East', units: 50, units_1: 60, units_2: null },
        ]);
        expect(table.rows).toEqual(csv?.rows);
    });

    it('keeps a column with no header separate from one named like its fallback', async () => {
        const workbook = new ExcelJS.Workbook();
        const sheet = workbook.addWorksheet('Sales');
        sheet.addRow(['Column3', 'store']);
        sheet.addRow([10, 'West', 20]);
        sheet.addRow([30, 'East', 40]);

        const [table] = await loadBinaryDataWrapper('book', await workbook.xlsx.writeBuffer() as ArrayBuffer);

        expect(table.rows).toEqual([
            { Column3: 10, store: 'West', Column3_1: 20 },
            { Column3: 30, store: 'East', Column3_1: 40 },
        ]);
    });
});
