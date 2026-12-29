import React from 'react';
import { fireEvent, render, screen, waitFor } from '@testing-library/react';
import { Provider } from 'react-redux';
import { beforeEach, expect, it, vi } from 'vitest';
import { store } from '../../../../src/app/store';
import { dfActions } from '../../../../src/app/dfSlice';
import { apiRequest } from '../../../../src/app/apiClient';
import { McpFileForm } from '../../../../src/components/McpFileForm';
import type { McpSpec } from '../../../../src/app/setupFiles';

vi.mock('../../../../src/app/apiClient', () => ({ apiRequest: vi.fn() }));

type Call = [string, any];
const POLICY = '/api/configurations/terminal';
const files = { id: 'files', name: 'Files', transport: 'stdio', command: 'npx', args: ['-y', '@scope/files', '/tmp/my dir'], enabled: true,
    auth: { type: 'none' }, tools: [{ name: 'read', enabled: true }], secrets: { header: false, env: ['ROOT'], client_secret: false, signed_in: false } };

beforeEach(() => {
    vi.mocked(apiRequest).mockReset();
    store.dispatch(dfActions.resetState());
    store.dispatch(dfActions.setActiveWorkspace({ id: 'session', displayName: 'Session' }));
});

const mount = (spec: McpSpec) => render(<Provider store={store}><McpFileForm fileName="tools.mcp.json" spec={spec} /></Provider>);

it('adds a proposed server only once the user types its secret and confirms', async () => {
    const calls: Call[] = [];
    let servers: any[] = [];
    vi.mocked(apiRequest).mockImplementation(async (url: string, init?: any) => {
        calls.push([url, init]);
        if (url === '/api/mcp') return { data: { available: true, mode: 'ask', servers } } as any;
        if (url === '/api/workspace/files/setup-status') return { data: { statuses: { 'tools.mcp.json': { kind: 'mcp',
            state: servers.length ? 'applied' : 'pending',
            servers: [{ name: 'Files', action: 'add', state: servers.length ? 'added' : 'to_add', ...(servers.length ? { server_id: 'files' } : {}) }] } } } } as any;
        if (url === '/api/mcp/import') { servers = [{ ...files, status: null }];
            return { data: { available: true, mode: 'ask', servers, added: [{ id: 'files', name: 'Files', notes: [] }], skipped: [] } } as any; }
        if (url === '/api/mcp/servers/files/connect') { servers = [{ ...files, status: 'connected' }];
            return { data: { status: 'connected', server: servers[0] } } as any; }
        return { data: {} } as any;
    });
    mount({ mcpServers: { Files: { command: 'npx', args: ['-y', '@scope/files', '/tmp/my dir'], env: { ROOT: '' } } } });
    await screen.findByText('Not added yet');
    expect(screen.getByText('Runs a command on your computer, outside any sandbox.')).toBeTruthy();
    const editor = screen.getByLabelText('MCP server configuration (JSON)') as HTMLTextAreaElement;
    expect(JSON.parse(editor.value)).toEqual({ mcpServers: { Files: { command: 'npx', args: ['-y', '@scope/files', '/tmp/my dir'], env: { ROOT: '' } } } });
    const add = screen.getByRole('button', { name: 'Add and connect' });
    await waitFor(() => expect(calls.some(([url]) => url === '/api/mcp')).toBe(true));
    expect(add).toBeDisabled();
    fireEvent.change(editor, { target: { value: editor.value.replace('"ROOT": ""', '"ROOT": "/data"') } });
    await waitFor(() => expect(add).toBeEnabled());
    fireEvent.click(add);
    // The file's status is recomputed: the server it proposed is added now.
    await screen.findByText('Added');
    expect(JSON.parse(JSON.parse(calls.find(([url]) => url === '/api/mcp/import')![1].body).config).mcpServers.Files.env).toEqual({ ROOT: '/data' });
});

it('applies proposed switches and the approval mode only on the user\'s click', async () => {
    const calls: Call[] = [];
    let applied = false;
    vi.mocked(apiRequest).mockImplementation(async (url: string, init?: any) => {
        calls.push([url, init]);
        if (url === POLICY && init?.method === 'PUT') applied = true;
        if (url === POLICY) return { data: { mode: applied ? 'auto' : 'ask', enabled: true, available: true, locked: false, revision: 2 } } as any;
        if (url === '/api/mcp') return { data: { available: true, mode: 'ask', servers: [{ ...files, status: 'connected' }] } } as any;
        if (url === '/api/mcp/servers/files') return { data: { ...files, status: 'connected', tools: [{ name: 'read', enabled: false }] } } as any;
        if (url === '/api/workspace/files/setup-status') return { data: { statuses: { 'tools.mcp.json': { kind: 'mcp',
            state: applied ? 'applied' : 'pending',
            servers: [{ name: 'Files', action: 'change', server_id: 'files', state: applied ? 'applied' : 'pending' }],
            approval: { wanted: 'auto', current: applied ? 'auto' : 'ask', state: applied ? 'applied' : 'pending' } } } } } as any;
        return { data: {} } as any;
    });
    mount({ mcpServers: { Files: { tools: { read: false } } }, approval: 'auto' });
    expect(await screen.findByText('Files: turn off read')).toBeTruthy();
    expect(screen.getByText('Tools approval: Ask every time → Auto when safe')).toBeTruthy();
    const apply = await screen.findByRole('button', { name: 'Apply changes' });
    await waitFor(() => expect(apply).toBeEnabled());
    expect(calls.some(([, init]) => init?.method === 'PUT')).toBe(false);
    fireEvent.click(apply);
    await waitFor(() => expect(screen.queryByRole('button', { name: 'Apply changes' })).toBeNull());
    expect(JSON.parse(calls.find(([url]) => url === '/api/mcp/servers/files')![1].body)).toEqual({ tools: [{ name: 'read', enabled: false }] });
    expect(JSON.parse(calls.find(([url, init]) => url === POLICY && init?.method === 'PUT')![1].body)).toMatchObject({ mode: 'auto' });
    expect(store.getState().serverConfig.TOOLS_MODE).toBe('auto');
});
