// Copyright (c) Microsoft Corporation.
// Licensed under the MIT License.

import { apiRequest } from './apiClient';
import { getUrls } from './utils';

/** Enough rows for a table's preview and its inference sample. */
const SAMPLE_ROWS = 20;

/**
 * The session's workspace tables as the server lists them. Name the tables needed and, when only their names or
 * metadata matter, ask for 0 rows: the full answer carries up to 1000 rows of every table.
 */
export async function listWorkspaceTables({ names, sampleRows = SAMPLE_ROWS, workspaceId }: {
    names?: string[]; sampleRows?: number; workspaceId?: string;
} = {}): Promise<any[]> {
    if (names && !names.length) return [];
    const { data } = await apiRequest<{ tables: any[] }>(getUrls().LIST_TABLES, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', ...(workspaceId ? { 'X-Workspace-Id': workspaceId } : {}) },
        body: JSON.stringify({ ...(names ? { names } : {}), sample_rows: sampleRows }),
    });
    return data.tables || [];
}
