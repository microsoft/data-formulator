// Copyright (c) Microsoft Corporation.
// Licensed under the MIT License.

import _, {  } from "lodash";
import { chartLookConfig, chartThemeSpec } from './savedThemes';
import { CHART_COLOR_CHANNELS, vegaSchemeName } from './categoryColors';
import { useEffect, useRef } from "react";
import ts from "typescript";
import { Channel, Chart, EncodingItem, EncodingMap, FieldItem, FieldSemanticsInfo, Trigger } from "../components/ComponentType";
import { DictTable } from "../components/ComponentType";
import { Type } from "../data/types";
import * as d3 from 'd3';

import { assembleVegaLite, type ChartEncoding, type AssembleOptions } from "flint-chart";
import { mergeableLayerSorts, resolveColumnSorts } from "./chartSort";
import { choroplethRegion } from "./chartMaps";
import { getBrowserId } from './identity';
import { SPACE_HEADER, SPACE_ID } from './space';

export function getUrls() {
    return {
        APP_CONFIG: `/api/app-config`,
        UPDATE_CHECK: `/api/update-check`,
        SHARES: `/api/shares`,
        AUTH_INFO_PREFIX: `/api/.auth/`,

        // these functions involves ai agents
        LIST_GLOBAL_MODELS: `/api/agent/list-global-models`,
        CHECK_AVAILABLE_MODELS: `/api/agent/check-available-models`,
        TEST_MODEL: `/api/agent/test-model`,

        SORT_DATA_URL: `/api/agent/sort-data`,
        SCRATCH_UPLOAD_URL: `/api/agent/workspace/scratch/upload`,
        SCRATCH_BASE_URL: `/api/agent/workspace/scratch`,
        
        CODE_EXPL_URL: `/api/agent/code-expl`,
        SERVER_PROCESS_DATA_ON_LOAD: `/api/agent/process-data-on-load`,

        ANALYST_STREAMING: `/api/agent/analyst-streaming`,

        // these functions involves database
        UPLOAD_DB_FILE: `/api/tables/upload-db-file`,
        DOWNLOAD_DB_FILE: `/api/tables/download-db-file`,
        RESET_DB_FILE: `/api/tables/reset-db-file`,

        LIST_TABLES: `/api/tables/list-tables`,
        TABLE_DATA: `/api/tables/get-table`,
        CREATE_TABLE: `/api/tables/create-table`,
        PARSE_FILE: `/api/tables/parse-file`,
        DELETE_TABLE: `/api/tables/delete-table`,
        GET_COLUMN_STATS: `/api/tables/analyze`,
        SAMPLE_TABLE: `/api/tables/sample-table`,
        APP_SQL: `/api/apps/sql`,
        APP_SOURCE_QUERY: `/api/apps/source-query`,
        SYNC_TABLE_DATA: `/api/tables/sync-table-data`,
        EXPORT_TABLE_CSV: `/api/tables/export-table-csv`,

        // Starter exploration questions (generated on data load)
        DERIVE_STARTER_QUESTIONS: `/api/agent/derive-starter-questions`,

        // Workspace display name (auto-naming)
        WORKSPACE_NAME: `/api/agent/workspace-name`,


        // Refresh data endpoint
        REFRESH_DERIVED_DATA: `/api/agent/refresh-derived-data`,

        // Server logs (local mode only)
        LOGS_INFO: `/api/logs/info`,
        LOGS_TAIL: `/api/logs/tail`,
        LOGS_DOWNLOAD: `/api/logs/download`,
        MODEL_ENDPOINTS: `/api/model-endpoints`,

        // Session management
        SESSION_SAVE: `/api/sessions/save`,
        SESSION_LIST: `/api/sessions/list`,
        SESSION_LOAD: `/api/sessions/load`,
        SESSION_DELETE: `/api/sessions/delete`,
        SESSION_EXPORT: `/api/sessions/export`,
        SESSION_IMPORT: `/api/sessions/import`,
        SESSION_UPDATE_META: `/api/sessions/update-meta`,
        SESSION_WORMHOLE_SEND: `/api/sessions/wormhole/send`,
        SESSION_WORMHOLE_RECEIVE: `/api/sessions/wormhole/receive`,
        SESSION_WORMHOLE_TRANSFERS: `/api/sessions/wormhole/transfers`,
        SESSION_WORMHOLE_CANCEL: `/api/sessions/wormhole/cancel`,
        SESSION_WORMHOLE_DISMISS: `/api/sessions/wormhole/dismiss`,

        // Workspace
        OPEN_WORKSPACE: `/api/tables/open-workspace`,
    };
}

