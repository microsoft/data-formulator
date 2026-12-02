// Copyright (c) Microsoft Corporation.
// Licensed under the MIT License.

import React, { useEffect, useRef, useState, useCallback, useMemo } from 'react';
import '../scss/App.scss';

import { useDispatch, useSelector } from "react-redux"; /* code change */
import { 
    DataFormulatorState,
    dfActions,
    dfSelectors,
} from '../app/dfSlice'

import _ from 'lodash';

import { Allotment, AllotmentHandle } from "allotment";
import "allotment/dist/style.css";

import {
    Typography,
    Box,
    Tooltip,
    Button,
    Divider,
    useTheme,
    useMediaQuery,
    alpha,
    Backdrop,
    Link,
    Select,
    MenuItem,
    Alert,
    Tabs,
    Tab,
} from '@mui/material';
import { borderColor, canvasPattern, cardRadius, ink, metaText, radius, transition, paper, weight } from '../app/tokens';
import { inkColor } from '../app/look';



import { VisualizationViewFC } from './VisualizationView';
import { AnvilLoader } from '../components/AnvilLoader';
import { VersionTag } from '../components/VersionTag';

import { DndProvider } from 'react-dnd'
import { HTML5Backend } from 'react-dnd-html5-backend'
import { getToolName } from '../app/App';
import { DataThread } from './DataThread';
import { MAX_THREAD_COLUMNS } from './threadLayout';
import {
    defaultThreadColumns,
    maxThreadColumnsForWidth,
    maxThreadColumnsForWidthClass,
    threadPaneWidthFor,
} from '../app/layout';
import { iconVar, textVar } from '../app/layout';
import { useContainerSize, useLayout } from '../app/LayoutProvider';

import dfLogo from '../assets/df-logo.svg';
import exampleImageTable from "../assets/example-image-table.png";
import { ModelSelectionButton } from './ModelSelectionDialog';
import { UnifiedDataUploadDialog, UploadTabType, ConnectorInstance } from './UnifiedDataUploadDialog';
import { LandingDataEntry, LandingSources, LiveQuestionCarousel, QuickChatOptions } from './LandingDataEntry';
import { availableLiveQuestions, fetchLiveData, livePickCopy, type LiveQuestion } from '../app/liveDataPick';
import { loadTable } from '../app/tableThunks';
import { buildSessionStartPrompts } from './dataLoadingSuggestions';
import { ReportView } from './ReportView';
import { CanvasChromeContext } from './CanvasHeader';
import { CanvasTabs } from './CanvasTabs';
import { DataSourceSidebar } from './DataSourceSidebar';
import { SessionsDialog } from './AllSessions';
import GitHubIcon from '@mui/icons-material/GitHub';
import { ExampleSession, exampleSessions, ExampleSessionCard, fetchExampleSessions, usePublishedExamples } from './ExampleSessions';
import { WorkflowPanel, WorkflowRunObserver } from './WorkflowPanel';
import { SpaceLanding } from '../spaces/SpaceLanding';
import { SpaceDatasetTabs, inSentence } from '../spaces/SpaceDatasetTabs';
import { SPACE_COLUMN, SPACE_PAGE, SPACE_CHAT_CENTRE } from '../spaces/layout';
import { SPACE_ID } from '../app/space';
import type { SpaceStarter, SpaceStory } from '../spaces/types';
import { listWorkflowLibrary } from './WorkflowSchedules';
import { useDataRefresh, useDerivedTableRefresh } from '../app/useDataRefresh';
import { Trans, useTranslation } from 'react-i18next';
import { fetchWithIdentity, getUrls, CONNECTOR_URLS } from '../app/utils';
import { apiRequest } from '../app/apiClient';
import { handleApiError } from '../app/errorHandler';
import { listedAsSession, listWorkspaceFiles, listWorkspaces, deleteWorkspace, exportWorkspace, importWorkspace, onWorkspaceListChanged, setWorkspaceStarred, updateWorkspaceMeta } from '../app/workspaceService';
import type { WorkspaceSummary } from '../app/workspaceService';
import ScheduleOutlinedIcon from '@mui/icons-material/ScheduleOutlined';
import { AppDispatch, store } from '../app/store';
import { generateWorkspaceId, ensureActiveWorkspace, openSession } from '../app/sessionThunks';
import { ItemCard, ItemCardAction, itemCardGridSx, StarAction, useItemCardGridColumns } from '../components/ItemCard';
import IconButton from '@mui/material/IconButton';
import DeleteIcon from '@mui/icons-material/Delete';
import DownloadIcon from '@mui/icons-material/Download';
import UploadFileIcon from '@mui/icons-material/UploadFile';
import { WormholeReceiveIcon, WormholeSendIcon } from '../icons';
import { requestWormholeDialog } from '../app/wormholeService';
import EditOutlinedIcon from '@mui/icons-material/EditOutlined';
import ExpandMoreIcon from '@mui/icons-material/ExpandMore';
import Dialog from '@mui/material/Dialog';
import DialogTitle from '@mui/material/DialogTitle';
import DialogContent from '@mui/material/DialogContent';
import DialogActions from '@mui/material/DialogActions';

/** Quick enough not to feel like waiting, slow enough to read as a movement. */
const CANVAS_TRANSITION_MS = 140;
/** A thread-pane drag at least this far moves a whole column in its direction. */
const DRAG_INTENT_PX = 24;
const INITIAL_SESSION_COUNT = 12;
const homeSessionGroupHeaderSx = { m: 0, mb: 1, textAlign: 'left', fontWeight: weight(600), color: 'text.secondary',
    ...metaText({ fontSize: textVar.xs, textTransform: 'uppercase', letterSpacing: '0.04em' }) } as const;

const homeSectionTitleSx = { fontSize: textVar.md, fontWeight: weight(500), color: 'text.primary', textAlign: 'left', mb: 1 } as const;

type LibraryTab = 'sessions' | 'workflows';

/** A heart in a space's title ("Lattice ❤ Data Formulator"): a small, muted pixel heart, not a full-size emoji. */
const TITLE_HEART = /(❤️|❤|♥)/u;
const PIXEL_HEART = ['..XX...XX..', '.XXXX.XXXX.', 'XXXXXXXXXXX', 'XXXXXXXXXXX', 'XXXXXXXXXXX',
    '.XXXXXXXXX.', '..XXXXXXX..', '...XXXXX...', '....XXX....', '.....X.....'];
const TitleHeart: React.FC = () => (
    <Box component="svg" viewBox="0 0 11 10" role="img" aria-label="❤"
        sx={{ width: '0.42em', height: '0.38em', mx: '0.18em', verticalAlign: '0.12em', shapeRendering: 'crispEdges',
              fill: theme => alpha(theme.palette.error.main, 0.55) }}>
        {PIXEL_HEART.flatMap((row, y) => [...row].map((cell, x) => cell === 'X'
            ? <rect key={`${x}-${y}`} x={x} y={y} width={1} height={1} /> : null))}
    </Box>
);
const withTitleHearts = (line: string) => line.split(TITLE_HEART).map((part, index) =>
    TITLE_HEART.test(part) ? <TitleHeart key={index} /> : part);

/** The landing page's saved-item tabs. Tab state lives here so switching re-renders only this section. */
const LandingLibrary: React.FC<{ sessionsToolbar: React.ReactNode; sessions: React.ReactNode;
    workflowsToolbar: React.ReactNode; workflows: React.ReactNode; showWorkflows?: boolean }>
    = ({ sessionsToolbar, sessions, workflowsToolbar, workflows, showWorkflows = true }) => {
    const { t } = useTranslation();
    const [tab, setTab] = useState<LibraryTab>('sessions');
    return <>
        {/* Neutral tabs and buttons, in the app bar's greys rather than the accent colour. */}
        <Box sx={{ display: 'flex', alignItems: 'center', flexWrap: 'wrap', columnGap: 2, rowGap: 1, mt: 4, mb: 1.5, borderBottom: 1, borderColor: 'divider',
            '& .MuiButton-outlined': { color: 'text.secondary', borderColor: borderColor.view, '&:hover': { color: 'text.primary', borderColor: borderColor.view, bgcolor: ink(0.04) } } }}>
            <Tabs value={tab} onChange={(_, value) => setTab(value)} aria-label="Saved items"
                slotProps={{ indicator: { sx: { bgcolor: 'text.primary', transition: 'left 120ms ease, width 120ms ease' } } }}
                sx={{ minHeight: 40, '& .MuiTab-root': { minHeight: 40, minWidth: 0, px: 1, fontSize: textVar.md, fontWeight: weight(400),
                    textTransform: 'none', color: 'text.secondary', '&:hover': { color: 'text.primary' },
                    '&.Mui-selected': { color: 'text.primary' } },
                    '& .MuiTouchRipple-root': { display: 'none' } }}>
                <Tab id="home-sessions-tab" value="sessions" label={t('workspace.yourSessions')} aria-controls="home-sessions-panel" />
                {showWorkflows && <Tab id="home-workflows-tab" value="workflows" label={t('workspace.yourWorkflows', { defaultValue: 'Your workflows' })} aria-controls="home-workflows-panel" />}
            </Tabs>
            <Box sx={{ ml: 'auto', display: 'flex', alignItems: 'center', gap: 1, py: 0.5 }}>
                {tab === 'workflows' ? workflowsToolbar : sessionsToolbar}
            </Box>
        </Box>
        <Box role="tabpanel" id="home-sessions-panel" aria-labelledby="home-sessions-tab" hidden={tab !== 'sessions'}>{sessions}</Box>
        {showWorkflows && <Box role="tabpanel" id="home-workflows-panel" aria-labelledby="home-workflows-tab" hidden={tab !== 'workflows'}>{workflows}</Box>}
    </>;
};

