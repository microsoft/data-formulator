// Copyright (c) Microsoft Corporation.
// Licensed under the MIT License.

import React, { FC, useState, useCallback, useRef, useEffect } from 'react';
import { savedThemeFromResult, upsertSavedTheme } from '../app/savedThemes';
import { clearAppDraftLines, updateAppDraftLines } from '../app/appDraft';
import { DRAFT_ARTIFACT_TOOLS } from './ArtifactDraft';

import {
    Box,
    IconButton,
    Tooltip,
    Typography,
    useTheme,
    TextField,
    CircularProgress,
    Card,
    LinearProgress,
    Chip,
    Collapse,
    Popper,
    Paper,
    Menu,
    MenuList,
    MenuItem,
    ClickAwayListener,
    ButtonBase,
    Button,
} from '@mui/material';

import { useDispatch, useSelector, useStore } from 'react-redux';
import { inferFieldSemantics } from '../app/semanticInference';
import { listWorkspaceTables } from '../app/workspaceTables';
import { canvasBehindMessage, DataFormulatorState, dfActions, dfSelectors, type FocusedId, explanationContent, fetchCodeExpl, fetchColumnStats, generateFreshChart, generateStarterQuestions, GeneratedReport } from '../app/dfSlice';
import { AppDispatch } from '../app/store';
import { resolveRecommendedChart, getUrls, translateBackend } from '../app/utils';
import { authoredFieldSemantics } from '../app/fieldSemantics';
import { streamRequest, apiRequest } from '../app/apiClient';
import { pastedTextFile } from '../app/pastedText';
import { FileDropOverlay, useFileDrop } from '../components/FileDrop';
import { getErrorMessage } from '../app/errorCodes';
import { Chart, ClarificationResponse, ComputationInputSource, DictTable, DraftNode, FieldItem, createDictTable, computeInsightKey, TextTurn, TerminalExecution, ToolCall, createConversationRootId, ProgressStep, PlanItem, ThreadReference } from "../components/ComponentType";
import { normalizeClarifyEvent, formatClarificationResponses } from '../app/clarification';
import { parseDataOperation } from '../dataOperations/models';
import { buildDictTableFromWorkspace } from '../app/tableThunks';
import { rankMentionTables } from './mentionOptions';
import { isCodeCall } from '../app/toolCalls';
import { activityCallsOf, draftWork, type ActivityCall } from './ConversationWorkLog';
import { toAnalystTableRef } from '../app/tableResolution';

import { alpha } from '@mui/material/styles';
import { frameColor, inputFocusShadow, lineColor } from '../app/look';

import { WorkflowIcon, WritingPencil } from '../components/FunComponents';
import { FileTypeIcon, ReportIcon } from '../icons';
import ArrowUpwardRoundedIcon from '@mui/icons-material/ArrowUpwardRounded';
import ArrowForwardRoundedIcon from '@mui/icons-material/ArrowForwardRounded';
import AttachFileIcon from '@mui/icons-material/AttachFile';
import { notifyWorkspaceFilesChanged, type WorkspaceFile } from '../app/workspaceService';
import TipsAndUpdatesIcon from '@mui/icons-material/TipsAndUpdates';
import TipsAndUpdatesOutlinedIcon from '@mui/icons-material/TipsAndUpdatesOutlined';
import BoltIcon from '@mui/icons-material/Bolt';
import CloseIcon from '@mui/icons-material/Close';
import EditOutlinedIcon from '@mui/icons-material/EditOutlined';
import StopIcon from '@mui/icons-material/Stop';
import QueryStatsIcon from '@mui/icons-material/QueryStats';

import InsertDriveFileOutlinedIcon from '@mui/icons-material/InsertDriveFileOutlined';
import { borderColor, transition, conversationWidth, ambientShadow, cardRadius, hoverLift, ink, weight } from '../app/tokens';
import { Theme } from '@mui/material/styles';
import { useTranslation } from 'react-i18next';
import { applySessionDeletion, type DeletionPlan } from '../app/sessionDeletion';
import { agentSessionState, applySessionUpdate, type SessionUpdate } from '../app/sessionFiles';
import { referencedAskEnd, resolveConversationParentNodeId, resolveDerivedTriggerTableId, resolveRunParentNodeId, shouldAutoFocusGeneratedChart } from '../app/agentInteractionPolicy';
import { ThreadReferenceIcon } from '../components/ThreadReferenceIcon';
import { BackgroundTasksPill, StopAgentDialog } from '../components/BackgroundTasks';
import { checkInAgent, isTaskStart, refreshBackgroundTasks, startRecord, stopBackgroundTasks, taskUpdateRequest, taskWakeRequest,
    useBackgroundTasks, useTaskWakeUps, type SeenTask } from '../app/backgroundTasks';
import { ClarificationPanel, ExplanationPanel, ToolActivityPanel, FailedDraftPanel } from './AgentPausePanel';
import { CARD_WIDTH } from './threadLayout';
import { iconVar, textVar } from '../app/layout';
import { formatAnalystToolProgress } from './analystToolProgress';
import { TerminalApprovalDialog, TerminalProposal } from '../components/TerminalApprovalDialog';
import { ToolsAccessButton } from '../components/ToolsAccess';
import { onTurnResumeRequest } from '../app/accounts';
import { SignInFormCard } from '../components/SignInFormCard';
import { MCP_CALL_TOOL, McpApprovalDialog, McpDecision, McpProposal, mcpCallArgs, mcpCallRecord } from '../components/McpServers';
import { VIEW_TOOL, viewCallRecord, viewItemName, type ViewRequest, type ViewResult } from './agentView';
const AgentViewHost = React.lazy(() => import('./AgentViewHost'));
import { selectChatWorkflow, WorkflowProgress, WORKFLOW_AUTHORING_PROMPT } from './WorkflowPanel';
import { formArtifactFromEvent, requestAutoSubmit, sourceArtifactFromEvent } from '../app/setupForms';
import { requestAutoConnect } from '../app/setupFiles';
import { threadChatNodeIds, threadOfNode } from '../app/threadGraph';
import { handleApiError } from '../app/errorHandler';

// Approx footprint of the leading lightning-bolt IconButton (size small,
// p:0.5 + 16px icon). Used to cap a starter chip so a single chip fits
// within one thread-column width alongside the toggle icon.
const STARTER_ICON_WIDTH = 28;

// Seed prompt used when the user invokes "report" mode (or a report hand-off)
// without typing an explicit instruction. The unified analyst loads its
// `report` skill and emits `write_report` within a normal explore run.
const REPORT_SEED_PROMPT = 'Write a report summarizing the exploration.';
// The quick-action menu's icons share one slot, so their labels line up; they take the menu's icon size (1.2em, see theme).
const menuIconSlotSx = { display: 'flex', alignItems: 'center', justifyContent: 'center', width: '1.4em', mr: '0.6em', flexShrink: 0 } as const;

// A starter-question chip that only shows a tooltip when its label is
// truncated (i.e. the text is too long to fit within the capped width).
const StarterChip: FC<{ label: string; onClick: () => void; sx: any }> = ({ label, onClick, sx }) => {
    const labelRef = useRef<HTMLSpanElement | null>(null);
    const [isClipped, setIsClipped] = useState(false);
    const checkClipped = () => {
        // The MUI `.MuiChip-label` element (parent of our span) is the one that
        // applies overflow:hidden + ellipsis, so measure that container.
        const el = labelRef.current?.parentElement;
        if (el) setIsClipped(el.scrollWidth > el.clientWidth);
    };
    return (
        <Tooltip title={isClipped ? label : ''} placement="top" enterDelay={400}>
            <Chip
                size="small"
                clickable
                label={<span ref={labelRef}>{label}</span>}
                onClick={onClick}
                onMouseEnter={checkClipped}
                sx={sx}
            />
        </Tooltip>
    );
};

/** "N new · Show latest": results the run produced after the user took over the focus. */
const ShowLatestLink: FC<{ count: number; onShow: () => void }> = ({ count, onShow }) => {
    const { t } = useTranslation();
    return <ButtonBase onClick={onShow} sx={{ fontSize: textVar.xs, color: 'primary.main', borderRadius: 1, px: 0.5,
        '&:hover': { textDecoration: 'underline' } }}>
        {t('chartRec.showLatest', { count, defaultValue: count === 1 ? '1 new result · Show latest' : '{{count}} new results · Show latest' })}
    </ButtonBase>;
};

/** Live status: elapsed time is shown after this long, and a model that has not started writing after
 * STILL_WAITING_SECONDS is reported as still being waited on. */
const SHOW_ELAPSED_SECONDS = 10;

/** A turn the user answered by replying in the chat. A pending sign-in card records that it was left unused. */
const answeredInChat = (turn: TextTurn): { id: string } & Partial<TextTurn> =>
    turn.form?.kind === 'signin' && turn.form.signin.status === 'pending'
        ? { id: turn.id, answered: true, form: { ...turn.form, signin: { ...turn.form.signin, status: 'replied' } } }
        : { id: turn.id, answered: true };
const STILL_WAITING_SECONDS = 30;
/** Stream events that show something of their own, so the live status gives way to them. */
/** How often the streaming answer re-renders (ms): smooth, without re-parsing markdown on every token. */
const ANSWER_FLUSH_MS = 80;
const CLEARS_LIVE_STATUS = new Set(['tool_start', 'action', 'result', 'text_delta', 'completion', 'interact', 'clarify',
    'explain', 'agent_action', 'terminal_started', 'mcp_started', 'data_operation_result', 'source_shown']);
/** What the agent is writing, by the tool whose call is streaming (fast reads keep "deciding"). */
const WRITING_STATUS: Record<string, string> = {
    visualize: 'designingChart', execute_python_script: 'writingCode', edit_file: 'writingEdit', create_file: 'writingFile',
    create_data: 'preparingData', update_data: 'preparingData', write_app: 'writingApp', write_html_app: 'writingApp', write_map: 'writingMap',
    write_report: 'writingReport', propose_workflow: 'draftingWorkflow', propose_data_operation: 'preparingLoad', load_datasets: 'preparingLoad',
    long_response: 'writingAnswer', run_terminal: 'writingCommand',
};

/** How long a result the run brought into view stays there before the next one replaces it. */
const FOLLOW_MIN_VIEW_MS = 4000;

const AgentWorkingOverlay: FC<{ message?: string; theme: Theme; onCancel?: () => void; color?: 'primary' | 'warning'; sx?: Record<string, any>;
    latest?: { count: number; onShow: () => void }; checkIn?: { onCheckIn: () => void; sent: boolean } }> = ({ message, theme, onCancel, color = 'primary', sx, latest, checkIn }) => {
    const { t } = useTranslation();
    // `message` is the running plan: steps joined by the STEP_SEP control char
    // ('\x1E'), which renders invisibly and would otherwise collapse every step
    // into one run-on blob. This overlay is a compact status, so show only the
    // latest (active) step rather than the whole accumulated trace.
    const latestStep = (message ?? '')
        .split('\x1E')
        .map(s => s.trim())
        .filter(Boolean)
        .pop();
    const latestMessage = latestStep || t('dataThread.thinking');
    const progressColor = color === 'warning' ? theme.palette.warning.main : theme.palette.primary.main;
    return (
        <Box sx={{
            position: 'absolute',
            top: 0, left: 0, right: 0, bottom: 0,
            // Opaque paper, not a tint: "paused" is carried by the muted text
            // and progress bar, so darkening the fill only makes it look dirty.
            backgroundColor: theme.palette.background.paper,
            display: 'flex',
            flexDirection: 'column',
            alignItems: 'center',
            justifyContent: 'center',
            gap: 0.5,
            zIndex: 2,
            borderRadius: 'inherit',
            px: 2,
            overflow: 'hidden',
            ...sx,
        }}>
            <Box sx={{ display: 'flex', flexDirection: 'row', alignItems: 'center', gap: 0.75 }}>
                <WritingPencil size={12} />
                <Typography variant="body2" color="text.secondary" sx={{ fontWeight: weight(500), fontSize: textVar.xs, lineHeight: 1.4 }}>
                    {t('chartRec.agentWorking')}
                </Typography>
            </Box>
            {onCancel && (
                <Tooltip title={t('dataLoading.stopTooltip', { defaultValue: 'Stop' })} placement="top">
                    <IconButton
                        size="small"
                        onClick={onCancel}
                        sx={{
                            position: 'absolute', bottom: 8, right: 8,
                            width: 24, height: 24, p: 0,
                            bgcolor: alpha(theme.palette.error.main, 0.08),
                            color: 'error.main',
                            border: `1px solid ${alpha(theme.palette.error.main, 0.2)}`,
                            '&:hover': {
                                bgcolor: alpha(theme.palette.error.main, 0.16),
                                color: 'error.dark',
                                borderColor: alpha(theme.palette.error.main, 0.35),
                            },
                        }}
                    >
                        <StopIcon sx={{ fontSize: iconVar.sm }} />
                    </IconButton>
                </Tooltip>
            )}
            {checkIn && (
                <Tooltip title={t('backgroundTasks.checkInHint')} placement="top">
                    <span style={{ position: 'absolute', bottom: 8, right: 38 }}>
                        <Button size="small" variant="text" disabled={checkIn.sent} onClick={checkIn.onCheckIn}
                            sx={{ minWidth: 0, height: 24, px: 1, fontSize: textVar.xxs, textTransform: 'none', color: 'text.secondary' }}>
                            {checkIn.sent ? t('backgroundTasks.checkInSent') : t('backgroundTasks.checkIn')}
                        </Button>
                    </span>
                </Tooltip>
            )}
            <Typography variant="body2" sx={{
                color: 'text.disabled',
                fontSize: textVar.xs,
                textAlign: 'center',
                display: '-webkit-box',
                WebkitLineClamp: 3,
                WebkitBoxOrient: 'vertical',
                overflow: 'hidden',
                lineHeight: 1.45,
                wordBreak: 'break-word',
            }}>
                {latestMessage}
            </Typography>
            {latest && latest.count > 0 && <ShowLatestLink count={latest.count} onShow={latest.onShow} />}
            <LinearProgress sx={{
                position: 'absolute', bottom: 0, left: 0, right: 0, height: 2, borderRadius: '0 0 8px 8px',
                backgroundColor: alpha(progressColor, 0.08),
                '& .MuiLinearProgress-bar': { backgroundColor: alpha(progressColor, 0.4) },
            }} />
        </Box>
    );
};