/**
 * Structured reference to a table in an external data source.
 * - `id`:   opaque identifier the backend loader needs (e.g. numeric dataset_id for Superset,
 *           "schema.table" for a SQL database).
 * - `name`: human-readable label used for display and workspace file naming.
 */
export interface SourceTableRef {
    id: string;
    name: string;
}

/**
 * Static API URLs for connector actions.
 * All action routes accept `connector_id` in the JSON body.
 */
export const CONNECTOR_ACTION_URLS = {
    DISCOVER_OPTIONS: '/api/data-loaders/discover-options',
    CONNECT: '/api/connectors/connect',
    DISCONNECT: '/api/connectors/disconnect',
    GET_STATUS: '/api/connectors/get-status',
    GET_CATALOG: '/api/connectors/get-catalog',
    GET_CATALOG_TREE: '/api/connectors/get-catalog-tree',
    GET_CATALOG_PROGRESS: '/api/connectors/get-catalog-progress',
    SEARCH_CATALOG: '/api/connectors/search-catalog',
    SYNC_CATALOG_METADATA: '/api/connectors/sync-catalog-metadata',
    GET_CACHED_CATALOG_TREE: '/api/connectors/get-cached-catalog-tree',
    IMPORT_DATA: '/api/connectors/import-data',
    IMPORT_FILE: '/api/connectors/import-file',
    REFRESH_DATA: '/api/connectors/refresh-data',
    PREVIEW_DATA: '/api/connectors/preview-data',
    IMPORT_GROUP: '/api/connectors/import-group',
    COLUMN_VALUES: '/api/connectors/column-values',
} as const;

export async function fetchConnectorCatalog<T = any>(
    connectorId: string,
    options: { signal?: AbortSignal; onProgress?: (message: string) => void; refresh?: boolean } = {},
): Promise<{ data: T }> {
    const { apiRequest } = await import('./apiClient');
    const deadline = Date.now() + 5 * 60_000;
    let poll = false;
    let failures = 0;
    while (!options.signal?.aborted && Date.now() < deadline) {
        const controller = new AbortController();
        const abort = () => controller.abort();
        options.signal?.addEventListener('abort', abort, { once: true });
        const timeout = setTimeout(abort, 10_000);
        try {
            const result = await apiRequest<any>(CONNECTOR_ACTION_URLS.GET_CATALOG_TREE, {
                method: 'POST', headers: { 'Content-Type': 'application/json' },
                body: JSON.stringify({ connector_id: connectorId, background: true, poll, retry: !poll, refresh: !poll && options.refresh }),
                signal: controller.signal,
            });
            failures = 0;
            const discovery = result.data.discovery;
            if (!discovery || discovery.status === 'complete') return result;
            if (discovery.status !== 'running') {
                throw new Error(discovery.message || 'Discovery incomplete. The connection is preserved; retry discovery.');
            }
            options.onProgress?.(discovery.message || 'Discovering tables and files...');
        } catch (error: any) {
            if (options.signal?.aborted) throw new DOMException('Cancelled', 'AbortError');
            const transient = error?.name === 'AbortError' || error instanceof TypeError
                || [408, 429, 502, 503, 504].includes(error?.httpStatus);
            if (!transient || ++failures > 3) throw error;
            options.onProgress?.('Discovery is continuing. Reconnecting to check progress...');
        } finally {
            clearTimeout(timeout);
            options.signal?.removeEventListener('abort', abort);
        }
        poll = true;
        await new Promise<void>((resolve) => {
            const finish = () => {
                clearTimeout(timer);
                options.signal?.removeEventListener('abort', finish);
                resolve();
            };
            const timer = setTimeout(finish, 1000 * 2 ** failures);
            options.signal?.addEventListener('abort', finish, { once: true });
            if (options.signal?.aborted) finish();
        });
    }
    if (options.signal?.aborted) throw new DOMException('Cancelled', 'AbortError');
    throw new Error('Discovery is taking longer than expected. The connection is preserved; retry to check progress.');
}

