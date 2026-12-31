import React from 'react';
import { act, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { configureStore } from '@reduxjs/toolkit';
import { Provider } from 'react-redux';
import { beforeAll, expect, it, vi } from 'vitest';
import { dataFormulatorReducer, dfActions } from '../../../../src/app/dfSlice';
import { ConnectionFileForm } from '../../../../src/components/ConnectionFileForm';
import { requestAutoConnect, takeAutoConnect, type ConnectionSpec, type ConnectionStatus } from '../../../../src/app/setupFiles';
import { DataLoaderForm } from '../../../../src/views/DBTableManager';
import { apiRequest } from '../../../../src/app/apiClient';
import { CONNECTOR_URLS, CONNECTOR_ACTION_URLS, fetchConnectorCatalog } from '../../../../src/app/utils';

// The connected view sizes its catalog with a ResizeObserver, which jsdom lacks.
beforeAll(() => {
  globalThis.ResizeObserver ??= class { observe() {} unobserve() {} disconnect() {} } as unknown as typeof ResizeObserver;
});

vi.mock('../../../../src/app/apiClient', () => ({ apiRequest: vi.fn() }));

it('offers guided setup before the direct form and its reference guide', () => {
    const onAskAgent = vi.fn();
    const form = (guided: boolean) => <Provider store={store}>
        <DataLoaderForm dataLoaderType="mysql" loaderType="mysql" formTitle="Create a connection to MySQL"
            paramDefs={[]} authInstructions="Use your database host." onImport={() => {}} onFinish={() => {}}
            onAskAgent={guided ? onAskAgent : undefined} />
    </Provider>;
    const store = configureStore({ reducer: dataFormulatorReducer });
    const { rerender } = render(form(true));
    expect(screen.getByRole('heading', { level: 3, name: 'Option 1: Set up with agent' })).toBeInTheDocument();
    const guided = screen.getByRole('button', { name: 'Start chat' });
    const direct = screen.getByRole('heading', { level: 3, name: 'Option 2: Set up directly' });
    expect(guided.compareDocumentPosition(direct) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
    expect(screen.getByText('or')).toBeInTheDocument();
    expect(screen.queryByText('Setup details')).toBeNull();
    expect(direct.compareDocumentPosition(screen.getByRole('complementary', { name: 'Setup details' })) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
    fireEvent.click(guided);
    expect(onAskAgent).toHaveBeenCalledWith(expect.stringMatching(/mysql/i));
    rerender(form(false));
    expect(screen.queryByText(/Set up directly/)).toBeNull();
    expect(screen.getByText('Create a connection to MySQL')).toBeInTheDocument();
});

it('polls discovery after a gateway timeout without restarting the scan', async () => {
    vi.useFakeTimers();
    try {
        vi.mocked(apiRequest).mockReset();
        vi.mocked(apiRequest)
            .mockResolvedValueOnce({ data: { discovery: { status: 'running', message: 'Listing files' } } } as any)
            .mockRejectedValueOnce(Object.assign(new Error('HTTP 504'), { httpStatus: 504 }))
            .mockResolvedValueOnce({ data: { discovery: { status: 'complete' }, tree: [] } } as any);
        const onProgress = vi.fn();
        const result = fetchConnectorCatalog('slow-source', { onProgress, refresh: true });
        await vi.runAllTimersAsync();
        expect((await result).data.tree).toEqual([]);
        const bodies = vi.mocked(apiRequest).mock.calls.map(([, options]) => JSON.parse(options!.body as string));
        expect(bodies.map(body => body.poll)).toEqual([false, true, true]);
        expect(bodies.map(body => body.retry)).toEqual([true, false, false]);
        expect(bodies.map(body => body.refresh)).toEqual([true, false, false]);
        expect(onProgress).toHaveBeenCalledWith('Listing files');
    } finally {
        vi.useRealTimers();
    }
});

it.each([true, false])('keeps a timed-out connector and checks its status (connected=%s)', async (connected) => {
    vi.mocked(apiRequest).mockReset();
    vi.mocked(apiRequest).mockImplementation(async (url) => {
        if (url === CONNECTOR_ACTION_URLS.CONNECT) throw Object.assign(new Error('HTTP 504'), { httpStatus: 504 });
        return { data: { connected } } as any;
    });
    const store = configureStore({ reducer: dataFormulatorReducer });
    const onConnected = vi.fn();
    const onConnectionFailed = vi.fn();
    render(<Provider store={store}><DataLoaderForm dataLoaderType="timeout" loaderType="mysql"
        connectorId="timeout" paramDefs={[]} authInstructions="" authMode="connection"
        onImport={() => {}} onFinish={() => {}} onConnected={onConnected}
        onConnectionFailed={onConnectionFailed} /></Provider>);
    fireEvent.click(screen.getByRole('button', { name: /^Connect/ }));
    if (connected) await waitFor(() => expect(onConnected).toHaveBeenCalledTimes(1));
    else await screen.findByText(/Your connector has been kept/);
    expect(onConnectionFailed).not.toHaveBeenCalled();
    expect(apiRequest).toHaveBeenCalledWith(CONNECTOR_ACTION_URLS.GET_STATUS, expect.anything());
});

it('reuses the retained connector when a timed-out connection later succeeds', async () => {
    vi.mocked(apiRequest).mockReset();
    let connected = false;
    vi.mocked(apiRequest).mockImplementation(async url => {
        if (url === CONNECTOR_ACTION_URLS.CONNECT) throw Object.assign(new Error('HTTP 504'), { httpStatus: 504 });
        return { data: { connected } } as any;
    });
    const store = configureStore({ reducer: dataFormulatorReducer });
    const onBeforeConnect = vi.fn().mockResolvedValue('retained-connector');
    const onConnected = vi.fn();
    const onConnectionFailed = vi.fn();
    render(<Provider store={store}><DataLoaderForm dataLoaderType="retained" loaderType="mysql"
        paramDefs={[]} authInstructions="" authMode="connection" onBeforeConnect={onBeforeConnect}
        onImport={() => {}} onFinish={() => {}} onConnected={onConnected}
        onConnectionFailed={onConnectionFailed} /></Provider>);
    fireEvent.click(screen.getByRole('button', { name: /^(Connect|Create Connector)$/ }));
    await screen.findByText(/Your connector has been kept/);
    connected = true;
    fireEvent.click(screen.getByRole('button', { name: /^(Connect|Create Connector)$/ }));
    await waitFor(() => expect(onConnected).toHaveBeenCalledTimes(1));
    expect(onBeforeConnect).toHaveBeenCalledTimes(1);
    expect(vi.mocked(apiRequest).mock.calls.filter(([url]) => url === CONNECTOR_ACTION_URLS.CONNECT)).toHaveLength(1);
    expect(onConnectionFailed).not.toHaveBeenCalled();
});

it('stops catalog polling when the view is closed', async () => {
    vi.useFakeTimers();
    try {
        vi.mocked(apiRequest).mockReset();
        vi.mocked(apiRequest).mockResolvedValue({ data: { discovery: { status: 'running' } } } as any);
        const controller = new AbortController();
        const result = fetchConnectorCatalog('source', { signal: controller.signal }).catch(error => error);
        await vi.advanceTimersByTimeAsync(0);
        controller.abort();
        expect((await result).name).toBe('AbortError');
        expect(apiRequest).toHaveBeenCalledTimes(1);
        expect(vi.getTimerCount()).toBe(0);
    } finally {
        vi.useRealTimers();
    }
});

it('connects a server-configured source without requesting credentials', async () => {
    vi.mocked(apiRequest).mockReset();
    vi.mocked(apiRequest).mockResolvedValue({ data: { status: 'connected' } } as any);
    const store = configureStore({ reducer: dataFormulatorReducer });
    const onConnected = vi.fn();
    render(<Provider store={store}><DataLoaderForm dataLoaderType="installation-test" loaderType="mysql"
        connectorId="installation-test" paramDefs={[]} authInstructions="" authMode="connection"
        onImport={() => {}} onFinish={() => {}} onConnected={onConnected} /></Provider>);
    fireEvent.click(screen.getByRole('button', { name: /^Connect/ }));
    await waitFor(() => expect(onConnected).toHaveBeenCalled());
    expect(apiRequest).toHaveBeenCalledWith(CONNECTOR_ACTION_URLS.CONNECT, expect.objectContaining({
        method: 'POST', body: expect.stringContaining('"connector_id":"installation-test"'),
    }));
});

it('shows configured parameters and retries without submitting display values', async () => {
    vi.mocked(apiRequest).mockReset();
    vi.mocked(apiRequest).mockResolvedValueOnce({ data: { status: 'error', message: 'Database unavailable' } } as any)
        .mockResolvedValueOnce({ data: { status: 'connected' } } as any);
    const store = configureStore({ reducer: dataFormulatorReducer });
    const onConnected = vi.fn();
    render(<Provider store={store}><DataLoaderForm dataLoaderType="installation-summary" loaderType="mysql"
        connectorId="installation-summary" paramDefs={[]} authInstructions="" authMode="connection"
        configuredParams={{ host: 'db.example', port: 3306, password: '********' }}
        onImport={() => {}} onFinish={() => {}} onConnected={onConnected} /></Provider>);
    expect(screen.getByText('db.example')).toBeTruthy();
    expect(screen.getByText('********')).toBeTruthy();
    expect(screen.queryByRole('textbox')).toBeNull();
    expect(apiRequest).not.toHaveBeenCalled();
    fireEvent.click(screen.getByRole('button', { name: /^Connect/ }));
    await screen.findByRole('alert');
    expect(onConnected).not.toHaveBeenCalled();
    fireEvent.click(screen.getByRole('button', { name: /Retry/i }));
    await waitFor(() => expect(onConnected).toHaveBeenCalledTimes(1));
    for (const [, options] of vi.mocked(apiRequest).mock.calls) {
        expect(JSON.parse(options!.body as string)).toEqual({ connector_id: 'installation-summary', params: {}, persist: false });
    }
});

const LOADERS = [
    { type: 'mysql', name: 'MySQL', params: [
        { name: 'host', type: 'string', tier: 'connection', required: true },
        { name: 'port', type: 'string', tier: 'connection', required: false, default: '3306' },
        { name: 'password', type: 'password', tier: 'auth', sensitive: true, required: true },
    ] },
    { type: 'postgresql', name: 'PostgreSQL', params: [{ name: 'host', type: 'string', tier: 'connection', required: true }] },
];

/** The file the form edits, as the canvas holds it: `onChange` rewrites it, as an autosave would. */
const mountFile = (initial: ConnectionSpec, status: () => Partial<ConnectionStatus>, handlers: Record<string, (options: any) => any> = {}) => {
    vi.mocked(apiRequest).mockReset();
    vi.mocked(apiRequest).mockImplementation(async (url: string, options?: any) => {
        if (url === CONNECTOR_URLS.DATA_LOADERS) return { data: { loaders: LOADERS } } as any;
        if (url === '/api/workspace/files/setup-status') return { data: { statuses: { 'db.connection.json': { kind: 'connection', ...status() } } } } as any;
        if (handlers[url]) return handlers[url](options);
        return { data: { connectors: [] } } as any;
    });
    const store = configureStore({ reducer: dataFormulatorReducer });
    store.dispatch(dfActions.setActiveWorkspace({ id: 'session', displayName: 'Session' }));
    const saved: ConnectionSpec[] = [];
    const onConnected = vi.fn();
    const Harness = () => {
        const [spec, setSpec] = React.useState(initial);
        (Harness as any).set = setSpec;
        return <ConnectionFileForm fileName="db.connection.json" spec={spec} onConnected={onConnected}
            onChange={next => { saved.push(next); setSpec(next); }} />;
    };
    const view = render(<Provider store={store}><Harness /></Provider>);
    return { ...view, store, saved, onConnected, setFile: (spec: ConnectionSpec) => act(() => (Harness as any).set(spec)) };
};

it('fills the form from the file and saves the user\'s edits back, never secrets or untouched defaults', async () => {
    const { container, store, saved, setFile } = mountFile({ type: 'mysql', params: { host: 'agent.example' } }, () => ({ state: 'not_connected' }));
    await screen.findByDisplayValue('agent.example');
    // The declared default fills the form, not the file.
    await screen.findByDisplayValue('3306');
    expect(saved).toEqual([]);
    const host = screen.getByDisplayValue('agent.example');
    fireEvent.change(host, { target: { value: 'user.example' } });
    fireEvent.blur(host);
    await waitFor(() => expect(saved.at(-1)).toEqual({ type: 'mysql', params: { host: 'user.example' } }));
    fireEvent.change(container.querySelector('input[type="password"]')!, { target: { value: 'private-secret' } });
    fireEvent.blur(container.querySelector('input[type="password"]')!);
    expect(JSON.stringify(saved)).not.toContain('private-secret');
    expect(JSON.stringify(store.getState().dataLoaderConnectParams)).not.toContain('private-secret');
    // The agent's revision of the file reaches the form.
    setFile({ type: 'mysql', params: { host: 'revised.example', port: '3307' } });
    await screen.findByDisplayValue('revised.example');
    expect(screen.getByDisplayValue('3307')).toBeTruthy();
});

it('switches connector type in the file without carrying the old settings', async () => {
    const { saved } = mountFile({ type: 'mysql', params: { host: 'old.example' } }, () => ({ state: 'not_connected' }));
    await screen.findByDisplayValue('old.example');
    fireEvent.click(screen.getByRole('button', { name: 'Connector' }));
    fireEvent.click(await screen.findByRole('menuitem', { name: 'PostgreSQL' }));
    await waitFor(() => expect(saved.at(-1)).toEqual({ type: 'postgresql', params: {} }));
    await waitFor(() => expect(screen.queryByDisplayValue('old.example')).toBeNull());
    expect(saved.some(spec => spec.type === 'postgresql' && spec.params?.host)).toBe(false);
});

it('connects on the user\'s click, removes a failed attempt, and reports the computed status', async () => {
    let state: Partial<ConnectionStatus> = { state: 'not_connected' };
    let connects = 0;
    const { onConnected } = mountFile({ type: 'mysql', params: { host: 'db.example' } }, () => state, {
        [CONNECTOR_URLS.CREATE]: () => ({ data: { id: `connector-${connects + 1}` } }),
        [CONNECTOR_ACTION_URLS.CONNECT]: () => {
            connects += 1;
            if (connects === 1) { state = { state: 'failed', error: 'Connection refused' }; return { data: { status: 'error', message: 'Connection refused' } }; }
            state = { state: 'connected', connector_id: 'connector-2', name: 'MySQL · db.example' };
            return { data: { status: 'connected' } };
        },
    });
    await screen.findByDisplayValue('db.example');
    expect(vi.mocked(apiRequest).mock.calls.some(([url]) => url === CONNECTOR_ACTION_URLS.CONNECT)).toBe(false);
    fireEvent.click(screen.getByRole('button', { name: /^(Connect|Create Connector)$/ }));
    await screen.findByText('Connection failed: Connection refused');
    expect(vi.mocked(apiRequest)).toHaveBeenCalledWith(CONNECTOR_URLS.DELETE('connector-1'), { method: 'DELETE' });
    expect(onConnected).not.toHaveBeenCalled();
    fireEvent.click(screen.getByRole('button', { name: /^(Connect|Create Connector)$/ }));
    await waitFor(() => expect(onConnected).toHaveBeenCalledWith(expect.objectContaining({ state: 'connected', connector_id: 'connector-2' })));
});

it.each([
    ['proposed by the agent, needing no secret', 'postgresql', true, true],
    ['opened later (a saved or shared session)', 'postgresql', false, false],
    ['needing a password', 'mysql', true, false],
] as const)('connects on its own only when %s', async (_case, type, requested, connects) => {
    if (requested) requestAutoConnect('db.connection.json');
    mountFile({ type, params: { host: 'db.example' } }, () => ({ state: 'not_connected' }), {
        [CONNECTOR_URLS.CREATE]: () => ({ data: { id: 'connector-1' } }),
        [CONNECTOR_ACTION_URLS.CONNECT]: () => ({ data: { status: 'connected' } }),
    });
    await screen.findByDisplayValue('db.example');
    const connectCalls = () => vi.mocked(apiRequest).mock.calls.filter(([url]) => url === CONNECTOR_ACTION_URLS.CONNECT);
    if (connects) await waitFor(() => expect(connectCalls()).toHaveLength(1));
    else {
        await new Promise(resolve => setTimeout(resolve, 50));
        expect(connectCalls()).toHaveLength(0);
    }
    takeAutoConnect('db.connection.json');
});
