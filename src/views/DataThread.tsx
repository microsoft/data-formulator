// Copyright (c) Microsoft Corporation.
// Licensed under the MIT License.

import React, { FC, useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState } from 'react';

import {
    Box,
    Typography,
    LinearProgress,
    ListItemIcon,
    IconButton,
    Tooltip,

    useTheme,
    SxProps,
    Button,
    ButtonBase,
    CircularProgress,
    Badge,
    Collapse,
    Card,
} from '@mui/material';


import '../scss/VisualizationView.scss';
import { useTranslation } from 'react-i18next';
import { batch, useDispatch, useSelector } from 'react-redux';
import { DataFormulatorState, dfActions, dfSelectors, SSEMessage, GeneratedReport } from '../app/dfSlice';
import { getUrls, fetchWithIdentity } from '../app/utils';
import { extractErrorMessage } from '../app/errorHandler';
import { Chart, ComputationInputSource, DictTable, DraftNode, InteractionEntry, TextTurn, LoadedTableNode, FileNode, isConversationRootId, ProgressStep } from "../components/ComponentType";
import { activityCallsOf, activityIcon, activityLabel, draftWork, StepRow, workEntriesOf, type ActivityCall } from './ConversationWorkLog';
import { buildThreads, threadChatNodeIds, type ThreadSpec } from '../app/threadGraph';
import { classifyInputSourceTransition, shouldShowInputSourceTransition } from '../app/agentInteractionPolicy';
import { CATALOG_TABLE_ITEM } from '../components/DndTypes';
import type { CatalogTableDragItem } from '../components/DndTypes';
import { hiddenScrollbarSx, OverlayScrollbar, ScrollFadeEdge, useScrollFade } from '../components/ScrollFade';
import { ARTIFACT_LAYOUT_HEIGHT, CHAT_RUN_MIN_ENTRIES, THREAD_PART_HEIGHT, wrapThreadBlocks } from './threadLayout';
import { loadTable } from '../app/tableThunks';
import { AppDispatch } from '../app/store';
import { WorkflowProgress } from './WorkflowPanel';
import { formArtifactStatus } from '../app/setupForms';
import { WorkflowIcon } from '../components/FunComponents';
import { createExternalTableReference, externalReferenceTitle, loadsAsConnectorReference, isSemanticConnectorTable, deleteWorkspaceFile, importConnectorFile, listWorkspaceFiles, onWorkspaceFilesChanged, type WorkspaceFile } from '../app/workspaceService';
import dfLogo from '../assets/df-logo.svg';

import DeleteIcon from '@mui/icons-material/Delete';
import BuildCircleOutlinedIcon from '@mui/icons-material/BuildCircleOutlined';
import ForumOutlinedIcon from '@mui/icons-material/ForumOutlined';
import HelpOutlineIcon from '@mui/icons-material/HelpOutline';
import { AppMiniature, ReportMiniature } from '../components/ArtifactMiniatures';
import { ArtifactDraftCard } from './ArtifactDraft';
import { THREAD_DECK_HEIGHT, ThreadDeck, ThreadOutput } from '../components/ThreadDeck';
import { keyframes } from '@mui/system';
import { TableIcon, InsightIcon, StreamIcon, ReportIcon, chartFamilyIcon, FileTypeIcon, FormIcon, fileGlyphKind, isAppFile, getConnectorIcon } from '../icons';


import _ from 'lodash';
import { getChartTemplate } from '../components/ChartTemplates';

import 'prismjs/components/prism-python' // Language
import 'prismjs/components/prism-typescript' // Language
import 'prismjs/themes/prism.css'; //Example style, you can use another

import { checkChartAvailability, generateChartSkeleton, getDataTable } from './ChartUtils';
import { getConversationSourceKey } from './threadProvenance';
import { findLeadIn, findRevealTarget, revealDelta } from './threadReveal';

import InsertDriveFileOutlinedIcon from '@mui/icons-material/InsertDriveFileOutlined';
import AddIcon from '@mui/icons-material/Add';
import ExpandMoreIcon from '@mui/icons-material/ExpandMore';
import KeyboardArrowDownIcon from '@mui/icons-material/KeyboardArrowDown';
import KeyboardDoubleArrowDownIcon from '@mui/icons-material/KeyboardDoubleArrowDown';
import UnfoldMoreIcon from '@mui/icons-material/UnfoldMore';
import UnfoldLessIcon from '@mui/icons-material/UnfoldLess';
import CheckIcon from '@mui/icons-material/Check';
import KeyboardDoubleArrowUpIcon from '@mui/icons-material/KeyboardDoubleArrowUp';
import ChevronRightIcon from '@mui/icons-material/ChevronRight';
import OpenInNewIcon from '@mui/icons-material/OpenInNew';

import { alpha } from '@mui/material/styles';

import { buildTableCard, buildTableRefChip, buildChartCards, BuildTableCardProps, ThreadArtifactCard, ArtifactDeleteButton, ThreadChipGroup, ThreadChip, SetupFileTitle } from './DataThreadCards';
import { setupFileKind } from '../app/setupFiles';
import { SourceTableShelf, useFittingItems } from './SourceTableShelf';
import { UnifiedDataUploadDialog } from './UnifiedDataUploadDialog';
import CheckCircleOutlineIcon from '@mui/icons-material/CheckCircleOutline';
import { isTaskStart, isTaskStartCall } from '../app/backgroundTasks';
import { BackgroundTaskGroup, TaskEventRow } from '../components/BackgroundTasks';
import { ThreadEventRow } from '../components/ThreadEventRow';
import PauseCircleOutlineIcon from '@mui/icons-material/PauseCircleOutline';

import { AgentToyIcon } from './AgentToyIcon';
import AutoAwesomeIcon from '@mui/icons-material/AutoAwesome';
import ErrorOutlineIcon from '@mui/icons-material/ErrorOutline';
import WarningAmberIcon from '@mui/icons-material/WarningAmber';
import InfoOutlinedIcon from '@mui/icons-material/InfoOutlined';
import SearchIcon from '@mui/icons-material/Search';
import AutoGraphIcon from '@mui/icons-material/AutoGraph';
import CallMergeIcon from '@mui/icons-material/CallMerge';

import { transition, radius, borderColor, cardRadius, conversationWidth, iconTone, metaText, quietText, selectionOutline, ink, paper, weight } from '../app/tokens';
import { focusColor, quietOffChainSteps } from '../app/look';
import { StepMarker } from '../components/look/StepMarker';
import { DomainIcon, type GlyphKind } from '../components/look/SharpGlyphs';

import { SimpleChartRecBox } from './SimpleChartRecBox';
import { InteractionEntryCard, getEntryGutterIcon, getDefaultGutterIcon, PlanStepsView, RunPlanChecklist } from './InteractionEntryCard';
import { fittableThreadColumnsFor, iconVar, textVar } from '../app/layout';
import { useLayout } from '../app/LayoutProvider';

/** Pick the icon component for a step line based on known prefixes. */
// Re-exported from InteractionEntryCard — kept here for backward compat with gutter icon logic

const openToolActivity = (nodeId: string, execution: ActivityCall) => {
    window.dispatchEvent(new CustomEvent('df-view-tool-activity', { detail: { nodeId, execution } }));
};

/**
 * A repair the app asked for on its own (the app the agent wrote failed when it opened), shown like a tool call:
 * one quiet row, open to read the error and what the agent said about the fix.
 */
const AppRepairRow: React.FC<{ error: string; notes: string[]; live: boolean }> = ({ error, notes, live }) => {
    const { t } = useTranslation();
    const label = live ? t('dataThread.appRepairRunning', { defaultValue: 'Fixing an error in the app…' })
        : notes.length ? t('dataThread.appRepairDone', { defaultValue: 'Fixed an error in the app' })
            : t('dataThread.appRepairFound', { defaultValue: 'Found an error in the app' });
    const textSx = { fontSize: textVar.xxs, ...quietText } as const;
    return <ThreadEventRow data-event="app-repair" icon={<BuildCircleOutlinedIcon />} live={live} label={label}>
        <Box sx={{ py: 0.25, display: 'flex', flexDirection: 'column', gap: 0.5 }}>
            <Typography sx={{ ...textSx, color: 'text.disabled', whiteSpace: 'pre-wrap', overflowWrap: 'anywhere' }}>{error}</Typography>
            {notes.map((note, index) => <Typography key={index} sx={{ ...textSx, color: 'text.secondary', whiteSpace: 'pre-wrap',
                overflowWrap: 'anywhere' }}>{note}</Typography>)}
        </Box>
    </ThreadEventRow>;
};

/** Where a run was stopped before it finished: a quiet marker, since the agent continues from its work. */
const StoppedRow: React.FC<{ onSelect?: () => void }> = ({ onSelect }) => {
    const { t } = useTranslation();
    return <ThreadEventRow data-event="stopped" icon={<PauseCircleOutlineIcon />} onClick={onSelect}
        label={t('dataThread.stopped', { defaultValue: 'Stopped' })}
        hint={t('dataThread.stoppedHint', { defaultValue: 'The run was stopped before it finished. The agent keeps what it did and continues from here.' })} />;
};

const ToolActivitySelectionContext = React.createContext<{ nodeId: string; executionId: string } | null>(null);

/**
 * Entries of folded stretches of chat the user opened, kept by the thread panel: a thread view is remounted when the
 * columns re-pack (opening a long stack makes its thread taller and moves it), and its own state would fold it again.
 */
type OpenedChat = [Set<string>, React.Dispatch<React.SetStateAction<Set<string>>>];
const OpenedChatContext = React.createContext<OpenedChat | null>(null);

/** The tool calls of one agent step. */
type ToolStep = { nodeId: string; calls: ActivityCall[] };
const failedCall = (call: ActivityCall) => call.status === 'failed' || call.status === 'rejected';