/** Global connector management URLs. */
export const CONNECTOR_URLS = {
    DATA_LOADERS: '/api/data-loaders',
    LIST: '/api/connectors',
    CREATE: '/api/connectors',
    UPDATE: (id: string) => `/api/connectors/${id}`,
    DELETE: (id: string) => `/api/connectors/${id}`,
} as const;

// The store the page renders with, registered by index.tsx. Request code reads the session and identity from it
// rather than importing the store module, which in a dev tab can resolve to a second copy after hot reloads
// (with its own, stale state) and so send requests to another session.
let pageStore: { getState: () => any } | null = null;

export function setPageStore(store: { getState: () => any }): void {
    pageStore = store;
}

/** The page's store (see `setPageStore`), or the store module's when none is registered (tests, scripts). */
export async function currentStore(): Promise<{ getState: () => any }> {
    return pageStore ?? (await import('./store')).store;
}

/**
 * Get the current namespaced identity from the Redux store, or fall back to browser ID.
 * Returns identity in "type:id" format (e.g., "user:alice@example.com" or "browser:550e8400-...")
 * 
 * This namespaced format ensures the backend can distinguish between authenticated users
 * and anonymous browser sessions, preventing identity spoofing attacks.
 */
async function getCurrentNamespacedIdentity(): Promise<string> {
    try {
        const state = (await currentStore()).getState();
        if (state.identity?.id && state.identity?.type) {
            return `${state.identity.type}:${state.identity.id}`;
        }
    } catch (e) {
        // Store not available
    }
    // Fall back to browser ID from localStorage
    return `browser:${getBrowserId()}`;
}

// getAccessToken / getUserManager are imported lazily to avoid circular deps
// and to keep the module working when oidc-client-ts is not bundled.

/**
 * Get the active workspace ID from the Redux store.
 * Returns null if no workspace is active.
 */
async function getActiveWorkspaceId(): Promise<string | null> {
    try {
        const state = (await currentStore()).getState();
        return state?.activeWorkspace?.id ?? null;
    } catch {
        return null;
    }
}

/**
 * Build a request with identity / auth / workspace headers, then execute a
 * single `fetch`. This is the inner workhorse
 * called by {@link fetchWithIdentity} (which wraps it with 401 retry).
 */
async function _doFetch(
    url: string | URL,
    options: RequestInit = {}
): Promise<Response> {
    const urlString = typeof url === 'string' ? url : url.toString();

    if (urlString.startsWith('/api/')) {
        const headers = new Headers(options.headers);

        const namespacedIdentity = await getCurrentNamespacedIdentity();
        headers.set('X-Identity-Id', namespacedIdentity);

        const workspaceId = await getActiveWorkspaceId();
        if (workspaceId && !headers.has('X-Workspace-Id')) {
            headers.set('X-Workspace-Id', workspaceId);
        }

        headers.set('Accept-Language', getAgentLanguage());

        if (SPACE_ID) headers.set(SPACE_HEADER, SPACE_ID);

        // Attach OIDC Bearer token when available (frontend mode only).
        // In backend mode the session cookie handles auth — no Bearer needed.
        try {
            const { getAccessToken, isBackendAuth } = await import('./oidcConfig');
            const backend = await isBackendAuth();
            if (!backend) {
                const accessToken = await getAccessToken();
                if (accessToken) {
                    headers.set('Authorization', `Bearer ${accessToken}`);
                }
            }
        } catch {
            // oidc-client-ts not available — anonymous mode
        }

        options = { ...options, headers };

        const loggedHeaders = Object.fromEntries(headers.entries());
        if (loggedHeaders.authorization) loggedHeaders.authorization = '[redacted]';
        console.log('[fetchWithIdentity] %s %s with headers:', options.method || 'GET', urlString, loggedHeaders);

    }

    return fetch(url, options);
}

/**
 * Enhanced fetch wrapper that automatically adds identity and auth headers
 * for API requests.
 *
 * Security model:
 * - `X-Identity-Id`: Namespaced identity (`"type:id"` format) for all requests
 * - `Authorization: Bearer <token>`: OIDC access-token when available
 *
 * On a 401 response the function attempts a silent OIDC token refresh and
 * retries the request exactly once.  If the retry also fails (or OIDC is not
 * active) the original 401 response is returned.
 *
 * Use this instead of native `fetch()` for all `/api/` calls.
 */
