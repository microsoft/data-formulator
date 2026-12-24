// Copyright (c) Microsoft Corporation.
// Licensed under the MIT License.

import * as React from 'react';
import { useState, useCallback, useEffect, useRef } from 'react';
import { borderColor, transition, radius, ink, weight, sidebarRowSx, sidebarRowTitleSx } from '../app/tokens';
import { dialogHeight, dialogWidth, iconVar, textVar } from '../app/layout';
import { InlineLoadingStatus } from '../components/FunComponents';
import {
    Alert,
    AlertTitle,
    Box,
    Button,
    ButtonBase,
    Chip,
    Dialog,
    DialogContent,
    DialogTitle,
    IconButton,
    TextField,
    Typography,
    Tooltip,
    Link,
    Input,
    Menu,
    MenuItem,
    Divider,
    alpha,
    useTheme,
} from '@mui/material';

import CloseIcon from '@mui/icons-material/Close';
import UploadFileIcon from '@mui/icons-material/UploadFile';
import DescriptionOutlinedIcon from '@mui/icons-material/DescriptionOutlined';
import GridOnIcon from '@mui/icons-material/GridOn';
import InsertDriveFileOutlinedIcon from '@mui/icons-material/InsertDriveFileOutlined';
import PictureAsPdfOutlinedIcon from '@mui/icons-material/PictureAsPdfOutlined';
import ImageOutlinedIcon from '@mui/icons-material/ImageOutlined';
import FolderZipOutlinedIcon from '@mui/icons-material/FolderZipOutlined';
import { StreamIcon, getConnectorIcon, connectorSortOrder, connectorCategory, FileTypeIcon } from '../icons';
import RestartAltIcon from '@mui/icons-material/RestartAlt';
import ArrowBackIcon from '@mui/icons-material/ArrowBack';
import ArrowForwardIcon from '@mui/icons-material/ArrowForward';
import ExpandMoreIcon from '@mui/icons-material/ExpandMore';
import AddIcon from '@mui/icons-material/Add';
import CircularProgress from '@mui/material/CircularProgress';

import { useDispatch, useSelector } from 'react-redux';
import { DataFormulatorState, dfActions, dfSelectors } from '../app/dfSlice';
import { AppDispatch } from '../app/store';
import { loadTable } from '../app/tableThunks';
import { ensureActiveWorkspace } from '../app/sessionThunks';
import { DataSourceConfig, DictTable, ConnectorAuthPath, ConnectorInstance } from '../components/ComponentType';
import { createTableFromFromObjectArray, createTableFromText, loadTextDataWrapper, readFileText } from '../data/utils';
import { ScrollFadeContainer } from '../components/ScrollFade';
import { ListDetailList } from '../components/ListDetailDialog';
import { cardSectionTitleSx } from '../components/ItemCard';
import type { Theme } from '@mui/material';
import { CONNECTOR_URLS, CONNECTOR_ACTION_URLS } from '../app/utils';
import { apiRequest } from '../app/apiClient';
import { deriveConnectorDisplayName } from '../app/connectorNames';
import { DataLoaderForm } from './DBTableManager';
import { ConnectedSourceOverview } from '../components/ConnectedSourceOverview';
import { MultiTablePreview } from './MultiTablePreview';
import { WorkspaceFileCanvas } from './WorkspaceFileCanvas';
import { formatBytes } from './ViewUtils';
import { 
    Checkbox,
    FormControlLabel,
    Switch,
} from '@mui/material';
import FolderOpenIcon from '@mui/icons-material/FolderOpen';
import CreateNewFolderIcon from '@mui/icons-material/CreateNewFolder';
import CloudIcon from '@mui/icons-material/Cloud';
import { useTranslation } from 'react-i18next';
import {
    uploadWorkspaceFile,
} from '../app/workspaceService';

const FILE_PREVIEW_BYTE_LIMIT = 256 * 1024;
const FILE_PREVIEW_ROW_LIMIT = 100;
const BROWSER_IMAGE_PREVIEW_PATTERN = /\.(png|jpe?g|gif|webp|bmp|svg)$/i;

type FileCategory = 'table' | 'pdf' | 'image' | 'archive' | 'document' | 'generic';

const getFileCategory = (fileName: string, hasTablePreview: boolean): FileCategory => {
    if (hasTablePreview || /\.(xlsx?|xls)$/i.test(fileName)) return 'table';
    if (/\.pdf$/i.test(fileName)) return 'pdf';
    if (BROWSER_IMAGE_PREVIEW_PATTERN.test(fileName)) return 'image';
    if (/\.(zip|7z|rar|tar|gz)$/i.test(fileName)) return 'archive';
    if (/\.(docx?|txt|md)$/i.test(fileName)) return 'document';
    return 'generic';
};

export type UploadTabType = 'menu' | 'upload' | 'paste' | 'url' | 'database' | 'local-folder' | 'add-connection' | `connector:${string}`;

interface TabPanelProps {
    children?: React.ReactNode;
    index: UploadTabType;
    value: UploadTabType;
}

function TabPanel(props: TabPanelProps) {
    const { children, value, index, ...other } = props;

    return (
        <div
            role="tabpanel"
            hidden={value !== index}
            id={`data-upload-tabpanel-${index}`}
            aria-labelledby={`data-upload-tab-${index}`}
            style={{ height: '100%', overflow: 'auto', boxSizing: 'border-box' }}
            {...other}
        >
            {value === index && children}
        </div>
    );
}

// Collapse a filesystem path's home prefix to `~` for privacy / readability
// (so screenshots and shared workspaces don't expose usernames). Recognizes
// macOS (/Users/<u>/), Linux (/home/<u>/), and Windows (C:\Users\<u>\).
// If `tail` is given, also keeps only the last N path segments, prefixed
// with `…/` when truncated.
const displayPath = (p: string, tail?: number): string => {
    if (!p) return '';
    let s = p.replace(/^\/Users\/[^/]+/, '~')
             .replace(/^\/home\/[^/]+/, '~')
             .replace(/^[A-Za-z]:\\Users\\[^\\]+/, '~');
    if (tail && tail > 0) {
        const sep = s.includes('\\') ? '\\' : '/';
        const parts = s.split(sep).filter(Boolean);
        if (parts.length > tail) {
            const prefix = s.startsWith('~') ? '~' + sep : '';
            s = (prefix || '…' + sep) + parts.slice(-tail).join(sep);
        }
    }
    return s;
};

// Data source menu card component
interface DataSourceCardProps {
    icon: React.ReactNode;
    title: string;
    description: string;
    onClick: () => void;
    disabled?: boolean;
    /**
     *  - 'data'   (default) renders the standard data-source tile.
     *  - 'action' renders a CTA-style card used by meta entries that
     *    create a new connection (Add Connection, Link local folder).
     */
    variant?: 'data' | 'action';
    badge?: React.ReactNode;
    /** Optional hover tooltip; useful when `description` is truncated. */
    tooltip?: React.ReactNode;
    /**
     * When true the pill icon carries a faint primary accent at rest,
     * marking it as an active "add data" call-to-action. Navigation pills
     * (already-connected sources) leave this off to stay fully neutral.
     */
    accent?: boolean;
}

// Text-link variant of a source affordance. Used across the chat-focused
// landing so every source/action reads as a single, lightweight link style
// (an existing source, an "add connection" action, or a one-off upload)
// rather than a mix of pills and links competing with the composer.
// `accent` marks an entry with a faint primary icon at rest.
/** Landing hero column: the composer and the source rows share this edge. */
const HERO_WIDTH = 800;

const SourceLink: React.FC<DataSourceCardProps> = ({
    icon,
    title,
    description,
    onClick,
    disabled = false,
    accent = false,
    tooltip,
}) => {
    const theme = useTheme();
    const link = (
        <Box
            component="button"
            type="button"
            onClick={disabled ? undefined : onClick}
            disabled={disabled}
            sx={{
                display: 'inline-flex',
                alignItems: 'center',
                gap: 0.5,
                p: 0,
                border: 'none',
                background: 'none',
                font: 'inherit',
                maxWidth: '100%',
                minWidth: 0,
                cursor: disabled ? 'not-allowed' : 'pointer',
                opacity: disabled ? 0.5 : 1,
                color: accent ? 'primary.main' : alpha(theme.palette.text.primary, 0.76),
                transition: 'color 120ms ease',
                '&:hover': disabled ? {} : {
                    color: 'primary.main',
                    '& .SourceLink-title': { textDecoration: 'underline', textUnderlineOffset: 2 },
                },
            }}
        >
            <Box sx={{
                display: 'flex',
                alignItems: 'center',
                color: 'inherit',
                flexShrink: 0,
                '& .MuiSvgIcon-root': { fontSize: iconVar.md },
            }}>
                {icon}
            </Box>
            <Typography
                component="span"
                className="SourceLink-title"
                sx={{
                    fontWeight: weight(400),
                    fontSize: '0.8125rem',
                    lineHeight: 1.4,
                    color: 'inherit',
                    whiteSpace: 'nowrap',
                    overflow: 'hidden',
                    textOverflow: 'ellipsis',
                    minWidth: 0,
                }}
            >
                {title}
            </Typography>
        </Box>
    );

    const tip = tooltip ?? (description || null);
    return tip
        ? <Tooltip title={tip} placement="top" arrow>{link}</Tooltip>
        : link;
};

const getUniqueTableName = (baseName: string, existingNames: Set<string>): string => {
    let uniqueName = baseName;
    let counter = 1;
    while (existingNames.has(uniqueName)) {
        uniqueName = `${baseName}_${counter}`;
        counter++;
    }
    return uniqueName;
};

// ── Local Folder Panel ──────────────────────────────────────────────────
// Simple panel: "Select Folder" button + "Recursive" checkbox.
// Creates a connector behind the scenes, then jumps to the connector tab.

interface LocalFolderPanelProps {
    onConnectorCreated: (conn: ConnectorInstance) => void;
}

export const LocalFolderPanel: React.FC<LocalFolderPanelProps> = ({ onConnectorCreated }) => {
    const { t } = useTranslation();
    const theme = useTheme();
    const [recursive, setRecursive] = React.useState(true);
    const [loading, setLoading] = React.useState(false);
    const [error, setError] = React.useState<string | null>(null);
    const [selectedPath, setSelectedPath] = React.useState<string | null>(null);
    const [showManualInput, setShowManualInput] = React.useState(false);
    const [manualPath, setManualPath] = React.useState('');

    // Create connector from a given path
    const connectFolder = async (folderPath: string) => {
        setError(null);
        setLoading(true);
        try {
            const folderName = folderPath.split('/').pop() || folderPath.split('\\').pop() || t('upload.localFolderDefaultName', { defaultValue: 'Local Folder' });
            const { data: createData } = await apiRequest<any>(CONNECTOR_URLS.CREATE, {
                method: 'POST',
                headers: { 'Content-Type': 'application/json' },
                body: JSON.stringify({
                    loader_type: 'local_folder',
                    display_name: folderName,
                    params: {
                        root_dir: folderPath,
                        recursive: recursive ? 'true' : 'false',
                    },
                }),
            });

            const { data: listData } = await apiRequest<any>(CONNECTOR_URLS.LIST, { method: 'GET' });
            const newConn = (listData.connectors || []).find((c: ConnectorInstance) => c.id === createData.id);
            if (newConn) {
                onConnectorCreated(newConn);
            }
        } catch (err: any) {
            setError(err.message || t('upload.errors.failedToConnectFolder', { defaultValue: 'Failed to connect folder' }));
        } finally {
            setLoading(false);
        }
    };

    const handleSelectFolder = async () => {
        setError(null);
        setLoading(true);
        try {
            let pickData: any;
            try {
                const result = await apiRequest<any>('/api/local/pick-directory', { method: 'POST' });
                pickData = result.data;
            } catch (err: any) {
                if (err?.apiError?.code === 'FALLBACK_TEXT_INPUT' || err?.httpStatus === 501) {
                    setShowManualInput(true);
                    setLoading(false);
                    return;
                }
                throw err;
            }
            if (!pickData.path) {
                setLoading(false);
                return; // user cancelled
            }
            setSelectedPath(pickData.path);
            await connectFolder(pickData.path);
        } catch (err: any) {
            setError(err.message || t('upload.errors.failedToOpenFolder', { defaultValue: 'Failed to open folder' }));
            setShowManualInput(true);
        } finally {
            setLoading(false);
        }
    };

    const handleManualConnect = async () => {
        const trimmed = manualPath.trim();
        if (!trimmed) return;
        setSelectedPath(trimmed);
        await connectFolder(trimmed);
    };

    return (
        <Box sx={{
            display: 'flex',
            flexDirection: 'column',
            height: '100%',
            boxSizing: 'border-box',
            gap: 2,
            p: 3,
            justifyContent: 'center',
            alignItems: 'center',
        }}>
            <Box sx={{
                display: 'flex',
                flexDirection: 'column',
                alignItems: 'center',
                gap: 2,
                maxWidth: 420,
                width: '100%',
            }}>
                <FolderOpenIcon sx={{ fontSize: 48, color: 'text.secondary', opacity: 0.5 }} />
                <Typography variant="body1" color="text.secondary" textAlign="center">
                    {t('upload.localFolderHint', { defaultValue: 'Select a folder on your computer to browse and import data files.' })}
                </Typography>

                <FormControlLabel
                    control={
                        <Checkbox
                            checked={recursive}
                            onChange={(e) => setRecursive(e.target.checked)}
                            size="small"
                        />
                    }
                    label={
                        <Typography variant="body2">
                            {t('upload.includeSubfolders', { defaultValue: 'Include subfolders' })}
                        </Typography>
                    }
                />

                {showManualInput ? (
                    /* Text input fallback when native dialog is unavailable */
                    <Box sx={{ display: 'flex', gap: 1, width: '100%', alignItems: 'flex-start' }}>
                        <TextField
                            fullWidth
                            size="small"
                            placeholder={t('upload.folderPathPlaceholder', { defaultValue: '/path/to/your/data/folder' })}
                            value={manualPath}
                            onChange={(e) => setManualPath(e.target.value)}
                            onKeyDown={(e) => { if (e.key === 'Enter') handleManualConnect(); }}
                            sx={{ '& .MuiInputBase-input': { fontSize: '0.875rem' } }}
                        />
                        <Button
                            variant="contained"
                            onClick={handleManualConnect}
                            disabled={loading || !manualPath.trim()}
                            startIcon={loading ? <CircularProgress size={16} color="inherit" /> : undefined}
                            sx={{ textTransform: 'none', whiteSpace: 'nowrap' }}
                        >
                            {t('upload.connect', { defaultValue: 'Connect' })}
                        </Button>
                    </Box>
                ) : (
                    <Button
                        variant="contained"
                        onClick={handleSelectFolder}
                        disabled={loading}
                        startIcon={loading ? <CircularProgress size={16} color="inherit" /> : <FolderOpenIcon />}
                        sx={{ textTransform: 'none', px: 3, py: 1 }}
                    >
                        {loading
                            ? t('upload.opening', { defaultValue: 'Opening...' })
                            : t('upload.selectFolder', { defaultValue: 'Select Folder' })}
                    </Button>
                )}

                {/* Allow switching to manual input */}
                {!showManualInput && (
                    <Link
                        component="button"
                        variant="caption"
                        color="text.secondary"
                        onClick={() => setShowManualInput(true)}
                        sx={{ fontSize: '0.75rem', textDecoration: 'none', '&:hover': { textDecoration: 'underline' } }}
                    >
                        {t('upload.orTypePath', { defaultValue: 'or type a path manually' })}
                    </Link>
                )}

                {error && (
                    <Typography variant="body2" color="error" textAlign="center" sx={{ mt: 1 }}>
                        {error}
                    </Typography>
                )}
            </Box>
        </Box>
    );
};

