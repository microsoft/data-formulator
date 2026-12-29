import React from 'react';
import { act, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { describe, expect, it, vi, beforeEach } from 'vitest';
import { clearSidebarPanelLists, DataSourceSidebar } from '../../../../src/views/DataSourceSidebar';
import { apiRequest } from '../../../../src/app/apiClient';
import { listWorkspaces, setWorkspaceStarred } from '../../../../src/app/workspaceService';
import { loadTable } from '../../../../src/app/tableThunks';

const { dispatch, mockState } = vi.hoisted(() => ({
    dispatch: vi.fn(),
    mockState: {
        dataSourceSidebarOpen: true,
        dataSourceSidebarTab: 'sources',
        serverConfig: { DISABLE_DATA_CONNECTORS: false, WORKFLOWS_AVAILABLE: true },
        activeWorkspace: null,
        identity: { type: 'browser', id: 'test-browser' },
        inputTables: [],
        derivedTables: [],
        pendingTableLoads: [],
    },
}));

vi.mock('../../../../src/app/apiClient', () => ({
    apiRequest: vi.fn(),
}));

vi.mock('react-i18next', () => ({
    initReactI18next: {
        type: '3rdParty',
        init: vi.fn(),
    },
    useTranslation: () => ({
        t: (key: string, params?: Record<string, any>) => params?.defaultValue || key,
    }),
}));

vi.mock('react-redux', () => ({
    useDispatch: () => dispatch,
    useSelector: (selector: (state: any) => unknown) => selector(mockState),
}));

vi.mock('../../../../src/app/dfSlice', () => ({
    dfActions: {
        addMessages: (payload: any) => ({ type: 'messages/add', payload }),
        setDataSourceSidebarOpen: (payload: any) => ({ type: 'sidebar/setOpen', payload }),
        setSessionLoading: (payload: any) => ({ type: 'session/setLoading', payload }),
        loadState: (payload: any) => ({ type: 'state/load', payload }),
        setActiveWorkspace: (payload: any) => ({ type: 'workspace/setActive', payload }),
        resetState: () => ({ type: 'state/reset' }),
        resetForNewWorkspace: (payload: any) => ({ type: 'workspace/reset', payload }),
        startTableLoad: (payload: any) => ({ type: 'load/start', payload }),
        finishTableLoad: (payload: any) => ({ type: 'load/finish', payload }),
    },
    dfSelectors: {
        getAllTables: (state: any) => [...(state.inputTables ?? []), ...(state.derivedTables ?? [])],
        selectInSession: (state: any) => !!state.activeWorkspace && !state.activeWorkspace.provisional,
    },
    fetchFieldSemanticType: vi.fn(),
}));

vi.mock('../../../../src/app/sessionThunks', () => ({
    generateWorkspaceId: () => 'session_test',
    startNewSession: () => ({ type: 'session/new' }),
    renameSession: (id: string, name: string) => ({ type: 'session/rename', payload: { id, name } }),
    openSession: (id: string, name: string) => ({ type: 'session/open', payload: { id, name } }),
}));

vi.mock('../../../../src/app/utils', async importOriginal => ({
    ...(await importOriginal<typeof import('../../../../src/app/utils')>()),
    CONNECTOR_URLS: {
        LIST: '/api/connectors',
        DELETE: (id: string) => `/api/connectors/${id}`,
    },
    CONNECTOR_ACTION_URLS: {
        CONNECT: '/api/connectors/connect',
        GET_CATALOG: '/api/connectors/get-catalog',
        GET_CATALOG_TREE: '/api/connectors/get-catalog-tree',
        GET_CACHED_CATALOG_TREE: '/api/connectors/get-cached-catalog-tree',
        SYNC_CATALOG_METADATA: '/api/connectors/sync-catalog-metadata',
        SEARCH_CATALOG: '/api/connectors/search-catalog',
        PREVIEW_DATA: '/api/connectors/preview-data',
        REFRESH_DATA: '/api/connectors/refresh-data',
        DISCONNECT: '/api/connectors/disconnect',
    },
    translateBackend: (message: string) => message,
    fetchWithIdentity: vi.fn(),
}));

vi.mock('../../../../src/app/tableThunks', () => ({
    loadTable: vi.fn(),
    buildDictTableFromWorkspace: vi.fn(),
}));

vi.mock('../../../../src/app/workspaceService', async importOriginal => ({
    ...(await importOriginal<typeof import('../../../../src/app/workspaceService')>()),
    listWorkspaces: vi.fn(() => Promise.resolve([])),
    loadWorkspace: vi.fn(),
    deleteWorkspace: vi.fn(),
    setWorkspaceStarred: vi.fn(() => Promise.resolve()),
    onWorkspaceListChanged: vi.fn(() => () => {}),
}));

vi.mock('../../../../src/components/VirtualizedCatalogTree', () => ({
    VirtualizedCatalogTree: ({ nodes, onItemClick, selectedIds, onToggleSelectTable, renderTableActions }: any) => <div data-testid="catalog-tree">
        {nodes.filter((node: any) => node.node_type === 'table').map((node: any) => <React.Fragment key={node.path.join('/')}>
            <input type="checkbox" aria-label={`Select ${node.name}`} checked={selectedIds?.has(node.path.join('/')) ?? false}
                onChange={event => onToggleSelectTable?.(node, event.target.checked)} />
            <button
            aria-pressed={selectedIds?.has(node.path.join('/')) ?? false}
            onClick={event => onItemClick(node, event)}>{node.name}</button>
            {renderTableActions?.(node)}</React.Fragment>)}
    </div>,
}));

vi.mock('../../../../src/components/ResizeHandle', () => ({
    ResizeHandle: () => null,
}));

vi.mock('../../../../src/views/WorkflowPanel', () => ({
    WorkflowPanel: () => null,
}));

describe('DataSourceSidebar', () => {
    beforeEach(() => {
        dispatch.mockReset();
        clearSidebarPanelLists();
        mockState.dataSourceSidebarTab = 'sources';
        mockState.serverConfig.DISABLE_DATA_CONNECTORS = false;
        mockState.serverConfig.WORKFLOWS_AVAILABLE = true;
        delete (mockState.serverConfig as { SPACE?: unknown }).SPACE;
        vi.stubGlobal('ResizeObserver', class {
            observe() {}
            unobserve() {}
            disconnect() {}
        });
        vi.mocked(apiRequest).mockReset();
        vi.mocked(apiRequest).mockResolvedValue({ data: { connectors: [] } });
        vi.mocked(listWorkspaces).mockReset();
        vi.mocked(listWorkspaces).mockResolvedValue([]);
    });

    it.each([{ pinned: false, fails: false }, { pinned: true, fails: false }, { pinned: false, fails: true }])(
        'publishes batch progress and respects pinning (pinned: $pinned, fails: $fails)', async ({ pinned, fails }) => {
        localStorage.setItem('df-sidebar-pinned', String(pinned));
        let finishLoad!: () => void;
        const pendingLoad = new Promise<void>(resolve => { finishLoad = resolve; });
        vi.mocked(loadTable).mockReturnValue({ type: 'test/load' } as any);
        dispatch.mockImplementation(action => action.type === 'test/load' ? { unwrap: async () => {
            await pendingLoad;
            if (fails) throw new Error('Load failed');
        } } : action);
        vi.mocked(apiRequest).mockImplementation(async (url: string) => {
            if (url === '/api/connectors') return { data: { connectors: [
                { id: 'warehouse', display_name: 'Warehouse', source_type: 'PostgreSQLDataLoader', connected: true },
            ] } } as any;
            if (url === '/api/connectors/get-catalog-tree') return { data: { tree: [
                { name: 'Orders', path: ['Orders'], node_type: 'table', metadata: {} },
                { name: 'Customers', path: ['Customers'], node_type: 'table', metadata: {} },
            ] } } as any;
            return { data: {} } as any;
        });
        try {
            const view = render(<DataSourceSidebar />);
            fireEvent.click(await screen.findByRole('checkbox', { name: 'Select Orders' }));
            fireEvent.click(screen.getByRole('checkbox', { name: 'Select Customers' }));
            fireEvent.click(screen.getByRole('button', { name: 'Load 2 tables' }));
            expect(dispatch.mock.calls.some(([action]) => action.type === 'sidebar/setOpen' && action.payload === false)).toBe(!pinned);
            expect(dispatch).toHaveBeenCalledWith(expect.objectContaining({ type: 'load/start', payload: expect.objectContaining({
                names: [], progress: { current: 1, total: 2, name: 'Orders' },
            }) }));
            expect(screen.queryByRole('button', { name: 'Load 2 tables' })).not.toBeInTheDocument();
            if (!pinned) view.unmount();
            await act(async () => finishLoad());
            expect(dispatch).toHaveBeenCalledWith(expect.objectContaining({ type: 'load/start', payload: expect.objectContaining({
                progress: { current: 2, total: 2, name: 'Customers' },
            }) }));
            expect(dispatch).toHaveBeenCalledWith(expect.objectContaining({ type: 'load/finish' }));
            expect(dispatch).toHaveBeenCalledWith(expect.objectContaining({ type: 'messages/add', payload: expect.objectContaining({ type: fails ? 'error' : 'success' }) }));
        } finally {
            finishLoad();
            localStorage.removeItem('df-sidebar-pinned');
        }
    });

    it('stays open when clicking inside a dialog opened from it', async () => {
        localStorage.setItem('df-sidebar-pinned', 'false');
        render(<DataSourceSidebar />);
        await screen.findByText('Data Connectors');
        const dialog = document.body.appendChild(Object.assign(document.createElement('div'), { className: 'MuiModal-root' }));
        const inside = dialog.appendChild(document.createElement('button'));
        fireEvent.mouseDown(inside);
        fireEvent.click(inside);
        expect(dispatch).not.toHaveBeenCalledWith({ type: 'sidebar/setOpen', payload: false });
        fireEvent.mouseDown(document.body);
        fireEvent.click(document.body);
        expect(dispatch).toHaveBeenCalledWith({ type: 'sidebar/setOpen', payload: false });
        dialog.remove();
    });

    it('leaves the Enter and Escape of an IME composition in the table search to the IME', async () => {
        vi.mocked(apiRequest).mockImplementation(async (url: string) => (url === '/api/connectors' ? { data: { connectors: [
            { id: 'warehouse', display_name: 'Warehouse', source_type: 'PostgreSQLDataLoader', connected: true },
        ] } } : { data: {} }) as any);
        const searches = () => vi.mocked(apiRequest).mock.calls.filter(([url]) => url === '/api/connectors/search-catalog');
        render(<DataSourceSidebar />);
        await screen.findByText('Warehouse');
        fireEvent.click(screen.getByRole('button', { name: 'Search tables...' }));
        const input = screen.getByPlaceholderText('Search tables...');
        fireEvent.change(input, { target: { value: '매출' } });
        const before = searches().length;

        fireEvent.keyDown(input, { key: 'Enter', isComposing: true });
        fireEvent.keyDown(input, { key: 'Enter', keyCode: 229 });
        fireEvent.keyDown(input, { key: 'Escape', isComposing: true });
        expect(searches()).toHaveLength(before);
        expect(input).toHaveValue('매출');

        fireEvent.keyDown(input, { key: 'Enter' });
        await waitFor(() => expect(searches()).toHaveLength(before + 1));
    });

    it('shows only the button tooltip when hovering the workflow icon', async () => {
        vi.useFakeTimers();
        try {
            render(<DataSourceSidebar />);
            const button = screen.getByRole('button', { name: 'workflow.title' });
            fireEvent.mouseOver(button.querySelector('[data-workflow-icon]')!);
            await act(async () => { await vi.advanceTimersByTimeAsync(1000); });
            expect(screen.getAllByRole('tooltip')).toHaveLength(1);
            expect(screen.getByRole('tooltip')).toHaveTextContent('workflow.title');
        } finally {
            vi.useRealTimers();
        }
    });

    it.each(['AzureBlobDataLoader', 'PostgreSQLDataLoader'])('selects %s rows without previewing and opens them in the data view', async sourceType => {
        vi.mocked(apiRequest).mockImplementation(async (url: string) => {
            if (url === '/api/connectors') return { data: { connectors: [{
                id: 'test-source', display_name: 'Test source', source_type: sourceType, connected: true,
            }] } };
            if (url === '/api/connectors/get-catalog-tree') return { data: { tree: [{
                name: 'games.parquet', node_type: 'table', path: ['games.parquet'], metadata: { size_bytes: 5769397 },
            }] } };
            return { data: {} };
        });
        const onOpenUploadDialog = vi.fn();
        render(<DataSourceSidebar onOpenUploadDialog={onOpenUploadDialog} />);
        const row = await screen.findByRole('button', { name: 'games.parquet' });
        fireEvent.click(row);
        expect(row).toHaveAttribute('aria-pressed', 'true');
        expect(apiRequest).not.toHaveBeenCalledWith('/api/connectors/preview-data', expect.anything());
        fireEvent.click(row);
        expect(row).toHaveAttribute('aria-pressed', 'false');
        expect(screen.queryByRole('button', { name: 'Open in data view' })).toBeNull();
        fireEvent.click(screen.getByRole('button', { name: 'Browse in data view' }));
        expect(onOpenUploadDialog).toHaveBeenLastCalledWith('menu');
        fireEvent.click(screen.getByRole('button', { name: 'Open in full view' }));
        expect(onOpenUploadDialog).toHaveBeenLastCalledWith('connector:test-source');
    });

    it('does not automatically expand the only connected source when other connectors are available', async () => {
        vi.mocked(apiRequest).mockImplementation(async (url: string) => {
            if (url === '/api/connectors') return { data: { connectors: [
                { id: 'datasets', display_name: 'Datasets', source_type: 'SampleDatasetsLoader', connected: true },
                { id: 'warehouse', display_name: 'Warehouse', source_type: 'PostgreSQLDataLoader', connected: false },
            ] } } as any;
            return { data: { tree: [] } } as any;
        });
        render(<DataSourceSidebar />);
        await screen.findByText('Datasets');
        expect(apiRequest).not.toHaveBeenCalledWith('/api/connectors/get-catalog-tree', expect.anything());
        fireEvent.click(screen.getByText('Datasets'));
        await waitFor(() => expect(apiRequest).toHaveBeenCalledWith('/api/connectors/get-catalog-tree', expect.anything()));
    });

    it('leaves loading state when catalog fetch fails', async () => {
        vi.mocked(apiRequest).mockImplementation((url: string) => {
            if (url === '/api/connectors') {
                return Promise.resolve({
                    data: {
                        connectors: [{
                            id: 'warehouse',
                            display_name: 'Warehouse',
                            source_type: 'PostgreSQLDataLoader',
                            connected: true,
                            deletable: false,
                        }],
                    },
                });
            }
            if (url === '/api/connectors/get-catalog-tree') {
                return Promise.reject({ apiError: { message: 'Data connector error' } });
            }
            return Promise.resolve({ data: {} });
        });

        render(<DataSourceSidebar />);

        fireEvent.click(await screen.findByText('Warehouse'));

        await waitFor(() => {
            expect(dispatch).toHaveBeenCalledWith(expect.objectContaining({
                type: 'messages/add',
                payload: expect.objectContaining({
                    component: 'data-source-sidebar',
                    type: 'warning',
                    value: 'Data connector error',
                }),
            }));
        });
        expect(screen.getByRole('alert')).toHaveTextContent('Connected; catalog discovery incomplete.');
        const attempts = vi.mocked(apiRequest).mock.calls.filter(([url]) => url === '/api/connectors/get-catalog-tree').length;
        fireEvent.click(screen.getByRole('button', { name: 'Retry discovery' }));
        await waitFor(() => expect(vi.mocked(apiRequest).mock.calls.filter(([url]) =>
            url === '/api/connectors/get-catalog-tree')).toHaveLength(attempts + 1));
    });

    it.each([false, true])('shows loading instead of an empty catalog during first discovery (auto-expand: %s)', async (autoExpand) => {
        let finishCatalog!: (value: any) => void;
        const pendingCatalog = new Promise<any>(resolve => { finishCatalog = resolve; });
        vi.mocked(apiRequest).mockImplementation(async (url: string) => {
            if (url === '/api/connectors') return { data: { connectors: [
                { id: 'warehouse', display_name: 'Warehouse', source_type: 'KustoDataLoader', connected: true },
                ...(!autoExpand ? [{ id: 'other', display_name: 'Other', source_type: 'PostgreSQLDataLoader', connected: false }] : []),
            ] } } as any;
            if (url === '/api/connectors/get-catalog-tree') return pendingCatalog;
            return { data: {} } as any;
        });
        render(<React.StrictMode><DataSourceSidebar /></React.StrictMode>);
        const source = await screen.findByText('Warehouse');
        expect(screen.queryByText('No tables found')).not.toBeInTheDocument();
        if (!autoExpand) fireEvent.click(source);
        try {
            const loadingStatus = await screen.findByRole('status', { name: 'Loading tables...' });
            expect(loadingStatus).toHaveStyle({ fontSize: '12px' });
            expect(loadingStatus.querySelector('.MuiCircularProgress-root')).toHaveStyle({ width: '1em', height: '1em' });
            expect(screen.queryByRole('progressbar')).not.toBeInTheDocument();
            expect(screen.queryByText('No tables found')).not.toBeInTheDocument();
        } finally {
            await act(async () => { finishCatalog({ data: { tree: [] } }); });
        }
        await waitFor(() => expect(screen.queryByRole('status')).not.toBeInTheDocument());
        expect(screen.getByText('No tables found')).toBeVisible();
    });

    it('opens the populated connector form from Connect when disconnected', async () => {
        const onOpenUploadDialog = vi.fn();
        vi.mocked(apiRequest).mockResolvedValue({
            data: {
                connectors: [{
                    id: 'mysql-main',
                    display_name: 'MySQL',
                    source_type: 'MySQLDataLoader',
                    auth_mode: 'password',
                    connected: false,
                    deletable: true,
                    pinned_params: { host: 'db.example.com', database: 'sales' },
                }],
            },
        });

        render(<DataSourceSidebar onOpenUploadDialog={onOpenUploadDialog} />);

        fireEvent.click(await screen.findByLabelText('Connect', { selector: 'button', exact: true }));

        expect(onOpenUploadDialog).toHaveBeenCalledWith('connector:mysql-main');
        expect(screen.queryByLabelText('Delete connector', { selector: 'button' })).toBeNull();
        onOpenUploadDialog.mockClear();
        fireEvent.click(screen.getByLabelText('Open in full view', { selector: 'button' }));
        expect(onOpenUploadDialog).toHaveBeenCalledWith('connector:mysql-main');
    });

    it('keeps configured sources connectable while hiding creation when restricted', async () => {
        mockState.serverConfig.DISABLE_DATA_CONNECTORS = true;
        const onOpenUploadDialog = vi.fn();
        vi.mocked(apiRequest).mockResolvedValue({ data: { connectors: [{
            id: 'admin-warehouse', display_name: 'Warehouse', source_type: 'PostgreSQLDataLoader',
            auth_mode: 'credentials', connected: false, deletable: false,
        }] } });
        render(<DataSourceSidebar onOpenUploadDialog={onOpenUploadDialog} />);
        await screen.findByText('Warehouse');
        expect(screen.queryByRole('button', { name: 'Add data connector' })).toBeNull();
        fireEvent.click(screen.getByLabelText('Connect', { selector: 'button', exact: true }));
        expect(onOpenUploadDialog).toHaveBeenCalledWith('connector:admin-warehouse');
        expect(screen.queryByLabelText('Delete connector', { selector: 'button' })).toBeNull();
    });

    it('disconnects connected user connectors without deleting their definition', async () => {
        const onOpenUploadDialog = vi.fn();
        vi.mocked(apiRequest).mockImplementation((url: string) => {
            if (url === '/api/connectors') {
                return Promise.resolve({
                    data: {
                        connectors: [{
                            id: 'mysql-main',
                            display_name: 'MySQL',
                            source_type: 'MySQLDataLoader',
                            auth_mode: 'password',
                            connected: true,
                            has_stored_credentials: true,
                            deletable: true,
                        }],
                    },
                });
            }
            return Promise.resolve({ data: {} });
        });

        render(<DataSourceSidebar onOpenUploadDialog={onOpenUploadDialog} />);

        fireEvent.click(await screen.findByLabelText('Open in full view', { selector: 'button' }));
        expect(onOpenUploadDialog).toHaveBeenCalledWith('connector:mysql-main');
        expect(apiRequest).not.toHaveBeenCalledWith('/api/connectors/disconnect', expect.anything());
        fireEvent.click(screen.getByLabelText('Disconnect', { selector: 'button' }));

        await waitFor(() => {
            expect(apiRequest).toHaveBeenCalledWith('/api/connectors/disconnect', {
                method: 'POST',
                headers: { 'Content-Type': 'application/json' },
                body: JSON.stringify({ connector_id: 'mysql-main' }),
            });
        });
        expect(await screen.findByLabelText('Connect', { selector: 'button', exact: true })).toBeEnabled();
        expect(screen.queryByLabelText('Delete connector', { selector: 'button' })).toBeNull();
    });

    it('disconnects and reconnects Example Datasets without a form', async () => {
        vi.mocked(apiRequest).mockImplementation((url: string) => {
            if (url === '/api/connectors') {
                return Promise.resolve({
                    data: {
                        connectors: [{
                            id: 'sample_datasets',
                            display_name: 'Example Datasets',
                            source_type: 'SampleDatasetsLoader',
                            auth_mode: 'none',
                            connected: true,
                            deletable: false,
                        }],
                    },
                });
            }
            return Promise.resolve({ data: {} });
        });

        render(<DataSourceSidebar />);

        fireEvent.click(await screen.findByLabelText('Disconnect', { selector: 'button' }));
        await waitFor(() => expect(apiRequest).toHaveBeenCalledWith('/api/connectors/disconnect', expect.anything()));

        const connectButton = await screen.findByLabelText('Connect', { selector: 'button', exact: true });
        expect(connectButton).toHaveAttribute('aria-label', 'Connect');
        fireEvent.click(connectButton!);

        await waitFor(() => {
            expect(apiRequest).toHaveBeenCalledWith('/api/connectors/connect', {
                method: 'POST',
                headers: { 'Content-Type': 'application/json' },
                body: JSON.stringify({ connector_id: 'sample_datasets' }),
            });
        });
        expect(await screen.findByLabelText('Disconnect', { selector: 'button' })).toBeEnabled();
    });

    it('starts a blank session and closes the unpinned sidebar', async () => {
        mockState.dataSourceSidebarTab = 'sessions';
        render(<DataSourceSidebar />);

        // The sessions panel's New and the rail's + both start one.
        const [rail, panel] = await screen.findAllByRole('button', { name: 'New session' });
        fireEvent.click(panel);

        expect(dispatch).toHaveBeenCalledWith({ type: 'sidebar/setOpen', payload: false });
        expect(dispatch).toHaveBeenCalledWith({ type: 'session/new' });
        dispatch.mockClear();
        fireEvent.click(rail);
        expect(dispatch).toHaveBeenCalledWith({ type: 'sidebar/setOpen', payload: false });
        expect(dispatch).toHaveBeenCalledWith({ type: 'session/new' });
        expect(dispatch).not.toHaveBeenCalledWith(expect.objectContaining({ type: 'workspace/reset' }));
    });

    it('shows a quiet spinner rather than an empty list while sessions load, then reopens with the last list', async () => {
        mockState.dataSourceSidebarTab = 'sessions';
        let resolveList!: (list: any[]) => void;
        vi.mocked(listWorkspaces).mockReturnValue(new Promise(resolve => { resolveList = resolve; }));
        const view = render(<DataSourceSidebar />);

        expect(screen.getByRole('progressbar', { name: 'Loading...' })).toBeInTheDocument();
        expect(screen.queryByText('No saved sessions')).toBeNull();
        await act(async () => resolveList([{ id: 'gas', display_name: 'Gas prices', created_at: null, saved_at: null }]));
        expect(screen.getByText('Gas prices')).toBeInTheDocument();
        view.unmount();

        vi.mocked(listWorkspaces).mockReturnValue(new Promise(() => {}));
        render(<DataSourceSidebar />);
        expect(screen.getByText('Gas prices')).toBeInTheDocument();
        expect(screen.queryByRole('progressbar')).toBeNull();
    });

    it('renders long session lists a page at a time in the sidebar and the all-sessions dialog', async () => {
        mockState.dataSourceSidebarTab = 'sessions';
        let reveal: (() => void) | undefined;
        vi.stubGlobal('IntersectionObserver', class {
            constructor(private callback: IntersectionObserverCallback) {}
            observe() { reveal = () => this.callback([{ isIntersecting: true } as IntersectionObserverEntry], this as any); }
            disconnect() {}
        });
        vi.mocked(listWorkspaces).mockResolvedValue(Array.from({ length: 100 }, (_, index) => (
            { id: `s${index}`, display_name: `Session ${index}`, created_at: null, saved_at: null })));
        try {
            render(<DataSourceSidebar />);
            await screen.findByText('Session 0');
            expect(screen.getByText('Session 39')).toBeInTheDocument();
            expect(screen.queryByText('Session 40')).toBeNull();
            act(() => reveal!());
            expect(screen.getByText('Session 79')).toBeInTheDocument();

            fireEvent.click(screen.getByRole('button', { name: 'View all sessions' }));
            const dialog = await screen.findByRole('dialog', { name: 'Sessions' });
            expect(within(dialog).getByText('Session 35')).toBeInTheDocument();
            expect(within(dialog).queryByText('Session 36')).toBeNull();
            fireEvent.change(within(dialog).getByRole('textbox', { name: 'Search sessions' }), { target: { value: 'Session 99' } });
            expect(within(dialog).getByText('Session 99')).toBeInTheDocument();
        } finally {
            vi.unstubAllGlobals();
        }
    });

    it('opens all sessions in a searchable dialog and opens one from there', async () => {
        mockState.dataSourceSidebarTab = 'sessions';
        vi.mocked(listWorkspaces).mockResolvedValue([
            { id: 'gas', display_name: 'Gas prices', created_at: null, saved_at: null },
            { id: 'movies', display_name: 'Movies', created_at: null, saved_at: null },
        ]);
        render(<DataSourceSidebar />);

        await screen.findByText('Gas prices');
        fireEvent.click(screen.getByRole('button', { name: 'View all sessions' }));
        const dialog = await screen.findByRole('dialog', { name: 'Sessions' });
        fireEvent.change(within(dialog).getByRole('textbox', { name: 'Search sessions' }), { target: { value: 'mov' } });
        expect(within(dialog).queryByText('Gas prices')).toBeNull();
        fireEvent.click(within(dialog).getByText('Movies'));

        await waitFor(() => expect(screen.queryByRole('dialog', { name: 'Sessions' })).toBeNull());
        expect(dispatch).toHaveBeenCalledWith({ type: 'session/open', payload: { id: 'movies', name: 'Movies' } });
    });

    it('stars a session from the More menu into a Starred group above the dated list', async () => {
        mockState.dataSourceSidebarTab = 'sessions';
        vi.mocked(listWorkspaces).mockResolvedValue([
            { id: 'gas', display_name: 'Gas prices', created_at: '2026-08-15T10:00:00Z', saved_at: null },
            { id: 'movies', display_name: 'Movies', created_at: '2026-08-01T10:00:00Z', saved_at: null },
        ]);
        render(<DataSourceSidebar />);

        await screen.findByText('Movies');
        expect(screen.queryByRole('heading', { name: 'workspace.starred' })).toBeNull();
        fireEvent.click(screen.getAllByRole('button', { name: 'More actions', hidden: true })[1]);
        fireEvent.click(await screen.findByRole('menuitem', { name: 'workspace.star' }));

        await waitFor(() => expect(setWorkspaceStarred).toHaveBeenCalledWith('movies', true));
        const header = await screen.findByRole('heading', { name: 'workspace.starred' });
        expect(header.compareDocumentPosition(screen.getByText('Movies')) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
        expect(screen.getByText('Movies').compareDocumentPosition(screen.getByText('Gas prices')) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
    });

    it('filters the all-sessions dialog to starred sessions', async () => {
        mockState.dataSourceSidebarTab = 'sessions';
        vi.mocked(listWorkspaces).mockResolvedValue([
            { id: 'gas', display_name: 'Gas prices', created_at: null, saved_at: null, starred: true },
            { id: 'movies', display_name: 'Movies', created_at: null, saved_at: null },
        ]);
        render(<DataSourceSidebar />);

        await screen.findByText('Movies');
        fireEvent.click(screen.getByRole('button', { name: 'View all sessions' }));
        const dialog = await screen.findByRole('dialog', { name: 'Sessions' });
        expect(within(dialog).getByText('Movies')).toBeInTheDocument();
        fireEvent.click(within(dialog).getByRole('button', { name: 'Starred only' }));
        expect(within(dialog).queryByText('Movies')).toBeNull();
        expect(within(dialog).getByText('Gas prices')).toBeInTheDocument();
    });

    it('renames a session from the More menu and keeps the field focused', async () => {
        mockState.dataSourceSidebarTab = 'sessions';
        vi.mocked(listWorkspaces).mockResolvedValue([
            { id: 'gas', display_name: 'Gas prices', created_at: null, saved_at: null },
        ]);
        render(<DataSourceSidebar />);

        await screen.findByText('Gas prices');
        fireEvent.click(screen.getByRole('button', { name: 'More actions', hidden: true }));
        fireEvent.click(await screen.findByRole('menuitem', { name: 'Rename' }));
        const field = await screen.findByRole('textbox', { name: 'Rename' });
        await waitFor(() => expect(field).toHaveFocus());
        fireEvent.change(field, { target: { value: 'Regional gas prices' } });
        fireEvent.keyDown(field, { key: 'Enter' });

        await waitFor(() => expect(dispatch).toHaveBeenCalledWith({ type: 'session/rename', payload: { id: 'gas', name: 'Regional gas prices' } }));
        expect(screen.getByText('Regional gas prices')).toBeInTheDocument();
    });

    it('returns to the landing page after deleting the last active session', async () => {
        mockState.dataSourceSidebarTab = 'sessions';
        (mockState as any).activeWorkspace = { id: 'only', displayName: 'Only' };
        vi.mocked(listWorkspaces).mockResolvedValue([
            { id: 'only', display_name: 'Only', created_at: null, saved_at: null },
        ]);
        render(<DataSourceSidebar />);

        await screen.findByText('Only');
        // Row actions live in the hover-revealed More menu.
        fireEvent.click(screen.getByRole('button', { name: 'More actions', hidden: true }));
        fireEvent.click(await screen.findByRole('menuitem', { name: 'workspace.deleteSession' }));

        await waitFor(() => expect(dispatch).toHaveBeenCalledWith({ type: 'state/reset' }));
        expect(dispatch).not.toHaveBeenCalledWith(expect.objectContaining({ type: 'state/load' }));
        (mockState as any).activeWorkspace = null;
    });

    it('shows newest-created sessions first and can switch to recently modified order', async () => {
        mockState.dataSourceSidebarTab = 'sessions';
        vi.mocked(listWorkspaces).mockResolvedValue([
            {
                id: 'newer-creation',
                display_name: 'Newer creation',
                created_at: '2026-08-15T10:00:00Z',
                saved_at: '2026-08-15T10:00:00Z',
            },
            {
                id: 'recently-edited',
                display_name: 'Recently edited',
                created_at: '2026-08-01T10:00:00Z',
                saved_at: '2026-08-15T11:00:00Z',
            },
        ]);

        render(<DataSourceSidebar />);

        const recentlyEdited = await screen.findByText('Recently edited');
        const newerCreation = screen.getByText('Newer creation');
        expect(newerCreation.compareDocumentPosition(recentlyEdited) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();

        fireEvent.click(screen.getByRole('button', { name: 'Sort sessions' }));
        fireEvent.click(await screen.findByText('sidebar.sortRecentlyModifiedFirst'));

        expect(recentlyEdited.compareDocumentPosition(newerCreation) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
    });

    it('shows sessions in one sorted list without source grouping controls', async () => {
        mockState.dataSourceSidebarTab = 'sessions';
        vi.mocked(apiRequest).mockResolvedValue({
            data: {
                connectors: [
                    { id: 'kusto-prod', display_name: 'Kusto' },
                    { id: 'mysql-main', display_name: 'MyMysqlDB' },
                    { id: 'local-datasets', display_name: '~/datasets' },
                ],
            },
        });
        vi.mocked(listWorkspaces).mockResolvedValue([
            {
                id: 'mixed',
                display_name: 'Mixed sources',
                created_at: '2026-08-15T10:00:00Z',
                saved_at: '2026-08-15T10:00:00Z',
                source_ids: ['kusto-prod', 'mysql-main'],
            },
            {
                id: 'local',
                display_name: 'Local data',
                created_at: '2026-08-14T10:00:00Z',
                saved_at: '2026-08-14T10:00:00Z',
                source_ids: ['local-datasets'],
            },
        ]);

        render(<DataSourceSidebar />);

        const mixed = await screen.findByText('Mixed sources');
        const local = screen.getByText('Local data');
        expect(mixed.compareDocumentPosition(local) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
        expect(screen.queryByText('Kusto / MyMysqlDB')).not.toBeInTheDocument();
        expect(screen.queryByText('~/datasets')).not.toBeInTheDocument();
        expect(screen.queryByText('No data')).not.toBeInTheDocument();
        expect(screen.queryByText('Other')).not.toBeInTheDocument();
        fireEvent.click(screen.getByRole('button', { name: 'Sort sessions' }));
        expect(screen.queryByText('No grouping')).not.toBeInTheDocument();
        expect(screen.queryByText('Data source')).not.toBeInTheDocument();
        expect(screen.getByText('sidebar.sortRecentlyModifiedFirst')).toBeInTheDocument();
    });

    it.each([
        { space: false, workflows: true, rail: ['New session', 'Saved workspaces', 'Data connectors', 'workflow.title'] },
        { space: true, workflows: true, rail: ['New session', 'Saved workspaces', 'Data connectors', 'workflow.title'] },
        { space: false, workflows: false, rail: ['New session', 'Saved workspaces', 'Data connectors'] },
    ])('starts new sessions and offers data connectors and workflows (with their schedules) in spaces too, and workflows only where available (space: $space, workflows: $workflows)', async ({ space, workflows, rail }) => {
        // The Schedules tab is gone (schedules are part of workflows): remembered, it opens Workflows, or Sessions where those are hidden.
        mockState.dataSourceSidebarTab = 'schedules';
        mockState.serverConfig.WORKFLOWS_AVAILABLE = workflows;
        if (space) Object.assign(mockState.serverConfig, { SPACE: { id: 'unesco', name: 'UIS', starters: [] } });
        render(<DataSourceSidebar />);

        const railButtons = ['New session', 'Saved workspaces', 'Data connectors', 'workflow.title', 'Schedules']
            .filter(name => screen.queryAllByRole('button', { name }).length);
        expect(railButtons).toEqual(rail);
        if (!workflows) {
            expect(await screen.findByRole('button', { name: 'Sort sessions' })).toBeInTheDocument();
        } else {
            expect(screen.queryByRole('button', { name: 'Sort sessions' })).not.toBeInTheDocument();
        }
    });
});
