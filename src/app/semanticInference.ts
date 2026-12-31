// Copyright (c) Microsoft Corporation.
// Licensed under the MIT License.

/**
 * The queue of background semantic inference (one model call per table).
 *
 * Many tables can arrive at once: opening a session brings in every scheduled run it gathered. Sent all together,
 * their requests take the browser's few connections and the model's rate limit. So a few run at a time, the table
 * on screen first, a rate limit pauses the queue, and nothing starts while a session is still opening.
 *
 * What is left to do is read from the session itself (`TableSemanticsInfo.inferred`), so tables that were never
 * covered, because the session was left or the model was busy, are picked up when it is next open.
 */

import { useEffect } from 'react';
import { useDispatch, useSelector } from 'react-redux';
import type { ThunkDispatch, UnknownAction } from '@reduxjs/toolkit';
import type { DictTable, FieldSemanticsInfo, TableSemanticsInfo } from '../components/ComponentType';
import { DataFormulatorState, dfActions, dfSelectors, fetchFieldSemanticType, RETRYABLE_INFERENCE_ERROR } from './dfSlice';

type Dispatch = ThunkDispatch<DataFormulatorState, unknown, UnknownAction>;
type GetState = () => DataFormulatorState;

export const MAX_CONCURRENT_INFERENCES = 2;
const MAX_ATTEMPTS = 5;
const FIRST_RETRY_MS = 5_000;
const LONGEST_RETRY_MS = 60_000;

interface Job {
    table: DictTable;
    workspaceId: string | undefined;
    /** Take the semantics of an already covered table with the same columns instead of asking the model. */
    reuse: boolean;
    attempts: number;
}

const waiting = new Map<string, Job>();
const running = new Map<string, { job: Job; abort: () => void }>();
/** Rate-limited until then (epoch ms); `backoff` grows with each limit hit in a row. */
let pausedUntil = 0;
let backoff = FIRST_RETRY_MS;
let wakeUp: ReturnType<typeof setTimeout> | undefined;

/** Tables with the same column names and types. */
const schemaKey = (table: DictTable) =>
    JSON.stringify(table.names.map(name => [name, table.metadata[name]?.type ?? '']).sort());

/** Whether inference has covered a table. Sessions saved before `inferred` was recorded show it by fields nobody authored. */
export const isInferred = (info: TableSemanticsInfo | undefined): boolean =>
    !!info && (info.inferred ?? Object.values(info.fields).some(({ authored, ...field }) =>
        Object.keys(field).some(key => key !== 'displayName' && !(authored && key in authored))));

/** What holds for any table with these columns; orders and ranges depend on the values, so each table goes without. */
const reusableFields = (fields: Record<string, FieldSemanticsInfo>): Record<string, FieldSemanticsInfo> =>
    Object.fromEntries(Object.entries(fields).filter(([, field]) => field.semanticType).map(([name, { semanticType, unit }]) =>
        [name, { semanticType, ...(unit ? { unit } : {}) }]));

const tableOnScreen = (state: DataFormulatorState): string | undefined => {
    const target = dfSelectors.selectCanvasTarget(state);
    if (target?.type === 'table') return target.tableId;
    return target?.type === 'chart' ? dfSelectors.getAllCharts(state).find(chart => chart.id === target.chartId)?.tableRef : undefined;
};

function dropOtherSessions(workspaceId: string | undefined) {
    for (const [id, job] of waiting) if (job.workspaceId !== workspaceId) waiting.delete(id);
    for (const [id, { job, abort }] of running) {
        if (job.workspaceId === workspaceId) continue;
        running.delete(id);
        abort();
    }
}

/** Give waiting tables the semantics of a covered table with the same columns. */
function applyReuse(dispatch: Dispatch, getState: GetState) {
    const candidates = [...waiting.values()].filter(job => job.reuse);
    if (!candidates.length) return;
    const state = getState();
    const semantics = new Map(state.tableSemantics.map(info => [info.tableId, info]));
    const known = new Map<string, TableSemanticsInfo>();
    for (const table of dfSelectors.getAllTables(state)) {
        const info = semantics.get(table.id);
        if (info && isInferred(info) && !waiting.has(table.id) && !running.has(table.id)) known.set(schemaKey(table), info);
    }
    const reused = candidates.flatMap(({ table }) => {
        const info = known.get(schemaKey(table));
        return info ? [{ tableId: table.id, fields: reusableFields(info.fields) }] : [];
    });
    if (!reused.length) return;
    reused.forEach(({ tableId }) => waiting.delete(tableId));
    dispatch(dfActions.applyReusedFieldSemantics(reused));
}