// Re-export ConnectorInstance from shared types for backward compatibility
export { type ConnectorInstance } from '../components/ComponentType';

// Map connector source_type (class name) to i18n key suffix
const CONNECTOR_TYPE_KEY_MAP: Record<string, string> = {
    SampleDatasetsLoader: 'sample_datasets',
    MySQLDataLoader: 'mysql',
    PostgreSQLDataLoader: 'postgresql',
    MSSQLDataLoader: 'mssql',
    CosmosDBDataLoader: 'cosmosdb',
    MongoDBDataLoader: 'mongodb',
    BigQueryDataLoader: 'bigquery',
    SnowflakeDataLoader: 'snowflake',
    AthenaDataLoader: 'athena',
    KustoDataLoader: 'kusto',
    SupersetLoader: 'superset',
    AzureBlobDataLoader: 'azure_blob',
    S3DataLoader: 's3',
    LocalFolderDataLoader: 'local_folder',
};

function getConnectorTypeDescription(sourceType: string, connected: boolean, t: (key: string, options?: any) => string): string {
    const keySuffix = CONNECTOR_TYPE_KEY_MAP[sourceType];
    if (keySuffix) {
        const typeDesc = t(`upload.connectorDesc.${keySuffix}`);
        return connected ? typeDesc : t('upload.connectorDisconnected', { defaultValue: 'Not connected' });
    }
    return connected
        ? sourceType || t('upload.connectorConnected', { defaultValue: 'Connected' })
        : t('upload.connectorDisconnected', { defaultValue: 'Not connected' });
}

// Reusable Data Load Menu Component
export interface DataLoadMenuProps {
    onSelectTab: (tab: UploadTabType) => void;
    /**
     * Optional override for connector-card clicks. When provided, clicking a
     * `connector:${id}` card calls this with the full `ConnectorInstance`
     * instead of routing through `onSelectTab`. Used by the dialog/page so
     * already-connected connectors hand off to the data-source sidebar
     * instead of opening an in-dialog catalog tab.
     */
    onSelectConnector?: (connector: ConnectorInstance) => void;
    mode?: 'menu' | 'browse';
    serverConfig?: { WORKSPACE_BACKEND?: string; IS_LOCAL_MODE?: boolean; DISABLE_DATA_CONNECTORS?: boolean };
    connectors?: ConnectorInstance[];
    /** Hand data finding to the agent: start (or continue) the session's chat with a request for help. */
    onAskAgent?: (prompt: string) => void;
}

export const DataLoadMenu: React.FC<DataLoadMenuProps> = ({ 
    onSelectTab, 
    onSelectConnector,
    mode = 'menu',
    serverConfig = { WORKSPACE_BACKEND: 'local' },
    connectors = [],
    onAskAgent,
}) => {
    const theme = useTheme();
    const { t } = useTranslation();

    // Data connections — persistent configured sources (databases, services, etc.)
    const connectionSources: Array<{ value: UploadTabType; title: string; description: string; icon: React.ReactNode; disabled: boolean; variant?: 'data' | 'action'; tooltip?: React.ReactNode }> = [
        // Per-connector cards — all instances
        ...connectors.map((conn) => {
            const isLocalFolder = conn.source_type === 'LocalFolderDataLoader' || conn.id.startsWith('local_folder');
            const folderPath = isLocalFolder ? (conn.pinned_params?.root_dir || '') : '';
            // Show only the tail of the path on the card (privacy-friendly
            // for screenshots), with the home-collapsed full path on hover.
            const folderDisplay = displayPath(folderPath, 2);
            const folderTooltip = displayPath(folderPath);
            const isConnected = !!conn.connected || !!conn.sso_auto_connect;
            const statusLabel = isConnected
                ? t('upload.connectorConnected')
                : t('upload.connectorNotConnected', { defaultValue: 'Not connected' });
            // A connector is its type plus which instance it points at; fall back to
            // the generic type blurb for loaders that have no identifying params.
            const identity = conn.connection_identity || (isLocalFolder ? folderDisplay : '');
            const detail = identity
                || getConnectorTypeDescription(conn.source_type, conn.connected, t);
            const tooltipIdentity = isLocalFolder ? folderTooltip : identity;
            const tooltipLines = Array.from(new Set(
                [conn.type_name, tooltipIdentity || (isConnected ? detail : '')].filter(Boolean)
            ));
            return {
                value: `connector:${conn.id}` as UploadTabType,
                title: conn.display_name,
                description: detail,
                // The label already names the source, so the glyph carries the
                // one thing it can't: whether we can reach it.
                icon: (
                    <Box sx={{
                        width: 7, height: 7, borderRadius: '50%', flexShrink: 0,
                        bgcolor: isConnected ? 'success.main' : 'error.main',
                    }} />
                ),
                disabled: false,
                // A disconnected connector's description is its status, and a short
                // folder path is already shown in full — so drop repeated segments.
                tooltip: (
                    <Box>
                        <Box component="span" sx={{ display: 'block' }}>{statusLabel}</Box>
                        {tooltipLines.length > 0 && (
                            <Box component="ul" sx={{ mt: 0.25, mb: 0, pl: 2 }}>
                                {tooltipLines.map((line) => (
                                    <Box
                                        component="li"
                                        key={line}
                                        sx={{ overflowWrap: 'anywhere', '& + &': { mt: 0.25 } }}
                                    >
                                        {line}
                                    </Box>
                                ))}
                            </Box>
                        )}
                    </Box>
                ),
            };
        }),
    ];

    // "Add data" actions shown to the right of the connected sources (after a
    // divider): one-off file upload, link a local folder, add a database.
    const connectorActionSources: Array<{ value: UploadTabType; title: string; description: string; icon: React.ReactNode; disabled: boolean; variant?: 'data' | 'action' }> = [
        // One-off file upload — fast, deterministic path that skips the agent.
        {
            value: 'upload' as UploadTabType,
            title: t('upload.uploadData', { defaultValue: 'Upload data' }),
            description: t('upload.uploadFileDesc'),
            icon: <UploadFileIcon />,
            disabled: false,
            variant: 'action' as const,
        },
        // "Local Folder" card (action variant, local mode only)
        ...(serverConfig?.IS_LOCAL_MODE && !serverConfig.DISABLE_DATA_CONNECTORS ? [{
            value: 'local-folder' as UploadTabType,
            title: t('upload.localFolder', { defaultValue: 'Link local folder' }),
            description: t('upload.localFolderDesc', { defaultValue: 'Connect to a local folder for fast imports' }),
            icon: <CreateNewFolderIcon />,
            disabled: false,
            variant: 'action' as const,
        }] : []),
        // "Add Connection" card (action variant)
        ...(!serverConfig?.DISABLE_DATA_CONNECTORS ? [{
            value: 'add-connection' as UploadTabType,
            title: t('upload.addConnection', { defaultValue: 'Connect databases' }),
            description: t('upload.addConnectionDesc', { defaultValue: 'Create a persistent database connection' }),
            icon: <AddIcon />,
            disabled: false,
            variant: 'action' as const,
        }] : []),
    ];

    // Route connector-card clicks to onSelectConnector when provided so the
    // dialog/page can hand off to the data-source sidebar instead of opening
    // an in-dialog catalog tab. Non-connector cards always go through
    // onSelectTab.
    const handleConnectionClick = (sourceValue: UploadTabType) => {
        if (typeof sourceValue === 'string' && sourceValue.startsWith('connector:') && onSelectConnector) {
            const connId = sourceValue.slice('connector:'.length);
            const conn = connectors.find(c => c.id === connId);
            if (conn) {
                onSelectConnector(conn);
                return;
            }
        }
        onSelectTab(sourceValue);
    };

    if (mode === 'menu') {
        // One level: add data, or open a source straight to its tables (sources switch from the open source's title).
        const sourcesLabel = t('upload.dataSources', { defaultValue: 'Data sources' });
        return (
            <Box sx={{ width: '100%', maxWidth: 760, mx: 'auto', display: 'flex', flexDirection: 'column', gap: 3 }}>
                <Box sx={{ display: 'flex', justifyContent: 'center', flexWrap: 'wrap', gap: 1.5 }}>
                    <Button variant="contained" disableElevation startIcon={<UploadFileIcon />} onClick={() => onSelectTab('upload')}
                        sx={{ textTransform: 'none' }}>
                        {t('upload.uploadFiles', { defaultValue: 'Upload files' })}
                    </Button>
                    {!serverConfig?.DISABLE_DATA_CONNECTORS && <Button variant="outlined" startIcon={<AddIcon />}
                        onClick={() => onSelectTab('add-connection')} sx={{ textTransform: 'none' }}>
                        {t('upload.addConnection', { defaultValue: 'Connect databases' })}
                    </Button>}
                </Box>
                {connectors.length > 0 && <Divider />}
                {connectors.length > 0 && <Box component="section" aria-label={sourcesLabel}>
                    <Typography component="h2" sx={cardSectionTitleSx}>{sourcesLabel}</Typography>
                    {/* Plain entries in the sidebar's row style, as many columns as fit. */}
                    <Box sx={{ display: 'grid', gridTemplateColumns: 'repeat(auto-fill, minmax(min(100%, 220px), 1fr))', columnGap: 1, rowGap: 0.25 }}>
                        {connectors.map(conn => {
                            const connected = !!conn.connected || !!conn.sso_auto_connect;
                            const status = connected ? t('upload.connectorConnected', { defaultValue: 'Connected' })
                                : t('upload.connectorNotConnected', { defaultValue: 'Not connected' });
                            return <ButtonBase key={conn.id} aria-label={conn.display_name} title={conn.type_name || undefined}
                                onClick={() => handleConnectionClick(`connector:${conn.id}` as UploadTabType)}
                                sx={{ ...sidebarRowSx, borderRadius: 1, textAlign: 'left', justifyContent: 'flex-start',
                                    '&.Mui-focusVisible': { outline: '2px solid', outlineColor: 'primary.main', outlineOffset: -2 },
                                    '& .MuiSvgIcon-root': { fontSize: iconVar.md, color: 'text.secondary', flexShrink: 0 } }}>
                                {getConnectorIcon(conn.icon)}
                                <Typography component="span" noWrap sx={{ ...sidebarRowTitleSx, fontSize: textVar.md, fontWeight: weight(400) }}>
                                    {conn.display_name}
                                </Typography>
                                <Box component="span" role="img" aria-label={status}
                                    sx={{ width: 6, height: 6, borderRadius: '50%', flexShrink: 0, bgcolor: connected ? 'success.main' : 'error.main' }} />
                            </ButtonBase>;
                        })}
                    </Box>
                </Box>}
                {onAskAgent && <Button variant="text" endIcon={<ArrowForwardIcon />} sx={{ alignSelf: 'center', textTransform: 'none' }}
                    onClick={() => onAskAgent(t('upload.askAgentPrompt', { defaultValue: "I'd like help finding and loading data." }))}>
                    {t('upload.askAgentTip', { defaultValue: 'Ask the agent to find and load data' })}
                </Button>}
            </Box>
        );
    }

    return (
        <Box sx={{ 
            width: '100%',
            display: 'flex',
            flexDirection: 'column',
            gap: 4,
            mx: 0,
            textAlign: 'left',
        }}>
            <Box sx={{ width: '100%', maxWidth: HERO_WIDTH, alignSelf: 'center', display: 'flex', flexDirection: 'column', gap: 1 }}>
                {/* Row 1 — connected data sources (as lightweight links):
                    the already-connected instances. The "add a connection"
                    actions live on their own row below so they read as
                    primary calls-to-action rather than list items. */}
                <Box sx={{
                    display: 'flex',
                    flexWrap: 'wrap',
                    alignItems: 'center',
                    columnGap: 1.5,
                    rowGap: 0.75,
                }}>
                    <Typography
                        variant="body2"
                        sx={{ fontSize: '0.8rem', fontWeight: weight(600), color: alpha(theme.palette.text.primary, 0.72), mr: 0.25, flexShrink: 0 }}
                    >
                        {t('upload.dataSourcesLabel', { defaultValue: 'Connected to:' })}
                    </Typography>
                    {connectionSources.map((source) => (
                        <SourceLink
                            key={source.value}
                            icon={source.icon}
                            title={source.title}
                            description={source.description}
                            onClick={() => handleConnectionClick(source.value)}
                            disabled={source.disabled}
                            tooltip={source.tooltip}
                        />
                    ))}
                </Box>

                {/* Row 2 — add-a-source actions use the same lightweight link
                    style as connected sources; the row label provides hierarchy. */}
                <Box sx={{
                    display: 'flex',
                    flexWrap: 'wrap',
                    alignItems: 'center',
                    columnGap: 1.5,
                    rowGap: 0.75,
                }}>
                    <Typography
                        variant="body2"
                        sx={{ fontSize: '0.8rem', fontWeight: weight(600), color: alpha(theme.palette.text.primary, 0.72), mr: 0.25, flexShrink: 0 }}
                    >
                        {t('upload.addSourceLabel', { defaultValue: 'Add data:' })}
                    </Typography>
                    {connectorActionSources.map((source) => (
                        <SourceLink
                            key={source.value}
                            icon={source.icon}
                            title={source.title}
                            description={source.description}
                            onClick={() => handleConnectionClick(source.value)}
                            disabled={source.disabled}
                        />
                    ))}
                </Box>
            </Box>
        </Box>
    );
};

// ---------------------------------------------------------------------------
// AddConnectionPanel — left sidebar lists loader types, right shows DataLoaderForm
// ---------------------------------------------------------------------------

