// Copyright (c) Microsoft Corporation.
// Licensed under the MIT License.

/**
 * Unified workspace service — single API for all workspace operations.
 *
 * Components call these functions without knowing which server-side workspace
 * manager is active. All backends expose the same API contract.
 */

import { CONNECTOR_ACTION_URLS, currentStore, fetchWithIdentity, getUrls } from './utils';
import { apiRequest, ApiRequestError, assertDownloadResponseOk } from './apiClient';
import { workspaceDB, TableIndexEntry } from './workspaceDB';
import { INPUT_TABLE_PREVIEW_ROW_LIMIT, replaceInputTablePreviews } from './inputTablePreviewCache';
import { migrateState } from './stateMigrations';
import { workspaceTableIdOf } from './tableResolution';
import type { InputTable, ExternalTableReference } from '../components/ComponentType';
import type { ServerConfig } from './dfSlice';

export interface ScheduledRunProvenance {
    scheduleId: string;
    /** The workflow's name (older runs: their schedule's). */
    scheduleName: string;
    /** The workflow file it ran (runs made since schedules are part of workflows). */
    workflow?: string;
    scheduledFor: string;
    forked?: boolean;
    /** Its workflow was deleted, so no workflow card lists it; session lists show it instead. */
    workflowGone?: boolean;
}

/** Whether a session belongs in session lists: not a scheduled run, which its workflow's card lists, unless that workflow is gone. */
export const listedAsSession = (session: { scheduled_run?: ScheduledRunProvenance }) => !session.scheduled_run || !!session.scheduled_run.workflowGone;

export function createExternalTableReference(reference: Omit<ExternalTableReference, 'id'>): ExternalTableReference {
    return { ...reference, id: `external:${encodeURIComponent(reference.connectorId)}:${encodeURIComponent(reference.tableKey)}` };
}

export function externalReferenceTitle(reference: ExternalTableReference): string {
    let title = reference.displayName || reference.sourceTable.name;
    if (title === reference.sourceTable.name) {
        try { title = new URL(title).pathname || title; } catch {}
        title = title.split(/[\\/]/).filter(Boolean).pop() || reference.sourceTable.name;
    }
    return title;
}

export function isLargeConnectorTable(metadata?: Record<string, any> | null,
    config?: Pick<ServerConfig, 'EXTERNAL_TABLE_MAX_ROWS' | 'EXTERNAL_TABLE_MAX_BYTES'>): boolean {
    return Number(metadata?.row_count) > (config?.EXTERNAL_TABLE_MAX_ROWS ?? 1_000_000)
        || ['original_size_bytes', 'size_bytes', 'file_size'].some(key =>
            Number(metadata?.[key]) > (config?.EXTERNAL_TABLE_MAX_BYTES ?? 512 * 1024 * 1024));
}

export function isSemanticConnectorTable(metadata?: Record<string, any> | null): boolean {
    return metadata?.query_model === 'semantic';
}

/** Semantic models and large tables are added as references; the agent queries them. */
export function loadsAsConnectorReference(metadata?: Record<string, any> | null,
    config?: Pick<ServerConfig, 'EXTERNAL_TABLE_MAX_ROWS' | 'EXTERNAL_TABLE_MAX_BYTES'>): boolean {
    return isSemanticConnectorTable(metadata) || isLargeConnectorTable(metadata, config);
}

export interface WorkspaceSummary {
    id: string;
    display_name: string;
    created_at: string | null;
    saved_at: string | null;
    table_count?: number | null;
    chart_count?: number | null;
    source_ids?: string[];
    read_only?: boolean;
    scheduled_run?: ScheduledRunProvenance;
    /** The space example the session was opened from (`activeWorkspace.exampleId`). */
    example_id?: string;
    starred?: boolean;
}

export interface WorkspaceFile {
    temporary?: boolean;
    display_name?: string;
    name: string;
    filename: string;
    created_at: string;
    content_hash: string;
    file_size: number;
    media_type: string | null;
}