export async function fetchWithIdentity(
    url: string | URL,
    options: RequestInit = {}
): Promise<Response> {
    const resp = await _doFetch(url, options);

    if (resp.status === 401) {
        try {
            const { getUserManager } = await import('./oidcConfig');
            const mgr = await getUserManager();
            if (mgr) {
                await mgr.signinSilent();
                return _doFetch(url, options);
            }
        } catch {
            // Silent renew failed or OIDC not available — return original 401
        }
    }

    return resp;
}

import i18n from '../i18n';

/**
 * Returns the current UI language code (e.g. "zh", "en") for use in agent API requests.
 */
export function getAgentLanguage(): string {
    return i18n.language.split('-')[0];
}

/**
 * Translate a backend message using an optional ``message_code`` / ``content_code``.
 *
 * The backend sends English text as the default value plus a code that maps
 * to a key under ``messages.agent.*`` in the i18n locale files.  If no code
 * is provided or no translation exists, the original English text is returned.
 *
 * @example
 *   translateBackend(event.message, event.message_code, event.message_params)
 *   translateBackend(result.content, result.content_code)
 */
export function translateBackend(
    fallback: string,
    code?: string,
    params?: Record<string, unknown>,
): string {
    if (!code) return fallback;
    const key = `messages.${code}`;
    const translated = i18n.t(key, { ...params, defaultValue: fallback });
    return translated;
}

/**
 * Translate a list of backend option labels using parallel code arrays.
 */
export function translateBackendOptions(
    options: string[],
    codes?: string[],
): string[] {
    if (!codes || codes.length === 0) return options;
    return options.map((opt, i) =>
        codes[i] ? translateBackend(opt, codes[i]) : opt,
    );
}

import * as vm from 'vm-browserify';

export function usePrevious<T>(value: T): T | undefined {
    const ref = useRef<T>();
    useEffect(() => {
        ref.current = value;
    });
    return ref.current;
}

/**
 * Simple hash function (djb2 algorithm) for creating content fingerprints
 * @param str - The string to hash
 * @returns A hexadecimal hash string
 */
function djb2Hash(str: string): string {
    let hash = 5381;
    for (let i = 0; i < str.length; i++) {
        hash = ((hash << 5) + hash) + str.charCodeAt(i);
        hash = hash & hash; // Convert to 32-bit integer
    }
    return (hash >>> 0).toString(16); // Convert to unsigned and then to hex
}

/**
 * Computes a content hash for table data to detect changes.
 * Uses a sampling strategy for efficiency with large datasets:
 * - Always includes column names and row count
 * - Samples first 50, last 50, and 50 evenly distributed rows from the middle
 * - This catches most data changes while remaining efficient
 * 
 * @param rows - The table rows to hash
 * @param names - Optional column names (for additional fingerprinting)
 * @returns A hash string representing the content
 */
export function computeContentHash(rows: any[], names?: string[]): string {
    const parts: string[] = [];
    
    // Include column names if provided
    if (names && names.length > 0) {
        parts.push(`cols:${names.join(',')}`);
    }
    
    // Include row count
    const rowCount = rows.length;
    parts.push(`count:${rowCount}`);
    
    if (rowCount === 0) {
        return djb2Hash(parts.join('|'));
    }
    
    // Get column names from first row if not provided
    const columnNames = names || Object.keys(rows[0] || {});
    parts.push(`fields:${columnNames.join(',')}`);
    
    // Sampling strategy for efficiency
    const sampleSize = 50;
    const samplesToInclude: number[] = [];
    
    // Always include first N rows
    for (let i = 0; i < Math.min(sampleSize, rowCount); i++) {
        samplesToInclude.push(i);
    }
    
    // Include evenly distributed rows from the middle
    if (rowCount > sampleSize * 2) {
        const step = Math.floor((rowCount - sampleSize * 2) / sampleSize);
        if (step > 0) {
            for (let i = sampleSize; i < rowCount - sampleSize; i += step) {
                if (samplesToInclude.length < sampleSize * 2) {
                    samplesToInclude.push(i);
                }
            }
        }
    }
    
    // Always include last N rows
    for (let i = Math.max(rowCount - sampleSize, sampleSize); i < rowCount; i++) {
        if (!samplesToInclude.includes(i)) {
            samplesToInclude.push(i);
        }
    }
    
    // Sort indices for consistent ordering
    samplesToInclude.sort((a, b) => a - b);
    
    // Build content string from sampled rows
    const rowStrings: string[] = [];
    for (const idx of samplesToInclude) {
        const row = rows[idx];
        if (row) {
            // Create a deterministic string representation of the row
            const rowValues = columnNames.map(col => {
                const val = row[col];
                if (val === null) return 'null';
                if (val === undefined) return 'undefined';
                if (typeof val === 'object') return JSON.stringify(val);
                return String(val);
            });
            rowStrings.push(`${idx}:${rowValues.join(',')}`);
        }
    }
    
    parts.push(`rows:${rowStrings.join(';')}`);
    
    return djb2Hash(parts.join('|'));
}