/** Tool calls folded into one row; consecutive tool-only steps share a row. */
const ToolActivityRow: React.FC<{ steps: ToolStep[]; label: string; active?: boolean; stopped?: boolean; railOnly?: boolean;
    onSelect: (nodeId: string, execution: ActivityCall) => void;
    // Removes the steps; offered when nothing follows them.
    onDelete?: () => void;
}> = ({ steps, label, active = false, stopped = false, railOnly = false, onSelect, onDelete }) => {
    const { t } = useTranslation();
    const selection = React.useContext(ToolActivitySelectionContext);
    const calls = steps.flatMap(step => step.calls.map(execution => ({ nodeId: step.nodeId, execution })));
    const [opened, setExpanded] = useState<boolean>();
    const expanded = opened ?? (stopped || steps.some(step => step.nodeId === selection?.nodeId)
        || failedCall(calls[calls.length - 1].execution));
    const callRow = (nodeId: string, execution: ActivityCall, text: string, sx?: object) => {
        const Icon = activityIcon(execution);
        const selected = selection?.nodeId === nodeId && selection.executionId === execution.id;
        const statusLabel = t(`terminal.status.${execution.status}`, { defaultValue: execution.status });
        const StatusIcon = execution.status === 'completed' ? CheckCircleOutlineIcon
            : execution.status === 'failed' || execution.status === 'rejected' ? ErrorOutlineIcon
            : execution.status === 'interrupted' ? PauseCircleOutlineIcon : HelpOutlineIcon;
        return <ButtonBase key={`${nodeId}-${execution.id}`} aria-label={activityLabel(execution, t)} aria-pressed={selected}
            title={text} onClick={() => onSelect(nodeId, execution)}
            sx={{ display: 'flex', width: '100%', minWidth: 0, justifyContent: 'flex-start', gap: 0.5, py: '2px',
                pl: 0, pr: 0.5, borderRadius: 0.5, bgcolor: selected ? 'action.selected' : 'transparent',
                color: selected ? 'text.primary' : 'text.secondary', textAlign: 'left',
                '&:hover': { bgcolor: selected ? 'action.selected' : 'action.hover' },
                '&.Mui-focusVisible': { outline: '2px solid', outlineColor: 'primary.main' }, ...sx }}>
            <Icon sx={{ width: 10, height: 10, flexShrink: 0 }} />
            <Typography component="span" sx={{ flex: 1, minWidth: 0, fontSize: textVar.xxs, ...quietText,
                overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' }}>{text}</Typography>
            <Tooltip title={statusLabel}>
                <Box component="span" role={execution.status === 'running' ? undefined : 'img'}
                    aria-label={execution.status === 'running' ? undefined : statusLabel}
                    sx={{ width: 12, height: 12, flexShrink: 0, display: 'flex', alignItems: 'center',
                        justifyContent: 'center', color: failedCall(execution) ? 'error.main' : 'text.secondary' }}>
                    {execution.status === 'running'
                        ? <CircularProgress size={8} color="inherit" aria-label={statusLabel} />
                        : <StatusIcon sx={{ width: 10, height: 10 }} />}
                </Box>
            </Tooltip>
        </ButtonBase>;
    };
    const compact = !stopped && calls.every(({ execution }) => execution.status === 'completed')
        && (railOnly || calls.length > 1 || 'args' in calls[0].execution);
    const single = !compact && calls.length === 1 ? calls[0] : undefined;
    const progress = active && !single ? t('dataThread.planCompletedStage', {
        defaultValue: 'Completed {{done}}/{{total}}',
        done: calls.filter(({ execution }) => execution.status === 'completed').length,
        total: calls.length,
    }) : undefined;
    return <Box data-tool-activity-row sx={{ width: '100%', minWidth: 0,
        '& [data-tool-activity-delete]': { opacity: 0 }, '&:hover [data-tool-activity-delete], &:focus-within [data-tool-activity-delete]': { opacity: 1 } }}>
        <Box sx={{ position: 'relative', display: 'flex', alignItems: 'center', minWidth: 0 }}>
        {railOnly ?
            <Tooltip title={t('dataThread.viewStepActivity', { defaultValue: 'View step tool calls' })}>
                <ButtonBase data-activity-toggle aria-expanded={expanded} onClick={() => setExpanded(!expanded)}
                    aria-label={t('dataThread.viewStepActivity', { defaultValue: 'View step tool calls' })}
                    disableRipple
                    sx={{ position: 'absolute', insetInlineStart: 'var(--activity-rail-center)', top: -10,
                        width: 20, height: 20, marginInlineStart: '-10px', zIndex: 1, color: 'text.secondary',
                        '&::before': { content: '""', width: 'var(--df-rail-width, 2px)', height: 'var(--df-rail-width, 2px)',
                            bgcolor: 'var(--activity-rail-color)', borderBlock: '3px solid', borderColor: 'background.paper',
                            boxSizing: 'content-box' },
                        '& svg': { display: 'none' },
                        '&:hover, &.Mui-focusVisible, &[aria-expanded="true"]': {
                            '&::before': { display: 'none' },
                            '& svg': { display: 'block' },
                        },
                        '&.Mui-focusVisible': { outline: '1px solid currentColor' } }}>
                    <ExpandMoreIcon sx={{ fontSize: 10, bgcolor: 'background.paper', transform: expanded ? 'rotate(180deg)' : undefined }} />
                </ButtonBase>
            </Tooltip>
        : single ? callRow(single.nodeId, single.execution, label, { flex: 1, width: 'auto' }) : <ButtonBase onClick={() => setExpanded(!expanded)} aria-expanded={expanded}
        aria-label={t('dataThread.viewStepActivity', { defaultValue: 'View step tool calls' })}
        aria-description={progress}
        title={label} sx={{ flex: 1, minWidth: 0, justifyContent: 'flex-start', gap: 0.5,
            py: '2px', color: 'text.secondary', textAlign: 'left', '&:hover': { bgcolor: 'action.hover' },
            '&.Mui-focusVisible': { outline: '2px solid', outlineColor: 'primary.main' } }}>
        <ChevronRightIcon sx={{ width: 10, height: 10, flexShrink: 0, transform: expanded ? 'rotate(90deg)' : undefined }} />
        {active && !expanded && <CircularProgress size={8} color="inherit" sx={{ flexShrink: 0 }} />}
        {!expanded && calls.some(({ execution }) => failedCall(execution)) &&
            <ErrorOutlineIcon color="error" aria-label={t('terminal.status.failed')} sx={{ fontSize: 12 }} />}
        {!compact && <Typography component="span" sx={{ minWidth: 0, fontSize: textVar.xxs, ...quietText,
            overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' }}>{label}</Typography>}
        <Typography component="span" sx={{ flexShrink: 0, fontSize: textVar.xxs, color: 'text.disabled', whiteSpace: 'nowrap' }}>
            {progress ?? t('dataThread.toolCallCount', { count: calls.length, defaultValue: calls.length === 1 ? '1 call' : '{{count}} calls' })}
        </Typography>
        </ButtonBase>}
        {onDelete && (!railOnly || expanded) && <Box data-tool-activity-delete sx={{ flexShrink: 0, transition: transition.fast,
            ...(railOnly && { position: 'absolute', top: 4, right: 0, zIndex: 1 }),
            '& .MuiIconButton-root': { p: '2px' }, '& svg': { fontSize: 14 } }}>
            <ArtifactDeleteButton label={t('dataThread.deleteStep', { defaultValue: 'Delete step' })} onClick={onDelete} />
        </Box>}
        </Box>
        {!single && <Collapse in={expanded} unmountOnExit>
            <Box sx={{ minWidth: 0, pl: 0, py: railOnly ? 0.5 : 0, pr: railOnly && onDelete ? 2.5 : 0 }}>
                {calls.map(({ nodeId, execution }) => callRow(nodeId, execution, activityLabel(execution, t)))}
            </Box>
        </Collapse>}
    </Box>;
};


/** The active step of a run's progress; shimmers while the run works on it. */
export const ThinkingStepsBanner = (steps: (ProgressStep | string)[], sx?: SxProps, active: boolean = true) => {
    const lastStep = steps.length > 0 ? steps[steps.length - 1] : '';
    // Between steps the run shows the one it just finished, with a spinner after it for what comes next.
    const between = active && typeof lastStep !== 'string' && lastStep.status !== 'running';
    return (
        <Box sx={{ ...sx }}>
            <PlanStepsView steps={lastStep ? [lastStep] : []} activeLastStep={active}
                trailing={between ? <>
                    <CheckIcon sx={{ width: 10, height: 10, flexShrink: 0, mt: '2px', color: 'success.main' }} />
                    <CircularProgress size={8} thickness={6} sx={{ flexShrink: 0, mt: '3px', ml: '2px', color: 'text.disabled' }} />
                </> : undefined} />
        </Box>
    );
};

const WorkspacePanel: FC<{
    tables: DictTable[],
    chartElements: { tableId: string, chartId: string, element: any }[],
    sx?: SxProps,
}> = function ({ tables, chartElements, sx }) {
    const theme = useTheme();
    const { t } = useTranslation();
    const dispatch = useDispatch();
    const charts = useSelector(dfSelectors.getAllCharts);
    const focusedId = useSelector((state: DataFormulatorState) => state.focusedId);
    const focusedTableId = React.useMemo(() => {
        if (!focusedId) return undefined;
        if (focusedId.type === 'table') return focusedId.tableId;
        if (focusedId.type === 'chart') {
            const chart = charts.find(c => c.id === focusedId.chartId);
            return chart?.tableRef;
        }
        return undefined;
    }, [focusedId, charts]);
    const focusedChartId = focusedId?.type === 'chart' ? focusedId.chartId : undefined;
    const conceptShelfItems = useSelector((state: DataFormulatorState) => state.conceptShelfItems);
    const [uploadDialogOpen, setUploadDialogOpen] = useState(false);
    const [workspaceExpanded, setWorkspaceExpanded] = useState(false);

    const fileItemSx = (isActive: boolean, isNested: boolean = false) => ({
        display: 'flex',
        alignItems: 'center',
        gap: 0.5,
        px: 0.75,
        py: '3px',
        borderRadius: 0.75,
        cursor: 'pointer',
        fontSize: textVar.xs,
        transition: transition.fast,
        backgroundColor: isActive ? alpha(theme.palette.primary.main, 0.08) : 'transparent',
        '&:hover': {
            backgroundColor: isActive ? alpha(theme.palette.primary.main, 0.12) : ink(0.04),
        },
    });

    const getTableIcon = (table: DictTable) => {
        const isStreaming = (table.source?.type === 'stream' || table.source?.type === 'database') && table.source?.autoRefresh;
        const iconSx = { width: 14, height: 14, color: 'text.secondary', flexShrink: 0 };
        if (isStreaming) return <StreamIcon sx={{ ...iconSx, color: theme.palette.success.main, animation: 'pulse 2s infinite', '@keyframes pulse': { '0%': { opacity: 1 }, '50%': { opacity: 0.4 }, '100%': { opacity: 1 } } }} />;
        if (table.virtual) return <TableIcon sx={{ ...iconSx, width: 14, height: 14 }} />;
        return <TableIcon sx={iconSx} />;
    };

    const getChartIcon = (chartType: string) => {
        const template = getChartTemplate(chartType);
        if (template && template.icon) {
            // Use chart template icon (it's an image path)
            if (typeof template.icon === 'string') {
                return <Box component="img" src={template.icon} sx={{ width: 14, height: 14, objectFit: 'contain' }} />;
            }
            // Or it could be a React component
            return <Box sx={{ width: 14, height: 14, display: 'flex', alignItems: 'center', justifyContent: 'center', color: 'text.secondary' }}>{template.icon}</Box>;
        }
        // Fallback to generic chart icon
        return <InsightIcon sx={{ fontSize: iconVar.sm, color: 'text.secondary' }} />;
    };

    const getChartFields = (chart: Chart) => {
        const encodings = Object.entries(chart.encodingMap)
            .filter(([_, encoding]) => encoding.fieldID)
            .map(([channel, encoding]) => {
                const field = conceptShelfItems.find(f => f.id === encoding.fieldID);
                return field?.name || encoding.fieldID;
            })
            .filter(Boolean);
        return encodings.slice(0, 3).join(', ') + (encodings.length > 3 ? '...' : '');
    };

    const getOriginalTableName = (table: DictTable): string | null => {
        if (table.derive) return null;
        const name = table.source?.originalTableName;
        if (!name || name === (table.displayId || table.id)) return null;
        return name;
    };

    const getSourceTooltip = (table: DictTable): string | null => {
        if (table.derive) return null;
        const src = table.source;
        if (!src) return null;
        switch (src.type) {
            case 'file': return src.fileName || t('dataThread.sourceFile');
            case 'paste': return t('dataThread.sourcePaste');
            case 'url': return src.url || t('dataThread.sourceUrl');
            case 'stream': {
                if (src.url) {
                    try { return new URL(src.url).hostname; } catch { /* fall through */ }
                }
                return t('dataThread.sourceStream');
            }
            case 'database': return src.databaseTable || t('dataThread.sourceDatabase');
            case 'example': return t('dataThread.sourceExample');
            case 'extract': return t('dataThread.sourceExtract');
            default: return null;
        }
    };

    return (
        <Box sx={{ ...sx,
            py: 0,
            mb: 0.5,
            backgroundColor: ink(0.02),
            borderBottom: `1px solid ${borderColor.divider}`,
            userSelect: 'none',
        }}>
            <Box
                sx={{
                    display: 'flex',
                    alignItems: 'center',
                    px: 0.75,
                    py: '4px',
                    borderRadius: 0.75,
                }}
            >
                <Box
                    sx={{ display: 'flex', alignItems: 'center', cursor: 'pointer', borderRadius: 0.75,
                        '&:hover': { backgroundColor: ink(0.04) },
                        pr: 0.5, py: 0.5,
                    }}
                    onClick={() => setWorkspaceExpanded(!workspaceExpanded)}
                >
                    {workspaceExpanded ?
                        <ExpandMoreIcon sx={{ fontSize: iconVar.sm, color: ink(0.5) }} /> :
                        <ChevronRightIcon sx={{ fontSize: iconVar.sm, color: ink(0.5) }} />
                    }
                    <Typography sx={{ fontSize: textVar.xs, fontWeight: weight(600), color: ink(0.55), textTransform: 'uppercase', letterSpacing: '0.5px', ml: 0.5 }}>
                        {t('dataThread.workspace')}
                    </Typography>
                </Box>
                <Box
                    onClick={(e) => { e.stopPropagation(); setUploadDialogOpen(true); }}
                    sx={{
                        display: 'flex', alignItems: 'center', gap: '2px',
                        ml: 'auto', px: '5px', py: '2px', borderRadius: 0.75,
                        cursor: 'pointer', 
                        color: theme.palette.primary.textColor || theme.palette.primary.main,
                        '&:hover': { backgroundColor: alpha(theme.palette.primary.main, 0.08) },
                    }}
                >
                    <AddIcon sx={{ fontSize: iconVar.sm }} />
                    <Typography sx={{ fontSize: textVar.xs, fontWeight: weight(600) }}>{t('dataThread.addData')}</Typography>
                </Box>
            </Box>

            <Collapse in={workspaceExpanded} timeout={150}>
                <Box sx={{ display: 'flex', flexDirection: 'column', gap: '2px', mt: '2px', ml: '14px', py: 0.5 }}>
                    {tables.map((table, tableIndex) => {
                        const isTableActive = focusedTableId === table.id;
                        const tableCharts = chartElements.filter(ce => ce.tableId === table.id);
                        const originalName = getOriginalTableName(table);
                        const sourceTooltipText = getSourceTooltip(table);
                        const isLastTable = tableIndex === tables.length - 1;

                        const handleTableClick = () => {
                            dispatch(dfActions.setFocused({ type: 'table', tableId: table.id }));
                        };

                        return (
                            <Box
                                key={table.id}
                                sx={{
                                    position: 'relative',
                                    pl: 1.5,
                                    '&::before': {
                                        content: '""',
                                        position: 'absolute',
                                        left: 0,
                                        top: 0,
                                        bottom: isLastTable ? 'calc(100% - 10px)' : 0,
                                        width: '1px',
                                        backgroundColor: ink(0.1),
                                    },
                                    '&::after': {
                                        content: '""',
                                        position: 'absolute',
                                        left: 0,
                                        top: '10px',
                                        width: '8px',
                                        height: '1px',
                                        backgroundColor: ink(0.1),
                                    }
                                }}
                            >
                                <Tooltip title={sourceTooltipText || ''} placement="right" arrow disableHoverListener={!sourceTooltipText}>
                                    <Box
                                        sx={fileItemSx(isTableActive)}
                                        onClick={handleTableClick}
                                    >
                                        {getTableIcon(table)}
                                        <Box sx={{ flex: 1, minWidth: 0 }}>
                                            <Typography sx={{
                                                fontSize: textVar.xs,
                                                fontWeight: isTableActive ? weight(600) : weight(400),
                                                color: isTableActive ? 'primary.main' : 'text.primary',
                                                overflow: 'hidden',
                                                textOverflow: 'ellipsis',
                                                whiteSpace: 'nowrap',
                                            }}>
                                                {table.displayId || table.id}
                                            </Typography>
                                            {originalName && (
                                                <Typography sx={{
                                                    fontSize: textVar.xxs,
                                                    color: 'text.disabled',
                                                    lineHeight: 1.2,
                                                    mt: '2px',
                                                    overflow: 'hidden',
                                                    textOverflow: 'ellipsis',
                                                    whiteSpace: 'nowrap',
                                                }}>
                                                    {originalName}
                                                </Typography>
                                            )}
                                        </Box>
                                        {table.description && (
                                            <InsertDriveFileOutlinedIcon sx={{ fontSize: textVar.xxs, color: 'text.disabled', flexShrink: 0 }} />
                                        )}
                                    </Box>
                                </Tooltip>

                                {/* Show all charts for this table with vertical guide line */}
                                {tableCharts.length > 0 && (
                                    <Box sx={{
                                        position: 'relative',
                                        ml: '14px',
                                        mt: '2px',
                                    }}>
                                        {tableCharts.map((chartElement, idx) => {
                                            const chart = charts.find(c => c.id === chartElement.chartId);
                                            if (!chart) return null;

                                            const isChartActive = focusedChartId === chart.id;
                                            const isLast = idx === tableCharts.length - 1;

                                            const handleChartClick = () => {
                                                dispatch(dfActions.setFocused({ type: 'chart', chartId: chart.id }));
                                            };

                                            return (
                                                <Box
                                                    key={chart.id}
                                                    sx={{
                                                        position: 'relative',
                                                        pl: 1.5, // Connector area
                                                        '&::before': {
                                                            content: '""',
                                                            position: 'absolute',
                                                            left: 0,
                                                            top: 0,
                                                            bottom: isLast ? '50%' : 0,
                                                            width: '1px',
                                                            backgroundColor: ink(0.1),
                                                        },
                                                        '&::after': {
                                                            content: '""',
                                                            position: 'absolute',
                                                            left: 0,
                                                            top: '50%',
                                                            width: '8px',
                                                            height: '1px',
                                                            backgroundColor: ink(0.1),
                                                        }
                                                    }}
                                                >
                                                <Box
                                                    sx={fileItemSx(isChartActive, true)}
                                                    onClick={handleChartClick}
                                                >
                                                    {getChartIcon(chart.chartType)}
                                                    <Typography sx={{
                                                        fontSize: textVar.xs,
                                                        fontWeight: isChartActive ? weight(600) : weight(400),
                                                        color: isChartActive ? 'primary.main' : 'text.primary',
                                                        overflow: 'hidden',
                                                        textOverflow: 'ellipsis',
                                                        whiteSpace: 'nowrap',
                                                        flex: 1,
                                                        minWidth: 0,
                                                    }}>
                                                        {chart.chartType}
                                                    </Typography>
                                                </Box>
                                                </Box>
                                            );
                                        })}
                                    </Box>
                                )}
                            </Box>
                        );
                    })}
                </Box>
            </Collapse>

            <UnifiedDataUploadDialog
                open={uploadDialogOpen}
                onClose={() => setUploadDialogOpen(false)}
                initialTab="menu"
            />
        </Box>
    );
};

interface ThreadResponseCardProps {
    responseKind: 'agent' | 'error' | 'form';
    selected: boolean;
    highlighted?: boolean;
    prompt?: string;
    content: string;
    prominent?: boolean;
    workUpdate?: boolean;
    children?: React.ReactNode;
    onSelect: () => void;
    onDelete?: () => void;
}

const ThreadResponseCard: FC<ThreadResponseCardProps> = ({
    responseKind,
    selected,
    highlighted = false,
    prompt,
    content,
    prominent = false,
    workUpdate = false,
    children,
    onSelect,
    onDelete,
}) => {
    const theme = useTheme();
    const { t } = useTranslation();
    const indicatorCount = React.Children.count(children);
    return (
        <Box
            onClick={onSelect}
            data-selected={selected || undefined}
            sx={{
                minWidth: 0,
                cursor: 'pointer',
                position: 'relative',
                boxSizing: 'border-box',
                padding: '4px 8px 4px 6px',
                width: '100%',
                borderRadius: cardRadius('6px'),
                ...(selected ? selectionOutline(focusColor(theme, theme.palette.primary)) : { boxShadow: 'none' }),
                backgroundColor: 'transparent',
                '&:hover': {
                    backgroundColor: selected ? 'transparent' : 'action.hover',
                },
                '& .response-delete-btn': { opacity: 0, transition: 'opacity 0.15s' },
                '&:hover .response-delete-btn': { opacity: 1 },
            }}
        >
            <Box sx={{ minWidth: 0 }}>
                {prompt && (
                    <Typography sx={{
                        fontSize: textVar.xs, color: 'text.secondary', ...quietText, mb: '1px',
                        display: '-webkit-box', WebkitLineClamp: 1, WebkitBoxOrient: 'vertical',
                        overflow: 'hidden', wordBreak: 'break-word',
                    }}>
                        {prompt}
                    </Typography>
                )}
                <Typography component="div" sx={{
                    fontSize: textVar.xs,
                    color: selected || prominent ? 'text.primary' : 'text.secondary',
                    lineHeight: 1.4, fontWeight: weight(400),
                    display: '-webkit-box', WebkitLineClamp: workUpdate ? 4 : 2, WebkitBoxOrient: 'vertical',
                    overflow: 'hidden', wordBreak: 'break-word',
                }}>
                    {indicatorCount > 0 && <Box component="span" data-execution-commands sx={{ display: 'inline-flex',
                        alignItems: 'center', verticalAlign: '-0.125em', mr: 0.5, gap: 0.5,
                        '& > svg': { width: 12, height: 12, display: 'block' } }}>
                        {children}
                    </Box>}
                    {content}
                </Typography>
            </Box>
            {onDelete && (
                <Tooltip title={t('chartRec.pauseDelete')}>
                    <IconButton
                        className="response-delete-btn"
                        size="small"
                        color="error"
                        aria-label={t('chartRec.pauseDelete')}
                        sx={{
                            position: 'absolute', top: 2, right: 2, p: 0.25,
                            bgcolor: alpha(theme.palette.background.paper, 0.75),
                            backdropFilter: 'blur(2px)',
                            '&:hover': {
                                bgcolor: alpha(theme.palette.error.main, 0.14),
                                transform: 'scale(1.1)',
                            },
                        }}
                        onClick={(event) => {
                            event.stopPropagation();
                            onDelete();
                        }}
                    >
                        <DeleteIcon sx={{ fontSize: iconVar.md }} />
                    </IconButton>
                </Tooltip>
            )}
        </Box>
    );
};

/** How many of a long stretch of chat's latest entries stay out of its folded stack. */
const CHAT_STACK_TAIL = 3;

const settleStack = keyframes`
    from { transform: translateY(-6px) scaleY(1.15); opacity: 0; }
    to { transform: none; opacity: 1; }`;

const unfoldRun = keyframes`
    from { transform: translateY(-10px); opacity: 0; }
    to { transform: none; opacity: 1; }`;

/** One line of a collapsed thread's preview. */
type ThreadPreviewLine = { role: 'user' | 'agent' | 'item'; text: string };
/** A step still at work, shown under a collapsed thread: running, or waiting on the user. */
type LiveStatus = 'running' | 'waiting';
/** What a collapsed thread, or part of one, shows: its charts, counts and lines. */
type ThreadNodeSummary = { outputs: ThreadOutput[]; lines: ThreadPreviewLine[] };

/** A derivation's sources on one line ("Using ⊞ papers ⊞ countries +2"): the ones that fit, then how many more,
 *  with every name in the tooltip of the count. */
const SourcesLine: FC<{ label: string; names: string[]; sources: React.ReactNode[] }> = ({ label, names, sources }) => {
    const fitting = useFittingItems(sources, names.join('\n'));
    return <Box ref={fitting.ref} sx={{ display: 'flex', flexWrap: 'wrap', alignItems: 'center', minWidth: 0, maxWidth: '100%',
        columnGap: '6px', rowGap: 0, pl: 0.5, color: 'text.secondary', fontSize: textVar.xs, lineHeight: 1.4 }}>
        <Typography component="span" sx={{ fontSize: 'inherit', lineHeight: 'inherit', color: 'inherit', flexShrink: 0 }}>{label}</Typography>
        {fitting.shown}
        {fitting.more > 0 && <Tooltip title={names.slice(sources.length - fitting.more).join(', ')}>
            <Box component="span" sx={{ flexShrink: 0, color: 'text.disabled', cursor: 'default' }}>+{fitting.more}</Box>
        </Tooltip>}
    </Box>;
};

let SingleThreadGroupView: FC<{
    // The thread to render: its nodes in order (design-docs/58).
    thread: ThreadSpec,
    threadLabel?: string, // Header label; absent on continuation segments
    threadName?: string, // The whole thread's label ("thread - 1"), for its conversation
    threadSummary?: string,
    // A collapsed thread's requests, responses, and results, one per line.
    threadLines?: ThreadPreviewLine[],
    // What the thread produced (charts, reports, apps) in order; a collapsed thread shows them as a deck.
    threadOutputs?: ThreadOutput[],
    // The user just collapsed or expanded this thread: play the transition.
    animateToggle?: boolean,
    // Whether the focused item is in this thread.
    containsFocus?: boolean,
    historyCollapsed?: boolean,
    onToggleHistory?: () => void,
    layoutKey?: string,
    // The turns that start the thread's blocks: each starts a run (a request and all it produced).
    blockStarts?: Set<string>,
    // A sub-thread shows only its runs from the block starting at `start` up to the one at `end`.
    segment?: { start?: string; end?: string },
    // The next part of a long thread, named at this part's end; a click goes to it.
    continuesIn?: string,
    onContinue?: () => void,
    chartElements: { tableId: string, chartId: string, element: any }[];
    // The focused node and everything above it.
    highlightedNodeIds: Set<string>;
    sx?: SxProps
}> = function ({
    thread,
    threadLabel,
    threadName,
    threadSummary,
    threadLines = [],
    threadOutputs = [],
    animateToggle = false,
    containsFocus = false,
    historyCollapsed = false,
    onToggleHistory,
    layoutKey,
    blockStarts,
    segment,
    continuesIn,
    onContinue,
    chartElements,
    highlightedNodeIds,
    sx
}) {

    let tables = useSelector(dfSelectors.getAllTables);
    const { t } = useTranslation();
    const toolSelection = React.useContext(ToolActivitySelectionContext);
    const tableById = useMemo(() => new Map(tables.map(t => [t.id, t])), [tables]);
    let textTurns = useSelector((state: DataFormulatorState) => state.textTurns);
    const turnById = useMemo(() => new Map(textTurns.map(tt => [tt.id, tt])), [textTurns]);
    const loadedTableNodes = useSelector((state: DataFormulatorState) => state.loadedTableNodes);
    const externalReferences = useSelector((state: DataFormulatorState) => state.externalTableReferences);
    const fileNodes = useSelector((state: DataFormulatorState) => state.fileNodes);
    const artifactSets = useSelector((state: DataFormulatorState) => state.artifactSets);
    const generatedReports = useSelector(dfSelectors.getThreadReports);
    const threadGraph = useSelector(dfSelectors.getThreadGraph);
    const draftNodes = useSelector((state: DataFormulatorState) => state.draftNodes);
    let charts = useSelector(dfSelectors.getAllCharts);
    let focusedId = useSelector((state: DataFormulatorState) => state.focusedId);
    const canvasTarget = useSelector(dfSelectors.selectCanvasTarget);
    let focusedChartId = focusedId?.type === 'chart' ? focusedId.chartId : undefined;
    const theme = useTheme();
    const dispatch = useDispatch();
    // Conversation chains keyed by their first message; folded until opened.
    const [deletingFiles, setDeletingFiles] = useState<Set<string>>(new Set());
    // Entries of folded stretches of chat the user opened; a stack holding any of them stays open (even when
    // focusing one of its entries splits it). Kept by the thread panel (OpenedChatContext); folded again on reload.
    const localOpenedChat = useState<Set<string>>(new Set());
    const [openedChat, setOpenedChat] = React.useContext(OpenedChatContext) ?? localOpenedChat;
    // The stack the user just opened or folded, so only that change animates.
    const [stackMotion, setStackMotion] = useState<{ keys: Set<string>; opening: boolean }>();
    // The opened stack whose fold link is hovered: its entries tint to show what folding hides.
    const [foldPreview, setFoldPreview] = useState<string>();
    useEffect(() => {
        if (!stackMotion) return;
        const timer = setTimeout(() => setStackMotion(undefined), 700);
        return () => clearTimeout(timer);
    }, [stackMotion]);
    const deleteFile = async (path: string) => {
        if (deletingFiles.has(path)) return;
        setDeletingFiles(current => new Set(current).add(path));
        try {
            await deleteWorkspaceFile(path);
            dispatch(dfActions.removeFileNodes(path));
        } catch {
            dispatch(dfActions.addMessages({ timestamp: Date.now(), type: 'error',
                component: t('dataThread.workspace', { defaultValue: 'Workspace' }),
                value: t('dataThread.failedDeleteFile', { name: path, defaultValue: `Failed to delete ${path}` }),
            }));
        } finally {
            setDeletingFiles(current => {
                const next = new Set(current);
                next.delete(path);
                return next;
            });
        }
    };

    const isHL = (id: string) => highlightedNodeIds.has(id);
    const shouldHighlightThread = thread.nodeIds.some(id => isHL(id) || threadGraph.membersOf(id).some(isHL));
    // Tables on the focused chain light their cards and chart thumbnails.
    const highlightedTableIds = [...highlightedNodeIds]
        .map(id => tableById.has(id) ? id : threadGraph.nodes.get(id)?.tableId)
        .filter((id): id is string => !!id);
    const focusedTableId = canvasTarget?.type === 'table' ? canvasTarget.tableId
        : canvasTarget?.type === 'chart' ? charts.find(chart => chart.id === canvasTarget.chartId)?.tableRef : undefined;

    let tableCardProps: Omit<BuildTableCardProps, 'tableId'> = {
        tables, chartElements, usedIntermediateTableIds: [],
        highlightedTableIds, focusedTableId, focusedChartId,
        parentTable: undefined, tableIdList: [], collapsed: false, dispatch,
        t,
    };
    let _buildTableCard = (tableId: string) => buildTableCard({ tableId, ...tableCardProps });
    /** Pointer to a table whose card lives in the shelf. */
    let _buildRefChip = (tableId: string, loadedTableNodeId?: string) => buildTableRefChip({
        tableId, loadedTableNodeId, table: tableById.get(tableId),
        focused: loadedTableNodeId
            ? focusedId?.type === 'reference' && focusedId.referenceId === loadedTableNodeId
            : tableId === focusedTableId, dispatch,
        onDelete: () => dispatch(dfActions.deleteTable(tableId)),
        deleteLabel: t('dataThread.deleteTable'),
    });

    type TimelineItem = { outputNodeId?: string; turnId?: string; live?: LiveStatus; key: string; element: React.ReactNode; type: 'used-table' | 'trigger' | 'table' | 'chart' | 'leaf-trigger' | 'leaf-table' | 'artifact' | 'merge'; highlighted: boolean; tableId?: string; chartType?: string; isRunning?: boolean; isClarifying?: boolean; isCompleted?: boolean; interactionEntry?: InteractionEntry; reportId?: string; gutterIcon?: React.ReactNode; artifactTone?: 'agent' | 'error'; secondaryActivity?: boolean; memberKeys?: string[];
        railOnly?: boolean;
        /** A file row's file, for its rail mark's kind (StepMarker). */ filePath?: string;
        /** What a message row comes from, where its rail mark is just that (StepMarker). */ actor?: 'user' | 'agent' | 'workflow' };
    let timelineItems: (TimelineItem & { exchangeId?: string })[] = [];
    // The open row of consecutive tool-only steps (see activityRow).
    let toolGroup: { item: TimelineItem; steps: ToolStep[]; actionId?: string } | null = null;

    // ── Data lineage: the "Using sources" note before a derived table ──
    const computationSourcesOf = (table: DictTable | undefined): ComputationInputSource[] => {
        if (!table?.derive) return [];
        if (table.derive.inputSources) return table.derive.inputSources;
        return table.derive.source.map(id => ({
            id, kind: 'data' as const,
            displayName: tableById.get(id)?.displayId || id.replace(/\.[^/.]+$/, ''),
        }));
    };
    const sourceTableOf = (source: ComputationInputSource) => source.kind === 'data'
        ? tables.find(table => table.id === source.id
            || table.id === source.displayName
            || table.displayId === source.displayName
            || table.virtual?.tableId === source.displayName)
        : undefined;
    const focusComputationSource = (source: ComputationInputSource) => {
        if (source.kind === 'file') {
            dispatch(dfActions.setFocused({ type: 'file', fileName: source.displayName }));
            return;
        }
        const sourceTable = sourceTableOf(source);
        if (sourceTable) dispatch(dfActions.setFocused({ type: 'table', tableId: sourceTable.id }));
    };
    /** The data already in use above a node: earlier tables and the data they were computed from. */
    const inputContextOf = (nodeId: string): ComputationInputSource[] => {
        const sources = new Map<string, ComputationInputSource>();
        const addTable = (table: DictTable | undefined) => {
            if (!table) return;
            sources.set(`data:${table.id}`, { id: table.id, kind: 'data', displayName: table.displayId || table.id });
            for (const source of computationSourcesOf(table)) sources.set(`${source.kind}:${source.id}`, source);
        };
        for (const id of threadGraph.ancestors(nodeId)) {
            const node = threadGraph.nodes.get(id);
            const members = node?.kind === 'artifact-set' ? threadGraph.membersOf(id).map(member => threadGraph.nodes.get(member)) : [node];
            for (const item of members) {
                if (item?.kind === 'table') addTable(tableById.get(item.id));
                if (item?.kind === 'loaded-table' && item.tableId) addTable(tableById.get(item.tableId));
            }
        }
        return [...sources.values()];
    };
    const pushSourcesNote = (table: DictTable, highlighted: boolean) => {
        const inputSources = computationSourcesOf(table);
        if (!inputSources.length) return;
        const previousInputSources = inputContextOf(table.id);
        const contextIds = new Set(previousInputSources.map(source => getConversationSourceKey(source, tables)));
        const transition = inputSources.every(source => contextIds.has(getConversationSourceKey(source, tables)))
            ? 'continue'
            : classifyInputSourceTransition(
                previousInputSources.map(source => ({ ...source, id: getConversationSourceKey(source, tables) })),
                inputSources.map(source => ({ ...source, id: getConversationSourceKey(source, tables) })),
            );
        if (!shouldShowInputSourceTransition(transition, table.derive?.trigger.tableId, inputSources.map(source => sourceTableOf(source)?.id))) return;
        const provenanceColor = highlighted ? (theme.palette.primary.textColor ?? theme.palette.primary.main) : theme.palette.text.secondary;
        const sourceName = (source: ComputationInputSource) => source.kind === 'file'
            ? source.displayName.replace(/^\/?scratch\//, '') : sourceTableOf(source)?.displayId || source.displayName;
        timelineItems.push({
            key: `sources-${table.id}`,
            outputNodeId: table.id,
            type: 'merge',
            highlighted,
            element: (
                <SourcesLine label={t(transition === 'switch' ? 'dataThread.switchingSources' : 'dataThread.usingSources')}
                    names={inputSources.map(sourceName)}
                    sources={inputSources.map((source, idx) => (
                        <Box key={`${source.id}-${idx}`} component="button" type="button" title={source.displayName}
                            disabled={source.kind === 'data' && !sourceTableOf(source)}
                            onClick={() => focusComputationSource(source)}
                            sx={{
                                display: 'inline-flex', alignItems: 'center', columnGap: '3px', minWidth: 0, maxWidth: '100%',
                                '& .MuiSvgIcon-root': { flexShrink: 0 },
                                m: 0, p: 0, border: 0, bgcolor: 'transparent',
                                color: provenanceColor, font: 'inherit', lineHeight: 'inherit', textAlign: 'left',
                                cursor: 'pointer',
                                '&:hover': { color: highlighted ? theme.palette.primary.dark : theme.palette.text.primary, textDecoration: 'underline' },
                                '&:disabled': { color: 'inherit', cursor: 'default', textDecoration: 'none' },
                            }}>
                            {source.kind === 'file'
                                ? <FileTypeIcon path={source.displayName} size={textVar.xs} sx={{ color: 'inherit' }} />
                                : <TableIcon sx={{ fontSize: textVar.xs, color: 'inherit' }} />}
                            <Box component="span" sx={{ minWidth: 0, overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' }}>
                                {sourceName(source)}
                            </Box>
                        </Box>
                    ))} />
            ),
        });
    };

    // ── Items ──
    const pushTableAndChartItems = (tableId: string, tableCard: any, highlighted: boolean) => {
        if (!Array.isArray(tableCard)) return;
        tableCard.forEach((subItem: any, j: number) => {
            if (!subItem) return;
            const subKey = subItem?.key || `card-${tableId}-${j}`;
            const isChart = subKey.startsWith('relevant-chart-');
            const chartId = isChart ? subKey.match(/(?:chart)-(.+)$/)?.[1] : undefined;
            timelineItems.push({
                key: subKey,
                outputNodeId: tableId,
                type: isChart ? 'chart' : 'table',
                tableId: isChart ? undefined : tableId,
                chartType: chartId ? charts.find(c => c.id === chartId)?.chartType : undefined,
                highlighted,
                element: subItem,
            });
        });
    };
    const pushChartsOf = (tableId: string, outputNodeId: string, keyPrefix: string, highlighted: boolean) => {
        const tableCharts = chartElements.filter(ce => ce.tableId === tableId);
        buildChartCards(tableCharts, focusedChartId, false)
            .forEach((el, i) => timelineItems.push({ key: `${keyPrefix}-${tableId}-${i}`, outputNodeId, type: 'chart', highlighted, element: el,
                chartType: charts.find(chart => chart.id === tableCharts[i]?.chartId)?.chartType }));
    };
    const pushSourceRoot = (tableId: string, highlighted: boolean) => {
        timelineItems.push({ key: `origin-ref-${tableId}`, outputNodeId: tableId, type: 'table', tableId, highlighted, element: _buildRefChip(tableId) });
        pushChartsOf(tableId, tableId, 'origin-chart', highlighted);
    };
    const pushLoadedTable = (node: LoadedTableNode, highlighted: boolean) => {
        if (node.external) {
            const reference = externalReferences.find(item => item.id === node.tableId);
            if (!reference) return;
            const title = externalReferenceTitle(reference);
            timelineItems.push({
                key: node.id, outputNodeId: node.id, type: 'table', highlighted,
                element: <Box data-external-reference-id={reference.id} className="data-thread-card-wrapper">
                    <ThreadArtifactCard artifactType="table" title={title}
                        selected={(focusedId?.type === 'reference' && focusedId.referenceId === node.id)
                            || (focusedId?.type === 'external-table' && focusedId.referenceId === reference.id)}
                        onClick={() => dispatch(dfActions.setFocused({ type: 'reference', referenceId: node.id }))}>
                        <Box component="span" sx={{ display: 'flex', alignItems: 'center', gap: 1, minWidth: 0 }}>
                            <Typography component="span" sx={{ minWidth: 0, fontSize: textVar.sm, fontWeight: weight(500),
                                overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' }}>{title}</Typography>
                            <Typography component="span" sx={{ fontSize: textVar.xs, color: 'text.secondary', opacity: 0.75, flexShrink: 0 }}>
                                {t('externalReference.virtualNote', { defaultValue: '(virtual)' })}</Typography>
                        </Box>
                    </ThreadArtifactCard>
                </Box>,
            });
            return;
        }
        if (!tableById.has(node.tableId)) return;
        timelineItems.push({ key: node.id, outputNodeId: node.id, type: 'table', tableId: node.tableId, highlighted,
            element: _buildRefChip(node.tableId, node.id) });
        pushChartsOf(node.tableId, node.id, 'loaded-chart', highlighted);
    };
    /** A loaded table as a small chip, for a set of tables brought in together; undefined once it is gone. */
    const loadedTableChip = (node: LoadedTableNode): ThreadChip | undefined => {
        const onClick = () => dispatch(dfActions.setFocused({ type: 'reference', referenceId: node.id }));
        if (node.external) {
            const reference = externalReferences.find(item => item.id === node.tableId);
            if (!reference) return undefined;
            return { key: node.id, kind: 'table', title: externalReferenceTitle(reference), onClick,
                note: t('externalReference.virtualNote', { defaultValue: '(virtual)' }),
                selected: (focusedId?.type === 'reference' && focusedId.referenceId === node.id)
                    || (focusedId?.type === 'external-table' && focusedId.referenceId === reference.id) };
        }
        const table = tableById.get(node.tableId);
        if (!table) return undefined;
        return { key: node.id, kind: 'table', tableId: node.tableId, title: table.displayId || node.tableId, onClick,
            selected: focusedId?.type === 'reference' && focusedId.referenceId === node.id,
            onDelete: () => dispatch(dfActions.deleteTable(node.tableId)), deleteLabel: t('dataThread.deleteTable') };
    };
    /** A document as a small chip, beside the tables it came in with. */
    const fileChip = (file: FileNode): ThreadChip => ({
        key: file.id, kind: 'file', title: file.displayName || file.path,
        icon: <FileTypeIcon path={file.path} size={12} sx={{ color: 'text.secondary' }} />,
        selected: focusedId?.type === 'reference' ? focusedId.referenceId === file.id
            : canvasTarget?.type === 'file' && canvasTarget.fileName === file.path,
        onClick: () => dispatch(dfActions.setFocused({ type: 'file', fileName: file.path })),
        onDelete: () => void deleteFile(file.path), deleteDisabled: deletingFiles.has(file.path),
        deleteLabel: t('dataThread.deleteFile', { defaultValue: 'Delete file' }),
    });
    const buildReportTimelineItem = (report: GeneratedReport, highlighted: boolean) => {
        const isFocused = focusedId?.type === 'report' && focusedId.reportId === report.id;
        const rowHL = highlighted || isFocused;
        const isGenerating = report.status === 'generating';
        const gutterIcon = isGenerating
            ? <CircularProgress size={12} thickness={5} sx={{ color: theme.palette.secondary.main }} />
            : <ReportIcon sx={{ width: 14, height: 14, color: rowHL ? theme.palette.secondary.main : iconTone.muted }} />;
        return {
            key: `report-${report.id}`, outputNodeId: report.id, type: 'artifact' as const, highlighted: rowHL,
            reportId: report.id, gutterIcon,
            element: <ThreadArtifactCard artifactType="report" title={report.title || t('report.untitled')}
                selected={isFocused} preview={<ReportMiniature chartIds={report.selectedChartIds || []} width={48} peek />}
                notes={isGenerating ? t('report.composing') : undefined}
                onClick={() => dispatch(dfActions.setFocused({ type: 'report', reportId: report.id }))}
                actions={<ArtifactDeleteButton label={t('dataThread.deleteReport')}
                    onClick={() => dispatch(dfActions.deleteGeneratedReport(report.id))} />} />,
        };
    };
    const pushFile = (file: FileNode, highlighted: boolean) => {
        const selected = focusedId?.type === 'reference' ? focusedId.referenceId === file.id
            : canvasTarget?.type === 'file' && canvasTarget.fileName === file.path;
        const isApp = isAppFile(file.path);
        const rowHL = highlighted || selected;
        timelineItems.push({
            key: file.id, outputNodeId: file.id, type: 'artifact', highlighted: rowHL, filePath: file.path,
            gutterIcon: <FileTypeIcon path={file.path} size={14}
                sx={{ color: rowHL ? (isApp ? 'secondary.main' : 'primary.main') : iconTone.muted }} />,
            element: <Box className="data-thread-card-wrapper" sx={{ display: 'flex', width: '100%', minWidth: 0 }}>
                    <ThreadArtifactCard artifactType={isApp ? 'app' : 'file'} title={file.displayName} selected={selected}
                        preview={isApp ? <AppMiniature path={file.path} version={file.contentHash} /> : undefined} notes={file.notes}
                        onClick={() => dispatch(dfActions.setFocused({ type: 'file', fileName: file.path }))}
                        actions={<ArtifactDeleteButton label={t('dataThread.deleteFile', { defaultValue: 'Delete file' })}
                            disabled={deletingFiles.has(file.path)} onClick={() => void deleteFile(file.path)} />}>
                        {/* A setup file shows whether it took effect, computed now from the user's setup (design-docs/82). */}
                        {setupFileKind(file.path)
                            ? <SetupFileTitle title={file.displayName} fileName={file.path} contentHash={file.contentHash} /> : undefined}
                    </ThreadArtifactCard>
                </Box>,
        });
    };

    // ── Messages ──
    // The plan the running request wrote (after the thread's latest user message) is live while
    // the run goes on; it is drawn at the run's open end rather than where it was written.
    const threadRunning = thread.nodeIds.some(id => ['running', 'clarifying'].includes(draftNodes.find(draft => draft.id === id)?.derive.status || ''));
    const planTurnIds = thread.nodeIds.filter(id => turnById.get(id)?.plan?.length);
    const lastPromptIndex = thread.nodeIds.reduce((last, id, index) => turnById.get(id)?.prompt ? index : last, -1);
    // A stop belongs to the preceding request, even after a follow-up replaces the draft.
    const stoppedSteps = new Set<string>();
    let beforeStop = false;
    for (const id of [...thread.nodeIds].reverse()) {
        const turn = turnById.get(id);
        if (turn?.prompt) beforeStop = !!turn.afterStop;
        else if (draftNodes.some(draft => draft.id === id && draft.derive.status === 'interrupted')) beforeStop = true;
        else if (beforeStop) stoppedSteps.add(id);
    }
    const latestPlanTurnId = planTurnIds[planTurnIds.length - 1];
    // The latest request's plan stays open until a follow-up message starts a new request.
    const currentPlanTurnId = latestPlanTurnId && thread.nodeIds.indexOf(latestPlanTurnId) > lastPromptIndex
        ? latestPlanTurnId : undefined;
    const livePlanTurnId = threadRunning ? currentPlanTurnId : undefined;
    // An unfinished plan followed by a newer one (the run was resumed or redone) is superseded.
    const supersededPlanTurnIds = new Set(planTurnIds.slice(0, -1)
        .filter(id => turnById.get(id)!.plan!.some(item => item.status === 'open')));

    // The agent's plain replies in a run the app started to repair itself (until the next message) belong to that
    // repair's row, not the conversation.
    const repairNotes = new Map<string, string[]>();
    const repairReplyIds = new Set<string>();
    {
        let repair: string | undefined;
        for (const id of thread.nodeIds) {
            const turn = turnById.get(id);
            if (!turn) continue;
            if (turn.prompt) { repair = turn.auto === 'app-repair' ? turn.id : undefined; continue; }
            const plain = !!turn.content && !turn.form && !turn.dataOperation && !turn.workflow && !turn.options?.length
                && !(turn.executions?.length) && !turn.toolCalls?.length;
            if (repair && plain) {
                repairNotes.set(repair, [...(repairNotes.get(repair) || []), turn.content]);
                repairReplyIds.add(turn.id);
            }
        }
    }

    const pushUserMessage = (turn: TextTurn, highlighted: boolean) => {
        const content = turn.workflowMessage?.kind === 'steering' ? `(steering) ${turn.prompt}` : turn.prompt!;
        const entry: InteractionEntry = { from: 'user', to: 'data-agent', role: 'prompt', content,
            ...(turn.attachments?.length ? { attachments: turn.attachments } : {}),
            ...(turn.attachmentPaths ? { attachmentPaths: turn.attachmentPaths } : {}),
            ...(turn.references?.length ? { references: turn.references } : {}), timestamp: turn.createdAt };
        // A repair the app sent on its own (the app the agent just wrote failed when it opened) is a step of the
        // work, not something the user said.
        if (turn.auto === 'app-repair') {
            // Ambient, like a tool call: no gutter icon of its own.
            const live = threadRunning && thread.nodeIds.indexOf(turn.id) >= lastPromptIndex;
            timelineItems.push({
                key: `textturn-prompt-${turn.id}-0`, turnId: turn.id, type: 'trigger', highlighted, secondaryActivity: true,
                isRunning: live, live: live ? 'running' : undefined,
                element: <AppRepairRow error={turn.prompt!} notes={repairNotes.get(turn.id) || []} live={live} />,
            });
            return;
        }
        // A follow-up the app sent because background tasks needed the agent: an event row (its tasks behind it, as
        // they are now); the agent's reply follows.
        if (turn.auto === 'task-wake') {
            const live = threadRunning && thread.nodeIds.indexOf(turn.id) >= lastPromptIndex;
            timelineItems.push({
                key: `textturn-prompt-${turn.id}-0`, turnId: turn.id, type: 'trigger', highlighted, secondaryActivity: true,
                isRunning: live, live: live ? 'running' : undefined,
                element: <TaskEventRow label={turn.prompt!} taskIds={turn.taskIds || []} live={live} />,
            });
            return;
        }
        const card = <InteractionEntryCard entry={entry} highlighted={focusedId?.type !== 'conversation' && highlighted} />;
        // A prompt nothing answers (its replies were deleted) can be removed too.
        timelineItems.push({
            key: `textturn-prompt-${turn.id}-0`, turnId: turn.id, type: 'trigger', highlighted, interactionEntry: entry, actor: 'user',
            element: threadGraph.childrenOf(turn.id).length ? card : <Box data-user-message sx={{ position: 'relative', minWidth: 0,
                '& [data-message-delete]': { opacity: 0, transition: transition.fast },
                '&:hover [data-message-delete], &:focus-within [data-message-delete]': { opacity: 1 } }}>
                {card}
                <Box data-message-delete sx={{ position: 'absolute', top: 2, right: 2, borderRadius: '50%',
                    bgcolor: alpha(theme.palette.background.paper, 0.75), '& .MuiIconButton-root': { p: '2px' }, '& svg': { fontSize: 14 } }}>
                    <ArtifactDeleteButton label={t('dataThread.deleteMessage', { defaultValue: 'Delete message' })}
                        onClick={() => dispatch(dfActions.removeTextTurn(turn.id))} />
                </Box>
            </Box>,
        });
    };

    const buildTextTurnTimelineItem = (turn: TextTurn, highlighted: boolean) => {
        const workflow = turn.workflow;
        // An open tool call is the selection; the focused message gives way to it. With the chat open, the
        // message it was brought to is the one selected.
        const isFocused = !toolSelection && ((focusedId?.type === 'text' && focusedId.textId === turn.id)
            || (focusedId?.type === 'conversation' && focusedId.anchorId === turn.id));
        const openTurn = () => { dispatch(dfActions.setFocused({ type: 'text', textId: turn.id })); };
        const rowHL = highlighted || isFocused;
        const formStatus = turn.form ? formArtifactStatus(turn.form) : undefined;
        const preview = (formStatus || turn.content || '')
            .replace(/[#*`>|]/g, ' ').replace(/\s+/g, ' ').trim();
        // Keep the UI from deleting a message that something follows. The
        // reducer still repairs these edges for programmatic removals.
        const hasDependents = threadGraph.childrenOf(turn.id).length > 0;
        const awaitingAnswer = !turn.answered && ((turn.options?.length ?? 0) > 0 || !!turn.form);
        const iconColor = focusedId?.type !== 'conversation' && rowHL
            ? theme.palette.primary.main : iconTone.muted;
        // Off the focused chain an agent's reply may be just a dot on the rail (drawn in currentColor, so the
        // timeline can still recolour it when the chain reaches it); a reply waiting for an answer keeps its face.
        const quietReply = quietOffChainSteps(theme) && !workflow && !turn.form && !rowHL && !awaitingAnswer;
        const gutterIcon = workflow
            ? <WorkflowIcon size={14} running={workflow.status === 'running'} color={workflow.status === 'paused'
                ? theme.palette.warning.main : rowHL ? theme.palette.primary.main : theme.palette.text.secondary} />
            : turn.form?.kind === 'workflow'
            ? <WorkflowIcon size={14} running={false} color={iconColor} />
            : turn.form?.kind === 'source'
            ? getConnectorIcon(turn.form.source.sourceType || '', { sx: { width: 14, height: 14, color: iconColor } })
            : turn.form
            ? <FormIcon formKind={turn.form.kind} sx={{ width: 14, height: 14, color: iconColor }} />
            : quietReply
            ? <Box sx={{ width: 6, height: 6, borderRadius: '50%', color: iconColor, backgroundColor: 'currentColor' }} />
            : getEntryGutterIcon(
                { from: 'data-agent', to: 'user', role: turn.textKind === 'clarify' && turn.answered ? 'explain' : turn.textKind, content: '' },
                iconColor,
            );
        // A completed run's record is its closing message: one card with the run's steps, then its answer.
        const card = workflow ? <WorkflowProgress turn={turn} selected={isFocused}
            answer={workflow.status === 'completed' && preview ? preview : undefined} />
        : turn.form?.kind === 'workflow' ? (
            <ThreadArtifactCard artifactType="workflow" title={turn.form.workflow.definition.name}
                notes={turn.form.workflow.saved ? formStatus : 'Workflow definition'} selected={isFocused} onClick={openTurn}
                actions={hasDependents ? undefined : <ArtifactDeleteButton label="Delete workflow definition"
                    onClick={() => dispatch(dfActions.removeTextTurn(turn.id))} />} />
        ) : turn.form?.kind === 'source' ? (
            // A connected source the agent showed: opening it browses the source's catalog on the canvas.
            <ThreadArtifactCard artifactType="file" title={turn.form.source.name} selected={isFocused} onClick={openTurn}
                notes={turn.form.source.tableName
                    ? t('dataThread.sourceAtTable', { defaultValue: 'Connected source · {{table}}', table: turn.form.source.tableName })
                    : turn.form.source.tableCount
                    ? t('dataThread.sourceTables', { defaultValue: 'Connected source · {{count}} tables', count: turn.form.source.tableCount })
                    : t('dataThread.source', { defaultValue: 'Connected source' })}
                actions={hasDependents ? undefined : <ArtifactDeleteButton label="Remove"
                    onClick={() => dispatch(dfActions.removeTextTurn(turn.id))} />} />
        ) : (
            <ThreadResponseCard
                responseKind={turn.form ? 'form' : 'agent'}
                selected={isFocused}
                highlighted={focusedId?.type !== 'conversation' && rowHL}
                content={preview}
                prominent={awaitingAnswer}
                onSelect={openTurn}
                onDelete={hasDependents ? undefined : () => dispatch(dfActions.removeTextTurn(turn.id))}
            />
        );
        const live: LiveStatus | undefined = workflow?.status === 'running' ? 'running'
            : workflow?.status === 'paused' || (!workflow && !turn.answered && (turn.textKind === 'clarify' || turn.dataOperation
                || (turn.form && turn.form.kind !== 'workflow')))
                ? 'waiting' : undefined;
        return {
            key: `textturn-${turn.id}`, turnId: turn.id, live, type: 'artifact' as const, highlighted: rowHL,
            artifactTone: 'agent' as const, gutterIcon,
            // A plain reply is marked as the agent's and a settled workflow as one; live workflows, other forms and
            // replies waiting on the user keep their icons.
            actor: live ? undefined : workflow || turn.form?.kind === 'workflow' ? 'workflow' as const : turn.form ? undefined : 'agent' as const,
            element: <Box sx={{ display: 'flex', alignItems: 'flex-start', gap: '6px', width: '100%', minWidth: 0 }}>
                <Box sx={{ flex: 1, minWidth: 0 }}>{card}</Box>
            </Box>,
        };
    };

    /** An agent message: the step before a table, a run of tool calls, settled thinking, or a response. */
    const pushAgentMessage = (turn: TextTurn, highlighted: boolean, nextNodeId: string | undefined) => {
        pushAgentMessageContent(turn, highlighted, nextNodeId);
        // A settled plan with steps left open or skipped follows its message: it records what the run didn't get to.
        // A completed one leaves the thread (the conversation view keeps it); its message and results say
        // what was done. While the run is live the plan is drawn at the run's open end (see pushDraft).
        if (turn.plan?.length && !supersededPlanTurnIds.has(turn.id) && turn.id !== livePlanTurnId
            && turn.plan.some(item => item.status === 'open' || item.status === 'skipped')) {
            timelineItems.push({
                key: `textturn-${turn.id}-plan`, type: 'trigger', highlighted: false,
                gutterIcon: <DomainIcon kind="plan" sx={{ width: 14, height: 14 }} />,
                element: <RunPlanChecklist items={turn.plan} title={turn.planTitle} defaultExpanded={turn.id === currentPlanTurnId} />,
            });
        }
    };
    /**
     * A step's background tasks are their own group, after its tool calls (they keep running and changing after the
     * step); the rest of the step shows as before. A start that was refused (the task did not start) is one of them too.
     * A step that only started tasks is just its group: its label was the first task's purpose, which the group shows.
     */
    const pushAgentMessageContent = (turn: TextTurn, highlighted: boolean, nextNodeId: string | undefined) => {
        const taskStarts = (turn.executions || []).filter(isTaskStartCall);
        if (!taskStarts.length) return pushStepContent(turn, highlighted, nextNodeId);
        const taskIds = new Set(taskStarts.map(execution => execution.id));
        // A refused start the agent made again later in the step (the same command) is that task; only one that never
        // ran stays. The step keeps its calls in the order they were made.
        const sameCommand = (left: typeof taskStarts[number], right: typeof taskStarts[number]) =>
            left.cwd === right.cwd && JSON.stringify(left.argv) === JSON.stringify(right.argv);
        const shownTasks = taskStarts.filter((execution, index) => isTaskStart(execution.result) || !taskStarts.some((other, later) =>
            later > index && isTaskStart(other.result) && sameCommand(other, execution)));
        pushStepContent({ ...turn,
            executions: (turn.executions || []).filter(execution => !taskIds.has(execution.id)),
            progressSteps: turn.progressSteps?.filter(step => !step.executionId || !taskIds.has(step.executionId)),
            content: taskStarts.some(execution => execution.purpose === turn.content) ? '' : turn.content,
        }, highlighted, nextNodeId);
        timelineItems.push({
            key: `textturn-${turn.id}-tasks`, type: 'trigger', highlighted, secondaryActivity: true,
            element: <BackgroundTaskGroup tasks={shownTasks.map(execution => ({ call: execution, purpose: execution.purpose,
                onOpen: () => openToolActivity(turn.id, execution) }))} />,
        });
    };
    const pushStepContent = (turn: TextTurn, highlighted: boolean, nextNodeId: string | undefined) => {
        // Shown in its repair's row (AppRepairRow).
        if (repairReplyIds.has(turn.id)) return;
        const stepCalls = activityCallsOf(turn);
        const hasToolCalls = stepCalls.length > 0;
        const isWidget = !!(turn.form || turn.dataOperation || turn.workflow || turn.options?.length);
        // Before a derived table, the message's text shows as the table's instruction card.
        const instructionFollows = !!tableById.get(nextNodeId || '')?.derive && !isWidget;
        const runLive = threadRunning && thread.nodeIds.indexOf(turn.id) > lastPromptIndex;
        const settled = !runLive && !stepCalls.some(call => call.status === 'running' || call.status === 'awaiting_approval');
        const stopped = stoppedSteps.has(turn.id);
        if (stopped) pushPartialSteps(turn, highlighted);
        const completed = settled && !stopped && !isWidget && stepCalls.every(call => call.status === 'completed');
        const ownMessage = !!turn.content && !stepCalls.some(call => activityLabel(call, t) === turn.content);
        const activityRow = (key: string, merge = false) => {
            const step: ToolStep = { nodeId: turn.id, calls: stepCalls };
            const last = timelineItems[timelineItems.length - 1];
            // A step joins the row above when it is the same run's next step and has nothing of its own to say.
            const group = merge && toolGroup && toolGroup.item === last
                && toolGroup.actionId === turn.actionId ? toolGroup : null;
            const steps = group ? [...group.steps, step] : [step];
            const calls = steps.flatMap(item => item.calls);
            const running = calls.some(call => call.status === 'running');
            const awaiting = calls.some(call => call.status === 'awaiting_approval');
            const current = calls.find(call => call.status === 'running' || call.status === 'awaiting_approval');
            const label = activityLabel(current || calls[calls.length - 1], t);
            const liveOf = (): LiveStatus | undefined => awaiting ? 'waiting' : running ? 'running' : undefined;
            const lastId = steps[steps.length - 1].nodeId;
            const railOnly = completed && (!group || group.item.railOnly);
            const element = <ToolActivityRow key={steps[0].nodeId} steps={steps} active={running} label={label}
                stopped={stopped} railOnly={railOnly} onSelect={openToolActivity}
                onDelete={ownMessage || isWidget || threadGraph.childrenOf(lastId).length ? undefined
                    : () => [...steps].reverse().forEach(item => dispatch(dfActions.removeTextTurn(item.nodeId)))} />;
            if (group) {
                Object.assign(group.item, { element, isRunning: running, live: liveOf(), highlighted: group.item.highlighted || highlighted });
                group.item.railOnly = railOnly;
                group.steps = steps;
                return;
            }
            const item = { key, type: 'trigger' as const, highlighted, secondaryActivity: true, isRunning: running, live: liveOf(), element, railOnly };
            timelineItems.push(item);
            toolGroup = merge ? { item, steps, actionId: turn.actionId } : null;
        };
        if (instructionFollows) {
            // The step that made the next table: its instruction, thinking and code.
            if (hasToolCalls) activityRow(`textturn-${turn.id}-activity`, !ownMessage);
            const instruction = ownMessage || (completed && stepCalls.every(call => !('args' in call))) ? turn.content : '';
            if (!instruction) {
                if (settled) return;
                const thinking = (turn.progressSteps || []).filter(step => step.kind !== 'tool' && step.kind !== 'chart');
                // Thinking alone is ambient, like a tool-call row: no gutter icon of its own.
                if (thinking.length) timelineItems.push({ key: `textturn-${turn.id}`, type: 'trigger', highlighted, secondaryActivity: true,
                    element: ThinkingStepsBanner(thinking, { px: 1, py: 0.5 }, false) });
                return;
            }
            // Tool calls have their own row above; the card keeps the step's thinking.
            const entry: InteractionEntry = { from: 'data-agent', to: 'datarec-agent', role: 'instruction', content: instruction,
                progressSteps: settled ? undefined : turn.progressSteps?.filter(step => step.kind !== 'tool'), timestamp: turn.createdAt };
            const card = <InteractionEntryCard entry={entry} highlighted={focusedId?.type !== 'conversation' && highlighted} />;
            timelineItems.push({
                key: `textturn-${turn.id}`, turnId: turn.id, actor: 'agent', type: 'trigger', highlighted,
                interactionEntry: entry, element: card,
            });
            return;
        }
        if (hasToolCalls) {
            activityRow(`textturn-${turn.id}-activity`, !isWidget && !ownMessage);
            if (!isWidget && !ownMessage) return;
        }
        if (!turn.content && !isWidget) {
            // Settled thinking and progress lines leave the thread; what followed them stays.
            if (settled && threadGraph.childrenOf(turn.id).length) return;
            const shown = (turn.progressSteps || []).filter(step => step.kind !== 'chart' || step.status === 'running');
            if (!shown.length && turn.progressSteps?.length && threadGraph.childrenOf(turn.id).length) return;
            const banner = ThinkingStepsBanner(shown.length ? shown : turn.progressSteps || [], { px: 1, py: 0.5 }, false);
            // A step a stopped or failed run left behind can be removed once nothing follows it.
            if (turn.progressSteps?.length) timelineItems.push({
                key: `textturn-${turn.id}`, type: 'trigger', highlighted, secondaryActivity: true,
                element: threadGraph.childrenOf(turn.id).length ? banner : <Box sx={{ position: 'relative', minWidth: 0,
                    '& [data-step-delete]': { opacity: 0, transition: transition.fast },
                    '&:hover [data-step-delete], &:focus-within [data-step-delete]': { opacity: 1 } }}>
                    {banner}
                    <Box data-step-delete sx={{ position: 'absolute', top: 2, right: 2, borderRadius: '50%',
                        bgcolor: alpha(theme.palette.background.paper, 0.75), '& .MuiIconButton-root': { p: '2px' }, '& svg': { fontSize: 14 } }}>
                        <ArtifactDeleteButton label={t('dataThread.deleteStep', { defaultValue: 'Delete step' })}
                            onClick={() => dispatch(dfActions.removeTextTurn(turn.id))} />
                    </Box>
                </Box>,
            });
            return;
        }
        timelineItems.push(buildTextTurnTimelineItem(turn, highlighted));
    };

    // Older runs may have only the progress label, without a call record to open.
    const pushPartialSteps = (work: ReturnType<typeof draftWork>, highlighted: boolean) => {
        for (const entry of workEntriesOf(work)) {
            if (entry.kind === 'step') timelineItems.push({
                key: `textturn-${work.id}-partial-${entry.key}`, type: 'trigger', highlighted, secondaryActivity: true,
                element: <StepRow entry={entry} />,
            });
        }
    };

    /** The open end of a run: live thinking while it runs, or why it stopped. */
    const pushDraft = (draft: DraftNode, highlighted: boolean) => {
        const status = draft.derive.status;
        if (status === 'interrupted') pushPartialSteps(draftWork(draft), highlighted);
        const draftCalls = draft.derive.toolCalls || [];
        const runningCall = draftCalls.find(call => call.status === 'running');
        const latest = runningCall || draftCalls.at(-1);
        if (latest) {
            timelineItems.push({
                key: `draft-activity-${draft.id}`, type: 'trigger', highlighted, secondaryActivity: true,
                isRunning: !!runningCall, live: runningCall ? 'running' : undefined,
                element: <ToolActivityRow steps={[{ nodeId: draft.id, calls: draftCalls }]} active={!!runningCall}
                    stopped={status === 'interrupted'} label={activityLabel(latest, t)} onSelect={openToolActivity} />,
            });
        }
        if (status === 'running' || status === 'clarifying') {
            // A report being written shows its own live card.
            const parent = threadGraph.parentOf(draft.id);
            if (generatedReports.some(report => report.id === parent && report.status === 'generating')) return;
            // So does an app or map being written: the draft stands for it until it lands.
            if (draft.derive.writing) {
                timelineItems.push({
                    key: `artifact-draft-${draft.id}`, type: 'artifact', highlighted, isRunning: true,
                    gutterIcon: <CircularProgress size={12} thickness={5} sx={{ color: theme.palette.secondary.main }} />,
                    element: <ArtifactDraftCard draftId={draft.id} />,
                });
                return;
            }
            const steps: (ProgressStep | string)[] = draft.derive.progressSteps?.length ? draft.derive.progressSteps
                : (draft.derive.runningPlan || '').split('\x1E').filter((line: string) => line.trim());
            // Steps and calls the message before the draft already lists are not repeated here, and nothing
            // older than the latest of them is current (a failed call's warning gives way to the calls after it).
            const parentTurn = turnById.get(parent || '');
            const parentCalls = parentTurn ? activityCallsOf(parentTurn) : [];
            const parentStepIds = new Set((parentTurn?.progressSteps || []).map(step => step.id));
            const shownOnParent = (step: ProgressStep | string) => typeof step !== 'string' && (parentStepIds.has(step.id)
                || (!!step.executionId && parentCalls.some(call => call.id === step.executionId)));
            let latestOnParent = steps.length - 1;
            while (latestOnParent >= 0 && !shownOnParent(steps[latestOnParent])) latestOnParent--;
            const latestCallIndex = steps.findLastIndex(step => typeof step !== 'string'
                && step.toolCallId && draftCalls.some(call => call.id === step.toolCallId));
            const planLines = steps.slice(Math.max(latestOnParent, latestCallIndex) + 1);
            const animated = status === 'running';
            const live: LiveStatus = status === 'clarifying' ? 'waiting' : 'running';
            // A run with a plan shows it here as its one live row (like a workflow run's card):
            // the spinner in the gutter, the current step, and the latest activity under it.
            const livePlanTurn = livePlanTurnId ? turnById.get(livePlanTurnId) : undefined;
            const livePlan = livePlanTurn?.plan;
            if (livePlan?.length) {
                const activity = planLines.length ? ThinkingStepsBanner(planLines, { pt: 0.5 }, animated) : undefined;
                timelineItems.push({
                    key: `agent-thinking-${draft.id}`, type: 'trigger', highlighted: false, isRunning: animated, live,
                    element: <RunPlanChecklist items={livePlan} title={livePlanTurn?.planTitle} active activity={activity} defaultExpanded />,
                });
                return;
            }
            if (!planLines.length) {
                // A call still spinning on that message already shows the run is working.
                if (runningCall || parentCalls.some(call => call.status === 'running')) return;
                planLines.push(t('dataThread.thinking'));
            }
            timelineItems.push({
                key: `agent-thinking-${draft.id}`, type: 'trigger', highlighted, isRunning: animated, live,
                element: ThinkingStepsBanner(planLines, { px: 1, py: 0.5 }, animated),
            });
            return;
        }
        if (status !== 'error' && status !== 'interrupted') return;
        const isFocusedDraft = focusedId?.type === 'draft' && focusedId.draftId === draft.id;
        if (status === 'interrupted') {
            timelineItems.push({
                key: `agent-stopped-${draft.id}`, type: 'trigger', highlighted, secondaryActivity: true,
                element: <StoppedRow onSelect={() => dispatch(dfActions.setFocused({ type: 'draft', draftId: draft.id }))} />,
            });
            return;
        }
        const errorEntry = [...(draft.derive.trigger.interaction || [])].reverse().find(entry => entry.role === 'error');
        const errorText = errorEntry?.content || 'This analysis run failed.';
        timelineItems.push({
            key: `agent-failed-${draft.id}`, type: 'trigger', highlighted, artifactTone: 'error',
            gutterIcon: <ErrorOutlineIcon sx={{ width: 13, height: 13,
                color: isFocusedDraft ? theme.palette.error.main : theme.palette.text.disabled }} />,
            element: <ThreadResponseCard responseKind="error" selected={isFocusedDraft} content={errorText}
                onSelect={() => dispatch(dfActions.setFocused({ type: 'draft', draftId: draft.id }))}
                onDelete={() => dispatch(dfActions.removeDraftNode(draft.id))} />,
        });
    };

    const conversationTargetId = thread.key;
    const openThreadConversation = () => {
        dispatch(dfActions.setFocused({ type: 'conversation', tableId: conversationTargetId,
            nodeIds: threadChatNodeIds(threadGraph, thread),
            ...(threadName ? { label: threadName } : {}) }));
    };

    /** Render one edge: a run of messages between items. Each user message starts a round. */
    const pushEdge = (messageIds: string[], nextNodeId: string | undefined) => {
        let round = -1;
        messageIds.forEach((id, index) => {
            const next = messageIds[index + 1] ?? nextNodeId;
            const draft = draftNodes.find(item => item.id === id);
            const turn = draft ? undefined : turnById.get(id)!;
            // The stop a message continues from closes the stopped run's exchange, before the message starts its own.
            if (turn?.afterStop) {
                timelineItems.push({ key: `stopped-before-${turn.id}`, type: 'trigger', highlighted: isHL(id),
                    secondaryActivity: true, element: <StoppedRow />,
                    ...(round >= 0 ? { exchangeId: `${messageIds[0]}-${round}` } : {}) });
            }
            if (turn?.prompt || round < 0) round++;
            const startIndex = timelineItems.length;
            if (draft) pushDraft(draft, isHL(id));
            else {
                if (turn!.prompt) pushUserMessage(turn!, isHL(id));
                pushAgentMessage(turn!, isHL(id), next);
            }
            for (const item of timelineItems.slice(startIndex)) item.exchangeId ??= `${messageIds[0]}-${round}`;
        });
    };

    /** A muted line before an artifact the agent made to fix (replace) an earlier one, which is gone. */
    const pushReplacedNote = (id: string, replaced: { name: string } | undefined, inPlace: boolean, highlighted: boolean) => {
        // A fix shows as its result; the note about what it replaced is kept only while the run is live.
        if (!replaced || !threadRunning) return;
        timelineItems.push({
            key: `replaced-${id}`, type: 'trigger', highlighted, secondaryActivity: true,
            element: <Typography data-replaced-note sx={{ fontSize: textVar.xxs, ...quietText, color: 'text.disabled', py: '1px',
                overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' }}>
                {inPlace ? t('dataThread.replacedVersion', { defaultValue: 'Replaced the earlier version' })
                    : t('dataThread.replaced', { defaultValue: 'Replaced {{name}}', name: replaced.name })}
            </Typography>,
        });
    };

    const pushItem = (id: string, index: number) => {
        const node = threadGraph.nodes.get(id);
        const highlighted = isHL(id);
        switch (node?.kind) {
            case 'table': {
                const table = tableById.get(id);
                if (!table) return;
                if (!table.derive) {
                    if (index === 0) pushSourceRoot(id, highlighted);
                    return;
                }
                pushSourcesNote(table, highlighted);
                pushReplacedNote(id, table.replaced, false, highlighted);
                pushTableAndChartItems(id, _buildTableCard(id), highlighted);
                return;
            }
            case 'loaded-table': {
                const loaded = loadedTableNodes.find(item => item.id === id);
                if (loaded) pushLoadedTable(loaded, highlighted);
                return;
            }
            case 'file': {
                const file = fileNodes.find(item => item.id === id);
                if (file) {
                    pushReplacedNote(id, file.replaced, true, highlighted);
                    pushFile(file, highlighted);
                }
                return;
            }
            case 'report': {
                const report = generatedReports.find(item => item.id === id);
                if (report) {
                    pushReplacedNote(id, report.replaced, false, highlighted);
                    timelineItems.push(buildReportTimelineItem(report, highlighted));
                }
                return;
            }
            case 'workflow-definition':
            case 'connected-source': {
                const turn = turnById.get(id);
                if (!turn) return;
                if (turn.prompt) pushUserMessage(turn, highlighted);
                timelineItems.push(buildTextTurnTimelineItem(turn, highlighted));
                return;
            }
            case 'artifact-set': {
                const members = threadGraph.membersOf(id);
                const fileOf = (member: string) => threadGraph.nodes.get(member)?.kind === 'file'
                    ? fileNodes.find(file => file.id === member) : undefined;
                // Loaded tables and plain documents fold into chips; apps keep their preview card, and a
                // fixed file its "replaced" note.
                const isChip = (member: string) => {
                    if (threadGraph.nodes.get(member)?.kind === 'loaded-table') return true;
                    const file = fileOf(member);
                    return !!file && !isAppFile(file.path) && !file.replaced;
                };
                // A set of only tables and documents is one compact row of chips under its counts; a mixed set
                // keeps its count as a header, and each run of chips in it becomes one such row.
                const allChips = members.length > 1 && members.every(isChip);
                if (!allChips) timelineItems.push({
                    key: `artifact-set-${id}`, outputNodeId: id, type: 'artifact', highlighted,
                    element: <Typography sx={{ px: 0.5, fontSize: textVar.xs, color: 'text.secondary' }}>
                        {t('dataThread.artifactSet', { defaultValue: '{{count}} items', count: members.length })}
                    </Typography>,
                });
                const pushMembers = (memberIds: string[]) => {
                    for (const member of memberIds) {
                        const start = timelineItems.length;
                        pushItem(member, -1);
                        for (const item of timelineItems.slice(start)) item.outputNodeId = id;
                    }
                };
                let run: string[] = [];
                const flushRun = () => {
                    const loaded = run.map(member => loadedTableNodes.find(node => node.id === member))
                        .filter((node): node is LoadedTableNode => !!node);
                    const chips = run.map(member => {
                        const node = loaded.find(item => item.id === member);
                        if (node) return loadedTableChip(node);
                        const file = fileOf(member);
                        return file ? fileChip(file) : undefined;
                    }).filter((chip): chip is ThreadChip => !!chip);
                    if (chips.length < 2) pushMembers(run);
                    else {
                        const runHighlighted = highlighted || run.some(isHL) || chips.some(chip => chip.selected);
                        const tableCount = chips.filter(chip => chip.kind === 'table').length;
                        const fileCount = chips.length - tableCount;
                        const firstFile = run.map(fileOf).find(Boolean);
                        // A set that came in as one thing (a space dataset) leads with its name, so its tables
                        // read as the dataset loaded, not as results of the question.
                        const setLabel = artifactSets.find(set => set.id === id)?.label;
                        const label = allChips ? [
                            setLabel,
                            tableCount && t('dataThread.tableSet', { defaultValue: '{{count}} tables', count: tableCount }),
                            fileCount && t('dataThread.fileSet', { defaultValue: '{{count}} files', count: fileCount }),
                        ].filter(Boolean).join(' · ') : undefined;
                        timelineItems.push({
                            key: `chip-set-${id}-${run[0]}`, outputNodeId: id, type: 'artifact', highlighted: runHighlighted,
                            artifactTone: 'agent', memberKeys: chips.map(chip => chip.key),
                            gutterIcon: tableCount || !firstFile
                                ? <TableIcon sx={{ width: 14, height: 14, color: iconTone.muted }} />
                                : <FileTypeIcon path={firstFile.path} size={14} sx={{ color: iconTone.muted }} />,
                            element: <ThreadChipGroup chips={chips} label={label} />,
                        });
                        for (const node of loaded) if (!node.external) pushChartsOf(node.tableId, id, 'loaded-chart', runHighlighted);
                    }
                    run = [];
                };
                for (const member of members) {
                    if (isChip(member)) { run.push(member); continue; }
                    flushRun();
                    pushMembers([member]);
                }
                flushRun();
                return;
            }
        }
    };

    // A branch starts with a pointer to where it split off.
    if (thread.branchFromId && !isConversationRootId(thread.branchFromId)) {
        const from = thread.branchFromId;
        const fromTurn = turnById.get(from);
        const fromReport = generatedReports.find(report => report.id === from);
        const fromFile = fileNodes.find(file => file.id === from);
        // Only a table branch point shows the table's chip; a report or app names itself.
        const fromTableId = !fromTurn && !fromReport && !fromFile ? threadGraph.tableOf(from) : undefined;
        const label = fromTurn
            ? (fromTurn.prompt || fromTurn.content || '').replace(/\s+/g, ' ').trim()
            : fromReport?.title || fromFile?.displayName || tableById.get(fromTableId || '')?.displayId || from;
        const focusFrom = fromTurn ? { type: 'text' as const, textId: from }
            : fromReport ? { type: 'report' as const, reportId: from }
            : fromFile ? { type: 'file' as const, fileName: fromFile.path }
            : { type: 'reference' as const, referenceId: from };
        timelineItems.push({
            key: `branch-from-${thread.key}`, type: 'used-table', highlighted: isHL(from),
            element: !fromTableId || !tableById.has(fromTableId)
                ? <Button size="small" color="inherit" onClick={() => dispatch(dfActions.setFocused(focusFrom))}
                    sx={{ textTransform: 'none', fontSize: textVar.xs, color: 'text.secondary', minWidth: 0, maxWidth: '100%',
                        justifyContent: 'flex-start', overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap', display: 'block' }}>
                    {t('dataThread.branchedFrom', { defaultValue: 'Continues from: {{label}}', label })}
                </Button>
                : _buildRefChip(fromTableId),
        });
    }

    for (let index = 0; index < thread.nodeIds.length; index++) {
        const id = thread.nodeIds[index];
        if (threadGraph.isMessage(id)) {
            let end = index;
            while (end + 1 < thread.nodeIds.length && threadGraph.isMessage(thread.nodeIds[end + 1])) end++;
            pushEdge(thread.nodeIds.slice(index, end + 1), thread.nodeIds[end + 1]);
            index = end;
            continue;
        }
        pushItem(id, index);
    }


    // Timeline rendering helper
    const TIMELINE_WIDTH = 14;
    // The timeline's grey, off the focused chain.
    // A CSS variable, so the look (app/look/looks.ts) can firm up the rail off the focused chain.
    const RAIL_GREY = 'var(--df-line-rail, rgba(0,0,0,0.12))';
    const TIMELINE_GAP = '4px'; // gap between timeline and card content
    const DOT_SIZE = 6;
    const CARD_PY = '6px'; // vertical padding for each timeline row
    // Mirror the left timeline gutter on the right so cards sit visually centred in their column; the look may run
    // them to the column's edge instead.
    const CARD_CONTENT_PR = `var(--df-thread-row-pr, ${TIMELINE_WIDTH}px)`;


    // Gutter icon for clarify/explain pause entries.
    // Both share the SmartToy bouncing pulse to call attention; only the
    // color differs (clarify = warning, explain = info) so they match the
    // entry card's palette.
    const getClarifyIcon = (item: typeof timelineItems[0]) => {
        const role = item.interactionEntry?.role;
        const color = role === 'explain' || role === 'delegate' ? theme.palette.info.main : theme.palette.warning.main;
        const variant = role === 'explain' || role === 'delegate' ? 'explain' : 'clarify';
        return <AgentToyIcon variant={variant} sx={{
            width: 16, height: 16, color,
            animation: 'df-clarify-bounce 1.4s ease-in-out infinite',
            '@keyframes df-clarify-bounce': {
                '0%, 100%': { transform: 'scale(1) translateY(0)' },
                '30%':      { transform: 'scale(1.15) translateY(-1.5px)' },
                '60%':      { transform: 'scale(0.97) translateY(1px)' },
            },
        }} />;
    };

    const getTimelineDot = (item: typeof timelineItems[0]) => {
        const isTable = item.type === 'table' || item.type === 'leaf-table' || item.type === 'used-table';
        const color = item.highlighted 
            ? theme.palette.primary.main
            : iconTone.muted;

        // Artifact output rows (reports today, future skill outputs) carry
        // their own precomputed gutter dot from the artifact factory.
        if (item.type === 'artifact') {
            if (item.highlighted && item.artifactTone && React.isValidElement(item.gutterIcon)) {
                const semanticColor = item.artifactTone === 'error'
                    ? theme.palette.error.main
                    : theme.palette.primary.main;
                return React.cloneElement(item.gutterIcon as React.ReactElement<any>, {
                    sx: [item.gutterIcon.props.sx || {}, { color: semanticColor }],
                });
            }
            return item.gutterIcon ?? <Box sx={{ width: DOT_SIZE, height: DOT_SIZE, borderRadius: '50%', backgroundColor: color }} />;
        }

        // For running agent items, show a spinner instead of a dot
        if (item.isRunning) {
            return <CircularProgress size={12} thickness={5} sx={{ color: theme.palette.primary.main }} />;
        }

        // For clarification / explanation items, show an attention icon
        if (item.isClarifying) {
            return getClarifyIcon(item);
        }

        // For completed items, show a checkmark icon
        if (item.isCompleted) {
            return <CheckCircleOutlineIcon sx={{ width: 12, height: 12, color: theme.palette.success.main }} />;
        }

        // For table items, show a type-specific icon instead of a dot
        if (isTable && item.tableId) {
            const tableForDot = tableById.get(item.tableId);
            const iconSx = { width: 14, height: 14, color };
            const isStreaming = isStreamingTable(item.tableId);

            if (isStreaming) {
                return <StreamIcon sx={{ 
                    ...iconSx, 
                    color: item.highlighted ? theme.palette.success.main : iconTone.muted,
                    animation: 'pulse 2s infinite',
                    '@keyframes pulse': {
                        '0%': { opacity: 1 },
                        '50%': { opacity: 0.4 },
                        '100%': { opacity: 1 },
                    },
                }} />;
            }
            if (tableForDot?.derive) {
                return <Box data-thread-table-dot sx={{ width: DOT_SIZE, height: DOT_SIZE, borderRadius: '50%', backgroundColor: color }} />;
            }
            return <TableIcon sx={iconSx} />;
        }

        // For chart items, show a chart-type-specific icon
        if (item.type === 'chart' && item.chartType) {
            const iconSx = { width: 14, height: 14, color };
            const FamilyIcon = chartFamilyIcon(item.chartType);
            return <FamilyIcon sx={iconSx} />;
        }

        return <Box sx={{ 
            width: DOT_SIZE, height: DOT_SIZE, borderRadius: '50%', 
            backgroundColor: color,
        }} />;
    };

    const focusedTimelineKey = focusedId?.type === 'text'
        ? `textturn-${focusedId.textId}`
        : focusedId?.type === 'draft'
            ? `agent-failed-${focusedId.draftId}`
            : focusedId?.type === 'reference'
                ? focusedId.referenceId
                : undefined;
    const focusedTimelineIndex = focusedTimelineKey
        ? timelineItems.findIndex(item => item.key === focusedTimelineKey || item.memberKeys?.includes(focusedTimelineKey))
        : -1;
    if (focusedTimelineIndex >= 0) {
        timelineItems = timelineItems.map((item, index) => index <= focusedTimelineIndex
            ? { ...item, highlighted: true }
            : item);
    }

    const hasHighlighting = highlightedTableIds.length > 0;
    // Whether the thread header is highlighted (any non-used-table item in this thread is highlighted)
    const headerHL = timelineItems.some(item => item.highlighted && item.type !== 'used-table');
    // A collapsed thread's timeline takes the highlight only when it holds the focused item.
    let timelineHL = historyCollapsed ? containsFocus : headerHL;

    // What a row stands for, for its rail mark where the look draws sharp glyphs (StepMarker).
    const stepKind = (item: typeof timelineItems[0]): GlyphKind | undefined => item.actor
        ?? (item.type === 'chart' ? 'chart'
            : item.reportId ? 'report'
            : item.filePath ? fileGlyphKind(item.filePath)
            : item.tableId && item.type !== 'used-table' ? 'table' : undefined);
    const isStreamingTable = (tableId?: string) => {
        const table = tableId ? tableById.get(tableId) : undefined;
        return !!table && (table.source?.type === 'stream' || table.source?.type === 'database') && !!table.source?.autoRefresh;
    };
    // A step whose rail mark shows a state (running, waiting, done, streaming, a report being written) keeps it.
    const isLiveStep = (item: typeof timelineItems[0]) => !!(item.isRunning || item.isClarifying || item.isCompleted
        || isStreamingTable(item.tableId)
        || (item.reportId && generatedReports.find(report => report.id === item.reportId)?.status === 'generating'));
    const stepMarker = (item: typeof timelineItems[0], icon: React.ReactNode, live = isLiveStep(item),
        kind = stepKind(item)) => <StepMarker icon={icon} on={item.highlighted} live={live} kind={kind} chartType={item.chartType} />;

    // One timeline line: blue on the focused chain, grey elsewhere; dashed all along a collapsed thread.
    const railColor = (on: boolean) => on ? alpha(theme.palette.primary.main, 0.6) : RAIL_GREY;
    // A rail segment on one side of a box, as separate properties: its colour can be a CSS variable, which a
    // `border` shorthand would not survive everywhere.
    const rail = (on: boolean, side: 'Left' | 'Bottom' | 'Top' | 'Right' = 'Left', style?: 'solid' | 'dashed') => ({
        [`border${side}Width`]: 'var(--df-rail-width, 2px)', [`border${side}Style`]: style ?? (historyCollapsed ? 'dashed' : 'solid'),
        [`border${side}Color`]: railColor(on),
    });
    const renderTimelineItem = (item: typeof timelineItems[0], index: number, isLast: boolean, nextHighlighted: boolean) => {
        const isTrigger = item.type === 'trigger' || item.type === 'leaf-trigger';
        const isTable = item.type === 'table' || item.type === 'leaf-table' || item.type === 'used-table';
        const isChart = item.type === 'chart';
        const isMerge = item.type === 'merge';
        const topRail = rail(index === 0 ? lineHL : item.highlighted);
        // The connector below stays grey unless the next item is on the chain too.
        const bottomRail = rail(item.highlighted && nextHighlighted);
        // No dimming or background — rely on timeline color + card border for highlighting
        const rowHighlightSx = {};

        if (item.secondaryActivity) {
            return <Box key={`timeline-row-${item.key}`} data-thread-item={item.key} data-thread-on-chain={item.highlighted || undefined} data-secondary-activity
                sx={{ display: 'flex', minWidth: 0,
                    '--activity-rail-center': `calc(-${TIMELINE_WIDTH / 2}px - ${TIMELINE_GAP})`,
                    '--activity-rail-color': railColor(index === 0 ? lineHL : item.highlighted) }}>
                <Box data-activity-gutter sx={{ width: TIMELINE_WIDTH, flexShrink: 0, display: 'flex', justifyContent: 'center' }}>
                    <Box sx={{ ...topRail }} />
                </Box>
                <Box sx={{ flex: 1, minWidth: 0, py: item.railOnly ? 0 : 0.25, pl: TIMELINE_GAP, pr: CARD_CONTENT_PR }}>{item.element}</Box>
            </Box>;
        }

        // Merge nodes: a confluence glyph in the gutter + inline list of
        // joined source tables. Communicates provenance changes (join, narrow,
        // or substitute) — rendered with stronger weight than ambient chrome
        // since it conveys meaningful lineage information.
        if (isMerge) {
            return (
                <Box key={`timeline-row-${item.key}`} sx={{ display: 'flex', flexDirection: 'row', position: 'relative', ...rowHighlightSx }}>
                    <Box sx={{
                        width: TIMELINE_WIDTH, flexShrink: 0,
                        display: 'flex', flexDirection: 'column', alignItems: 'center',
                    }}>
                        <Box sx={{ width: 0, flex: '1 1 0', minHeight: 2, ...topRail }} />
                        <Box sx={{ flexShrink: 0, zIndex: 1, position: 'relative', display: 'flex', alignItems: 'center', justifyContent: 'center' }}>
                            <CallMergeIcon sx={{ fontSize: iconVar.xs, color: item.highlighted ? theme.palette.primary.main : iconTone.muted, transform: 'rotate(180deg)' }} />
                        </Box>
                        {!isLast && <Box sx={{ width: 0, flex: '1 1 0', minHeight: 2, ...bottomRail }} />}
                        {isLast && <Box sx={{ flex: '1 1 0', minHeight: 2 }} />}
                    </Box>
                    <Box sx={{ flex: 1, minWidth: 0, py: '4px', pl: TIMELINE_GAP, pr: CARD_CONTENT_PR, display: 'flex', alignItems: 'center' }}>
                        {item.element}
                    </Box>
                </Box>
            );
        }

        // Triggers: icon based on interaction entry's `from` actor
        if (isTrigger) {
            const entry = item.interactionEntry;
            const isFromUser = entry ? entry.from === 'user' : false;
            const iconColor = item.highlighted
                ? (isFromUser ? theme.palette.custom.main : theme.palette.primary.main)
                : iconTone.muted;
            // Off the focused chain an agent step may be just a dot on the rail; its face returns on the chain.
            const quietAgentStep = quietOffChainSteps(theme) && !item.highlighted && !!entry && !isFromUser && !item.gutterIcon;
            const gutterIcon = item.isRunning
                ? <CircularProgress size={12} thickness={5} sx={{ color: theme.palette.primary.main }} />
                : item.isClarifying
                    ? getClarifyIcon(item)
                    : quietAgentStep
                        ? <Box sx={{ width: DOT_SIZE, height: DOT_SIZE, borderRadius: '50%', backgroundColor: iconColor }} />
                    : item.gutterIcon
                            ? React.isValidElement(item.gutterIcon)
                                ? React.cloneElement(item.gutterIcon as React.ReactElement<any>, {
                                    sx: [item.gutterIcon.props.sx || {}, { color: item.highlighted ? theme.palette.primary.main : iconColor }],
                                })
                                : item.gutterIcon
                            : entry
                                ? getEntryGutterIcon(entry, iconColor)
                                : getDefaultGutterIcon(iconColor);

            return (
                <Box key={`timeline-row-${item.key}`}
                    data-thread-item={item.key} data-thread-on-chain={item.highlighted || undefined}
                    {...(item.isClarifying ? { 'data-clarifying': 'true' } : {})}
                    sx={{ display: 'flex', flexDirection: 'row', position: 'relative', ...rowHighlightSx }}>
                    <Box sx={{ 
                        width: TIMELINE_WIDTH, flexShrink: 0, 
                        display: 'flex', flexDirection: 'column', alignItems: 'center',
                    }}>
                        <Box sx={{ width: 0, flex: '1 1 0', minHeight: 2, ...topRail }} />
                        <Box sx={{ flexShrink: 0, zIndex: 1, position: 'relative', display: 'flex', alignItems: 'center', justifyContent: 'center' }}>
                            {stepMarker(item, gutterIcon, !!(item.isRunning || item.isClarifying),
                                stepKind(item) ?? (entry && !item.gutterIcon ? (isFromUser ? 'user' : 'agent') : undefined))}
                        </Box>
                        {!isLast && <Box sx={{ width: 0, flex: '1 1 0', minHeight: 2, ...bottomRail }} />}
                        {isLast && <Box sx={{ flex: '1 1 0', minHeight: 2 }} />}
                    </Box>
                    <Box sx={{ flex: 1, minWidth: 0, py: CARD_PY, pl: TIMELINE_GAP, pr: CARD_CONTENT_PR }}>
                        {item.element}
                    </Box>
                </Box>
            );
        }

        // Charts: chart-type icon on the timeline
        if (isChart) {
            return (
                <Box key={`timeline-row-${item.key}`} data-thread-item={item.key} data-thread-on-chain={item.highlighted || undefined} sx={{ display: 'flex', flexDirection: 'row', position: 'relative', ...rowHighlightSx }}>
                    <Box sx={{
                        width: TIMELINE_WIDTH, flexShrink: 0,
                        display: 'flex', flexDirection: 'column', alignItems: 'center',
                    }}>
                        <Box sx={{ width: 0, flex: '1 1 0', ...topRail }} />
                        <Box sx={{ flexShrink: 0, display: 'flex', alignItems: 'center', justifyContent: 'center' }}>
                            {stepMarker(item, getTimelineDot(item))}
                        </Box>
                        {!isLast && <Box sx={{ width: 0, flex: '1 1 0', minHeight: 2, ...bottomRail }} />}
                        {isLast && <Box sx={{ flex: '1 1 0', minHeight: 2 }} />}
                    </Box>
                    <Box sx={{ flex: 1, minWidth: 0, py: CARD_PY, pl: TIMELINE_GAP, pr: CARD_CONTENT_PR }}>
                        {item.element}
                    </Box>
                </Box>
            );
        }

        // Tables (primary nodes): settings icon on the timeline, more vertical spacing
        const tableForItem = item.tableId ? tableById.get(item.tableId) : undefined;
        return (
            <Box key={`timeline-row-${item.key}`} data-thread-item={item.key} data-thread-on-chain={item.highlighted || undefined} sx={{ display: 'flex', flexDirection: 'row', position: 'relative', ...rowHighlightSx }}>
                <Box sx={{ 
                    width: TIMELINE_WIDTH, flexShrink: 0, 
                    display: 'flex', flexDirection: 'column', alignItems: 'center',
                    position: 'relative',
                }}>
                    <Box sx={{ width: 0, flex: '1 1 0', minHeight: 6, ...topRail }} />
                    <Box sx={{ flexShrink: 0, zIndex: 1, display: 'flex', alignItems: 'center', justifyContent: 'center' }}>
                        {stepMarker(item, getTimelineDot(item))}
                    </Box>
                    {!isLast && (
                        <Box sx={{ width: 0, flex: '1 1 0', minHeight: 6, ...bottomRail }} />
                    )}
                    {isLast && <Box sx={{ flex: '1 1 0', minHeight: 6 }} />}
                </Box>
                <Box sx={{ flex: 1, minWidth: 0, py: item.type === 'used-table' ? '1px' : CARD_PY, pl: TIMELINE_GAP, pr: CARD_CONTENT_PR,
                    // Fill the column and shrink with it, so a long name truncates instead of overflowing.
                    ...(item.type === 'used-table' && { display: 'flex', alignItems: 'center', '& > *': { flex: '1 1 auto', minWidth: 0 } }),
                }}>
                    {item.element}
                </Box>
            </Box>
        );
    };


    // A folded stretch of chat: a small stack of cards on the line; opening it lays the entries back out.
    const renderChatStack = (stack: { key: string; indices: number[] }, onChain: boolean) => {
        const paper = theme.palette.background.paper;
        const edge = theme.palette.divider;
        const label = t('dataThread.stackedMessages', { defaultValue: '{{count}} earlier messages', count: stack.indices.length });
        return <Box key={`stack-${stack.key}`} data-thread-chat-stack={stack.key} sx={{ display: 'flex', minWidth: 0,
            ...(moving(stack, false) ? { '& [data-stack-card]': { animation: `${settleStack} 220ms cubic-bezier(0.2, 0.8, 0.2, 1) both`,
                transformOrigin: 'top' }, ...noMotion } : {}) }}>
            <Box sx={{ width: TIMELINE_WIDTH, flexShrink: 0, display: 'flex', justifyContent: 'center' }}>
                <Box sx={{ ...rail(onChain) }} />
            </Box>
            <Box sx={{ flex: 1, minWidth: 0, pt: '4px', pb: '10px', pl: TIMELINE_GAP, pr: CARD_CONTENT_PR }}>
                <ButtonBase data-stack-card onClick={() => toggleStack(stack)} aria-expanded={false} aria-label={label}
                    sx={{ width: '100%', justifyContent: 'flex-start', gap: 0.5, px: 1, py: 0.5, borderRadius: 1.5,
                        border: `1px solid ${edge}`, bgcolor: paper, color: 'text.secondary', fontSize: textVar.xs,
                        // Two sheets peeking out underneath.
                        boxShadow: `0 3px 0 -1px ${paper}, 0 3px 0 0 ${edge}, 0 6px 0 -2px ${paper}, 0 6px 0 -1px ${edge}`,
                        transition: transition.fast,
                        '&:hover': { color: 'primary.main', borderColor: alpha(theme.palette.primary.main, 0.5) },
                        '&.Mui-focusVisible': { outline: `2px solid ${theme.palette.primary.main}`, outlineOffset: 1 } }}>
                    <UnfoldMoreIcon sx={{ fontSize: 14 }} />
                    <Box component="span">{label}</Box>
                </ButtonBase>
            </Box>
        </Box>;
    };
    const renderStackFold = (stack: { key: string; indices: number[] }, onChain: boolean) =>
        <Box key={`stack-fold-${stack.key}`} sx={{ display: 'flex', minWidth: 0 }}>
            <Box sx={{ width: TIMELINE_WIDTH, flexShrink: 0, display: 'flex', justifyContent: 'center' }}>
                <Box sx={{ ...rail(onChain) }} />
            </Box>
            <ButtonBase onClick={() => { setFoldPreview(undefined); toggleStack(stack); }} aria-expanded
                onMouseEnter={() => setFoldPreview(stack.key)} onMouseLeave={() => setFoldPreview(undefined)}
                onFocus={() => setFoldPreview(stack.key)} onBlur={() => setFoldPreview(undefined)}
                sx={{ ml: TIMELINE_GAP, my: '2px', gap: 0.5, px: 0.5, borderRadius: 1, color: 'text.secondary', fontSize: textVar.xxs,
                    '&:hover': { color: 'primary.main' },
                    '&.Mui-focusVisible': { outline: `2px solid ${theme.palette.primary.main}`, outlineOffset: 1 } }}>
                <UnfoldLessIcon sx={{ fontSize: 14 }} />
                {t('dataThread.foldMessages', { defaultValue: 'Fold {{count}} messages', count: stack.indices.length })}
            </ButtonBase>
        </Box>;

    const threadActive = focusedId?.type === 'conversation' && focusedId.tableId === conversationTargetId;
    const showItemFocus = focusedId?.type !== 'conversation';
    const flowBlocks: { key: string; indices: number[]; exchangeId?: string; outputNodeId?: string }[] = [];
    timelineItems.forEach((item, index) => {
        const key = item.outputNodeId ? `output-${item.outputNodeId}` : item.exchangeId || item.key;
        const previous = flowBlocks[flowBlocks.length - 1];
        const sameExchange = item.exchangeId && previous?.exchangeId === item.exchangeId
            && (!item.outputNodeId || !previous.outputNodeId || previous.outputNodeId === item.outputNodeId);
        if (previous && (previous.key === key || sameExchange)) {
            previous.indices.push(index);
            if (item.outputNodeId) {
                previous.outputNodeId = item.outputNodeId;
                previous.key = `output-${item.outputNodeId}`;
            }
        } else flowBlocks.push({ key, indices: [index], exchangeId: item.exchangeId, outputNodeId: item.outputNodeId });
    });
    // A request and everything it produced, through its plan or closing answer, is one run. Columns
    // prefer to break between runs, as text wraps between words: a run that fits in a column moves
    // whole to the next one, and only a run taller than a column breaks inside.
    const flowRuns: { key: string; startTurnId?: string; blocks: typeof flowBlocks }[] = [];
    for (const block of flowBlocks) {
        const first = timelineItems[block.indices[0]];
        const startsRun = first.key.startsWith('textturn-prompt-') && (!blockStarts || blockStarts.has(first.turnId!));
        if (startsRun || flowRuns.length === 0) flowRuns.push({ key: block.key, startTurnId: startsRun ? first.turnId : undefined, blocks: [] });
        flowRuns[flowRuns.length - 1].blocks.push(block);
    }
    const runAt = (turnId: string | undefined, otherwise: number) => {
        if (!turnId) return otherwise;
        const index = flowRuns.findIndex(run => run.startTurnId === turnId);
        return index < 0 ? flowRuns.length : index;
    };
    const runRange: [number, number] = [runAt(segment?.start, 0), runAt(segment?.end, flowRuns.length)];
    const partial = runRange[0] > 0 || runRange[1] < flowRuns.length;
    const rangeBlocks = flowRuns.slice(runRange[0], runRange[1]).flatMap(run => run.blocks);
    // A long stretch of chat (CHAT_RUN_MIN_ENTRIES or more) between results folds into a stack: only its latest exchange (at most
    // CHAT_STACK_TAIL entries, from the user message that led to what follows) stays, and so do focused,
    // running and waiting entries, which split the stack.
    const stackOf = new Map<number, { key: string; indices: number[] }>();
    if (!historyCollapsed) {
        // A run's live or stopped status (thinking, failed, interrupted) is not a result: the chat goes on through it.
        const isChat = (index: number) => /^(textturn|agent-thinking|agent-failed|agent-stopped|stopped-before)-/.test(timelineItems[index].key);
        const pinned = (index: number) => {
            const item = timelineItems[index];
            return !!item.live || !!item.isRunning || (!!focusedTimelineKey
                && (item.key === focusedTimelineKey || !!item.memberKeys?.includes(focusedTimelineKey)));
        };
        let stretch: number[] = [];
        const fold = (openEnd = false) => {
            // Only a long stretch folds (as long as one that counts toward breaking a thread).
            // A zero-height disclosure stays with its exchange but doesn't consume a message slot.
            const visible = stretch.filter(index => !timelineItems[index].railOnly);
            if (visible.length < CHAT_RUN_MIN_ENTRIES) { stretch = []; return; }
            let group: number[] = [];
            const close = () => {
                if (group.length >= 2) {
                    const stack = { key: timelineItems[group[0]].key, indices: group };
                    group.forEach(index => stackOf.set(index, stack));
                }
                group = [];
            };
            // What stays after the stack starts with a user message: an agent reply left over from an earlier
            // exchange folds into the stack too.
            let tailStart = stretch.indexOf(visible[Math.max(0, visible.length - CHAT_STACK_TAIL)]);
            const nextPrompt = stretch.findIndex((index, position) => position >= tailStart
                && timelineItems[index].key.startsWith('textturn-prompt-'));
            if (nextPrompt >= 0) tailStart = nextPrompt;
            // Where the conversation is still going (the thread's open end, no result yet), its last two requests stay.
            if (openEnd) {
                const prompts = stretch.flatMap((index, position) => timelineItems[index].key.startsWith('textturn-prompt-') ? [position] : []);
                if (prompts.length >= 2) tailStart = Math.min(tailStart, prompts[prompts.length - 2]);
            }
            for (const index of stretch.slice(0, tailStart)) {
                if (pinned(index)) close(); else group.push(index);
            }
            close();
            stretch = [];
        };
        for (const index of rangeBlocks.flatMap(block => block.indices)) {
            if (isChat(index)) stretch.push(index); else fold();
        }
        fold(runRange[1] >= flowRuns.length);
    }
    const stackKeys = (stack: { indices: number[] }) => stack.indices.map(index => timelineItems[index].key);
    const stackOpen = (stack: { indices: number[] }) => stackKeys(stack).some(key => openedChat.has(key));
    const toggleStack = (stack: { indices: number[] }) => {
        const opening = !stackOpen(stack);
        setStackMotion({ keys: new Set(stackKeys(stack)), opening });
        setOpenedChat(current => {
            const next = new Set(current);
            for (const key of stackKeys(stack)) { if (opening) next.add(key); else next.delete(key); }
            return next;
        });
    };
    const moving = (stack: { indices: number[] }, opening: boolean) =>
        stackMotion?.opening === opening && stackKeys(stack).some(key => stackMotion.keys.has(key));
    const noMotion = { '@media (prefers-reduced-motion: reduce)': { animation: 'none' } };
    // A collapsed part still at work shows that run: the request being worked on and what it is doing, or
    // what it waits for. Only the thread's open end can wait on the user.
    const liveTail = (() => {
        if (!historyCollapsed) return undefined;
        const indices = rangeBlocks.flatMap(block => block.indices);
        const lastMessage = timelineItems.reduce((last, item, index) => item.turnId ? index : last, -1);
        const at = [...indices].reverse().find(index => {
            const live = timelineItems[index].live;
            return live === 'running' || (live === 'waiting' && (timelineItems[index].isRunning || index >= lastMessage));
        });
        if (at === undefined) return undefined;
        const prompt = [...indices].reverse().find(index => index <= at && timelineItems[index].key.startsWith('textturn-prompt-'));
        return { status: timelineItems[at].live!, at, prompt };
    })();
    // Focusing an output, here or from elsewhere (the workspace, a canvas tab), leaves a collapsed thread
    // collapsed; its tile in the mosaic is outlined instead.
    const selectedOutputId = !historyCollapsed || !showItemFocus ? undefined
        : focusedId?.type === 'chart' ? focusedId.chartId
        : focusedId?.type === 'report' ? focusedId.reportId
        : focusedId?.type === 'reference' ? focusedId.referenceId
        : focusedId?.type === 'text' ? focusedId.textId
        : focusedId?.type === 'file' || canvasTarget?.type === 'file'
            ? threadOutputs.find(output => 'path' in output
                && output.path === (focusedId?.type === 'file' ? focusedId.fileName : canvasTarget?.type === 'file' ? canvasTarget.fileName : ''))?.id
        : undefined;
    // A sub-thread lights up only for what it shows itself.
    if (partial) timelineHL = historyCollapsed
        ? threadOutputs.some(output => output.id === selectedOutputId)
        : rangeBlocks.some(block => block.indices.some(index => timelineItems[index].highlighted && timelineItems[index].type !== 'used-table'));
    // The thread head's text (label, chevron, chat icon) shares one tone, and its circle and every stretch of
    // its line another: all blue while its conversation is open or it holds the focused item, grey otherwise.
    const lineHL = threadActive || (showItemFocus && timelineHL);
    const headTone = lineHL ? theme.palette.primary.main : theme.palette.text.disabled;
    // Off the focused chain the head's circle is as light as the line and the icons on it.
    const headMark = lineHL ? theme.palette.primary.main : iconTone.muted;
    const lineTone = railColor(lineHL);
    const conversationButtonSx = {
        flexShrink: 0, p: '3px', color: headTone,
        '& svg': { fontSize: iconVar.md },
        '&:hover': { color: lineHL ? headTone : 'text.primary', bgcolor: alpha(theme.palette.text.primary, 0.06) },
        '&.Mui-focusVisible': { outline: `2px solid ${theme.palette.text.secondary}`, outlineOffset: 2 },
    };
    const focusOutput = (output: ThreadOutput) => dispatch(dfActions.setFocused(
        output.kind === 'report' ? { type: 'report', reportId: output.id }
        : output.kind === 'app' || output.kind === 'file' ? { type: 'file', fileName: output.path }
        : output.kind === 'workflow' ? { type: 'text', textId: output.id }
        : { type: 'chart', chartId: output.id }));

    // The end of the thread's line: "expand" under a collapsed thread; "collapse" under an open one, shown
    // only while the thread is hovered (or the button has keyboard focus).
    const threadEndToggle = (arrowColor: string) => onToggleHistory && <ButtonBase data-thread-expand={historyCollapsed || undefined}
        data-thread-collapse={!historyCollapsed || undefined} aria-expanded={!historyCollapsed} onClick={onToggleHistory}
        sx={{ display: 'flex', alignItems: 'center', justifyContent: 'flex-start', pr: 0.75, borderRadius: 1,
            fontSize: textVar.xxs, color: 'text.secondary', transition: transition.fast,
            '& [data-expand-arrow]': { color: arrowColor, transition: transition.fast },
            '&:hover': { color: 'primary.main', '& [data-expand-arrow]': { color: 'primary.main' } },
            '&.Mui-focusVisible': { outline: `2px solid ${theme.palette.primary.main}`, outlineOffset: 1 } }}>
        <Box component="span" data-expand-arrow sx={{ width: TIMELINE_WIDTH, flexShrink: 0, display: 'flex', justifyContent: 'center' }}>
            {historyCollapsed ? <KeyboardDoubleArrowDownIcon sx={{ fontSize: 16 }} /> : <KeyboardDoubleArrowUpIcon sx={{ fontSize: 16 }} />}
        </Box>
        <Box component="span" sx={{ ml: '4px' }}>
            {historyCollapsed ? t('dataThread.expand', { defaultValue: 'expand' }) : t('dataThread.collapse', { defaultValue: 'collapse' })}</Box>
    </ButtonBase>;
    // A part of a long thread ends by naming the part that continues it, quietly; a click goes there.
    // Its elbow is the timeline itself turning toward the label: centred on the rail at whatever width the contrast
    // draws it, and coloured as the line it continues (an open thread's is all blue; past the focused item it is grey).
    const continuationHL = historyCollapsed ? lineHL : threadActive;
    const elbowLeft = `calc((${TIMELINE_WIDTH}px - var(--df-rail-width, 2px)) / 2)`;
    const continuation = continuesIn && <ButtonBase data-thread-continues onClick={onContinue}
        sx={{ display: 'flex', alignItems: 'center', justifyContent: 'flex-start', width: '100%', pr: 0.75, borderRadius: 1,
            fontSize: textVar.xxs, ...quietText, color: 'text.disabled', transition: transition.fast,
            '&:hover': { color: 'primary.main' },
            '&.Mui-focusVisible': { outline: `2px solid ${theme.palette.primary.main}`, outlineOffset: 1 } }}>
        <Box component="span" aria-hidden="true" data-thread-continues-elbow sx={{ width: TIMELINE_WIDTH, flexShrink: 0,
            alignSelf: 'stretch', position: 'relative', minHeight: 18 }}>
            <Box component="span" sx={{ position: 'absolute', left: elbowLeft, top: 0, height: '50%', width: 8,
                ...rail(continuationHL), ...rail(continuationHL, 'Bottom'), borderBottomLeftRadius: '4px' }} />
            <Box component="span" sx={{ position: 'absolute', left: `calc(${elbowLeft} + 3px)`, top: 'calc(50% - 2.5px)',
                width: 5, height: 5, ...rail(continuationHL, 'Top', 'solid'), ...rail(continuationHL, 'Right', 'solid'),
                transform: 'rotate(45deg)' }} />
        </Box>
        <Box component="span" sx={{ ml: '6px', minWidth: 0, overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' }}>
            {t('dataThread.continuesIn', { defaultValue: 'Continues in {{label}}', label: continuesIn })}</Box>
    </ButtonBase>;

    return <Box data-thread-active={threadActive ? 'true' : 'false'} data-thread-highlighted={shouldHighlightThread ? 'true' : 'false'}
        data-thread-entry={layoutKey} sx={{ ...sx,
            // An open conversation shows on the timeline (all of it blue), not as a background fill.
            backgroundColor: 'background.paper',
            ...(showItemFocus ? {
                '& .selected-card': {
                    ...selectionOutline(focusColor(theme, theme.palette.primary)),
                    borderColor: 'transparent',
                    margin: '1px 0',
                },
                '& .selected-artifact-card': {
                    ...selectionOutline('var(--artifact-selection-color)', 1),
                    borderColor: 'transparent',
                },
            } : {}),
            padding: '6px var(--df-thread-entry-pr, 6px) 6px 6px',
            '& [data-thread-collapse]': { opacity: 0, transition: transition.fast },
            '&:hover [data-thread-collapse], & [data-thread-collapse].Mui-focusVisible': { opacity: 1 },
            '@media (hover: none)': { '& [data-thread-collapse]': { opacity: 1 } },
        }}
        >
        <div style={{ padding: '2px var(--df-thread-inner-pr, 4px) 2px 4px', marginTop: 0, direction: 'ltr' }}>
            {(() => {
                // A sub-thread continues its thread: the line runs in from above instead of starting at a
                // circle, and its label is quieter.
                const continued = runRange[0] > 0;
                return (
                <Box data-thread-flow-header data-thread-continued={continued || undefined} sx={{ display: 'flex', flexDirection: 'row', breakAfter: 'avoid' }}>
                    <Box sx={{ 
                        width: TIMELINE_WIDTH, flexShrink: 0, 
                        display: 'flex', flexDirection: 'column', alignItems: 'center',
                    }}>
                        {continued
                            ? <Box aria-hidden="true" sx={{ width: 0, flex: '1 1 0', minHeight: 14, ...rail(lineHL) }} />
                            : <>
                                <Box sx={{ flex: '1 1 0', minHeight: 6 }} />
                                <Box aria-hidden="true" sx={{ width: 18, height: 18, display: 'flex', alignItems: 'center', justifyContent: 'center',
                                    color: headMark }}>
                                    <Box component="span" sx={{ width: 8, height: 8, borderRadius: '50%',
                                        border: '1.5px solid currentColor', boxSizing: 'content-box' }} />
                                </Box>
                            </>}
                        <Box sx={{ width: 0, flex: '1 1 0', minHeight: 10, ...rail(lineHL) }} />
                    </Box>
                    <Box sx={{ flex: 1, minWidth: 0, display: 'flex', alignItems: 'center', pl: 0.5, gap: 0.5 }}>
                        <ButtonBase disabled={!onToggleHistory} onClick={onToggleHistory} aria-expanded={!historyCollapsed}
                            aria-label={historyCollapsed ? t('dataThread.expandThread', { defaultValue: 'Expand thread' }) : t('dataThread.collapseThread', { defaultValue: 'Collapse thread' })}
                            sx={{ minWidth: 0, display: 'flex', alignItems: 'center', gap: 0.25, borderRadius: 0.5, px: 0.25, ml: -0.25,
                                color: headTone,
                                '&:hover': { color: lineHL ? headTone : 'text.primary' },
                                '&.Mui-focusVisible': { outline: '2px solid', outlineColor: 'primary.main' } }}>
                            <Typography component="span" sx={{ minWidth: 0, color: 'inherit',
                                fontWeight: continued ? weight(600) : 700,
                                ...metaText({ fontSize: textVar.xs, textTransform: 'uppercase', letterSpacing: 0 }),
                                overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap',
                            }}>
                                {threadLabel}
                            </Typography>
                            {onToggleHistory && (historyCollapsed
                                ? <ChevronRightIcon className="thread-chevron" sx={{ fontSize: 16 }} />
                                : <KeyboardArrowDownIcon className="thread-chevron" sx={{ fontSize: 16 }} />)}
                        </ButtonBase>
                        <Box sx={{ flex: 1 }} />
                        {/* The whole thread's chat, so only its first part offers it. */}
                        {!continued && <Tooltip title={t('dataThread.openAsChat', { defaultValue: 'Open as chat' })}>
                            <IconButton size="small" aria-label={t('dataThread.openAsChat', { defaultValue: 'Open as chat' })}
                                aria-pressed={threadActive} sx={conversationButtonSx} onClick={openThreadConversation}>
                                <ForumOutlinedIcon />
                            </IconButton>
                        </Tooltip>}
                    </Box>
                </Box>
                );
            })()}
            {/* A collapsed thread on its timeline: its first request and everything it made. The line
                ends in the expand button, its arrow on the line and its label beside it. */}
            {historyCollapsed && (threadOutputs.length > 0 || threadLines.length > 0 || !!threadSummary) && (() => {
                const lineColor = lineTone;
                return <>
                    <Box sx={{ display: 'flex', alignItems: 'stretch', minWidth: 0 }}>
                        <Box component="span" aria-hidden="true" data-thread-collapsed-gutter sx={{ width: TIMELINE_WIDTH, flexShrink: 0,
                            display: 'flex', justifyContent: 'center', color: lineColor }}>
                            <Box component="span" sx={{ width: 0, height: '100%', ...rail(lineHL) }} />
                        </Box>
                        <Box sx={{ flex: 1, minWidth: 0, ml: '4px', mr: `${TIMELINE_WIDTH}px`, mt: 0.5, mb: 0.5 }}>
                            <ThreadDeck outputs={threadOutputs} heading={threadLines.find(line => line.role === 'user')?.text || threadSummary}
                                selectedId={selectedOutputId} onSelect={focusOutput} animate={animateToggle} />
                        </Box>
                    </Box>
                    {/* The run still at work, drawn as in the open thread: its request, then what it is doing. */}
                    {liveTail && <Box data-thread-live-tail data-waiting={liveTail.status === 'waiting' || undefined} sx={{ minWidth: 0, mt: 0.5 }}>
                        {[liveTail.prompt, liveTail.at].filter((index): index is number => index !== undefined
                            && !(index === liveTail.prompt && timelineItems[index].interactionEntry?.content === (threadLines.find(line => line.role === 'user')?.text || threadSummary)))
                            .map((index, position, shown) => renderTimelineItem({ ...timelineItems[index], highlighted: lineHL },
                                index, false, lineHL && position < shown.length - 1))}
                    </Box>}
                    {continuation}
                    {threadEndToggle(lineColor)}
                </>;
            })()}
            {!historyCollapsed && flowRuns.map((run, runIndex) => runIndex < runRange[0] || runIndex >= runRange[1] ? null
                : <Box key={run.key} data-thread-flow-run={run.key}
                sx={{ breakInside: 'avoid', breakBefore: runIndex === runRange[0] ? 'avoid' : 'auto', minWidth: 0,
                    // Expanding deals the thread back out: runs drop into place one after another.
                    ...(animateToggle ? { animation: `${unfoldRun} 260ms cubic-bezier(0.2, 0.8, 0.2, 1) ${Math.min(runIndex - runRange[0], 6) * 35}ms both`,
                        '@media (prefers-reduced-motion: reduce)': { animation: 'none' } } : {}) }}>
                {run.blocks.map(block => <Box key={block.key} data-thread-flow-block={block.key}
                    // Measured for where the thread breaks only when drawn whole: folded into a stack it is drawn
                    // short, and that height would move the break, which can unfold it again, and so on.
                    data-thread-nodes={block.indices.some(index => { const stack = stackOf.get(index); return stack && !stackOpen(stack); })
                        ? undefined
                        : [...new Set(block.indices.flatMap(index =>
                            [timelineItems[index].turnId, timelineItems[index].outputNodeId].filter(Boolean)))].join(' ')}
                    sx={{ breakInside: 'avoid', minWidth: 0 }}>
                    {block.indices.map(index => {
                        const item = timelineItems[index];
                        const stack = stackOf.get(index);
                        const onChain = threadActive || (showItemFocus && item.highlighted);
                        if (stack && !stackOpen(stack)) {
                            return index === stack.indices[0] ? renderChatStack(stack, onChain) : null;
                        }
                        // With its conversation open, the whole thread's line is highlighted. A part that continues
                        // elsewhere keeps its line running past the last item, down into the continuation's elbow.
                        const row = renderTimelineItem(threadActive ? { ...item, highlighted: true } : showItemFocus ? item : { ...item, highlighted: false },
                            index, index === timelineItems.length - 1 && !continuesIn,
                            threadActive || (showItemFocus && (timelineItems[index + 1]?.highlighted ?? false)));
                        if (!stack) return row;
                        // An opened stack's entries: they drop into place one after another when just opened,
                        // and tint while its fold link is hovered.
                        const shown = <Box key={`stack-entry-${item.key}`} data-stack-entry={stack.key} sx={{ minWidth: 0, borderRadius: 1.5,
                            transition: transition.fast,
                            bgcolor: foldPreview === stack.key ? alpha(theme.palette.primary.main, 0.07) : 'transparent',
                            ...(moving(stack, true) ? { ...noMotion,
                                animation: `${unfoldRun} 240ms cubic-bezier(0.2, 0.8, 0.2, 1) ${Math.min(stack.indices.indexOf(index), 8) * 30}ms both` } : {}) }}>
                            {row}</Box>;
                        // The link that folds them again leads them.
                        return index === stack.indices[0]
                            ? <React.Fragment key={`stack-open-${stack.key}`}>{renderStackFold(stack, onChain)}{shown}</React.Fragment>
                            : shown;
                    })}
                </Box>)}
            </Box>)}
            {!historyCollapsed && continuation}
            {!historyCollapsed && rangeBlocks.length > 0 && threadEndToggle(lineTone)}
        </div>
    </Box>
    }

/** Lightweight chart thumbnail — shows cached PNG, skeleton, or status icon. */
const ChartThumbnail: FC<{
    chart: Chart;
    table: DictTable;
    status: 'available' | 'pending' | 'unavailable';
    onChartClick: (chartId: string, tableId: string) => void;
}> = ({ chart, table, status, onChartClick }) => {
    const { t } = useTranslation();
    // Thumbnails live in a dedicated slice so updating one chart's preview
    // doesn't invalidate the `charts` array reference for every consumer.
    const thumbnail = useSelector(dfSelectors.getChartThumbnail(chart.id));

    const pendingOverlay = status == 'pending' ? <Box sx={{
        position: "absolute", top: 0, left: -8, right: -8, bottom: 0, zIndex: 20,
        backgroundColor: "rgba(243, 243, 243, 0.8)", cursor: "pointer",
        borderRadius: 1.5, display: 'flex', flexDirection: 'column',
    }}>
        <LinearProgress sx={{ width: "100%", height: "100%", opacity: 0.05 }} />
    </Box> : null;

    if (['Auto', '?'].includes(chart.chartType)) {
        return <Box 
            className="vega-thumbnail-box"
            onClick={() => onChartClick(chart.id, table.id)}
            sx={{ width: "100%", color: 'text.secondary', height: 48, display: "flex", backgroundColor: paper(), position: 'relative', flexDirection: "column" }}>
            {pendingOverlay}
            <InsightIcon sx={{ margin: 'auto', color: 'darkgray' }}  fontSize="medium" />
        </Box>;
    }

    if (status == 'unavailable' || chart.chartType == "Table") {
        let chartTemplate = getChartTemplate(chart.chartType);
        return <Box key={`unavailable-${chart.id}`} width={"100%"}
            className={"vega-thumbnail vega-thumbnail-box"}
            onClick={() => onChartClick(chart.id, table.id)}
            sx={{ display: "flex", backgroundColor: paper(), position: 'relative', flexDirection: "column" }}>
            {pendingOverlay}
            <Box sx={{ display: "flex", flexDirection: "column", margin: "auto", height: 48}}>
                <Box sx={{ margin: "auto", transform: chart.chartType == 'Table' ? "rotate(15deg)" : undefined }} >
                    {generateChartSkeleton(chartTemplate?.icon, 32, 32, chart.chartType == 'Table' ? 1 : 0.5)} 
                </Box>
            </Box>
        </Box>;
    }

    // ---- Thumbnail path: use cached PNG from ChartRenderService ----
    if (thumbnail) {
        return (
            <Box
                onClick={() => onChartClick(chart.id, table.id)}
                className="vega-thumbnail-box"
                style={{ width: "100%", position: "relative", cursor: "pointer" }}
            >
                <Box sx={{ margin: "auto" }}>
                    {pendingOverlay}
                    <Box className={"vega-thumbnail"}
                        sx={{
                            display: "flex",
                            backgroundColor: "transparent",
                            justifyContent: 'center',
                            alignItems: 'center',
                            minHeight: 48,
                            minWidth: 60,
                        }}
                    >
                        <img 
                            src={thumbnail} 
                            alt={t('dataThread.chartAlt', { type: chart.chartType })}
                            style={{ display: 'block', maxWidth: 120, maxHeight: 100, objectFit: 'contain' }}
                        />
                    </Box>
                </Box>
            </Box>
        );
    }

    // ---- Fallback: skeleton while ChartRenderService is still processing ----
    let chartTemplate = getChartTemplate(chart.chartType);
    return (
        <Box
            onClick={() => onChartClick(chart.id, table.id)}
            className="vega-thumbnail-box"
            style={{ width: "100%", position: "relative", cursor: "pointer" }}
        >
            <Box sx={{ margin: "auto" }}>
                {pendingOverlay}
                <Box className={"vega-thumbnail"}
                    sx={{
                        display: "flex",
                        backgroundColor: paper(),
                        justifyContent: 'center',
                        alignItems: 'center',
                        minHeight: 60,
                    }}
                >
                    {generateChartSkeleton(chartTemplate?.icon, 48, 48, 0.3)}
                </Box>
            </Box>
        </Box>
    );
};

// Height estimation constants (px) – per-type heights + py:4px (8px) gap per row
const LAYOUT_TABLE_HEIGHT = 28 + 8;     // table card + row padding
const LAYOUT_ENTRY_HEIGHT = 38;         // interaction entry — empirical ~1.5-line average incl. row padding
const LAYOUT_CHART_HEIGHT = 90 + 8;     // chart card (~70-110) + row padding
const THREAD_HEADER_HEIGHT = 42;        // a thread's "thread - n" header
const LAYOUT_THREAD_OVERHEAD = 52;      // header divider + thread padding

function estimateThreadHeight(
    tableCount: number, entryCount: number, chartCount: number
): number {
    return LAYOUT_THREAD_OVERHEAD
        + tableCount * LAYOUT_TABLE_HEIGHT
        + entryCount * LAYOUT_ENTRY_HEIGHT
        + chartCount * LAYOUT_CHART_HEIGHT;
}

/**
 * Packs thread pieces (the shelf, threads and sub-threads, already broken) into columns in order. Breaking a
 * thread into pieces is separate (see wrapThreadBlocks); this only wraps whole pieces.
 */
function computeThreadColumnLayout(
    heights: number[],
    numColumns: number,
    columnHeight: number,
): number[][] {
    if (heights.length === 0) return [];
    if (heights.length === 1) return [[0]];

    const cols = Math.min(numColumns, heights.length);
    if (cols <= 1) return [heights.map((_, i) => i)];

    return layoutPreserveOrder(heights, cols, columnHeight);
}

/**
 * Column layout *preserving* thread order, filling from the left: each column takes
 * pieces up to `columnHeight` (the visible height) before the next one starts, so new
 * content lands below the old instead of reshuffling it. When everything can't fit that
 * way, the columns balance: binary search finds the tightest contiguous partitioning
 * into ≤ numColumns groups.
 */
function layoutPreserveOrder(heights: number[], numColumns: number, columnHeight: number): number[][] {
    const maxH = Math.max(...heights);
    const totalH = heights.reduce((s, h) => s + h, 0);

    // Can we fit all threads into `numColumns` columns with no column > target?
    const canPartition = (target: number): boolean => {
        let cols = 1, cur = 0;
        for (const h of heights) {
            if (cur + h > target && cur > 0) {
                cols++;
                cur = h;
                if (cols > numColumns) return false;
            } else {
                cur += h;
            }
        }
        return true;
    };

    // Binary-search for the minimum feasible max-column height
    let lo = maxH, hi = totalH;
    while (lo < hi) {
        const mid = Math.floor((lo + hi) / 2);
        if (canPartition(mid)) hi = mid; else lo = mid + 1;
    }

    // Build the actual partition, filling each column to the visible height first
    const target = Math.max(lo, columnHeight);
    const columns: number[][] = [[]];
    let cur = 0;
    for (let i = 0; i < heights.length; i++) {
        if (cur + heights[i] > target && columns[columns.length - 1].length > 0) {
            columns.push([]);
            cur = 0;
        }
        columns[columns.length - 1].push(i);
        cur += heights[i];
    }

    return columns;
}

export const DataThread: FC<{sx?: SxProps, centered?: boolean, denseColumns?: boolean, emptyStarter?: React.ReactNode}> = function ({ sx, centered = false, denseColumns = false, emptyStarter }) {
    const { t } = useTranslation();
    const [activitySelection, setActivitySelection] = useState<{ nodeId: string; executionId: string } | null>(null);
    useEffect(() => {
        const select = (event: Event) => {
            const detail = (event as CustomEvent).detail;
            if (detail?.nodeId && detail.execution?.id) setActivitySelection({ nodeId: detail.nodeId, executionId: detail.execution.id });
        };
        const clear = () => setActivitySelection(null);
        window.addEventListener('df-view-tool-activity', select);
        window.addEventListener('df-tool-activity-closed', clear);
        return () => {
            window.removeEventListener('df-view-tool-activity', select);
            window.removeEventListener('df-tool-activity-closed', clear);
        };
    }, []);
    const dispatch = useDispatch<AppDispatch>();
    const serverConfig = useSelector((state: DataFormulatorState) => state.serverConfig);
    const activeWorkspace = useSelector((state: DataFormulatorState) => state.activeWorkspace);
    const [workspaceFiles, setWorkspaceFiles] = useState<WorkspaceFile[]>([]);
    const externalReferenceCount = useSelector((state: DataFormulatorState) => state.externalTableReferences?.length ?? 0);
    const pendingTableCount = useSelector((state: DataFormulatorState) => state.pendingTableLoads.reduce((count, load) => count + load.names.length, 0));

    useEffect(() => {
        let cancelled = false;
        const refresh = () => {
            if (!activeWorkspace) {
                setWorkspaceFiles([]);
                dispatch(dfActions.setWorkspaceFileCount(0));
                return;
            }
            listWorkspaceFiles()
                .then(files => {
                    if (!cancelled) {
                        setWorkspaceFiles(files);
                        dispatch(dfActions.setWorkspaceFileCount(files.length));
                    }
                })
                .catch(error => {
                    if (!cancelled) console.warn('Failed to list workspace files:', error);
                });
        };
        refresh();
        const unsubscribe = onWorkspaceFilesChanged(added => {
            // Show files a result just added now; the re-list below confirms them.
            if (added.length) {
                setWorkspaceFiles(current => [...current.filter(file => !added.some(item => item.name === file.name)), ...added]);
            }
            refresh();
        });
        return () => {
            cancelled = true;
            unsubscribe();
        };
    }, [activeWorkspace?.id, dispatch]);

    let tables = useSelector(dfSelectors.getAllTables);
    let inputTables = useSelector(dfSelectors.getInputTables);
    let focusedId = useSelector((state: DataFormulatorState) => state.focusedId);
    useEffect(() => { setActivitySelection(null); }, [focusedId]);
    let charts = useSelector(dfSelectors.getAllCharts);

    const fileNodes = useSelector((state: DataFormulatorState) => state.fileNodes);
    const loadedTableNodes = useSelector((state: DataFormulatorState) => state.loadedTableNodes);
    const threadReports = useSelector(dfSelectors.getThreadReports);
    const externalReferencesTop = useSelector((state: DataFormulatorState) => state.externalTableReferences);

    let textTurnsForHome = useSelector((state: DataFormulatorState) => state.textTurns);
    const threadGraph = useSelector(dfSelectors.getThreadGraph);
    // The thread node the user is on (design-docs/58): the thread highlights it
    // and the chain above it; a collapsed thread shows it just below.
    const focusNodeId = useSelector(dfSelectors.getFocusNodeId);
    // The focused node's chain; a set on it counts as a whole, since what follows continues from all its members.
    const highlightedNodeIds = useMemo(
        () => new Set(threadGraph.ancestors(focusNodeId, { includeSelf: true })
            .flatMap(id => [id, ...threadGraph.membersOf(id)])),
        [threadGraph, focusNodeId],
    );
    const focusedTableId = useMemo(() => {
        if (focusedId?.type === 'table') return focusedId.tableId;
        if (focusedId?.type === 'chart') return charts.find(chart => chart.id === focusedId.chartId)?.tableRef;
        return threadGraph.tableOf(focusNodeId);
    }, [focusedId, charts, threadGraph, focusNodeId]);
    // The shelf lights the tables on the focused chain and the data they were computed from.
    const globalHighlightedTableIds = useMemo(() => {
        const byId = new Map(tables.map(table => [table.id, table]));
        const ids = new Set<string>();
        const pending = [...highlightedNodeIds]
            .map(id => byId.has(id) ? id : threadGraph.nodes.get(id)?.tableId)
            .filter((id): id is string => !!id);
        if (focusedTableId) pending.push(focusedTableId);
        while (pending.length) {
            const id = pending.pop()!;
            if (ids.has(id)) continue;
            ids.add(id);
            for (const source of byId.get(id)?.derive?.source || []) pending.push(source);
        }
        return [...ids];
    }, [tables, highlightedNodeIds, threadGraph, focusedTableId]);

    // A data-operation turn replaces the canvas, so no table is "on screen" —
    // the table above stays a context highlight rather than a selection.
    const canvasOwnedByTurn = useMemo(() => (
        focusedId?.type === 'text'
        && !!textTurnsForHome.find(tt => tt.id === focusedId.textId)?.dataOperation
    ), [focusedId, textTurnsForHome]);

    let chartSynthesisInProgress = useSelector((state: DataFormulatorState) => state.chartSynthesisInProgress);
    const conceptShelfItems = useSelector((state: DataFormulatorState) => state.conceptShelfItems);

    // Work committed from the entry surface (a queued run, or a table still
    // importing) lands here before it produces content, so the panel can say
    // "working" instead of telling the user there is nothing here.
    const analystChatPending = useSelector((state: DataFormulatorState) => state.analystChatPending);
    const tableLoadsInFlight = useSelector((state: DataFormulatorState) => state.tableLoadsInFlight);
    const workflowStarting = useSelector((state: DataFormulatorState) => state.workflowStarting);
    const workPending = tableLoadsInFlight > 0 || analystChatPending != null || workflowStarting;
    // A run is streaming into the thread while its live draft is open.
    const runActive = useSelector((state: DataFormulatorState) =>
        state.draftNodes.some(draft => draft.derive?.status === 'running' || draft.derive?.status === 'clarifying'));

    const containerRef = useRef<null | HTMLDivElement>(null)
    const threadScrollRef = useRef<null | HTMLDivElement>(null)
    // Outer wrapper containing both the thread area and the chatbox.
    const outerRef = useRef<null | HTMLDivElement>(null)
    // Bring the focused item into view when focus arrives from outside the
    // thread (agent output, canvas, sidebar), or when a clicked message opens
    // its panel. Other clicks inside the thread never move it, and a user who
    // is scrolling is not fought.
    const threadPointerAtRef = useRef(0);
    const userScrollAtRef = useRef(0);
    const fileNodesRef = useRef(fileNodes);
    fileNodesRef.current = fileNodes;
    // Scroll `findTarget`'s element into view once it exists and stops moving, unless the user
    // is scrolling; returns the cleanup.
    const revealInThread = useCallback((findTarget: (viewport: HTMLElement) => HTMLElement | null) => {
        const startedAt = performance.now();
        let frame = 0;
        let timer = 0;
        let lastTop: number | undefined;
        let stableFrames = 0;
        // The target, plus the row right after it when that row continues it (a prompt's "thinking…").
        const span = (target: HTMLElement) => {
            const rect = target.getBoundingClientRect();
            const next = target.dataset.threadItem?.startsWith('textturn-prompt-') ? target.nextElementSibling as HTMLElement | null : null;
            const below = next?.matches('[data-thread-item]') ? next.getBoundingClientRect() : undefined;
            return below ? { top: rect.top, bottom: below.bottom } : rect;
        };
        const measure = (viewport: HTMLElement, target: HTMLElement, settle: boolean) => {
            const visible = viewport.getBoundingClientRect();
            return { visible, delta: revealDelta(visible, span(target), findLeadIn(target)?.getBoundingClientRect(), settle) };
        };
        // Late layout shifts (thumbnails, measured heights) can push the item
        // back toward an edge; correct once unless the user took over.
        const settle = (scrolledAt: number) => {
            const viewport = threadScrollRef.current;
            const target = viewport && findTarget(viewport);
            if (!viewport || !target || userScrollAtRef.current > scrolledAt) return;
            const { delta } = measure(viewport, target, true);
            if (Math.abs(delta) > 8) viewport.scrollBy({ top: delta, behavior: 'smooth' });
        };
        const attempt = () => {
            const viewport = threadScrollRef.current;
            const now = performance.now();
            if (!viewport || now - startedAt > 3000) return;
            const target = now - userScrollAtRef.current < 800 ? null : findTarget(viewport);
            // Wait until the item exists (a thread may be expanding) and stops moving.
            const top = target?.getBoundingClientRect().top;
            stableFrames = target && top === lastTop ? stableFrames + 1 : 0;
            lastTop = top;
            if (!target || stableFrames < 6) {
                frame = requestAnimationFrame(attempt);
                return;
            }
            const { visible, delta } = measure(viewport, target, false);
            if (delta === 0) return;
            const instant = Math.abs(delta) > 2 * visible.height
                || window.matchMedia?.('(prefers-reduced-motion: reduce)').matches;
            viewport.scrollBy({ top: delta, behavior: instant ? 'auto' : 'smooth' });
            const scrolledAt = performance.now();
            timer = window.setTimeout(() => settle(scrolledAt), 900);
        };
        frame = requestAnimationFrame(attempt);
        return () => { cancelAnimationFrame(frame); window.clearTimeout(timer); };
    }, []);
    useEffect(() => {
        // A click on a message opens its panel under the thread, which shrinks the thread and can hide the
        // message; it is revealed then too. Other clicks inside the thread leave it where it is.
        if (!focusedId || (focusedId.type !== 'text' && performance.now() - threadPointerAtRef.current < 400)) return;
        return revealInThread(viewport => findRevealTarget(viewport, focusedId, fileNodesRef.current));
    }, [focusedId, revealInThread]);
    // A message the user just sent shows in the thread, with the agent's reply starting under it,
    // even when focus stays where it was (a report, a chart). Messages loaded with a session don't move it.
    const mountedAtRef = useRef(Date.now());
    const latestPromptId = useMemo(() => {
        let latest: TextTurn | undefined;
        for (const turn of textTurnsForHome) {
            if (turn.prompt && (turn.createdAt ?? 0) >= mountedAtRef.current && (!latest || (turn.createdAt ?? 0) >= (latest.createdAt ?? 0))) latest = turn;
        }
        return latest?.id;
    }, [textTurnsForHome]);
    useEffect(() => {
        if (!latestPromptId) return;
        return revealInThread(viewport => viewport.querySelector<HTMLElement>(`[data-thread-item="${CSS.escape(`textturn-prompt-${latestPromptId}-0`)}"]`)
            // In a collapsed thread, the request shows under it with the run.
            ?? viewport.querySelector<HTMLElement>('[data-thread-live-tail]'));
    }, [latestPromptId, revealInThread]);
    // Column geometry follows density: bigger text needs a wider card, or table
    // names truncate. DataFormulator snaps the pane from the same tokens.
    const { tokens: threadTokens } = useLayout();
    const [expandedColumns, setExpandedColumns] = useState(false);
    const [threadExpansion, setThreadExpansion] = useState<Record<string, boolean>>({});
    // Opened stretches of chat, for every thread view (which the column layout may remount).
    const openedChat = useState<Set<string>>(new Set());
    // The thread the user just collapsed or expanded, so only it plays the transition (once).
    const [toggledThreadKey, setToggledThreadKey] = useState<string>();
    const toggledTimer = useRef<ReturnType<typeof setTimeout>>();
    const markThreadToggled = (key: string) => {
        setToggledThreadKey(key);
        clearTimeout(toggledTimer.current);
        toggledTimer.current = setTimeout(() => setToggledThreadKey(undefined), 600);
    };
    useEffect(() => () => clearTimeout(toggledTimer.current), []);
    /** Go to a later part of a long thread: open it if collapsed, bring its header into view, and flash it. */
    const goToThreadPart = (part: { key: string; toggleKey: string }) => {
        const viewport = threadScrollRef.current;
        if (viewport?.querySelector(`[data-thread-entry="${CSS.escape(`${part.key}:collapsed`)}"]`)) {
            setThreadExpansion(previous => ({ ...previous, [part.toggleKey]: true }));
            markThreadToggled(part.toggleKey);
        }
        const entryOf = (viewport: HTMLElement) => viewport.querySelector<HTMLElement>(`[data-thread-entry="${CSS.escape(`${part.key}:expanded`)}"]`)
            ?? viewport.querySelector<HTMLElement>(`[data-thread-entry="${CSS.escape(`${part.key}:collapsed`)}"]`);
        revealInThread(viewport => entryOf(viewport)?.querySelector<HTMLElement>('[data-thread-flow-header]') ?? null);
        window.setTimeout(() => {
            const target = threadScrollRef.current && entryOf(threadScrollRef.current);
            target?.animate([{ boxShadow: `0 0 0 2px ${alpha(theme.palette.primary.main, 0.5)}` }, { boxShadow: '0 0 0 2px transparent' }],
                { duration: 1400, easing: 'ease-out' });
        }, 300);
    };
    // The latest thread, found during render; the effect below persists it as explicitly expanded.
    const latestThreadKeyRef = useRef<string>();
    useEffect(() => {
        const key = latestThreadKeyRef.current;
        if (key) setThreadExpansion(previous => key in previous ? previous : { ...previous, [key]: true });
    });
    // Must run before the save effect so a workspace switch reads storage before it is overwritten.
    const workspaceId = activeWorkspace?.id;
    useEffect(() => {
        if (!workspaceId) return;
        try {
            const saved = JSON.parse(localStorage.getItem(`df_thread_expansion:${workspaceId}`) || '{}');
            const valid = Object.entries(saved ?? {}).filter((entry): entry is [string, boolean] => typeof entry[1] === 'boolean');
            if (valid.length) setThreadExpansion(previous => ({ ...previous, ...Object.fromEntries(valid) }));
        } catch { /* ignore unreadable entries */ }
    }, [workspaceId]);
    useEffect(() => {
        if (!workspaceId) return;
        const entries = Object.entries(threadExpansion).filter(([key]) => key.startsWith(`${workspaceId}:`));
        if (entries.length) localStorage.setItem(`df_thread_expansion:${workspaceId}`, JSON.stringify(Object.fromEntries(entries)));
    }, [threadExpansion, workspaceId]);
    // Where each long thread breaks into sub-threads (the turns that start them), kept once made. Breaks made by the
    // column height (`df_thread_segments`) split nearly every request off, so those are dropped.
    const [threadBreaks, setThreadBreaks] = useState<Record<string, string[]>>({});
    // Mirrors threadBreaks for the merge effect, so it never merges into the previous workspace's breaks.
    const threadBreaksRef = useRef<Record<string, string[]>>({});
    // Breaks found during render; the effect below keeps them.
    const pendingBreaksRef = useRef<Record<string, string[]>>({});
    useEffect(() => {
        if (!workspaceId) return;
        localStorage.removeItem(`df_thread_segments:${workspaceId}`);
        try {
            const saved = JSON.parse(localStorage.getItem(`df_thread_breaks:${workspaceId}`) || '{}');
            const valid = Object.entries(saved ?? {}).filter((entry): entry is [string, string[]] =>
                Array.isArray(entry[1]) && entry[1].every(id => typeof id === 'string'));
            const loaded = Object.fromEntries(valid);
            threadBreaksRef.current = loaded;
            setThreadBreaks(loaded);
        } catch { /* ignore unreadable entries */ }
    }, [workspaceId]);
    useEffect(() => {
        const pending = pendingBreaksRef.current;
        if (!workspaceId || !Object.keys(pending).length) return;
        pendingBreaksRef.current = {};
        // Merged here, not in a state updater: StrictMode may run an updater twice, and this writes storage.
        const next = { ...threadBreaksRef.current, ...pending };
        const own = Object.entries(next).filter(([key]) => key.startsWith(`${workspaceId}:`));
        localStorage.setItem(`df_thread_breaks:${workspaceId}`, JSON.stringify(Object.fromEntries(own)));
        threadBreaksRef.current = next;
        setThreadBreaks(next);
    });
    const [containerWidth, setContainerWidth] = useState(0);
    const [measuredPanelHeight, setThreadPanelHeight] = useState<number>();
    const threadPanelHeight = measuredPanelHeight ?? 600;
    const [measuredShelfHeight, setMeasuredShelfHeight] = useState<number>();
    const [measuredEntryHeights, setMeasuredEntryHeights] = useState<Record<string, number>>({});
    // How tall each drawn block of a thread is (px), with the thread nodes it shows, for where threads break. Blocks of
    // collapsed parts keep the height they had when last drawn.
    const [measuredFlowBlocks, setMeasuredFlowBlocks] = useState<Record<string, { ids: string[]; height: number }>>({});
    useEffect(() => { setMeasuredFlowBlocks({}); }, [workspaceId]);
    const layoutSignatureRef = useRef<string>();
    const [isDragOver, setIsDragOver] = useState(false);

    // ── Drop handler for catalog table items from DataSourceSidebar ──────
    const handleDragOver = useCallback((e: React.DragEvent) => {
        if (e.dataTransfer.types.includes('application/json')) {
            e.preventDefault();
            e.dataTransfer.dropEffect = 'copy';
            setIsDragOver(true);
        }
    }, []);
    const handleDragLeave = useCallback(() => setIsDragOver(false), []);
    const handleDrop = useCallback((e: React.DragEvent) => {
        setIsDragOver(false);
        try {
            const raw = e.dataTransfer.getData('application/json');
            if (!raw) return;
            const item: CatalogTableDragItem = JSON.parse(raw);
            if (item.type !== CATALOG_TABLE_ITEM) return;
            e.preventDefault();

            if (item.artifactKind === 'file') {
                importConnectorFile(item.connectorId, item.tablePath.join('/'))
                    .then(file => dispatch(dfActions.setFocused({ type: 'file', fileName: file.name })))
                    .catch(error => dispatch(dfActions.addMessages({
                        timestamp: Date.now(), type: 'error', component: 'data thread',
                        value: `Failed to load "${item.tableName}": ${extractErrorMessage(error)}`,
                    })));
                return;
            }

            if (loadsAsConnectorReference(item.metadata, serverConfig)) {
                const metadata = item.metadata || {};
                const rows = Number(metadata.row_count);
                const bytes = Number(metadata.original_size_bytes ?? metadata.size_bytes ?? metadata.file_size);
                const reference = createExternalTableReference({
                    kind: 'external-table-reference', connectorId: item.connectorId,
                    tableKey: metadata.table_key || item.tablePath.join('/'),
                    sourceTable: { id: item.tableId || item.tableName, name: item.tableName },
                    displayName: item.tableName, capturedAt: new Date().toISOString(),
                    ...(isSemanticConnectorTable(metadata) ? { queryModel: 'semantic' as const } : {}),
                    summary: {
                        description: metadata.source_description || metadata.description,
                        columns: metadata.columns || [],
                        ...(metadata.relationships ? { relationships: metadata.relationships } : {}),
                        rowCount: Number.isFinite(rows) ? rows : undefined,
                        sizeBytes: Number.isFinite(bytes) ? bytes : undefined,
                    },
                });
                dispatch(dfActions.upsertExternalTableReference(reference));
                dispatch(dfActions.setFocused({ type: 'external-table', referenceId: reference.id }));
                return;
            }

            const tableObj: DictTable = {
                kind: 'table' as const,
                id: item.tableName,
                displayId: item.tableName,
                names: [],
                metadata: {},
                rows: [],
                virtual: { tableId: item.tableName, rowCount: 0 },
                description: '',
                source: {
                    type: 'database' as const,
                    databaseTable: item.tablePath.join('/'),
                    canRefresh: true,
                    lastRefreshed: Date.now(),
                    connectorId: item.connectorId,
                },
            };

            dispatch(loadTable({
                table: tableObj,
                connectorId: item.connectorId,
                sourceTableRef: { id: item.tableId || item.tableName, name: item.tableName },
                importOptions: {},
            })).unwrap()
                .then(() => {
                    dispatch(dfActions.addMessages({
                        timestamp: Date.now(), type: 'success',
                        component: 'data thread', value: `Loaded table "${item.tableName}"`,
                    }));
                })
                .catch((err) => {
                    dispatch(dfActions.addMessages({
                        timestamp: Date.now(), type: 'error',
                        component: 'data thread', value: `Failed to load "${item.tableName}": ${extractErrorMessage(err)}`,
                    }));
                });
        } catch { /* ignore bad data */ }
    }, [dispatch, serverConfig]);
    // Re-attach ResizeObserver when containerRef changes
    useEffect(() => {
        const el = containerRef.current;
        if (!el) return;
        const ro = new ResizeObserver((entries) => {
            for (const entry of entries) {
                setContainerWidth(entry.contentRect.width);
            }
        });
        ro.observe(el);
        return () => ro.disconnect();
    }, []);

    const theme = useTheme();

    const tableById = useMemo(() => new Map(tables.map(t => [t.id, t])), [tables]);
    const turnByIdTop = useMemo(() => new Map(textTurnsForHome.map(turn => [turn.id, turn])), [textTurnsForHome]);

    let chartElements = useMemo(() => {
        return charts.filter(c => c.source == "user").flatMap((chart) => {
            const table = getDataTable(chart, tables, charts, conceptShelfItems);
            if (!table) return [];
            let status: 'available' | 'pending' | 'unavailable' = chartSynthesisInProgress.includes(chart.id) ? 'pending' : 
                checkChartAvailability(chart, conceptShelfItems, table.rows) ? 'available' : 'unavailable';
            let element = <ChartThumbnail
                chart={chart}
                table={table}
                status={status}
                onChartClick={() => {
                    dispatch(dfActions.setFocused({ type: 'chart', chartId: chart.id }));
                }}
            />;
            return [{
                chartId: chart.id,
                tableId: table.id,
                element,
                onDelete: () => { dispatch(dfActions.deleteChartById(chart.id)); },
                deleteTooltip: t('dataThread.deleteChart'),
                unread: !!chart.unread,
            }];
        });
    }, [charts, tables, conceptShelfItems, chartSynthesisInProgress]);

    // Column geometry (CARD_WIDTH / CARD_GAP / PANEL_PADDING) is defined once
    // in ./threadLayout and shared with DataFormulator's pane snapping.
    const denseColumnGap = 4;
    const densePanelInset = 4;
    const useDenseColumns = denseColumns;
    const columnGap = useDenseColumns ? denseColumnGap : threadTokens.thread.cardGap;
    const panelInset = useDenseColumns ? densePanelInset : threadTokens.thread.panelPadding / 2;
    const fittableColumns = useDenseColumns
        ? 2
        : fittableThreadColumnsFor(containerWidth, threadTokens);

    const shelfHeight = inputTables.length || workspaceFiles.length || externalReferenceCount || pendingTableCount
        ? measuredShelfHeight ?? estimateThreadHeight(inputTables.length + workspaceFiles.length + externalReferenceCount + pendingTableCount, 1, 0)
        : 0;

    // Threads come from the branches of the item-and-message graph (design-docs/58,
    // rule 10). A source table starts a thread only once something follows it or
    // it has charts; otherwise it lives on the shelf alone.
    const threadSpecs = useMemo(() => buildThreads(threadGraph, id => {
        const table = tableById.get(id);
        if (!table || table.derive || threadGraph.kindOf(id) !== 'table') return true;
        return threadGraph.followersOf(id).length > 0 || chartElements.some(chart => chart.tableId === id);
    }), [threadGraph, tableById, chartElements]);

    const hasWorkspaceContent = tables.length > 0 || workspaceFiles.length > 0 || externalReferenceCount > 0 || pendingTableCount > 0;
    let hasContent = threadSpecs.length > 0 || hasWorkspaceContent;

    type ThreadEntry = {
        key: string;
        isShelf?: boolean;               // the source-table shelf, not a thread
        thread?: ThreadSpec;
        expansionKey?: string;
        historyCollapsed?: boolean;
        threadSummary?: string;
        threadLines?: ThreadPreviewLine[];
        threadOutputs?: ThreadOutput[];
        threadLabel?: string;
        threadName?: string;
        containsFocus?: boolean;
        // A sub-thread of a long thread: its blocks (see wrapThreadBlocks) and their nodes.
        blockStarts?: Set<string>;
        segment?: { start?: string; end?: string };
        segmentNodeIds?: string[];
        // The part of the same thread that follows this one.
        continuesIn?: { key: string; toggleKey: string; label: string };
        // Where this entry's open/collapsed state is kept: the thread's, or its sub-thread's.
        toggleKey?: string;
    };
    const threadSummaryOf = (thread: ThreadSpec) => {
        for (const id of thread.nodeIds) {
            const turn = turnByIdTop.get(id);
            if (turn?.prompt) return turn.prompt;
            if (turn?.form?.kind === 'workflow') return turn.form.workflow.definition.name;
        }
        for (const id of thread.nodeIds) {
            if (turnByIdTop.get(id)?.content) return turnByIdTop.get(id)!.content;
            if (tableById.get(id)?.derive) return tableById.get(id)!.displayId;
        }
        return tableById.get(thread.rootId)?.displayId || '';
    };
    /**
     * The artifacts some thread nodes produced, in order: each chart (standing for its table), each
     * derived or loaded table with no chart, and each report, app, file and workflow definition. The
     * collapsed view shows all but the tables.
     */
    const threadOutputsOf = (nodeIds: string[]): ThreadOutput[] => {
        const outputs: ThreadOutput[] = [];
        for (const id of nodeIds.flatMap(nodeId => [nodeId, ...threadGraph.membersOf(nodeId)])) {
            const kind = threadGraph.kindOf(id);
            if (kind === 'report') {
                const report = threadReports.find(item => item.id === id);
                if (report) outputs.push({ kind: 'report', id, title: report.title || t('report.untitled'), chartIds: report.selectedChartIds || [] });
            } else if (kind === 'file') {
                const file = fileNodes.find(item => item.id === id);
                if (file) outputs.push(isAppFile(file.path)
                    ? { kind: 'app', id, title: file.displayName, path: file.path, version: file.contentHash }
                    : { kind: 'file', id, title: file.displayName, path: file.path });
            } else if (kind === 'workflow-definition') {
                const form = turnByIdTop.get(id)?.form;
                if (form?.kind === 'workflow') outputs.push({ kind: 'workflow', id, title: form.workflow.definition.name,
                    icon: <WorkflowIcon running={false} color="currentColor" /> });
            } else if (kind === 'table' || kind === 'loaded-table') {
                const node = kind === 'loaded-table' ? loadedTableNodes.find(item => item.id === id) : undefined;
                // A source table roots the thread; it isn't something the thread made.
                if (kind === 'table' && !tableById.get(id)?.derive) continue;
                const tableId = node ? node.tableId : id;
                const own = chartElements.filter(element => element.tableId === tableId);
                for (const element of own) {
                    const chart = charts.find(item => item.id === element.chartId);
                    outputs.push({ id: element.chartId, title: chart?.title || chart?.chartType });
                }
                if (!own.length) {
                    const reference = node?.external ? externalReferencesTop.find(item => item.id === node.tableId) : undefined;
                    const title = reference ? externalReferenceTitle(reference) : tableById.get(tableId)?.displayId;
                    if (title) outputs.push({ kind: 'table', id, title });
                }
            }
        }
        return outputs;
    };
    /** Collapsed thread nodes read as lines: each user request, agent response, and result in order. */
    const threadLinesOf = (nodeIds: string[], rootId?: string): ThreadPreviewLine[] => {
        const nameOf = (id: string): string => {
            switch (threadGraph.kindOf(id)) {
                case 'table': return tableById.get(id)?.displayId || '';
                case 'loaded-table': {
                    const node = loadedTableNodes.find(item => item.id === id);
                    const reference = node?.external ? externalReferencesTop.find(item => item.id === node.tableId) : undefined;
                    return reference ? externalReferenceTitle(reference) : tableById.get(node?.tableId || '')?.displayId || '';
                }
                case 'file': return fileNodes.find(item => item.id === id)?.displayName || '';
                case 'report': return threadReports.find(item => item.id === id)?.title || t('report.untitled');
                case 'workflow-definition': {
                    const form = turnByIdTop.get(id)?.form;
                    return form?.kind === 'workflow' ? form.workflow.definition.name : '';
                }
                case 'connected-source': {
                    const form = turnByIdTop.get(id)?.form;
                    return form?.kind === 'source' ? form.source.name : '';
                }
                case 'artifact-set': return threadGraph.membersOf(id).map(nameOf).filter(Boolean).join(', ');
                default: return '';
            }
        };
        const plain = (text: string) => text.replace(/[#*`>|_]/g, ' ').replace(/\s+/g, ' ').trim();
        const lines: ThreadPreviewLine[] = [];
        for (const id of nodeIds) {
            const turn = turnByIdTop.get(id);
            if (turn && threadGraph.kindOf(id) === 'turn') {
                if (turn.prompt && !turn.auto) lines.push({ role: 'user', text: plain(turn.prompt) });
                if (turn.content) lines.push({ role: 'agent', text: plain(turn.content) });
            } else if (threadGraph.isItem(id) && !(id === rootId && !tableById.get(id)?.derive)) {
                const name = nameOf(id);
                if (name) lines.push({ role: 'item', text: `→ ${name}` });
            }
        }
        return lines.filter(line => line.text);
    };
    /**
     * Whether a turn starts a block: a user request, but not one that continues the work before it
     * (steering or replying to a running workflow, or answering a question or form).
     */
    const startsBlock = (id: string) => {
        const turn = turnByIdTop.get(id);
        if (!turn?.prompt || threadGraph.kindOf(id) !== 'turn' || turn.workflowMessage) return false;
        const asked = turnByIdTop.get(turn.parentNodeId || '');
        return !(asked && (asked.textKind === 'clarify' || asked.form || asked.dataOperation || asked.workflow?.questions?.length));
    };
    /** A thread's blocks in order: each request with everything it produced, then the next. */
    const threadBlocksOf = (thread: ThreadSpec) => {
        const blocks: { start?: string; nodeIds: string[] }[] = [];
        for (const id of thread.nodeIds) {
            const last = blocks[blocks.length - 1];
            if (!last || (startsBlock(id) && last.start)) blocks.push({ start: startsBlock(id) ? id : undefined, nodeIds: [id] });
            else {
                last.nodeIds.push(id);
                // What comes before the first request belongs to its block.
                if (!last.start && startsBlock(id)) last.start = id;
            }
        }
        return blocks;
    };
    const summarizeNodes = (nodeIds: string[], rootId?: string): ThreadNodeSummary => {
        // A bare table isn't worth a tile in the collapsed view.
        return { outputs: threadOutputsOf(nodeIds).filter(output => output.kind !== 'table'), lines: threadLinesOf(nodeIds, rootId) };
    };
    const startedAt = (thread: ThreadSpec) => threadGraph.nodes.get(thread.nodeIds[0])?.createdAt ?? 0;
    const latestThread = threadSpecs.reduce<ThreadSpec | undefined>((latest, thread) =>
        !latest || startedAt(thread) >= startedAt(latest) ? thread : latest, undefined);
    latestThreadKeyRef.current = undefined;
    pendingBreaksRef.current = {};
    let allThreadEntries: ThreadEntry[] = [];
    // The shelf is not a thread, but it occupies the top of the first column,
    // so it packs alongside the threads as slot 0.
    if (inputTables.length > 0 || workspaceFiles.length > 0 || externalReferenceCount > 0 || pendingTableCount > 0) {
        allThreadEntries.push({ key: 'source-shelf', isShelf: true });
    }
    // About ARTIFACT_LAYOUT_HEIGHT for each thing a block made (a data load's tables and files show as one compact
    // list); a block of conversation alone, a fifth of that.
    const estimateBlockHeight = (nodeIds: string[]) => ARTIFACT_LAYOUT_HEIGHT * Math.max(0.2, nodeIds.reduce((sum, id) =>
        sum + (threadGraph.kindOf(id) === 'artifact-set' ? Math.min(1, threadOutputsOf([id]).length) : threadOutputsOf([id]).length), 0));
    threadSpecs.forEach((thread, index) => {
        const expansionKey = `${activeWorkspace?.id || ''}:${thread.key}`;
        const isLatest = thread === latestThread;
        if (isLatest) latestThreadKeyRef.current = expansionKey;
        const containsFocus = !!focusNodeId && thread.nodeIds.some(id => id === focusNodeId || threadGraph.membersOf(id).includes(focusNodeId));
        const expanded = threadExpansion[expansionKey] ?? isLatest;
        const summary = summarizeNodes(thread.nodeIds, thread.rootId);
        const entry: ThreadEntry = {
            key: thread.key, thread, expansionKey, toggleKey: expansionKey,
            historyCollapsed: !expanded,
            threadSummary: threadSummaryOf(thread).replace(/\s+/g, ' ').trim(),
            threadLines: summary.lines,
            threadOutputs: summary.outputs,
            containsFocus,
            threadLabel: t('dataThread.threadIndex', { index: String(index + 1) }),
            threadName: t('dataThread.threadIndex', { index: String(index + 1) }),
        };
        // A long thread breaks into sub-threads of about THREAD_PART_HEIGHT (some four or five turns) at its blocks,
        // like words wrapping on a line, by the room each takes: its height as drawn, else an estimate. The panel's
        // size plays no part: each sub-thread has its own header, opens and collapses on its own, and packs into
        // columns like threads do. Breaks once made are kept (sealed), so later turns or edits move none; they are
        // made only from drawn heights, as one from a guess would stay.
        const blocks = threadBlocksOf(thread);
        const sealed = (threadBreaks[expansionKey] || []).map(id => blocks.findIndex(block => block.start === id));
        // Each drawn block's height goes to the request holding any of the nodes it shows (it may show nodes no request
        // lists, as a run's steps); a request none of whose blocks is drawn is estimated.
        const blockOfNode = new Map<string, number>();
        blocks.forEach((block, at) => block.nodeIds.forEach(id => {
            for (const node of [id, ...threadGraph.membersOf(id)]) if (!blockOfNode.has(node)) blockOfNode.set(node, at);
        }));
        const drawnHeights = blocks.map(() => 0);
        const drawn = blocks.map(() => false);
        for (const { ids, height } of Object.values(measuredFlowBlocks)) {
            const at = ids.map(id => blockOfNode.get(id)).find(index => index !== undefined);
            if (at === undefined) continue;
            drawnHeights[at] += height;
            drawn[at] = true;
        }
        const heights = blocks.map((block, at) => drawn[at] ? drawnHeights[at] : estimateBlockHeight(block.nodeIds));
        // A part starts only at a request after one that made something: a run of exchanges that made nothing (asking,
        // answering, tweaking) is one conversation, never cut.
        const cuttable = blocks.map((block, at) => at > 0 && !!block.start && threadOutputsOf(blocks[at - 1].nodeIds).length > 0);
        const starts = wrapThreadBlocks(heights, THREAD_PART_HEIGHT, sealed, cuttable);
        const breaks = starts.slice(1).map(start => blocks[start].start!);
        if (drawn.every(Boolean) && breaks.join() !== (threadBreaks[expansionKey] || []).join()) pendingBreaksRef.current[expansionKey] = breaks;
        if (starts.length === 1) { allThreadEntries.push(entry); return; }
        const blockStarts = new Set(blocks.flatMap(block => block.start ? [block.start] : []));
        // Each part's entry key, open/collapsed key, and label ("thread - 1", then "thread - 1.2", …).
        const parts = starts.map((start, part) => ({
            key: part ? `${thread.key}#${blocks[start].start}` : thread.key,
            toggleKey: `${expansionKey}#${part ? blocks[start].start : 0}`,
            label: part ? t('dataThread.threadIndex', { index: `${index + 1}.${part + 1}` }) : entry.threadLabel!,
        }));
        starts.forEach((start, part) => {
            const end = starts[part + 1];
            const segmentNodeIds = blocks.slice(start, end).flatMap(block => block.nodeIds);
            const { toggleKey } = parts[part];
            const own = summarizeNodes(segmentNodeIds, thread.rootId);
            allThreadEntries.push({ ...entry, toggleKey, historyCollapsed: !(threadExpansion[toggleKey] ?? expanded),
                blockStarts, segment: { start: part ? blocks[start].start : undefined, end: end === undefined ? undefined : blocks[end].start },
                segmentNodeIds, threadLines: own.lines, threadOutputs: own.outputs,
                threadSummary: own.lines.find(line => line.role === 'user')?.text ?? own.lines[0]?.text ?? '',
                continuesIn: parts[part + 1],
                ...(part > 0 ? { key: parts[part].key, threadLabel: parts[part].label } : {}) });
        });
    });
    const entryLayoutKey = (entry: ThreadEntry) => `${entry.key}:${entry.historyCollapsed ? 'collapsed' : 'expanded'}`;

    // Balance consecutive thread pieces into columns, read top-to-bottom then left-to-right.
    const {
        moreAbove: moreThreadContentAbove,
        moreBelow: moreThreadContentBelow,
        update: updateThreadScrollFade,
    } = useScrollFade(threadScrollRef, allThreadEntries.length);

    let renderThreadEntry = (entry: ThreadEntry) => {
        const entrySx = {
            backgroundColor: paper(),
            borderRadius: radius.md,
            padding: useDenseColumns ? 0.5 : 1,
            my: useDenseColumns ? 0.25 : 0.5,
            flex: 'none',
            display: 'block',
            width: '100%',
            breakInside: 'avoid',
            boxDecorationBreak: 'clone',
            '& > div > :first-child': { breakAfter: 'avoid' },
            minWidth: useDenseColumns ? 0 : undefined,
            maxWidth: useDenseColumns ? '100%' : undefined,
            boxSizing: 'border-box',
            transition: transition.fast,
        } as const;

        // The shelf packs like a thread but isn't one: it just lists the
        // workspace's source tables, which every thread grows out of.
        if (entry.isShelf) {
            return <SourceTableShelf
                key={entry.key}
                inputTables={inputTables}
                workspaceFiles={workspaceFiles}
                highlightedTableIds={globalHighlightedTableIds}
                // Selected on the shelf: only a table the canvas actually shows (directly or as a chart's
                // data). An open file, app or report keeps its own row selected; the table it came from is
                // only a context highlight.
                focusedTableId={canvasOwnedByTurn || !['table', 'chart'].includes(focusedId?.type || '') ? undefined : focusedTableId}
                sx={{ ...entrySx, breakInside: 'avoid' }} />;
        }

        // A part always names the part that continues it, even right below: parts stay apart, each its own piece.
        const continuesIn = entry.continuesIn;
        return <SingleThreadGroupView
            key={entry.key}
            thread={entry.thread!}
            threadLabel={entry.threadLabel}
            threadName={entry.threadName}
            threadSummary={entry.threadSummary}
            threadLines={entry.threadLines}
            threadOutputs={entry.threadOutputs}
            animateToggle={entry.toggleKey === toggledThreadKey}
            containsFocus={entry.containsFocus}
            historyCollapsed={entry.historyCollapsed}
            onToggleHistory={() => {
                setThreadExpansion(previous => ({ ...previous, [entry.toggleKey!]: !!entry.historyCollapsed }));
                markThreadToggled(entry.toggleKey!);
            }}
            layoutKey={entryLayoutKey(entry)}
            blockStarts={entry.blockStarts}
            segment={entry.segment}
            continuesIn={continuesIn?.label}
            onContinue={continuesIn && (() => goToThreadPart(continuesIn))}
            chartElements={chartElements}
            highlightedNodeIds={highlightedNodeIds}
            sx={entrySx} />;
    };

    // Let content fill available width; column count driven by container size
    const panelWidth = '100%';

    useLayoutEffect(() => {
        const shelf = threadScrollRef.current?.querySelector<HTMLElement>('[data-thread-shelf]');
        if (!shelf && measuredShelfHeight !== undefined) setMeasuredShelfHeight(undefined);
        if (shelf && shelf.offsetHeight > 0) {
            const height = Math.ceil(shelf.offsetHeight / 24) * 24;
            if (height !== measuredShelfHeight) setMeasuredShelfHeight(height);
        }
        // While a run streams, entry heights stay frozen between discrete layout events, so growing
        // content extends its thread in place instead of moving threads between columns. Otherwise
        // the threads are re-measured and re-packed, so a thread that grew during the run takes its
        // real height once the run ends.
        const layoutSignature = [containerWidth, fittableColumns, workPending, runActive, ...allThreadEntries.map(entryLayoutKey)].join('|');
        const relayout = layoutSignature !== layoutSignatureRef.current || !runActive;
        layoutSignatureRef.current = layoutSignature;
        const entryHeightUpdates: Record<string, number> = {};
        for (const element of threadScrollRef.current?.querySelectorAll<HTMLElement>('[data-thread-entry]') || []) {
            const key = element.dataset.threadEntry!;
            // Check the cheap skip first: reading offsetHeight forces a layout.
            if ((!relayout && key in measuredEntryHeights) || element.offsetHeight <= 0) continue;
            const style = getComputedStyle(element);
            const height = Math.ceil((element.offsetHeight + parseFloat(style.marginTop || '0') + parseFloat(style.marginBottom || '0')) / 24) * 24;
            if (measuredEntryHeights[key] !== height) entryHeightUpdates[key] = height;
        }
        if (Object.keys(entryHeightUpdates).length) setMeasuredEntryHeights(previous => ({ ...previous, ...entryHeightUpdates }));
        const blockUpdates: Record<string, { ids: string[]; height: number }> = {};
        for (const element of threadScrollRef.current?.querySelectorAll<HTMLElement>('[data-thread-nodes]') || []) {
            const ids = (element.dataset.threadNodes || '').split(' ').filter(Boolean);
            const key = element.dataset.threadFlowBlock;
            if (!key || !ids.length) continue;
            const known = measuredFlowBlocks[key];
            if (known && !relayout) continue;
            if (element.offsetHeight <= 0) continue;
            if (!known || (Math.abs(known.height - element.offsetHeight) >= 12 || known.ids.join() !== ids.join())) {
                blockUpdates[key] = { ids, height: element.offsetHeight };
            }
        }
        if (Object.keys(blockUpdates).length) setMeasuredFlowBlocks(previous => ({ ...previous, ...blockUpdates }));
    });

    // The packer needs the visible height, but only the panel's own area may change it. The composer below
    // grows and shrinks the thread area on a click (opening a long reply), and a scrollbar appearing can nudge
    // it by a pixel; following the thread viewport directly would re-pack the columns on those, moving threads
    // between columns while the user scrolls. The outer wrapper keeps its height in both cases, so observe it
    // and read the viewport from there.
    useEffect(() => {
        const panel = outerRef.current;
        if (!panel) return;
        const measure = () => {
            const height = threadScrollRef.current?.clientHeight ?? 0;
            if (height > 0) setThreadPanelHeight(height);
        };
        const resize = new ResizeObserver(measure);
        resize.observe(panel);
        measure();
        return () => resize.disconnect();
    }, [hasContent]);

    const entryHeights = allThreadEntries.map(entry => {
        if (entry.isShelf) return Math.ceil(shelfHeight);
        const measured = measuredEntryHeights[entryLayoutKey(entry)];
        if (measured !== undefined) return measured;
        if (entry.historyCollapsed) return THREAD_HEADER_HEIGHT + (entry.threadOutputs?.length ? THREAD_DECK_HEIGHT
            : Math.min(3, entry.threadLines?.length ?? 0) * 20 + 22);
        const ids = (entry.segmentNodeIds ?? entry.thread!.nodeIds).flatMap(id => [id, ...threadGraph.membersOf(id)]);
        const chartCount = ids.reduce((sum, id) => {
            const tableId = tableById.has(id) ? id : threadGraph.nodes.get(id)?.tableId;
            return sum + chartElements.filter(chart => chart.tableId === tableId).length;
        }, 0);
        return Math.ceil(estimateThreadHeight(ids.filter(id => threadGraph.isItem(id)).length,
            ids.filter(id => threadGraph.isMessage(id)).length, chartCount));
    });
    const entrySegments = computeThreadColumnLayout(entryHeights, fittableColumns, threadPanelHeight)
        .map(indices => indices.map(index => allThreadEntries[index]));

    let view = hasContent ? (
        <Box ref={threadScrollRef} onScroll={updateThreadScrollFade}
            onPointerDown={() => { threadPointerAtRef.current = performance.now(); }}
            onWheel={() => { userScrollAtRef.current = performance.now(); }}
            onTouchMove={() => { userScrollAtRef.current = performance.now(); }}
            sx={{ 
            overflowY: 'auto',
            overflowX: 'hidden',
            position: 'relative',
            direction: 'ltr',
            height: 'calc(100% - 16px)',
            width: panelWidth,
            // A slim overlay thumb instead of the native bar, which beside the canvas read as a second border.
            ...hiddenScrollbarSx,
        }}>
            <Box data-thread-column-flow sx={{
                display: 'grid',
                gridTemplateColumns: `repeat(${fittableColumns}, minmax(0, 1fr))`,
                alignItems: 'start',
                width: useDenseColumns ? '100%' : fittableColumns * threadTokens.thread.cardWidth
                    + (fittableColumns - 1) * columnGap + panelInset,
                maxWidth: '100%',
                boxSizing: 'border-box',
                // Centered mode centers the BLOCK, not the columns inside it, and
                // floors it at the composer's width so a single thread lines up
                // with the chat box below instead of drifting to the middle.
                ...(centered && !useDenseColumns ? {
                    maxWidth: '100%',
                    mx: 'auto',
                } : {}),
                gap: `${columnGap}px`,
                py: useDenseColumns ? 0.5 : 1,
                // Bottom padding leaves room so the scroll handler can position
                // the focused element above the chatbox even when it expands.
                mb: '180px',
                pl: centered && !useDenseColumns ? 0 : `${panelInset}px`,
                pr: 0,
            }}>
                {entrySegments.map((entries, index) => <Box key={index}
                    data-thread-segment={index} data-thread-column={index} sx={{ minWidth: 0 }}>
                    <OpenedChatContext.Provider value={openedChat}>
                        {entries.map(entry => renderThreadEntry(entry))}
                    </OpenedChatContext.Provider>
                </Box>)}
            </Box>
        </Box>
    ) : (
        // A session can open before any data exists (the agent loads it), so
        // say so rather than leaving the panel blank.
        <Box sx={{
            direction: 'ltr',
            boxSizing: 'border-box',
            px: 2,
            width: panelWidth,
            height: '100%',
            display: 'flex',
            alignItems: 'center',
            justifyContent: 'center',
            textAlign: 'center',
        }}>
            {workPending ? (
                <Box sx={{ display: 'flex', alignItems: 'center', gap: 1 }}>
                    <CircularProgress size={12} thickness={5} sx={{ color: theme.palette.primary.main }} />
                    <Typography variant="body2" sx={{ fontSize: textVar.xs, color: 'text.secondary' }}>
                        {t(workflowStarting ? 'dataThread.startingWorkflow' : 'dataThread.startingRun')}
                    </Typography>
                </Box>
            ) : (
                <Box sx={{ display: 'flex', alignItems: emptyStarter ? 'flex-start' : 'center', gap: 1.5, maxWidth: emptyStarter ? 680 : 560, textAlign: 'left' }}>
                    <Box
                        component="img"
                        src={dfLogo}
                        alt=""
                        aria-hidden="true"
                        sx={{ width: 32, height: 30, opacity: 0.82, flexShrink: 0 }}
                    />
                    <Box sx={{ minWidth: 0 }}>
                        <Typography sx={{ fontSize: textVar.sm, lineHeight: 1.4, fontWeight: weight(600), color: 'text.primary' }}>
                            {t('dataThread.emptySessionTitle')}
                        </Typography>
                        <Typography variant="body2" sx={{ mt: 0.25, fontSize: textVar.xs, lineHeight: 1.5, color: 'text.secondary' }}>
                            {t('dataThread.emptySession')}
                        </Typography>
                        {emptyStarter}
                    </Box>
                </Box>
            )}
        </Box>
    );

    return (
        <Box
            ref={outerRef}
            className="data-thread"
            onDragOver={handleDragOver}
            onDragLeave={handleDragLeave}
            onDrop={handleDrop}
            sx={{
                ...sx,
                position: 'relative',
                display: 'flex',
                flexDirection: 'column',
                ...(isDragOver && {
                    outline: '2px dashed',
                    outlineColor: 'primary.main',
                    outlineOffset: -2,
                    backgroundColor: 'action.hover',
                }),
            }}
        >
            <Box ref={containerRef}
                sx={{
                    overflow: 'hidden', 
                    position: 'relative',
                    direction: 'rtl', 
                    display: 'block', 
                    flex: 1,
                    minHeight: 0,
                }}>
                <ToolActivitySelectionContext.Provider value={activitySelection}>{view}</ToolActivitySelectionContext.Provider>
                <ScrollFadeEdge visible={moreThreadContentAbove} edge="top" />
                <ScrollFadeEdge visible={moreThreadContentBelow} />
                {hasContent && <OverlayScrollbar scrollRef={threadScrollRef} resetKey={allThreadEntries.length} />}
            </Box>
            <SimpleChartRecBox />
        </Box>
    );
}