export interface WorkspaceFilePreview {
    name: string;
    kind: 'text' | 'table';
    content: string;
    truncated: boolean;
    columns?: string[];
    rows?: Record<string, unknown>[];
    row_count?: number;
}

async function isEphemeralBackend(): Promise<boolean> {
    return (await currentStore()).getState().serverConfig?.WORKSPACE_BACKEND === 'ephemeral';
}

function createRecoveryState(state: Record<string, unknown>): Record<string, unknown> {
    const snapshot = JSON.parse(JSON.stringify(state)) as Record<string, any>;
    snapshot.derivedTables = Array.isArray(snapshot.derivedTables)
        ? snapshot.derivedTables.map((table: Record<string, unknown>) => ({ ...table, rows: [] }))
        : [];
    delete snapshot.tables;
    return snapshot;
}

function createTableIndex(state: Record<string, any>): TableIndexEntry[] {
    const inputs = Array.isArray(state.inputTables) ? state.inputTables : [];
    const derived = Array.isArray(state.derivedTables) ? state.derivedTables : [];
    return [
        ...inputs.map((table: any) => ({
            name: workspaceTableIdOf(table),
            rowCount: table.snapshot?.rowCount || 0,
            columns: (table.snapshot?.columns || []).map((column: any) => ({
                name: column.name,
                type: String(column.type || 'unknown'),
            })),
            contentHash: table.snapshot?.contentHash,
        })),
        ...derived.map((table: any) => ({
            name: table.virtual?.tableId || table.id,
            rowCount: table.virtual?.rowCount || table.rows?.length || 0,
            columns: (table.names || []).map((name: string) => ({
                name,
                type: String(table.metadata?.[name]?.type || 'unknown'),
            })),
            contentHash: table.contentHash,
        })),
    ];
}

// ── Workspace list change event ─────────────────────────────────────
// Fired after mutations (save, delete, rename, meta-update) so all
// list consumers can refresh without coupling to each other.

const WORKSPACE_LIST_CHANGED = 'df:workspace-list-changed';
const WORKSPACE_FILES_CHANGED = 'df:workspace-files-changed';

export function onWorkspaceListChanged(cb: () => void): () => void {
    window.addEventListener(WORKSPACE_LIST_CHANGED, cb);
    return () => window.removeEventListener(WORKSPACE_LIST_CHANGED, cb);
}

function _notifyListChanged(): void {
    window.dispatchEvent(new Event(WORKSPACE_LIST_CHANGED));
}

/** Tell session lists to refresh after a session was added outside this module (e.g. received by wormhole). */
export function notifyWorkspaceListChanged(): void {
    _notifyListChanged();
}

/** Listen for changes to the session's files; `added` are files known to exist already, before a re-list. */
export function onWorkspaceFilesChanged(cb: (added: WorkspaceFile[]) => void): () => void {
    const listener = (event: Event) => cb((event as CustomEvent<WorkspaceFile[] | undefined>).detail ?? []);
    window.addEventListener(WORKSPACE_FILES_CHANGED, listener);
    return () => window.removeEventListener(WORKSPACE_FILES_CHANGED, listener);
}

/**
 * Tell file lists the session's files changed. Pass the files a result just added, so lists show them at once:
 * right after a load the browser's few connections are busy with per-table requests, and a re-list can wait seconds.
 */
export function notifyWorkspaceFilesChanged(added: WorkspaceFile[] = []): void {
    window.dispatchEvent(new CustomEvent<WorkspaceFile[]>(WORKSPACE_FILES_CHANGED, { detail: added }));
}

type PreparedInputTablePreview = {
    table: InputTable;
    rows: Record<string, unknown>[];
};

let workspaceLoadGeneration = 0;

// The server's revision of each session's saved state that this tab's copy is based on: set by a load and by each
// save. A save sends it, and the server refuses one older than what it holds (another tab or window saved since).
// Kept out of the store on purpose: copies restored from browser storage never carry one, and recording it in state
// would itself trigger an auto-save.
const stateRevisions = new Map<string, number>();