export function runCodeOnInputListsInVM(
            code: string, 
            inputTupleList: any[][], 
            mode: "faster" | "safer") : [any[], any][] {
    // inputList is a list of testInputs, each item can be an arg or a list of args (if the function takes more than one argument)
    "use strict";
    let ioPairs : [any[], any][] = inputTupleList.map(args => [args, undefined]);
    if (mode == "safer") {
        try {
            // slightly safer?
            if (code != "") {
                let jsCode = ts.transpile(code);
                //target = eval(jsCode)(s);
                
                //console.log(`let func = ${code}; func(arg)`)
                let context = { inputTupleList : inputTupleList, outputs: inputTupleList.map(args => undefined) };
                //console.log(`let func = ${jsCode}; let outputs = inputList.map(arg => func(arg));`);
                vm.runInNewContext(`let func = ${jsCode}; outputs = inputTupleList.map(args => func(...args));`, context);
                ioPairs = inputTupleList.map((args, i) => [args, context.outputs[i]]);
                return ioPairs;
            }
        } catch(err) {
            console.warn(err);
        }
    } else if (mode == "faster") {
        try {
            if (code != "") {
                let jsCode = ts.transpile(code);
                let func = eval(jsCode);
                ioPairs = inputTupleList.map(args => {
                    let target = undefined;
                    try {
                        // copy args to ensure correctness of mapping
                        target = func(...structuredClone(args))
                    } catch (err) {
                        console.warn(`execution err ${err}`)
                    }
                    return [args, target]
                });
                return ioPairs;
            }
        } catch (err) {            
            console.warn(err);
        }
    }

    return ioPairs;
}

export function extractFieldsFromEncodingMap(encodingMap: EncodingMap, allFields: FieldItem[]) {
    let aggregateFields: [string | undefined, string][] = []
    let groupByFields: string[] = []
    
    for (const [channel, encoding] of Object.entries(encodingMap)) {
        const field = encoding.fieldID ? _.find(allFields, (f) => f.id === encoding.fieldID) : undefined;
        if (encoding.aggregate) {
            aggregateFields.push([field?.name, encoding.aggregate]);
        } else {
            if (field) {
                groupByFields.push(field.name);
            }
        }
    }

    // Flint orders categories by an unmapped sortBy field; aggregation would drop that column.
    if (aggregateFields.length === 0) {
        for (const { sortBy } of Object.values(encodingMap)) {
            if (sortBy && !['x', 'y', 'color'].includes(sortBy) && !groupByFields.includes(sortBy)
                && allFields.some(field => field.name === sortBy)) groupByFields.push(sortBy);
        }
    }

    return { aggregateFields, groupByFields };
}



