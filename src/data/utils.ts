// Copyright (c) Microsoft Corporation.
// Licensed under the MIT License.

import * as d3 from 'd3';
import Column from './column';
import * as ExcelJS from 'exceljs';

import { DictTable } from '../components/ComponentType';
import { CoerceType, TestType, Type, isBlank } from './types';
import { ColumnTable } from './table';

/**
 * Read a File as text, trying UTF-8 first and falling back to GBK.
 * Handles CSV/TSV files saved by Chinese-locale Excel (GBK) and similar cases.
 */
export const readFileText = async (file: File, maxBytes?: number): Promise<string> => {
    const partial = maxBytes !== undefined && file.size > maxBytes;
    const buffer = await (partial ? file.slice(0, maxBytes).arrayBuffer() : file.arrayBuffer());
    try {
        return new TextDecoder('utf-8', { fatal: true }).decode(buffer, { stream: partial });
    } catch {
        return new TextDecoder('gbk').decode(buffer);
    }
};

export const loadTextDataWrapper = (title: string, text: string, fileType: string, maxRows?: number): DictTable | undefined => {
    
    let tableName = title;
    //let tableName = title.replace(/\.[^/.]+$/ , "");

    let table = undefined;
    if (fileType == "text/csv" || fileType == "text/tab-separated-values") {
        table = createTableFromText(tableName, text, maxRows);
    } else if (fileType == "application/json") {
        const values = JSON.parse(text);
        table = createTableFromFromObjectArray(tableName, maxRows === undefined ? values : values.slice(0, maxRows));
    } 
    return table;
};

const uniqueColumnName = (name: string, taken: Set<string>): string => {
    let candidate = name;
    for (let suffix = 1; taken.has(candidate); suffix++) candidate = `${name}_${suffix}`;
    taken.add(candidate);
    return candidate;
};

/** Whether the header, the first line that is not blank, has a tab outside quotes. */
const hasTabInHeader = (text: string): boolean => {
    let quoted = false;
    let started = false;
    for (let i = 0; i < text.length; i++) {
        const char = text[i];
        if (quoted) {
            if (char !== '"') continue;
            if (text[i + 1] === '"') i++;
            else quoted = false;
        } else if (char === '\t') {
            return true;
        } else if (char === '\n' || char === '\r') {
            if (started) return false;
        } else {
            // A quote that is never closed is part of the name.
            quoted = char === '"' && (i === 0 || ',\r\n'.includes(text[i - 1])) && text.includes('"', i + 1);
            started ||= char.trim() !== '';
        }
    }
    return false;
};

const isBlankLine = (row: string[]): boolean => row.length === 1 && isBlank(row[0]);

export const createTableFromText = (title: string, text: string, maxRows?: number): DictTable | undefined => {
    // Check for empty strings, bad data, anything else?
    if (!text || text.trim() === '') {
        console.log('Invalid text provided for data. Could not load.');
        return undefined;
    }

    // The header decides the delimiter. Tabs per line would not: a cell can hold line breaks, and the text can end in blank lines.
    const delimiter = hasTabInHeader(text) ? '\t' : ',';
    // d3 handles quoted fields, and leaves out a row when the callback returns null.
    // Below a one-column header, a blank line is a row with an empty cell.
    let width = 0;
    const rows = d3.dsvFormat(delimiter).parseRows(text, row => {
        if (isBlankLine(row) && width !== 1) return null;
        width ||= row.length;
        return row;
    });
    if (rows.length === 0) return undefined;

    const taken = new Set<string>();
    const colNames = rows[0].map(name => uniqueColumnName(name, taken));

    let values = rows.slice(1, maxRows === undefined ? undefined : maxRows + 1);
    let records = values.map(row => {
        let record: any = {};
        for (let i = 0; i < colNames.length; i++) {
            record[colNames[i]] = row[i];
        }
        return record;
    });

    return createTableFromFromObjectArray(title, records);
};