interface LoaderType {
    type: string;
    name: string;
    params: Array<{name: string; type: string; required: boolean; default?: string | number | boolean; options?: string[]; advanced?: boolean; description?: string; sensitive?: boolean; tier?: 'connection' | 'auth' | 'filter'}>;
    hierarchy: Array<{key: string; label: string}>;
    auth_mode?: string;
    auth_paths?: ConnectorAuthPath[];
    auth_instructions?: string;
    delegated_login?: { login_url: string; label?: string; params?: string[] } | null;
    source?: 'plugin' | 'builtin';
    source_path?: string | null;
}

interface PluginsInfo {
    dir: string;
    enabled: boolean;
    reason: string;
    loaded: Array<{ type: string; name: string; source_path: string }>;
    errors: Array<{ file: string; reason: string; kind: string }>;
}

const ConnectorTypePicker: React.FC<{
    loaderTypes: Pick<LoaderType, 'type' | 'name' | 'source' | 'source_path'>[];
    selectedType: string;
    onSelect: (type: string) => void;
    disabledLoaders?: Record<string, { install_hint: string }>;
}> = ({ loaderTypes, selectedType, onSelect, disabledLoaders = {} }) => {
    const { t } = useTranslation();
    // A picker of types, not a list of objects: plain rows, with the selection as a tint rather than a card.
    const itemSx = (selected: boolean) => ({
        display: 'flex', alignItems: 'center', gap: 0.75, flexShrink: 0,
        width: { xs: 'auto', sm: '100%' }, minWidth: { xs: 'max-content', sm: 0 },
        px: 1, py: 0.625, borderRadius: 1, fontSize: textVar.sm, textAlign: 'left',
        color: selected ? 'primary.main' : 'text.primary', fontWeight: selected ? weight(500) : weight(400),
        bgcolor: selected ? (theme: Theme) => alpha(theme.palette.primary.main, 0.08) : 'transparent',
        transition: 'background-color 120ms ease',
        '&:hover': { bgcolor: selected ? undefined : 'action.hover' },
        '&.Mui-focusVisible': { outline: '2px solid', outlineColor: 'primary.main', outlineOffset: -2 },
        '& .MuiSvgIcon-root': { fontSize: iconVar.md, color: selected ? 'primary.main' : (theme: Theme) => alpha(theme.palette.text.primary, 0.75) },
    });
    return <ListDetailList role="group" gap={0.25} aria-label={t('upload.dataSourceTypes', { defaultValue: 'Data Sources' })}>
        {[...loaderTypes].sort((first, second) => connectorSortOrder(first.type, second.type)).map((loader, index, sorted) => {
            const isPlugin = loader.source === 'plugin';
            const category = connectorCategory(loader.type);
            const header = (index === 0 || connectorCategory(sorted[index - 1].type) !== category) && <Typography
                key={`group-${category}`} role="presentation" sx={{
                    display: { xs: 'none', sm: 'block' }, px: 1, pt: index === 0 ? 0.25 : 1.25, pb: 0.25,
                    fontSize: textVar.xs, color: 'text.secondary',
                    overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap', flexShrink: 0,
                }}>
                {t(`upload.connectorGroups.${category}`)}
            </Typography>;
            const button = <ButtonBase
                key={loader.type}
                aria-pressed={selectedType === loader.type}
                onClick={() => onSelect(loader.type)}
                sx={itemSx(selectedType === loader.type)}
            >
                {getConnectorIcon(loader.type)}
                <Box component="span" title={loader.name} sx={{ flex: 1, minWidth: 0, textAlign: 'left',
                    overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' }}>{loader.name}</Box>
                {isPlugin && <Box component="span" sx={{
                    px: 0.5, fontSize: textVar.xxs, color: 'text.secondary', flexShrink: 0,
                    bgcolor: ink(0.045), borderRadius: 0.5, lineHeight: 1.6,
                }}>plugin</Box>}
            </ButtonBase>;
            const item = isPlugin ? <Tooltip key={loader.type} title={`External plugin loaded from ${loader.source_path}`} placement="right" arrow>
                {button}
            </Tooltip> : button;
            return header ? [header, item] : item;
        })}
        {Object.entries(disabledLoaders).sort(([first], [second]) => connectorSortOrder(first, second)).map(([name, { install_hint }]) => (
            <Tooltip key={name} title={install_hint} placement="right" arrow>
                <Box component="span" sx={{ display: 'flex', flexShrink: 0 }}>
                    <ButtonBase disabled sx={{ ...itemSx(false), width: '100%', color: 'text.disabled',
                        '& .MuiSvgIcon-root': { fontSize: iconVar.md, opacity: 0.4 } }}>
                        {getConnectorIcon(name)}
                        <Box component="span" sx={{ flex: 1, minWidth: 0, overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' }}>{name}</Box>
                    </ButtonBase>
                </Box>
            </Tooltip>
        ))}
    </ListDetailList>;
};

export const ConnectorSetupForm: React.FC<{
    loaderTypes: Omit<LoaderType, 'hierarchy'>[];
    selectedType: string;
    onSelectType?: (type: string) => void;
    disabledLoaders?: Record<string, { install_hint: string }>;
    pluginsInfo?: PluginsInfo | null;
    connectionProperties?: {
        displayName: string;
        description: string;
        onDisplayNameChange: (value: string) => void;
        onDescriptionChange: (value: string) => void;
    };
    formProps?: Omit<React.ComponentProps<typeof DataLoaderForm>, 'dataLoaderType' | 'paramDefs' | 'authInstructions' | 'authMode' | 'authPaths' | 'delegatedLogin' | 'formTitle' | 'formFieldsBefore'> & { dataLoaderType?: string };
    children?: React.ReactNode;
}> = ({ loaderTypes, selectedType, onSelectType, disabledLoaders, pluginsInfo, connectionProperties, formProps, children }) => {
    const { t } = useTranslation();
    const fieldId = React.useId();
    const selectedLoader = loaderTypes.find(loader => loader.type === selectedType);
    const propertyFields = connectionProperties && <Box sx={{ display: 'grid', gap: 1.5 }}>
        {[{ label: 'Display name', value: connectionProperties.displayName, onChange: connectionProperties.onDisplayNameChange },
          { label: 'Description', value: connectionProperties.description, onChange: connectionProperties.onDescriptionChange }].map(field =>
            <Box key={field.label}>
                <Typography component="label" htmlFor={`${fieldId}-${field.label.replaceAll(' ', '-')}`} sx={{ display: 'block', fontSize: '0.8125rem', fontWeight: weight(500), lineHeight: 1.4, mb: 0.5 }}>{field.label}</Typography>
                <TextField id={`${fieldId}-${field.label.replaceAll(' ', '-')}`} size="small" fullWidth value={field.value}
                    sx={{ '& .MuiInputBase-root': { fontSize: '0.8125rem' } }} onChange={event => field.onChange(event.target.value)} />
            </Box>)}
    </Box>;
    return <Box sx={{ display: 'flex', flexDirection: { xs: 'column', sm: 'row' }, width: '100%', height: '100%', minHeight: 0, overflow: 'hidden' }}>
        {onSelectType && <ConnectorTypePicker loaderTypes={loaderTypes} selectedType={selectedType}
            onSelect={onSelectType} disabledLoaders={disabledLoaders} />}
        <Box sx={{ flex: 1, minWidth: 0, overflow: 'auto', p: 0 }}>
            {pluginsInfo && pluginsInfo.errors.length > 0 && <Box sx={{ px: 2, pt: 1.5 }}>
                <Alert severity="error" variant="outlined" sx={{ mb: 1, fontSize: textVar.xs, py: 0.5 }}>
                    <AlertTitle sx={{ fontSize: textVar.sm, fontWeight: weight(600), mb: 0.5 }}>
                        {pluginsInfo.errors.length} plugin{pluginsInfo.errors.length === 1 ? '' : 's'} rejected
                    </AlertTitle>
                    {pluginsInfo.errors.map((error, index) => <Box key={index} sx={{ fontSize: textVar.xs, lineHeight: 1.4 }}>
                        <code style={{ fontSize: textVar.xxs }}>{error.file.split('/').pop()}</code>: {error.reason}
                    </Box>)}
                </Alert>
            </Box>}
            {children || (selectedLoader || connectionProperties ? <Box sx={{ display: 'flex', flexDirection: 'column', height: '100%' }}>
                <ScrollFadeContainer sx={{ px: { xs: 2, md: 3 }, pt: 2, pb: 7 }} resetKey={selectedType}>
                    {selectedLoader && formProps ? <DataLoaderForm
                        key={formProps.dataLoaderType || selectedType}
                        {...formProps}
                        dataLoaderType={formProps.dataLoaderType || selectedType}
                        loaderType={selectedType}
                        paramDefs={selectedLoader.params}
                        authInstructions={selectedLoader.auth_instructions || ''}
                        delegatedLogin={selectedLoader.delegated_login}
                        authMode={selectedLoader.auth_mode}
                        authPaths={selectedLoader.auth_paths}
                        formFieldsBefore={propertyFields}
                        formTitle={!connectionProperties && t('upload.createConnectionTo', {
                            name: selectedLoader.name,
                            defaultValue: 'Create a connection to {{name}}',
                        })}
                    /> : propertyFields}
                </ScrollFadeContainer>
            </Box> : <Box sx={{ display: 'flex', alignItems: 'center', justifyContent: 'center', height: '100%', color: 'text.disabled' }}>
                <Typography variant="body2" sx={{ fontStyle: 'italic', fontSize: textVar.sm }}>
                    {t('upload.selectDataSourceType', { defaultValue: 'Select a data source type' })}
                </Typography>
            </Box>)}
        </Box>
    </Box>;
};

const AddConnectionPanel: React.FC<{
    onCreated: (connector: ConnectorInstance) => void;
    initialType?: string;
    onAskAgent?: (prompt: string) => void;
}> = ({ onCreated, initialType, onAskAgent }) => {
    const { t } = useTranslation();
    const disableConnectors = useSelector(
        (state: DataFormulatorState) => state.serverConfig.DISABLE_DATA_CONNECTORS,
    );
    const [loaderTypes, setLoaderTypes] = useState<LoaderType[]>([]);
    const [disabledLoaders, setDisabledLoaders] = useState<Record<string, {install_hint: string}>>({});
    const [pluginsInfo, setPluginsInfo] = useState<PluginsInfo | null>(null);
    const [selectedType, setSelectedType] = useState<string>('');
    const dispatch = useDispatch<AppDispatch>();
    const identityKey = useSelector((state: DataFormulatorState) => `${state.identity.type}:${state.identity.id}`);
    // Track the created connector ID so DataLoaderForm can use it
    const createdIdRef = useRef<string | null>(null);
    const provisionalIdRef = useRef<string | null>(null);

    useEffect(() => {
        createdIdRef.current = null;
        provisionalIdRef.current = null;
    }, [identityKey]);

    // Fetch available loader types
    useEffect(() => {
        if (disableConnectors) return;
        apiRequest<any>(CONNECTOR_URLS.DATA_LOADERS, { method: 'GET' })
            .then(({ data }) => {
                setLoaderTypes(data.loaders || []);
                setDisabledLoaders(data.disabled || {});
                setPluginsInfo(data.plugins || null);
                if (data.loaders?.length > 0) {
                    // Honor a requested pre-selection (e.g. the "Link local
                    // folder" entry point) when that loader is available;
                    // otherwise fall back to the first loader.
                    const preferred = initialType
                        ? data.loaders.find((l: LoaderType) => l.type === initialType)
                        : undefined;
                    const chosen = preferred || data.loaders[0];
                    setSelectedType(chosen.type);
                }
            })
            .catch(() => { /* loader types unavailable — form will be empty */ });
    }, [disableConnectors, initialType]);

    const selectedLoader = loaderTypes.find(l => l.type === selectedType);

    const handleSelectLoader = (type: string) => {
        setSelectedType(type);
        createdIdRef.current = null;
    };

    // Called by DataLoaderForm before connecting — creates the connector and returns its ID
    const handleBeforeConnect = useCallback(async (params: Record<string, any>): Promise<string> => {
        // If already created (e.g. retry after failed connect), reuse the ID
        if (createdIdRef.current) return createdIdRef.current;

        const { data } = await apiRequest<any>(CONNECTOR_URLS.CREATE, {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({
                loader_type: selectedType,
                display_name: deriveConnectorDisplayName(selectedLoader?.name || selectedType, params),
                icon: selectedType,
                params,
                connect_params: {},
                persist: true,
            }),
        });
        createdIdRef.current = data.id;
        provisionalIdRef.current = data.id;
        return data.id;
    }, [selectedType, selectedLoader]);

    const handleConnectionFailed = useCallback(async () => {
        const connectorId = provisionalIdRef.current;
        if (!connectorId) return;
        provisionalIdRef.current = null;
        createdIdRef.current = null;
        try {
            await apiRequest(CONNECTOR_URLS.DELETE(connectorId), { method: 'DELETE' });
        } catch (error) {
            console.warn('Failed to remove unverified connector', connectorId, error);
        }
    }, []);

    const handleConnected = useCallback(async () => {
        const cid = createdIdRef.current;
        provisionalIdRef.current = null;
        if (!cid) return;
        try {
            const { data: listData } = await apiRequest<any>(CONNECTOR_URLS.LIST, { method: 'GET' });
            const created = (listData.connectors || []).find((connector: ConnectorInstance) => connector.id === cid);
            if (created) {
                onCreated({ ...created, connected: true });
                dispatch(dfActions.addMessages({
                    timestamp: Date.now(), component: 'connector', type: 'success',
                    value: t('upload.messages.connectedTo', { name: created.display_name, defaultValue: 'Connected to "{{name}}"' }),
                }));
            }
        } catch {
            // Connection succeeded even if list fetch fails
        }
    }, [onCreated, dispatch]);

    if (disableConnectors) {
        return <Alert severity="info" sx={{ m: 2 }}>Connection creation is disabled by the administrator. Use a configured source from Browse data sources.</Alert>;
    }

    return <ConnectorSetupForm loaderTypes={loaderTypes} selectedType={selectedType} onSelectType={handleSelectLoader}
        disabledLoaders={disabledLoaders} pluginsInfo={pluginsInfo} formProps={{
            onImport: () => {},
            onFinish: (status, message) => {
                dispatch(dfActions.addMessages({
                    timestamp: Date.now(), component: 'connector',
                    type: status === 'success' ? 'success' : 'error', value: message,
                }));
            },
            onConnected: handleConnected,
            onBeforeConnect: handleBeforeConnect,
            onConnectionFailed: handleConnectionFailed,
            onAskAgent,
        }}>
        {selectedLoader && selectedType === 'local_folder' && <LocalFolderPanel onConnectorCreated={onCreated} />}
    </ConnectorSetupForm>;
};

export interface UnifiedDataUploadDialogProps {
    open: boolean;
    onClose: () => void;
    onStartChat?: (prompt: string, images: string[], attachments: string[]) => void;
    initialTab?: UploadTabType;
    /** Catalog path to preselect when opening a connector tab. */
    initialTablePath?: string[];
    onConnectorsChanged?: () => void;
}

export const UnifiedDataUploadDialog: React.FC<UnifiedDataUploadDialogProps> = ({
    open,
    onClose,
    onStartChat,
    initialTab = 'menu',
    initialTablePath,
    onConnectorsChanged,
}) => {
    const theme = useTheme();
    const { t } = useTranslation();
    const dispatch = useDispatch<AppDispatch>();
    const existingTables = useSelector(dfSelectors.getAllTables);
    const serverConfig = useSelector((state: DataFormulatorState) => state.serverConfig);
    const activeWorkspace = useSelector((state: DataFormulatorState) => state.activeWorkspace);
    const identityKey = useSelector((state: DataFormulatorState) => `${state.identity.type}:${state.identity.id}`);
    const existingNames = new Set(existingTables.map(t => t.id));

    // 'local-folder' is no longer a dedicated tab — it opens the Add Connection
    // panel with the local_folder loader pre-selected.
    const [activeTab, setActiveTab] = useState<UploadTabType>(
        initialTab === 'menu' ? 'menu' : (initialTab === 'local-folder' ? 'add-connection' : initialTab)
    );
    const [addConnectionInitialType, setAddConnectionInitialType] = useState<string | undefined>(
        initialTab === 'local-folder' ? 'local_folder' : undefined,
    );
    const fileInputRef = useRef<HTMLInputElement>(null);
    const urlInputRef = useRef<HTMLInputElement>(null);

    // Connector instances fetched from GET /api/connectors
    const [connectorInstances, setConnectorInstances] = useState<ConnectorInstance[]>([]);
    const [connectorListLoading, setConnectorListLoading] = useState(false);
    const [connectorListError, setConnectorListError] = useState('');
    const [connectorPendingDelete, setConnectorPendingDelete] = useState<ConnectorInstance | null>(null);
    const [connectorNameDraft, setConnectorNameDraft] = useState('');
    const [renameOpen, setRenameOpen] = useState(false);

    // Fetch connector list when dialog opens
    const refreshConnectors = useCallback(() => {
        setConnectorListLoading(true);
        setConnectorListError('');
        apiRequest<any>(CONNECTOR_URLS.LIST, { method: 'GET' })
            .then(({ data }) => setConnectorInstances(data.connectors || []))
            .catch(error => setConnectorListError(error instanceof Error ? error.message : String(error)))
            .finally(() => setConnectorListLoading(false));
    }, []);

    useEffect(() => {
        if (open) {
            setConnectorInstances([]);
            refreshConnectors();
        }
    }, [open, refreshConnectors, identityKey]);

    // Storage is determined by backend config — no user toggle
    const isEphemeral = serverConfig.WORKSPACE_BACKEND === 'ephemeral';
    const storeOnServer = true;

    // Paste tab state
    const [pasteContent, setPasteContent] = useState<string>("");
    const [isLargeContent, setIsLargeContent] = useState<boolean>(false);
    const [showFullContent, setShowFullContent] = useState<boolean>(false);
    
    // File preview state
    const [filePreviewTables, setFilePreviewTables] = useState<DictTable[] | null>(null);
    const [filePreviewLoading, setFilePreviewLoading] = useState<boolean>(false);
    const [filePreviewError, setFilePreviewError] = useState<string | null>(null);
    const [filePreviewFiles, setFilePreviewFiles] = useState<File[]>([]);
    const [filePreviewTableFiles, setFilePreviewTableFiles] = useState<File[]>([]);
    const [filePreviewWorkspaceFiles, setFilePreviewWorkspaceFiles] = useState<File[]>([]);
    const [filePreviewActiveIndex, setFilePreviewActiveIndex] = useState<number>(0);
    const [showSelectedFileTablePreview, setShowSelectedFileTablePreview] = useState(false);
    const [selectedWorkspacePreviewFile, setSelectedWorkspacePreviewFile] = useState<File | null>(null);
    const [isDragOver, setIsDragOver] = useState<boolean>(false);

    // URL tab state (separate from file upload)
    const [tableURL, setTableURL] = useState<string>("");
    const [urlAutoRefresh, setUrlAutoRefresh] = useState<boolean>(false);
    const [urlRefreshInterval, setUrlRefreshInterval] = useState<number>(60); // default 60 seconds
    const [urlPreviewTables, setUrlPreviewTables] = useState<DictTable[] | null>(null);
    const [urlPreviewLoading, setUrlPreviewLoading] = useState<boolean>(false);
    const [urlPreviewError, setUrlPreviewError] = useState<string | null>(null);
    const [urlPreviewActiveIndex, setUrlPreviewActiveIndex] = useState<number>(0);
    
    // Example URLs state
    const [exampleUrls, setExampleUrls] = useState<Array<{ label: string; url: string; refreshSeconds: number; resetUrl?: string }>>([]); 

    // Loading state for table loading (file/URL/paste)
    const [tableLoading, setTableLoading] = useState<boolean>(false);

    // Constants
    const LARGE_CONTENT_THRESHOLD = 50000;

    // Update active tab when initialTab changes
    useEffect(() => {
        if (open) {
            setActiveTab(initialTab === 'menu' ? 'menu' : (initialTab === 'local-folder' ? 'add-connection' : initialTab));
            setAddConnectionInitialType(initialTab === 'local-folder' ? 'local_folder' : undefined);
        }
    }, [initialTab, open]);

    // When entering a connector tab, seed Redux's connect-params for that
    // connector from its saved `pinned_params` so the form shows the
    // existing connection details (host/db/etc) instead of an empty form.
    // Sensitive fields (password, tokens) are never returned by the backend
    // so they stay empty for re-entry.
    useEffect(() => {
        if (!open || !activeTab.startsWith('connector:')) return;
        const connId = activeTab.slice('connector:'.length);
        const conn = connectorInstances.find(c => c.id === connId);
        if (!conn) return;
        if (Object.keys(conn.pinned_params || {}).length === 0) return;
        dispatch(dfActions.updateDataLoaderConnectParams({
            dataLoaderType: connId,
            params: { ...conn.pinned_params },
        }));
        // We deliberately seed only on tab entry — subsequent edits stay in
        // Redux as the user types.
         
    }, [open, activeTab, connectorInstances]);


    // Load example URLs for the URL tab. The demo-stream/info endpoint
    // returns plain JSON (no {status:'success', data:...} envelope), so we
    // bypass apiRequest's envelope check and call fetch directly.
    useEffect(() => {
        if (!(open && activeTab === 'url')) return;
        let cancelled = false;
        fetch(`${window.location.origin}/api/demo-stream/info`)
            .then(r => r.ok ? r.json() : Promise.reject(new Error(`HTTP ${r.status}`)))
            .then((data) => {
                if (cancelled) return;
                const demoExamples = (data.demo_examples || [])
                    .map((ex: any) => ({
                        label: ex.name,
                        url: ex.url,
                        refreshSeconds: ex.refresh_seconds || 60,
                        resetUrl: ex.reset_url || undefined,
                    }));
                setExampleUrls(demoExamples);
            })
            .catch((err) => {
                if (!cancelled) console.error('Failed to load demo examples:', err);
            });
        return () => { cancelled = true; };
    }, [open, activeTab]);

    const handleClose = useCallback(() => {
        // Reset state when closing
        setPasteContent("");
        setIsLargeContent(false);
        setShowFullContent(false);
        setFilePreviewTables(null);
        setFilePreviewLoading(false);
        setFilePreviewError(null);
        setFilePreviewFiles([]);
        setFilePreviewTableFiles([]);
        setFilePreviewWorkspaceFiles([]);
        setShowSelectedFileTablePreview(false);
        setSelectedWorkspacePreviewFile(null);
        // Reset URL tab state
        setTableURL("");
        setUrlAutoRefresh(false);
        setUrlRefreshInterval(60);
        setUrlPreviewTables(null);
        setUrlPreviewLoading(false);
        setUrlPreviewError(null);
        setUrlPreviewActiveIndex(0);
        setExampleUrls([]);
        onClose();
    }, [onClose]);

    const handleStartChat = useCallback((text: string, images: string[], attachments: string[]) => {
        if (activeWorkspace?.readOnly) return;
        if (onStartChat) {
            onStartChat(text, images, attachments);
        } else {
            // Queuing the task is what turns a provisional workspace into a session; open one first if there is none.
            dispatch(ensureActiveWorkspace());
            dispatch(dfActions.queueAnalystTask({ text, images, attachments }));
        }
        handleClose();
    }, [onStartChat, handleClose, activeWorkspace?.readOnly, dispatch]);

    const handleAskAgent = useCallback((prompt: string) => {
        handleStartChat(prompt, [], []);
    }, [handleStartChat]);

    const handlePreviewWorkspaceFile = useCallback(async (file: File): Promise<void> => {
        setShowSelectedFileTablePreview(false);
        setSelectedWorkspacePreviewFile(file);
    }, []);

    const handlePreviewTableFile = useCallback((tableIndex: number): void => {
        setSelectedWorkspacePreviewFile(null);
        setFilePreviewActiveIndex(tableIndex);
        setShowSelectedFileTablePreview(true);
    }, []);

    // Shared file processing logic (used by both file input and drag-and-drop)
    const processUploadedFiles = useCallback((selectedFiles: File[]): void => {
        const filesToProcess = [...filePreviewFiles, ...selectedFiles].filter((file, index, files) =>
            files.findIndex(candidate =>
                candidate.name === file.name
                && candidate.size === file.size
                && candidate.lastModified === file.lastModified,
            ) === index,
        );
        setFilePreviewFiles(filesToProcess);
        setFilePreviewError(null);
        setFilePreviewTables(null);
        setFilePreviewTableFiles([]);
        setFilePreviewWorkspaceFiles([]);
        setShowSelectedFileTablePreview(false);
        setSelectedWorkspacePreviewFile(null);
        setFilePreviewLoading(true);

        const processFiles = async () => {
            const results = await Promise.all(filesToProcess.map(async file => {
                const uniqueName = getUniqueTableName(file.name, existingNames);
                const lowerName = file.name.toLowerCase();
                if (file.type === 'application/json' || lowerName.endsWith('.json')) {
                    return { file, workspaceFile: file };
                }
                const isTextFile = file.type === 'text/csv' || 
                    file.type === 'text/tab-separated-values' || 
                    file.name.endsWith('.csv') || 
                    file.name.endsWith('.tsv');
                const isExcelFile = file.type === 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet'
                    || file.type === 'application/vnd.ms-excel'
                    || lowerName.endsWith('.xlsx')
                    || lowerName.endsWith('.xls');

                if (isTextFile) {
                    try {
                        const fileType = lowerName.endsWith('.tsv')
                            ? 'text/tab-separated-values'
                            : 'text/csv';
                        const text = await readFileText(file, FILE_PREVIEW_BYTE_LIMIT);
                        const table = loadTextDataWrapper(uniqueName, text, fileType, FILE_PREVIEW_ROW_LIMIT);
                        if (table) {
                            return { file, table };
                        } else {
                            return { file, error: t('upload.errors.failedToParse', { name: file.name }) };
                        }
                    } catch {
                        return { file, error: t('upload.errors.failedToRead', { name: file.name }) };
                    }
                }

                if (isExcelFile) {
                    return { file, workspaceFile: file };
                }

                return { file, workspaceFile: file };
            }));

            const previewTables = results.flatMap(result => result.table ? [result.table] : []);
            const tableFiles = results.flatMap(result => result.table ? [result.file] : []);
            const workspaceFiles = results.flatMap(result => result.workspaceFile ? [result.workspaceFile] : []);
            const errors = results.flatMap(result => result.error ? [result.error] : []);

            setFilePreviewTables(previewTables.length > 0 ? previewTables : null);
            setFilePreviewTableFiles(tableFiles);
            setFilePreviewWorkspaceFiles(workspaceFiles);
            setFilePreviewError(errors.length > 0 ? errors.join(' ') : null);
            setFilePreviewLoading(false);

            const lastFile = filesToProcess.at(-1);
            if (lastFile) {
                const tableIndex = tableFiles.findIndex(file => file === lastFile);
                if (tableIndex >= 0) {
                    handlePreviewTableFile(tableIndex);
                } else {
                    await handlePreviewWorkspaceFile(lastFile);
                }
            }
        };

        processFiles();
     
    }, [existingNames, filePreviewFiles, handlePreviewTableFile, handlePreviewWorkspaceFile, t]);

    // File input change handler
    const handleFileInputChange = (event: React.ChangeEvent<HTMLInputElement>): void => {
        const files = event.target.files;
        if (files && files.length > 0) {
            processUploadedFiles(Array.from(files));
        }
        if (fileInputRef.current) {
            fileInputRef.current.value = '';
        }
    };

    // Drag-and-drop handlers
    const handleDragOver = useCallback((event: React.DragEvent): void => {
        event.preventDefault();
        event.stopPropagation();
    }, []);

    const handleDragEnter = useCallback((event: React.DragEvent): void => {
        event.preventDefault();
        event.stopPropagation();
        setIsDragOver(true);
    }, []);

    const handleDragLeave = useCallback((event: React.DragEvent): void => {
        event.preventDefault();
        event.stopPropagation();
        if (event.currentTarget.contains(event.relatedTarget as Node)) return;
        setIsDragOver(false);
    }, []);

    const handleFileDrop = useCallback((event: React.DragEvent): void => {
        event.preventDefault();
        event.stopPropagation();
        setIsDragOver(false);
        const files = event.dataTransfer.files;
        if (files && files.length > 0) {
            processUploadedFiles(Array.from(files));
        }
    }, [processUploadedFiles]);

    // Reset activeIndex when tables change
    useEffect(() => {
        if (filePreviewTables && filePreviewTables.length > 0) {
            if (filePreviewActiveIndex >= filePreviewTables.length) {
                setFilePreviewActiveIndex(filePreviewTables.length - 1);
            }
        } else {
            setFilePreviewActiveIndex(0);
        }
    }, [filePreviewTables, filePreviewActiveIndex]);

    const handleFileLoadSingleTable = async (): Promise<void> => {
        if (!filePreviewTables || filePreviewTables.length === 0) {
            return;
        }
        const previewTable = filePreviewTables[filePreviewActiveIndex];
        const sourceFile = filePreviewTableFiles[filePreviewActiveIndex];
        if (previewTable && sourceFile) {
            setTableLoading(true);
            try {
                const text = await readFileText(sourceFile);
                const fullTable = loadTextDataWrapper(previewTable.id, text, sourceFile.name.toLowerCase().endsWith('.tsv')
                    ? 'text/tab-separated-values'
                    : 'text/csv');
                if (!fullTable) throw new Error('Failed to parse file');
                const sourceConfig: DataSourceConfig = { type: 'file', fileName: sourceFile.name };
                await dispatch(loadTable({
                    table: { ...fullTable, source: sourceConfig },
                    file: storeOnServer ? sourceFile : undefined,
                }));
            } catch {
                setFilePreviewError(t('upload.errors.failedToRead', { name: sourceFile.name }));
                return;
            } finally {
                setTableLoading(false);
            }
            handleClose();
        }
    };

    const handleFileLoadAllTables = async (): Promise<void> => {
        if ((!filePreviewTables || filePreviewTables.length === 0) && filePreviewWorkspaceFiles.length === 0) {
            return;
        }

        setTableLoading(true);
        try {
            const fullTables = await Promise.all((filePreviewTables || []).map(async (previewTable, index) => {
                const sourceFile = filePreviewTableFiles[index];
                const text = await readFileText(sourceFile);
                const table = loadTextDataWrapper(previewTable.id, text, sourceFile.name.toLowerCase().endsWith('.tsv')
                    ? 'text/tab-separated-values'
                    : 'text/csv');
                if (!table) throw new Error(`Failed to parse ${sourceFile.name}`);
                return table;
            }));

            // When storing on server, remove frontend-only orphans from the same
            // source files (sheets that existed before but are absent in the new batch).
            const seenSourceFiles = new Set<string>();
            if (storeOnServer) {
                const newTableIds = new Set(fullTables.map(t => t.id));
                const sourceFileNames = new Set<string>();
                for (let i = 0; i < (filePreviewTables?.length || 0); i++) {
                    const fn = filePreviewTableFiles[i]?.name;
                    if (fn) sourceFileNames.add(fn);
                }
                for (const t of existingTables) {
                    if (t.source?.type === 'file' && t.source.fileName && sourceFileNames.has(t.source.fileName) && !newTableIds.has(t.id)) {
                        dispatch(dfActions.removeTableLocally(t.id));
                    }
                }
            }

            for (let i = 0; i < fullTables.length; i++) {
                const table = fullTables[i];
                const sourceFile = filePreviewTableFiles[i];
                const fileName = sourceFile?.name;
                const sourceConfig: DataSourceConfig = { type: 'file', fileName };
                const tableWithSource = { ...table, source: sourceConfig };

                const isFirstForFile = fileName ? !seenSourceFiles.has(fileName) : false;
                if (fileName) seenSourceFiles.add(fileName);

                await dispatch(loadTable({
                    table: tableWithSource,
                    file: storeOnServer ? sourceFile : undefined,
                    replaceSource: storeOnServer && isFirstForFile,
                }));
            }
            await Promise.all(filePreviewWorkspaceFiles.map(uploadWorkspaceFile));
        } catch {
            setFilePreviewError(t('upload.errors.failedToRead', { name: t('upload.selectedFiles', { defaultValue: 'selected files' }) }));
            return;
        } finally {
            setTableLoading(false);
        }
        handleClose();
    };

    const handleRemoveSelectedFile = (fileToRemove: File): void => {
        const retainedTableIndexes = filePreviewTableFiles
            .map((file, index) => file !== fileToRemove ? index : -1)
            .filter(index => index >= 0);
        setFilePreviewTables(prev => {
            if (!prev) return prev;
            const next = retainedTableIndexes.map(index => prev[index]).filter(Boolean);
            return next.length > 0 ? next : null;
        });
        setFilePreviewTableFiles(prev => prev.filter(file => file !== fileToRemove));
        setFilePreviewWorkspaceFiles(prev => prev.filter(file => file !== fileToRemove));
        setFilePreviewFiles(prev => prev.filter(file => file !== fileToRemove));
        setShowSelectedFileTablePreview(false);
        if (selectedWorkspacePreviewFile === fileToRemove) {
            setSelectedWorkspacePreviewFile(null);
        }
    };

    // Paste content handler
    const handleContentChange = useCallback((event: React.ChangeEvent<HTMLInputElement>) => {
        const newContent = event.target.value;
        setPasteContent(newContent);
        
        const isLarge = newContent.length > LARGE_CONTENT_THRESHOLD;
        setIsLargeContent(isLarge);
        
        // If switching from large to small content, ensure full content is shown
        if (!isLarge) {
            setShowFullContent(true);
        }
    }, []);

    const toggleFullContent = useCallback(() => {
        setShowFullContent(!showFullContent);
    }, [showFullContent]);

    const handlePasteSubmit = async (): Promise<void> => {
        let table: undefined | DictTable = undefined;
        
        const defaultName = (() => {
            const hashStr = pasteContent.substring(0, 100) + Date.now();
            const hashCode = hashStr.split('').reduce((acc, char) => {
                return ((acc << 5) - acc) + char.charCodeAt(0) | 0;
            }, 0);
            const shortHash = Math.abs(hashCode).toString(36).substring(0, 4);
            return `data-${shortHash}`;
        })();

        const uniqueName = getUniqueTableName(defaultName, existingNames);

        try {
            let content = JSON.parse(pasteContent);
            table = createTableFromFromObjectArray(uniqueName, content);
        } catch (error) {
            table = createTableFromText(uniqueName, pasteContent);
        }
        if (table) {
            // Add source info for paste data
            const tableWithSource = { ...table, source: { type: 'paste' as const } };
            setTableLoading(true);
            try {
                await dispatch(loadTable({ table: tableWithSource }));
            } finally {
                setTableLoading(false);
            }
            handleClose();
        }
    };


    const handleURLPreview = (urlToUse: string): void => {
        if (!urlToUse) {
            return;
        }
        setUrlPreviewLoading(true);
        setUrlPreviewError(null);
        setUrlPreviewTables(null);


        // Support relative URLs by constructing full URL
        let fullUrl = urlToUse;
        if (urlToUse.startsWith('/')) {
            fullUrl = window.location.origin + urlToUse;
        }

        let parts = urlToUse.split('/');
        const baseName = parts[parts.length - 1]?.split('?')[0] || 'dataset';
        const tableName = getUniqueTableName(baseName.replace(/\.[^.]+$/, ''), existingNames);

        fetch(fullUrl)
            .then(res => {
                if (!res.ok) {
                    throw new Error(`HTTP ${res.status}: ${res.statusText}`);
                }
                return res.text();
            })
            .then(content => {
                let table: undefined | DictTable = undefined;
                try {
                    // Try parsing as JSON first
                    let jsonContent = JSON.parse(content);
                    if (!Array.isArray(jsonContent)) {
                        throw new Error('JSON content must be an array of objects.');
                    }
                    table = createTableFromFromObjectArray(tableName, jsonContent);
                } catch (jsonError) {
                    // If JSON parsing fails, try JSONL (JSON Lines) format
                    try {
                        const lines = content.trim().split('\n').filter(line => line.trim() !== '');
                        const jsonlObjects = lines.map(line => {
                            try {
                                return JSON.parse(line);
                            } catch (e) {
                                throw new Error(`Invalid JSONL line: ${line.substring(0, 50)}...`);
                            }
                        });
                        if (jsonlObjects.length > 0 && typeof jsonlObjects[0] === 'object' && jsonlObjects[0] !== null) {
                            table = createTableFromFromObjectArray(tableName, jsonlObjects);
                        } else {
                            throw new Error('JSONL must contain objects.');
                        }
                    } catch (jsonlError) {
                        // If JSONL parsing fails, try CSV/TSV
                        table = createTableFromText(tableName, content);
                    }
                }

                if (table) {
                    setUrlPreviewTables([table]);
                } else {
                    setUrlPreviewError(t('upload.errors.unableToParseUrl'));
                }
            })
            .catch((err) => {
                setUrlPreviewError(t('upload.errors.failedToFetch', { message: err.message }));
            })
            .finally(() => {
                setUrlPreviewLoading(false);
            });
    };


    // URL tab load handlers
    const handleURLLoadSingleTable = async (): Promise<void> => {
        if (!urlPreviewTables || urlPreviewTables.length === 0) {
            return;
        }
        const table = urlPreviewTables[urlPreviewActiveIndex];
        if (table) {
            let sourceConfig: DataSourceConfig;
            if (urlAutoRefresh) {
                sourceConfig = { 
                    type: 'stream', 
                    url: tableURL,
                    autoRefresh: true,
                    refreshIntervalSeconds: urlRefreshInterval,
                    lastRefreshed: Date.now()
                };
            } else {
                sourceConfig = { type: 'url', url: tableURL };
            }
            const tableWithSource = { ...table, source: sourceConfig };
            setTableLoading(true);
            try {
                await dispatch(loadTable({ table: tableWithSource }));
            } finally {
                setTableLoading(false);
            }
            handleClose();
        }
    };

    const handleURLLoadAllTables = async (): Promise<void> => {
        if (!urlPreviewTables || urlPreviewTables.length === 0) {
            return;
        }
        setTableLoading(true);
        try {
            for (let i = 0; i < urlPreviewTables.length; i++) {
                const table = urlPreviewTables[i];
                let sourceConfig: DataSourceConfig;
                if (urlAutoRefresh) {
                    sourceConfig = { 
                        type: 'stream', 
                        url: tableURL,
                        autoRefresh: true,
                        refreshIntervalSeconds: urlRefreshInterval,
                        lastRefreshed: Date.now()
                    };
                } else {
                    sourceConfig = { type: 'url', url: tableURL };
                }
                const tableWithSource = { ...table, source: sourceConfig };
                await dispatch(loadTable({ table: tableWithSource }));
            }
        } finally {
            setTableLoading(false);
        }
        handleClose();
    };

    const handleRemoveUrlPreviewTable = (index: number): void => {
        setUrlPreviewTables((prev) => {
            if (!prev) return prev;
            const next = prev.filter((_, i) => i !== index);
            return next.length > 0 ? next : null;
        });
    };

    // URL validation - allow common data file extensions and API endpoints
    const hasValidUrl = (tableURL || '').trim() !== '' && (
        (tableURL || '').startsWith('http://') || (tableURL || '').startsWith('https://') || (tableURL || '').startsWith('/')
    );
    const hasMultipleFileTables = (filePreviewTables?.length || 0) > 1;
    const hasMultipleUrlTables = (urlPreviewTables?.length || 0) > 1;
    const showFilePreview = filePreviewLoading || !!filePreviewError ||
        (filePreviewTables && filePreviewTables.length > 0) || filePreviewWorkspaceFiles.length > 0;
    const hasTableFilePreview = filePreviewLoading || !!filePreviewError || showSelectedFileTablePreview || !!selectedWorkspacePreviewFile;
    const hasSelectedFileAttachments = filePreviewFiles.length > 0 && !filePreviewLoading;
    const attachmentControlSx = {
        width: '100%',
        height: 52,
        boxSizing: 'border-box',
        borderRadius: 0.5,
        transition: transition.fast,
    } as const;
    const attachmentControlHoverSx = {
        borderColor: theme.palette.primary.main,
        backgroundColor: alpha(theme.palette.primary.main, theme.palette.action.hoverOpacity),
    } as const;
    const attachmentControlSelectedSx = {
        backgroundColor: alpha(theme.palette.primary.main, theme.palette.action.selectedOpacity),
        '&:hover': {
            borderColor: theme.palette.primary.main,
            backgroundColor: alpha(
                theme.palette.primary.main,
                theme.palette.action.selectedOpacity + theme.palette.action.hoverOpacity,
            ),
        },
    } as const;
    const attachmentControlFocusSx = {
        outline: 'none',
        borderColor: theme.palette.primary.main,
    } as const;
    const fileCategoryVisuals = {
        table: { color: theme.palette.success.main, Icon: GridOnIcon },
        pdf: { color: theme.palette.error.main, Icon: PictureAsPdfOutlinedIcon },
        image: { color: theme.palette.info.main, Icon: ImageOutlinedIcon },
        archive: { color: theme.palette.warning.dark, Icon: FolderZipOutlinedIcon },
        document: { color: theme.palette.primary.main, Icon: DescriptionOutlinedIcon },
        generic: { color: theme.palette.text.secondary, Icon: InsertDriveFileOutlinedIcon },
    } as const;
    const showUrlPreview = urlPreviewLoading || !!urlPreviewError || (urlPreviewTables && urlPreviewTables.length > 0);
    const showExamples = exampleUrls.length > 0
        && (!urlPreviewTables || urlPreviewTables.length === 0)
        && !urlPreviewLoading;
    const hasPasteContent = (pasteContent || '').trim() !== '';

    // Get current tab title for header
    const getCurrentTabTitle = () => {
        if (activeTab.startsWith('connector:')) {
            const connId = activeTab.slice(10);
            const found = connectorInstances.find(c => c.id === connId);
            return found?.display_name || t('upload.dataSource', { defaultValue: 'Data source' });
        }
        if (activeTab === 'add-connection') {
            return t('upload.addConnection', { defaultValue: 'Connect databases' });
        }
        const tabTitles: Record<string, string> = {
            'menu': t('upload.title'),
            'upload': t('upload.uploadFile'),
            'paste': t('upload.pasteData'),
            'url': t('upload.loadFromUrl'),
            'database': t('upload.browseDataSources', { defaultValue: 'Browse data sources' }),
        };
        return tabTitles[activeTab] || t('upload.addData');
    };

    const [browseConnectorId, setBrowseConnectorId] = useState<string | null>(null);
    const browseConnector = connectorInstances.find(conn => conn.id === (
        activeTab.startsWith('connector:') ? activeTab.slice('connector:'.length) : browseConnectorId
    ));
    const selectBrowseConnector = (connectorId: string) => {
        setBrowseConnectorId(connectorId);
        const connector = connectorInstances.find(conn => conn.id === connectorId);
        setActiveTab(connector && !connector.connected ? `connector:${connectorId}` : 'database');
    };
    // Browsing always shows one source: with none chosen yet, the first connected one (sources switch from the title).
    useEffect(() => {
        if (activeTab !== 'database' || browseConnector || connectorInstances.length === 0) return;
        setBrowseConnectorId((connectorInstances.find(conn => conn.connected) ?? connectorInstances[0]).id);
    }, [activeTab, browseConnector, connectorInstances]);
    const [sourceMenuAnchor, setSourceMenuAnchor] = useState<HTMLElement | null>(null);

    const activeConnector = activeTab.startsWith('connector:')
        ? connectorInstances.find(c => c.id === activeTab.slice('connector:'.length))
        : activeTab === 'database' ? browseConnector : undefined;

    const commitConnectorName = async () => {
        if (!activeConnector) return;
        const displayName = connectorNameDraft.trim();
        if (!displayName) return;
        if (displayName === activeConnector.display_name) {
            setRenameOpen(false);
            return;
        }

        try {
            await apiRequest(CONNECTOR_URLS.UPDATE(activeConnector.id), {
                method: 'PATCH',
                headers: { 'Content-Type': 'application/json' },
                body: JSON.stringify({ display_name: displayName }),
            });
            setConnectorInstances(prev => prev.map(connector => (
                connector.id === activeConnector.id
                    ? { ...connector, display_name: displayName }
                    : connector
            )));
            setRenameOpen(false);
            onConnectorsChanged?.();
        } catch (err: any) {
            dispatch(dfActions.addMessages({
                timestamp: Date.now(), component: 'connector', type: 'error',
                value: err.message || t('upload.errors.failedToRenameConnector', { defaultValue: 'Failed to rename connector' }),
            }));
        }
    };

    const disconnectConnector = async (connector: ConnectorInstance) => {
        try {
            await apiRequest(CONNECTOR_ACTION_URLS.DISCONNECT, {
                method: 'POST',
                headers: { 'Content-Type': 'application/json' },
                body: JSON.stringify({ connector_id: connector.id }),
            });
            setConnectorInstances(prev => prev.map(c => c.id === connector.id ? { ...c, connected: false, has_stored_credentials: false } : c));
            onConnectorsChanged?.();
            dispatch(dfActions.addMessages({
                timestamp: Date.now(), component: 'connector', type: 'success',
                value: t('sidebar.connectorDisconnected', { name: connector.display_name, defaultValue: 'Connector "{{name}}" disconnected' }),
            }));
        } catch (err: any) {
            dispatch(dfActions.addMessages({
                timestamp: Date.now(), component: 'connector', type: 'error',
                value: err?.apiError?.message || err.message || t('sidebar.failedDisconnectConnector', { defaultValue: 'Failed to disconnect connector' }),
            }));
        }
    };

    const deleteConnector = async (connector: ConnectorInstance) => {
        try {
            await apiRequest(CONNECTOR_URLS.DELETE(connector.id), { method: 'DELETE' });
            setConnectorInstances(prev => prev.filter(c => c.id !== connector.id));
            setConnectorPendingDelete(null);
            setActiveTab('menu');
            onConnectorsChanged?.();
            dispatch(dfActions.addMessages({
                timestamp: Date.now(), component: 'connector', type: 'success',
                value: t('upload.messages.deletedConnector', { name: connector.display_name, defaultValue: 'Deleted connector "{{name}}"' }),
            }));
        } catch (err: any) {
            dispatch(dfActions.addMessages({
                timestamp: Date.now(), component: 'connector', type: 'error',
                value: err.message || t('upload.errors.failedToDeleteConnector', { defaultValue: 'Failed to delete connector' }),
            }));
        }
    };

    return (
        <Dialog
            open={open}
            onClose={handleClose}
            maxWidth={false}
            sx={{ 
                '& .MuiDialog-paper': { 
                    // Working surface, not a prompt: claim almost the whole
                    // viewport on small screens (a percentage cap would waste
                    // 5-10% there) and stop growing at a comfortable size on
                    // large ones.
                    m: 2,
                    width: dialogWidth(1120),
                    maxWidth: 'none',
                    height: dialogHeight(680),
                    maxHeight: 'none',
                    display: 'flex',
                    flexDirection: 'column',
                } 
            }}
        >
            <DialogTitle sx={{ display: 'flex', alignItems: 'center', gap: 1, px: 2.5, py: 1.5 }}>
                {activeTab !== 'menu' && (
                    <IconButton
                        size="small"
                        aria-label={t('common.back', { defaultValue: 'Back' })}
                        onClick={() => setActiveTab('menu')}
                        sx={{ mr: 0.5 }}
                    >
                        <ArrowBackIcon fontSize="small" />
                    </IconButton>
                )}
                {activeConnector ? (
                    <Box sx={{ flex: 1, minWidth: 0, display: 'flex', alignItems: 'center' }}>
                        {/* The open source is the title; it switches to any other source (no source column beside the tables). */}
                        <ButtonBase aria-haspopup="menu" aria-expanded={Boolean(sourceMenuAnchor)}
                            aria-label={t('upload.switchDataSource', { defaultValue: 'Switch data source' })}
                            onClick={event => setSourceMenuAnchor(event.currentTarget)}
                            sx={{ minWidth: 0, maxWidth: '100%', display: 'flex', alignItems: 'baseline', gap: 1, px: 0.75, py: 0.25, ml: -0.75,
                                borderRadius: 1.5, textAlign: 'left', '&:hover': { bgcolor: 'action.hover' } }}>
                            <Typography component="span" noWrap title={activeConnector.display_name}
                                sx={{ minWidth: 0, fontSize: 18, lineHeight: 1.35, fontWeight: weight(500) }}>
                                {activeConnector.display_name}
                            </Typography>
                            {activeConnector.type_name && activeConnector.type_name.toLowerCase() !== activeConnector.display_name.trim().toLowerCase() &&
                                <Typography component="span" sx={{ flexShrink: 0, fontSize: textVar.sm, color: 'text.secondary' }}>
                                    {activeConnector.type_name}
                                </Typography>}
                            <ExpandMoreIcon sx={{ alignSelf: 'center', flexShrink: 0, fontSize: iconVar.md, color: 'text.secondary' }} />
                        </ButtonBase>
                        <Menu anchorEl={sourceMenuAnchor} open={Boolean(sourceMenuAnchor)} onClose={() => setSourceMenuAnchor(null)}
                            slotProps={{ paper: { sx: { maxHeight: 440, minWidth: 260, maxWidth: 'calc(100vw - 32px)' } } }}>
                            {connectorInstances.map(conn => {
                                const status = conn.connected
                                    ? t('upload.connectorConnected', { defaultValue: 'Connected' })
                                    : t('upload.connectorDisconnected', { defaultValue: 'Disconnected' });
                                return <MenuItem key={conn.id} selected={conn.id === activeConnector.id}
                                    onClick={() => { setSourceMenuAnchor(null); selectBrowseConnector(conn.id); }}
                                    sx={{ gap: 1, fontSize: textVar.md, '& .MuiSvgIcon-root': { fontSize: iconVar.md, color: 'text.secondary' } }}>
                                    {getConnectorIcon(conn.icon)}
                                    <Box component="span" sx={{ flex: 1, minWidth: 0, overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' }}>
                                        {conn.display_name}
                                    </Box>
                                    <Box component="span" role="img" aria-label={status} title={status}
                                        sx={{ width: 6, height: 6, ml: 1, borderRadius: '50%', flexShrink: 0, bgcolor: conn.connected ? 'success.main' : 'error.main' }} />
                                </MenuItem>;
                            })}
                            {!serverConfig.DISABLE_DATA_CONNECTORS && <Divider />}
                            {!serverConfig.DISABLE_DATA_CONNECTORS && <MenuItem
                                onClick={() => { setSourceMenuAnchor(null); setActiveTab('add-connection'); }}
                                sx={{ gap: 1, fontSize: textVar.md, color: 'primary.main' }}>
                                <AddIcon sx={{ fontSize: iconVar.md }} />
                                {t('upload.addConnection', { defaultValue: 'Connect databases' })}
                            </MenuItem>}
                        </Menu>
                    </Box>
                ) : (
                    <Typography variant="h6" component="span" noWrap sx={{ minWidth: 0 }}>
                        {activeTab === 'menu' ? t('upload.title') : getCurrentTabTitle()}
                    </Typography>
                )}
                {activeConnector && <Box sx={{ display: 'flex', alignItems: 'center', gap: 0.75, flexShrink: 0,
                    '& .MuiButton-root': { fontSize: textVar.sm, textTransform: 'none', minWidth: 0, py: 0.25, px: 1 } }}>
                    <Button size="small" variant="outlined" color="inherit" sx={{ color: 'text.secondary', borderColor: 'divider' }}
                        aria-label={t('upload.renameConnector', { defaultValue: 'Rename connector' })}
                        onClick={() => { setConnectorNameDraft(activeConnector.display_name); setRenameOpen(true); }}>
                        {t('sidebar.rename', { defaultValue: 'Rename' })}
                    </Button>
                    {activeConnector.connected && <Button size="small" variant="outlined" color="inherit"
                        sx={{ color: 'text.secondary', borderColor: 'divider' }}
                        onClick={() => void disconnectConnector(activeConnector)}>
                        {t('sidebar.disconnectConnector', { defaultValue: 'Disconnect' })}
                    </Button>}
                    {activeConnector.deletable && <Button size="small" variant="outlined" color="error"
                        aria-label={t('sidebar.deleteConnector', { defaultValue: 'Delete connector' })}
                        onClick={() => setConnectorPendingDelete(activeConnector)}>
                        {t('app.delete', { defaultValue: 'Delete' })}
                    </Button>}
                </Box>}
                {activeTab !== 'menu' && (
                    <Tooltip title={
                        isEphemeral
                            ? t('upload.storedTemporarily', 'Data is stored temporarily on this server')
                            : serverConfig.WORKSPACE_BACKEND === 'azure_blob'
                                ? t('upload.storedInAzure', 'Data is stored in Azure Blob Storage')
                                : t('upload.storedOnDisk', `Data is stored on disk (${serverConfig.DATA_FORMULATOR_HOME || '~/.data_formulator'})`)
                    } placement="bottom">
                        <Box sx={{ ml: 'auto', mr: 0, display: 'flex', alignItems: 'center', gap: 0.5, px: 1 }}>
                            {isEphemeral
                                ? <FolderOpenIcon sx={{ fontSize: iconVar.sm, color: 'text.secondary' }} />
                                : serverConfig.WORKSPACE_BACKEND === 'azure_blob'
                                    ? <CloudIcon sx={{ fontSize: iconVar.sm, color: 'text.secondary' }} />
                                    : <FolderOpenIcon sx={{ fontSize: iconVar.sm, color: 'text.secondary' }} />}
                            <Typography variant="caption" sx={{ fontSize: '0.7rem', color: 'text.secondary' }}>
                                {isEphemeral
                                    ? t('upload.temporaryServerLabel', 'Temporary server')
                                    : serverConfig.WORKSPACE_BACKEND === 'azure_blob'
                                        ? t('upload.azureLabel', 'Azure')
                                        : t('upload.diskLabel', 'Disk')}
                            </Typography>
                        </Box>
                    </Tooltip>
                )}
                <IconButton
                    sx={{ marginLeft: activeTab === 'menu' ? 'auto' : undefined }}
                    size="small"
                    onClick={handleClose}
                    aria-label="close"
                >
                    <CloseIcon fontSize="small" />
                </IconButton>
            </DialogTitle>

            <DialogContent sx={{ flex: 1, overflow: 'hidden', p: 0 }}>
                {/* Main Menu */}
                <TabPanel value={activeTab} index="menu">
                    {/* Centred in the dialog; auto margins (not centring) keep a tall list scrollable from its top. */}
                    <Box sx={{ height: '100%', overflow: 'auto', p: 3, boxSizing: 'border-box', display: 'flex' }}>
                        <Box sx={{ m: 'auto', width: '100%' }}>
                            {connectorListLoading && connectorInstances.length === 0
                                ? <InlineLoadingStatus label={t('common.loading', { defaultValue: 'Loading...' })} sx={{ justifyContent: 'center' }} />
                                : <DataLoadMenu onSelectTab={setActiveTab} serverConfig={serverConfig} connectors={connectorInstances}
                                    onSelectConnector={conn => selectBrowseConnector(conn.id)}
                                    onAskAgent={activeWorkspace?.readOnly ? undefined : handleAskAgent} />}
                        </Box>
                    </Box>
                </TabPanel>

                <TabPanel value={activeTab} index={activeTab.startsWith('connector:') ? activeTab : 'database'}>
                    <Box sx={{ height: '100%', minHeight: 0, display: 'flex', flexDirection: { xs: 'column', sm: 'row' } }}>
                    <Box sx={{ flex: 1, minWidth: 0, minHeight: 0, px: 2.5, pb: 2, display: 'flex', flexDirection: 'column' }}>
                        {browseConnector?.connected
                            ? <ConnectedSourceOverview
                                key={browseConnector.id}
                                connectorId={browseConnector.id}
                                connectorName={browseConnector.display_name}
                                initialTablePath={initialTab === `connector:${browseConnector.id}` ? initialTablePath : undefined}
                                onReferenceAdded={handleClose}
                            />
                            : browseConnector ? <ScrollFadeContainer sx={{ p: 2, boxSizing: 'border-box' }} resetKey={browseConnector.id}>
                                <DataLoaderForm
                                    key={browseConnector.id}
                                    dataLoaderType={browseConnector.id}
                                    loaderType={browseConnector.icon}
                                    paramDefs={browseConnector.params_form}
                                    authInstructions={browseConnector.auth_instructions || ''}
                                    connectorId={browseConnector.id}
                                    autoConnect={browseConnectorId === browseConnector.id && !!browseConnector.sso_auto_connect}
                                    ssoAutoConnect={browseConnectorId === browseConnector.id && !!browseConnector.sso_auto_connect}
                                    delegatedLogin={browseConnector.delegated_login}
                                    authMode={browseConnector.auth_mode}
                                    authPaths={browseConnector.auth_paths}
                                    hasStoredCredentials={browseConnector.has_stored_credentials}
                                    configuredParams={browseConnector.configured_params}
                                    onImport={() => {}}
                                    onAskAgent={handleAskAgent}
                                    onFinish={(status, message) => {
                                        dispatch(dfActions.addMessages({
                                            timestamp: Date.now(),
                                            component: 'connector',
                                            type: status === 'success' ? 'success' : 'error',
                                            value: message,
                                        }));
                                    }}
                                    onConnected={() => {
                                        setConnectorInstances(prev =>
                                            prev.map(conn => conn.id === browseConnector.id ? { ...conn, connected: true } : conn)
                                        );
                                        onConnectorsChanged?.();
                                        setBrowseConnectorId(browseConnector.id);
                                        setActiveTab('database');
                                    }}
                                />
                            </ScrollFadeContainer>
                            : connectorListError ? <Alert severity="error" sx={{ m: 'auto', overflowWrap: 'anywhere' }}
                                action={<Button size="small" onClick={refreshConnectors}>{t('common.retry', { defaultValue: 'Retry' })}</Button>}>
                                {connectorListError}
                            </Alert>
                            : connectorListLoading ? <InlineLoadingStatus label={t('common.loading', { defaultValue: 'Loading...' })} sx={{ m: 'auto' }} />
                            : <Box sx={{ m: 'auto', display: 'flex', flexDirection: 'column', alignItems: 'center', gap: 1.5 }}>
                                <Typography sx={{ color: 'text.secondary', fontSize: textVar.sm }}>
                                    {t('upload.noDataSources', { defaultValue: 'No data sources connected.' })}
                                </Typography>
                                {!serverConfig.DISABLE_DATA_CONNECTORS && <Button size="small" variant="outlined" startIcon={<AddIcon />}
                                    onClick={() => setActiveTab('add-connection')} sx={{ textTransform: 'none', fontSize: textVar.sm }}>
                                    {t('upload.addConnection', { defaultValue: 'Connect databases' })}
                                </Button>}
                            </Box>}
                    </Box>
                    </Box>
                </TabPanel>

                {/* Upload File Tab */}
                <TabPanel value={activeTab} index="upload">
                    <Box sx={{
                        display: 'flex',
                        flexDirection: 'column',
                        height: '100%',
                        boxSizing: 'border-box',
                        overflow: 'hidden',
                    }}>
                        <Box sx={{
                            flex: 1,
                            minHeight: 0,
                            overflowY: showSelectedFileTablePreview ? 'hidden' : 'auto',
                            display: 'flex',
                            flexDirection: 'column',
                            gap: 2,
                            p: 2,
                            boxSizing: 'border-box',
                            justifyContent: hasTableFilePreview ? 'flex-start' : 'center',
                        }}>
                        <Box sx={{ width: '100%', maxWidth: showFilePreview ? '60%' : 760, alignSelf: 'center', display: hasSelectedFileAttachments ? 'none' : 'flex', flexDirection: 'column', gap: 2 }}>
                        <Input
                            slotProps={{
                                input: {
                                    multiple: true,
                                },
                            }}
                            id="unified-upload-data-file"
                            type="file"
                            sx={{ display: 'none' }}
                            inputRef={fileInputRef}
                            onChange={handleFileInputChange}
                        />
                        
                        {/* File Upload Section */}
                        {!hasSelectedFileAttachments && <Box
                            sx={{
                                border: '2px dashed',
                                borderColor: isDragOver ? 'primary.main' : borderColor.divider,
                                borderRadius: radius.md,
                                p: showFilePreview ? 2 : 3,
                                textAlign: 'center',
                                cursor: 'pointer',
                                transition: transition.normal,
                                backgroundColor: isDragOver ? alpha(theme.palette.primary.main, 0.08) : 'transparent',
                                '&:hover': {
                                    borderColor: 'primary.main',
                                    backgroundColor: alpha(theme.palette.primary.main, 0.04),
                                }
                            }}
                            onClick={() => fileInputRef.current?.click()}
                            onDrop={handleFileDrop}
                            onDragOver={handleDragOver}
                            onDragEnter={handleDragEnter}
                            onDragLeave={handleDragLeave}
                        >
                            <UploadFileIcon sx={{ fontSize: showFilePreview ? 28 : 36, color: 'text.secondary', mb: 1 }} />
                            <Typography variant={showFilePreview ? "body2" : "subtitle1"} gutterBottom>
                                {t('upload.dragDrop')}
                            </Typography>
                            <Typography variant="body2" color="text.secondary" sx={{ fontSize: showFilePreview ? '0.75rem' : '0.875rem' }}>
                                {t('upload.or')} <Link component="button" sx={{ textDecoration: 'underline', cursor: 'pointer' }}>{t('upload.browse')}</Link>
                            </Typography>
                            {!showFilePreview && (
                                <Typography variant="caption" color="text.secondary" sx={{ mt: 1, display: 'block' }}>
                                    {t('upload.supportedFormats')}
                                </Typography>
                            )}
                        </Box>}
                        </Box>

                        {showFilePreview && (
                            <Box sx={{ width: '100%', maxWidth: 1120, alignSelf: 'center',
                                ...((selectedWorkspacePreviewFile || showSelectedFileTablePreview) && { flex: 1, minHeight: 0, display: 'flex', flexDirection: 'column' }),
                            }}>
                                {(filePreviewLoading || filePreviewError) && (
                                    <MultiTablePreview
                                        loading={filePreviewLoading}
                                        error={filePreviewError}
                                        tables={null}
                                    />
                                )}
                                {filePreviewFiles.length > 0 && !filePreviewLoading && (
                                    <Box sx={{
                                        display: 'grid',
                                        gridTemplateColumns: {
                                            xs: 'minmax(0, 1fr)',
                                            sm: 'repeat(auto-fill, minmax(280px, 1fr))',
                                        },
                                        justifyContent: 'start',
                                        alignItems: 'start',
                                        gap: 1.5,
                                        flexShrink: 0,
                                    }}>
                                        {filePreviewFiles.map(file => {
                                            const tableIndex = filePreviewTableFiles.findIndex(tableFile => tableFile === file);
                                            const hasTablePreview = tableIndex >= 0;
                                            const category = getFileCategory(file.name, hasTablePreview);
                                            const { color: categoryColor, Icon: CategoryIcon } = fileCategoryVisuals[category];
                                            const isPreviewSelected = (hasTablePreview
                                                && showSelectedFileTablePreview
                                                && filePreviewActiveIndex === tableIndex)
                                                || selectedWorkspacePreviewFile === file;
                                            const handlePreview = () => {
                                                if (hasTablePreview) {
                                                    handlePreviewTableFile(tableIndex);
                                                } else {
                                                    void handlePreviewWorkspaceFile(file);
                                                }
                                            };
                                            return <Box
                                                key={`${file.name}-${file.size}`}
                                                role="button"
                                                tabIndex={0}
                                                onClick={handlePreview}
                                                onKeyDown={(event) => {
                                                    if (event.key === 'Enter' || event.key === ' ') {
                                                        event.preventDefault();
                                                        handlePreview();
                                                    }
                                                }}
                                                sx={{
                                                ...attachmentControlSx,
                                                display: 'flex', alignItems: 'center', gap: 1.25,
                                                minWidth: 0,
                                                px: 1.25, py: 0.875,
                                                border: `1px solid ${isPreviewSelected
                                                    ? theme.palette.primary.main
                                                    : theme.palette.text.disabled}`,
                                                backgroundColor: 'background.paper',
                                                ...(isPreviewSelected && attachmentControlSelectedSx),
                                                cursor: 'pointer',
                                                ...(!isPreviewSelected && { '&:hover': attachmentControlHoverSx }),
                                                '&:focus-visible': attachmentControlFocusSx,
                                            }}>
                                                <Box sx={{
                                                    width: 34, height: 34, flexShrink: 0,
                                                    display: 'grid', placeItems: 'center',
                                                    borderRadius: 0.5,
                                                    color: categoryColor,
                                                    backgroundColor: 'action.hover',
                                                }}>
                                                    {category === 'document' || category === 'generic'
                                                        ? <FileTypeIcon path={file.name} size={iconVar.md} />
                                                        : <CategoryIcon sx={{ fontSize: iconVar.md }} />}
                                                </Box>
                                                <Box sx={{ flex: 1, minWidth: 0 }}>
                                                    <Typography noWrap sx={{ fontSize: textVar.sm, fontWeight: weight(500) }}>
                                                        {file.name}
                                                    </Typography>
                                                    <Typography sx={{ fontSize: textVar.xs, color: 'text.secondary' }}>
                                                        {[
                                                            file.name.includes('.')
                                                                ? file.name.split('.').pop()?.toUpperCase()
                                                                : t('upload.workspaceFile', { defaultValue: 'File' }),
                                                            formatBytes(file.size),
                                                        ].filter(Boolean).join(' · ')}
                                                    </Typography>
                                                </Box>
                                                <Tooltip title={t('upload.removeFile', { defaultValue: 'Remove file' })}>
                                                    <IconButton
                                                        size="small"
                                                        onClick={(event) => {
                                                            event.stopPropagation();
                                                            handleRemoveSelectedFile(file);
                                                        }}
                                                        aria-label={t('upload.removeFile', { defaultValue: 'Remove file' })}
                                                        sx={{ color: 'text.secondary', '&:hover': { color: 'error.main' } }}
                                                    >
                                                        <CloseIcon sx={{ fontSize: iconVar.md }} />
                                                    </IconButton>
                                                </Tooltip>
                                            </Box>;
                                        })}
                                        <Button
                                            variant="text"
                                            size="small"
                                            startIcon={<AddIcon sx={{ fontSize: iconVar.md }} />}
                                            onClick={() => fileInputRef.current?.click()}
                                            disabled={filePreviewLoading || tableLoading}
                                            sx={{
                                                justifySelf: 'start',
                                                alignSelf: 'center',
                                                textTransform: 'none',
                                                fontSize: textVar.sm,
                                                fontWeight: weight(500),
                                            }}
                                        >
                                            {t('upload.addMoreFiles')}
                                        </Button>
                                    </Box>
                                )}
                                {showSelectedFileTablePreview && filePreviewTables?.[filePreviewActiveIndex] && (
                                    <Box sx={{ mt: 1.5, flex: 1, minHeight: 0, overflow: 'auto', overscrollBehavior: 'contain', borderTop: `1px solid ${borderColor.divider}` }}>
                                        <MultiTablePreview
                                            table={filePreviewTables[filePreviewActiveIndex]}
                                            showTableSelector={false}
                                            maxRows={FILE_PREVIEW_ROW_LIMIT}
                                            hideRowCount
                                            meta={t('upload.previewFirstRows', {
                                                defaultValue: 'Previewing first {{rows}} rows · {{columns}} columns',
                                                rows: Math.min(filePreviewTables[filePreviewActiveIndex].rows.length, FILE_PREVIEW_ROW_LIMIT),
                                                columns: filePreviewTables[filePreviewActiveIndex].names.length,
                                            })}
                                        />
                                    </Box>
                                )}
                                {selectedWorkspacePreviewFile && (
                                    <Box sx={{ mt: 1.5, flex: 1, minHeight: 240, overflow: 'hidden', borderTop: `1px solid ${borderColor.divider}` }}>
                                        <WorkspaceFileCanvas fileName={selectedWorkspacePreviewFile.name} sourceFile={selectedWorkspacePreviewFile} />
                                    </Box>
                                )}
                            </Box>
                        )}
                        </Box>

                        {filePreviewFiles.length > 0 && (
                            <Box sx={{
                                flexShrink: 0,
                                borderTop: `1px solid ${borderColor.divider}`,
                                backgroundColor: 'background.paper',
                                px: 2,
                                py: 1,
                            }}>
                                <Box sx={{
                                    width: '100%',
                                    maxWidth: 1120,
                                    mx: 'auto',
                                    display: 'flex',
                                    alignItems: 'center',
                                    flexWrap: 'wrap',
                                    gap: 1,
                                }}>
                                <Typography sx={{ mr: 0.5, fontSize: textVar.sm, color: 'text.secondary' }}>
                                    {t('upload.filesSelected', { count: filePreviewFiles.length })}
                                </Typography>
                                <Box sx={{ flex: 1 }} />
                                {filePreviewWorkspaceFiles.length === 0 && !!filePreviewTables?.length && (
                                    <Button
                                        variant="contained"
                                        onClick={handleFileLoadSingleTable}
                                        disabled={filePreviewLoading || tableLoading}
                                        startIcon={tableLoading ? <CircularProgress size={16} color="inherit" /> : undefined}
                                        sx={{ textTransform: 'none', minWidth: 180 }}
                                    >
                                        {tableLoading ? t('upload.loadingTable') : t('upload.loadTable')}
                                    </Button>
                                )}
                                {(hasMultipleFileTables || filePreviewWorkspaceFiles.length > 0) && (
                                    <Button
                                        variant="contained"
                                        onClick={handleFileLoadAllTables}
                                        disabled={filePreviewLoading || tableLoading}
                                        startIcon={tableLoading ? <CircularProgress size={16} color="inherit" /> : undefined}
                                        sx={{ textTransform: 'none', minWidth: 200 }}
                                    >
                                        {tableLoading
                                            ? t('upload.loadingTable')
                                            : filePreviewWorkspaceFiles.length === 1 && !filePreviewTables?.length
                                                ? t('upload.addToWorkspace')
                                                : t('upload.addAllToWorkspace')}
                                    </Button>
                                )}
                                </Box>
                            </Box>
                        )}
                    </Box>
                </TabPanel>

                {/* URL Tab */}
                <TabPanel value={activeTab} index="url">
                    <Box sx={{
                        display: 'flex',
                        flexDirection: 'column',
                        height: '100%',
                        boxSizing: 'border-box',
                        gap: 2,
                        p: 2,
                        justifyContent: showUrlPreview ? 'flex-start' : 'center',
                    }}>
                        <Box sx={{
                            width: '100%',
                            maxWidth: showUrlPreview ? '90%' : (showExamples ? 1000 : 640),
                            alignSelf: 'center',
                            display: 'grid',
                            gridTemplateColumns: showExamples && !showUrlPreview ? 'minmax(0, 1fr) minmax(0, 1fr)' : '1fr',
                            columnGap: 4,
                            rowGap: 1.5,
                            alignItems: 'start',
                        }}>
                            {/* Left column: URL input + Watch Mode */}
                            <Box sx={{ display: 'flex', flexDirection: 'column', gap: 1.5, minWidth: 0 }}>
                                <Box sx={{ display: 'flex', alignItems: 'flex-start', gap: 1 }}>
                                    <TextField
                                        fullWidth
                                        placeholder={t('upload.placeholder.url')}
                                        value={tableURL || ''}
                                        onChange={(e) => setTableURL((e.target.value || '').trim())}
                                        inputRef={urlInputRef}
                                        error={tableURL !== "" && !hasValidUrl}
                                        helperText={tableURL !== "" && !hasValidUrl
                                            ? t('upload.helperText.urlInvalid')
                                            : t('upload.urlFormatHint')}
                                        size="small"
                                        sx={{
                                            flex: 1,
                                            '& .MuiInputBase-input, & .MuiInputBase-input::placeholder': { fontSize: '0.875rem' },
                                            '& .MuiFormHelperText-root': { fontSize: '0.75rem', ml: 0.5 },
                                        }}
                                    />
                                    <Button
                                        variant="outlined"
                                        size="small"
                                        onClick={() => handleURLPreview(tableURL || '')}
                                        disabled={!hasValidUrl || urlPreviewLoading}
                                        sx={{ textTransform: 'none', whiteSpace: 'nowrap', mt: '1px' }}
                                    >
                                        {t('upload.preview')}
                                    </Button>
                                </Box>

                                {/* Watch mode — single inline row, no card wrapper. */}
                                <Box sx={{ display: 'flex', alignItems: 'center', gap: 0.75, flexWrap: 'wrap' }}>
                                    <FormControlLabel
                                        control={
                                            <Switch
                                                checked={urlAutoRefresh}
                                                onChange={(e) => setUrlAutoRefresh(e.target.checked)}
                                                size="small"
                                            />
                                        }
                                        label={
                                            <Typography component="span" variant="body2" sx={{ fontWeight: weight(500) }}>
                                                {t('upload.autoRefresh')}
                                            </Typography>
                                        }
                                        sx={{ mr: 0.25 }}
                                    />
                                    {urlAutoRefresh && (
                                        <>
                                            <Typography variant="caption" color="text.secondary" sx={{ ml: 0.5 }}>
                                                every
                                            </Typography>
                                            {[
                                                { seconds: 5, label: '5s' },
                                                { seconds: 15, label: '15s' },
                                                { seconds: 30, label: '30s' },
                                                { seconds: 60, label: '1m' },
                                                { seconds: 300, label: '5m' },
                                                { seconds: 600, label: '10m' },
                                                { seconds: 1800, label: '30m' },
                                                { seconds: 3600, label: '1h' },
                                                { seconds: 86400, label: '24h' },
                                            ].map((opt) => {
                                                const selected = urlRefreshInterval === opt.seconds;
                                                return (
                                                    <Chip
                                                        key={opt.seconds}
                                                        label={opt.label}
                                                        size="small"
                                                        onClick={() => setUrlRefreshInterval(opt.seconds)}
                                                        sx={{
                                                            cursor: 'pointer',
                                                            fontSize: '0.7rem',
                                                            height: 20,
                                                            border: 'none',
                                                            bgcolor: selected ? 'primary.main' : 'transparent',
                                                            color: selected ? 'primary.contrastText' : 'text.secondary',
                                                            fontWeight: selected ? weight(600) : weight(400),
                                                            '& .MuiChip-label': { px: 0.75 },
                                                            '&:hover': { bgcolor: selected ? 'primary.dark' : 'action.hover' },
                                                        }}
                                                    />
                                                );
                                            })}
                                        </>
                                    )}
                                </Box>
                            </Box>

                            {/* Right column: example APIs. */}
                            {showExamples && (
                                <Box sx={{
                                    display: 'flex',
                                    flexDirection: 'column',
                                    gap: 0.25,
                                    minWidth: 0,
                                    borderLeft: { md: '1px solid' },
                                    borderColor: { md: 'divider' },
                                    pl: { xs: 0, md: 3 },
                                }}>
                                    <Typography variant="caption" color="text.secondary" sx={{ mb: 0.5, fontWeight: weight(500) }}>
                                        {t('upload.tryExamples')}
                                    </Typography>
                                    {exampleUrls.map((example) => (
                                        <Box
                                            key={example.url}
                                            sx={{ display: 'flex', alignItems: 'center', gap: 1, minWidth: 0 }}
                                        >
                                            <Typography
                                                component="span"
                                                variant="caption"
                                                onClick={() => {
                                                    if (!example.url) return;
                                                    setTableURL(example.url);
                                                    setUrlAutoRefresh(true);
                                                    setUrlRefreshInterval(example.refreshSeconds || 60);
                                                    handleURLPreview(example.url);
                                                }}
                                                sx={{
                                                    fontSize: '0.75rem',
                                                    color: 'primary.main',
                                                    cursor: 'pointer',
                                                    overflow: 'hidden',
                                                    textOverflow: 'ellipsis',
                                                    whiteSpace: 'nowrap',
                                                    '&:hover': { textDecoration: 'underline' },
                                                }}
                                            >
                                                {example.label}
                                            </Typography>
                                            {example.resetUrl && (
                                                <Typography
                                                    component="span"
                                                    variant="caption"
                                                    onClick={(e) => {
                                                        e.stopPropagation();
                                                        apiRequest(`${window.location.origin}${example.resetUrl}`, { method: 'POST' })
                                                            .then(() => {
                                                                dispatch(dfActions.addMessages({
                                                                    timestamp: Date.now(), type: 'success',
                                                                    component: 'data upload', value: 'Example data reset successful',
                                                                }));
                                                            })
                                                            .catch(() => {
                                                                dispatch(dfActions.addMessages({
                                                                    timestamp: Date.now(), type: 'error',
                                                                    component: 'data upload', value: 'Failed to reset example data',
                                                                }));
                                                            });
                                                    }}
                                                    sx={{
                                                        fontSize: '0.7rem',
                                                        color: 'text.secondary',
                                                        cursor: 'pointer',
                                                        display: 'inline-flex',
                                                        alignItems: 'center',
                                                        gap: 0.25,
                                                        '&:hover': { color: 'warning.main' },
                                                    }}
                                                >
                                                    <RestartAltIcon sx={{ fontSize: iconVar.xs }} />
                                                    {t('upload.resetLabel')}
                                                </Typography>
                                            )}
                                        </Box>
                                    ))}
                                </Box>
                            )}
                        </Box>

                        {showUrlPreview && (
                            <Box sx={{ width: '90%', alignSelf: 'center' }}>
                                <MultiTablePreview
                                    loading={urlPreviewLoading}
                                    error={urlPreviewError}
                                    tables={urlPreviewTables}
                                    emptyLabel={t('upload.enterUrlToPreview')}
                                    onRemoveTable={handleRemoveUrlPreviewTable}
                                    activeIndex={urlPreviewActiveIndex}
                                    onActiveIndexChange={setUrlPreviewActiveIndex}
                                />
                            </Box>
                        )}

                        {urlPreviewTables && urlPreviewTables.length > 0 && (
                            <Box sx={{ display: 'flex', justifyContent: 'center', gap: 1, alignItems: 'center' }}>
                                {urlAutoRefresh && (
                                    <Typography variant="caption" color="success.main" sx={{ mr: 1 }}>
                                        <StreamIcon sx={{ fontSize: iconVar.sm, verticalAlign: 'middle', mr: 0.5 }} />
                                        {t('upload.watchModeStatus')} {urlRefreshInterval < 60 ? `${urlRefreshInterval}s` : `${Math.floor(urlRefreshInterval / 60)}m`}
                                    </Typography>
                                )}
                                <Button
                                    variant="contained"
                                    onClick={handleURLLoadSingleTable}
                                    disabled={urlPreviewLoading || tableLoading}
                                    startIcon={tableLoading ? <CircularProgress size={16} color="inherit" /> : undefined}
                                    sx={{ textTransform: 'none', width: 240 }}
                                >
                                    {tableLoading ? t('upload.loadingTable') : t('upload.loadTable')}
                                </Button>
                                {hasMultipleUrlTables && (
                                    <Button
                                        variant="contained"
                                        size="small"
                                        onClick={handleURLLoadAllTables}
                                        disabled={urlPreviewLoading || tableLoading}
                                        startIcon={tableLoading ? <CircularProgress size={16} color="inherit" /> : undefined}
                                        sx={{ textTransform: 'none' }}
                                    >
                                        {tableLoading ? t('upload.loadingTable') : t('upload.loadAllTables')}
                                    </Button>
                                )}
                            </Box>
                        )}
                    </Box>
                </TabPanel>

                {/* Paste Data Tab */}
                <TabPanel value={activeTab} index="paste">
                    <Box sx={{
                        display: 'flex',
                        flexDirection: 'column',
                        height: '100%',
                        boxSizing: 'border-box',
                        p: 2,
                        justifyContent: hasPasteContent ? 'flex-start' : 'center',
                        alignItems: hasPasteContent ? 'stretch' : 'center',
                    }}>
                        {isLargeContent && (
                            <Box sx={{ 
                                display: 'flex', 
                                alignItems: 'center', 
                                mb: 1, 
                                p: 1, 
                                backgroundColor: 'rgba(255, 193, 7, 0.1)', 
                                borderRadius: 1 
                            }}>
                                <Typography variant="caption" sx={{ flex: 1 }}>
                                    {t('upload.largeContentDetected', { size: Math.round(pasteContent.length / 1000) })}{' '}
                                    {showFullContent ? t('upload.showingFullContent') : t('upload.showingPreview')}
                                </Typography>
                                <Button 
                                    size="small" 
                                    variant="outlined" 
                                    onClick={toggleFullContent}
                                    sx={{ textTransform: 'none', minWidth: 'auto' }}
                                >
                                    {showFullContent ? t('upload.showPreview') : t('upload.showFull')}
                                </Button>
                            </Box>
                        )}

                        <Box sx={{ width: '100%', maxWidth: hasPasteContent ? 'none' : 720 }}>
                            <TextField
                                autoFocus
                                multiline
                                fullWidth
                                value={pasteContent}
                                onChange={handleContentChange}
                                placeholder={t('upload.placeholder.paste')}
                                slotProps={{
                                    input: { readOnly: isLargeContent && !showFullContent },
                                }}
                                sx={{
                                    flex: hasPasteContent ? 1 : 'none',
                                    '& .MuiInputBase-root': {
                                        height: hasPasteContent ? '100%' : 220,
                                        alignItems: 'flex-start',
                                    },
                                    '& .MuiInputBase-input': {
                                        fontSize: textVar.sm,
                                        fontFamily: 'var(--df-font-mono)',
                                        height: hasPasteContent ? '100% !important' : 'auto !important',
                                        overflow: 'auto !important',
                                    },
                                    '& .MuiInputBase-input[readonly]': {
                                        cursor: 'not-allowed',
                                    }
                                }}
                            />
                            {/* Show preview indicator when in preview mode */}
                            {isLargeContent && !showFullContent && (
                                <Box sx={{ 
                                    mt: 0.5, 
                                    px: 1, 
                                    py: 0.5, 
                                    backgroundColor: alpha(theme.palette.info.main, 0.08),
                                    borderRadius: 0.5,
                                    border: `1px solid ${alpha(theme.palette.info.main, 0.2)}`
                                }}>
                                    <Typography variant="caption" color="text.secondary" sx={{ fontSize: '0.7rem' }}>
                                        {t('upload.previewMode')}
                                    </Typography>
                                </Box>
                            )}
                        </Box>

                        <Box sx={{ display: 'flex', justifyContent: 'flex-end', mt: 2, gap: 1 }}>
                            <Button
                                variant="contained"
                                onClick={handlePasteSubmit}
                                disabled={(pasteContent || '').trim() === '' || tableLoading}
                                startIcon={tableLoading ? <CircularProgress size={16} color="inherit" /> : undefined}
                                sx={{ textTransform: 'none' }}
                            >
                                {tableLoading ? t('upload.loadingTable') : t('upload.uploadData')}
                            </Button>
                        </Box>
                    </Box>
                </TabPanel>

                {/* Add Connection Tab */}
                <TabPanel value={activeTab} index="add-connection">
                    <AddConnectionPanel
                        initialType={addConnectionInitialType}
                        onAskAgent={handleAskAgent}
                        onCreated={(newConnector) => {
                            // Update connector list — card will appear on menu
                            setConnectorInstances(prev => {
                                const exists = prev.find(c => c.id === newConnector.id);
                                if (exists) {
                                    return prev.map(c => c.id === newConnector.id ? newConnector : c);
                                }
                                return [...prev, newConnector];
                            });
                            onConnectorsChanged?.();
                            setBrowseConnectorId(newConnector.id);
                            setActiveTab('database');
                        }}
                    />
                </TabPanel>

                {/* Local folder is no longer a dedicated tab — the "Link local
                    folder" entry points open the Add Connection panel above
                    with the local_folder loader pre-selected. */}

            </DialogContent>
            <Dialog open={renameOpen && !!activeConnector} onClose={() => setRenameOpen(false)} maxWidth="xs" fullWidth>
                <Box component="form" onSubmit={(event: React.FormEvent) => { event.preventDefault(); void commitConnectorName(); }}>
                    <DialogTitle sx={{ fontSize: textVar.lg, fontWeight: weight(600), pb: 1 }}>
                        {t('upload.renameConnector', { defaultValue: 'Rename connector' })}
                    </DialogTitle>
                    <DialogContent sx={{ pt: '8px !important' }}>
                        <TextField autoFocus fullWidth size="small" value={connectorNameDraft}
                            label={t('upload.connectionName', { defaultValue: 'Connection name' })}
                            onChange={event => setConnectorNameDraft(event.target.value)}
                            sx={{ '& .MuiInputBase-root, & .MuiInputLabel-root': { fontSize: textVar.md } }} />
                    </DialogContent>
                    <Box sx={{ display: 'flex', justifyContent: 'flex-end', gap: 1, px: 3, pb: 2,
                        '& .MuiButton-root': { fontSize: textVar.md, textTransform: 'none' } }}>
                        <Button onClick={() => setRenameOpen(false)}>{t('cancel', { defaultValue: 'Cancel' })}</Button>
                        <Button type="submit" variant="contained" disabled={!connectorNameDraft.trim()}>
                            {t('common.save', { defaultValue: 'Save' })}
                        </Button>
                    </Box>
                </Box>
            </Dialog>
            <Dialog open={connectorPendingDelete !== null} onClose={() => setConnectorPendingDelete(null)} maxWidth="xs" fullWidth>
                <DialogTitle>
                    {t('sidebar.deleteConnectorTitle', { defaultValue: 'Delete connector' })}
                </DialogTitle>
                <DialogContent>
                    <Typography sx={{ fontSize: textVar.md }}>
                        {t('sidebar.deleteConnectorConfirm', {
                            name: connectorPendingDelete?.display_name || '',
                            defaultValue: 'Are you sure you want to delete "{{name}}"? Imported data will not be affected.',
                        })}
                    </Typography>
                </DialogContent>
                <Box sx={{ display: 'flex', justifyContent: 'flex-end', gap: 1, px: 3, pb: 2 }}>
                    <Button onClick={() => setConnectorPendingDelete(null)}>
                        {t('cancel', { defaultValue: 'Cancel' })}
                    </Button>
                    <Button
                        color="error"
                        variant="contained"
                        onClick={() => connectorPendingDelete && void deleteConnector(connectorPendingDelete)}
                    >
                        {t('sidebar.deleteConfirmBtn', { defaultValue: 'Delete' })}
                    </Button>
                </Box>
            </Dialog>
        </Dialog>
    );
};

export default UnifiedDataUploadDialog;