export function prepVisTable(table: any[], allFields: FieldItem[], encodingMap: EncodingMap) {
    let { aggregateFields, groupByFields } = extractFieldsFromEncodingMap(encodingMap, allFields);

    let processedTable = [...table];

    let result = processedTable;

    if (aggregateFields.length > 0) {
        // Step 2: Group by and aggregate
        let grouped = [];
        if (groupByFields.length > 0) {
            grouped = d3.flatGroup(processedTable, ...groupByFields.map(field => (d: any) => d[field]));
        } else {
            grouped = [["_default", processedTable]];
        }

        result = grouped.map(row => {
            // Last element is the array of grouped items, rest are group values

            const groupValues = row.slice(0, -1);
            const group = row[row.length - 1];
            
            return {
                // Add group by fields
                ...Object.fromEntries(groupByFields.map((field, i) => [field, groupValues[i]])),
                // Add aggregations
                ...(aggregateFields.some(([_, type]) => type === 'count') 
                    ? { _count: group.length } 
                    : {}),
                ...Object.fromEntries(
                    aggregateFields
                        .filter(([fieldName, aggType]) => aggType !== 'count' && fieldName)
                        .map(([fieldName, aggType]) => {
                            const values = group.map((r: any) => r[fieldName!]);
                            const suffix = `_${aggType}`;
                            const aggFunc = {
                                'sum': d3.sum,
                                'max': d3.max,
                                'min': d3.min,
                                'mean': d3.mean,
                                'median': d3.median,
                                'average': d3.mean,
                                'mode': d3.mode
                            }[aggType] as (values: any[]) => number | undefined;
                            return [fieldName + suffix, aggFunc ? aggFunc(values) : undefined];
                        })
                )
            };
        });
    }

    return result;
}

/** Key of the non-enumerable Flint input attached to an assembled spec (see assembleVegaChart). */
export const FLINT_INPUT = '__flintInput';

export interface Size { width: number; height: number }

/**
 * The box (`canvasSize`) an assembled spec was laid out for, exactly as passed
 * to Flint. Undefined for specs Flint did not assemble.
 */
export const chartCanvasBox = (spec: any): Size | undefined => {
    const box = spec?.[FLINT_INPUT]?.chart_spec?.canvasSize;
    return box && box.width > 0 && box.height > 0 ? { width: box.width, height: box.height } : undefined;
};

/**
 * Flint's host contract: a drawing is scaled into its box (contain), never up.
 * Flint keeps the result legible (≥ 70%), so a host never needs to clip.
 */
export const containScale = (drawn: Size, box: Size | undefined): number => {
    if (!box || drawn.width <= 0 || drawn.height <= 0) return 1;
    return Math.min(1, box.width / drawn.width, box.height / drawn.height);
};

/** The channels whose cut values a taller (or wider) chart can show, and the side it grows. */
const OVERFLOW_SIDE: Record<string, 'width' | 'height'> = { x: 'width', y: 'height', row: 'height', column: 'height', facet: 'height' };
/** The least room per row a grown chart gives a banded y axis, so each row's name reads clear of the next. */
const READABLE_ROW_STEP = 13;
/** The most a chart grows to keep its values, as a multiple of its base size; past it Flint marks what it leaves out. */
const MAX_OVERFLOW_GROWTH = 4;

/** How many of a channel's values Flint left out, from its overflow warning ("5 of 43 values in 'keyword' were omitted …"). */
const overflowCounts = (warning: any): { omitted: number; total: number } | undefined => {
    const match = /(\d+) of (\d+) values/.exec(typeof warning?.message === 'string' ? warning.message : '');
    return match ? { omitted: Number(match[1]), total: Number(match[2]) } : undefined;
};

/**
 * Assemble a chart, keeping its values readable. Flint lays a chart out for its box and leaves out the axis values or
 * panels that do not fit, or squeezes rows until their names collide; such a chart is laid out again with the length
 * it needs (the canvas scrolls), up to a limit past which Flint marks what it leaves out. A chart that fits keeps its box.
 */
function assembleRoomy(input: any): { spec: any; input: any } {
    let spec = assembleVegaLite(input);
    for (let attempt = 0; attempt < 2; attempt++) {
        const box = { ...input.chart_spec.canvasSize };
        const base = input.chart_spec.baseSize;
        for (const warning of spec._warnings ?? []) {
            const side = warning?.code === 'overflow' ? OVERFLOW_SIDE[warning.channel] : undefined;
            const counts = side && overflowCounts(warning);
            if (!side || !counts || counts.omitted <= 0 || counts.omitted >= counts.total) continue;
            const kept = counts.total - counts.omitted;
            box[side] = Math.max(box[side], Math.min(Math.round(box[side] * counts.total / kept), base[side] * MAX_OVERFLOW_GROWTH));
        }
        // Rows squeezed below a readable step (names running into each other) get the room for one: Flint widens
        // the step into it, never past the step it would choose with room to spare.
        const rowStep = spec.height?.step;
        if (typeof rowStep === 'number' && rowStep < READABLE_ROW_STEP) {
            box.height = Math.max(box.height, Math.min(Math.round(box.height * READABLE_ROW_STEP / rowStep), base.height * MAX_OVERFLOW_GROWTH));
        }
        if (box.width === input.chart_spec.canvasSize.width && box.height === input.chart_spec.canvasSize.height) break;
        input = { ...input, chart_spec: { ...input.chart_spec, canvasSize: box } };
        spec = assembleVegaLite(input);
    }
    return { spec, input };
}