export const DataFormulatorFC = ({ }) => {

    const derivedTables = useSelector(dfSelectors.getDerivedTables);
    const hasInputTables = useSelector((state: DataFormulatorState) => state.inputTables.length > 0);
    const activeWorkspace = useSelector((state: DataFormulatorState) => state.activeWorkspace);
    const inSession = useSelector(dfSelectors.selectInSession);
    const canvasTarget = useSelector(dfSelectors.selectCanvasTarget);
    const [canvasClosing, setCanvasClosing] = useState(false);
    const models = useSelector(dfSelectors.getAllModels);
    const selectedModelId = useSelector((state: DataFormulatorState) => state.selectedModelId);
    const viewMode = useSelector((state: DataFormulatorState) => state.viewMode);
    const serverConfig = useSelector((state: DataFormulatorState) => state.serverConfig);
    const workflowsAvailable = serverConfig?.WORKFLOWS_AVAILABLE === true;
    const canSchedule = !!serverConfig?.IS_LOCAL_MODE && workflowsAvailable;
    const appName = getToolName(serverConfig.APP_NAME);
    // In a space (/space/<id>), the landing page is the standard one filled in from its profile (design-docs/69).
    const space = serverConfig.SPACE;
    // The dataset shown in a space's tabs, which its "Show me your analysis of …" chip names.
    const [spaceDataset, setSpaceDataset] = useState<SpaceStarter>();
    // A space's headline may break into lines ("\n" in its profile); the longest line sets the size.
    const headingLines = (space ? space.headline || space.name : appName).split('\n').map(line => line.trim()).filter(Boolean);
    // A space's title stays a little narrower than its chat box.
    const headingSize = Math.max(32, Math.min(space ? 52 : 76, (space ? 70 : 76) * Math.sqrt(15 / Math.max(1, ...headingLines.map(line => line.length)))));
    const identityKey = useSelector((state: DataFormulatorState) => `${state.identity.type}:${state.identity.id}`);
    const theme = useTheme();

    const dispatch = useDispatch<AppDispatch>();
    const { t, i18n } = useTranslation();

    // Auto-focus removed: focus is the only thing that opens the canvas, so
    // re-focusing whenever it clears would make closing impossible. Table
    // creation focuses its own table (see `addTable`).

    // ── Connector instances (for landing page menu) ─────────────
    const [pageConnectors, setPageConnectors] = useState<ConnectorInstance[]>([]);
    const refreshPageConnectors = useCallback(() => {
        apiRequest<any>(CONNECTOR_URLS.LIST, { method: 'GET' })
            .then(({ data }) => setPageConnectors(data.connectors || []))
            .catch(() => { /* connector list is optional on landing page */ });
    }, []);
    const [connectorRefreshKey, setConnectorRefreshKey] = useState(0);
    const handleConnectorsChanged = useCallback(() => {
        setConnectorRefreshKey(k => k + 1);
        refreshPageConnectors();
    }, [refreshPageConnectors]);
    // A connector created from a non-sidebar surface (e.g. the inline
    // connection form in the data-loading chat, design 38) bumps this redux
    // counter; refresh the connector list so the new source appears.
    const connectorRefreshRequest = useSelector((state: DataFormulatorState) => state.connectorRefreshRequest);
    useEffect(() => {
        if (connectorRefreshRequest > 0) {
            handleConnectorsChanged();
        }
    }, [connectorRefreshRequest, handleConnectorsChanged]);
    useEffect(() => {
        setPageConnectors([]);
        refreshPageConnectors();
    }, [refreshPageConnectors, identityKey]);

    // What the user already has, so landing quick actions can suggest the next step.
    const [userWorkflows, setUserWorkflows] = useState({ any: false, scheduled: false });
    useEffect(() => {
        if (inSession || !workflowsAvailable) return;
        listWorkflowLibrary().then(items => {
            const own = items.filter(item => (item.origin || 'user') === 'user');
            setUserWorkflows({ any: own.length > 0, scheduled: own.some(item => item.schedule) });
        }).catch(() => setUserWorkflows({ any: false, scheduled: false }));
    }, [inSession, identityKey, workflowsAvailable]);

    // ── Demo sessions (loaded from manifest, fallback to hardcoded) ─────
    const [demoSessions, setDemoSessions] = useState<ExampleSession[]>(exampleSessions);
    useEffect(() => {
        fetchExampleSessions().then(sessions => {
            if (sessions.length > 0) setDemoSessions(sessions);
        });
    }, []);

    // ── Workspace list (shown on landing page) ────────────────────
    const [savedWorkspaces, setSavedWorkspaces] = useState<WorkspaceSummary[]>([]);
    const [allSessionsOpen, setAllSessionsOpen] = useState(false);
    const [allSessionsStarredOnly, setAllSessionsStarredOnly] = useState(false);
    const [starredGridRef, starredGridColumns] = useItemCardGridColumns();
    const [confirmDeleteWs, setConfirmDeleteWs] = useState<string | null>(null);

    // Inline rename: which card's title is currently being edited, and
    // its draft text. Persisted via updateWorkspaceMeta on Enter / blur;
    // reverted on Escape.
    const [renamingWs, setRenamingWs] = useState<string | null>(null);
    const [renameDraft, setRenameDraft] = useState<string>('');

    // Sort key for the saved-workspaces grid. Default is creation time
    // so the user's chronological list of work doesn't shuffle every
    // time a workspace is touched.
    type WsSortKey = 'created_desc' | 'created_asc' | 'updated_desc' | 'name_asc';
    const [wsSort, setWsSort] = useState<WsSortKey>('created_desc');

    const fetchWorkspaces = useCallback(async () => {
        try {
            const sessions = await listWorkspaces();
            setSavedWorkspaces(sessions);
        } catch { /* workspace list is best-effort on landing page */ }
    }, []);

    useEffect(() => {
        if (!inSession) {
            fetchWorkspaces();
            const refresh = () => { if (document.visibilityState === 'visible') void fetchWorkspaces(); };
            document.addEventListener('visibilitychange', refresh);
            return () => document.removeEventListener('visibilitychange', refresh);
        }
    }, [inSession, fetchWorkspaces]);

    useEffect(() => {
        return onWorkspaceListChanged(fetchWorkspaces);
    }, [fetchWorkspaces]);

    const handleOpenWorkspace = useCallback(async (name: string, metaDisplayName?: string) => {
        await dispatch(openSession(name, metaDisplayName));
    }, [dispatch]);

    const handleDeleteWorkspace = useCallback(async (name: string) => {
        try {
            await deleteWorkspace(name);
            setSavedWorkspaces(prev => prev.filter(w => w.id !== name));
        } catch {
            dispatch(dfActions.addMessages({
                timestamp: Date.now(), type: 'error',
                component: 'workspace', value: t('workspace.deleteFailed'),
            }));
        }
        setConfirmDeleteWs(null);
    }, [dispatch]);

    const startRenameWorkspace = useCallback((id: string, currentName: string) => {
        setRenamingWs(id);
        setRenameDraft(currentName);
    }, []);

    const cancelRenameWorkspace = useCallback(() => {
        setRenamingWs(null);
        setRenameDraft('');
    }, []);

    const commitRenameWorkspace = useCallback(async () => {
        const id = renamingWs;
        if (!id) return;
        const next = renameDraft.trim();
        const current = savedWorkspaces.find(w => w.id === id);
        // Bail without writing if nothing changed or the new name is empty.
        if (!current || !next || next === current.display_name) {
            cancelRenameWorkspace();
            return;
        }
        // Optimistic update first so the UI reflects the change instantly;
        // the next list refresh (via onWorkspaceListChanged) will reconcile.
        setSavedWorkspaces(prev =>
            prev.map(w => (w.id === id ? { ...w, display_name: next } : w)),
        );
        cancelRenameWorkspace();
        try {
            await updateWorkspaceMeta(id, next);
        } catch {
            dispatch(dfActions.addMessages({
                timestamp: Date.now(), type: 'error',
                component: 'workspace', value: t('workspace.renameFailed'),
            }));
            // On failure, refetch so the UI returns to the server's truth.
            fetchWorkspaces();
        }
    }, [renamingWs, renameDraft, savedWorkspaces, cancelRenameWorkspace, dispatch, fetchWorkspaces]);

    const toggleStarWorkspace = useCallback(async (workspace: WorkspaceSummary) => {
        const starred = !workspace.starred;
        setSavedWorkspaces(prev => prev.map(w => (w.id === workspace.id ? { ...w, starred } : w)));
        try {
            await setWorkspaceStarred(workspace.id, starred);
        } catch {
            dispatch(dfActions.addMessages({
                timestamp: Date.now(), type: 'error',
                component: 'workspace', value: t('workspace.starFailed'),
            }));
            fetchWorkspaces();
        }
    }, [dispatch, fetchWorkspaces, t]);

    const handleExportWorkspace = useCallback(async (id: string) => {
        try {
            const blob = await exportWorkspace(id);
            const ws = savedWorkspaces.find(w => w.id === id);
            const fileName = ws?.display_name || id;
            const a = document.createElement('a');
            a.href = URL.createObjectURL(blob);
            a.download = `${fileName}.zip`;
            a.click();
            URL.revokeObjectURL(a.href);
        } catch (e) {
            console.warn('Failed to export workspace:', e);
        }
    }, [savedWorkspaces]);

    const importRef = useRef<HTMLInputElement>(null);
    const handleImportWorkspace = useCallback(async (event: React.ChangeEvent<HTMLInputElement>) => {
        const file = event.target.files?.[0];
        if (!file) return;
        dispatch(dfActions.setSessionLoading({ loading: true, label: t('workspace.importingFile', { name: file.name }) }));
        try {
            const wsName = file.name.replace(/\.zip$/, '') || 'imported';
            const wsId = generateWorkspaceId();
            const state = await importWorkspace(file, wsId, wsName);
            const restoredName = (state as any).activeWorkspace?.displayName || wsName;
            dispatch(dfActions.loadState({ ...state, activeWorkspace: { id: wsId, displayName: restoredName } }));
        } catch (e) {
            console.warn('Failed to import workspace:', e);
            dispatch(dfActions.addMessages({
                timestamp: Date.now(), type: 'error',
                component: 'workspace',
                value: t('workspace.importFailed'),
            }));
        }
        dispatch(dfActions.setSessionLoading({ loading: false }));
        if (importRef.current) importRef.current.value = '';
    }, [dispatch, t]);

    // Sorted view of saved workspaces. We don't mutate the underlying
    // list (the backend's response is the source of truth); we just
    // produce a re-ordered copy for rendering.
    const sortedSavedWorkspaces = useMemo(() => {
        const cmpDate = (a: string | null | undefined, b: string | null | undefined): number => {
            // Missing timestamps sort last regardless of direction so
            // legacy entries don't dominate either end of the list.
            if (!a && !b) return 0;
            if (!a) return 1;
            if (!b) return -1;
            return a.localeCompare(b);
        };
        const copy = [...savedWorkspaces];
        switch (wsSort) {
            case 'created_desc':
                return copy.sort((a, b) => cmpDate(b.created_at, a.created_at));
            case 'created_asc':
                return copy.sort((a, b) => cmpDate(a.created_at, b.created_at));
            case 'updated_desc':
                return copy.sort((a, b) => cmpDate(b.saved_at, a.saved_at));
            case 'name_asc':
                return copy.sort((a, b) =>
                    (a.display_name || '').localeCompare(b.display_name || ''),
                );
            default:
                return copy;
        }
    }, [savedWorkspaces, wsSort]);
    const starredSavedWorkspaces = useMemo(() => sortedSavedWorkspaces.filter(w => w.starred), [sortedSavedWorkspaces]);
    const publishedExamples = usePublishedExamples(!inSession);

    const workspaceCard = (w: WorkspaceSummary, onOpened?: () => void) =>
        <ItemCard key={w.id} title={w.display_name} starred={w.starred} onOpen={() => { onOpened?.(); void handleOpenWorkspace(w.id, w.display_name); }}
            rename={renamingWs === w.id ? { value: renameDraft, label: t('workspace.rename'), onChange: setRenameDraft,
                onCommit: commitRenameWorkspace, onCancel: cancelRenameWorkspace } : undefined}
            captions={[
                w.scheduled_run && !w.scheduled_run.forked && <Box component="span" sx={{ display: 'flex', alignItems: 'center', gap: 0.5, color: 'text.secondary', mt: 0.5 }}
                    title={`${w.scheduled_run.scheduleName}: ${new Date(w.scheduled_run.scheduledFor).toLocaleString()}`}>
                    <ScheduleOutlinedIcon sx={{ fontSize: iconVar.sm }} />Scheduled run
                </Box>,
                w.saved_at && new Date(w.saved_at).toLocaleString(),
            ]}
            actions={w.read_only ? undefined : <>
                <StarAction starred={!!w.starred} onToggle={() => void toggleStarWorkspace(w)} />
                <ItemCardAction label={t('workspace.rename')} icon={<EditOutlinedIcon />}
                    onClick={() => startRenameWorkspace(w.id, w.display_name)} />
                <ItemCardAction label={t('workspace.export')} icon={<DownloadIcon />} onClick={() => handleExportWorkspace(w.id)} />
                {serverConfig?.SESSION_WORMHOLE_AVAILABLE && <ItemCardAction label={t('wormhole.send')} icon={<WormholeSendIcon />}
                    onClick={() => requestWormholeDialog({ kind: 'send', workspaceId: w.id, displayName: w.display_name })} />}
                <ItemCardAction danger label={t('workspace.delete')} icon={<DeleteIcon />} onClick={() => setConfirmDeleteWs(w.id)} />
            </>} />;
    
    // Set up automatic refresh of derived tables when source data changes
    useDerivedTableRefresh();

    // State for unified data upload dialog
    const [uploadDialogOpen, setUploadDialogOpen] = useState(false);
    const [uploadDialogInitialTab, setUploadDialogInitialTab] = useState<UploadTabType>('menu');
    const [uploadDialogTablePath, setUploadDialogTablePath] = useState<string[] | undefined>();

    // Loading state for sessions (from Redux, shared with App.tsx)
    const sessionLoading = useSelector((state: DataFormulatorState) => state.sessionLoading);
    const sessionLoadingLabel = useSelector((state: DataFormulatorState) => state.sessionLoadingLabel);

    const openUploadDialog = (tab: UploadTabType, tablePath?: string[]) => {
        if (activeWorkspace?.readOnly) return;
        // The dialog talks to the backend, so it needs a workspace ID — but
        // opening it is not entering a session. It stays provisional (landing
        // page) until data lands.
        dispatch(ensureActiveWorkspace());
        setUploadDialogInitialTab(tab);
        setUploadDialogTablePath(tablePath);
        setUploadDialogOpen(true);
    };

    const closeUploadDialog = async () => {
        setUploadDialogOpen(false);
        const state = store.getState();
        const workspaceId = state.activeWorkspace?.id;
        // Non-table files saved from the dialog only show up in the file
        // count; refresh it so a file-only upload still enters the session.
        if (workspaceId && dfSelectors.selectSessionEmpty(state)) {
            try {
                const files = await listWorkspaceFiles();
                if (store.getState().activeWorkspace?.id === workspaceId) {
                    dispatch(dfActions.setWorkspaceFileCount(files.length));
                }
            } catch {
                // The count is refreshed again when the thread mounts.
            }
        }
        refreshPageConnectors();
    };

    // The landing box starts the unified analyst conversation — loading data is
    // its first skill, so there's no separate loading chat to hand off to.
    const startAnalystChat = (text: string, images: string[] = [], attachments: string[] = []) => {
        if (activeWorkspace?.readOnly) return;
        if (text.trim().length === 0 && images.length === 0 && attachments.length === 0) return;
        // Every agent call carries X-Workspace-Id; queuing the task below is
        // what turns the provisional workspace into a session.
        dispatch(ensureActiveWorkspace());
        dispatch(dfActions.queueAnalystTask({ text, images, attachments }));
    };

    const handleLoadExampleSession = async (session: ExampleSession, workspaceTitle?: string, exampleId?: string): Promise<boolean> => {
        dispatch(dfActions.setSessionLoading({ loading: true, label: t('messages.loadingExample', { title: session.title }) }));

        dispatch(dfActions.addMessages({
            timestamp: Date.now(),
            type: 'info',
            component: 'data formulator',
            value: t('messages.loadingExample', { title: session.title }),
        }));

        try {
            // Fetch the workspace zip
            const res = await fetchWithIdentity(session.workspace);
            if (!res.ok) throw new Error(`Failed to fetch ${session.workspace}`);
            const blob = await res.blob();
            const file = new File([blob], `${session.id}.zip`, { type: 'application/zip' });

            // Import via the standard workspace import flow (parquet + state)
            const wsId = generateWorkspaceId();
            // Set workspace ID first so fetchWithIdentity sends X-Workspace-Id
            // header; provisional so a failed import stays on the landing page.
            dispatch(dfActions.setActiveWorkspace({ id: wsId, displayName: session.title, provisional: true }));
            const state = await importWorkspace(file, wsId, session.title);
            dispatch(dfActions.loadState({ ...state, activeWorkspace: { id: wsId, displayName: session.title, ...(exampleId && { exampleId }) } }));
            if (workspaceTitle) dispatch(dfActions.setWorkspaceTitle(workspaceTitle));
            dispatch(dfActions.setExampleFollowUps({ title: session.title, questions: session.followUps || [] }));

            dispatch(dfActions.addMessages({
                timestamp: Date.now(),
                type: 'success',
                component: 'data formulator',
                value: t('messages.loadSuccess', { title: session.title }),
            }));
            return true;
        } catch (error: any) {
            console.error('Error loading session:', error);
            dispatch(dfActions.addMessages({
                timestamp: Date.now(),
                type: 'error',
                component: 'data formulator',
                value: t('messages.loadFailed', { title: session.title, error: error.message }),
            }));
            return false;
        } finally {
            dispatch(dfActions.setSessionLoading({ loading: false }));
        }
    };

    /** A space's starter session; with a question, the analyst starts on it once the session is open. */
    const handleOpenStarter = async (starter: SpaceStarter, question?: string, followUps?: string[]) => {
        const opened = await handleLoadExampleSession({ id: starter.id, title: starter.title,
            description: starter.description || '', previewImage: '', workspace: starter.workspace, live: false, followUps }, starter.title);
        if (opened && question) {
            dispatch(ensureActiveWorkspace());
            dispatch(dfActions.queueAnalystTask({ text: question, images: [], attachments: [] }));
        } else if (opened && !followUps?.length) {
            // A dataset on its own: say it is ready and offer questions to start from (design-docs/69).
            const prompts = (starter.stories || []).map(story => story.prompt).filter(Boolean);
            dispatch(dfActions.setExampleFollowUps({ title: starter.title,
                questions: (prompts.length ? prompts : starter.questions).slice(0, 3),
                intro: t('chartRec.datasetLoadedIntro', { name: starter.title, defaultValue:
                    '{{name}} is loaded. Ask the analyst anything about it in the chat, or start with one of these:' }) }));
        }
    };
    /** A copy of a story's saved session, its question already answered, remembered as opened from the story. */
    const openStoryCopy = async (starter: SpaceStarter, story: SpaceStory) => {
        await handleLoadExampleSession({ id: story.id, title: story.headline, description: story.dek || '',
            previewImage: story.image || '', workspace: story.session, live: false, followUps: story.follow_ups },
            starter.title, `${starter.id}/${story.id}`);
    };
    // A story opened before: whether to continue that session or start a new copy.
    const [storyReopen, setStoryReopen] = useState<{ starter: SpaceStarter; story: SpaceStory; previous: WorkspaceSummary }>();
    /** A story opens on its saved session (the visitor's earlier copy, if they choose it); without one the analyst runs it live. */
    const handleOpenStory = async (starter: SpaceStarter, story: SpaceStory) => {
        if (!story.available) return handleOpenStarter(starter, story.prompt, story.follow_ups);
        const exampleId = `${starter.id}/${story.id}`;
        const previous = savedWorkspaces
            .filter(w => w.example_id === exampleId && !w.read_only)
            .sort((a, b) => (b.saved_at || '').localeCompare(a.saved_at || ''))[0];
        if (previous) setStoryReopen({ starter, story, previous });
        else await openStoryCopy(starter, story);
    };

    useEffect(() => {
        // Preload imported images (public images are preloaded in index.html)
        const imagesToPreload = [
            { src: dfLogo, type: 'image/svg+xml' },
            { src: exampleImageTable, type: 'image/png' },
        ];
        
        const preloadLinks: HTMLLinkElement[] = [];
        imagesToPreload.forEach(({ src, type }) => {
            // Use link preload for better priority
            const link = document.createElement('link');
            link.rel = 'preload';
            link.as = 'image';
            link.href = src;
            link.type = type;
            document.head.appendChild(link);
            preloadLinks.push(link);
        });
        
        // Cleanup function to remove preload links when component unmounts
        return () => {
            preloadLinks.forEach(link => {
                if (link.parentNode) {
                    link.parentNode.removeChild(link);
                }
            });
        };
    }, []);

    useEffect(() => {
        // Auto-select the first available model when none is selected.
        // No connectivity check on load — errors surface on first use,
        // and the user can manually test via the model selection dialog.
        if (selectedModelId === undefined && models.length > 0) {
            dispatch(dfActions.selectModel(models[0].id));
        }
    }, [dispatch, models, selectedModelId]);

    const visPaneMain = (
        <Box sx={{ width: "100%", height: "100%", overflow: "hidden", display: "flex", flexDirection: "row" }}>
            <VisualizationViewFC />
        </Box>);

    const visPane = visPaneMain;

    let borderBoxStyle = {
        border: `1px solid ${borderColor.view}`, 
        borderRadius: cardRadius(radius.pill), 
        //boxShadow: '0 0 5px rgba(0,0,0,0.1)',
    }

    // Discrete column snapping for DataThread.
    // Column geometry is defined once in ./threadLayout and shared with
    // DataThread so the pane snap points line up with the rendered columns.
    const allotmentRef = useRef<AllotmentHandle>(null);
    const containerRef = useRef<HTMLDivElement>(null);
    const paneSizesRef = useRef<number[]>([]);
    const dragStartWidthRef = useRef(0);

    const { widthClass, tokens } = useLayout();
    const isPhone = useMediaQuery('(max-width:699px)');
    const [phonePane, setPhonePane] = useState<'thread' | 'canvas'>('thread');
    const { width: splitWidth } = useContainerSize(containerRef);

    // The user's chosen column *count*, not a pixel width — so a window resize
    // preserves their intent instead of carrying a stale pixel value around.
    // Cleared when the width class changes, handing control back to the default.
    const [userColumns, setUserColumns] = useState<number | null>(null);
    // Read by the drag handler, which runs before `columnCap` is in scope.
    const columnCapRef = useRef(MAX_THREAD_COLUMNS);
    // Pane widths must come from the same tokens DataThread renders columns
    // with, or the snap points stop lining up with the rendered columns.
    const paneWidth = useCallback(
        (n: number) => threadPaneWidthFor(n, tokens),
        [tokens],
    );

    const nearestColumnCount = useCallback((width: number) => {
        let best = 1;
        let bestDist = Infinity;
        for (let n = 1; n <= columnCapRef.current; n++) {
            const dist = Math.abs(width - paneWidth(n));
            if (dist < bestDist) {
                bestDist = dist;
                best = n;
            }
        }
        return best;
    }, [paneWidth]);

    const snapToColumns = useCallback((sizes: number[]) => {
        if (sizes.length < 2) return;
        // A deliberate drag moves at least one column its way; only a small nudge springs back.
        const startColumns = nearestColumnCount(dragStartWidthRef.current);
        const delta = sizes[0] - dragStartWidthRef.current;
        let columns = nearestColumnCount(sizes[0]);
        if (columns === startColumns && Math.abs(delta) >= DRAG_INTENT_PX) {
            columns = Math.min(columnCapRef.current, Math.max(1, startColumns + Math.sign(delta)));
        }
        const target = paneWidth(columns);
        setUserColumns(columns);

        // A same-column drag does not change React state, so the pinning effect
        // below will not rerun. Snap the panes explicitly after Allotment has
        // finished its own drag bookkeeping.
        requestAnimationFrame(() => {
            try {
                allotmentRef.current?.resize([target, splitWidth - target]);
            } catch {
                // The pane structure may have changed while the drag ended.
            }
        });
    }, [nearestColumnCount, paneWidth, splitWidth]);

    // The thread pane only ever rests on a whole-column width. Dragging the
    // window edge changes how many columns *fit*; it never leaves the pane at
    // an arbitrary size, so the canvas absorbs the whole delta.

    // How many columns the thread could actually fill: one per leaf chain, plus
    // a slot for the source shelf. Chain-splitting can add more, so treat this
    // as a floor — it exists only to stop a wide screen reserving empty columns.
    const threadColumnDemand = useMemo(() => {
        const hasChild = new Set<string>();
        derivedTables.forEach(t => { if (t.derive) hasChild.add(t.derive.trigger.tableId); });
        const leaves = derivedTables.filter(t => !hasChild.has(t.id)).length;
        return Math.max(1, leaves + (hasInputTables ? 1 : 0));
    }, [derivedTables, hasInputTables]);

    const columnCap = maxThreadColumnsForWidth(
        splitWidth,
        tokens,
        maxThreadColumnsForWidthClass(widthClass),
    );
    columnCapRef.current = columnCap;
    const preferredColumns = Math.min(
        userColumns ?? defaultThreadColumns(widthClass, threadColumnDemand, splitWidth, tokens),
        columnCap,
    );

    // A new width class re-asserts the default; within a class the drag sticks.
    const prevWidthClassRef = useRef(widthClass);
    useEffect(() => {
        if (prevWidthClassRef.current === widthClass) return;
        prevWidthClassRef.current = widthClass;
        setUserColumns(null);
    }, [widthClass]);

    // Hold the thread pane at exactly `threadPaneWidth(preferredColumns)`.
    //
    // Runs on every split-container resize, not just on discrete events:
    //   - `preferredSize` only applies when a pane first mounts, and this pane
    //     unmounts whenever the session is empty;
    //   - Allotment otherwise redistributes a container resize across both
    //     panes, leaving the thread at an arbitrary width where the column
    //     count flips at unpredictable points.
    // Pinning it here means the canvas absorbs the entire delta and the thread
    // only ever changes in whole columns.
    // The canvas shows the focused item, and nothing else opens or closes it.
    // Resolved, not raw: a text turn with no chart or table behind it (an
    // explanation on a rootless thread) has nothing to draw, so stay closed.
    const canvasOpen = !!canvasTarget && !canvasClosing;

    useEffect(() => {
        if (!isPhone) return;
        setPhonePane(canvasTarget ? 'canvas' : 'thread');
    }, [isPhone, canvasTarget]);

    // Closing collapses the pane first and drops the focus only once it has
    // gone; clearing focus up front would swap the chart for the empty-canvas
    // gallery and slide *that* away.
    const closeTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
    const closeCanvas = useCallback(() => {
        setPhonePane('thread');
        setCanvasClosing(true);
        if (closeTimerRef.current) clearTimeout(closeTimerRef.current);
        closeTimerRef.current = setTimeout(() => {
            closeTimerRef.current = null;
            setCanvasClosing(false);
            dispatch(dfActions.setFocused(undefined));
        }, CANVAS_TRANSITION_MS);
    }, [dispatch]);
    useEffect(() => () => { if (closeTimerRef.current) clearTimeout(closeTimerRef.current); }, []);
    useEffect(() => {
        // Something grabbed focus mid-close (a new table, say) — keep the canvas.
        if (!canvasTarget || !closeTimerRef.current) return;
        clearTimeout(closeTimerRef.current);
        closeTimerRef.current = null;
        setCanvasClosing(false);
    }, [canvasTarget]);

    // Always armed except while dragging: arming it from an effect would land
    // after Allotment has already written the new widths, so nothing would ease.
    const [sashDragging, setSashDragging] = useState(false);

    useEffect(() => {
        // With the canvas hidden the thread owns the whole split, so there is
        // nothing to pin and resize([a, b]) would fight the visibility change.
        if (!canvasOpen) return;
        if (!allotmentRef.current || splitWidth <= 0) return;

        const target = paneWidth(preferredColumns);
        // Defer both the measurement and correction until Allotment has
        // processed the new container size. Checking before this frame can
        // see the old snapped width and skip just before Allotment moves it.
        const rafId = requestAnimationFrame(() => {
            try {
                if (splitWidth - target < tokens.canvas.min) return;
                if (Math.abs((paneSizesRef.current[0] ?? -1) - target) <= 1) return;
                allotmentRef.current?.resize([target, splitWidth - target]);
            } catch {
                // Allotment pane structure may not yet match; ignore.
            }
        });
        return () => cancelAnimationFrame(rafId);
    }, [canvasOpen, preferredColumns, splitWidth, tokens.canvas.min]);

    // The landing's sources and ways to add data: under the chat, or after a space's centred chat.
    const landingSources = {
        onUpload: () => openUploadDialog('upload'),
        onConnect: serverConfig.DISABLE_DATA_CONNECTORS ? undefined : () => openUploadDialog('add-connection'),
        onLinkFolder: serverConfig?.IS_LOCAL_MODE && !serverConfig.DISABLE_DATA_CONNECTORS ? () => openUploadDialog('local-folder') : undefined,
        onSelectConnector: (conn: ConnectorInstance) => {
            // Already-authed connector → open the data-source
            // sidebar focused on it. Otherwise open the upload
            // dialog at the connector's auth/connect tab.
            if (conn.connected || conn.sso_auto_connect) {
                dispatch(dfActions.focusConnector(conn.id));
            } else {
                openUploadDialog(`connector:${conn.id}` as UploadTabType);
            }
        },
        connectors: pageConnectors,
    };
    const askDatasets = t('landing.demoAskDatasets', { defaultValue: 'What datasets do we have here?' });
    const quickActionContext = {
        hasUserSources: pageConnectors.some(conn => (conn.connected || conn.sso_auto_connect) && conn.id !== 'sample_datasets'),
        hasSessions: savedWorkspaces.some(listedAsSession),
        hasWorkflows: userWorkflows.any,
        canWorkflow: workflowsAvailable,
        canSchedule,
        hasSchedules: userWorkflows.scheduled,
    };
    // Under a blank session's note: a few things to ask the agent for (in a space, its own questions).
    // The live-data pick (not in a space, which shows only its own data): one everyday question, picked at random,
    // whose live data the app loads for the agent to chart.
    // The live-data questions this deployment offers, one at a time in a carousel.
    const liveQuestions = availableLiveQuestions(!!serverConfig.IS_LOCAL_MODE);
    const runLivePick = async (liveQuestion: LiveQuestion) => {
        try {
            const live = await fetchLiveData(t, liveQuestion, { language: i18n.language });
            const names: string[] = [];
            for (const table of live.tables) names.push((await dispatch(loadTable({ table })).unwrap()).table.id);
            dispatch(dfActions.queueAnalystTask({ text: live.request(names), displayText: live.label, images: [], attachments: [] }));
        } catch (error) {
            // The link says only that it did not come through; the reason (say, a rate limit) goes to the system messages.
            dispatch(dfActions.addMessages({ timestamp: Date.now(), type: 'warning', component: 'live data',
                value: t('upload.livePick.failedDetail', { defaultValue: 'Could not load live data for "{{question}}": {{reason}}',
                    question: livePickCopy(t, liveQuestion).ask, reason: error instanceof Error ? error.message : String(error) }) }));
            throw error;
        }
    };
    const sessionStarter = activeWorkspace?.readOnly ? undefined : <>
        <QuickChatOptions onPick={text => startAnalystChat(text)}
            suggestions={space ? [askDatasets, ...(space.suggestions || [])] : buildSessionStartPrompts(t, {
                workflows: workflowsAvailable, schedules: canSchedule, connectors: !serverConfig.DISABLE_DATA_CONNECTORS, local: !!serverConfig.IS_LOCAL_MODE,
            })} />
        {!space && <LiveQuestionCarousel questions={liveQuestions} copyFor={question => livePickCopy(t, question)} onRun={runLivePick} />}
    </>;

    const threadPanel = (
        <DataThread centered={!canvasOpen} denseColumns={isPhone} emptyStarter={sessionStarter} sx={{
            display: 'flex',
            flexDirection: 'column',
            overflow: 'hidden',
            alignContent: 'flex-start',
            height: '100%',
        }}/>
    );

    // Under the tab strip, view headers carry neither the title (the tab has it) nor close.
    const canvasChrome = useMemo(() => ({ tabbed: true }), []);

    // Browser-style: the tabs sit above the canvas box and the active tab opens into it. Under an active
    // tab at either end, the box's corner squares off so the tab's edge runs straight down.
    const canvasPanel = (
        <Box sx={{
            height: '100%', display: 'flex', flexDirection: 'column', minWidth: 0,
            '&:has([data-canvas-tabs] [role="tab"]:first-of-type[aria-selected="true"]) > [data-canvas-pane]': { borderTopLeftRadius: 0 },
            '&:has([data-canvas-tabs][data-flush-end] [role="tab"]:last-of-type[aria-selected="true"]) > [data-canvas-pane]': { borderTopRightRadius: 0 },
        }}>
            <CanvasTabs target={canvasTarget} viewMode={viewMode} onCloseCanvas={closeCanvas} />
            <Box data-canvas-pane sx={{
                ...(isPhone ? {} : borderBoxStyle),
                flex: 1, minHeight: 0, overflow: 'hidden', display: 'flex', flexDirection: 'column',
                boxSizing: 'border-box', position: 'relative', bgcolor: 'background.paper',
            }}>
                <CanvasChromeContext.Provider value={canvasChrome}>
                    {viewMode === 'report' || canvasTarget?.type === 'report' ? <ReportView /> : visPane}
                </CanvasChromeContext.Provider>
            </Box>
        </Box>
    );

    const phoneWorkspace = (
        <Box sx={{ display: 'flex', height: '100%', minWidth: 0 }}>
            <DataSourceSidebar
                onOpenUploadDialog={(tab, tablePath) => openUploadDialog((tab ?? 'menu') as UploadTabType, tablePath)}
                connectorRefreshKey={connectorRefreshKey}
                onConnectorsChanged={handleConnectorsChanged}
                onAskAgent={(text) => startAnalystChat(text)}
            />
            <Box sx={{ display: 'flex', flexDirection: 'column', flex: 1, minWidth: 0, overflow: 'hidden' }}>
                <Tabs
                    value={phonePane}
                    onChange={(_, value: 'thread' | 'canvas') => setPhonePane(value)}
                    variant="fullWidth"
                    sx={{
                        minHeight: 36,
                        bgcolor: 'background.paper',
                        borderTop: `1px solid ${borderColor.view}`,
                        borderBottom: `1px solid ${borderColor.view}`,
                        '& .MuiTab-root': { minHeight: 36, py: 0.5, fontSize: textVar.sm, textTransform: 'none' },
                    }}
                >
                    <Tab value="thread" label={t('mobile.thread', { defaultValue: 'Thread' })} />
                    <Tab value="canvas" label={t('mobile.canvas', { defaultValue: 'Canvas' })} disabled={!canvasTarget} />
                </Tabs>
                <Box sx={{
                    flex: 1, minHeight: 0, overflow: 'hidden',
                    p: phonePane === 'thread' ? 0.5 : 0,
                }}>
                    {phonePane === 'canvas' && canvasTarget ? canvasPanel : threadPanel}
                </Box>
            </Box>
        </Box>
    );

    const fixedSplitPane = ( 
        <Box sx={{display: 'flex', flexDirection: 'row', height: '100%'}}>
            <DataSourceSidebar
                onOpenUploadDialog={(tab, tablePath) => openUploadDialog((tab ?? 'menu') as UploadTabType, tablePath)}
                connectorRefreshKey={connectorRefreshKey}
                onConnectorsChanged={handleConnectorsChanged}
                onAskAgent={(text) => startAnalystChat(text)}
            />
            <Box ref={containerRef} className="outer-allotment" sx={{
                    margin: '4px 8px 8px 8px', backgroundColor: paper(),
                    display: 'flex', height: 'calc(100% - 12px)', flex: 1, minWidth: 0, flexDirection: 'column',
                    overflow: 'hidden',
                    position: 'relative',
                    // Allotment waits 300ms before adding its hover class.
                    // Native hover responds immediately with the app's fast token.
                    '& [class*="sash_"][class*="vertical"]::before': {
                        transition: `${transition.fast} !important`,
                    },
                    '& [class*="sash_"][class*="vertical"]:hover::before': {
                        background: 'var(--focus-border)',
                    },
                    // Allotment lays out with `left` + `width`, so both must ease
                    // or the panes resize while their positions jump. Suspended
                    // mid-drag, where easing would lag the cursor.
                    ...(sashDragging ? {} : {
                        '& .split-view-view, & [class*="sash_"]': {
                            transition: `left ${CANVAS_TRANSITION_MS}ms ease, width ${CANVAS_TRANSITION_MS}ms ease`,
                        },
                    }),
                }}>
                <Allotment
                    ref={allotmentRef}
                    onChange={(sizes) => { paneSizesRef.current = sizes; }}
                    onDragStart={() => { dragStartWidthRef.current = paneSizesRef.current[0] ?? 0; setSashDragging(true); }}
                    onDragEnd={(sizes) => { setSashDragging(false); snapToColumns(sizes); }}
                    proportionalLayout={false}
                >
                    <Allotment.Pane key="thread" minSize={paneWidth(1)} 
                            preferredSize={paneWidth(preferredColumns)} 
                            // Uncapped with the canvas away, so the thread can take
                            // the whole surface. Must be an explicit Infinity:
                            // Allotment skips `undefined` and keeps the old cap.
                            maxSize={canvasOpen ? paneWidth(columnCap) : Number.POSITIVE_INFINITY} snap={false}>
                        {threadPanel}
                    </Allotment.Pane>
                    {canvasTarget && (
                        <Allotment.Pane key="canvas" minSize={tokens.canvas.min} visible={canvasOpen}>
                            {canvasPanel}
                        </Allotment.Pane>
                    )}
                </Allotment>
            </Box>
        </Box>
    );

    let footer = <Box sx={{ color: 'text.secondary', display: 'flex', 
            backgroundColor: paper(0.89),
            alignItems: 'center', justifyContent: 'center' }}>
        <Button size="small" color="inherit" 
            sx={{ textTransform: 'none'}} 
            target="_blank" rel="noopener noreferrer" 
            href="https://www.microsoft.com/en-us/privacy/privacystatement">{t('footer.privacyCookies')}</Button>
        <Divider orientation="vertical" variant="middle" flexItem sx={{ mx: 1 }} />
        <Button size="small" color="inherit" 
            sx={{ textTransform: 'none'}} 
            target="_blank" rel="noopener noreferrer" 
            href="https://www.microsoft.com/en-us/legal/intellectualproperty/copyright">{t('footer.termsOfUse')}</Button>
        <Divider orientation="vertical" variant="middle" flexItem sx={{ mx: 1 }} />
        <Button size="small" color="inherit" 
            sx={{ textTransform: 'none'}} 
            target="_blank" rel="noopener noreferrer" 
            href="https://github.com/microsoft/data-formulator/issues">{t('footer.contactUs')}</Button>
        <Typography sx={{ display: 'inline', fontSize: textVar.sm, ml: 1 }}> @ {new Date().getFullYear()}</Typography>
    </Box>

    const spaceSessions = sortedSavedWorkspaces.filter(listedAsSession);
    const spaceLibrary = space && <SpaceLanding space={space}
        sessions={spaceSessions.length > 0 && <Box sx={itemCardGridSx}>
            {spaceSessions.slice(0, INITIAL_SESSION_COUNT).map(w => workspaceCard(w))}
        </Box>} />;

    // The landing page's examples and saved items; workflow parts only where the deployment offers workflows.
    const homeLibrary = ({ examples, saved, toolbar }: { examples?: React.ReactNode; saved?: React.ReactNode; toolbar?: React.ReactNode }) => <Box data-home-library sx={{ mt: 3 }}>
            <Box sx={{ display: 'grid', gridTemplateColumns: { xs: 'minmax(0, 1fr)', lg: examples !== undefined ? 'repeat(2, minmax(0, 1fr))' : 'minmax(0, 1fr)' }, gap: 4, alignItems: 'start' }}>
            <Box component="section" aria-label={t('landing.exampleSessions', { defaultValue: 'Example sessions' })} sx={{ minWidth: 0 }}>
                <Typography component="h2" sx={homeSectionTitleSx}>
                    {t('landing.exampleSessions', { defaultValue: 'Example sessions' })}
                </Typography>
                <Box sx={itemCardGridSx}>
                    {publishedExamples.map(session => <ExampleSessionCard key={session.id} session={session}
                        onClick={() => void handleLoadExampleSession(session)} />)}
                    {demoSessions.map((session) => (
                        <ExampleSessionCard
                            key={session.id}
                            session={session}
                            onClick={() => handleLoadExampleSession(session)}
                        />
                    ))}
                </Box>
            </Box>
            {examples !== undefined && <Box sx={{ minWidth: 0 }}>
                <Typography component="h2" sx={homeSectionTitleSx}>
                    {t('landing.exampleWorkflows', { defaultValue: 'Example workflows' })}
                </Typography>
                {examples}
            </Box>}
            </Box>

            {/* ── Saved workspaces section ──────────────────────────── */}
            <LandingLibrary workflowsToolbar={toolbar} workflows={saved} showWorkflows={saved !== undefined}
                sessionsToolbar={<>
                    <input type="file" hidden accept=".zip" ref={importRef} onChange={handleImportWorkspace} />
                    <Select
                        size="small"
                        variant="standard"
                        value={wsSort}
                        onChange={(e) => setWsSort(e.target.value as typeof wsSort)}
                        disableUnderline
                        inputProps={{ 'aria-label': t('workspace.sortSessions') }}
                        IconComponent={(props) => (
                            <ExpandMoreIcon {...props} sx={{ fontSize: iconVar.md, color: 'text.disabled', right: 0 }} />
                        )}
                        sx={{
                            fontSize: textVar.sm,
                            color: 'text.disabled',
                            cursor: 'pointer',
                            '& .MuiSelect-select': { py: 0.25, pl: 0, pr: '16px !important', minHeight: 0 },
                            '&:hover': { color: 'text.secondary' },
                            '&:hover .MuiSelect-icon': { color: 'text.secondary' },
                        }}
                        renderValue={(v) => {
                            const labels: Record<typeof wsSort, string> = {
                                created_desc: t('workspace.sortNewest'),
                                created_asc: t('workspace.sortOldest'),
                                updated_desc: t('workspace.sortRecentlyModified'),
                                name_asc: t('workspace.sortName'),
                            };
                            return labels[v as typeof wsSort];
                        }}
                    >
                        <MenuItem value="created_desc" sx={{ fontSize: textVar.sm }}>{t('workspace.sortNewestFirst')}</MenuItem>
                        <MenuItem value="created_asc" sx={{ fontSize: textVar.sm }}>{t('workspace.sortOldestFirst')}</MenuItem>
                        <MenuItem value="updated_desc" sx={{ fontSize: textVar.sm }}>{t('workspace.sortRecentlyModifiedFirst')}</MenuItem>
                        <MenuItem value="name_asc" sx={{ fontSize: textVar.sm }}>{t('workspace.sortNameAsc')}</MenuItem>
                    </Select>
                    <Button variant="outlined" size="small" startIcon={<UploadFileIcon sx={{ fontSize: iconVar.md }} />}
                        onClick={() => importRef.current?.click()}
                        sx={{ fontSize: textVar.xs, textTransform: 'none', whiteSpace: 'nowrap' }}>
                        {t('workspace.importSession', { defaultValue: 'Import session' })}
                    </Button>
                    {serverConfig?.SESSION_WORMHOLE_AVAILABLE && (
                        <Button variant="outlined" size="small" startIcon={<WormholeReceiveIcon sx={{ fontSize: iconVar.md }} />}
                            onClick={() => requestWormholeDialog({ kind: 'receive' })}
                            sx={{ fontSize: textVar.xs, textTransform: 'none', whiteSpace: 'nowrap' }}>
                            {t('wormhole.receiveSession')}
                        </Button>
                    )}
                </>}
                sessions={<>
                {starredSavedWorkspaces.length > 0 && <Box component="section" aria-labelledby="home-starred-sessions" sx={{ mb: 3.5 }}>
                    <Typography id="home-starred-sessions" component="h3" sx={homeSessionGroupHeaderSx}>{t('workspace.starred')}</Typography>
                    <Box ref={starredGridRef} sx={itemCardGridSx}>
                        {starredSavedWorkspaces.slice(0, starredGridColumns * 2).map(w => workspaceCard(w))}
                    </Box>
                    {starredSavedWorkspaces.length > starredGridColumns * 2 && (
                        <Button size="small" aria-haspopup="dialog" onClick={() => { setAllSessionsStarredOnly(true); setAllSessionsOpen(true); }}
                            sx={{ mt: 1, textTransform: 'none', fontSize: textVar.sm, fontWeight: weight(400) }}>
                            {t('workspace.showAllStarred', { count: starredSavedWorkspaces.length })}
                        </Button>
                    )}
                </Box>}
                {starredSavedWorkspaces.length > 0
                    && <Typography component="h3" sx={homeSessionGroupHeaderSx}>{t('workspace.sessions')}</Typography>}
                <Box id="saved-session-grid" sx={itemCardGridSx}>
                    {sortedSavedWorkspaces.slice(0, INITIAL_SESSION_COUNT).map(w => workspaceCard(w))}
                </Box>
                {sortedSavedWorkspaces.length > INITIAL_SESSION_COUNT && (
                    <Button size="small" aria-haspopup="dialog" onClick={() => { setAllSessionsStarredOnly(false); setAllSessionsOpen(true); }}
                        sx={{ mt: 1, textTransform: 'none', fontSize: textVar.sm, fontWeight: weight(400) }}>
                        {t('workspace.showAllSessions', { defaultValue: 'Show all ({{count}})', count: sortedSavedWorkspaces.length })}
                    </Button>
                )}
                </>} />
            </Box>;

    const tagline = space?.tagline || serverConfig.APP_TAGLINE || t('landing.tagline');
    const taglineSx = {
        fontSize: { xs: space ? 15 : 16, sm: space ? 16 : 21 },
        // A space's tagline reads as its subtitle, so it is darker than the app's.
        color: inkColor(theme, space ? 0.82 : 0.7),
        lineHeight: 1.4,
        minWidth: 0,
        overflowWrap: 'anywhere',
        whiteSpace: 'pre-line',
        textWrap: 'balance',
    } as const;
    const lockup = !!space?.logo;
    // The version, small and muted, at the end of the tagline; an update button when a newer release is out.
    const versionTag = <VersionTag version={serverConfig.VERSION} />;
    const heading = (size: number) => <Typography component="h1" sx={{
        fontSize: { xs: 28, sm: size },
        lineHeight: 1.05,
        letterSpacing: 0,
        overflowWrap: 'anywhere',
        textWrap: 'balance',
    }}>
        {space ? headingLines.map((line, index) => <Box component="span" key={index} sx={{ display: 'block' }}>
            {/* The badge hangs off the last line's end, so the title stays centred on its words. */}
            <Box component="span" sx={{ position: 'relative' }}>
                {withTitleHearts(line)}
                {space.badge && index === headingLines.length - 1 && <Box component="span" sx={{ position: 'absolute', left: '100%', top: '50%',
                    transform: 'translateY(-50%)', ml: 1.5, px: 1, py: '2px', whiteSpace: 'nowrap',
                    fontSize: { xs: 12, sm: 14 }, fontWeight: weight(600), lineHeight: 1.3, letterSpacing: 0,
                    color: 'primary.main', borderRadius: 1, bgcolor: alpha(theme.palette.primary.main, 0.1) }}>
                    {space.badge}
                </Box>}
            </Box>
        </Box>) : appName}
    </Typography>;


    let dataUploadRequestBox = <Box sx={{
            margin: '4px 4px 4px 8px', 
            ...canvasPattern(`
                linear-gradient(90deg, ${alpha(theme.palette.text.primary, 0.02)} 1px, transparent 1px),
                linear-gradient(0deg, ${alpha(theme.palette.text.primary, 0.02)} 1px, transparent 1px)
            `, '24px 24px'),
            flex: 1, minWidth: 0, overflow: 'auto', display: 'flex', flexDirection: 'column', height: '100%',
        }}>
        <Box sx={{mx:'auto', pb: 8, display: "flex", flexDirection: "column", textAlign: "center", maxWidth: space ? SPACE_PAGE : 1024, width: '100%', px: 2, boxSizing: 'border-box' }}>
            {/* Hero — fills the viewport so title + input own the first screen;
                Demos/Sessions live below the fold and just peek up. */}
            <Box sx={space
                // A space's chat is at the middle of the screen whatever follows it: this block (title to chat) ends
                // half a chat below the middle, and the dataset tabs follow it (design-docs/69).
                ? { minHeight: SPACE_CHAT_CENTRE, display: 'flex', flexDirection: 'column', justifyContent: 'flex-end', boxSizing: 'border-box', pt: 3 }
                : { minHeight: 'calc(100vh - 140px)', display: 'flex', flexDirection: 'column', justifyContent: 'center' }}>
            <Box sx={{ mx: 'auto', width: '100%', minWidth: 0 }}>
                {lockup ? (
                    // A space with its own logo: its logo, a rule, the title and tagline read from the left, a rule and
                    // Data Formulator's logo, as a co-branded lockup centred on the page (stacked on a narrow screen).
                    // The two logos never sit side by side (the UIS asks this of partner logos, #529).
                    <Box sx={{ display: 'flex', alignItems: 'center', justifyContent: 'center', flexDirection: { xs: 'column', sm: 'row' },
                        gap: { xs: 2, sm: 3.5 }, textAlign: { xs: 'center', sm: 'left' } }}>
                        <Box component="img" src={space?.logo ?? undefined} alt="" sx={{ display: 'block', flexShrink: 0, height: { xs: 40, sm: 64 }, width: 'auto' }} />
                        <Box aria-hidden sx={{ display: { xs: 'none', sm: 'block' }, width: '1px', height: 56, flexShrink: 0, bgcolor: 'divider' }} />
                        {/* As wide as its text: the title, or a tagline of up to 30em on one line, so the column never
                            takes all the room it has and pushes the lockup off centre. The hidden copy sizes the column;
                            the tagline itself fills it, so under a wider title it wraps at the title's width, not at 30em. */}
                        <Box sx={{ minWidth: 0, maxWidth: '100%', width: { sm: 'max-content' } }}>
                            {heading(Math.min(headingSize, 40))}
                            <Typography aria-hidden sx={{ ...taglineSx, display: { xs: 'none', sm: 'block' }, height: 0,
                                overflow: 'hidden', visibility: 'hidden', maxWidth: '30em' }}>
                                {tagline}{versionTag}
                            </Typography>
                            <Typography sx={{ ...taglineSx, mt: 1, textAlign: 'inherit', width: { sm: 0 }, minWidth: { sm: '100%' } }}>
                                {tagline}{versionTag}
                            </Typography>
                        </Box>
                        <Box aria-hidden sx={{ display: { xs: 'none', sm: 'block' }, width: '1px', height: 56, flexShrink: 0, bgcolor: 'divider' }} />
                        <Box component="img" src={dfLogo} alt="Data Formulator" sx={{ display: 'block', flexShrink: 0, height: { xs: 36, sm: 56 }, width: 'auto' }} />
                    </Box>
                ) : heading(headingSize)}
            </Box>
            {!lockup && <Box sx={{
                display: 'flex',
                alignItems: 'center',
                justifyContent: 'center',
                gap: 1,
                mt: 1.25,
            }}>
                <Box
                    component="img"
                    src={dfLogo}
                    alt=""
                    sx={{ width: 25, height: 23, flexShrink: 0, display: 'block', transform: 'translateY(-2px)' }}
                />
                <Typography sx={{ ...taglineSx, textAlign: 'center' }}>{tagline}{versionTag}</Typography>
            </Box>}

            {/* Hosted-demo notice — borderless strip (it's prose, not a
                button) placed before the Import Data section. The rocket
                gets a quiet lift to add a touch of life. A space space has its own note at the foot. */}
            {serverConfig.WORKSPACE_BACKEND === 'ephemeral' && !space && (
                <Box
                    sx={{
                        mt: 2,
                        mx: 'auto',
                        maxWidth: 760,
                        textAlign: 'left',
                        display: 'flex',
                        alignItems: 'center',
                        gap: 1.25,
                        px: 0.5,
                        py: 0.5,
                        // Sparkle emoji twinkle. Modern browsers' filter:
                        // drop-shadow honours the emoji's alpha channel,
                        // so a small-radius shadow hugs the actual glyph
                        // outline rather than a square box. We keep the
                        // radius tight (1–2px) and the alpha modest so
                        // the halo reads as a glow on the sparkle, not
                        // a rectangle behind it.
                        '& .df-sparkle': {
                            display: 'inline-block',
                            fontSize: textVar.xxl,
                            lineHeight: 1,
                            animation: 'df-sparkle-twinkle 3.6s ease-in-out infinite',
                            transformOrigin: 'center',
                        },
                        '@keyframes df-sparkle-twinkle': {
                            '0%, 100%': {
                                transform: 'scale(1) rotate(0deg)',
                                filter: 'drop-shadow(0 0 0 rgba(255,200,80,0))',
                            },
                            '40%': {
                                transform: 'scale(1.2) rotate(20deg)',
                                filter: 'drop-shadow(0 0 2px rgba(255,200,80,0.85)) drop-shadow(0 0 1px rgba(255,180,40,0.6))',
                            },
                            '60%': {
                                transform: 'scale(1.05) rotate(-10deg)',
                                filter: 'drop-shadow(0 0 1px rgba(255,200,80,0.5))',
                            },
                        },
                    }}
                >
                    <Box
                        component="span"
                        className="df-sparkle"
                        role="img"
                        aria-label="sparkles"
                        sx={{ flexShrink: 0 }}
                    >
                        ✨
                    </Box>
                    <Typography
                        variant="caption"
                        sx={{ color: 'text.secondary', fontSize: textVar.sm, lineHeight: 1.5, flex: 1 }}
                    >
                        {t('landing.demoBannerBody', {
                            defaultValue:
                                'This is a demo site! Try the examples below or upload files. To work with large datasets, connect to databases, link local folders, create persisted analysis sessions, use custom models, and manage users, check the ',
                        })}
                        <Link
                            href="https://github.com/microsoft/data-formulator"
                            target="_blank"
                            rel="noopener noreferrer"
                            underline="hover"
                            sx={{
                                color: 'primary.main',
                                '&:hover': { color: 'primary.dark' },
                            }}
                        >
                            <GitHubIcon
                                sx={{
                                    fontSize: '1em',
                                    verticalAlign: '-0.15em',
                                    mr: 0.4,
                                }}
                            />
                            {t('landing.demoBannerCta', { defaultValue: 'installation guide' })}
                        </Link>
                        {t('landing.demoBannerSuffix', { defaultValue: '.' })}
                    </Typography>
                </Box>
            )}

            <Box sx={{ mt: 5 }}>
                <LandingDataEntry
                    onStartChat={startAnalystChat}
                    ensureActiveWorkspace={() => dispatch(ensureActiveWorkspace())}
                    {...landingSources}
                    readOnly={activeWorkspace?.readOnly || space?.status === 'not_installed'}
                    space={space ? {
                        // What the space has, and its analyses of the dataset in the tab below (design-docs/69).
                        suggestions: [
                            askDatasets,
                            ...(spaceDataset ? [t('landing.demoAskAnalysis', { defaultValue: 'Show me your analysis of {{name}}',
                                name: inSentence(spaceDataset.kicker || spaceDataset.title) })] : []),
                            ...(space.suggestions || []),
                        ],
                        placeholder: space.chat_placeholder,
                    } : undefined}
                    quickActionContext={quickActionContext}
                />
            </Box>
            </Box>

            {space ? <>
                {space.status !== 'not_installed' && <Box sx={{ mx: 'auto', width: '100%', maxWidth: SPACE_COLUMN, textAlign: 'left' }}>
                    {/* After the centred block, so the chat stays at the screen's middle. A space lists its sources only,
                        without the "Add data:" row. */}
                    <LandingSources connectors={landingSources.connectors} onSelectConnector={landingSources.onSelectConnector} />
                    <SpaceDatasetTabs starters={space.starters} disabled={sessionLoading || activeWorkspace?.readOnly}
                        onLoad={(starter, question) => void handleOpenStarter(starter, question)}
                        onOpenStory={(starter, story) => void handleOpenStory(starter, story)} onSelect={setSpaceDataset} />
                </Box>}
                {spaceLibrary}
            </> : workflowsAvailable ? <WorkflowPanel presentation="landing" onCreateSession={displayName => {
                dispatch(dfActions.resetForNewWorkspace({ id: generateWorkspaceId(), displayName }));
            }} renderLanding={homeLibrary} /> : homeLibrary({})}
            {/* ── All sessions ────────────────────── */}
            <SessionsDialog open={allSessionsOpen} onClose={() => { cancelRenameWorkspace(); setAllSessionsOpen(false); }}
                title={t('workspace.yourSessions')} sessions={sortedSavedWorkspaces} starredOnly={allSessionsStarredOnly}
                groupTime={wsSort === 'name_asc' ? undefined
                    : wsSort === 'updated_desc' ? (w => w.saved_at || w.created_at) : (w => w.created_at)}
                renderCard={w => workspaceCard(w, () => setAllSessionsOpen(false))} />
        </Box>
        {footer}
    </Box>;

    const deleteWorkspaceDialog = (
            <Dialog open={confirmDeleteWs !== null} onClose={() => setConfirmDeleteWs(null)}>
                <DialogTitle>{t('workspace.deleteTitle')}</DialogTitle>
                <DialogContent>
                    <Typography>
                        <Trans i18nKey="workspace.deleteConfirm"
                            values={{
                                name: savedWorkspaces.find(w => w.id === confirmDeleteWs)?.display_name || confirmDeleteWs,
                                id: confirmDeleteWs,
                            }}
                            components={{ strong: <strong /> }} />
                    </Typography>
                </DialogContent>
                <DialogActions>
                    <Button onClick={() => setConfirmDeleteWs(null)}>{t('workspace.cancel')}</Button>
                    <Button color="error" onClick={() => confirmDeleteWs && handleDeleteWorkspace(confirmDeleteWs)}>
                        {t('workspace.delete')}
                    </Button>
                </DialogActions>
            </Dialog>);

    const storyReopenDialog = (
            <Dialog open={!!storyReopen} onClose={() => setStoryReopen(undefined)} maxWidth="xs" fullWidth>
                <DialogTitle>{t('space.reopenTitle', { defaultValue: 'You opened this example before' })}</DialogTitle>
                <DialogContent>
                    <Typography variant="body2">
                        {t('space.reopenBody', { defaultValue: 'Continue in your session “{{name}}” (last saved {{date}}), or start a new copy of the example?',
                            name: storyReopen?.previous.display_name,
                            date: storyReopen?.previous.saved_at ? new Date(storyReopen.previous.saved_at).toLocaleString() : '' })}
                    </Typography>
                </DialogContent>
                <DialogActions>
                    <Button onClick={() => {
                        const reopen = storyReopen;
                        setStoryReopen(undefined);
                        if (reopen) void openStoryCopy(reopen.starter, reopen.story);
                    }}>{t('space.reopenNewCopy', { defaultValue: 'Start a new copy' })}</Button>
                    <Button variant="contained" disableElevation onClick={() => {
                        const reopen = storyReopen;
                        setStoryReopen(undefined);
                        if (reopen) void handleOpenWorkspace(reopen.previous.id, reopen.previous.display_name);
                    }}>{t('space.reopenContinue', { defaultValue: 'Continue my session' })}</Button>
                </DialogActions>
            </Dialog>);

    // A /space/<id> page for a space this server does not have.
    const missingSpace = !space && SPACE_ID && <Box sx={{ m: 'auto', p: 3, textAlign: 'center' }}>
        <Typography variant="h6">{t('space.notFound', { defaultValue: 'There is no space called “{{id}}” here.', id: SPACE_ID })}</Typography>
        <Link href="/" sx={{ mt: 1, display: 'inline-block' }}>{t('space.openApp', { defaultValue: 'Open Data Formulator' })}</Link>
    </Box>;
    
    return (
        <Box sx={{ display: 'block', width: "100%", height: '100%', position: 'relative' }}>
            <WorkflowRunObserver />
            {activeWorkspace?.readOnly && (
                <Alert severity="warning" sx={{ position: 'absolute', top: 8, left: '50%', transform: 'translateX(-50%)', zIndex: 1200, maxWidth: 720 }}>
                    {activeWorkspace.openElsewhere ? <>
                        {t('workspace.openElsewhere', 'This session is being edited in another tab. Changes here are not saved.')}
                        <Button size="small" sx={{ ml: 1 }} onClick={() => void dispatch(openSession(activeWorkspace.id, activeWorkspace.displayName, { saveCurrent: false }))}>
                            {t('workspace.editHere', 'Edit here')}
                        </Button></>
                    : activeWorkspace.scheduledRun ? 'Scheduled run snapshot (read-only)'
                        : t('workspace.expiredReadOnly', 'This temporary session has expired on the server. You are viewing a read-only browser snapshot.')}
                </Alert>
            )}
            <DndProvider backend={HTML5Backend}>
                {inSession ? (isPhone ? phoneWorkspace : fixedSplitPane) : missingSpace || (
                    <Box sx={{ display: 'flex', flexDirection: 'row', height: '100%' }}>
                        <DataSourceSidebar
                            onOpenUploadDialog={(tab, tablePath) => openUploadDialog((tab ?? 'menu') as UploadTabType, tablePath)}
                            connectorRefreshKey={connectorRefreshKey}
                            onConnectorsChanged={handleConnectorsChanged}
                            onAskAgent={(text) => startAnalystChat(text)}
                        />
                        {dataUploadRequestBox}
                    </Box>
                )}
                {deleteWorkspaceDialog}
                {storyReopenDialog}
                <UnifiedDataUploadDialog 
                    open={uploadDialogOpen}
                    onClose={closeUploadDialog}
                    onStartChat={startAnalystChat}
                    initialTab={uploadDialogInitialTab}
                    initialTablePath={uploadDialogTablePath}
                    onConnectorsChanged={handleConnectorsChanged}
                />
                {/* Loading overlay for session loading */}
                <Backdrop
                    open={sessionLoading}
                    sx={{
                        position: 'absolute',
                        zIndex: 999,
                        backgroundColor: alpha(theme.palette.background.default, 0.85),
                        backdropFilter: 'blur(4px)',
                        display: 'flex',
                        flexDirection: 'column',
                        gap: 2,
                    }}
                >
                    <AnvilLoader
                        height="100%"
                        label={sessionLoadingLabel || t('session.loadingSessions')}
                        action={(
                            <Button
                                variant="text"
                                size="small"
                                onClick={() => dispatch(dfActions.setSessionLoading({ loading: false }))}
                                sx={{ minWidth: 0, px: 0.5, textTransform: 'none', color: 'text.secondary' }}
                            >
                                {t('app.cancel')}
                            </Button>
                        )}
                        sx={{ width: '100%' }}
                    />
                </Backdrop>
                {selectedModelId == undefined && (
                    <Box sx={{
                        position: 'absolute',
                        top: 0,
                        left: 0,
                        right: 0,
                        bottom: 0,
                        backgroundColor: alpha(theme.palette.background.default, 0.85),
                        backdropFilter: 'blur(4px)',
                        display: 'flex',
                        flexDirection: 'column',
                        zIndex: 1000,
                    }}>
                        <Box sx={{margin:'auto', pb: '5%', px: 2, maxWidth: '100%', boxSizing: 'border-box', display: "flex", flexDirection: "column", textAlign: "center"}}>
                            <Box component="img" sx={{  width: 196, margin: "auto" }} alt="Data Formulator logo" src={dfLogo} fetchPriority="high" />
                            <Typography variant="h3" sx={{marginTop: "20px", fontWeight: weight(400), letterSpacing: 0, fontSize: { xs: 28, sm: Math.min(48, headingSize) }, overflowWrap: 'anywhere'}}>
                                {appName}
                            </Typography>
                            <Typography variant="h4" sx={{mt: 3, fontSize: 28, letterSpacing: '0.02em'}}>
                                {t('landing.firstSelectModelPrefix')} <ModelSelectionButton appearance="inline" />
                            </Typography>
                            <Typography color="text.secondary" variant="body1" sx={{mt: 2, width: 600, maxWidth: '100%'}}>{t('landing.modelTip')}</Typography>
                        </Box>
                        {footer}
                    </Box>
                )}
            </DndProvider>
        </Box>);
}