/** The server refused a save: this copy of the session is older than the saved one. */
export class SessionConflictError extends Error {
    readonly name = 'SessionConflictError';
    constructor(readonly sessionId: string) {
        super('This session was saved from another tab or window since this copy was loaded.');
    }
}

export class WorkspaceLoadSupersededError extends Error {
    readonly name = 'WorkspaceLoadSupersededError';
}

function assertCurrentWorkspaceLoad(generation: number): void {
    if (generation !== workspaceLoadGeneration) {
        throw new WorkspaceLoadSupersededError('A newer workspace load has started');
    }
}

async function prepareInputTablePreviews(
    state: Record<string, any>,
    workspaceId: string,
    onProgress?: (done: number, total: number) => void,
): Promise<PreparedInputTablePreview[]> {
    const inputTables = (state.inputTables || []) as InputTable[];
    let done = 0;
    onProgress?.(done, inputTables.length);
    const previews = await Promise.all(inputTables.map(async table => {
        const workspaceTableId = workspaceTableIdOf(table);
        try {
            const { data } = await apiRequest<{ rows: Record<string, unknown>[] }>(getUrls().SAMPLE_TABLE, {
                method: 'POST',
                headers: {
                    'Content-Type': 'application/json',
                    'X-Workspace-Id': workspaceId,
                },
                body: JSON.stringify({ table: workspaceTableId, size: INPUT_TABLE_PREVIEW_ROW_LIMIT }),
            });
            return { table, rows: data.rows || [] };
        } catch (error) {
            console.warn(`Failed to hydrate preview for ${table.id}:`, error);
            return null;
        } finally {
            onProgress?.(++done, inputTables.length);
        }
    }));
    return previews.filter((preview): preview is PreparedInputTablePreview => preview !== null);
}

// ── Workspace CRUD ──────────────────────────────────────────────────────

/** List all workspaces (newest first). */
export async function listWorkspaces(): Promise<WorkspaceSummary[]> {
    const { data } = await apiRequest(getUrls().SESSION_LIST);
    const serverWorkspaces = (data.sessions ?? []) as WorkspaceSummary[];
    if (!await isEphemeralBackend()) return serverWorkspaces;

    const serverIds = new Set(serverWorkspaces.map(workspace => workspace.id));
    const recoveryWorkspaces = await workspaceDB.list();
    const expiredWorkspaces = recoveryWorkspaces
        .filter(workspace => !serverIds.has(workspace.id))
        .map(workspace => ({
            id: workspace.id,
            display_name: workspace.displayName,
            created_at: workspace.createdAt,
            saved_at: workspace.updatedAt,
            read_only: true,
        }));
    return [...serverWorkspaces, ...expiredWorkspaces]
        .sort((left, right) => (right.saved_at || '').localeCompare(left.saved_at || ''));
}

/** Load a workspace's saved state. Returns null if not found. A scheduled-run session's checkpoints come back as
 *  `workflowRuns`, oldest first (a session that continues earlier runs holds several; design-docs/79).
 *  `onProgress` hears, once the saved state is here, how many table previews are read and how many runs will follow. */
