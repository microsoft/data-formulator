// Copyright (c) Microsoft Corporation.
// Licensed under the MIT License.

/**
 * Typed access to what the sandbox host provides: the `DF` bridge (installed by
 * dfAppRuntime.js before this runtime loads) and the app config.
 */

import type { FieldSemanticsInfo } from '../../../components/ComponentType';

export type Row = Record<string, any>;

export interface QueryOptions {
    columns?: string[];
    aggregates?: { op: 'count' | 'sum' | 'avg' | 'min' | 'max'; field?: string }[];
    filters?: Record<string, unknown>[];
    search?: string;
    orderBy?: string | string[] | { field: string; descending?: boolean }[];
    descending?: boolean;
    limit?: number;
    offset?: number;
    /** The app's linked selection as filters (design-docs/81), applied to the columns the table has. */
    selection?: Record<string, unknown>[];
}

/** What a query returns: its rows, and the selection's fields its tables do not have. */
export interface BridgeResult {
    rows: Row[];
    totalRowCount: number;
    truncated?: boolean;
    unlinked?: string[];
    /** SQL only: output columns a filter narrows the same after the query as before it (design-docs/81). */
    filterable?: string[];
}

/** A live connected-source query, in the data-loading shape (see data_operations/models.py LoadQuery). */
export interface SourceQuery {
    filters?: { column: string; op: string; value?: unknown }[];
    columns?: string[];
    group_by?: string[];
    aggregates?: { op: 'count' | 'count_distinct' | 'sum' | 'avg' | 'min' | 'max'; column?: string; as: string }[];
    order_by?: { column: string; dir?: 'asc' | 'desc' }[];
    limit?: number;
    native?: { language: string; text: string };
}

export interface DfFormat {
    number(value: unknown, digits?: number): string;
    compact(value: unknown, digits?: number): string;
    percent(value: unknown, digits?: number): string;
    delta(value: unknown, digits?: number): string;
    date(value: unknown, options?: Intl.DateTimeFormatOptions): string;
}

export interface DfBridge {
    ready: Promise<void>;
    manifest: { version: number; title: string; tables: string[]; sources?: string[] };
    theme: { palette: string[]; primary: string; [key: string]: unknown };
    query(table: string, options?: QueryOptions): Promise<BridgeResult>;
    sql(sql: string, params?: unknown[], options?: { limit?: number; selection?: Record<string, unknown>[] }): Promise<BridgeResult>;
    sourceQuery(source: string, query?: SourceQuery, options?: { limit?: number }): Promise<{ rows: Row[]; totalRowCount: number; truncated: boolean }>;
    chart(target: Element, spec: Record<string, unknown>): Promise<{ finalize(): void }>;
    sparkline(target: Element, rows: Row[], options: { x: string; y: string; color?: string; height?: number }): Promise<{ finalize(): void }>;
    format: DfFormat;
    /** `fatal`: the app cannot render at all (it failed to start or crashed). */
    reportError(message: unknown, fatal?: boolean): void;
}

export interface ReactAppConfig {
    paletteKey?: string;
    /** The host's look, which the app's MUI theme and DF tokens follow. */
    look?: import('../../look').Look;
    /** Field annotations of declared tables, keyed by table then field. */
    semantics?: Record<string, Record<string, FieldSemanticsInfo>>;
    /** The user's saved chart themes (Flint ThemeSpecs), by id: usable wherever a preset id is. */
    themes?: Record<string, Record<string, unknown>>;
    /** The session's category colours (categoryColors.ts), so values keep the colours they have on the canvas. */
    categoryColors?: import('../../categoryColors').SessionCategoryColors;
    /** The session's charts on the declared tables, by id, as in `session://charts/<id>`. */
    charts?: Record<string, import('./chart').ChartSpec>;
    /** The app's density unless it sets its own with `<AppTheme density>`: compact by default. */
    density?: import('./density').Density;
}

export const bridge = (): DfBridge => {
    const df = (window as unknown as { DF?: DfBridge }).DF;
    if (!df) throw new Error('The DF bridge is not available.');
    return df;
};

/** Report an error to the host; never throws (reporting must not cause a second error). */
export const reportError = (message: unknown, fatal = false) => {
    try { (window as unknown as { DF?: DfBridge }).DF?.reportError(message, fatal); } catch { /* the host is gone */ }
};

export const appConfig = (): ReactAppConfig =>
    ((window as unknown as { __DF_APP_CONFIG__?: ReactAppConfig }).__DF_APP_CONFIG__) ?? {};

export const errorMessage = (error: unknown) =>
    error instanceof Error ? error.message : typeof error === 'string' ? error : 'Something went wrong';
