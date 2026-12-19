// Copyright (c) Microsoft Corporation.
// Licensed under the MIT License.

/**
 * Setup files (design-docs/82): a connection, MCP servers or a workflow the agent writes as a workspace file,
 * shown on the canvas as a form. A file says what should exist; its status says whether it does, computed by
 * the server from the user's connections, MCP servers and workflows each time it is asked. Status is
 * server-fetched state: kept in memory, never stored in the file or the session.
 */

import { useEffect, useState } from 'react';
import { useSelector } from 'react-redux';
import { apiRequest } from './apiClient';
import type { DataFormulatorState } from './dfSlice';

export type SetupKind = 'connection' | 'mcp' | 'workflow';

const SUFFIXES: [string, SetupKind][] = [['.connection.json', 'connection'], ['.mcp.json', 'mcp'], ['.workflow.yaml', 'workflow']];

/** The setup kind of a workspace file name, if it is a setup file. */
export const setupFileKind = (name: string): SetupKind | undefined =>
    SUFFIXES.find(([suffix]) => name.toLowerCase().endsWith(suffix))?.[1];

export interface ConnectionSpec {
    type?: string;
    name?: string;
    params?: Record<string, string | number | boolean | null>;
    auth?: string;
}

export interface McpEntry {
    url?: string; type?: string; headers?: Record<string, string>; oauth?: { client_id?: string; scope?: string };
    command?: string; args?: string[]; env?: Record<string, string>; cwd?: string;
    enabled?: boolean; tools?: Record<string, boolean>;
}

export interface McpSpec {
    mcpServers?: Record<string, McpEntry>;
    approval?: 'off' | 'ask' | 'auto';
}

interface StatusBase { error?: string; note?: string }

export interface ConnectionStatus extends StatusBase {
    kind: 'connection';
    state: 'connected' | 'not_connected' | 'failed' | 'incomplete' | 'invalid';
    connector_id?: string;
    name?: string;
    missing?: string[];
}

export interface McpServerStatus {
    name: string;
    action: 'add' | 'change';
    state: 'added' | 'to_add' | 'applied' | 'pending' | 'unknown';
    server_id?: string;
    server_status?: string;
    error?: string;
    unknown_tools?: string[];
    note?: string;
}

export interface McpStatus extends StatusBase {
    kind: 'mcp';
    state: 'applied' | 'pending' | 'invalid';
    servers?: McpServerStatus[];
    approval?: { wanted: string; current: string; state: 'applied' | 'pending' };
}

export interface WorkflowStatus extends StatusBase {
    kind: 'workflow';
    state: 'saved' | 'unsaved' | 'not_saved' | 'unknown_target' | 'invalid';
    path?: string;
    name?: string;
    revises?: string;
}

export type SetupStatus = ConnectionStatus | McpStatus | WorkflowStatus;

/** Whether a setup file has taken effect: connected, applied, or saved. */
export const setupDone = (status?: SetupStatus): boolean =>
    status?.state === 'connected' || status?.state === 'applied' || status?.state === 'saved';

// A connection file the agent just wrote in a live run connects on its own, once, when the server marks the write
// `auto_connect` (it needs nothing from the user and tools approval is auto; design-docs/82 §2.6). The request lives
// in page memory only: a reloaded, shared or imported session never connects without the user.
const liveAutoConnect = new Set<string>();

/** Ask the connection file the agent just wrote (in this page's live run) to connect on its own. */
export const requestAutoConnect = (fileName: string): void => { liveAutoConnect.add(fileName); };

/** Consume a pending auto-connect request; true at most once per request. */
export const takeAutoConnect = (fileName: string): boolean => liveAutoConnect.delete(fileName);

const SETUP_CHANGED = 'df:setup-changed';

/** Tell setup files the user's setup changed (a connection, an MCP server, a saved workflow): their status is recomputed. */
export const notifySetupChanged = (): void => { window.dispatchEvent(new Event(SETUP_CHANGED)); };

// Status requests made in one tick go to the server together.
let queued: { names: Set<string>; resolvers: ((statuses: Record<string, SetupStatus>) => void)[] } | null = null;

const requestStatuses = (name: string): Promise<Record<string, SetupStatus>> => new Promise(resolve => {
    if (!queued) {
        const batch = queued = { names: new Set<string>(), resolvers: [] as ((statuses: Record<string, SetupStatus>) => void)[] };
        setTimeout(() => {
            queued = null;
            apiRequest<{ statuses: Record<string, SetupStatus> }>('/api/workspace/files/setup-status', {
                method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ names: [...batch.names] }),
            }).then(({ data }) => data.statuses || {}).catch(() => ({} as Record<string, SetupStatus>))
                .then(statuses => batch.resolvers.forEach(done => done(statuses)));
        }, 0);
    }
    queued.names.add(name);
    queued.resolvers.push(resolve);
});

/**
 * A setup file's status, fetched now and again whenever the file changes (`contentHash`), the user's setup
 * changes (`notifySetupChanged`, a connector refresh), or the window regains focus.
 */
export function useSetupStatus(fileName: string | undefined, contentHash?: string): SetupStatus | undefined {
    const workspaceId = useSelector((state: DataFormulatorState) => state.activeWorkspace?.id);
    const connectorRefresh = useSelector((state: DataFormulatorState) => state.connectorRefreshRequest);
    const [status, setStatus] = useState<SetupStatus>();
    const [tick, setTick] = useState(0);
    useEffect(() => {
        const refresh = () => setTick(value => value + 1);
        window.addEventListener(SETUP_CHANGED, refresh);
        window.addEventListener('focus', refresh);
        return () => { window.removeEventListener(SETUP_CHANGED, refresh); window.removeEventListener('focus', refresh); };
    }, []);
    useEffect(() => {
        if (!fileName || !setupFileKind(fileName) || !workspaceId) return;
        let cancelled = false;
        void requestStatuses(fileName).then(statuses => { if (!cancelled && statuses[fileName]) setStatus(statuses[fileName]); });
        return () => { cancelled = true; };
    }, [fileName, contentHash, workspaceId, connectorRefresh, tick]);
    return status;
}