export async function loadWorkspace(id: string, onProgress?: (tables: { done: number; total: number }, runs: number) => void): Promise<{ state: Record<string, any>; displayName: string; readOnly: boolean; workflowRuns?: any[] } | null> {
    const generation = ++workspaceLoadGeneration;
    const ephemeral = await isEphemeralBackend();
    assertCurrentWorkspaceLoad(generation);
    try {
        const { data } = await apiRequest(getUrls().SESSION_LOAD, {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({ id }),
        });
        if (!data.state) return null;
        if (typeof data.revision === 'number') stateRevisions.set(id, data.revision);
        const state = migrateState(data.state);
        const workflowRuns: any[] = Array.isArray(data.workflow_runs) ? data.workflow_runs : data.workflow_run ? [data.workflow_run] : [];
        if (workflowRuns.length) {
            const workflowPanel = await import('../views/WorkflowPanel');
            for (const run of workflowRuns) {
                const turn = workflowPanel.workflowTextTurn(run, state.textTurns?.find((item: any) => item.workflow?.runId === run.id));
                const summaryId = `scheduled-summary-${run.id}`;
                state.textTurns = [...(state.textTurns || []).filter((item: any) => item.id !== summaryId && item.id !== turn.id), turn];
            }
            const latest = workflowRuns[workflowRuns.length - 1];
            if (latest.status !== 'completed' || !state.focusedId) {
                state.focusedId = { type: 'text', textId: `textTurn-workflow-${latest.id}` };
                state.viewMode = 'editor';
            }
        }
        const previews = await prepareInputTablePreviews(state, id, (done, total) => {
            if (generation === workspaceLoadGeneration) onProgress?.({ done, total }, workflowRuns.length);
        });
        assertCurrentWorkspaceLoad(generation);
        replaceInputTablePreviews(previews);
        const savedWs = state.activeWorkspace;
        const displayName = savedWs?.displayName || id;
        if (ephemeral) {
            await workspaceDB.save(id, displayName, createRecoveryState(state), createTableIndex(state));
        }
        return { state, displayName, readOnly: data.read_only === true || state.activeWorkspace?.readOnly === true,
            ...(workflowRuns.length ? { workflowRuns } : {}) };
    } catch (error) {
        if (error instanceof WorkspaceLoadSupersededError) throw error;
        assertCurrentWorkspaceLoad(generation);
        const unavailable = error instanceof ApiRequestError
            && ['WORKSPACE_EXPIRED', 'TABLE_NOT_FOUND'].includes(error.apiError.code);
        if (!ephemeral || !unavailable) throw error;
        const recovery = await workspaceDB.load(id);
        if (!recovery) return null;
        assertCurrentWorkspaceLoad(generation);
        replaceInputTablePreviews([]);
        return {
            state: createRecoveryState(migrateState(recovery.state)),
            displayName: recovery.displayName,
            readOnly: true,
        };
    }
}

/** Delete a workspace. */
export async function deleteWorkspace(id: string): Promise<void> {
    try {
        await apiRequest(getUrls().SESSION_DELETE, {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({ id }),
        });
    } catch (error) {
        const alreadyUnavailable = error instanceof ApiRequestError
            && ['WORKSPACE_EXPIRED', 'TABLE_NOT_FOUND'].includes(error.apiError.code);
        if (!await isEphemeralBackend() || !alreadyUnavailable) throw error;
    }
    if (await isEphemeralBackend()) await workspaceDB.delete(id);
    _notifyListChanged();
}

/** Update only the display name in workspace_meta.json (lightweight, no full state). */
export async function updateWorkspaceMeta(id: string, displayName: string): Promise<void> {
    await apiRequest(getUrls().SESSION_UPDATE_META, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ id, display_name: displayName }),
    });
    if (await isEphemeralBackend()) await workspaceDB.updateDisplayName(id, displayName);
    _notifyListChanged();
}

/** Star or unstar one of the user's sessions; starred sessions are listed first. */
export async function setWorkspaceStarred(id: string, starred: boolean): Promise<void> {
    await apiRequest(getUrls().SESSION_UPDATE_META, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ id, starred }),
    });
    _notifyListChanged();
}

// Saves from this tab go one at a time, so each is based on the revision the previous one returned.
let saveQueue: Promise<unknown> = Promise.resolve();