/** The keys of every row, in order of first appearance. A row can omit a key it has no value for, so the first row may not have them all. */
export const rowKeys = (rows: any[]): string[] => {
    const keys = new Set<string>();
    for (const row of rows) {
        for (const key of Object.keys(row)) keys.add(key);
    }
    return Array.from(keys);
};

export const createTableFromFromObjectArray = (title: string, values: any[], derive?: any): DictTable => {
    /*
    * title: the title of the table
    * values: the values of the table
    * derive: the derive of the table
    */

    const len = values.length;
    let names: string[] = [];
    let cleanNames: string[] = [];
    const columns = new Map<string, Column>();

    if (len) {
        names = rowKeys(values);
        // A cleaned-up name must not match another column's name, or one column would replace the other.
        const taken = new Set(names);
        cleanNames = names.map((name, i) => {
            if (name == "") {
                return uniqueColumnName(`c${i}`, taken);
            }
            // clean up messy column names
            if (name && name.includes(".")) {
                return uniqueColumnName(name.replace(".", "_"), taken);
            }
            return name;
        })

        for (let i = 0; i < names.length; i++) {
            let col = [];
            for (let r = 0; r < len; r++) {
                col.push(values[r][names[i]]);
            }
            const type = refineTemporalType(col, inferTypeFromValueArray(col));
            col = coerceValueArrayFromTypes(col, type);
            columns.set(cleanNames[i], new Column(col, type));
        }
    }

    let columnTable = new ColumnTable(columns, cleanNames);

    return  {
        kind: 'table' as const,
        id: title,
        displayId: `${title}`,
        names: columnTable.names(),
        metadata: columnTable.names().reduce((acc, name) => ({
            ...acc,
            [name]: {
                type: (columnTable.column(name) as Column).type,
                levels: []
            }
        }), {}),
        rows: columnTable.objects(),
        derive: derive,
        virtual: { tableId: title, rowCount: len },
        description: ''
    }
};

export const inferTypeFromValueArray = (values: any[]): Type => {
    // More specific types first; the first surviving candidate wins.
    let types: Type[] = [
        Type.Boolean, Type.Integer,
        Type.DateTime, Type.Date, Type.Time, Type.Duration,
        Type.Number, Type.String,
    ];

    for (let i = 0; i < values.length; i++) {
        const v = values[i];
        if (isBlank(v)) continue;

        for (let t = 0; t < types.length; t++) {
            if (!TestType[types[t]](v)) {
                types.splice(t, 1);
                t -= 1;
            }
        }
    }

    return types[0];
};

/**
 * Downgrade DateTime to Date when every non-null value has a zero time component.
 * Call this on a column AFTER type inference to refine the temporal precision.
 */
export const refineTemporalType = (values: any[], inferredType: Type): Type => {
    if (inferredType !== Type.DateTime) return inferredType;
    const nonNull = values.filter(v => !isBlank(v));
    if (nonNull.length === 0) return inferredType;
    const allMidnight = nonNull.every(v => {
        if (typeof v !== 'string') return false;
        const tIdx = v.indexOf('T');
        if (tIdx === -1) return false;
        const timePart = v.slice(tIdx + 1).replace(/[Z+-].*$/, '');
        const parts = timePart.split(':');
        return parts.length >= 2 && parts.every(p => parseFloat(p) === 0);
    });
    return allMidnight ? Type.Date : Type.DateTime;
};

export const convertTypeToDtype = (type: Type | undefined): string => {
    switch (type) {
        case Type.Integer:
        case Type.Number:
        case Type.Duration:
            return 'quantitative';
        case Type.Boolean:
            return 'boolean';
        case Type.Date:
        case Type.DateTime:
        case Type.Time:
            return 'date';
        default:
            return 'nominal';
    }
};

export const coerceValueArrayFromTypes = (values: any[], type: Type): any[] => {
    return values.map((v) => CoerceType[type](v));
};