export const SimpleChartRecBox: FC<{ onInputFocus?: () => void }> = function ({ onInputFocus }) {

    const tables = useSelector(dfSelectors.getAllTables);
    const threadGraph = useSelector(dfSelectors.getThreadGraph);
    const inputTables = useSelector((state: DataFormulatorState) => state.inputTables);
    const externalReferences = useSelector((state: DataFormulatorState) => state.externalTableReferences);
    const focusedId = useSelector((state: DataFormulatorState) => state.focusedId);
    // The connected-source reference in focus: picked on the shelf, or a thread node that points at one.
    const focusedExternalReferenceId = useSelector((state: DataFormulatorState) => {
        const focus = state.focusedId;
        const referenceId = focus?.type === 'external-table' ? focus.referenceId
            : focus?.type === 'reference' ? state.loadedTableNodes.find(node => node.id === focus.referenceId && node.external)?.tableId
            : undefined;
        return referenceId && state.externalTableReferences.some(reference => reference.id === referenceId) ? referenceId : undefined;
    });
    const hasFocusedExternalReference = !!focusedExternalReferenceId;
    const charts = useSelector(dfSelectors.getAllCharts);
    const starterQuestions = useSelector((state: DataFormulatorState) => state.starterQuestions);
    const starterQuestionsStatus = useSelector((state: DataFormulatorState) => state.starterQuestionsStatus);    const conceptShelfItems = useSelector((state: DataFormulatorState) => state.conceptShelfItems);
    const config = useSelector((state: DataFormulatorState) => state.config);
    const activeModel = useSelector(dfSelectors.getActiveModel);
    const workspaceReadOnly = useSelector((state: DataFormulatorState) => state.activeWorkspace?.readOnly === true);
    const draftNodes = useSelector((state: DataFormulatorState) => state.draftNodes);
    // Text turns (clarify / explain / delegate) — design-docs/41. The focused
    // one (if any) drives the overlay panel above the chat.
    const textTurns = useSelector((state: DataFormulatorState) => state.textTurns);
    // A focused running or paused workflow shows its pending interaction above the input.
    const chatWorkflow = useSelector(selectChatWorkflow);
    const exampleFollowUps = useSelector((state: DataFormulatorState) => state.exampleFollowUps);
    const currentStore = useStore();

    const theme = useTheme();
    const { t } = useTranslation();
    const dispatch = useDispatch<AppDispatch>();

    const [chatPrompt, setChatPrompt] = useState("");
    const [quickActionAnchor, setQuickActionAnchor] = useState<HTMLElement | null>(null);
    const [chatInputFocused, setChatInputFocused] = useState(false);
    // ── Clarification accumulated answers ────────────────────────────
    // When the agent asks one or more clarification questions, clicking an
    // option does NOT submit immediately and does NOT mutate the chat box.
    // We just track the selections here. The agent is invoked when the LAST
    // question is answered via clicks, OR when the user explicitly hits
    // Send / Enter (at which point the selections are formatted into a
    // "Selected answers: ..." prefix and prepended to the typed message).
    const [clarifyAnswers, setClarifyAnswers] = useState<Record<number, ClarificationResponse>>({});
    const [isChatFormulating, setIsChatFormulating] = useState(false);
    // An example session's follow-up suggestions are offered until the user asks anything.
    useEffect(() => {
        if (isChatFormulating && exampleFollowUps) dispatch(dfActions.setExampleFollowUps(undefined));
    }, [isChatFormulating, exampleFollowUps, dispatch]);
    const [pendingTerminal, setPendingTerminal] = useState<{
        proposal: TerminalProposal;
        trajectory: any[];
        completedStepCount: number;
        actionId: string;
        parentNodeId: string;
        lastCreatedTableId: string | null;
        sourceTableIds: string[];
    } | null>(null);
    // Items the agent asked to view, being drawn; the run resumes with their pictures.
    const [pendingView, setPendingView] = useState<{
        request: ViewRequest;
        label: string;
        trajectory: any[];
        completedStepCount: number;
        actionId: string;
        parentNodeId: string;
        lastCreatedTableId: string | null;
        sourceTableIds: string[];
    } | null>(null);
    // Looking at what it made pauses the run's stream while the browser draws it, but the run is still working:
    // the chat box stays held (and Stop at hand) until it goes on.
    const agentWorking = isChatFormulating || !!pendingView;
    // An MCP tool call waiting for the user's approval; deciding resumes the run.
    const [pendingMcp, setPendingMcp] = useState<{
        proposal: McpProposal;
        trajectory: any[];
        completedStepCount: number;
        actionId: string;
        parentNodeId: string;
        lastCreatedTableId: string | null;
        sourceTableIds: string[];
    } | null>(null);
    // Whether the getting-started starter questions are collapsed (click the
    // lightning bolt to expand/collapse).
    const [starterCollapsed, setStarterCollapsed] = useState(false);
    const [mentionedTableIds, setMentionedTableIds] = useState<string[]>([]);
    const [mentionDropdownOpen, setMentionDropdownOpen] = useState(false);    const [mentionHighlightIdx, setMentionHighlightIdx] = useState(0);
    const [attachedImages, setAttachedImages] = useState<{ url: string; scratchPath: string }[]>([]);
    const [attachmentUploads, setAttachmentUploads] = useState(0);
    // Non-image attachments are uploaded to the workspace scratch/ folder (raw
    // bytes preserved) so the agent can read them with execute_python_script
    // (pandas) or hand off to data loading — instead of inlining text (which
    // breaks on binary/Excel and large files). `scratchPath` is the returned
    // `scratch/<name>_<hash>.<ext>`.
    const [attachedFiles, setAttachedFiles] = useState<{ name: string; scratchPath: string }[]>([]);
    // Short explanations reopen above the composer. Long explanations own the
    // visualization canvas so they do not crowd the conversation input.
    // The run's answer while the model is still writing it; the closing message replaces it when the run ends.
    const [streamingAnswer, setStreamingAnswer] = useState<string | null>(null);
    const streamingAnswerDismissRef = useRef<() => void>(() => setStreamingAnswer(null));
    const [viewingToolActivity, setViewingToolActivity] = useState<{ nodeId: string;
        execution: ActivityCall } | null>(null);
    const fileInputRef = useRef<HTMLInputElement | null>(null);
    const agentAbortRef = useRef<AbortController | null>(null);
    // The running request's id, which the background tasks it starts carry.
    const agentActionIdRef = useRef<string | null>(null);
    // The chart the user was on when the current run started — provenance for a
    // clarify/explain TextTurn emitted mid/end of the run (design-docs/41).
    const runSourceChartIdRef = useRef<string | null>(null);
    // The chart, app or map this run last brought into view: its closing answer shows it (TextTurn.canvasTarget).
    const runShownRef = useRef<NonNullable<TextTurn['canvasTarget']> | null>(null);
    // Authored thread edge, chained (design-docs/42): the LAST thread node this
    // run created — starts as the node the user asked from (a table, or the turn
    // being answered), then advances to each turn/table as it's emitted. Every
    // new node's parentNodeId = this ref, so one run reads as a
    // linear chain (table → clarify → table → explain). Set once at run start,
    // advanced at each emit — never re-derived at render.
    const runLastNodeRef = useRef<string | null>(null);
    // What each message was sent with, by its node, so retrying a stopped or failed run resends it
    // after the chat box has been cleared for the next message.
    const sentAttachmentsRef = useRef(new Map<string, { images: string[]; files: { name: string; scratchPath: string }[] }>());
    // Guards a focused clarify turn from double-submitting once auto-answered.
    const textTurnSubmittedRef = useRef<string | null>(null);
    // Follow-along focus during a run: until the user steers (clicks, types, or scrolls the
    // canvas after sending), each new result is focused; afterwards their focus is left alone
    // and new results are counted for a "Show latest" link.
    const userSteeredRef = useRef(false);
    const lastFollowFocusAtRef = useRef(0);
    const pendingFollowRef = useRef<FocusedId>(undefined);
    const followTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
    const [unseenResults, setUnseenResults] = useState<{ count: number; target?: FocusedId }>({ count: 0 });
    // Most recently focused CHART, so a pause's "Close (switch focus)" can hand
    // focus back to whatever chart the user was last looking at.
    const lastChartFocusRef = useRef<string | null>(null);
    useEffect(() => {
        if (!isChatFormulating) return;
        const steer = (event: Event) => {
            // Scrolling only counts as reading inside the canvas, not while watching the thread.
            if (event.type === 'wheel' && !(event.target as Element | null)?.closest?.('[data-canvas-pane]')) return;
            userSteeredRef.current = true;
        };
        document.addEventListener('pointerdown', steer, true);
        document.addEventListener('keydown', steer, true);
        document.addEventListener('wheel', steer, { capture: true, passive: true });
        return () => {
            document.removeEventListener('pointerdown', steer, true);
            document.removeEventListener('keydown', steer, true);
            document.removeEventListener('wheel', steer, { capture: true });
        };
    }, [isChatFormulating]);
    useEffect(() => () => { if (followTimerRef.current) clearTimeout(followTimerRef.current); }, []);

    /** Focus a new result if the user hasn't steered this run; otherwise count it for "Show latest". */
    const followFocus = (target: NonNullable<FocusedId>): boolean => {
        if (target.type === 'chart' || target.type === 'file') runShownRef.current = target;
        // A report the run writes takes over the view; its answer belongs to it.
        else if (target.type === 'report') runShownRef.current = null;
        // Reports, apps and maps get a tab, unseen until visited, including any a burst skips past.
        dispatch(dfActions.noteCanvasResult(target));
        if (!shouldAutoFocusGeneratedChart(userSteeredRef.current)) {
            setUnseenResults(previous => ({ count: previous.count + 1, target }));
            return false;
        }
        pendingFollowRef.current = target;
        if (followTimerRef.current) return true;
        const apply = () => {
            followTimerRef.current = null;
            const next = pendingFollowRef.current;
            pendingFollowRef.current = undefined;
            if (!next) return;
            if (userSteeredRef.current) {
                setUnseenResults(previous => ({ count: previous.count + 1, target: next }));
                return;
            }
            lastFollowFocusAtRef.current = Date.now();
            dispatch(dfActions.followFocused(next));
        };
        // Each followed result stays in view a moment; a burst lands on its newest.
        const wait = lastFollowFocusAtRef.current + FOLLOW_MIN_VIEW_MS - Date.now();
        if (wait <= 0) apply();
        else followTimerRef.current = setTimeout(apply, wait);
        return true;
    };
    /**
     * Keep the answer the user watched being written in view: focus its message now. The streaming preview
     * shows regardless of the follow rules, so it hands over the same way, even if the user clicked meanwhile
     * or another result was focused a moment ago; a result still waiting to be focused gives way to it.
     */
    const showWrittenAnswer = (target: NonNullable<FocusedId>) => {
        if (followTimerRef.current) { clearTimeout(followTimerRef.current); followTimerRef.current = null; }
        pendingFollowRef.current = undefined;
        lastFollowFocusAtRef.current = Date.now();
        dispatch(dfActions.followFocused(target));
    };
    const showLatestResult = () => {
        const target = unseenResults.target;
        userSteeredRef.current = false;
        setUnseenResults({ count: 0 });
        lastFollowFocusAtRef.current = Date.now();
        if (target) {
            dispatch(dfActions.setFocused(target));
            if (target.type === 'report') dispatch(dfActions.setViewMode('report'));
        }
    };

    // Stale draft detection is handled by loadState in dfSlice (marks running/clarifying drafts as interrupted)

    const inputCardRef = useRef<HTMLDivElement>(null);
    // The input box, once it is on the page: what the follow-ups callout points at.
    const [followUpsAnchor, setFollowUpsAnchor] = useState<HTMLDivElement | null>(null);
    useEffect(() => { setFollowUpsAnchor(exampleFollowUps ? inputCardRef.current : null); }, [exampleFollowUps]);
    // The hint steps aside once the user works elsewhere (the report, the thread): it folds into a
    // small chip by the input, and opens again from the chip or the input.
    const followUpsRef = useRef<HTMLDivElement>(null);
    const [followUpsFolded, setFollowUpsFolded] = useState(false);
    useEffect(() => { setFollowUpsFolded(false); }, [exampleFollowUps]);
    useEffect(() => {
        if (!exampleFollowUps) return;
        const onPointerDown = (event: PointerEvent) => {
            const target = event.target as Node | null;
            if (!target) return;
            if (followUpsRef.current?.contains(target)) return;
            setFollowUpsFolded(!inputCardRef.current?.contains(target));
        };
        document.addEventListener('pointerdown', onPointerDown, true);
        return () => document.removeEventListener('pointerdown', onPointerDown, true);
    }, [exampleFollowUps]);
    // Ref to the chat textarea so getting-started starter prompts can seed
    // the input and immediately focus it for editing.
    const chatInputRef = useRef<HTMLTextAreaElement | null>(null);

    const seedChatPrompt = useCallback((text: string) => {
        setChatPrompt(text);
        requestAnimationFrame(() => chatInputRef.current?.focus());
    }, []);

    const generatedReports = useSelector((state: DataFormulatorState) => state.generatedReports);
    const loadedTableNodes = useSelector((state: DataFormulatorState) => state.loadedTableNodes);
    const fileNodes = useSelector((state: DataFormulatorState) => state.fileNodes);
    const focusedReference = focusedId?.type === 'reference'
        ? [...loadedTableNodes, ...fileNodes].find(node => node.id === focusedId.referenceId)
        : undefined;
    const analystChatPending = useSelector((state: DataFormulatorState) => state.analystChatPending);
    // Set while a queued request the app sends on the user's behalf is being submitted (see the prompt turn's `auto`).
    // What the app sends on its own (not typed) marks the message it becomes: its kind, and the tasks it is about.
    const autoPromptRef = useRef<Pick<TextTurn, 'auto' | 'taskIds'> | undefined>(undefined);

    const focusedTableId = useCallback(() => {
        if (!focusedId) return undefined;
        if (focusedId.type === 'conversation') return focusedId.tableId;
        if (focusedId.type === 'table') return focusedId.tableId;
        // A reference to a connected source points at no stored table.
        if (focusedId.type === 'reference') return focusedReference?.kind === 'loaded-table' && !focusedReference.external ? focusedReference.tableId : undefined;
        if (focusedId.type === 'chart') {
            const chart = charts.find(c => c.id === focusedId.chartId);
            return chart?.tableRef;
        }
        if (focusedId.type === 'report') {
            const report = generatedReports.find(r => r.id === focusedId.reportId);
            return report?.triggerTableId;
        }
        if (focusedId.type === 'draft') {
            const draft = draftNodes.find(item => item.id === focusedId.draftId);
            return threadGraph.tableOf(draft?.parentNodeId);
        }
        // A focused text turn is non-canvas-owning (design-docs/41): resolve to
        // its source chart's table, else its thread-parent table — so the input
        // box, send, and exploreFromChat all work while it's focused.
        if (focusedId.type === 'text') {
            const turn = textTurns.find(tt => tt.id === focusedId.textId);
            if (!turn) return undefined;
            if (turn.sourceChartId) {
                const c = charts.find(ch => ch.id === turn.sourceChartId);
                if (c) return c.tableRef;
            }
            return threadGraph.tableOf(turn.id);
        }
        return undefined;
    }, [focusedId, charts, generatedReports, textTurns, tables, draftNodes, focusedReference, threadGraph])();

    // A run's own record and its steering messages belong to the run; a finished run's record is followed like any reply.
    const canContinueTurn = useCallback((turnId: string) => !textTurns.some(turn => turn.id === turnId && (turn.workflowMessage
        || (turn.workflow && ['running', 'paused'].includes(turn.workflow.status)))), [textTurns]);
    // Asking about an earlier result (one something already follows) adds the request at the end of its
    // thread, with the result as a reference on the message, instead of branching a new thread there.
    const askReference = React.useMemo((): { reference: ThreadReference; itemId: string; endId: string } | undefined => {
        const derived = (tableId: string | undefined) => !!tableId && !!tables.find(table => table.id === tableId)?.derive;
        let itemId: string | undefined;
        let reference: ThreadReference | undefined;
        if (focusedId?.type === 'chart') {
            const chart = charts.find(item => item.id === focusedId.chartId);
            if (!chart || !derived(chart.tableRef)) return undefined;
            itemId = chart.tableRef;
            reference = { kind: 'chart', id: chart.id, label: chart.title || chart.chartType };
        } else if (focusedId?.type === 'table' && derived(focusedId.tableId)) {
            itemId = focusedId.tableId;
            reference = { kind: 'table', id: itemId, label: tables.find(table => table.id === itemId)?.displayId || itemId };
        } else if (focusedId?.type === 'reference' && focusedReference) {
            itemId = threadGraph.continuationOf(focusedReference.id);
            reference = focusedReference.kind === 'file'
                ? { kind: 'file', id: focusedReference.id, label: focusedReference.displayName || focusedReference.path }
                : { kind: 'table', id: focusedReference.tableId, label: tables.find(table => table.id === focusedReference.tableId)?.displayId || focusedReference.tableId };
        } else if (focusedId?.type === 'file') {
            const file = fileNodes.find(node => node.path === focusedId.fileName);
            if (!file) return undefined;
            itemId = threadGraph.continuationOf(file.id);
            reference = { kind: 'file', id: file.id, label: file.displayName || file.path };
        } else if (focusedId?.type === 'report') {
            const report = generatedReports.find(item => item.id === focusedId.reportId);
            if (!report?.parentNodeId) return undefined;
            itemId = threadGraph.continuationOf(report.id);
            reference = { kind: 'report', id: report.id, label: report.title || t('report.untitled') };
        }
        if (!itemId || !reference || resolveConversationParentNodeId(undefined, itemId, threadGraph, canContinueTurn)) return undefined;
        const endId = referencedAskEnd(itemId, threadGraph, canContinueTurn);
        return endId ? { reference, itemId, endId } : undefined;
    }, [focusedId, charts, tables, focusedReference, fileNodes, generatedReports, threadGraph, canContinueTurn, t]);
    // The user can drop the reference from the message; the request still goes to the end of the thread.
    const [droppedReference, setDroppedReference] = useState<string>();
    const shownReference = askReference && droppedReference !== `${askReference.reference.kind}:${askReference.reference.id}`
        ? askReference.reference : undefined;

    // Remember the last chart the user focused so a pause "Close" can restore it.
    useEffect(() => {
        if (focusedId?.type === 'chart') lastChartFocusRef.current = focusedId.chartId;
    }, [focusedId]);

    // What the canvas resolves a focused text turn to — the nearest artifact
    // above it. Reused by "Close" so the panel and the canvas never disagree.
    const canvasTarget = useSelector(dfSelectors.selectCanvasTarget);
    const [submittedPanelFocus, setSubmittedPanelFocus] = useState<typeof canvasTarget>(undefined);
    const focusCanvasAfterReply = useCallback(() => {
        dispatch(dfActions.setFocused(canvasTarget));
        setSubmittedPanelFocus(canvasTarget);
    }, [canvasTarget, dispatch]);

    const currentTable = tables.find(t => t.id === focusedTableId);

    // Default primary tables: source tables the focused table uses (or the focused source table itself)
    const defaultPrimaryTableIds = React.useMemo(() => {
        if (!currentTable) return [];
        if (currentTable.derive) {
            // Derived table: all its source inputs that are root tables
            return (currentTable.derive.source as string[]).filter(id => inputTables.some(t => t.id === id));
        }
        // Source table: just this table
        return inputTables.some(t => t.id === currentTable.id) ? [currentTable.id] : [];
    }, [currentTable, inputTables]);

    // Combined primary table IDs: defaults + user @-mentioned (deduplicated; any loaded table)
    const primaryTableIds = React.useMemo(() => {
        const ids = new Set(defaultPrimaryTableIds);
        for (const id of mentionedTableIds) {
            if (tables.some(t => t.id === id)) ids.add(id);
        }
        return [...ids];
    }, [defaultPrimaryTableIds, mentionedTableIds, tables]);
    // The tables shown as chips: only those the user added, beyond the ones in view.
    const mentionedChipIds = primaryTableIds.filter(id => !defaultPrimaryTableIds.includes(id));

    // Extract the filter text from after the last @ in the prompt
    const mentionFilter = React.useMemo(() => {
        if (!mentionDropdownOpen) return "";
        const lastAt = chatPrompt.lastIndexOf('@');
        if (lastAt < 0) return "";
        return chatPrompt.slice(lastAt + 1).toLowerCase();
    }, [chatPrompt, mentionDropdownOpen]);

    // The @ menu: every loaded table, ranked by where the user is (see mentionOptions.ts).
    // Tables already in context stay listed but can't be added twice.
    const mentionCandidates = React.useMemo(() => mentionDropdownOpen
        ? rankMentionTables(tables, focusedTableId, [...primaryTableIds, ...(focusedTableId ? [focusedTableId] : [])], mentionFilter)
        : [], [mentionDropdownOpen, tables, focusedTableId, primaryTableIds, mentionFilter]);
    const mentionAvailableTables = React.useMemo(
        () => mentionCandidates.filter(candidate => !candidate.inContext), [mentionCandidates]);

    // Reset highlight index when filter changes
    React.useEffect(() => {
        setMentionHighlightIdx(0);
    }, [mentionFilter]);

    // ── Starter-questions generation trigger ─────────────────────────
    // Questions are stored per root table (each table has its own, plus an
    // optional cross-table question). When a root table is focused and it has
    // no fresh questions for the current table set, generate them lazily. The
    // signature (all root table ids) refreshes questions when tables change;
    // the 500ms debounce collapses batch loads into a single call.
    const rootTableSignature = React.useMemo(
        () => JSON.stringify({
            tables: inputTables.map(table => [table.id, table.snapshot.capturedAt]),
            references: externalReferences.map(reference => [reference.id, reference.capturedAt, reference.summary, reference.queryIntent]),
        }),
        [inputTables, externalReferences]
    );
    const sessionLoading = useSelector((state: DataFormulatorState) => state.sessionLoading);
    const focusedRootTableId = (focusedTableId && inputTables.some(t => t.id === focusedTableId))
        ? focusedTableId
        : focusedExternalReferenceId;
    React.useEffect(() => {
        // While a session opens, its tables and focus still change; ask once, for what it opens on.
        if (!focusedRootTableId || workspaceReadOnly || sessionLoading) return;
        const entry = starterQuestions[focusedRootTableId];
        if (entry && entry.signature === rootTableSignature) return;        // already fresh
        if (starterQuestionsStatus[focusedRootTableId] === 'loading') return; // in flight
        const timer = setTimeout(() => {
            dispatch(generateStarterQuestions({
                tableId: focusedRootTableId,
                signature: rootTableSignature,
                tableIds: inputTables.map(table => table.id),
            }));
        }, 500);
        return () => clearTimeout(timer);
    }, [focusedRootTableId, rootTableSignature, inputTables, starterQuestions, starterQuestionsStatus, workspaceReadOnly, sessionLoading, dispatch]);


    // Helper: confirm selection of a mention (table only)
    const confirmMention = (optionId: string) => {
        const tbl = tables.find(t => t.id === optionId);
        const tableName = tbl?.displayId || optionId;
        setMentionedTableIds(prev => [...prev, optionId]);
        setChatPrompt(prev => {
            const lastAt = prev.lastIndexOf('@');
            if (lastAt < 0) return prev + `@${tableName} `;
            return prev.slice(0, lastAt) + `@${tableName} `;
        });
        setMentionDropdownOpen(false);
        setMentionHighlightIdx(0);
    };

    // Reset @-mentions when focused table changes (keep images — user removes manually)
    React.useEffect(() => {
        setMentionedTableIds([]);
        setMentionDropdownOpen(false);
        setMentionHighlightIdx(0);
    }, [focusedTableId]);

    const handleAttachFiles = React.useCallback((fileList: FileList | File[] | null) => {
        if (!fileList) return;
        const files = Array.from(fileList);
        if (!files.length) return;
        setAttachmentUploads(count => count + files.length);
        files.forEach(async file => {
            try {
                const imageUrl = file.type.startsWith('image/')
                    ? await new Promise<string>((resolve, reject) => {
                        const reader = new FileReader();
                        reader.onload = () => resolve(reader.result as string);
                        reader.onerror = () => reject(reader.error);
                        reader.readAsDataURL(file);
                    })
                    : undefined;
                const formData = new FormData();
                formData.append('file', file);
                const { data } = await apiRequest(getUrls().SCRATCH_UPLOAD_URL, { method: 'POST', body: formData });
                const scratchPath = data?.path;
                if (!scratchPath) throw new Error('Upload returned no scratch path');
                if (imageUrl) {
                    setAttachedImages(prev => [...prev, { url: imageUrl, scratchPath }]);
                } else {
                    setAttachedFiles(prev => [...prev, { name: file.name, scratchPath }]);
                }
            } catch (err) {
                console.error('Scratch upload failed:', err);
                dispatch(dfActions.addMessages({
                    timestamp: Date.now(), type: 'error',
                    component: 'data-agent',
                    value: t('chartRec.attachUploadFailed', { name: file.name, defaultValue: `Failed to attach ${file.name}` }),
                }));
            } finally {
                setAttachmentUploads(count => count - 1);
            }
        });
    }, [dispatch, t]);

    // Paste handler: capture pasted files — images AND other files (CSV, Excel,
    // etc.) — so the chat box accepts the same attachments as the "+" button,
    // not just images. A large text paste is attached as a document too (see
    // pastedText.ts); shorter text falls through to the textarea as normal.
    const pasteCount = React.useRef(0);
    const handlePaste = React.useCallback((e: React.ClipboardEvent) => {
        const items = e.clipboardData?.items;
        if (!items) return;
        const files: File[] = [];
        for (let i = 0; i < items.length; i++) {
            if (items[i].kind === 'file') {
                const f = items[i].getAsFile();
                if (f) files.push(f);
            }
        }
        if (files.length === 0) {
            const pasted = pastedTextFile(e.clipboardData.getData('text/plain'), pasteCount.current + 1);
            if (pasted) {
                pasteCount.current += 1;
                files.push(pasted);
            }
        }
        if (files.length === 0) return;
        e.preventDefault();
        handleAttachFiles(files);
    }, [handleAttachFiles]);

    // Files dropped on the chat box attach like the "+" button and paste; refused while a reply runs, as the button is.
    const { active: fileDragActive, handlers: fileDropHandlers } = useFileDrop({
        enabled: !workspaceReadOnly && !agentWorking,
        onFiles: handleAttachFiles,
    });

    // A run belongs to the focused thread when it continues an item on the focused node's
    // chain (a table, an app, a report…), or, with no item there, when it shares its start.
    const focusNodeId = useSelector(dfSelectors.getFocusNodeId);
    const draftBelongsToFocusedThread = (draft: typeof draftNodes[number]) => {
        const focusedChain = threadGraph.ancestors(focusNodeId, { includeSelf: true });
        const item = threadGraph.nearestItem(draft.parentNodeId);
        if (item) return focusedChain.some(id => id === item || threadGraph.membersOf(id).includes(item));
        return !focusedChain.some(id => threadGraph.isItem(id))
            && (!focusNodeId || threadGraph.rootOf(draft.id) === threadGraph.rootOf(focusNodeId));
    };


    const exploreFromChat = useCallback((prompt: string, clarificationContext?: {
        authorWorkflow?: boolean;
        trajectory?: any[];
        completedStepCount?: number;
        actionId?: string;
        lastCreatedTableId?: string | null;
        parentNodeId?: string;
        sourceTableIds?: string[];
        // Earlier results the request is about (shown on the message), and the node a new thread
        // would start from if the agent finds the request is a line of analysis of its own.
        references?: ThreadReference[];
        branchFromNodeId?: string;
        // Re-run a failed step in place: the message is already in the thread at
        // `parentNodeId`, and the new draft replaces the failed one there.
        retry?: boolean;
        terminalResponse?: { request_id: string; decision: 'approve' | 'reject' };
        mcpResponse?: { request_id: string; decision: McpDecision };
        // What the agent asked to view, drawn by the browser (AgentViewHost); resumes the paused run.
        viewResponse?: { request_id: string; results: ViewResult[]; problems?: string[] };
        interactionResponse?: {
            operation_id: string;
            plan_id?: string;
            action?: 'elaborate';
        };
    }, displayPrompt?: string, explicitAttachments?: {
        images: string[];
        files: { name: string; scratchPath: string }[];
    }) => {
        if (attachmentUploads > 0) return;
        const images = explicitAttachments?.images ?? attachedImages.map(image => image.url);
        const files = explicitAttachments?.files ?? attachedFiles;
        const scratchPaths = [
            ...files.map(file => file.scratchPath),
            ...(!explicitAttachments ? attachedImages.map(image => image.scratchPath).filter(Boolean) : []),
        ];
        if (!clarificationContext && prompt.trim() === "" && images.length === 0 && files.length === 0) return;

        // Non-image attachments live in the workspace scratch/ folder; we pass
        // their paths to the agent (see requestBody.scratch_files) rather than
        // inlining their bytes. The prompt/bubble stay clean.
        const agentPrompt = prompt;
        const cleanDisplay = displayPrompt;
        // Names shown as chips on the user's message bubble so the sent message
        // reflects what was attached (files live in scratch/, images inline).
        const attachmentNames = [
            ...files.map(file => file.name),
            ...images.map((_, index) => images.length > 1 ? `image ${index + 1}` : 'image'),
        ];
        // Where each attachment lives in scratch/, so its chip can preview it (images handed over without an
        // upload, e.g. from the landing page, have none).
        const imagePaths = explicitAttachments ? [] : attachedImages.map(image => image.scratchPath);
        const attachmentPaths = Object.fromEntries([
            ...files.map(file => [file.name, file.scratchPath] as const),
            ...images.map((_, index) => [images.length > 1 ? `image ${index + 1}` : 'image', imagePaths[index]] as const),
        ].filter((entry): entry is readonly [string, string] => !!entry[1]));

        // Every input table is in play, with the focused table's own inputs first.
        const priorityIds = currentTable?.derive
            ? (currentTable.derive.source as string[])
            : focusedTableId ? [focusedTableId] : [];
        const inputTableIds = inputTables.map(t => t.id);
        const selectedTableIds = clarificationContext?.sourceTableIds
            ? clarificationContext.sourceTableIds.filter(id => inputTableIds.includes(id))
            : [
                ...priorityIds.filter(id => inputTableIds.includes(id)),
                ...inputTableIds.filter(id => !priorityIds.includes(id)),
            ];

        // A real resume replays a trajectory; answering a clarify WITHOUT a
        // trajectory token is a fresh turn that still threads the conversation.
        const isResume = !!(clarificationContext?.trajectory && clarificationContext.trajectory.length > 0);
        const actionId = clarificationContext?.actionId || `exploreDataFromNL_${String(Date.now())}`;
        // Node ids come from this run segment, not the conversation: a resumed run
        // shares the conversation's `actionId`, and reusing it would overwrite the
        // earlier segment's request, steps and sets (design-docs/58).
        const runKey = clarificationContext?.actionId ? `${actionId}_${String(Date.now())}` : actionId;
        const inputTableById = new Map(inputTables.map(input => [input.id, input]));
        const actionTables = selectedTableIds
            .map(id => inputTableById.get(id))
            .filter((input): input is NonNullable<typeof input> => !!input);
        const runSourceTables = new Map(tables.filter(table => selectedTableIds.includes(table.id))
            .map(table => [table.id, table]));
        const resolveInputSourceTableIds = (sources: ComputationInputSource[]) => {
            const sourceNames = sources
                .filter(source => source.kind === 'data')
                .map(source => source.displayName.replace(/\.[^/.]+$/, ""));
            const nameOf = (table: DictTable) => table.virtual?.tableId || table.id.replace(/\.[^/.]+$/, "");
            // This run's tables first, then any session table: a derived table can be built on too.
            const sessionTables = dfSelectors.getAllTables(currentStore.getState() as DataFormulatorState);
            const matched = new Set<string>();
            return [...runSourceTables.values(), ...sessionTables].filter(table => {
                const name = nameOf(table);
                if (!name || !sourceNames.includes(name) || matched.has(name)) return false;
                matched.add(name);
                return true;
            }).map(table => table.id);
        };

        // A new request starts following again.
        userSteeredRef.current = false;
        lastFollowFocusAtRef.current = 0;
        pendingFollowRef.current = undefined;
        if (followTimerRef.current) { clearTimeout(followTimerRef.current); followTimerRef.current = null; }
        setUnseenResults({ count: 0 });
        runShownRef.current = null;
        // Capture the source chart for any TextTurn this run emits — its CANVAS
        // anchor (focusing the turn keeps this chart on the canvas, design-docs/41).
        // Fall back to the last-focused chart ONLY when it belongs to the asked-
        // from table; otherwise an unrelated chart from a prior run would hijack
        // the turn's canvas anchor and yank focus onto that chart's (result)
        // table instead of leaving the user on the table they asked from.
        runSourceChartIdRef.current = (() => {
            if (focusedId?.type === 'chart') return focusedId.chartId;
            const lc = lastChartFocusRef.current;
            if (lc) {
                const lastChart = charts.find(c => c.id === lc);
                if (lastChart && lastChart.tableRef === focusedTableId) return lc;
            }
            return null;
        })();
        // Conversation follows an existing thread artifact by default. A
        // merely-focused source table is workspace context, not a thread yet.
        const focusedConversationNodeId = (() => {
            // The chat continues its thread as it stands now (not as it was when opened); a run that
            // ended it failed or stopped is replaced, so the message follows the request it left.
            if (focusedId?.type === 'conversation') {
                const end = focusNodeId || focusedId.tableId;
                return draftNodes.find(draft => draft.id === end)?.parentNodeId ?? end;
            }
            if (focusedId?.type === 'text') return focusedId.textId;
            if (focusedId?.type === 'chart') {
                return charts.find(chart => chart.id === focusedId.chartId)?.tableRef ?? null;
            }
            // An artifact (a table reference, or an app or file open on the
            // canvas) continues the conversation it hangs off.
            if (focusedId?.type === 'reference') {
                return focusedReference ? threadGraph.continuationOf(focusedReference.id) : undefined;
            }
            if (focusedId?.type === 'file') {
                const file = fileNodes.find(node => node.path === focusedId.fileName);
                return file ? threadGraph.continuationOf(file.id) ?? null : null;
            }
            if (focusedId?.type === 'table') {
                return tables.find(table => table.id === focusedId.tableId)?.derive
                    ? focusedId.tableId
                    : null;
            }
            if (focusedId?.type === 'report') {
                const report = generatedReports.find(item => item.id === focusedId.reportId);
                return (report?.parentNodeId ? threadGraph.continuationOf(report.id) : report?.triggerTableId) || null;
            }
            if (focusedId?.type === 'draft') {
                return draftNodes.find(item => item.id === focusedId.draftId)?.parentNodeId || null;
            }
            return null;
        })();
        const requestedParentNode = resolveRunParentNodeId(
            clarificationContext?.parentNodeId,
            focusedConversationNodeId,
            createConversationRootId(),
        );
        // A message a stopped or failed run left unanswered stays in the thread: the next one sent from
        // the same place follows it rather than branching beside it (a new thread), and takes the place
        // of the stopped run's retry.
        const failedDraftIds = (nodeId: string) => threadGraph.childrenOf(nodeId)
            .filter(node => node.kind === 'draft'
                && ['error', 'interrupted'].includes(draftNodes.find(draft => draft.id === node.id)?.derive.status || ''))
            .map(node => node.id);
        const isUnanswered = (nodeId: string) => {
            const turn = textTurns.find(item => item.id === nodeId);
            if (!turn?.prompt || turn.workflowMessage) return false;
            return threadGraph.childrenOf(nodeId).length === failedDraftIds(nodeId).length;
        };
        const continuesStopped = !clarificationContext?.terminalResponse && !clarificationContext?.mcpResponse && !clarificationContext?.viewResponse
            && !clarificationContext?.retry && !isResume;
        const stoppedMessage = continuesStopped
            ? threadGraph.childrenOf(requestedParentNode).filter(node => isUnanswered(node.id))
                .sort((left, right) => right.createdAt - left.createdAt)[0]?.id
            : undefined;
        const askedFromNode = stoppedMessage ?? requestedParentNode;
        // The new message continues a stopped run (the agent keeps what it did); the thread marks the stop before it.
        const stoppedDraft = continuesStopped ? draftNodes.find(draft => draft.derive.status === 'interrupted'
            && failedDraftIds(askedFromNode).includes(draft.id)) : undefined;
        let continuationParent = askedFromNode;
        // Keep the last unfinished batch when the follow-up replaces its retry marker.
        if (stoppedDraft) {
            const work = draftWork(stoppedDraft);
            if (work.toolCalls?.length || work.progressSteps?.some(step => step.kind === 'tool')) {
                continuationParent = `textTurn_${runKey}_stopped`;
                dispatch(dfActions.addTextTurn({ ...work, id: continuationParent, displayId: continuationParent,
                    kind: 'text', textKind: 'explain', content: '', parentNodeId: askedFromNode,
                    actionId: stoppedDraft.actionId, createdAt: stoppedDraft.createdAt ?? Date.now() }));
            }
        }
        if (continuesStopped) failedDraftIds(askedFromNode).forEach(draftId => dispatch(dfActions.removeDraftNode(draftId)));
        runLastNodeRef.current = askedFromNode;
        // The TABLE the pending draft anchors to (drafts are table-keyed): the
        // asked-from node resolved to its thread table, so the "working…" banner
        // shows where the finalized turn/table will land.
        const askedFromTable = threadGraph.tableOf(askedFromNode) ?? null;

        setIsChatFormulating(true);

        const externalReferences = (currentStore.getState() as DataFormulatorState).externalTableReferences || [];
        const externalReferenceId = (() => {
            const exists = (id: string | undefined) => externalReferences.some(reference => reference.id === id);
            if (focusedId?.type === 'external-table' || focusedExternalReferenceId) return focusedExternalReferenceId;
            const startId = clarificationContext?.parentNodeId
                || (focusedId?.type === 'draft' ? focusedId.draftId : askedFromNode);
            for (const nodeId of threadGraph.ancestors(startId, { includeSelf: true })) {
                const turn = textTurns.find(item => item.id === nodeId);
                const table = tables.find(item => item.id === nodeId);
                const draft = draftNodes.find(item => item.id === nodeId);
                const referenceId = turn?.externalReferenceId || table?.derive?.trigger.externalReferenceId
                    || draft?.derive.trigger.externalReferenceId
                    || loadedTableNodes.find(node => node.id === nodeId && node.external)?.tableId;
                if (exists(referenceId)) return referenceId;
            }
            return undefined;
        })();
        const requestBody: any = {
            conversation_id: actionId,
            input_tables: actionTables.map(toAnalystTableRef),
            external_references: externalReferences,
            // The session state the agent's session layer is built from (design-docs/61).
            session_state: agentSessionState(currentStore.getState() as DataFormulatorState, focusedId),
            // The user's time zone, so the agent knows their date and time (the server's clock supplies the time).
            timezone: Intl.DateTimeFormat().resolvedOptions().timeZone,
            ...(images.length > 0 ? { attached_images: images } : {}),
            ...(scratchPaths.length > 0 ? { scratch_files: scratchPaths } : {}),
            model: activeModel,
        };

        // ── Route through the unified AnalystAgent (design-35/36) ──
        // The chart ids a report edit may embed (session://charts/<id>). The agent reads
        // charts and their data as session files, so no rows or code are sent.
        const streamUrl = getUrls().ANALYST_STREAMING;
        const availableCharts = charts
            .filter(c => c.chartType !== 'Table' && c.chartType !== 'Auto')
            .filter(c => tables.some(t => t.id === c.tableRef))
            .map(c => {
                const tbl = tables.find(t => t.id === c.tableRef);
                const encodings: Record<string, string> = {};
                if (c.encodingMap) {
                    for (const [ch, enc] of Object.entries(c.encodingMap)) {
                        if ((enc as any)?.fieldID) {
                            const field = conceptShelfItems.find(f => f.id === (enc as any).fieldID);
                            if (field) encodings[ch] = field.name;
                        }
                    }
                }
                return {
                    chart_id: c.id,
                    chart_type: c.chartType,
                    encodings,
                    table_ref: tbl?.virtual?.tableId || c.tableRef,
                };
            });
        requestBody.charts = availableCharts;
        if (clarificationContext?.references?.length) requestBody.references = clarificationContext.references;

        if (isResume) {
            // Resume: just send the assembled prompt as user_question. The
            // backend appends it to the trajectory as a normal user message.
            // No special clarification payload needed.
            requestBody.trajectory = clarificationContext!.trajectory;
            requestBody.user_question = agentPrompt;
            requestBody.completed_step_count = clarificationContext!.completedStepCount || 0;
            if (clarificationContext!.interactionResponse) {
                requestBody.interaction_response = clarificationContext!.interactionResponse;
            }
            if (clarificationContext!.terminalResponse) {
                requestBody.terminal_response = clarificationContext!.terminalResponse;
            }
            if (clarificationContext!.mcpResponse) {
                requestBody.mcp_response = clarificationContext!.mcpResponse;
            }
            if (clarificationContext!.viewResponse) {
                requestBody.view_response = clarificationContext!.viewResponse;
            }
        } else {
            requestBody.user_question = agentPrompt;
        }

        const messageBody = JSON.stringify(requestBody);

        const controller = new AbortController();
        agentAbortRef.current = controller;
        agentActionIdRef.current = actionId;
        const pendingLoadId = `agent-load-${runKey}`;
        const clearPendingLoad = () => dispatch(dfActions.finishTableLoad(pendingLoadId));
        controller.signal.addEventListener('abort', clearPendingLoad, { once: true });
        let timedOut = false;
        const runTimeoutMs = config.formulateTimeoutSeconds * 6 * 1000;
        let timeoutId = setTimeout(() => { timedOut = true; controller.abort(); }, runTimeoutMs);
        // Waiting on background tasks is not the run stalling: the clock pauses for a wait (up to its
        // 30-minute ceiling) and starts over after it.
        const restartRunTimer = (ms = runTimeoutMs) => {
            clearTimeout(timeoutId);
            timeoutId = setTimeout(() => { timedOut = true; controller.abort(); }, ms);
        };

        let allResults: any[] = [];
        let createdTables: DictTable[] = [];
        let createdCharts: Chart[] = [];
        let allNewConcepts: FieldItem[] = [];
        let isCompleted = false;
        let lastCreatedTableId: string | null = clarificationContext?.lastCreatedTableId ?? null;

        // ── DraftNode tracking ──
        let currentDraftId: string | null = null;
        // The message is in the thread and its run's node offers a retry, so the chat box is left for the next one.
        const clearSentMessage = () => {
            if (!promptTurnId) return;
            setChatPrompt('');
            setAttachedImages([]);
            setAttachedFiles([]);
        };
        // A failed run takes the focus, whatever the user is looking at, so its retry is at hand.
        const failDraft = (draftId: string) => {
            dispatch(dfActions.updateDeriveStatus({ nodeId: draftId, status: 'error' }));
            dispatch(dfActions.setFocused({ type: 'draft', draftId }));
            clearSentMessage();
        };
        const createNextDraft = (parentNodeId: string, parentTableId: string) => {
            const draftId = `draft-${runKey}-${Date.now()}`;
            dispatch(dfActions.createDraftNode({
                id: draftId,
                displayId: draftId,
                parentNodeId,
                parentTableId,
                source: selectedTableIds,
                interaction: [],
                actionId,
                externalReferenceId,
            }));
            currentDraftId = draftId;
            return draftId;
        };

        // The user's message is its own node, following the node they asked
        // from (design-docs/58). Approving a pending command is not a message,
        // and a retry re-runs a message that is already in the thread.
        let draftParentId = askedFromNode;
        let promptTurnId: string | null = null;
        if (!clarificationContext?.terminalResponse && !clarificationContext?.mcpResponse && !clarificationContext?.viewResponse
            && !clarificationContext?.retry) {
            const promptId = `textTurn_${runKey}_prompt`;
            promptTurnId = promptId;
            const auto = autoPromptRef.current?.auto;
            const autoTaskIds = autoPromptRef.current?.taskIds;
            dispatch(dfActions.addTextTurn({
                kind: 'text', id: promptId, displayId: promptId, textKind: 'explain', content: '',
                prompt: cleanDisplay || agentPrompt,
                ...(stoppedDraft ? { afterStop: true as const } : {}),
                ...(auto ? { auto } : {}),
                ...(autoTaskIds?.length ? { taskIds: autoTaskIds } : {}),
                ...(attachmentNames.length ? { attachments: attachmentNames } : {}),
                ...(Object.keys(attachmentPaths).length ? { attachmentPaths } : {}),
                ...(clarificationContext?.references?.length ? { references: clarificationContext.references } : {}),
                externalReferenceId, parentNodeId: continuationParent, actionId, createdAt: Date.now(),
            }));
            if (images.length || scratchPaths.length) {
                sentAttachmentsRef.current.set(promptId, { images, files: [
                    ...files,
                    ...(!explicitAttachments ? attachedImages.filter(image => image.scratchPath).map(image => ({
                        name: image.scratchPath.split('/').pop() || 'image', scratchPath: image.scratchPath })) : []),
                ] });
            }
            runLastNodeRef.current = promptId;
            draftParentId = promptId;
        }
        createNextDraft(draftParentId, askedFromTable || askedFromNode);

        // Track the last agent display_instruction (from "action" events)
        let lastAgentDisplayInstruction: string | null = null;
        let lastAgentInputTables: string[] = [];
        let lastAgentInputSources: ComputationInputSource[] = [];

        const genTableId = () => {
            let tableSuffix = Number.parseInt((Date.now() - Math.floor(Math.random() * 10000)).toString().slice(-6));
            let tId = `table-${tableSuffix}`;
            while (tables.find(t => t.id === tId) !== undefined || createdTables.some(t => t.id === tId)) {
                tableSuffix += 1;
                tId = `table-${tableSuffix}`;
            }
            return tId;
        };

        // Accumulate thinking phase steps for progressive display
        // Steps are joined with \x1E (Record Separator) to avoid splitting multi-line content
        const STEP_SEP = '\x1E';
        let thinkingSteps: ProgressStep[] = [];
        let pendingThought: string = '';
        let progressCount = 0;
        const pendingToolSteps = new Map<string, ProgressStep>();
        const executionTurnIds = new Map<string, string>();
        const seenToolCalls = new Set<string>();
        const addProgressStep = (label: string, kind: ProgressStep['kind'], status: ProgressStep['status'] = 'completed',
            metadata: Pick<ProgressStep, 'tool' | 'toolCallId' | 'executionId'> = {}) => {
            const step: ProgressStep = { id: `progress-${runKey}-${++progressCount}`, kind, label, status, ...metadata };
            thinkingSteps.push(step);
            return step;
        };
        // The live status while the model works: what it is doing now (deciding, writing a chart, its own
        // narration), with elapsed time once it runs long. Replaced as it changes; never part of the saved steps.
        let liveStatus: { label: string; since: number; waiting: boolean; preparing: boolean } | null = null;
        const liveStatusSteps = (): ProgressStep[] => {
            if (!liveStatus) return [];
            const seconds = Math.floor((Date.now() - liveStatus.since) / 1000);
            if (!liveStatus.label && !(liveStatus.waiting && seconds >= STILL_WAITING_SECONDS)) return [];
            const label = liveStatus.waiting && seconds >= STILL_WAITING_SECONDS
                ? t('dataThread.status.stillWaiting', { seconds })
                : seconds >= SHOW_ELAPSED_SECONDS ? `${liveStatus.label} (${seconds}s)` : liveStatus.label;
            return [{ id: `status-${runKey}`, kind: 'thought', label, status: 'running' }];
        };
        const snapshotProgress = (settled = false): ProgressStep[] => [...thinkingSteps.map(step => ({ ...step,
            status: settled && step.status === 'running' ? step.kind === 'tool' ? 'interrupted' : 'completed' : step.status,
        })), ...(settled ? [] : liveStatusSteps())];
        const publishProgress = (steps = snapshotProgress()) => {
            if (!currentDraftId) return;
            const calls = steps.flatMap(step => {
                const record = step.toolCallId && toolRecords.get(step.toolCallId);
                if (!record || record.turnId) return [];
                return [step.status === 'interrupted' ? { ...record.call, status: 'interrupted' as const } : record.call];
            });
            dispatch(dfActions.updateDraftRunningPlan({ draftId: currentDraftId,
                plan: steps.map(step => step.label).join(STEP_SEP), progressSteps: steps,
                toolCalls: calls.length ? calls : undefined }));
        };
        const persistExecutionProgress = (step: ProgressStep) => {
            const turnId = step.executionId && executionTurnIds.get(step.executionId);
            if (!turnId) return;
            const existing = (currentStore.getState() as DataFormulatorState).textTurns.find(turn => turn.id === turnId);
            const steps = existing?.progressSteps || [];
            dispatch(dfActions.updateTextTurn({ id: turnId, progressSteps: steps.some(item => item.id === step.id)
                ? steps.map(item => item.id === step.id ? { ...step } : item) : [...steps, { ...step }] }));
        };
        /** A call's record joins the message its step settled on; a call cut off by the run's end is interrupted. */
        const attachToolCalls = (turnId: string, steps: ProgressStep[]) => {
            for (const step of steps) {
                const entry = step.kind === 'tool' && step.toolCallId ? toolRecords.get(step.toolCallId) : undefined;
                if (!entry || entry.turnId) continue;
                entry.turnId = turnId;
                if (entry.call.status === 'running' && step.status !== 'running') entry.call = { ...entry.call, status: 'interrupted' };
                dispatch(dfActions.upsertTurnExecution({ turnId, toolCall: entry.call }));
            }
        };
        const setLiveStatus = (label: string, waiting: boolean, restart: boolean, preparing = false) => {
            liveStatus = { label, waiting, preparing, since: restart || !liveStatus ? Date.now() : liveStatus.since };
            publishProgress();
        };
        const clearLiveStatus = () => {
            if (!liveStatus) return;
            liveStatus = null;
            publishProgress();
        };
        const statusTimer = setInterval(() => {
            if (isCompleted || controller.signal.aborted) {
                clearInterval(statusTimer);
                return;
            }
            if (liveStatus && Date.now() - liveStatus.since >= SHOW_ELAPSED_SECONDS * 1000) publishProgress();
        }, 1000);
        const interruptProgress = () => {
            liveStatus = null;
            for (const step of pendingToolSteps.values()) {
                step.status = 'interrupted';
                persistExecutionProgress(step);
            }
            pendingToolSteps.clear();
            thinkingSteps.forEach(step => { if (step.status === 'running') step.status = 'interrupted'; });
            publishProgress();
        };

        // ── Live answer streaming ──
        // The model's final answer arrives as `answer`-channel `text_delta`s while it is written (providers that
        // mark a message as the final answer). It shows in the answer panel straight away, coalesced like reports;
        // `answer_retracted` means a tool call followed after all, so it was a note and the preview goes.
        let answerText = '';
        let answerFlushTimer: ReturnType<typeof setTimeout> | null = null;
        let answerDismissed = false;
        // Whether the preview is on screen now (shown, not retracted or dismissed).
        let answerOnScreen = false;
        const clearStreamingAnswer = () => {
            if (answerFlushTimer) { clearTimeout(answerFlushTimer); answerFlushTimer = null; }
            answerText = '';
            answerOnScreen = false;
            setStreamingAnswer(null);
        };
        const dismissStreamingAnswer = () => {
            answerDismissed = true;
            clearStreamingAnswer();
        };
        streamingAnswerDismissRef.current = dismissStreamingAnswer;

        // ── Live report streaming (AnalystAgent only) ──
        // The unified agent can write a report inside the same run: it emits an
        // `action`(write_report) commitment followed by `text_delta` events on
        // channel "report". We create a GeneratedReport on first signal, switch
        // to the report view, and stream the markdown in — coalescing (90ms
        // flush so Tiptap re-parses ~10×/sec instead of per-token).
        let reportId: string | null = null;
        let accumulatedReportMarkdown = '';
        let reportLastDispatched = '';
        let reportFlushTimer: ReturnType<typeof setTimeout> | null = null;
        // Ids of charts created during THIS run, adopted from the backend's
        // forwarded chart_id. Merged into the report's selectedChartIds so a
        // same-run report can embed them via session://charts/<id>.
        const runCreatedChartIds: string[] = [];
        const reportFlushNow = () => {
            if (reportFlushTimer) { clearTimeout(reportFlushTimer); reportFlushTimer = null; }
            if (!reportId || accumulatedReportMarkdown === reportLastDispatched) return;
            reportLastDispatched = accumulatedReportMarkdown;
            const titleMatch = accumulatedReportMarkdown.match(/^#\s+(.+)$/m);
            dispatch(dfActions.updateGeneratedReportContent({
                id: reportId,
                content: accumulatedReportMarkdown,
                title: titleMatch ? titleMatch[1].trim() : undefined,
            }));
        };
        const reportScheduleFlush = () => {
            if (reportFlushTimer) return;
            reportFlushTimer = setTimeout(() => { reportFlushTimer = null; reportFlushNow(); }, 90);
        };
        const ensureReport = (replaces?: { id?: string; node_id?: string }, serverId?: string) => {
            if (reportId) return reportId;
            // The server names the report (session://reports/<id>) so the run can patch it by that name.
            const newId = serverId || `report-${Date.now()}`;
            // The report this one fixes (`replaces`), deleted once this one is in place.
            const replacedReport = replaces ? (currentStore.getState() as DataFormulatorState).generatedReports
                .find(report => report.id === (replaces.node_id || replaces.id)) : undefined;
            const inProgressReport: GeneratedReport = {
                id: newId,
                content: '',
                selectedChartIds: Array.from(new Set([
                    ...availableCharts.map(c => c.chart_id),
                    ...runCreatedChartIds,
                ])),
                createdAt: Date.now(),
                status: 'generating',
                prompt: agentPrompt,
                parentNodeId: chainHead(),
                triggerTableId: lastCreatedTableId || focusedTableId,
            };
            if (replacedReport) inProgressReport.replaced = { id: replacedReport.id, name: replacedReport.title || replacedReport.id };
            settleStep();
            inProgressReport.parentNodeId = chainHead();
            dispatch(dfActions.saveGeneratedReport(inProgressReport));
            itemProduced(newId);
            if (replacedReport) dispatch(dfActions.deleteGeneratedReport(replacedReport.id));
            followFocus({ type: 'report', reportId: newId });
            reportId = newId;
            return newId;
        };

        let terminalResultReceived = false;
        let mcpResultReceived = false;
        const runningTerminalExecutions = new Map<string, { turnId: string; proposal: TerminalProposal }>();
        // Every tool call's record, by id: code calls sit on their step message from the start; any other
        // call joins the message its progress step settles on (`attachToolCalls`).
        const toolRecords = new Map<string, { turnId?: string; call: ToolCall }>();
        let toolCallCount = 0;

        // ── The run's chain (design-docs/58) ──
        // `runLastNodeRef` is the head of this run's chain. The current step's
        // thinking and tool calls collect on one agent message; an item the run
        // produces follows it and becomes the head; the items one result brings
        // in together form one artifact set. The live draft always follows the head.
        let stepMessageId: string | null = null;
        // The run's plan travels with the run, like a workflow run's card: it sits on the newest
        // agent message (moved there as each step starts) and settles after the message that closes the run.
        let planTurnId: string | null = null;
        let planItems: PlanItem[] | null = null;
        let planTitle: string | undefined;
        const placePlan = (turnId: string) => {
            if (!planItems) return;
            if (!planTurnId) {
                // A run resumed after an interruption plans again: its new plan replaces the
                // unfinished one up the chain, so the thread doesn't show two copies.
                const state = currentStore.getState() as DataFormulatorState;
                const graph = dfSelectors.getThreadGraph(state);
                for (let id: string | undefined = graph.parentOf(turnId); id; id = graph.parentOf(id)) {
                    const earlier = state.textTurns.find(turn => turn.id === id);
                    if (!earlier?.plan?.length) continue;
                    if (earlier.plan.some(item => item.status === 'open')) dispatch(dfActions.updateTextTurn({ id, plan: undefined, planTitle: undefined }));
                    break;
                }
            }
            if (planTurnId && planTurnId !== turnId) dispatch(dfActions.updateTextTurn({ id: planTurnId, plan: undefined, planTitle: undefined }));
            planTurnId = turnId;
            dispatch(dfActions.updateTextTurn({ id: turnId, plan: planItems, planTitle }));
        };
        let stepCount = 0;
        let setCount = 0;
        function chainHead(): string {
            return runLastNodeRef.current || askedFromNode;
        }
        // The run's draft once its first steps have replaced it: a failure after them still takes a node where the
        // run stopped, which shows the error and its retry.
        const failureDraft = () => currentDraftId
            ?? createNextDraft(chainHead(), lastCreatedTableId || askedFromTable || askedFromNode);
        const advanceTo = (nodeId: string) => {
            runLastNodeRef.current = nodeId;
            if (currentDraftId) dispatch(dfActions.moveDraftNode({ draftId: currentDraftId, parentNodeId: nodeId }));
        };
        const ensureStepMessage = (content: string) => {
            if (stepMessageId) return stepMessageId;
            const turnId = `textTurn_${runKey}_step_${++stepCount}`;
            dispatch(dfActions.addTextTurn({
                kind: 'text', id: turnId, displayId: turnId, textKind: 'explain', externalReferenceId, content,
                parentNodeId: chainHead(),
                ...(runSourceChartIdRef.current ? { sourceChartId: runSourceChartIdRef.current } : {}),
                actionId, createdAt: Date.now(),
            }));
            stepMessageId = turnId;
            advanceTo(turnId);
            placePlan(turnId);
            return turnId;
        };
        /** The agent's words beside its tool calls are its thinking; the step's message stays a short label. */
        function flushNarration() {
            const narration = pendingThought.trim();
            pendingThought = '';
            if (narration) addProgressStep(narration, 'thought');
        }
        /** Move the step's finished thinking and tool steps onto its agent message; running steps stay live. */
        function settleStep(content?: string) {
            flushNarration();
            const finished = thinkingSteps.filter(step => step.status !== 'running');
            if (!finished.length && content === undefined && !stepMessageId) return;
            const turnId = ensureStepMessage(content ?? '');
            const existing = (currentStore.getState() as DataFormulatorState).textTurns.find(turn => turn.id === turnId);
            dispatch(dfActions.updateTextTurn({ id: turnId,
                ...(content !== undefined ? { content } : {}),
                progressSteps: [...(existing?.progressSteps || []).filter(step => !finished.some(item => item.id === step.id)), ...finished] }));
            attachToolCalls(turnId, finished);
            thinkingSteps = thinkingSteps.filter(step => step.status === 'running');
            pendingThought = '';
            publishProgress();
        }
        /** Record an item the run just added with `chainHead()` as its parent: it becomes the head. */
        /**
         * Delete a table the agent replaced (with its charts and workspace data). What
         * followed it continues from where it came from; a canvas showing it shows the fix.
         */
        const retireReplacedTable = (tableId: string, replacementChartId: string) => {
            const state = currentStore.getState() as DataFormulatorState;
            const focus = state.focusedId;
            const showing = (focus?.type === 'table' && focus.tableId === tableId)
                || (focus?.type === 'chart' && dfSelectors.getAllCharts(state).some(chart => chart.id === focus.chartId && chart.tableRef === tableId));
            const retiredChartIds = new Set(dfSelectors.getAllCharts(state).filter(chart => chart.tableRef === tableId).map(chart => chart.id));
            dispatch(dfActions.deleteTable(tableId));
            runCreatedChartIds.splice(0, runCreatedChartIds.length, ...runCreatedChartIds.filter(id => !retiredChartIds.has(id)));
            createdTables = createdTables.filter(table => table.id !== tableId);
            createdCharts = createdCharts.filter(chart => chart.tableRef !== tableId);
            runSourceTables.delete(tableId);
            if (showing) dispatch(dfActions.setFocused({ type: 'chart', chartId: replacementChartId }));
        };
        function itemProduced(itemId: string) {
            stepMessageId = null;
            advanceTo(itemId);
        }
        /** Items one result brought in together, each added with `chainHead()` as its parent: one set when there are several. */
        const itemsProducedTogether = (itemIds: string[], label?: string) => {
            if (itemIds.length < 2) {
                if (itemIds[0]) itemProduced(itemIds[0]);
                return;
            }
            const setId = `artifactSet_${runKey}_${++setCount}`;
            dispatch(dfActions.addArtifactSet({ kind: 'artifact-set', id: setId, parentNodeId: chainHead(),
                memberIds: itemIds, ...(label ? { label } : {}), createdAt: Date.now() }));
            itemProduced(setId);
        };
        /**
         * A loaded or virtual table the run produced; with `together`, the caller
         * chains it with the others from the same result. Refreshing one the run
         * already added keeps that item where it is (returns undefined).
         */
        const addLoadedItem = (id: string, tableId: string, external = false, together = false) => {
            if ((currentStore.getState() as DataFormulatorState).loadedTableNodes.some(node => node.id === id)) return undefined;
            settleStep();
            dispatch(dfActions.addLoadedTableNode({ kind: 'loaded-table', id, tableId, ...(external ? { external: true } : {}),
                parentNodeId: chainHead(), createdAt: Date.now() }));
            if (!together) itemProduced(id);
            return id;
        };
        /**
         * A file or app the run wrote or loaded. A file it updated in place keeps its existing place in the thread.
         * With `together`, the caller chains it with the others from the same result; returns the new item's id.
         */
        const addFileItem = (fileName: string, displayName: string, contentHash: string, replaces?: { name?: string },
            together = false): string | undefined => {
            const existing = (currentStore.getState() as DataFormulatorState).fileNodes.find(node => node.path === fileName);
            // An app or map has one current version: one the agent fixed (`replaces`) or updated moves to
            // after the request that changed it, so it sits with the latest work and earlier turns can fold away.
            if (existing && (replaces || /\.(app\.jsx|html?|map\.json)$/i.test(fileName))) {
                settleStep();
                dispatch(dfActions.replaceFileNode({ kind: 'file', id: existing.id, path: fileName, displayName, contentHash,
                    parentNodeId: chainHead(), createdAt: Date.now(),
                    ...(replaces ? { replaced: { id: existing.id, name: replaces.name || existing.displayName || fileName } } : {}) }));
                itemProduced(existing.id);
                return undefined;
            }
            const exists = !!existing;
            if (!exists) settleStep();
            dispatch(dfActions.upsertFileNode({ kind: 'file', id: `file-${fileName}`, path: fileName, displayName, contentHash,
                parentNodeId: chainHead(), createdAt: Date.now() }));
            if (exists) return undefined;
            if (!together) itemProduced(`file-${fileName}`);
            return `file-${fileName}`;
        };
        /** Put a tool call on the step's agent message; a call awaiting approval pauses the run. */
        const addToolCall = (purpose: string, call: { execution?: TerminalExecution; toolCall?: ToolCall }, running: boolean) => {
            const turnId = ensureStepMessage(purpose);
            // A step opened before its first call (e.g. to hold the plan) takes the call's purpose as its label.
            if (purpose && !(currentStore.getState() as DataFormulatorState).textTurns.find(turn => turn.id === turnId)?.content) {
                dispatch(dfActions.updateTextTurn({ id: turnId, content: purpose }));
            }
            dispatch(dfActions.upsertTurnExecution({ turnId, ...call }));
            if (!running && currentDraftId) {
                dispatch(dfActions.removeDraftNode(currentDraftId));
                currentDraftId = null;
            }
            return turnId;
        };
        /** A message that ends the run's current step (an answer, a question, a form). */
        const addClosingMessage = (turn: Omit<TextTurn, 'parentNodeId' | 'createdAt' | 'actionId'>) => {
            // Tool calls already live on their step message; the closing message keeps only the rest.
            const progressSteps = turn.progressSteps?.filter(step => !(step.executionId && executionTurnIds.has(step.executionId)));
            dispatch(dfActions.addTextTurn({ ...turn, progressSteps: progressSteps?.length ? progressSteps : undefined,
                parentNodeId: chainHead(), actionId, createdAt: Date.now() }));
            attachToolCalls(turn.id, progressSteps || []);
            runLastNodeRef.current = turn.id;
            stepMessageId = null;
            // The plan settles after whatever closes the run: an answer, a question, or a form.
            placePlan(turn.id);
            if (currentDraftId) {
                thinkingSteps = [];
                pendingThought = '';
                dispatch(dfActions.removeDraftNode(currentDraftId));
                currentDraftId = null;
            }
            return turn.id;
        };
        const emitClosingTurn = (summary: string, result: any = {}): string | null => {
            if (!summary && !reportId) return null;
            const resumeTraj = result.trajectory || result.content?.trajectory;
            return addClosingMessage({
                kind: 'text',
                id: `textTurn_${runKey}_${String(Date.now())}`,
                externalReferenceId,
                displayId: `textTurn_${runKey}_closing`,
                textKind: 'explain',
                content: summary,
                ...(result.content?.form ? { form: formArtifactFromEvent(result.content.form) } : {}),
                ...(result.content?.presentation === 'long_response' ? { presentation: 'long_response' as const } : {}),
                ...(runSourceChartIdRef.current ? { sourceChartId: runSourceChartIdRef.current } : {}),
                ...(runShownRef.current ? { canvasTarget: runShownRef.current } : {}),
                progressSteps: snapshotProgress(true),
                ...(resumeTraj ? { resume: {
                    trajectory: resumeTraj,
                    completedStepCount: result.completed_step_count || result.content?.completed_step_count || 0,
                } } : {}),
            });
        };
        let reportFinalized = false;
        // A pause (clarify / explain / interact) is a later committed action, so
        // the report written earlier in this run is complete. Settle it here: the
        // resumed run is a new request and would otherwise leave it "composing".
        const settleReportOnPause = () => {
            if (!reportId || reportFinalized) return;
            reportFlushNow();
            dispatch(dfActions.updateGeneratedReportContent({
                id: reportId,
                content: accumulatedReportMarkdown,
                status: accumulatedReportMarkdown.trim() ? 'completed' : 'error',
                title: accumulatedReportMarkdown.match(/^#\s+(.+)$/m)?.[1].trim(),
                triggerTableId: lastCreatedTableId || focusedTableId || undefined,
            }));
            reportFinalized = true;
        };
        const finalizeReport = (status: 'completed' | 'error', summary = '', result: any = {}) => {
            if (!reportId || reportFinalized) return;
            reportFlushNow();
            emitClosingTurn(summary, result);
            dispatch(dfActions.updateGeneratedReportContent({
                id: reportId,
                content: accumulatedReportMarkdown,
                status,
                title: accumulatedReportMarkdown.match(/^#\s+(.+)$/m)?.[1].trim(),
                triggerTableId: lastCreatedTableId || focusedTableId || undefined,
            }));
            reportFinalized = true;
        };
        // ── The app or map being written (design-docs/58) ──
        // While a run writes one, its draft stands for it: the draft owns the canvas (followed like any result) and
        // shows it taking shape, until it lands or the writing stops.
        let writingDraftId: string | null = null;
        const startWriting = (tool: string) => {
            if (!currentDraftId || writingDraftId === currentDraftId) return;
            writingDraftId = currentDraftId;
            dispatch(dfActions.setDraftWriting({ draftId: currentDraftId, writing: { tool, startedAt: Date.now() } }));
            followFocus({ type: 'draft', draftId: currentDraftId });
        };
        const nameWriting = (title: unknown) => {
            if (!writingDraftId || typeof title !== 'string' || !title) return;
            const draftId = writingDraftId;
            const writing = (currentStore.getState() as DataFormulatorState).draftNodes.find(draft => draft.id === draftId)?.derive.writing;
            if (writing && writing.title !== title) dispatch(dfActions.setDraftWriting({ draftId, writing: { ...writing, title } }));
        };
        /** The writing stopped: `landed` is what it became, which whoever was watching the draft now sees. */
        const endWriting = (landed?: NonNullable<FocusedId>) => {
            if (!writingDraftId) return;
            const draftId = writingDraftId;
            writingDraftId = null;
            const focused = (currentStore.getState() as DataFormulatorState).focusedId;
            if (landed && focused?.type === 'draft' && focused.draftId === draftId) dispatch(dfActions.setFocused(landed));
            dispatch(dfActions.setDraftWriting({ draftId }));
            clearAppDraftLines(draftId);
        };
        const processStreamingResult = async (result: any) => {
            if (result.type === 'artifact_draft') {
                if (writingDraftId) updateAppDraftLines(writingDraftId, result);
                nameWriting(result.title);
                return;
            }
            // The writing ends with the next model call or anything else the run shows (what it wrote ends it below).
            const landsArtifact = result.type === 'action' && DRAFT_ARTIFACT_TOOLS.includes(result.action);
            if (!landsArtifact && (result.type === 'action_failed' || CLEARS_LIVE_STATUS.has(result.type)
                || (result.type === 'status' && result.phase === 'thinking'))) endWriting();
            // The agent found the referenced request is a line of analysis of its own: before it has made
            // anything, the request moves to a thread of its own, from the result it was asked about.
            if (result.type === 'placement') {
                const from = clarificationContext?.branchFromNodeId;
                if (result.new_thread && from && promptTurnId && clarificationContext?.references?.length
                    && createdTables.length === 0 && createdCharts.length === 0) {
                    dispatch(dfActions.updateTextTurn({ id: promptTurnId, parentNodeId: from }));
                }
                return;
            }
            if (result.type === 'status') {
                if (result.phase === 'thinking') {
                    // Between steps the row keeps the step just done (the thread spins beside it); "still waiting"
                    // takes over only if the model is slow. Before any step, it says it is thinking.
                    setLiveStatus(thinkingSteps.length ? '' : t('dataThread.thinking'), true, true);
                } else if (result.phase === 'writing') {
                    const key = WRITING_STATUS[result.tool as string];
                    if (key) setLiveStatus(t(`dataThread.status.${key}`), false, true);
                    if (DRAFT_ARTIFACT_TOOLS.includes(result.tool)) startWriting(result.tool);
                    else if (liveStatus) liveStatus.waiting = false;
                } else if (result.phase === 'narrating' && typeof result.text === 'string' && result.text.trim()) {
                    setLiveStatus(result.text.trim(), false, false);
                } else if (result.phase === 'step_finished' || (result.phase === 'preparing'
                    && result.step === 'action' && pendingToolSteps.size)) {
                    // A running tool already has a more specific label than its enclosing action.
                    if (liveStatus?.preparing) clearLiveStatus();
                } else if (result.phase === 'preparing' && typeof result.name === 'string' && result.name) {
                    const key = result.step === 'action' ? WRITING_STATUS[result.name]
                        : result.step === 'indexing' ? 'indexingSource'
                        : result.step === 'querying' ? 'queryingSource' : 'connectingSource';
                    const label = key ? t(`dataThread.status.${key}`, { name: result.name })
                        : formatAnalystToolProgress(result.name, undefined, t);
                    setLiveStatus(label, false, true, true);
                }
                return;
            }
            // An action that failed without ending the run (e.g. a chart whose code or inputs were rejected): the agent
            // reads why and usually tries again, so the user sees the failure rather than a silent retry.
            if (result.type === 'action_failed') {
                for (const step of thinkingSteps) if (step.kind === 'chart' && step.status === 'running') step.status = 'failed';
                addProgressStep(t(result.action === 'visualize' ? 'dataThread.status.chartFailed' : 'dataThread.status.actionFailed',
                    { reason: result.message || '' }), 'warning', 'failed');
                liveStatus = null;
                publishProgress();
                return;
            }
            // What the run shows on its own (a tool step, a chart, a report, the answer) replaces the live status;
            // heartbeats and narration do not.
            const answerDelta = result.type === 'text_delta' && result.channel === 'answer';
            if (!answerDelta && CLEARS_LIVE_STATUS.has(result.type)) clearLiveStatus();
            if (result.type === 'terminal_running' && clarificationContext?.terminalResponse?.decision === 'approve') {
                const execution = textTurns.find(turn => turn.id === clarificationContext.parentNodeId)?.executions
                    ?.find(execution => execution.id === clarificationContext.terminalResponse!.request_id);
                await processStreamingResult({ type: 'tool_start', tool: 'run_terminal', purpose: execution?.purpose,
                    tool_call_id: clarificationContext.terminalResponse.request_id,
                    execution_id: clarificationContext.terminalResponse.request_id });
                return;
            }
            // The agent showed a connected source (`show_source`): a card in the thread that opens the source's
            // catalog browser on the canvas. Nothing to answer, so the run goes on after it.
            if (result.type === 'source_shown') {
                const form = sourceArtifactFromEvent(result.source);
                if (!form) return;
                settleStep();
                const turnId = `textTurn_${runKey}_source_${String(Date.now())}`;
                dispatch(dfActions.addTextTurn({
                    kind: 'text', id: turnId, displayId: turnId, textKind: 'explain', externalReferenceId, content: '',
                    form, answered: true, parentNodeId: chainHead(), actionId, createdAt: Date.now(),
                    ...(runSourceChartIdRef.current ? { sourceChartId: runSourceChartIdRef.current } : {}),
                }));
                itemProduced(turnId);
                return;
            }
            // The agent asked to see what it made: the browser draws it and the run resumes with the pictures.
            // Looking is one of the run's tool calls, not something it says: a tool line on the step, which
            // leaves the thread once the run goes on, as reads and searches do.
            if (result.type === 'interact' && result.view_request) {
                const request = result.view_request as ViewRequest;
                const state = currentStore.getState() as DataFormulatorState;
                const charts = dfSelectors.getAllCharts(state);
                const label = t('dataThread.viewing', { defaultValue: 'Looking at {{items}}',
                    items: request.targets.map(target => viewItemName(target, charts, state.fileNodes)).join(', ') });
                const turnId = addToolCall('', { toolCall: viewCallRecord(request, 'running') }, false);
                const steps = (currentStore.getState() as DataFormulatorState).textTurns.find(turn => turn.id === turnId)?.progressSteps || [];
                dispatch(dfActions.updateTextTurn({ id: turnId, progressSteps: [...steps,
                    { id: `progress-${request.id}`, kind: 'tool', tool: VIEW_TOOL, toolCallId: request.id, label, status: 'running' }] }));
                setPendingView({ request, label, trajectory: result.trajectory, completedStepCount: result.completed_step_count || 0,
                    actionId, parentNodeId: turnId, lastCreatedTableId, sourceTableIds: selectedTableIds });
                return;
            }
            if (result.type === 'mcp_started' || result.type === 'mcp_result' || (result.type === 'interact' && result.mcp_request)) {
                const proposal = (result.mcp_request || result.request) as McpProposal;
                const label = formatAnalystToolProgress(MCP_CALL_TOOL, mcpCallArgs(proposal), t);
                const outcome = result.type === 'mcp_result' ? (result.result || {}) : undefined;
                const finalStatus = outcome?.rejected ? 'rejected' as const : outcome?.error ? 'failed' as const : 'completed' as const;
                if (result.type === 'interact') {
                    const turnId = addToolCall(label, { toolCall: mcpCallRecord(proposal, 'awaiting_approval') }, false);
                    setPendingMcp({ proposal, trajectory: result.trajectory, completedStepCount: result.completed_step_count || 0,
                        actionId, parentNodeId: turnId, lastCreatedTableId, sourceTableIds: selectedTableIds });
                    setChatPrompt('');
                    setAttachedImages([]);
                    setAttachedFiles([]);
                    dispatch(dfActions.setFocused({ type: 'text', textId: turnId }));
                    return;
                }
                // An approved call resumes on the message that proposed it.
                if (clarificationContext?.mcpResponse?.request_id === proposal.id && clarificationContext.parentNodeId) {
                    if (outcome) mcpResultReceived = true;
                    dispatch(dfActions.upsertTurnExecution({ turnId: clarificationContext.parentNodeId,
                        toolCall: mcpCallRecord(proposal, outcome ? finalStatus : 'running', outcome) }));
                    if (!outcome) setLiveStatus(label, false, true);
                    return;
                }
                // A call that ran without asking is one of the run's tool calls.
                if (!outcome) {
                    await processStreamingResult({ type: 'tool_start', tool: MCP_CALL_TOOL, tool_call_id: proposal.id,
                        args: mcpCallArgs(proposal), purpose: proposal.purpose });
                } else {
                    const record = mcpCallRecord(proposal, finalStatus, outcome);
                    await processStreamingResult({ type: 'tool_result', tool: MCP_CALL_TOOL, tool_call_id: proposal.id,
                        status: finalStatus === 'completed' ? 'success' : 'error', error: record.error,
                        record: { args: record.args, output: record.output, error: record.error } });
                }
                return;
            }
            if (result.type === 'terminal_started' || result.type === 'terminal_result' || (result.type === 'interact' && result.terminal_request)) {
                const proposal = (result.terminal_request || result.request) as TerminalProposal;
                const terminalExecution = (status: TerminalExecution['status'], outcome?: Record<string, any>): TerminalExecution => ({
                    id: proposal.id, argv: proposal.argv, cwd: proposal.cwd, purpose: proposal.purpose,
                    dangerouslyDisableSandbox: proposal.dangerouslyDisableSandbox, sandboxDisablingReason: proposal.sandboxDisablingReason,
                    sandboxFilesystem: outcome?.sandboxFilesystem ?? proposal.sandboxFilesystem,
                    ...(proposal.background ? { background: true } : {}),
                    status, ...(outcome ? { result: outcome } : {}),
                });
                // An approved command resumes on the message that proposed it.
                const knownTurnId = executionTurnIds.get(proposal.id)
                    || (clarificationContext?.terminalResponse?.request_id === proposal.id ? clarificationContext.parentNodeId : undefined);
                if (result.type === 'terminal_result') {
                    runningTerminalExecutions.delete(proposal.id);
                    terminalResultReceived = true;
                    const received = result.result || {};
                    // A started background task: listed at once (not at the next idle poll), and its record kept on the
                    // command from the start.
                    if (isTaskStart(received)) void refreshBackgroundTasks();
                    const outcome = isTaskStart(received) ? { ...received, task: startRecord(received) } : received;
                    const failed = !!(outcome.error || outcome.timed_out || (outcome.exit_code != null && outcome.exit_code !== 0));
                    const execution = terminalExecution(outcome.rejected ? 'rejected' : failed ? 'failed' : 'completed', outcome);
                    const turnId = knownTurnId || addToolCall(proposal.purpose, {}, true);
                    executionTurnIds.set(proposal.id, turnId);
                    dispatch(dfActions.upsertTurnExecution({ turnId, execution }));
                    await processStreamingResult({ type: 'tool_result', tool: 'run_terminal',
                        tool_call_id: proposal.id,
                        status: outcome.rejected || failed ? 'error' : 'success',
                        error: outcome.error,
                    });
                    return;
                }
                const running = result.type === 'terminal_started';
                const execution = terminalExecution(running ? 'running' : 'awaiting_approval');
                let turnId: string;
                if (knownTurnId) {
                    turnId = knownTurnId;
                    dispatch(dfActions.upsertTurnExecution({ turnId, execution }));
                } else {
                    turnId = addToolCall(proposal.purpose, { execution }, running);
                }
                executionTurnIds.set(proposal.id, turnId);
                if (running) {
                    runningTerminalExecutions.set(proposal.id, { turnId, proposal });
                    await processStreamingResult({ type: 'tool_start', tool: 'run_terminal', purpose: proposal.purpose,
                        tool_call_id: proposal.id, execution_id: proposal.id });
                }
                if (result.type === 'interact') {
                    setPendingTerminal({ proposal, trajectory: result.trajectory,
                        completedStepCount: result.completed_step_count || 0, actionId,
                        parentNodeId: turnId, lastCreatedTableId, sourceTableIds: selectedTableIds });
                    setChatPrompt('');
                    setAttachedImages([]);
                    setAttachedFiles([]);
                    dispatch(dfActions.setFocused({ type: 'text', textId: turnId }));
                }
                return;
            }
            // Interactive forms: the session panel and sign-in cards. Connections, MCP servers and workflows are
            // setup files instead (design-docs/82).
            if (result.type === "interact" && result.form) {
                const turnId = addClosingMessage({
                    kind: 'text',
                    id: `textTurn_${runKey}_${String(Date.now())}`,
                    externalReferenceId,
                    displayId: `textTurn_${runKey}_form`,
                    textKind: 'explain',
                    content: String(result.form.response || result.form.title || ''),
                    form: formArtifactFromEvent(result.form),
                    // A sign-in resumes the paused run once the user answers on the card (design-docs/72).
                    ...(result.form.kind === 'signin' && Array.isArray(result.trajectory) && result.trajectory.length ? {
                        resume: { trajectory: result.trajectory, completedStepCount: result.completed_step_count || 0 },
                    } : {}),
                    ...(runSourceChartIdRef.current ? { sourceChartId: runSourceChartIdRef.current } : {}),
                    progressSteps: snapshotProgress(true),
                });
                if (result.form.auto_submit === true) requestAutoSubmit(turnId);
                // An open form stays in view until it is resolved.
                dispatch(dfActions.setFocused({ type: 'text', textId: turnId }));
                setIsChatFormulating(false);
                agentAbortRef.current = null;
                clearTimeout(timeoutId);
                clearInterval(statusTimer);
                setChatPrompt("");
                setAttachedImages([]);
                setAttachedFiles([]);
                isCompleted = true;
                return;
            }
            // ── interact: the unified agent's clarify/explain pause ──
            // Alias to the legacy clarify path (same questions[] shape + the
            // backend now stamps trajectory/completed_step_count for resume).
            if (result.type === "interact") {
                result = { ...result, type: "clarify" };
            }

            if (result.type === "data_operation_result") {
                const operation = parseDataOperation(result.operation);
                // Only the turn that proposed this operation owns it; loads the agent runs
                // mid-run continue from the run's latest output instead.
                const proposalTurn = (currentStore.getState() as DataFormulatorState).textTurns.find(turn =>
                    turn.id === askedFromNode
                    && (turn.dataOperation?.id === operation.id || turn.resume?.operationId === operation.id));
                if (proposalTurn) {
                    dispatch(dfActions.updateTextTurn({
                        id: proposalTurn.id,
                        dataOperation: operation,
                    }));
                }
                if (operation.status === 'loaded' || operation.status === 'partially_loaded') {
                    // The items one operation brings in are produced together: one artifact set when there
                    // are several. A reference that a loaded table was queried from is that table's source,
                    // not an item of its own; it stays on the shelf and the table names it.
                    const storedReferences = (operation.resultReferences || []).map(reference => {
                        dispatch(dfActions.upsertExternalTableReference(reference));
                        return (currentStore.getState() as DataFormulatorState).externalTableReferences.find(item =>
                            item.connectorId === reference.connectorId && item.tableKey === reference.tableKey);
                    }).filter((reference): reference is NonNullable<typeof reference> => !!reference);
                    if (!operation.resultTableIds.length && operation.resultReferences?.length) {
                        followFocus({ type: 'external-table', referenceId: operation.resultReferences[0].id });
                    }
                    const publishedIds = new Set(operation.resultTableIds);
                    const publishedTables = (await listWorkspaceTables({ names: operation.resultTableIds }))
                        .filter(table => publishedIds.has(table.name));
                    const loadedTables: DictTable[] = [];
                    for (const workspaceTable of publishedTables) {
                        const existing = tables.find(table => table.id === workspaceTable.name);
                        const table = existing || buildDictTableFromWorkspace(workspaceTable, undefined);
                        runSourceTables.set(table.id, table);
                        if (!existing) dispatch(dfActions.addTableToStore(table));
                        loadedTables.push(table);
                        if (!existing) {
                            dispatch(inferFieldSemantics(table));
                            dispatch(fetchColumnStats(table));
                        }
                    }
                    const queriedSources = new Set(loadedTables.map(table => table.source?.importedFrom)
                        .filter(Boolean).map(origin => `${origin!.connectorId}\n${origin!.tableKey}`));
                    const loadedIds: string[] = [];
                    for (const reference of storedReferences) {
                        if (queriedSources.has(`${reference.connectorId}\n${reference.tableKey}`)) continue;
                        const added = addLoadedItem(`loaded-reference-${runKey}-${reference.id}`, reference.id, true, true);
                        if (added) loadedIds.push(added);
                    }
                    for (const table of loadedTables) {
                        const added = addLoadedItem(`loaded-table-${runKey}-${table.id}`, table.id, false, true);
                        if (added) loadedIds.push(added);
                    }
                    // Documents that came with the tables (a dataset's data guide) join them in the thread.
                    const loadedFiles = Array.isArray(result.files) ? result.files : [];
                    const addedFiles: WorkspaceFile[] = [];
                    for (const file of loadedFiles) {
                        if (typeof file?.path !== 'string' || !file.path.startsWith('files/') || typeof file.content_hash !== 'string') continue;
                        const fileName = file.path.slice('files/'.length);
                        const added = addFileItem(fileName, file.display_name || fileName, file.content_hash, undefined, true);
                        if (added) loadedIds.push(added);
                        addedFiles.push({ name: fileName, filename: fileName, display_name: file.display_name, content_hash: file.content_hash,
                            created_at: new Date().toISOString(), file_size: 0, media_type: null });
                    }
                    if (loadedFiles.length) notifyWorkspaceFilesChanged(addedFiles);
                    itemsProducedTogether(loadedIds, typeof result.label === 'string' && result.label.trim() ? result.label.trim() : undefined);
                    const firstLoadedTable = loadedIds.find(id => id.startsWith(`loaded-table-${runKey}-`));
                    if (firstLoadedTable) followFocus({ type: 'reference', referenceId: firstLoadedTable });
                    if (operation.status === 'partially_loaded') {
                        dispatch(dfActions.addMessages({
                            timestamp: Date.now(),
                            type: 'error',
                            component: 'data-agent',
                            value: t('dataLoading.operation.partialFailure', {
                                count: operation.failedSteps.length,
                            }),
                        }));
                    }
                } else if (operation.status === 'failed') {
                    dispatch(dfActions.addMessages({
                        timestamp: Date.now(),
                        type: 'error',
                        component: 'data-agent',
                        value: operation.error?.message || t('chartRec.explorationFailed', { message: '' }),
                    }));
                }
                clearPendingLoad();
                return;
            }

            // ── report streaming (AnalystAgent only) ──
            // write_report commitment → create the report + switch view.
            if (result.type === "action" && result.action === "write_report") {
                ensureReport(result.replaces, typeof result.report_id === 'string' ? result.report_id : undefined);
                // Flush any buffered agent reasoning as its own step. We do NOT
                // add an "outputting write_report" step — the live generating
                // report card already indicates that the report is being
                // written, so the explicit step would be redundant.
                if (pendingThought) {
                    flushNarration();
                    if (currentDraftId) {
                        publishProgress();
                    }
                }
                return;
            }
            if (answerDelta) {
                if (!answerText && result.content) setLiveStatus(t('dataThread.status.writingAnswer'), false, true);
                answerText += result.content || '';
                if (!answerFlushTimer && !answerDismissed) {
                    answerFlushTimer = setTimeout(() => {
                        answerFlushTimer = null;
                        if (answerDismissed) return;
                        answerOnScreen = true;
                        setStreamingAnswer(answerText);
                    }, ANSWER_FLUSH_MS);
                }
                return;
            }
            if (result.type === "answer_retracted") {
                clearStreamingAnswer();
                clearLiveStatus();
                return;
            }
            // report-channel markdown deltas → stream into the report content.
            if (result.type === "text_delta" && result.channel === "report") {
                ensureReport();
                accumulatedReportMarkdown += result.content || '';
                reportScheduleFlush();
                return;
            }

            // write_app / write_html_app / write_map (new or rewritten in place) → add the app or map to the thread and open it.
            if (result.type === "action" && (result.action === "write_app" || result.action === "write_html_app" || result.action === "write_map")) {
                const file = result.file;
                if (file && typeof file.path === 'string' && file.path.startsWith('files/')
                    && typeof file.content_hash === 'string') {
                    const fileName = file.path.slice('files/'.length);
                    notifyWorkspaceFilesChanged();
                    if (result.action !== 'write_map') dispatch(dfActions.watchAgentApp(fileName));
                    addFileItem(fileName, file.display_name || fileName, file.content_hash, result.replaces);
                    followFocus({ type: 'file', fileName });
                    endWriting({ type: 'file', fileName });
                    if (pendingThought) {
                        flushNarration();
                    }
                    const kind = result.action === 'write_map' ? 'map' : 'htmlApp';
                    addProgressStep(t(result.updated ? `${kind}.updated` : `${kind}.created`, { title: file.display_name || fileName }), 'info');
                    if (currentDraftId) {
                        publishProgress();
                    }
                }
                endWriting();
                return;
            }

            // ── plan: the checklist the agent wrote (revised) or a step a delivered result checked off ──
            // One card per run: it appears where the plan was first written and later revisions and ticks update it.
            if (result.type === "plan" && Array.isArray(result.items)) {
                planItems = result.items as PlanItem[];
                if (typeof result.title === 'string' && result.title) planTitle = result.title;
                placePlan(planTurnId || ensureStepMessage(''));
            }

            // ── thinking_text: LLM reasoning alongside tool calls ──
            // Accumulate into pendingThought; don't create a visible step
            if (result.type === "thinking_text") {
                // The live status already shows what the agent is doing while it thinks.
                pendingThought += (pendingThought ? '\n' : '') + result.content;
            }

            // ── tool_start: agent is calling a tool (explore/inspect) ──
            if (result.type === "tool_start" && result.tool === 'wait_tasks') restartRunTimer(runTimeoutMs + 30 * 60 * 1000);
            if (result.type === "tool_result" && result.tool === 'wait_tasks') restartRunTimer();
            if (result.type === "tool_start") {
                const toolCallId = result.tool_call_id || (result.tool === 'run_terminal'
                    ? clarificationContext?.terminalResponse?.request_id : undefined);
                if (toolCallId && seenToolCalls.has(toolCallId)) return;
                if (toolCallId) seenToolCalls.add(toolCallId);
                if (pendingThought) {
                    flushNarration();
                }
                const step = addProgressStep('', 'tool', 'running', { tool: result.tool,
                    toolCallId: toolCallId || (result.tool === 'run_terminal' ? undefined : `call_${runKey}_${++toolCallCount}`),
                    executionId: result.execution_id || (result.tool === 'run_terminal' ? toolCallId : undefined) });
                pendingToolSteps.set(step.id, step);
                // An approved command resumes on the message that proposed it; any other command
                // stays on the step message that ran it.
                if (result.tool === 'run_terminal' && step.executionId && !executionTurnIds.has(step.executionId)
                    && clarificationContext?.parentNodeId && clarificationContext.terminalResponse?.request_id === step.executionId) {
                    executionTurnIds.set(step.executionId, clarificationContext.parentNodeId);
                }
                if (result.tool !== 'run_terminal' && step.toolCallId) {
                    const isCode = result.tool === 'execute_python_script' || result.tool === 'explore';
                    const call: ToolCall = { id: step.toolCallId, tool: result.tool, status: 'running', createdAt: Date.now(),
                        args: isCode ? { code: result.code || result.args?.code || '', purpose: result.purpose || t('dataThread.runningCode') }
                            : (result.args && typeof result.args === 'object' ? result.args : {}) };
                    if (isCode) {
                        const turnId = addToolCall(String(call.args.purpose), { toolCall: call }, true);
                        toolRecords.set(call.id, { turnId, call });
                        step.executionId = call.id;
                        executionTurnIds.set(call.id, turnId);
                    } else {
                        toolRecords.set(call.id, { call });
                    }
                }
                if (result.tool === 'load_data' && !controller.signal.aborted) {
                    const names = (Array.isArray(result.args?.tables) ? result.args.tables : [])
                        .filter((name: unknown): name is string => typeof name === 'string' && !!name.trim());
                    dispatch(dfActions.startTableLoad({ id: pendingLoadId,
                        names: names.length ? names : [t('dataLoading.toolLabels.loadingData', { defaultValue: 'Loading data' })] }));
                }
                if (result.tool === "explore" || result.tool === "execute_python_script" || result.tool === 'run_terminal') {
                    const purpose = result.purpose || result.args?.purpose || '';
                    const label = result.tool === 'run_terminal'
                        ? t('dataThread.runningCommand', { defaultValue: 'Running command' }) : t('dataThread.runningCode');
                    if (purpose) {
                        step.label = label + ' ' + purpose;
                    } else {
                        const codePreview = result.code || '';
                        const meaningfulLine = codePreview.split('\n').find((l: string) => l.trim() && !l.trim().startsWith('import ') && !l.trim().startsWith('from ')) || codePreview.split('\n')[0] || '';
                        step.label = label + (meaningfulLine ? `: ${meaningfulLine.trim()}` : '');
                    }
                } else if (result.tool === "inspect_source_data") {
                    const tableNames = result.table_names?.join(', ') || '';
                    step.label = t('dataThread.inspectingData') + (tableNames ? ` ${tableNames}` : '');
                } else if (result.tool === "load_skill") {
                    step.label = t('dataThread.loadingSkill', { skill: result.skill || '' });
                } else {
                    step.label = formatAnalystToolProgress(
                        result.tool || 'tool',
                        result.args,
                        t,
                    );
                }
                persistExecutionProgress(step);
                if (currentDraftId) {
                    publishProgress();
                }
            }

            if (result.type === "tool_result") {
                if (liveStatus?.preparing) clearLiveStatus();
                const isError = result.status === "error" || !!result.error;
                const matchingSteps = [...pendingToolSteps.values()].filter(step => step.tool === result.tool
                    && (!result.tool_call_id || step.toolCallId === result.tool_call_id));
                const step = matchingSteps.length === 1 ? matchingSteps[0] : undefined;
                const record = step?.toolCallId ? toolRecords.get(step.toolCallId) : undefined;
                if (record) {
                    // The server's record carries the full (capped) arguments and output; older servers send only the output.
                    const saved = result.record && typeof result.record === 'object' ? result.record as Partial<ToolCall> : undefined;
                    record.call = { ...record.call, ...(saved || {}), id: record.call.id,
                        args: saved?.args ? { ...(isCodeCall(record.call) ? record.call.args : {}), ...saved.args } : record.call.args,
                        status: isError ? 'failed' : 'completed',
                        ...(saved ? {} : { output: String(result.stdout || ''), error: result.error ? String(result.error) : undefined }) };
                    if (record.turnId) dispatch(dfActions.upsertTurnExecution({ turnId: record.turnId, toolCall: record.call }));
                }
                if (step) {
                    step.status = isError ? 'failed' : 'completed';
                    pendingToolSteps.delete(step.id);
                    persistExecutionProgress(step);
                }
                if (result.tool === 'load_data' && isError) clearPendingLoad();
                // Tables made or copied here (past_sessions copies a table or file from another session).
                const madeTables: { table_name: string; display_name?: string; field_metadata?: unknown }[] = [];
                const madeFiles: { path: string; display_name?: string; content_hash: string }[] = [];
                if (['create_data', 'update_data', 'past_sessions'].includes(result.tool) && !isError) {
                    let output: any = {};
                    try {
                        output = JSON.parse(result.stdout || '{}');
                    } catch {
                        output = {};
                    }
                    if (result.tool !== 'past_sessions' && typeof output.table_name === 'string') madeTables.push(output);
                    for (const entry of Array.isArray(output.copied) ? output.copied : []) {
                        if (entry?.kind === 'table' && typeof entry.table_name === 'string' && !entry.reused) madeTables.push(entry);
                        if (entry?.kind === 'file' && typeof entry.path === 'string' && entry.path.startsWith('files/')
                            && typeof entry.content_hash === 'string' && !entry.reused) madeFiles.push(entry);
                    }
                }
                if (madeTables.length > 0) {
                    const listing = await listWorkspaceTables({ names: madeTables.map(output => output.table_name) });
                    for (const output of madeTables) {
                        const workspaceTable = listing.find(item => item.name === output.table_name);
                        if (workspaceTable) {
                            const table = buildDictTableFromWorkspace(workspaceTable, undefined);
                            const existing = runSourceTables.get(table.id) || tables.find(item => item.id === table.id);
                            table.displayId = existing?.displayId || output.display_name || table.displayId;
                            runSourceTables.set(table.id, table);
                            dispatch(dfActions.addTableToStore(table));
                            // The semantic types the agent gave, for charts and maps at once; inference fills in the rest.
                            const semanticFields = authoredFieldSemantics(table.names, output.field_metadata as any, undefined);
                            if (Object.keys(semanticFields).length > 0) {
                                dispatch(dfActions.applyAuthoredFieldSemantics({ tableId: table.id, fields: semanticFields }));
                            }
                            addLoadedItem(`data-reference-${runKey}-${table.id}`, table.id);
                            dispatch(inferFieldSemantics(table));
                            dispatch(fetchColumnStats(table));
                        }
                    }
                }
                if (madeFiles.length > 0) {
                    notifyWorkspaceFilesChanged();
                    for (const file of madeFiles) {
                        const fileName = file.path.slice('files/'.length);
                        addFileItem(fileName, file.display_name || fileName, file.content_hash);
                    }
                }
                if (['create_file', 'edit_file'].includes(result.tool) && !isError) {
                    notifyWorkspaceFilesChanged();
                    let file;
                    try {
                        file = JSON.parse(result.stdout || '{}');
                    } catch {
                        file = null;
                    }
                    if (file && typeof file.path === 'string' && file.path.startsWith('files/')
                        && typeof file.content_hash === 'string' && file.available_in_workspace === true) {
                        const fileName = file.path.slice('files/'.length);
                        addFileItem(fileName, file.display_name || file.name || fileName, file.content_hash, file.replaces);
                        // An app the agent edited comes into view, like a newly written one, and is repaired on its own
                        // if the edit breaks it (maps report their own problems).
                        if (result.tool === 'edit_file' && file.app === true) {
                            if (!fileName.endsWith('.map.json')) dispatch(dfActions.watchAgentApp(fileName));
                            followFocus({ type: 'file', fileName });
                            addProgressStep(t('htmlApp.updated', { title: file.display_name || fileName }), 'info');
                        }
                        // A setup file the agent wrote or revised opens as its form (design-docs/82); a connection it
                        // proposes connects on its own when the server says so (nothing needed, tools approval auto).
                        if (file.setup) followFocus({ type: 'file', fileName });
                        if (file.setup?.kind === 'connection' && file.setup.auto_connect === true) requestAutoConnect(fileName);
                    }
                }
                if (result.tool === 'delete_items' && !isError) {
                    let plan: DeletionPlan | undefined;
                    try {
                        plan = JSON.parse(result.stdout || '{}').deleted;
                    } catch {
                        plan = undefined;
                    }
                    if (plan) {
                        const goneTables = new Set(plan.tables.map(table => table.node_id));
                        const goneCharts = new Set(plan.charts.map(chart => chart.id));
                        const names = applySessionDeletion(plan, dispatch, () => currentStore.getState() as DataFormulatorState);
                        goneTables.forEach(tableId => runSourceTables.delete(tableId));
                        createdCharts = createdCharts.filter(chart => !goneCharts.has(chart.id) && !goneTables.has(chart.tableRef));
                        runCreatedChartIds.splice(0, runCreatedChartIds.length, ...runCreatedChartIds.filter(id => !goneCharts.has(id)));
                        if (plan.files?.length) notifyWorkspaceFilesChanged();
                        if (names.length) {
                            addProgressStep(t('dataThread.deletedItems', { defaultValue: 'Deleted {{names}}', names: names.join(', ') }), 'info');
                        }
                    }
                }
                if (result.tool === 'save_theme' && !isError) {
                    const saved = savedThemeFromResult(result.stdout);
                    if (saved) {
                        upsertSavedTheme(saved);
                        addProgressStep(t('dataThread.savedTheme', { defaultValue: 'Saved theme {{name}}', name: saved.label || saved.id }), 'info');
                    }
                }
                if (result.tool === 'edit_file' && !isError) {
                    let update: SessionUpdate | undefined;
                    try {
                        update = JSON.parse(result.stdout || '{}').session_update;
                    } catch {
                        update = undefined;
                    }
                    // The run's own report: its streamed text is in the store before the edit is checked against it,
                    // and the patch is what the run finalizes.
                    if (update?.kind === 'report' && update.id === reportId) reportFlushNow();
                    const applied = update && applySessionUpdate(update, dispatch, () => currentStore.getState() as DataFormulatorState);
                    if (update?.kind === 'report' && applied?.applied && update.id === reportId) {
                        accumulatedReportMarkdown = update.content;
                    }
                    if (update && applied?.applied) {
                        addProgressStep(t(update.kind === 'chart' ? 'dataThread.editedChart' : 'dataThread.editedReport',
                            { defaultValue: update.kind === 'chart' ? 'Edited chart {{name}}' : 'Edited report {{name}}', name: applied.name }), 'info');
                    } else if (update && applied && !applied.applied && applied.reason === 'changed') {
                        addProgressStep(t('dataThread.editSkippedChanged', {
                            defaultValue: 'Did not apply the agent\'s edit to {{name}}: it changed while the agent was working',
                            name: applied.name }), 'warning');
                    }
                }
                if (result.tool === 'move_file' && !isError) {
                    let moved: { from?: string; to?: string } | undefined;
                    try {
                        moved = JSON.parse(result.stdout || '{}').moved;
                    } catch {
                        moved = undefined;
                    }
                    if (moved?.from?.startsWith('files/') && moved.to?.startsWith('files/')) {
                        dispatch(dfActions.renameFileNodes({ from: moved.from.slice('files/'.length), to: moved.to.slice('files/'.length) }));
                        notifyWorkspaceFilesChanged();
                        addProgressStep(t('dataThread.movedFile', { defaultValue: 'Moved {{from}} to {{to}}', from: moved.from, to: moved.to }), 'info');
                    }
                }
                if (isError && result.error) {
                    const errPreview = String(result.error).split('\n').pop()?.trim() || String(result.error).slice(0, 120);
                    addProgressStep(errPreview, 'warning');
                }
                if (currentDraftId) {
                    publishProgress();
                }
            }

            // ── action: agent chose what to do ──
            if (result.type === "action") {
                lastAgentInputTables = result.input_tables || [];
                lastAgentInputSources = Array.isArray(result.input_sources)
                    ? result.input_sources.map((source: any) => ({
                        id: String(source.id),
                        kind: source.kind === 'file' ? 'file' : 'data',
                        displayName: String(source.display_name || source.id),
                    }))
                    : lastAgentInputTables.map(name => ({
                        id: name,
                        kind: 'data' as const,
                        displayName: name,
                    }));
                if (currentDraftId) {
                    dispatch(dfActions.updateDraftSources({
                        draftId: currentDraftId,
                        source: resolveInputSourceTableIds(lastAgentInputSources),
                        inputSources: lastAgentInputSources,
                    }));
                }
                if (result.action === "visualize") {
                    lastAgentDisplayInstruction = result.display_instruction || null;
                    addProgressStep(lastAgentDisplayInstruction
                        ? t('dataThread.buildingChart', { instruction: lastAgentDisplayInstruction })
                        : t('dataThread.creatingChart'), 'chart', 'running');
                    if (currentDraftId) {
                        publishProgress();
                    }
                }
            }

            // ── result: visualization checkpoint — create table + render chart ──
            if (result.type === "result" && result.status === "success") {
                const transformResult = result.content.result;
                if (!transformResult || transformResult.status !== 'ok') return;

                const transformedData = transformResult.content;
                const code = transformResult.code;
                const dialog = transformResult.dialog;
                const refinedGoal = transformResult.refined_goal;
                const question = result.content.question;
                if (!transformedData || !transformedData.rows || transformedData.rows.length === 0) return;

                const rows = transformedData.rows;
                const backendTableName = transformedData.virtual?.table_name;
                // Use backend name as ID only if it doesn't conflict with existing tables
                let candidateTableId = backendTableName || genTableId();
                if (tables.find(t => t.id === candidateTableId) || createdTables.some(t => t.id === candidateTableId)) {
                    candidateTableId = genTableId();
                }
                // Only an instruction the agent gave is stored; the table carries its own title.
                const displayInstruction: string = lastAgentDisplayInstruction || refinedGoal?.display_instruction || question || '';

                const candidateTable = createDictTable(candidateTableId, rows, undefined);
                // Resolve source tables from agent's input_tables (names it chose to use)
                const resolvedSourceIds = resolveInputSourceTableIds(lastAgentInputSources);
                const triggerTableId = resolveDerivedTriggerTableId(lastCreatedTableId, resolvedSourceIds[0], askedFromNode);
                candidateTable.derive = {
                    code: code || t('chartRec.explorationStepCodeComment', { step: createdTables.length + 1 }),
                    codeSignature: result.content?.result?.code_signature,
                    outputVariable: refinedGoal?.output_variable || 'result_df',
                    source: resolvedSourceIds,
                    inputSources: lastAgentInputSources,
                    dialog: dialog || [],
                    trigger: {
                        tableId: triggerTableId,
                        externalReferenceId,
                        resultTableId: candidateTableId,
                        chart: undefined,
                    }
                };
                // The step that made the table is the agent message before it (design-docs/58):
                // its instruction, thinking, and tool calls. The table's own code stays on the table.
                for (const step of thinkingSteps) if (step.kind === 'chart' && step.status === 'running') step.status = 'completed';
                settleStep(displayInstruction || undefined);
                const instructionTurnId = chainHead();
                lastAgentDisplayInstruction = null;
                lastAgentInputTables = [];
                lastAgentInputSources = [];
                if (transformedData.virtual) {
                    candidateTable.virtual = { tableId: transformedData.virtual.table_name, rowCount: transformedData.virtual.row_count };
                    candidateTable.displayId = transformedData.virtual.table_name;
                }
                candidateTable.displayId = refinedGoal?.display_name || candidateTable.displayId;

                const semanticFields = authoredFieldSemantics(candidateTable.names,
                    refinedGoal?.['field_metadata'], refinedGoal?.['field_display_names']);
                if (Object.keys(semanticFields).length > 0) {
                    dispatch(dfActions.applyAuthoredFieldSemantics({ tableId: candidateTableId, fields: semanticFields }));
                }

                // The table this one fixes (`replaces`), deleted with its chart once this one is in place.
                const replaces = result.content.replaces;
                const replacedTable = replaces ? (currentStore.getState() as DataFormulatorState).derivedTables.find(table =>
                    table.id !== candidateTableId
                    && (table.id === replaces.node_id || table.id === replaces.id || table.virtual?.tableId === replaces.id)) : undefined;
                if (replacedTable) candidateTable.replaced = { id: replacedTable.id, name: replacedTable.displayId || replacedTable.id };

                createdTables.push(candidateTable);
                runSourceTables.set(candidateTable.id, candidateTable);
                lastCreatedTableId = candidateTableId;

                // The authored edge controls appearance; derive.trigger remains
                // the data/agent anchor even when both happen to name one table.
                candidateTable.parentNodeId = instructionTurnId;
                candidateTable.createdAt = Date.now();

                const names = candidateTable.names;
                const missingNames = names.filter(name =>
                    !conceptShelfItems.some(field => field.name === name) &&
                    !allNewConcepts.some(concept => concept.name === name)
                );
                const conceptsToAdd = missingNames.map(name => ({
                    id: `concept-${name}-${Date.now()}-${Math.random()}`,
                    name,
                    source: "custom",
                    tableRef: "custom",
                } as FieldItem));
                allNewConcepts.push(...conceptsToAdd);

                let triggerChart = generateFreshChart(triggerTableId, 'Auto') as Chart;
                triggerChart.source = 'trigger';
                if (candidateTable.derive) {
                    candidateTable.derive.trigger.chart = triggerChart;
                }

                const currentConcepts = [...conceptShelfItems.filter(c => names.includes(c.name)), ...allNewConcepts, ...conceptsToAdd];
                let newChart = resolveRecommendedChart(refinedGoal, currentConcepts, candidateTable);
                // Adopt the backend's forwarded chart_id so the agent and the
                // frontend share one id (it can embed/inspect this chart in the
                // same run). Guard against an id that somehow already exists.
                const forwardedChartId = transformResult.chart_id;
                if (forwardedChartId
                    && !charts.some(c => c.id === forwardedChartId)
                    && !createdCharts.some(c => c.id === forwardedChartId)) {
                    newChart.id = forwardedChartId;
                }
                // Title comes from the analyst's visualize action (read from the
                // chart data + spec). Stored on the chart so the canvas renders
                // it as the chart heading; keyed for staleness on edit.
                const insightTitle = refinedGoal?.title;
                if (typeof insightTitle === 'string' && insightTitle.trim()) {
                    newChart.title = insightTitle.trim();
                    const insightSubtitle = refinedGoal?.subtitle;
                    if (typeof insightSubtitle === 'string' && insightSubtitle.trim()) {
                        newChart.subtitle = insightSubtitle.trim();
                    }
                    newChart.titleKey = computeInsightKey(newChart);
                }
                runCreatedChartIds.push(newChart.id);
                // Unread until focused — by following along, or by the user opening it.
                newChart.unread = true;
                createdCharts.push(newChart);
                dispatch(dfActions.addChart(newChart));
                followFocus({ type: 'chart', chartId: newChart.id });

                if (conceptsToAdd.length > 0) {
                    dispatch(dfActions.addConceptItems(conceptsToAdd));
                }
                dispatch(dfActions.insertDerivedTables(candidateTable));
                dispatch(inferFieldSemantics(candidateTable));
                dispatch(fetchCodeExpl(candidateTable));

                itemProduced(candidateTableId);
                if (replacedTable) retireReplacedTable(replacedTable.id, newChart.id);
            }

            // ── clarify / explain: pause and let user respond ──
            // Both events share the same shape (questions[]); the event type
            // picks the message's kind, which the panel uses for palette/labels.
            if (result.type === "clarify" || result.type === "explain") {
                const isExplainEvent = result.type === "explain";
                let normalizedClarification;
                let dataOperation;
                try {
                    normalizedClarification = normalizeClarifyEvent(result);
                    dataOperation = result.data_operation
                        ? parseDataOperation(result.data_operation)
                        : undefined;
                } catch {
                    const errMsg = t(isExplainEvent ? 'chartRec.invalidExplanation' : 'chartRec.invalidClarification');
                    dispatch(dfActions.addMessages({
                        timestamp: Date.now(), type: 'error',
                        component: 'data-agent', value: errMsg,
                    }));
                    if (currentDraftId) failDraft(currentDraftId);
                    setIsChatFormulating(false);
                    agentAbortRef.current = null;
                    clearTimeout(timeoutId);
                    clearInterval(statusTimer);
                    isCompleted = true;
                    return;
                }
                if (currentDraftId) {
                    // The pause is an agent message that ends this step (design-docs/41, 58).
                    const turnId = addClosingMessage({
                        kind: 'text',
                        id: `textTurn_${runKey}_${String(Date.now())}`,
                        externalReferenceId,
                        displayId: `textTurn_${runKey}_pause`,
                        textKind: isExplainEvent ? 'explain' : 'clarify',
                        progressSteps: snapshotProgress(true),
                        content: dataOperation?.description || normalizedClarification.summary,
                        ...(isExplainEvent ? {} : { options: normalizedClarification.questions }),
                        ...(dataOperation ? { dataOperation } : {}),
                        ...(runSourceChartIdRef.current ? { sourceChartId: runSourceChartIdRef.current } : {}),
                        // Resume token (§12): present iff the backend stamped a
                        // trajectory on the event (clarify/interact does today).
                        ...(result.trajectory ? { resume: {
                            trajectory: result.trajectory,
                            completedStepCount: result.completed_step_count || 0,
                            ...(result.data_operation?.id ? { operationId: result.data_operation.id } : {}),
                        } } : {}),
                    });
                    dispatch(dfActions.setFocused({ type: 'text', textId: turnId }));
                }
                setIsChatFormulating(false);
                agentAbortRef.current = null;
                clearTimeout(timeoutId);
                clearInterval(statusTimer);
                setChatPrompt("");
                setAttachedImages([]);
                setAttachedFiles([]);
                isCompleted = true;
            }

            // ── completion: final summary ──
            if (result.type === "completion") {
                const answerWasShown = answerOnScreen;
                clearStreamingAnswer();
                const rawSummary = result.content?.summary || "";
                const summary = result.status === "max_iterations"
                    ? translateBackend(rawSummary, result.content?.summary_code) || t('chartRec.maxIterationsReached')
                    : rawSummary;
                if (reportId) {
                    finalizeReport('completed', summary, result);
                } else {
                    const closingTurnId = emitClosingTurn(summary, result);
                    if (closingTurnId) {
                        // Expand the answer once the run lands (unless the user took over) — the
                        // canvas still resolves to the nearest chart, so this doesn't hide the
                        // artifact the answer is about. An answer already on screen stays there.
                        if (answerWasShown) showWrittenAnswer({ type: 'text', textId: closingTurnId });
                        else followFocus({ type: 'text', textId: closingTurnId });
                    }
                }
            }
        };

        const handleCompletion = () => {
            if (isCompleted) return;
            clearStreamingAnswer();
            liveStatus = null;
            finalizeReport('error');
            isCompleted = true;
            setIsChatFormulating(false);
            agentAbortRef.current = null;
            clearTimeout(timeoutId);
            clearInterval(statusTimer);
            if (reportFlushTimer) { clearTimeout(reportFlushTimer); reportFlushTimer = null; }

            // Clean up any remaining draft (the last step created a new draft that was never filled)
            if (currentDraftId) {
                dispatch(dfActions.removeDraftNode(currentDraftId));
                currentDraftId = null;
            }

            const completionResult = allResults.find((r: any) => r.type === "completion");
            if (completionResult) {
                setChatPrompt("");
                setAttachedImages([]);
                setAttachedFiles([]);
            }
        };

        (async () => {
            try {
                for await (const data of streamRequest(streamUrl, {
                    method: 'POST',
                    headers: { 'Content-Type': 'application/json' },
                    body: messageBody,
                }, controller.signal)) {
                    if (data.type === "error") {
                        interruptProgress();
                        const errMsg = data.error
                            ? getErrorMessage(data.error)
                            : data.message
                                ? translateBackend(data.message, data.message_code, data.message_params)
                                : t('chartRec.errorDuringExploration');
                        setIsChatFormulating(false);
                        clearTimeout(timeoutId);
                        clearInterval(statusTimer);
                        dispatch(dfActions.addMessages({
                            timestamp: Date.now(), type: 'error',
                            component: 'data-agent', value: errMsg,
                        }));
                        agentAbortRef.current = null;
                        finalizeReport('error');
                        const failedDraftId = failureDraft();
                        dispatch(dfActions.appendDraftInteraction({ draftId: failedDraftId, entry: {
                            from: 'data-agent', to: 'user', role: 'error',
                            content: errMsg, timestamp: Date.now(),
                        }}));
                        failDraft(failedDraftId);
                        currentDraftId = null;
                        return;
                    }

                    if (data.type === "warning") {
                        // A rate-limit retry is what the run is waiting on now: show it as the status too. It is
                        // logged as info, so a retry the run recovers from does not leave the badge on a warning.
                        const retrying = (data as any).warning?.message_code === 'LLM_RATE_LIMIT_RETRY';
                        if (retrying) {
                            setLiveStatus(translateBackend((data as any).warning.message, 'LLM_RATE_LIMIT_RETRY'), false, true);
                        }
                        dispatch(dfActions.addMessages({
                            timestamp: Date.now(), type: retrying ? 'info' : 'warning',
                            component: 'data-agent',
                            value: (data as any).warning?.message ?? 'Warning from server',
                        }));
                        continue;
                    }

                    allResults.push(data);
                    await processStreamingResult(data);
                    if (data.type === "completion" || data.type === "clarify" || data.type === "explain" || data.type === "interact") {
                        if (data.type !== "completion") settleReportOnPause();
                        handleCompletion();
                        return;
                    }
                }
                throw new Error(t('workflow.interruptedResponse'));
            } catch (error: any) {
                interruptProgress();
                setIsChatFormulating(false);
                agentAbortRef.current = null;
                clearTimeout(timeoutId);
                clearInterval(statusTimer);
                const isAbort = error.name === 'AbortError';
                const isCancelled = isAbort && !isCompleted && !timedOut;
                const isTimeout = isAbort && timedOut;
                const errorMessage = isCancelled
                    ? t('chartRec.explorationCancelled')
                    : isTimeout
                        ? t('messages.agent.requestTimedOut', { seconds: config.formulateTimeoutSeconds * 6 })
                        : t('chartRec.explorationFailed', { message: error.message });
                if (isTimeout) {
                    dispatch(dfActions.addMessages({
                        timestamp: Date.now(), type: 'warning',
                        component: 'data-agent',
                        value: t('messages.agent.requestTimedOut', { seconds: config.formulateTimeoutSeconds * 6 }),
                    }));
                }
                if (reportId) {
                    finalizeReport('error');
                    if (!isCancelled && !isTimeout) {
                        dispatch(dfActions.addMessages({
                            timestamp: Date.now(), type: 'error', component: 'data-agent', value: errorMessage,
                        }));
                    }
                }
                if (currentDraftId || (!isCancelled && !isCompleted)) {
                    const failedDraftId = failureDraft();
                    if (isCancelled) {
                        // A stopped run keeps its place, even before any reply: the agent keeps what it did, and the
                        // thread marks the stop. The chat box is cleared for the next message, which continues from it.
                        dispatch(dfActions.appendDraftInteraction({ draftId: failedDraftId, entry: {
                            from: 'data-agent', to: 'user', role: 'error', content: errorMessage, timestamp: Date.now(),
                        }}));
                        dispatch(dfActions.updateDeriveStatus({ nodeId: failedDraftId, status: 'interrupted' }));
                        dispatch(dfActions.setFocused({ type: 'draft', draftId: failedDraftId }));
                        clearSentMessage();
                    } else {
                        dispatch(dfActions.appendDraftInteraction({ draftId: failedDraftId, entry: {
                            from: 'data-agent', to: 'user', role: 'error', content: errorMessage, timestamp: Date.now(),
                        }}));
                        failDraft(failedDraftId);
                    }
                    currentDraftId = null;
                }
            } finally {
                // An answer cut off by an error or a stop is not the run's answer.
                if (answerFlushTimer || answerText) clearStreamingAnswer();
                endWriting();
                interruptProgress();
                for (const { turnId, call } of toolRecords.values()) {
                    if (turnId && call.status === 'running') dispatch(dfActions.upsertTurnExecution({ turnId, toolCall: { ...call, status: 'interrupted' } }));
                }
                for (const { turnId, proposal } of runningTerminalExecutions.values()) {
                    dispatch(dfActions.upsertTurnExecution({ turnId, execution: {
                        id: proposal.id, argv: proposal.argv, cwd: proposal.cwd, purpose: proposal.purpose, status: 'interrupted',
                        dangerouslyDisableSandbox: proposal.dangerouslyDisableSandbox, sandboxDisablingReason: proposal.sandboxDisablingReason,
                        sandboxFilesystem: proposal.sandboxFilesystem,
                    } }));
                }
                if (clarificationContext?.mcpResponse && clarificationContext.mcpResponse.decision !== 'reject' && !mcpResultReceived) {
                    const owner = (currentStore.getState() as DataFormulatorState).textTurns.find(turn => turn.id === clarificationContext.parentNodeId);
                    const call = owner?.toolCalls?.find(item => item.id === clarificationContext.mcpResponse!.request_id);
                    if (owner && call) dispatch(dfActions.upsertTurnExecution({ turnId: owner.id, toolCall: { ...call, status: 'interrupted' } }));
                }
                if (clarificationContext?.terminalResponse?.decision === 'approve' && !terminalResultReceived) {
                    const owner = textTurns.find(turn => turn.id === clarificationContext.parentNodeId);
                    if (owner?.executions) {
                        dispatch(dfActions.updateTextTurn({
                            id: owner.id,
                            executions: owner.executions.map(execution => execution.id === clarificationContext.terminalResponse!.request_id
                                ? { ...execution, status: 'interrupted' } : execution),
                        }));
                    }
                }
                clearPendingLoad();
                controller.signal.removeEventListener('abort', clearPendingLoad);
                notifyWorkspaceFilesChanged();
            }
        })();
    }, [focusedId, focusNodeId, focusedTableId, focusedExternalReferenceId, tables, inputTables, currentTable, primaryTableIds, draftNodes, activeModel, config, conceptShelfItems, charts, generatedReports, focusedReference, loadedTableNodes, fileNodes, dispatch, t, attachedImages, attachedFiles, attachmentUploads, canvasTarget, textTurns, threadGraph]);

    // Honor cross-component handoff requests targeting the Report Gen
    // agent (e.g. Data Agent's `delegate` card with target='report_gen').
    // Hand-offs targeting other agents (e.g. `data_loading`) are consumed
    // elsewhere — we only react to ours.
    const agentHandoffRequest = useSelector((state: DataFormulatorState) => state.agentHandoffRequest);
    useEffect(() => {
        if (agentHandoffRequest && agentHandoffRequest.target === 'report_gen') {
            const promptText = agentHandoffRequest.prompt;
            dispatch(dfActions.clearAgentHandoffRequest());
            // The unified analyst writes reports in-run via its `report`
            // skill, so a report hand-off is just an explore run seeded with
            // a report instruction.
            exploreFromChat(promptText.trim() || REPORT_SEED_PROMPT);
        }
    }, [agentHandoffRequest]);

    // ── Unified submit handler ───────────────────────────────────────
    const submitChat = useCallback((prompt: string, displayPrompt?: string, explicitAttachments?: Parameters<typeof exploreFromChat>[3]) => {
        // A prompt submitted while a text turn is focused always continues
        // from that turn. An open turn consumes it as its answer; a completed
        // turn keeps its existing answer and shows the follow-up as a new
        // prompt beneath that response.
        const focusedTurn = focusedId?.type === 'text'
            ? textTurns.find(tt => tt.id === focusedId.textId)
            : undefined;
        if (focusedId?.type === 'reference' && !focusedReference) return;
        // The item a follow-up continues from (design-docs/58, rule 3). Every item, a
        // derived table or an app, file, report or reference on the canvas, continues
        // its open conversation the same way; with none, exploreFromChat starts from the item.
        const focusedItemId = (() => {
            if (focusedId?.type === 'reference') return threadGraph.continuationOf(focusedReference!.id);
            if (focusedId?.type === 'file') {
                const file = fileNodes.find(node => node.path === focusedId.fileName);
                return file ? threadGraph.continuationOf(file.id) : undefined;
            }
            if (focusedId?.type === 'report') {
                const report = generatedReports.find(item => item.id === focusedId.reportId);
                if (report?.parentNodeId) return threadGraph.continuationOf(report.id);
            }
            return focusedTableId;
        })();
        const conversationParentId = resolveConversationParentNodeId(focusedTurn?.id, focusedItemId, threadGraph, canContinueTurn);
        if (!focusedTurn && askReference) {
            exploreFromChat(prompt, { parentNodeId: askReference.endId, branchFromNodeId: askReference.itemId,
                ...(shownReference ? { references: [shownReference] } : {}) }, displayPrompt, explicitAttachments);
            setDroppedReference(undefined);
            return;
        }
        if (focusedTurn) {
            // A workflow run's record is the open end of its chain; a follow-up continues from it.
            if (focusedTurn.workflow) {
                exploreFromChat(prompt, { parentNodeId: focusedTurn.id }, displayPrompt, explicitAttachments);
                focusCanvasAfterReply();
                return;
            }
            // The reply follows the focused message; replying again branches (design-docs/58, rule 10).
            if (!focusedTurn.answered) dispatch(dfActions.updateTextTurn(answeredInChat(focusedTurn)));
            exploreFromChat(prompt, { parentNodeId: focusedTurn.id }, displayPrompt, explicitAttachments);
            focusCanvasAfterReply();
            return;
        }
        if (conversationParentId) {
            const conversationParent = textTurns.find(turn => turn.id === conversationParentId);
            if (conversationParent && !conversationParent.answered && !conversationParent.workflow) {
                dispatch(dfActions.updateTextTurn(answeredInChat(conversationParent)));
            }
            exploreFromChat(prompt, { parentNodeId: conversationParentId }, displayPrompt, explicitAttachments);
            return;
        }
        exploreFromChat(prompt, undefined, displayPrompt, explicitAttachments);
    }, [exploreFromChat, focusedId, focusedTableId, tables, textTurns, focusedReference, fileNodes, generatedReports, dispatch, focusCanvasAfterReply, threadGraph, canContinueTurn, askReference, shownReference]);

    useEffect(() => {
        const handler = (event: Event) => {
            const detail = (event as CustomEvent).detail as typeof viewingToolActivity;
            if (detail?.nodeId && detail.execution?.id) {
                setViewingToolActivity(detail);
            }
        };
        window.addEventListener('df-view-tool-activity', handler);
        return () => window.removeEventListener('df-view-tool-activity', handler);
    }, []);

    // A sign-in card answered: continue the run it paused, with the user's answer as the message (design-docs/72).
    useEffect(() => onTurnResumeRequest((turnId, message) => {
        const turn = (currentStore.getState() as DataFormulatorState).textTurns.find(item => item.id === turnId);
        if (!turn || turn.answered || agentWorking) return false;
        dispatch(dfActions.updateTextTurn({ id: turn.id, answered: true }));
        exploreFromChat(message, {
            parentNodeId: turn.id,
            ...(turn.resume ? {
                trajectory: turn.resume.trajectory,
                completedStepCount: turn.resume.completedStepCount,
                actionId: turn.actionId || '',
                lastCreatedTableId: null,
            } : {}),
        });
        focusCanvasAfterReply();
        return true;
    }), [currentStore, dispatch, exploreFromChat, focusCanvasAfterReply, agentWorking]);

    useEffect(() => {
        setViewingToolActivity(null);
    }, [focusedId]);

    useEffect(() => {
        if (!viewingToolActivity) window.dispatchEvent(new Event('df-tool-activity-closed'));
    }, [viewingToolActivity]);

    useEffect(() => {
        if (viewingToolActivity && !draftNodes.some(draft => draft.id === viewingToolActivity.nodeId)
            && !textTurns.some(turn => turn.id === viewingToolActivity.nodeId)
            && !tables.some(table => table.id === viewingToolActivity.nodeId)) setViewingToolActivity(null);
    }, [viewingToolActivity, textTurns, tables, draftNodes]);

    // Send is allowed only when the user has typed actual instructions.
    // Selections live in the ClarificationPanel UI only — they never
    // appear in the chat box. So having only selections (no typed text)
    // means there's nothing to send beyond clicks; the user must either
    // click the remaining options (which auto-submits) or type something.
    const canSend = React.useMemo(() => {
        if (workspaceReadOnly || attachmentUploads > 0) return false;
        return chatPrompt.trim().length > 0 || attachedImages.length > 0 || attachedFiles.length > 0;
    }, [chatPrompt, workspaceReadOnly, attachmentUploads, attachedImages.length, attachedFiles.length]);

    // A prompt seeded from the landing box: send it once the chat is idle.
    // The ref makes this one-shot even if the effect is double-invoked before
    // the store update lands (StrictMode).
    const seededPromptRef = useRef<typeof analystChatPending>(null);
    React.useLayoutEffect(() => {
        if (!analystChatPending) {
            seededPromptRef.current = null;
            return;
        }
        if (!analystChatPending || agentWorking || attachmentUploads > 0) return;
        const { text, images, attachments } = analystChatPending;
        if (seededPromptRef.current === analystChatPending) return;
        seededPromptRef.current = analystChatPending;
        dispatch(dfActions.clearAnalystChatPending());
        if (text.trim().length > 0 || images.length > 0 || attachments.length > 0) {
            if (analystChatPending.intent === 'workflow-authoring') {
                exploreFromChat(text, { authorWorkflow: true }, undefined, { images,
                    files: attachments.map(name => ({ name, scratchPath: `scratch/${name}` })) });
                return;
            }
            autoPromptRef.current = { auto: analystChatPending.auto, taskIds: analystChatPending.taskIds };
            const sentFiles = { images, files: attachments.map(name => ({ name, scratchPath: `scratch/${name}` })) };
            // A follow-up the app sends for a run's background tasks continues that run's thread, wherever the user is.
            if (analystChatPending.parentNodeId) exploreFromChat(text, { parentNodeId: analystChatPending.parentNodeId },
                analystChatPending.displayText, sentFiles);
            else submitChat(text, analystChatPending.displayText, sentFiles);
            autoPromptRef.current = undefined;
        }
    }, [analystChatPending, agentWorking, attachmentUploads, submitChat, exploreFromChat, dispatch]);

    /** Ends a look: its tool call and progress step take the outcome; the caller decides whether the run goes on. */
    const settleView = useCallback((pending: NonNullable<typeof pendingView>, status: 'completed' | 'failed' | 'interrupted', results?: ViewResult[]) => {
        setPendingView(null);
        dispatch(dfActions.upsertTurnExecution({ turnId: pending.parentNodeId,
            toolCall: viewCallRecord(pending.request, status, results) }));
        const turn = (currentStore.getState() as DataFormulatorState).textTurns.find(item => item.id === pending.parentNodeId);
        if (turn?.progressSteps) dispatch(dfActions.updateTextTurn({ id: turn.id, progressSteps: turn.progressSteps
            .map(step => step.toolCallId === pending.request.id ? { ...step, status } : step) }));
    }, [currentStore, dispatch]);

    const stopAgentNow = useCallback(() => {
        if (agentAbortRef.current) {
            agentAbortRef.current.abort();
            agentAbortRef.current = null;
        }
        // Stopped while looking: the drawing is dropped and the run does not go on.
        if (pendingView) settleView(pendingView, 'interrupted');
        // Always clear busy state — the async finally blocks also clear this,
        // but a direct cancel should guarantee the UI unblocks immediately.
        setIsChatFormulating(false);
    }, [pendingView, settleView]);
    // Background tasks this request started outlive it; stopping it asks whether to stop them too.
    const backgroundTasks = useBackgroundTasks();
    const runTasks = backgroundTasks.filter(task => task.status === 'running' && task.conversation_id === agentActionIdRef.current);
    // Each task's record on the command that started it follows its status, so the thread still shows how the task
    // went once the server no longer lists it (after a restart).
    useEffect(() => {
        for (const turn of textTurns) for (const execution of turn.executions || []) {
            if (!isTaskStart(execution.result)) continue;
            const task = backgroundTasks.find(item => item.id === execution.result!.background_task);
            if (!task || (execution.result?.task as SeenTask | undefined)?.status === task.status) continue;
            const seen: SeenTask = { status: task.status, started: task.started, ended: task.ended, exit_code: task.exit_code };
            dispatch(dfActions.upsertTurnExecution({ turnId: turn.id, execution: { ...execution, result: { ...execution.result, task: seen } } }));
        }
    }, [backgroundTasks, textTurns, dispatch]);
    const [stopDialogOpen, setStopDialogOpen] = useState(false);
    const cancelAgent = useCallback(() => {
        if (runTasks.length) setStopDialogOpen(true);
        else stopAgentNow();
    }, [runTasks.length, stopAgentNow]);
    const taskRequestOf = useCallback((conversationId: string) => {
        const turn = textTurns.find(item => item.actionId === conversationId && item.prompt);
        return turn ? { text: turn.prompt!, open: () => dispatch(dfActions.setFocused({ type: 'text', textId: turn.id })) } : undefined;
    }, [textTurns, dispatch]);
    /** Where a follow-up about a run's tasks goes: the end of the thread that run is in (not a stopped run's draft). */
    const runThreadEnd = useCallback((conversationId: string | undefined): string | undefined => {
        const state = currentStore.getState() as DataFormulatorState;
        const last = state.textTurns.filter(turn => turn.actionId === conversationId)
            .sort((left, right) => left.createdAt - right.createdAt).at(-1);
        if (!last) return undefined;
        const drafts = new Set(state.draftNodes.map(draft => draft.id));
        const thread = threadOfNode(dfSelectors.getThreadGraph(state), last.id);
        return [...(thread?.nodeIds ?? [])].reverse().find(id => !drafts.has(id)) ?? last.id;
    }, [currentStore]);
    // Tasks that need the agent with no run following them wake it: one follow-up for all of them, continuing the thread
    // of the run that started the latest. Held while a run works, a message is queued, or the user writes one (their
    // message then delivers the news, with the request's task note).
    const composing = chatPrompt.trim().length > 0 || attachedImages.length > 0 || attachedFiles.length > 0;
    useTaskWakeUps(agentWorking || !!analystChatPending || workspaceReadOnly || composing, due => {
        const latest = [...due].sort((left, right) => (left.ended ?? left.started) - (right.ended ?? right.started)).at(-1)!;
        dispatch(dfActions.queueAnalystTask({ ...taskWakeRequest(due, t), images: [], attachments: [], auto: 'task-wake',
            taskIds: due.map(task => task.id), parentNodeId: runThreadEnd(latest.conversation_id) }));
    });
    // Ask the agent how the tasks are going (Check in by Stop, or the task list): a working run is asked without being
    // stopped; otherwise the app sends it a follow-up.
    const [checkInSent, setCheckInSent] = useState(false);
    const sessionTasksRunning = backgroundTasks.some(task => task.status === 'running');
    const askForUpdate = useCallback(() => {
        const conversationId = agentActionIdRef.current;
        if (isChatFormulating && conversationId) {
            setCheckInSent(true);
            void checkInAgent(conversationId);
            setTimeout(() => setCheckInSent(false), 8000);
            return;
        }
        const running = backgroundTasks.filter(task => task.status === 'running');
        dispatch(dfActions.queueAnalystTask({ ...taskUpdateRequest(t), images: [], attachments: [], auto: 'task-wake',
            taskIds: running.map(task => task.id), parentNodeId: runThreadEnd(running.at(-1)?.conversation_id) }));
    }, [isChatFormulating, backgroundTasks, runThreadEnd, dispatch, t]);


    // ── Focused text turn (design-docs/41) ──────────────────────────────────
    // A clarify / explain / delegate node the user has focused (by clicking its
    // thread card). It drives the overlay panel above the chat.
    const focusedTextTurn = focusedId?.type === 'text'
        ? textTurns.find(tt => tt.id === focusedId.textId)
        : undefined;
    // The calls of the viewed step, in order, to step through from its panel.
    const viewingStepTurn = viewingToolActivity ? textTurns.find(turn => turn.id === viewingToolActivity.nodeId)
        ?? draftNodes.find(draft => draft.id === viewingToolActivity.nodeId)?.derive : undefined;
    const viewingStepCalls = viewingStepTurn ? activityCallsOf(viewingStepTurn) : [];
    const selectedExecution = viewingStepCalls.find(call => call.id === viewingToolActivity?.execution.id)
        ?? viewingToolActivity?.execution;
    const focusedTextTurnContent = focusedTextTurn
        ? explanationContent(focusedTextTurn.content)
        : '';
    const focusedTextTurnUsesCanvas = !!focusedTextTurn && (focusedTextTurn.textKind === 'explain' || focusedTextTurn.answered)
        && !focusedTextTurn.form && !focusedTextTurn.dataOperation
        && canvasTarget?.type === 'text' && canvasTarget.textId === focusedTextTurn.id;
    // A form turn with nothing to say (a connected source the agent showed) is all on the canvas: no empty panel.
    const focusedTextTurnHasPanel = !!focusedTextTurn && !focusedTextTurnUsesCanvas
        && (!!focusedTextTurnContent.trim() || focusedTextTurn.form?.kind === 'signin'
            || (focusedTextTurn.textKind === 'clarify' && !focusedTextTurn.answered && !!focusedTextTurn.options?.length));
    const focusedDraft = focusedId?.type === 'draft'
        ? draftNodes.find(draft => draft.id === focusedId.draftId
            && (draft.derive?.status === 'error' || draft.derive?.status === 'interrupted'))
        : undefined;
    // A run's later steps follow its own outputs, so the request that started it
    // is the nearest user message before the draft.
    const runRequestOf = (draft: DraftNode): { id: string; prompt: string } | undefined => {
        for (const nodeId of threadGraph.ancestors(draft.id)) {
            const prompt = textTurns.find(item => item.id === nodeId)?.prompt;
            if (prompt) return { id: nodeId, prompt };
        }
        return undefined;
    };
    const focusedDraftRequest = focusedDraft ? runRequestOf(focusedDraft) : undefined;
    const focusedDraftPrompt = focusedDraftRequest?.prompt || '';
    /**
     * A retry starts the request over, so the agent steps the cut-off attempt left after its
     * last result are redone; drop them and retry from what remains. Returns the retry's parent.
     */
    const dropLeftoverSteps = (draft: DraftNode): string => {
        let nodeId = draft.parentNodeId;
        let childId = draft.id;
        const leftovers: string[] = [];
        for (;;) {
            const turn = textTurns.find(item => item.id === nodeId);
            const leftover = !!turn && !turn.prompt && !turn.form && !turn.dataOperation && !turn.workflow
                && !turn.options?.length && turn.answered === undefined
                && !!(turn.executions?.length || turn.toolCalls?.length || turn.progressSteps?.length)
                && threadGraph.childrenOf(turn.id).every(node => node.id === childId);
            if (!turn || !leftover) break;
            leftovers.push(turn.id);
            childId = turn.id;
            nodeId = turn.parentNodeId;
        }
        leftovers.forEach(id => dispatch(dfActions.removeTextTurn(id)));
        return nodeId;
    };
    const focusedDraftError = focusedDraft
        ? [...(focusedDraft.derive.trigger.interaction || [])].reverse().find(entry => entry.role === 'error')?.content
            || (focusedDraft.derive.status === 'interrupted'
                ? 'Interrupted by page refresh. You can retry or delete this step.'
                : 'This analysis run failed.')
        : '';

    // Reset accumulated answers when the focused clarify turn changes.
    useEffect(() => {
        if (focusedTextTurn) { setClarifyAnswers({}); textTurnSubmittedRef.current = null; }
    }, [focusedTextTurn?.id]);

    // A message read in full: its thread's chat view, brought to that message.
    const openTurnInChat = (turnId: string) => {
        const thread = threadOfNode(threadGraph, turnId);
        dispatch(dfActions.setFocused({ type: 'conversation', tableId: thread?.key ?? turnId, anchorId: turnId,
            ...(thread ? { nodeIds: threadChatNodeIds(threadGraph, thread) } : {}) }));
    };
    // Closing a message or a stopped step returns to what the canvas showed for it: the item it follows,
    // or the chart or app its run brought into view (design-docs/58, rule 2).
    const closeTextTurn = useCallback(() => {
        if (!focusedTextTurn) return;
        dispatch(dfActions.setFocused(canvasBehindMessage(currentStore.getState() as DataFormulatorState, focusedTextTurn.id)));
    }, [currentStore, dispatch, focusedTextTurn]);

    const closeFocusedDraft = useCallback(() => {
        if (!focusedDraft) return;
        dispatch(dfActions.setFocused(canvasBehindMessage(currentStore.getState() as DataFormulatorState, focusedDraft.id)));
    }, [currentStore, dispatch, focusedDraft]);

    // Answer a focused clarify turn. Resumes the run iff the turn carries the
    // backend's opaque resume token (§12); otherwise a fresh turn. The turn stays
    // in the thread as the record and the run starts (overlay hides).
    const submitTextTurnAnswer = useCallback((responses: ClarificationResponse[]) => {
        const turn = focusedTextTurn;
        if (!turn) return;
        const displayPrompt = formatClarificationResponses(responses);
        // Lock this clarify: it's answered once, then read-only. A later response
        // is a NEW conversation, not a re-answer (design-docs/41).
        dispatch(dfActions.updateTextTurn({ id: turn.id, answered: true }));
        // Continue the conversation from THIS turn (design-docs/42): the run's
        // chain starts here, so the produced table threads under it. Include the
        // resume trajectory iff the backend stamped one.
        const ctx = {
            parentNodeId: turn.id,
            ...(turn.resume
                ? {
                    trajectory: turn.resume.trajectory,
                    completedStepCount: turn.resume.completedStepCount,
                    actionId: turn.actionId || '',
                    lastCreatedTableId: null,
                    ...(turn.resume.operationId && responses[0]?.value
                        ? { interactionResponse: responses[0].value === 'elaborate'
                            ? { operation_id: turn.resume.operationId, action: 'elaborate' as const }
                            : { operation_id: turn.resume.operationId, plan_id: responses[0].value } }
                        : {}),
                }
                : {}),
        };
        exploreFromChat(displayPrompt, ctx);
        focusCanvasAfterReply();
    }, [exploreFromChat, focusedTextTurn, dispatch, focusCanvasAfterReply]);

    // Record a clicked option / typed answer inside a FOCUSED clarify turn's
    // panel (design-docs/41). Auto-submits when every question is answered by
    // a clicked option.
    const handleSelectTextTurnAnswer = useCallback((questionIndex: number, response: ClarificationResponse, autoSubmit: boolean = true) => {
        const turn = focusedTextTurn;
        const questions = turn?.options;
        if (!turn || !questions) return;
        if (textTurnSubmittedRef.current === turn.id) return;
        const newAnswers = { ...clarifyAnswers, [questionIndex]: response };
        setClarifyAnswers(newAnswers);
        if (questionIndex === 0 && turn.dataOperation?.plans.some(plan => plan.id === response.value)) {
            dispatch(dfActions.updateTextTurn({
                id: turn.id,
                dataOperation: { ...turn.dataOperation, selectedPlanId: response.value },
            }));
        }
        const allAnswered = questions.every((_q, idx) => !!newAnswers[idx]);
        const allOptions = questions.every((_q, idx) => newAnswers[idx]?.source === 'option');
        if (allAnswered && allOptions && autoSubmit) {
            textTurnSubmittedRef.current = turn.id;
            const responses: ClarificationResponse[] = questions.map((_q, idx) => newAnswers[idx]);
            submitTextTurnAnswer(responses);
        }
    }, [focusedTextTurn, clarifyAnswers, submitTextTurnAnswer, dispatch]);

    // Clear a question's recorded answer (the user started editing its field).
    const handleClearTextTurnAnswer = useCallback((questionIndex: number) => {
        setClarifyAnswers(prev => {
            if (!(questionIndex in prev)) return prev;
            const next = { ...prev };
            delete next[questionIndex];
            return next;
        });
        if (questionIndex === 0 && focusedTextTurn?.dataOperation) {
            dispatch(dfActions.updateTextTurn({
                id: focusedTextTurn.id,
                dataOperation: { ...focusedTextTurn.dataOperation, selectedPlanId: undefined },
            }));
        }
    }, [focusedTextTurn, dispatch]);

    const inputBox = (
        <>
        <Card ref={inputCardRef} variant="outlined" {...fileDropHandlers} sx={{
            display: 'flex', flexDirection: 'column',
            // No bottom margin: the box ends level with the canvas beside it.
            mx: 1, mb: 0, mt: 0.5,
            px: 1.25, pt: 1, pb: 0.5,
            borderRadius: cardRadius('12px'),
            // Standard single-tone input style (matches AgentChatInput): a
            // solid divider border that turns the accent color on focus.
            // The workspace's one strong frame when the contrast is sharp; the canvas beside it stays a step lighter.
            border: `1px solid ${lineColor(theme, 0.12)}`,
            outline: 'none',
            position: 'relative',
            overflow: agentWorking ? 'hidden' : 'visible',
            flexShrink: 0,
            transition: transition.fast,
            borderColor: chatInputFocused ? theme.palette.primary.main : lineColor(theme, 0.12),
            backgroundColor: theme.palette.background.paper,
            // Neutral elevation shadow recipe shared with AgentChatInput;
            // hover lifts the card a touch without shifting any colors.
            // Sharp: flat, its outline is enough; focus is a crisp blue edge.
            boxShadow: chatInputFocused
                ? inputFocusShadow(theme)
                : ambientShadow('0 1px 6px rgba(32, 33, 36, 0.10), 0 1px 2px rgba(32, 33, 36, 0.06)'),
            '&:hover': {
                boxShadow: chatInputFocused
                    ? inputFocusShadow(theme)
                    : ambientShadow('0 2px 10px rgba(32, 33, 36, 0.14), 0 1px 3px rgba(32, 33, 36, 0.08)'),
            },
        }}
        >
            <FileDropOverlay active={fileDragActive} zIndex={5} />
            {viewingToolActivity && selectedExecution && <ToolActivityPanel key={`${viewingToolActivity.nodeId}-${selectedExecution.id}`}
                execution={selectedExecution}
                calls={viewingStepCalls}
                onSelect={execution => window.dispatchEvent(new CustomEvent('df-view-tool-activity',
                    { detail: { nodeId: viewingToolActivity.nodeId, execution } }))}
                onClose={() => setViewingToolActivity(null)} />}
            {!viewingToolActivity && chatWorkflow && (chatWorkflow.workflow?.status === 'running' || focusedId !== submittedPanelFocus) && <WorkflowProgress key={chatWorkflow.id} turn={chatWorkflow} interactionOnly
                onCloseInteraction={() => setSubmittedPanelFocus(focusedId)} />}
            {/* Focused text turn (design-docs/41): a clarify / explain node the
                user focused by clicking its thread card. An OPEN clarify gets
                the interactive panel; an ANSWERED clarify or any explanation is
                read-only (question → answer). Gated to not overlap the legacy
                live pause. Stays visible while a run is in flight so the user
                can keep reading what they focused. */}
            {!viewingToolActivity && !chatWorkflow && streamingAnswer !== null && (
                <ExplanationPanel key="streaming-answer" content={streamingAnswer}
                    onClose={() => streamingAnswerDismissRef.current()} />
            )}
            {!viewingToolActivity && !chatWorkflow && streamingAnswer === null && focusedTextTurn && focusedId !== submittedPanelFocus && focusedTextTurnHasPanel && (
                (focusedTextTurn.textKind === 'clarify' && !focusedTextTurn.answered && focusedTextTurn.options && focusedTextTurn.options.length > 0) ? (
                    // Desaturated rather than dimmed — opacity would blend it
                    // toward the background and just read as dark.
                    <Box sx={agentWorking ? { pointerEvents: 'none', filter: 'grayscale(1)' } : undefined}>
                        <ClarificationPanel
                            questions={focusedTextTurn.options}
                            dataOperation={focusedTextTurn.dataOperation}
                            variant="clarify"
                            selectedAnswers={clarifyAnswers}
                            onSelectAnswer={handleSelectTextTurnAnswer}
                            onClearAnswer={handleClearTextTurnAnswer}
                            onSubmit={submitTextTurnAnswer}
                            onClose={() => closeTextTurn()}
                            onDelete={() => dispatch(dfActions.removeTextTurn(focusedTextTurn.id))}
                        />
                    </Box>
                ) : (
                    <ExplanationPanel
                        key={focusedTextTurn.id}
                        content={focusedTextTurnContent}
                        onClose={() => closeTextTurn()}
                        onDelete={() => dispatch(dfActions.removeTextTurn(focusedTextTurn.id))}
                        onOpen={() => openTurnInChat(focusedTextTurn.id)}
                    >
                        {/* A sign-in request is answered here, in the agent's message (design-docs/72). */}
                        {focusedTextTurn.form?.kind === 'signin' && <SignInFormCard key={`signin-${focusedTextTurn.id}`}
                            turn={focusedTextTurn} form={focusedTextTurn.form} embedded />}
                    </ExplanationPanel>
                )
            )}
            {!viewingToolActivity && focusedDraft && (
                <FailedDraftPanel
                    prompt={focusedDraftPrompt}
                    error={focusedDraftError}
                    retryDisabled={agentWorking || !focusedDraftPrompt}
                    onClose={closeFocusedDraft}
                    onRetry={() => exploreFromChat(focusedDraftPrompt, {
                        parentNodeId: dropLeftoverSteps(focusedDraft),
                        sourceTableIds: focusedDraft.derive.source,
                        retry: true,
                    }, undefined, sentAttachmentsRef.current.get(focusedDraftRequest!.id) ?? { images: [], files: [] })}
                />
            )}
            {/* Background tasks stay in reach above the input, over the working veil. */}
            <BackgroundTasksPill requestOf={taskRequestOf} onAskUpdate={askForUpdate} sx={{ display: 'flex', px: 0.5, pb: 0.5, position: 'relative', zIndex: 3 }} />
            <StopAgentDialog open={stopDialogOpen} tasks={runTasks} onClose={() => setStopDialogOpen(false)}
                onStop={ids => { setStopDialogOpen(false); void stopBackgroundTasks(ids); stopAgentNow(); }} />
            {/* Input area wrapper */}
            <Box sx={{ position: 'relative' }}>
            {/* Chips only for context the user added: @-mentioned tables and attached images or files, as in
                chat and coding agents, and an earlier result the request is about. The table in view is implied
                (the canvas tab names it) and is still sent. */}
            {(shownReference || mentionedChipIds.length > 0 || attachedImages.length > 0 || attachedFiles.length > 0) && !agentWorking && (
                <Box sx={{ display: 'flex', flexWrap: 'wrap', alignItems: 'center', gap: '3px', px: 0.5, pb: '2px' }}>
                    {/* The earlier result being asked about; sent as part of the message. */}
                    {shownReference && <Chip
                        size="small"
                        data-ask-reference
                        icon={<ThreadReferenceIcon reference={shownReference} />}
                        label={shownReference.label}
                        onDelete={() => setDroppedReference(`${shownReference.kind}:${shownReference.id}`)}
                        sx={{
                            height: 20,
                            fontSize: textVar.xxs,
                            maxWidth: 220,
                            color: theme.palette.text.secondary,
                            backgroundColor: ink(0.04),
                            border: 'none',
                            borderRadius: 1,
                            '& .MuiChip-label': { px: '4px', overflow: 'hidden', textOverflow: 'ellipsis' },
                            '& .MuiChip-icon': { ml: '4px', mr: '-2px', color: theme.palette.text.secondary },
                            '& .MuiChip-deleteIcon': { fontSize: iconVar.xs, color: theme.palette.text.disabled, mr: '2px' },
                        }}
                    />}
                    {mentionedChipIds.map(id => {
                        const tbl = tables.find(t => t.id === id);
                        return (
                            <Chip
                                key={id}
                                size="small"
                                label={`@${tbl?.displayId || id}`}
                                onDelete={() => setMentionedTableIds(prev => prev.filter(mid => mid !== id))}
                                sx={{
                                    height: 20,
                                    fontSize: textVar.xxs,
                                    color: theme.palette.text.secondary,
                                    backgroundColor: ink(0.04),
                                    border: 'none',
                                    borderRadius: 1,
                                    '& .MuiChip-label': { px: '6px' },
                                    '& .MuiChip-deleteIcon': { fontSize: iconVar.xs, color: theme.palette.text.disabled, mr: '2px' },
                                }}
                            />
                        );
                    })}
                    {attachedImages.map((_, idx) => (
                        <Chip
                            key={`img-${idx}`}
                            size="small"
                            icon={<Box component="img" src={attachedImages[idx].url} sx={{ width: 14, height: 14, objectFit: 'cover', borderRadius: '2px' }} />}
                            label={`image${attachedImages.length > 1 ? idx + 1 : ''}`}
                            onDelete={() => setAttachedImages(prev => prev.filter((_, i) => i !== idx))}
                            sx={{
                                height: 20,
                                fontSize: textVar.xxs,
                                color: theme.palette.text.secondary,
                                backgroundColor: ink(0.04),
                                border: 'none',
                                borderRadius: 1,
                                '& .MuiChip-label': { px: '4px' },
                                '& .MuiChip-icon': { ml: '4px', mr: '-2px' },
                                '& .MuiChip-deleteIcon': { fontSize: iconVar.xs, color: theme.palette.text.disabled, mr: '2px' },
                            }}
                        />
                    ))}
                    {attachedFiles.map((file, idx) => (
                        <Chip
                            key={`file-${idx}`}
                            size="small"
                            icon={<InsertDriveFileOutlinedIcon sx={{ fontSize: iconVar.sm }} />}
                            label={file.name}
                            onDelete={() => setAttachedFiles(prev => prev.filter((_, i) => i !== idx))}
                            sx={{
                                height: 20,
                                fontSize: textVar.xxs,
                                maxWidth: 160,
                                color: theme.palette.text.secondary,
                                backgroundColor: ink(0.04),
                                border: 'none',
                                borderRadius: 1,
                                '& .MuiChip-label': { px: '4px', overflow: 'hidden', textOverflow: 'ellipsis' },
                                '& .MuiChip-icon': { ml: '4px', mr: '-2px' },
                                '& .MuiChip-deleteIcon': { fontSize: iconVar.xs, color: theme.palette.text.disabled, mr: '2px' },
                            }}
                        />
                    ))}
                </Box>
            )}
            {/* @-mention dropdown */}
            <Popper open={mentionDropdownOpen} anchorEl={inputCardRef.current} placement="top-start" style={{ zIndex: 1300 }}>
                <Paper elevation={4} sx={{ maxHeight: 240, overflow: 'auto', minWidth: 220, maxWidth: 360, mb: 0.5 }}>
                    <MenuList dense sx={{ py: 0.5 }} aria-label={t('chartRec.mentionTable')}>
                        {mentionCandidates.filter(candidate => candidate.inContext).map(candidate => (
                            <MenuItem key={candidate.id} disabled sx={{ fontSize: textVar.xs, py: 0.5, gap: 1, '&.Mui-disabled': { opacity: 0.7 } }}>
                                <Box component="span" sx={{ flex: 1, minWidth: 0, overflow: 'hidden', textOverflow: 'ellipsis' }}>✓ @{candidate.name}</Box>
                                <Box component="span" sx={{ color: 'text.secondary', flexShrink: 0 }}>{t('chartRec.mentionInContext')}</Box>
                            </MenuItem>
                        ))}
                        {mentionAvailableTables.map((candidate, idx) => (
                            <MenuItem
                                key={candidate.id}
                                selected={idx === mentionHighlightIdx}
                                sx={{ fontSize: textVar.xs, py: 0.5, gap: 1 }}
                                onClick={() => confirmMention(candidate.id)}
                            >
                                <Box component="span" sx={{ flex: 1, minWidth: 0, overflow: 'hidden', textOverflow: 'ellipsis' }}>@{candidate.name}</Box>
                                <Box component="span" sx={{ color: 'text.secondary', flexShrink: 0 }}>{t(`chartRec.mentionGroup.${candidate.group}`)}</Box>
                            </MenuItem>
                        ))}
                        {mentionCandidates.length === 0 && <MenuItem disabled sx={{ fontSize: textVar.xs, py: 0.5 }}>
                            {t(tables.length === 0 ? 'chartRec.mentionNoTables' : 'chartRec.mentionNoMatch')}
                        </MenuItem>}
                    </MenuList>
                </Paper>
            </Popper>
            <TextField
                variant="standard"
                sx={{
                    flex: 1,
                    "& .MuiInput-input": { fontSize: textVar.sm, lineHeight: 1.5 },
                    "& .MuiInput-underline:before": { borderBottom: 'none !important' },
                    "& .MuiInput-underline:hover:not(.Mui-disabled):before": { borderBottom: 'none !important' },
                    "& .MuiInput-underline:after": { borderBottom: 'none !important' },
                    "& .MuiInputBase-root": { borderBottom: 'none !important' },
                    ...(agentWorking ? {
                        "& .MuiInput-input": { fontSize: textVar.sm, lineHeight: 1.5, color: 'text.disabled' },
                    } : {}),
                }}
                onChange={(event: any) => {
                    if (agentWorking) return;
                    const val = event.target.value;
                    // Open dropdown when @ is typed
                    if (!mentionDropdownOpen && val.includes('@')) {
                        const lastAt = val.lastIndexOf('@');
                        const afterAt = val.slice(lastAt + 1);
                        // Only open if @ is at end or followed by partial filter (no space yet)
                        if (!afterAt.includes(' ')) {
                            setMentionDropdownOpen(true);
                            setMentionHighlightIdx(0);
                        }
                    }
                    // Close dropdown if no active @ remaining
                    if (mentionDropdownOpen) {
                        const lastAt = val.lastIndexOf('@');
                        if (lastAt < 0 || val.slice(lastAt + 1).includes(' ')) {
                            setMentionDropdownOpen(false);
                            setMentionHighlightIdx(0);
                        }
                    }
                    // Remove mentioned tables whose @name is no longer in the text
                    setMentionedTableIds(prev => prev.filter(id => {
                        const tbl = tables.find(t2 => t2.id === id);
                        const name = tbl?.displayId || id;
                        return val.includes(`@${name}`);
                    }));
                    setChatPrompt(val);
                }}
                onKeyDown={(event: any) => {
                    // Keys pressed while an IME composes belong to the IME (see AgentChatInput).
                    if (event.nativeEvent?.isComposing || event.keyCode === 229) return;
                    // @-mention keyboard navigation
                    if (mentionDropdownOpen && mentionAvailableTables.length > 0) {
                        if (event.key === 'ArrowDown') {
                            event.preventDefault();
                            setMentionHighlightIdx(prev => Math.min(prev + 1, mentionAvailableTables.length - 1));
                            return;
                        }
                        if (event.key === 'ArrowUp') {
                            event.preventDefault();
                            setMentionHighlightIdx(prev => Math.max(prev - 1, 0));
                            return;
                        }
                        if (event.key === 'Tab' || event.key === 'Enter') {
                            event.preventDefault();
                            confirmMention(mentionAvailableTables[mentionHighlightIdx].id);
                            return;
                        }
                        if (event.key === 'Escape') {
                            event.preventDefault();
                            setMentionDropdownOpen(false);
                            setMentionHighlightIdx(0);
                            return;
                        }
                    }
                    if (event.key === 'Tab' && !event.shiftKey && chatPrompt.trim() === '' && !agentWorking) {
                        event.preventDefault();
                        setChatPrompt(t(inputTables.length === 0 && !hasFocusedExternalReference
                            ? 'chartRec.emptyAnalysisInputsPrompt'
                            : 'chartRec.threadExplorePrompt'));
                    }
                    if (event.key === 'Enter' && !event.shiftKey) {
                        event.preventDefault();
                        if (canSend && !agentWorking) {
                            submitChat(chatPrompt);
                        }
                    }
                }}
                onPaste={handlePaste}
                onFocus={() => {
                    setChatInputFocused(true);
                    // Notify the parent (DataThread) that the chat input was
                    // focused.  The parent's scroll-to-target effect handles
                    // the actual scroll based on focusedId / clarify state.
                    onInputFocus?.();
                }}
                onBlur={() => setChatInputFocused(false)}
                slotProps={{ 
                    inputLabel: { shrink: true },
                    input: { readOnly: agentWorking },
                }}
                inputRef={chatInputRef}
                value={chatPrompt}
                disabled={workspaceReadOnly}
                placeholder={
                    inputTables.length === 0 && !hasFocusedExternalReference
                            ? t('chartRec.emptyAnalysisInputsPlaceholder')
                            : t(hasFocusedExternalReference || inputTables.length === 1 ? 'chartRec.explorePlaceholderSingleTable' : 'chartRec.explorePlaceholder')
                }
                fullWidth
                multiline
                minRows={2}
                maxRows={6}
            />
            <Box sx={{ display: 'flex', flexDirection: 'row', alignItems: 'center', justifyContent: 'space-between', gap: 0.5 }}>
                {/* Action buttons */}
                <Box sx={{ display: 'flex', flexDirection: 'row', alignItems: 'center', gap: 0.5, flexWrap: 'wrap', minWidth: 0, flex: 1 }}>
                    <input
                        ref={fileInputRef}
                        type="file"
                        multiple
                        style={{ display: 'none' }}
                        onChange={(e) => { handleAttachFiles(e.target.files); if (e.target) e.target.value = ''; }}
                    />
                    <Tooltip title="Attach file">
                        <span>
                            <IconButton size="small" aria-label="Attach file"
                                disabled={workspaceReadOnly || agentWorking || attachmentUploads > 0}
                                onClick={() => fileInputRef.current?.click()}>
                                {attachmentUploads > 0 ? <CircularProgress size={16} /> : <AttachFileIcon sx={{ fontSize: iconVar.lg }} />}
                            </IconButton>
                        </span>
                    </Tooltip>
                    <ToolsAccessButton />
                </Box>
                <Box sx={{ display: 'flex', flexDirection: 'row', alignItems: 'center', gap: 0.25, flexShrink: 0 }}>
                {agentWorking ? (
                    <CircularProgress size={18} sx={{ m: 0.5 }} />
                ) : (
                    <>
                        <Tooltip title={t('chartRec.quickActions')}>
                            <span>
                                <IconButton
                                    size="small"
                                    sx={{ p: 0.5, color: theme.palette.text.secondary }}
                                    aria-label={t('chartRec.quickActions')}
                                    aria-haspopup="menu"
                                    aria-expanded={!!quickActionAnchor}
                                    disabled={workspaceReadOnly || agentWorking || attachmentUploads > 0}
                                    onClick={event => setQuickActionAnchor(event.currentTarget)}
                                >
                                    <EditOutlinedIcon sx={{ fontSize: iconVar.lg }} />
                                </IconButton>
                            </span>
                        </Tooltip>
                        <Menu anchorEl={quickActionAnchor} open={!!quickActionAnchor} onClose={() => setQuickActionAnchor(null)}
                            anchorOrigin={{ vertical: 'top', horizontal: 'right' }}
                            transformOrigin={{ vertical: 'bottom', horizontal: 'right' }}
                            sx={{ '& .MuiMenu-paper': { mt: -0.5 }, '& .MuiMenuItem-root': { fontSize: textVar.sm } }}>
                            <MenuItem onClick={() => {
                                setQuickActionAnchor(null);
                                submitChat(t('chartRec.reportConversationPrompt'));
                            }}>
                                <Box component="span" sx={menuIconSlotSx}><ReportIcon /></Box>{t('chartRec.writeReport')}
                            </MenuItem>
                            <MenuItem onClick={() => {
                                setQuickActionAnchor(null);
                                submitChat(t('chartRec.appConversationPrompt'));
                            }}>
                                {/* Apps are React files, so they take the React file glyph, as in the thread and tabs. */}
                                <Box component="span" sx={menuIconSlotSx}><FileTypeIcon path="app.app.jsx" size="1em" /></Box>{t('chartRec.createApp')}
                            </MenuItem>
                            <MenuItem onClick={() => {
                                setQuickActionAnchor(null);
                                exploreFromChat(WORKFLOW_AUTHORING_PROMPT, { authorWorkflow: true });
                            }}>
                                <Box component="span" sx={menuIconSlotSx}><WorkflowIcon running={false} size="1.2em" showTooltip={false} /></Box>{t('chartRec.createWorkflow')}
                            </MenuItem>
                        </Menu>
                        <Tooltip title={t('chartRec.getIdeaSuggestions')}>
                            <span>
                                <IconButton
                                    size="small"
                                    sx={{ p: 0.5, color: theme.palette.primary.main }}
                                    aria-label={t('chartRec.getIdeaSuggestions')}
                                    disabled={workspaceReadOnly || (!focusedTableId && !hasFocusedExternalReference) || agentWorking}
                                    onClick={() => submitChat(t('chartRec.exploreIdeasPrompt'), t('chartRec.askedForRecommendations'))}
                                >
                                    <TipsAndUpdatesIcon sx={{ fontSize: iconVar.lg }} />
                                </IconButton>
                            </span>
                        </Tooltip>
                        <Tooltip title={t('chartRec.explore')}>
                            <span>
                                <IconButton
                                    size="small"
                                    aria-label={t('chartRec.explore')}
                                    disabled={!canSend}
                                    onClick={() => {
                                        submitChat(chatPrompt);
                                    }}
                                    // When the user has typed text, promote
                                    // the arrow to a contained primary
                                    // affordance so it reads as the active
                                    // submit action. Otherwise stay as a
                                    // quiet outlined icon button.
                                    sx={{
                                        p: 0,
                                        width: 28, height: 28,
                                        bgcolor: canSend ? 'primary.main' : 'transparent',
                                        color: canSend ? 'common.white' : 'primary.main',
                                        '&:hover': {
                                            bgcolor: canSend ? 'primary.dark' : 'transparent',
                                        },
                                        '&.Mui-disabled': {
                                            bgcolor: 'transparent',
                                            color: 'text.disabled',
                                        },
                                    }}
                                >
                                    <ArrowUpwardRoundedIcon sx={{ fontSize: iconVar.lg }} />
                                </IconButton>
                            </span>
                        </Tooltip>
                    </>
                )}
                </Box>
            </Box>
            {/* Scoped to the input area, not the whole card, so a focused
                explanation / clarification panel above stays readable. Bleeds
                past the card's padding so the veil and its progress bar still
                meet the card edge — the card clips it to the rounded corner. */}
            {agentWorking && (
                <AgentWorkingOverlay 
                    message={pendingView?.label ?? draftNodes.find(d => d.derive?.status === 'running' && draftBelongsToFocusedThread(d))
                            ?.derive?.runningPlan}
                    theme={theme}
                    color={'primary'}
                    onCancel={cancelAgent}
                    // While the session's tasks run, the user can ask the working run for an update without stopping it.
                    checkIn={sessionTasksRunning && isChatFormulating ? { onCheckIn: askForUpdate, sent: checkInSent } : undefined}
                    latest={{ count: unseenResults.count, onShow: showLatestResult }}
                    sx={{
                        left: -10, right: -10, bottom: -4, borderRadius: 0,
                        // With nothing above it, cover the card's top padding too
                        // so the veil fills the card exactly as it used to.
                        ...((focusedTextTurnHasPanel || focusedDraft || viewingToolActivity)
                            ? {}
                            : { top: -8 }),
                    }}
                />
            )}
            </Box>
        </Card>
        </>
    );

    // ── Getting-started guidance ─────────────────────────────────────
    // When a root table is focused, show a muted row of AI-generated starter
    // questions tailored to that table (see the trigger effect above — each
    // table has its own set, plus an optional cross-table question). Clicking
    // a chip runs it; clicking the lightning bolt collapses/expands the row.
    const focusedStarterEntry = focusedRootTableId ? starterQuestions[focusedRootTableId] : undefined;
    const focusedStarterStatus = focusedRootTableId ? starterQuestionsStatus[focusedRootTableId] : undefined;
    const focusedStarterFresh = !!focusedStarterEntry && focusedStarterEntry.signature === rootTableSignature;
    const starterLoading = !!focusedRootTableId && (!focusedStarterFresh || focusedStarterStatus === 'loading');

    const showGettingStarted = !!focusedRootTableId
        && !workspaceReadOnly
        && !chatWorkflow
        && !agentWorking
        && !focusedTextTurn
        && !focusedDraft
        && (starterLoading || (focusedStarterEntry?.questions?.length ?? 0) > 0);

    const starterChipSx = {
        height: 24, borderRadius: 1.5, fontSize: textVar.xs,
        color: 'text.secondary',
        backgroundColor: 'transparent',
        border: `1px solid ${borderColor.divider}`,
        // Cap a single chip to one column width minus the toggle icon, and
        // allow it to shrink (flex) when the row would otherwise overflow.
        maxWidth: CARD_WIDTH - STARTER_ICON_WIDTH,
        minWidth: 0,
        flexShrink: 1,
        '& .MuiChip-label': {
            px: '8px',
            overflow: 'hidden',
            textOverflow: 'ellipsis',
            whiteSpace: 'nowrap',
        },
        '&:hover': {
            backgroundColor: alpha(theme.palette.text.primary, 0.04),
            color: 'text.primary',
            borderColor: alpha(theme.palette.text.primary, 0.24),
        },
    } as const;

    const gettingStartedBlock = showGettingStarted ? (
        <Box sx={{ mx: 1, mb: 0.75, px: 0.5, display: 'flex', alignItems: 'center', gap: 0.25, overflow: 'hidden' }}>
            <Tooltip title={t(starterCollapsed ? 'chartRec.expandStarters' : 'chartRec.collapseStarters', { defaultValue: starterCollapsed ? 'Show suggestions' : 'Hide suggestions' })}>
                <IconButton
                    size="small"
                    onClick={() => setStarterCollapsed(c => !c)}
                    sx={{
                        flexShrink: 0,
                        p: 0.5, borderRadius: 1.5, color: 'text.disabled',
                        transition: 'background-color 0.15s, color 0.15s',
                        '&:hover': { color: 'text.secondary', backgroundColor: alpha(theme.palette.text.primary, 0.06) },
                    }}
                >
                    <BoltIcon sx={{ fontSize: iconVar.md }} />
                </IconButton>
            </Tooltip>
            {starterCollapsed && (
                <Typography
                    onClick={() => setStarterCollapsed(false)}
                    sx={{ fontSize: textVar.xs, color: 'text.disabled', cursor: 'pointer', '&:hover': { color: 'text.secondary' } }}
                >
                    {t('chartRec.expandStarters', { defaultValue: 'Show suggestions' })}
                </Typography>
            )}
            <Collapse
                orientation="horizontal"
                in={!starterCollapsed}
                timeout={200}
                sx={{
                    minWidth: 0,
                    flexShrink: 1,
                    '& .MuiCollapse-wrapperInner': { display: 'flex', alignItems: 'center', gap: 0.5, flexWrap: 'nowrap', minWidth: 0 },
                }}
            >
                {starterLoading
                    ? <CircularProgress size={13} thickness={5} sx={{ color: 'text.disabled', mx: 0.5 }} />
                    : (focusedStarterEntry?.questions ?? []).map((q, i) => (
                        <StarterChip
                            key={i}
                            label={q}
                            onClick={() => submitChat(q)}
                            sx={starterChipSx}
                        />
                    ))
                }
            </Collapse>
        </Box>
    ) : null;

    // ── Example-session follow-ups ───────────────────────────────────
    // A callout when an example session opens: the user can continue the
    // analysis with their own question or click one of these. It floats above
    // the panes, starting over the input and reaching across into the canvas,
    // with its pointer on the input.
    // Styled by the look: a soft, shadowed bubble, or (sharp) a flat square box in the frame grey; a tail at its
    // bottom left points at the input either way.
    const calloutFill = theme.palette.background.paper;
    const calloutText = theme.palette.text.primary;
    const calloutLine = frameColor(theme, 0.08);
    const calloutShadow = ambientShadow('0 8px 24px rgba(32, 33, 36, 0.14), 0 2px 6px rgba(32, 33, 36, 0.08)');
    const calloutPillShadow = ambientShadow('0 4px 12px rgba(32, 33, 36, 0.14), 0 1px 3px rgba(32, 33, 36, 0.08)');
    const showFollowUps = !!exampleFollowUps && !workspaceReadOnly && !chatWorkflow && !agentWorking;
    const followUpsBlock = showFollowUps && exampleFollowUps ? (
        <Popper open={!!followUpsAnchor} anchorEl={followUpsAnchor} placement="top-start" style={{ zIndex: 1250 }}
            modifiers={[{ name: 'offset', options: {
                // Open beside a narrow chat pane, the hint sits mostly over the canvas (about 30% over the pane,
                // 70% beyond), so it leaves the latest thread items in view; over a wide, centred input (an empty
                // session) it sits on the input's left edge. Its pointer stays on the input either way.
                offset: ({ reference, popper }: { reference: { width: number }; popper: { width: number } }) =>
                    followUpsFolded || reference.width >= popper.width
                    ? [20, followUpsFolded ? 6 : 12] : [Math.max(20, reference.width - 0.3 * popper.width), 12] } }, { name: 'preventOverflow', options: { padding: 12 } }, { name: 'flip', enabled: false }]}>
        <Box ref={followUpsRef}>
        {followUpsFolded ? <ButtonBase onClick={() => setFollowUpsFolded(false)} sx={{
            display: 'inline-flex', alignItems: 'center', gap: 0.5, pl: 1, pr: 1.25, py: 0.5, borderRadius: cardRadius('999px'),
            bgcolor: calloutFill, color: calloutText, border: `1px solid ${calloutLine}`, boxShadow: calloutPillShadow,
            fontFamily: 'inherit', fontSize: textVar.xs, fontWeight: weight(500),
            transition: 'box-shadow 0.15s ease, transform 0.15s ease',
            '&:hover, &.Mui-focusVisible': { boxShadow: calloutShadow, transform: hoverLift(1) },
        }}>
            <TipsAndUpdatesOutlinedIcon sx={{ fontSize: iconVar.sm, color: 'primary.main' }} />
            {t('chartRec.followUpsFolded', { defaultValue: 'Follow-up ideas' })}
        </ButtonBase> :
        <Box role="note" aria-label={t('chartRec.followUpsTitle', { defaultValue: 'Follow-up suggestions' })} sx={{
            position: 'relative', width: 'max-content', maxWidth: 'min(440px, calc(100vw - 32px))', boxSizing: 'border-box',
            px: 1.5, pt: 1, pb: 1.125, borderRadius: cardRadius('12px'),
            bgcolor: calloutFill, color: calloutText, border: `1px solid ${calloutLine}`, boxShadow: calloutShadow,
            animation: 'followUpsIn 0.22s ease-out',
            '@keyframes followUpsIn': { from: { opacity: 0, transform: 'translateY(4px)' }, to: { opacity: 1, transform: 'none' } },
            // The pointer toward the input box below, as on a tooltip arrow.
            '&::after': {
                content: '""', position: 'absolute', left: 24, bottom: -5, width: 8, height: 8, transform: 'rotate(45deg)',
                bgcolor: calloutFill, borderRight: `1px solid ${calloutLine}`, borderBottom: `1px solid ${calloutLine}`,
            },
        }}>
            <Box sx={{ display: 'flex', alignItems: 'flex-start', gap: 0.75 }}>
                <Typography sx={{ flex: 1, minWidth: 0, fontSize: textVar.xs, lineHeight: 1.5, color: 'text.secondary' }}>
                    {exampleFollowUps.intro || t('chartRec.followUpsBody', { defaultValue: 'Follow-ups:' })}
                </Typography>
                <Tooltip title={t('chartRec.followUpsDismiss', { defaultValue: 'Dismiss suggestions' })}>
                    <IconButton size="small" aria-label={t('chartRec.followUpsDismiss', { defaultValue: 'Dismiss suggestions' })}
                        onClick={() => dispatch(dfActions.setExampleFollowUps(undefined))}
                        sx={{ p: 0.25, mt: '-2px', mr: '-4px', color: alpha(calloutText, 0.4), flexShrink: 0,
                            '&:hover': { color: calloutText, bgcolor: alpha(calloutText, 0.12) } }}>
                        <CloseIcon sx={{ fontSize: iconVar.sm }} />
                    </IconButton>
                </Tooltip>
            </Box>
            <Box sx={{ mt: 0.25, display: 'flex', flexDirection: 'column', alignItems: 'flex-start' }}>
                {exampleFollowUps.questions.map(question => <ButtonBase key={question} onClick={() => submitChat(question)} sx={{
                    display: 'inline-flex', alignItems: 'baseline', gap: 0.5, py: 0.25, borderRadius: 1,
                    fontFamily: 'inherit', fontSize: textVar.xs, lineHeight: 1.45, textAlign: 'left',
                    color: 'text.primary',
                    '& .follow-up-arrow': { transition: 'transform 0.12s', color: 'text.secondary' },
                    '&:hover, &.Mui-focusVisible': { color: 'primary.main', textDecoration: 'underline', textUnderlineOffset: '2px' },
                    '&:hover .follow-up-arrow, &.Mui-focusVisible .follow-up-arrow': { transform: 'translateX(2px)', color: 'primary.main' },
                }}>
                    <ArrowForwardRoundedIcon className="follow-up-arrow" sx={{ fontSize: iconVar.xs, alignSelf: 'center', flexShrink: 0 }} />
                    {question}
                </ButtonBase>)}
            </Box>
        </Box>}
        </Box>
        </Popper>
    ) : null;

    return (
        <ClickAwayListener
            mouseEvent="onMouseDown"
            onClickAway={(e) => {
                // Click-elsewhere-to-close for a focused text turn's panel —
                // EXCEPT an active (unanswered) clarify, which must stay open
                // so the pending question isn't lost. Clicks on a thread card
                // switch focus normally, so ignore those here.
                if (!focusedTextTurn && !focusedDraft) return;
                // A form turn owns the canvas. Interacting with any field or
                // control there must keep both the form and its feedback open;
                // only either surface's explicit close button dismisses it.
                if (canvasTarget?.type === 'text'
                    && textTurns.some(turn => turn.id === canvasTarget.textId && turn.form)) return;
                // Long explanations also own the canvas. Clicking or selecting
                // their document content must not be interpreted as dismissing
                // the focused turn; the canvas close button owns that action.
                if (focusedTextTurnUsesCanvas) return;
                const isActiveClarify = focusedTextTurn?.textKind === 'clarify'
                    && !focusedTextTurn.answered
                    && (focusedTextTurn.options?.length ?? 0) > 0;
                if (isActiveClarify) return;
                // A pending sign-in stays too: the user often goes to the service's site and comes back.
                if (focusedTextTurn?.form?.kind === 'signin' && !focusedTextTurn.answered
                    && focusedTextTurn.form.signin.status === 'pending') return;
                const el = e.target as HTMLElement | null;
                if (el?.closest?.('[data-thread-item], .data-thread-card')) return;
                if (focusedDraft) closeFocusedDraft();
                else closeTextTurn();
            }}
        >
            {/* Shares its width with the thread block above (see tokens). */}
            <Box sx={{ width: '100%', maxWidth: conversationWidth, mx: 'auto' }}>
                {pendingMcp && <McpApprovalDialog key={pendingMcp.proposal.id}
                    proposal={pendingMcp.proposal}
                    onDecision={decision => {
                        const pending = pendingMcp;
                        setPendingMcp(null);
                        dispatch(dfActions.upsertTurnExecution({ turnId: pending.parentNodeId,
                            toolCall: mcpCallRecord(pending.proposal, decision === 'reject' ? 'rejected' : 'running') }));
                        exploreFromChat(decision === 'reject' ? 'Do not run this MCP tool call.' : 'Run the approved MCP tool call.', {
                            ...pending,
                            mcpResponse: { request_id: pending.proposal.id, decision },
                        }, undefined, { images: [], files: [] });
                    }} />}
                {pendingTerminal && <TerminalApprovalDialog key={pendingTerminal.proposal.id}
                    proposal={pendingTerminal.proposal}
                    onDecision={decision => {
                        const pending = pendingTerminal;
                        setPendingTerminal(null);
                        dispatch(dfActions.updateTextTurn({
                            id: pending.parentNodeId,
                            executions: [{
                                id: pending.proposal.id, argv: pending.proposal.argv,
                                cwd: pending.proposal.cwd, purpose: pending.proposal.purpose,
                                dangerouslyDisableSandbox: pending.proposal.dangerouslyDisableSandbox,
                                sandboxDisablingReason: pending.proposal.sandboxDisablingReason, sandboxFilesystem: pending.proposal.sandboxFilesystem,
                                status: decision === 'approve' ? 'running' : 'rejected',
                            }],
                        }));
                        exploreFromChat(decision === 'approve' ? 'Run the approved terminal command.' : 'Do not run this terminal command.', {
                            ...pending,
                            terminalResponse: { request_id: pending.proposal.id, decision },
                        }, undefined, { images: [], files: [] });
                    }} />}
                {pendingView && !isChatFormulating && <React.Suspense fallback={null}><AgentViewHost key={pendingView.request.id} request={pendingView.request}
                    onDone={results => {
                        const pending = pendingView;
                        settleView(pending, results.some(item => item.image) ? 'completed' : 'failed', results);
                        exploreFromChat('Continue with the drawn items.', {
                            ...pending,
                            viewResponse: { request_id: pending.request.id, results, problems: pending.request.problems },
                        }, undefined, { images: [], files: [] });
                    }} /></React.Suspense>}
                {followUpsBlock}
                {!followUpsBlock && gettingStartedBlock}
                {/* The input box */}
                {inputBox}
            </Box>
        </ClickAwayListener>
    );
};