export const assembleVegaChart = (
    chartType: string, 
    encodingMap: { [key in Channel]: EncodingItem; }, 
    conceptShelfItems: FieldItem[], 
    workingTable: any[],
    tableMetadata: {[key: string]: {type: Type, levels: any[], description?: string}},
    baseChartWidth: number = 100,
    baseChartHeight: number = 80,
    addTooltips: boolean = false,
    chartProperties?: Record<string, any>,
    scaleFactor: number = 1,
    maxStretchFactor?: number,
    assembleOptions?: AssembleOptions,
    fieldSemantics?: Record<string, FieldSemanticsInfo>,
    title?: string,
    subtitle?: string,
    themeId?: string,
    /** Colours bound to values of the colour (or group) field: the session's category colours. */
    valueColors?: Record<string, string>,
) => {

    // Convert app-level EncodingMap (fieldID-based) to library-level encodings (field-name-based)
    const encodings: Record<string, ChartEncoding> = {};
    for (const [channel, encoding] of Object.entries(encodingMap)) {
        const field = encoding.fieldID ? _.find(conceptShelfItems, (f) => f.id === encoding.fieldID) : undefined;
        encodings[channel] = {
            field: field?.name,
            type: encoding.dtype,
            aggregate: encoding.aggregate,
            sortOrder: encoding.sortOrder,
            sortBy: encoding.sortBy,
            // An unknown scheme name would keep Vega from drawing the chart at all.
            scheme: vegaSchemeName(encoding.scheme),
        };
    }

    // Flint rejects sort references it cannot resolve; an unusable sort hint must not block the chart.
    Object.assign(encodings, resolveColumnSorts(encodings, workingTable));
    const colorChannel = valueColors && Object.keys(valueColors).length
        ? CHART_COLOR_CHANNELS.find(channel => encodings[channel]?.field) : undefined;
    if (colorChannel) encodings[colorChannel] = { ...encodings[colorChannel], colors: valueColors };
    for (const encoding of Object.values(encodings)) {
        const sortBy = encoding.sortBy;
        if (sortBy === undefined) continue;
        if (sortBy === 'x' || sortBy === 'y' || sortBy === 'color') {
            if (!encodings[sortBy]?.field && encodings[sortBy]?.aggregate !== 'count') encoding.sortBy = undefined;
        } else {
            let values: unknown;
            try { values = JSON.parse(sortBy); } catch { values = undefined; }
            const valid = Array.isArray(values) ? values.filter(value => typeof value === 'string'
                || typeof value === 'boolean' || (typeof value === 'number' && Number.isFinite(value))) : [];
            encoding.sortBy = valid.length > 0 ? JSON.stringify(valid) : undefined;
        }
    }

    const semanticTypes: Record<string, string | any> = {};
    for (const [fieldName, info] of Object.entries(fieldSemantics ?? {})) {
        if (info.semanticType) {
            const { displayName: _displayName, authored: _authored, ...annotation } = info;
            semanticTypes[fieldName] = Object.keys(annotation).length === 1
                ? info.semanticType
                : annotation;
        }
    }

    const effectiveW = Math.round(baseChartWidth * scaleFactor);
    const effectiveH = Math.round(baseChartHeight * scaleFactor);

    // Flint sizing: `baseSize` is the target the chart aims for; `canvasSize`
    // (= base × stretch) is the box the chart is laid out for and scaled into.
    // The plot never stretches past it, but the title, keys and axes share the
    // box, so the drawing may come out a little larger: every host must
    // contain-scale it into this box (see `chartCanvasBox` / `containScale`).
    // DF's `maxStretchFactor` is the multiplier; fall back to 1.5 so the box is
    // always set explicitly rather than relying on flint's default.
    const stretch = maxStretchFactor ?? 1.5;

    const fieldDisplayNames: Record<string, string> = {};
    for (const [name, info] of Object.entries(fieldSemantics ?? {})) {
        if (info.displayName) fieldDisplayNames[name] = info.displayName;
    }

    const flintInput = {
        data: { values: workingTable },
        semantic_types: semanticTypes,
        chart_spec: {
            chartType,
            encodings,
            ...(title ? { title } : {}),
            ...(subtitle ? { subtitle } : {}),
            // DF's default chart width/height is the *target* size → flint `baseSize`.
            // The box is base × stretch (see `stretch` above), so charts render at
            // the configured size and only grow under pressure up to that box.
            baseSize: { width: effectiveW, height: effectiveH },
            canvasSize: {
                width: Math.round(effectiveW * stretch),
                height: Math.round(effectiveH * stretch),
            },
            chartProperties: (() => {
                const properties = choroplethRegion(chartType, encodings, workingTable, chartProperties);
                return properties ? structuredClone(properties) : undefined;
            })(),
        },
        options: {
            addTooltips,
            ...(maxStretchFactor != null ? { maxStretch: maxStretchFactor } : {}),
            ...assembleOptions,
        },
        ...(chartThemeSpec(themeId) ? { theme_spec: chartThemeSpec(themeId) } : {}),
        ...(Object.keys(fieldDisplayNames).length > 0 ? { field_display_names: fieldDisplayNames } : {}),
    };
    const assembled = assembleRoomy(flintInput);
    const spec = mergeableLayerSorts(assembled.spec);
    // Flint's default theme on a dark look: recolour text, grid and background only (see `chartLookConfig`).
    const lookConfig = chartLookConfig(themeId);
    if (lookConfig) {
        spec.config = spec.config ?? {};
        for (const [key, value] of Object.entries(lookConfig)) {
            spec.config[key] = value && typeof value === 'object' ? { ...(spec.config[key] ?? {}), ...value } : value;
        }
    }
    // The complete Flint input behind the chart, for copying; not part of the Vega-Lite spec.
    Object.defineProperty(spec, FLINT_INPUT, { value: assembled.input, enumerable: false });

    // Published flint-chart 0.4.1 ignores chart-level title/subtitle fields;
    // live Flint consumes them above and owns fitting. Keep this fallback until
    // the package release catches up with the live authoring contract.
    if (title && !spec.title) {
        spec.title = {
            text: title,
            ...(subtitle ? { subtitle } : {}),
            anchor: 'middle',
            fontWeight: 500,
            fontSize: 13,
            subtitleFontSize: 11,
            color: lookConfig?.title?.color ?? '#555',
            ...(lookConfig ? { subtitleColor: lookConfig.title.subtitleColor } : {}),
            offset: 12,
        };
    }

    return spec;
}