/** Save current workspace state (called by auto-save). Throws SessionConflictError when the server holds a newer copy. */
export async function saveWorkspaceState(state: Record<string, unknown>): Promise<void> {
    const fullState = (await currentStore()).getState();
    const ws = fullState.activeWorkspace;
    if (!ws || isWorkspaceReadOnly(ws)) return;

    const previous = saveQueue;
    let done!: () => void;
    saveQueue = new Promise<void>(resolve => { done = resolve; });
    try {
        await previous.catch(() => undefined);
        const baseRevision = stateRevisions.get(ws.id);
        let data: { revision?: number };
        try {
            ({ data } = await apiRequest<{ revision?: number }>(getUrls().SESSION_SAVE, {
                method: 'POST',
                headers: { 'Content-Type': 'application/json' },
                body: JSON.stringify({ id: ws.id, state, ...(baseRevision !== undefined ? { base_revision: baseRevision } : {}) }),
            }));
        } catch (error) {
            if (error instanceof ApiRequestError && error.apiError.code === 'SESSION_CONFLICT') throw new SessionConflictError(ws.id);
            throw error;
        }
        if (typeof data?.revision === 'number') stateRevisions.set(ws.id, data.revision);
    } finally {
        done();
    }
    if (fullState.serverConfig?.WORKSPACE_BACKEND === 'ephemeral') {
        await workspaceDB.save(
            ws.id,
            ws.displayName,
            createRecoveryState(state),
            createTableIndex(fullState),
        );
    }
    _notifyListChanged();
}

// ── Export / Import ─────────────────────────────────────────────────────

/** Export a workspace as a downloadable zip Blob. */
export async function exportWorkspace(id: string): Promise<Blob> {
    const { data } = await apiRequest<{ state: any }>(getUrls().SESSION_LOAD, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ id }),
    });
    if (!data.state) {
        throw new Error('Failed to load workspace for export');
    }
    const exportRes = await fetchWithIdentity(getUrls().SESSION_EXPORT, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ state: data.state, workspace_id: id }),
    });
    await assertDownloadResponseOk(exportRes, 'Export failed');
    return exportRes.blob();
}

/** Import a workspace from a zip file. Returns the restored state. */
export async function importWorkspace(
    file: File,
    workspaceId: string,
    displayName: string,
): Promise<Record<string, any>> {
    const formData = new FormData();
    formData.append('file', file);
    formData.append('workspace_id', workspaceId);
    const { data } = await apiRequest<{ state: any }>(getUrls().SESSION_IMPORT, {
        method: 'POST',
        body: formData,
    });
    const state = migrateState(data.state);
    // Input tables keep their preview rows outside the state, so load them as opening a session does.
    replaceInputTablePreviews(await prepareInputTablePreviews(state, workspaceId));
    return state;
}

// ── Table operations ────────────────────────────────────────────────────

/** Delete a table from the workspace. */
export async function deleteTableFromWorkspace(tableId: string): Promise<void> {
    await apiRequest(getUrls().DELETE_TABLE, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ table_name: tableId }),
    });
}

/** Fire-and-forget batch delete of tables from the workspace. */
export function deleteTablesFromWorkspace(tableIds: string[]): void {
    for (const id of tableIds) {
        deleteTableFromWorkspace(id).catch(err => {
            console.warn(`Failed to clean up table ${id}:`, err);
        });
    }
}

export function isWorkspaceReadOnly(workspace: { readOnly?: boolean } | null | undefined): boolean {
    return workspace?.readOnly === true;
}

/** Whether a workspace file name is invalid; names may sit in folders (`notes/plan.md`), up to 4 levels. */
export function isInvalidWorkspaceFileName(name: string): boolean {
    const segments = name.split('/');
    return !name || name.includes('\\') || name.length > 255 || segments.length > 4
        || segments.some(segment => !segment || segment !== segment.trim() || segment === '.' || segment === '..'
            || segment.startsWith('.write-') || Array.from(segment).some(character => character.charCodeAt(0) < 32 || character.charCodeAt(0) === 127));
}

export async function listWorkspaceFiles(): Promise<WorkspaceFile[]> {
    const { data } = await apiRequest<{ files: WorkspaceFile[] }>('/api/workspace/files');
    return data.files;
}