export const coerceValueFromTypes = (value: any, type: Type): any => {
    return CoerceType[type](value);
};

export const computeUniqueValues = (values: any[]): any[] => {
    return Array.from(new Set(values));
};

export function tupleEqual(a: any[], b: any[]) {
    // check if two tuples are equal
    if (a === b) return true;
    if (a == null || b == null) return false;
    if (a.length !== b.length) return false;
    for (let i = 0; i < a.length; ++i) {
        if (a[i] !== b[i]) return false;
    }
    return true;
}

export const resolveExcelCellValue = (value: any): string | number | boolean | null => {
    if (value == null) return null;
    if (value instanceof Date) return value.toISOString();
    if (typeof value === 'object') {
        if (value.richText) {
            return value.richText.map((rt: any) => rt.text ?? '').join('');
        }
        if (value.hyperlink != null) {
            return value.text || value.hyperlink;
        }
        // A formula filled down a column is stored once; the other cells have `sharedFormula` instead.
        if (value.formula !== undefined || value.sharedFormula !== undefined) {
            return resolveExcelCellValue(value.result);
        }
        if (value.error) return null;
        return String(value);
    }
    return value;
};

/** The value of a worksheet cell. ExcelJS leaves a formula's result out of `cell.value` when it is 0, false or '', so read it from `result`. */
const excelCellValue = (cell: ExcelJS.Cell): string | number | boolean | null => {
    const { value, result } = cell.master;
    return resolveExcelCellValue(result !== undefined ? result : value);
};

export const loadBinaryDataWrapper = async (title: string, arrayBuffer: ArrayBuffer, maxRows?: number): Promise<DictTable[]> => {
    try {
        // Read the Excel file
        const workbook = new ExcelJS.Workbook();
        await workbook.xlsx.load(arrayBuffer);
        
        // Create tables for each sheet
        const tables: DictTable[] = [];
        
        workbook.eachSheet((worksheet) => {
            try {
                const jsonData: any[] = [];

                // Get the first row as headers
                const headerRow = worksheet.getRow(1);
                const headers: string[] = [];
                const taken = new Set<string>();
                headerRow.eachCell((cell, colNumber) => {
                    const name = excelCellValue(cell)?.toString() || `Column${colNumber}`;
                    headers[colNumber - 1] = uniqueColumnName(name, taken);
                });

                if (headers.length === 0) {
                    return;
                }

                // Process data rows (skip header row)
                worksheet.eachRow((row, rowNumber) => {
                    if (rowNumber === 1) return; // Skip header row
                    if (maxRows !== undefined && jsonData.length >= maxRows) return;

                    const rowData: any = {};
                    row.eachCell((cell, colNumber) => {
                        const index = colNumber - 1;
                        headers[index] ??= uniqueColumnName(`Column${colNumber}`, taken);
                        rowData[headers[index]] = excelCellValue(cell);
                    });

                    // Only add row if it has data
                    if (Object.keys(rowData).length > 0) {
                        jsonData.push(rowData);
                    }
                });

                if (jsonData.length === 0) {
                    return;
                }

                // Create a table from the JSON data with sheet name included in the title
                const sheetTable = createTableFromFromObjectArray(`${title}-${worksheet.name}`, jsonData);
                tables.push(sheetTable);
            } catch (error) {
                console.error(`Error processing sheet ${worksheet.name}:`, error);
            }
        });
        
        return tables;
    } catch (error) {
        console.error('Error processing Excel file:', error);
        return [];
    }
};

/**
 * Exports a DictTable to DSV format using d3.dsvFormat
 * @param table - The DictTable to export
 * @param delimiter - The delimiter to use (e.g., "," for CSV, "\t" for TSV)
 * @returns DSV string representation of the table
 */
export const exportTableToDsv = (table: DictTable, delimiter: string): string => {
    // Use d3.dsvFormat to convert the rows array to DSV
    return d3.dsvFormat(delimiter).format(table.rows);
};
