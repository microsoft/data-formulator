// Copyright (c) Microsoft Corporation.
// Licensed under the MIT License.

/**
 * Shared module-level cache for display-row samples used by the focused
 * canvas. Lets background services (e.g. ChartRenderService) reuse the
 * same sample the canvas already fetched, so thumbnails match the main
 * chart instead of rendering against the small preview slice that virtual
 * tables ship in `table.rows`.
 *
 * Key shape: `${tableId}-${sortedFields.join('_')}[-summary]-${contentSuffix}`
 *   where `-summary` marks the larger row budget of summary charts, and
 *   contentSuffix is `${contentHash.slice(0,8)}` if present,
 *   otherwise `${table.rows.length}`.
 */

import { Chart, DictTable, FieldItem } from '../components/ComponentType';
import { extractFieldsFromEncodingMap } from './utils';

export interface DisplayRowsEntry {
    rows: any[];
    totalCount: number;
}

export const displayRowsCache = new Map<string, DisplayRowsEntry>();

/**
 * Charts drawn as a summary of their rows (boxes, curves, binned counts): their
 * marks do not multiply with the rows, so they read more of them and their
 * statistics come from the whole table rather than a sample.
 */
const SUMMARY_CHARTS = new Set([
    'Boxplot', 'Histogram', 'Density Plot', 'ECDF Plot', 'Violin Plot', 'Ridgeline Plot', 'Density Contour',
]);
const SUMMARY_ROW_FACTOR = 5;

/** How many rows a chart is drawn from, at most, given the server's display-row limit. */
export function displayRowBudget(chartType: string, maxDisplayRows: number): number {
    return SUMMARY_CHARTS.has(chartType) ? maxDisplayRows * SUMMARY_ROW_FACTOR : maxDisplayRows;
}

/** The cache key without the table's content: which table, fields and row budget the rows were drawn for. */
export function displayRowsBaseKey(
    table: DictTable,
    chart: Chart,
    conceptShelfItems: FieldItem[],
): string {
    const { aggregateFields, groupByFields } = extractFieldsFromEncodingMap(
        chart.encodingMap, conceptShelfItems,
    );
    const sortedFields = [
        ...aggregateFields.map(f => `${f[0]}_${f[1]}`),
        ...groupByFields,
    ].sort();
    const budget = SUMMARY_CHARTS.has(chart.chartType) ? '-summary' : '';
    return `${table.id}-${sortedFields.join('_')}${budget}`;
}

/** Build the cache key the canvas uses for a given table + chart. */
export function computeDisplayRowsCacheKey(
    table: DictTable,
    chart: Chart,
    conceptShelfItems: FieldItem[],
): string {
    const contentSuffix = table.contentHash
        ? `-${table.contentHash.slice(0, 8)}`
        : `-${table.rows.length}`;
    return `${displayRowsBaseKey(table, chart, conceptShelfItems)}${contentSuffix}`;
}