export async function previewConnectorFile(connectorId: string, sourcePath: string, signal?: AbortSignal): Promise<File> {
    const response = await fetchWithIdentity('/api/connectors/preview-file', {
        method: 'POST', headers: { 'Content-Type': 'application/json' }, signal,
        body: JSON.stringify({ connector_id: connectorId, source_path: sourcePath }),
    });
    await assertDownloadResponseOk(response, 'File preview failed');
    const blob = await response.blob();
    return new File([blob], sourcePath.split('/').pop() || sourcePath, { type: blob.type });
}

export async function importConnectorFile(connectorId: string, sourcePath: string): Promise<WorkspaceFile> {
    const { data } = await apiRequest<WorkspaceFile>(CONNECTOR_ACTION_URLS.IMPORT_FILE, {
        method: 'POST', headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ connector_id: connectorId, source_path: sourcePath }),
    });
    notifyWorkspaceFilesChanged();
    return data;
}

export async function uploadWorkspaceFile(file: File): Promise<WorkspaceFile> {
    const formData = new FormData();
    formData.append('file', file);
    const { data } = await apiRequest<WorkspaceFile>('/api/workspace/files', {
        method: 'POST',
        body: formData,
    });
    window.dispatchEvent(new Event(WORKSPACE_FILES_CHANGED));
    return data;
}

export async function deleteWorkspaceFile(name: string): Promise<void> {
    await apiRequest(`/api/workspace/files/${encodeURIComponent(name)}`, {
        method: 'DELETE',
    });
    window.dispatchEvent(new Event(WORKSPACE_FILES_CHANGED));
}

export async function renameWorkspaceFile(name: string, newName: string): Promise<WorkspaceFile> {
    const { data } = await apiRequest<WorkspaceFile>(`/api/workspace/files/${encodeURIComponent(name)}`, {
        method: 'PATCH',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ name: newName }),
    });
    window.dispatchEvent(new Event(WORKSPACE_FILES_CHANGED));
    return data;
}

export async function createWorkspaceTextFile(name: string): Promise<WorkspaceFile> {
    const { data } = await apiRequest<WorkspaceFile>('/api/workspace/files/text', {
        method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ name }),
    });
    window.dispatchEvent(new Event(WORKSPACE_FILES_CHANGED));
    return data;
}

export async function readWorkspaceTextFile(name: string): Promise<WorkspaceFile & { content: string }> {
    const { data } = await apiRequest<WorkspaceFile & { content: string }>(
        `/api/workspace/files/${encodeURIComponent(name)}/text`,
    );
    return data;
}

export async function saveWorkspaceTextFile(name: string, content: string, contentHash: string): Promise<WorkspaceFile & { content: string }> {
    const { data } = await apiRequest<WorkspaceFile & { content: string }>(
        `/api/workspace/files/${encodeURIComponent(name)}/text`,
        { method: 'PUT', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ content, content_hash: contentHash }) },
    );
    window.dispatchEvent(new Event(WORKSPACE_FILES_CHANGED));
    return data;
}

export async function previewWorkspaceFile(name: string): Promise<WorkspaceFilePreview> {
    const { data } = await apiRequest<WorkspaceFilePreview>(
        `/api/workspace/files/${encodeURIComponent(name)}/preview`,
    );
    return data;
}

export async function previewUploadedWorkspaceFile(file: File): Promise<WorkspaceFilePreview> {
    const formData = new FormData();
    formData.append('file', file);
    const { data } = await apiRequest<WorkspaceFilePreview>('/api/workspace/files/preview', {
        method: 'POST',
        body: formData,
    });
    return data;
}

export async function downloadWorkspaceFile(name: string): Promise<Blob> {
    const response = await fetchWithIdentity(`/api/workspace/files/${encodeURIComponent(name)}`);
    await assertDownloadResponseOk(response, 'File download failed');
    return response.blob();
}