// resolveRecommendedChart & resolveChartFields remain in app layer (need generateFreshChart, Chart)
export { resolveRecommendedChart, resolveChartFields } from './chartRecommendation';

export let getTriggers = (leafTable: DictTable, tables: DictTable[]): Trigger[] => {
    // Recursively find the complete trigger chain from the source to leafTable.
    let triggers : Trigger[] = [];
    let t = leafTable;
    
    while(true) {
        // this is when we find an original table
        if (t.derive == undefined) {
            break;
        }

        let trigger = t.derive.trigger as Trigger;
        triggers = [trigger, ...triggers];
        let parentTable = tables.find(x => x.id == trigger.tableId);
        if (parentTable) {
            t = parentTable;
        } else {
            break;
        }
    }
    
    return triggers;
}

/**
 * Returns a hash code from a string
 * @param  {String} str The string to hash.
 * @return {Number}    A 32bit integer
 * @see http://werxltd.com/wp/2010/05/13/javascript-implementation-of-javas-string-hashcode-method/
 */
export function hashCode(str: string) {
    let hash = 0;
    for (let i = 0, len = str.length; i < len; i++) {
        let chr = str.charCodeAt(i);
        hash = (hash << 5) - hash + chr;
        hash |= 0; // Convert to 32bit integer
    }
    return hash;
}