function nextJob(state: DataFormulatorState): [string, Job] | undefined {
    // A table whose columns are being inferred right now waits for that answer.
    const schemas = new Set([...running.values()].map(({ job }) => schemaKey(job.table)));
    const ready = [...waiting].filter(([, job]) => !job.reuse || !schemas.has(schemaKey(job.table)));
    const onScreen = ready.length > 1 ? tableOnScreen(state) : undefined;
    return ready.find(([id]) => id === onScreen) ?? ready[0];
}

const pump = () => (dispatch: Dispatch, getState: GetState): void => {
    dropOtherSessions(getState().activeWorkspace?.id);
    if (!waiting.size || getState().sessionLoading) return;
    applyReuse(dispatch, getState);
    const delay = pausedUntil - Date.now();
    if (delay > 0) {
        clearTimeout(wakeUp);
        wakeUp = setTimeout(() => dispatch(pump()), delay);
        return;
    }
    while (running.size < MAX_CONCURRENT_INFERENCES) {
        const next = nextJob(getState());
        if (!next) return;
        const [id, job] = next;
        waiting.delete(id);
        void run(id, job, dispatch, getState);
    }
};

async function run(id: string, job: Job, dispatch: Dispatch, getState: GetState) {
    const request = dispatch(fetchFieldSemanticType(job.table));
    const entry = { job, abort: () => request.abort() };
    running.set(id, entry);
    const action = await request;
    // Superseded by newer data for the table, or its session was left.
    if (running.get(id) !== entry) return;
    running.delete(id);
    if (fetchFieldSemanticType.fulfilled.match(action)) {
        backoff = FIRST_RETRY_MS;
    } else if (action.error.code === RETRYABLE_INFERENCE_ERROR && job.attempts + 1 < MAX_ATTEMPTS) {
        waiting.set(id, { ...job, attempts: job.attempts + 1 });
        // Requests that fail together count as one: only the first of them extends the pause.
        if (Date.now() >= pausedUntil) {
            pausedUntil = Date.now() + backoff;
            backoff = Math.min(backoff * 2, LONGEST_RETRY_MS);
        }
    } else {
        console.warn(`Could not infer field semantic types for ${id}:`, action.error.message);
        const value = 'Failed to infer field semantic types';
        if (!getState().messages.some(message => message.value === value)) {
            dispatch(dfActions.addMessages({ timestamp: Date.now(), type: 'warning', component: 'semantic type', value }));
        }
    }
    dispatch(pump());
}

/**
 * Infer a table's semantic types in the background. A table asked for again (its data changed) is inferred once, from
 * the latest data. `reuse` suits tables brought in many at a time, whose columns often repeat (hourly runs of a workflow).
 */
export const inferFieldSemantics = (table: DictTable, { reuse = false }: { reuse?: boolean } = {}) =>
    (dispatch: Dispatch, getState: GetState): void => {
        const stale = running.get(table.id);
        running.delete(table.id);
        stale?.abort();
        waiting.set(table.id, { table, workspaceId: getState().activeWorkspace?.id, reuse, attempts: 0 });
        dispatch(pump());
    };

/** Queue the open session's tables that inference has not covered. */
export const resumeFieldSemantics = () => (dispatch: Dispatch, getState: GetState): void => {
    const state = getState();
    const workspace = state.activeWorkspace;
    // A read-only session cannot keep the answers, so opening it again would ask again.
    if (workspace && !workspace.readOnly && !state.sessionLoading && dfSelectors.getActiveModel(state)) {
        const covered = new Set(state.tableSemantics.filter(isInferred).map(info => info.tableId));
        for (const table of dfSelectors.getAllTables(state)) {
            if (covered.has(table.id) || !table.names.length || waiting.has(table.id) || running.has(table.id)) continue;
            waiting.set(table.id, { table, workspaceId: workspace.id, reuse: true, attempts: 0 });
        }
    }
    dispatch(pump());
};

/** Keep the queue with the open session: stop work for one that was left, pick up what the opened one lacks. */
export function useFieldSemanticsQueue() {
    const dispatch = useDispatch<Dispatch>();
    const workspaceId = useSelector((state: DataFormulatorState) => state.activeWorkspace?.id);
    const readOnly = useSelector((state: DataFormulatorState) => !!state.activeWorkspace?.readOnly);
    const sessionLoading = useSelector((state: DataFormulatorState) => state.sessionLoading);
    const hasModel = useSelector((state: DataFormulatorState) => !!dfSelectors.getActiveModel(state));
    useEffect(() => { dispatch(resumeFieldSemantics()); }, [workspaceId, readOnly, sessionLoading, hasModel, dispatch]);
}
