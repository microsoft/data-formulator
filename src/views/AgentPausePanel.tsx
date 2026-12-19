// Copyright (c) Microsoft Corporation.
// Licensed under the MIT License.

/**
 * Unified UI for "agent pause" panels that sit above the chat input in
 * `SimpleChartRecBox`. All three variants share the same chrome (accent
 * background, collapsible header with dismiss + minimize, body area) and
 * differ only in their body content and the callback wired to the primary
 * action:
 *
 *  - `ClarificationPanel` — agent asks a question.
 *  - `ExplanationPanel`   — agent gives an answer with follow-ups.
 *    (rendered by `ClarificationPanel` with `variant="explain"`)
 *
 * Clarify and explain share a unified muted (neutral greyscale) chrome; the
 * only spot of color is the header icon's badge (`?` / `i`).
 * Keeping them in one file makes shared styling/layout tweaks (header
 * spacing, palette use, collapse animation) trivial to maintain.
 *
 * Long text scrolls inside a height cap. When it is taller than a small
 * minimum, a grip on the panel's top edge lets the user drag that cap (from the
 * minimum up to the content, at most 70% of the window); the chosen height is
 * remembered for later panels, and double-clicking the grip restores the default.
 */

import React, { FC, ReactNode, useCallback, useContext, useEffect, useMemo, useRef, useState } from 'react';
import {
    Box, Button, ButtonBase, CircularProgress, Collapse, IconButton, InputAdornment, Radio, TextField, Tooltip, Typography, useTheme,
} from '@mui/material';
import { alpha } from '@mui/material/styles';
import CloseRoundedIcon from '@mui/icons-material/CloseRounded';
import ArrowForwardRoundedIcon from '@mui/icons-material/ArrowForwardRounded';
import CheckRoundedIcon from '@mui/icons-material/CheckRounded';
import DeleteOutlineRoundedIcon from '@mui/icons-material/DeleteOutlineRounded';
import ErrorOutlineRoundedIcon from '@mui/icons-material/ErrorOutlineRounded';
import ReplayRoundedIcon from '@mui/icons-material/ReplayRounded';
import CodeIcon from '@mui/icons-material/Code';
import TerminalIcon from '@mui/icons-material/Terminal';
import ChevronLeftIcon from '@mui/icons-material/ChevronLeft';
import ChevronRightIcon from '@mui/icons-material/ChevronRight';
import OpenInFullIcon from '@mui/icons-material/OpenInFull';
import TravelExploreRoundedIcon from '@mui/icons-material/TravelExploreRounded';
import LinkRoundedIcon from '@mui/icons-material/LinkRounded';
import UploadFileRoundedIcon from '@mui/icons-material/UploadFileRounded';
import { useTranslation } from 'react-i18next';
import { AgentToyIcon } from './AgentToyIcon';
import {
    ClarificationOptionIcon,
    ClarificationQuestion,
    ClarificationResponse,
} from '../components/ComponentType';
import { renderFieldHighlights, CompactMarkdown } from './InteractionEntryCard';
import { iconVar, textVar } from '../app/layout';
import { DataOperationCard } from '../components/DataOperationCard';
import type { DataOperation } from '../dataOperations/models';
import { ExecutionCodeBlock, TerminalExecutionView, TerminalMessageContent } from '../components/TerminalApprovalDialog';
import type { TerminalExecution, CodeExecution } from '../components/ComponentType';
import { weight } from '../app/tokens';

// ---------------------------------------------------------------------------
// Shared shell
// ---------------------------------------------------------------------------

/** Below this the panel's text needs no resizing: shorter content just fits. */
export const PAUSE_REGION_MIN_HEIGHT = 80;
const PAUSE_HEIGHT_KEY = 'df.pausePanelHeight';
const PAUSE_HEIGHT_STEP = 16;

const readPauseHeight = (): number | undefined => {
    try {
        const value = Number(window.localStorage.getItem(PAUSE_HEIGHT_KEY));
        return Number.isFinite(value) && value >= PAUSE_REGION_MIN_HEIGHT ? value : undefined;
    } catch { return undefined; }
};
const writePauseHeight = (value: number | undefined) => {
    try {
        if (value === undefined) window.localStorage.removeItem(PAUSE_HEIGHT_KEY);
        else window.localStorage.setItem(PAUSE_HEIGHT_KEY, String(value));
    } catch { /* storage unavailable: the height lasts until the panel closes */ }
};

/** The panel's height cap chosen by the user, and how its scrolling regions report their content. */
const PauseRegionContext = React.createContext<{ height?: number; register: (element: HTMLElement) => () => void } | null>(null);

/**
 * A scrolling text region of a pause panel. It is capped at `defaultMaxHeight`
 * until the user drags the panel's grip; then every region follows that height.
 */
const PauseScrollRegion: FC<{ defaultMaxHeight: string; sx?: Record<string, unknown>; children: ReactNode }> = ({ defaultMaxHeight, sx, children }) => {
    const region = useContext(PauseRegionContext);
    const register = region?.register;
    const ref = useRef<HTMLDivElement>(null);
    useEffect(() => (ref.current && register ? register(ref.current) : undefined), [register]);
    return <Box ref={ref} data-pause-scroll-region
        sx={{ ...sx, boxSizing: 'border-box', maxHeight: region?.height !== undefined ? `${region.height}px` : defaultMaxHeight, overflowY: 'auto' }}>
        {children}
    </Box>;
};

/** Track the panel's scrolling regions and the height the user chose for them. */
const usePauseRegionHeight = () => {
    const [height, setHeight] = useState(readPauseHeight);
    const [contentHeight, setContentHeight] = useState(0);
    const regions = useRef(new Set<HTMLElement>());
    const measure = useCallback(() => setContentHeight(Math.max(0, ...[...regions.current].map(element => element.scrollHeight))), []);
    const observer = useMemo(() => typeof ResizeObserver === 'undefined' ? undefined : new ResizeObserver(measure), [measure]);
    useEffect(() => () => observer?.disconnect(), [observer]);
    const register = useCallback((element: HTMLElement) => {
        regions.current.add(element);
        // The region is clipped at its cap, so watch its content to see it grow.
        const content = [element, ...Array.from(element.children)];
        content.forEach(node => observer?.observe(node));
        measure();
        return () => {
            regions.current.delete(element);
            content.forEach(node => observer?.unobserve(node));
            measure();
        };
    }, [observer, measure]);
    // From the minimum up to the full content, leaving room for the thread above.
    const clamp = (value: number) => Math.round(Math.max(PAUSE_REGION_MIN_HEIGHT,
        Math.min(value, contentHeight, window.innerHeight * 0.7)));
    const current = () => Math.max(PAUSE_REGION_MIN_HEIGHT, ...[...regions.current].map(element => element.clientHeight));
    return { height, setHeight, contentHeight, register, clamp, current };
};

/** Drag (or arrow keys) on the panel's top edge sets its text height; double-click restores the default. */
const PauseResizeGrip: FC<{ resize: ReturnType<typeof usePauseRegionHeight> }> = ({ resize }) => {
    const { t } = useTranslation();
    const theme = useTheme();
    const { height, setHeight, contentHeight, clamp, current } = resize;
    const commit = (value: number | undefined) => { setHeight(value); writePauseHeight(value); };
    const onPointerDown = (event: React.PointerEvent) => {
        if (event.button !== 0) return;
        event.preventDefault();
        const startY = event.clientY;
        const start = current();
        let last = height ?? start;
        const move = (moveEvent: PointerEvent) => { last = clamp(start + startY - moveEvent.clientY); setHeight(last); };
        const end = () => {
            window.removeEventListener('pointermove', move);
            window.removeEventListener('pointerup', end);
            window.removeEventListener('pointercancel', end);
            writePauseHeight(last);
        };
        window.addEventListener('pointermove', move);
        window.addEventListener('pointerup', end);
        window.addEventListener('pointercancel', end);
    };
    const onKeyDown = (event: React.KeyboardEvent) => {
        const value = height ?? current();
        const next = event.key === 'ArrowUp' ? value + PAUSE_HEIGHT_STEP : event.key === 'ArrowDown' ? value - PAUSE_HEIGHT_STEP
            : event.key === 'Home' ? PAUSE_REGION_MIN_HEIGHT : event.key === 'End' ? contentHeight : undefined;
        if (next === undefined) return;
        event.preventDefault();
        commit(clamp(next));
    };
    return <Box role="separator" tabIndex={0} aria-orientation="horizontal"
        aria-label={t('chartRec.resizePanel', { defaultValue: 'Resize panel' })}
        aria-valuemin={PAUSE_REGION_MIN_HEIGHT} aria-valuemax={Math.round(contentHeight)} aria-valuenow={height}
        title={t('chartRec.resizePanelHint', { defaultValue: 'Drag to resize; double-click to reset' })}
        onPointerDown={onPointerDown} onKeyDown={onKeyDown} onDoubleClick={() => commit(undefined)}
        sx={{ position: 'absolute', top: 0, left: 0, right: 0, height: 7, zIndex: 1, cursor: 'ns-resize', touchAction: 'none',
            display: 'flex', justifyContent: 'center', alignItems: 'flex-start', pt: '2px',
            '&::after': { content: '""', width: 28, height: 3, borderRadius: 2, bgcolor: alpha(theme.palette.text.primary, 0.18),
                opacity: 0, transition: 'opacity 0.15s' },
            '&:hover::after, &:focus-visible::after': { opacity: 1 },
            '&:focus-visible': { outline: 'none' } }} />;
};

interface AgentPauseShellProps {
    /** Localized header label. */
    title: string;
    /** Tooltip for the close (×) icon — de-highlights / switches focus. */
    closeTooltip: string;
    /** Deprecated: delete is handled from the thread card directly, so the
     *  panel no longer renders a delete button. Kept optional for callers. */
    deleteTooltip?: string;
    /**
     * Icon glyph rendered in the header. Callers pass a fully-styled
     * `AgentToyIcon` (or any node) so the shell stays agnostic of icon
     * variants and colors.
     */
    icon: ReactNode;
    /**
     * Optional accent color driving the panel's chrome (bg fill, border).
     * When omitted the panel uses a faint wash of the theme's SECONDARY color.
     * Each pause variant passes its own semantic hue so clarify / explain /
     * suggest panels read as visually distinct moments in the timeline
     * (parallel to the tinted bubbles in `InteractionEntryCard`).
     */
    accentColor?: string;
    /** Close: de-highlight the pause and switch focus to the previous chart. */
    onClose: () => void;
    /** Deprecated: delete is handled from the thread card directly. */
    onDelete?: () => void;
    /** Controls beside the close button. */
    headerActions?: ReactNode;
    children: ReactNode;
}

const AgentPauseShell: FC<AgentPauseShellProps> = ({
    title,
    closeTooltip,
    icon,
    accentColor,
    onClose,
    headerActions,
    children,
}) => {
    const theme = useTheme();

    // Chrome is a soft tinted fill in the accent hue. When no explicit accent
    // is given the panel falls back to a faint wash of the theme's SECONDARY
    // color — a different, theme-derived hue from the primary blue used by the
    // chat affordances, so the panel reads as its own subtle surface.
    const fillAccent = accentColor ?? theme.palette.secondary.main;
    const panelBg = alpha(fillAccent, 0.05);
    const panelBorder = alpha(fillAccent, 0.18);
    const primaryColor = theme.palette.primary.main;
    const resize = usePauseRegionHeight();
    const region = useMemo(() => ({ height: resize.height, register: resize.register }), [resize.height, resize.register]);

    return (
        <PauseRegionContext.Provider value={region}>
        <Box sx={{
            position: 'relative',
            display: 'flex', flexDirection: 'column',
            px: 0.5, pt: 0,
            borderBottom: `1px solid ${panelBorder}`,
            backgroundColor: panelBg,
            // Inset slightly under the parent Card's gradient border (1.5px
            // stroke + 12px outer radius → ~10.5px inner radius) so the panel's
            // rounded corners hug the gradient border cleanly.
            borderRadius: '10.5px 10.5px 0 0',
            overflow: 'hidden',
            mx: '-10px', mt: '-8px', mb: '4px',
        }}>
            {resize.contentHeight > PAUSE_REGION_MIN_HEIGHT && <PauseResizeGrip resize={resize} />}
            <Box sx={{
                display: 'flex', alignItems: 'center', gap: '6px', minHeight: 16,
                px: 0.5, mx: -0.5, pt: '8px', pb: '6px',
            }}>
                <Box sx={{ display: 'inline-flex', flexShrink: 0 }}>
                    {icon}
                </Box>
                <Typography sx={{
                    fontSize: textVar.sm, fontWeight: weight(600),
                    color: theme.palette.text.primary,
                    flex: 1,
                }}>
                    {title}
                </Typography>
                {headerActions}
                <Tooltip title={closeTooltip}>
                    <IconButton
                        size="small"
                        onClick={onClose}
                        sx={{
                            p: 0, width: 16, height: 16,
                            color: theme.palette.text.secondary,
                            '&:hover': { color: primaryColor },
                        }}
                    >
                        <CloseRoundedIcon sx={{ fontSize: iconVar.sm }} />
                    </IconButton>
                </Tooltip>
            </Box>

            {children}
        </Box>
        </PauseRegionContext.Provider>
    );
};

interface ResponseOptionButtonProps {
    children: ReactNode;
    accentColor: string;
    selected?: boolean;
    disabled?: boolean;
    onClick: () => void;
}

export const ResponseOptionButton: FC<ResponseOptionButtonProps> = ({
    children,
    accentColor,
    selected = false,
    disabled = false,
    onClick,
}) => {
    const theme = useTheme();
    return (
        <Box sx={{ position: 'relative', overflow: 'hidden', borderRadius: 1.5 }}>
            <Typography
                component="button"
                type="button"
                disabled={disabled}
                aria-pressed={selected}
                onClick={onClick}
                sx={{
                    position: 'relative', zIndex: 1,
                    px: '8px', py: '4px',
                    borderRadius: 1.5,
                    border: `1px solid ${selected ? alpha(accentColor, 0.6) : alpha(theme.palette.text.primary, 0.12)}`,
                    backgroundColor: selected ? alpha(accentColor, 0.12) : theme.palette.background.paper,
                    cursor: disabled ? 'default' : 'pointer',
                    fontSize: textVar.xs,
                    fontWeight: selected ? weight(600) : weight(400),
                    display: 'inline-flex',
                    alignItems: 'center',
                    gap: '4px',
                    whiteSpace: 'normal',
                    wordBreak: 'break-word',
                    lineHeight: 1.4,
                    color: disabled ? theme.palette.text.disabled : theme.palette.text.primary,
                    textAlign: 'left',
                    fontFamily: theme.typography.fontFamily,
                    '&:hover': disabled ? {} : {
                        backgroundColor: alpha(accentColor, selected ? 0.16 : 0.08),
                    },
                }}
            >
                {children}
            </Typography>
        </Box>
    );
};

// ---------------------------------------------------------------------------
// ClarificationPanel (also handles `variant="explain"`)
// ---------------------------------------------------------------------------

/** Options shown before a long list collapses behind "+N more". */
const OPTION_PREVIEW_COUNT = 8;

const OPTION_ICONS: Record<ClarificationOptionIcon, typeof LinkRoundedIcon> = {
    search_web: TravelExploreRoundedIcon,
    connect: LinkRoundedIcon,
    upload: UploadFileRoundedIcon,
};

interface ClarificationPanelProps {
    questions: ClarificationQuestion[];
    dataOperation?: DataOperation;
    /**
     * 'clarify' (default) — agent is asking the user a question.
     * 'explain'           — agent gave an answer; options are suggested chart
     *                       follow-ups the user can click.
     */
    variant?: 'clarify' | 'explain';
    /**
     * Optional. Currently selected answer per question (keyed by question
     * index). When provided together with `onSelectAnswer`, the panel will
     * route option clicks (and free-text Enter) through `onSelectAnswer`
     * instead of submitting immediately. The parent decides when to submit
     * (e.g. after all questions are answered).
     */
    selectedAnswers?: Record<number, ClarificationResponse>;
    /**
     * Record an answer for a question. `autoSubmit` (default true) lets the
     * caller distinguish an explicit confirm (option click / check button /
     * Enter — which may auto-submit the whole panel once every question is
     * answered) from an implicit one (blur auto-confirm — which records the
     * answer but must never trigger a submission).
     */
    onSelectAnswer?: (questionIndex: number, response: ClarificationResponse, autoSubmit?: boolean) => void;
    /** Clear a question's recorded answer (e.g. the user edits its field). */
    onClearAnswer?: (questionIndex: number) => void;
    onSubmit: (responses: ClarificationResponse[]) => void;
    /** Close: de-highlight the pause and switch focus to the previous chart. */
    onClose: () => void;
    /** Delete: remove this pending pause block. */
    onDelete?: () => void;
}

export const ClarificationPanel: FC<ClarificationPanelProps> = ({
    questions,
    dataOperation,
    variant = 'clarify',
    selectedAnswers: controlledAnswers,
    onSelectAnswer,
    onClearAnswer,
    onSubmit,
    onClose,
    onDelete,
}) => {
    const theme = useTheme();
    const { t } = useTranslation();
    const submittedRef = useRef(false);

    // Freeform replies typed directly inside the panel, keyed by the question
    // they answer. A question's own index holds its typed text; the sentinel
    // key -1 holds the explain variant's panel-level custom-followup override.
    const [freeTexts, setFreeTexts] = useState<Record<number, string>>({});
    const [localAnswers, setLocalAnswers] = useState<Record<number, ClarificationResponse>>({});
    const [hasUsedSkip, setHasUsedSkip] = useState(false);
    const [expandedOptions, setExpandedOptions] = useState<Record<number, boolean>>({});
    const selectedAnswers = controlledAnswers ?? localAnswers;

    useEffect(() => {
        submittedRef.current = false;
        setFreeTexts({});
        setLocalAnswers({});
        setHasUsedSkip(false);
        setExpandedOptions({});
    }, [questions]);

    const setFreeText = (key: number, value: string) =>
        setFreeTexts(prev => ({ ...prev, [key]: value }));

    const isExplain = variant === 'explain';
    // One quiet agent style for every message: questions and explanations share
    // the brand hue (panel wash, border, chips, focus underline, highlights).
    const chromeAccent = theme.palette.primary.main;
    const badgeAccent = chromeAccent;
    const submitAccent = theme.palette.primary.main;
    // Field highlights (`**name**` tokens) follow the variant hue too.
    const accentColor = chromeAccent;

    const submitResponses = (responses: ClarificationResponse[]) => {
        if (responses.length === 0 || submittedRef.current) return;
        submittedRef.current = true;
        onSubmit(responses);
    };

    // A question counts as answered once it has either a clicked option (held
    // by the parent in `selectedAnswers`) OR non-empty typed text. No explicit
    // "confirm" step — typing is the answer. Submit enables when every
    // question is answered. Explain additionally accepts a panel-level custom
    // followup (sentinel -1).
    const isAnswered = (idx: number) =>
        !!selectedAnswers?.[idx] || (freeTexts[idx] || '').trim().length > 0;
    const allQuestionsAnswered = questions.every((_q, idx) => isAnswered(idx));
    const explainOverrideTyped = (freeTexts[-1] || '').trim().length > 0;
    const canSubmit = isExplain ? (allQuestionsAnswered || explainOverrideTyped) : allQuestionsAnswered;

    // A clarify panel auto-submits (on the click that completes it) only when
    // EVERY answer is a clicked option — a pure "click your way through" flow.
    // The moment any text answer is in play (a free_text question, or the user
    // typed into a single_choice's "type your own" field), or a multi_choice
    // question needs an explicit "done", we show an explicit
    // shared submit button instead, so a stray option click can never sweep up
    // an unfinished typed answer. The button belongs to the panel, not a row.
    const needsExplicitSubmit = !isExplain && questions.some(q => q.responseType === 'free_text' || q.responseType === 'multi_choice');
    const anyTextTyped = questions.some((_q, idx) => (freeTexts[idx] || '').trim().length > 0);
    const showPanelSubmit = !isExplain && (needsExplicitSubmit || anyTextTyped || hasUsedSkip);

    // Gather the reply: each question's clicked option, else its typed
    // free-text; plus (explain only) the optional panel-level custom override.
    // The backend formats these by index, so the correlation stays intact.
    const handlePanelSubmit = () => {
        const responses: ClarificationResponse[] = [];
        questions.forEach((_q, idx) => {
            const sel = selectedAnswers?.[idx];
            if (sel) {
                responses.push(sel);
            } else {
                const typed = (freeTexts[idx] || '').trim();
                if (typed) responses.push({ question_index: idx, answer: typed, source: 'free_text' });
            }
        });
        if (isExplain) {
            const custom = (freeTexts[-1] || '').trim();
            if (custom) responses.push({ question_index: -1, answer: custom, source: 'freeform' });
        }
        submitResponses(responses);
    };

    // Typing in a question's field IS the answer — recorded live (never
    // auto-submitting). Clearing the text removes the answer; a prior option
    // pick is invalidated the moment the user starts typing.
    const recordFreeText = (idx: number, value: string) => {
        setFreeText(idx, value);
        setLocalAnswers(previous => {
            const next = { ...previous };
            delete next[idx];
            return next;
        });
        const typed = value.trim();
        if (typed) {
            onSelectAnswer?.(idx, { question_index: idx, answer: typed, source: 'free_text' }, false);
        } else {
            onClearAnswer?.(idx);
        }
    };

    // Shared muted standard-input chrome for all freeform fields.
    const freeTextSx = {
        '& .MuiInput-root': {
            fontSize: textVar.xs,
            color: theme.palette.text.secondary,
            '&:before': { borderBottomColor: alpha(theme.palette.text.primary, 0.1) },
            '&:hover:not(.Mui-disabled):before': { borderBottomColor: alpha(theme.palette.text.primary, 0.25) },
            '&:after': { borderBottomColor: alpha(chromeAccent, 0.6) },
        },
        '& .MuiInput-input::placeholder': {
            color: theme.palette.text.disabled,
            opacity: 0.7,
            fontSize: textVar.xs,
        },
    } as const;

    // Per-question freeform field with a lightweight inline "answered" check.
    // free_text questions use it as their sole input; single_choice questions
    // use it as a "type your own instead" companion beneath the chips.
    // `trailing` docks a control (the panel submit button) to the right of the
    // input on the same line — used on the last clarify question so submit
    // shares the row instead of taking its own.
    const renderQuestionField = (idx: number, placeholder: string, trailing?: ReactNode) => {
        // A small inline check appears once the user has typed an answer (an
        // option click is already self-evident from the highlighted chip). It
        // sits at the end of the input line via an InputAdornment for tight
        // spacing rather than floating in its own column.
        const hasTypedAnswer = (freeTexts[idx] || '').trim().length > 0;
        const isSkipped = selectedAnswers[idx]?.source === 'skip';
        return (
            <Box sx={{ display: 'flex', alignItems: 'flex-end', gap: '8px', pr: '4px' }}>
            <Box sx={{ flex: '0 1 auto', minWidth: 0, width: '100%', maxWidth: 320 }}>
                    <TextField
                        value={freeTexts[idx] || ''}
                        onChange={(e) => recordFreeText(idx, e.target.value)}
                        onKeyDown={(e) => {
                            if (e.nativeEvent.isComposing || e.keyCode === 229) return;
                            if (e.key === 'Enter' && !e.shiftKey) {
                                e.preventDefault();
                                if (canSubmit) handlePanelSubmit();
                            }
                        }}
                        placeholder={placeholder}
                        variant="standard"
                        multiline
                        maxRows={4}
                        fullWidth
                        slotProps={{
                            input: {
                                endAdornment: hasTypedAnswer ? (
                                    <InputAdornment position="end">
                                        <CheckRoundedIcon sx={{ fontSize: iconVar.sm, color: alpha(chromeAccent, 0.7) }} />
                                    </InputAdornment>
                                ) : undefined,
                            },
                        }}
                        sx={freeTextSx}
                    />
                </Box>
                {questions[idx]?.responseType === 'free_text' && <Button
                    size="small"
                    variant="text"
                    color="inherit"
                    aria-pressed={isSkipped}
                    sx={{
                        flexShrink: 0, minWidth: 0, fontSize: textVar.xs, mb: '2px',
                        px: '8px', py: '4px', borderRadius: 1.5, lineHeight: 1.4,
                        border: `1px solid ${isSkipped ? alpha(accentColor, 0.6) : 'transparent'}`,
                        color: isSkipped ? theme.palette.text.primary : theme.palette.text.secondary,
                        fontWeight: isSkipped ? weight(600) : weight(400),
                        backgroundColor: isSkipped ? alpha(accentColor, 0.12) : 'transparent',
                        textDecoration: 'none',
                        '&:hover': {
                            backgroundColor: isSkipped ? alpha(accentColor, 0.16) : 'transparent',
                            textDecoration: 'none',
                        },
                    }}
                    onClick={() => {
                        setHasUsedSkip(true);
                        setFreeText(idx, '');
                        if (isSkipped) {
                            setLocalAnswers(previous => {
                                const next = { ...previous };
                                delete next[idx];
                                return next;
                            });
                            onClearAnswer?.(idx);
                        } else {
                            const response: ClarificationResponse = {
                                question_index: idx, answer: t('chartRec.skipAnswer'), source: 'skip',
                            };
                            setLocalAnswers(previous => ({ ...previous, [idx]: response }));
                            onSelectAnswer?.(idx, response, false);
                        }
                    }}
                >
                    {t('chartRec.skipAnswer')}
                </Button>}
                {trailing && <Box sx={{ flexShrink: 0, mb: '2px', ml: 'auto' }}>{trailing}</Box>}
            </Box>
        );
    };

    // Shared panel-level submit button. Shown whenever a text answer is in
    // play (otherwise the panel auto-submits on the completing option click).
    // Muted outline until every question is answered, then fills with the
    // accent and becomes clickable.
    const panelSubmitButton = (
        <Tooltip title={t('chartRec.submitClarification')}>
            <span>
                <IconButton
                    size="small"
                    aria-label={t('chartRec.submitClarification')}
                    disabled={!canSubmit}
                    onClick={handlePanelSubmit}
                    sx={{
                        width: 26, height: 26, flexShrink: 0,
                        color: canSubmit ? theme.palette.common.white : alpha(theme.palette.text.primary, 0.3),
                        backgroundColor: canSubmit ? submitAccent : 'transparent',
                        border: `1px solid ${canSubmit ? submitAccent : alpha(theme.palette.text.primary, 0.2)}`,
                        '&:hover': { backgroundColor: canSubmit ? alpha(submitAccent, 0.85) : alpha(theme.palette.text.primary, 0.06) },
                        '&.Mui-disabled': {
                            color: alpha(theme.palette.text.primary, 0.3),
                            border: `1px solid ${alpha(theme.palette.text.primary, 0.2)}`,
                        },
                    }}
                >
                    <ArrowForwardRoundedIcon sx={{ fontSize: iconVar.md }} />
                </IconButton>
            </span>
        </Tooltip>
    );

    // Explain's panel-level override keeps a plain field (no per-question
    // confirm): clicking a followup or typing here + the panel submit button
    // is the flow.
    const renderOverrideInput = (placeholder: string) => (
        <TextField
            value={freeTexts[-1] || ''}
            onChange={(e) => setFreeText(-1, e.target.value)}
            onKeyDown={(e) => {
                if (e.nativeEvent.isComposing || e.keyCode === 229) return;
                if (e.key === 'Enter' && !e.shiftKey) {
                    e.preventDefault();
                    if (canSubmit) handlePanelSubmit();
                }
            }}
            placeholder={placeholder}
            variant="standard"
            multiline
            maxRows={4}
            fullWidth
            sx={freeTextSx}
        />
    );

    /**
     * Handle a clicked option. When the parent provides `onSelectAnswer` the
     * panel defers to it (the parent decides when to submit); otherwise we
     * fall back to the legacy "click = submit immediately" behavior.
     */
    const handleAnswer = (response: ClarificationResponse) => {
        // Clicking an option supersedes any text typed for this question, so
        // clear the field to keep the answer unambiguous.
        if ((freeTexts[response.question_index] || '').length > 0) {
            setFreeText(response.question_index, '');
        }
        if (onSelectAnswer) {
            if (showPanelSubmit) onSelectAnswer(response.question_index, response, false);
            else onSelectAnswer(response.question_index, response);
            return;
        }
        if (showPanelSubmit) {
            setLocalAnswers(previous => ({ ...previous, [response.question_index]: response }));
            return;
        }
        submitResponses([response]);
    };

    // multi_choice: each click toggles one option; the answer lists the picks in option order.
    const toggleMultiOption = (idx: number, label: string) => {
        const current = selectedAnswers?.[idx];
        const picked = new Set(current?.source === 'option' ? current.selections ?? [] : []);
        if (picked.has(label)) picked.delete(label);
        else picked.add(label);
        const selections = (questions[idx]?.options || []).map(option => option.label).filter(item => picked.has(item));
        if ((freeTexts[idx] || '').length > 0) setFreeText(idx, '');
        if (selections.length === 0) {
            setLocalAnswers(previous => {
                const next = { ...previous };
                delete next[idx];
                return next;
            });
            onClearAnswer?.(idx);
            return;
        }
        const response: ClarificationResponse = { question_index: idx, answer: selections.join(', '), selections, source: 'option' };
        setLocalAnswers(previous => ({ ...previous, [idx]: response }));
        onSelectAnswer?.(idx, response, false);
    };

    const title = t('chartRec.agentTitle', { defaultValue: 'Agent' });
    const selectedOperationResponse = dataOperation ? selectedAnswers?.[0] : undefined;
    const selectedPlanId = dataOperation?.plans.some(
        plan => plan.id === selectedOperationResponse?.value,
    ) ? selectedOperationResponse?.value : undefined;
    const selectOperationPlan = (planId: string) => {
        const option = questions[0]?.options?.find(item => item.value === planId);
        const plan = dataOperation?.plans.find(item => item.id === planId);
        if (!plan) return;
        setFreeText(0, '');
        onSelectAnswer?.(0, {
            question_index: 0,
            answer: option?.label || plan.label,
            value: planId,
            source: 'option',
        }, false);
    };
    return (
        <AgentPauseShell
            icon={<AgentToyIcon sx={{ fontSize: textVar.xl, color: badgeAccent }} />}
            accentColor={chromeAccent}
            title={title}
            closeTooltip={t('chartRec.pauseClose')}
            deleteTooltip={t('chartRec.pauseDelete')}
            onClose={onClose}
            onDelete={onDelete}
        >
            <Box sx={{ display: 'flex', flexDirection: 'column', gap: questions.length > 1 ? '14px' : '4px', pb: '8px' }}>
                {dataOperation && (
                    <Box sx={{ pl: '20px', pr: '4px' }}>
                        {/* The finding that motivates the options; bounded like a
                            question so long prose can't push them off-screen. */}
                        {(dataOperation.description || questions[0]?.text) && (
                            <PauseScrollRegion defaultMaxHeight="clamp(144px, 28vh, 288px)" sx={{ pr: '4px', mb: '6px' }}>
                                <Typography component="div" sx={{ fontSize: textVar.sm, color: theme.palette.text.primary, lineHeight: 1.5 }}>
                                    {renderFieldHighlights(dataOperation.description || questions[0].text, accentColor)}
                                </Typography>
                            </PauseScrollRegion>
                        )}
                        <DataOperationCard
                            operation={dataOperation}
                            selectedPlanId={selectedPlanId}
                            onSelectPlan={selectOperationPlan}
                            compact
                        />
                        <Box sx={{ display: 'flex', justifyContent: 'flex-end', mt: 0.75 }}>
                            <Button
                                size="small"
                                variant="contained"
                                disabled={!selectedOperationResponse || !selectedPlanId}
                                onClick={() => {
                                    if (selectedOperationResponse) {
                                        submitResponses([selectedOperationResponse]);
                                    }
                                }}
                            >
                                {t('chartRec.submitClarification')}
                            </Button>
                        </Box>
                    </Box>
                )}
                {!dataOperation && questions.map((question, questionIndex) => {
                    // free_text → freeform field only. single_choice → chips
                    // PLUS a "type your own" freeform companion. explain keeps
                    // its lightweight clickable-followups display (no per-question
                    // freeform; the user types custom followups in the override).
                    const isFreeTextOnly = !isExplain && question.responseType === 'free_text';
                    const showChips = isExplain || question.responseType !== 'free_text';
                    // Dock the shared submit button to the right of the LAST
                    // clarify question's input (only when a text answer is in
                    // play; pure-choice panels auto-submit and need no button).
                    const isLast = questionIndex === questions.length - 1;
                    const fieldTrailing = (!isExplain && isLast && showPanelSubmit)
                        ? panelSubmitButton : undefined;
                    return (
                    <Box key={questionIndex} sx={{ display: 'flex', flexDirection: 'column', gap: '4px', pl: '20px' }}>
                        {/* Text portion is height-bounded and scrollable so very
                            long explanations don't push options off-screen.
                            Options remain fixed below the scrolling region. */}
                        <PauseScrollRegion defaultMaxHeight="clamp(144px, 28vh, 288px)" sx={{ pr: '4px' }}>
                            <Typography component="div" sx={{ fontSize: textVar.sm, color: theme.palette.text.primary, lineHeight: 1.5 }}>
                                {!isExplain && questions.length > 1 && (
                                    <>
                                        {t('chartRec.clarificationQuestionLabel', { index: questionIndex + 1 })}{' '}
                                    </>
                                )}
                                {renderFieldHighlights(question.text, accentColor)}
                            </Typography>
                        </PauseScrollRegion>

                        {isFreeTextOnly ? (
                            // A free_text question is answered right here, with
                            // its own input directly beneath the text.
                            renderQuestionField(questionIndex, t('chartRec.freeTextClarificationPlaceholder'), fieldTrailing)
                        ) : (
                            <Box sx={{ display: 'flex', flexDirection: 'column', gap: '4px' }}>
                                {showChips && (question.options || []).length > 0 && (() => {
                                    const options = question.options || [];
                                    const isMulti = !isExplain && question.responseType === 'multi_choice';
                                    const selected = selectedAnswers?.[questionIndex];
                                    const isOptionSelected = (option: typeof options[number]) => selected?.source === 'option'
                                        && (isMulti ? !!selected.selections?.includes(option.label)
                                            : option.value ? selected.value === option.value : selected.answer === option.label);
                                    // Collapse only when it hides at least two options; picks stay visible.
                                    const collapsible = options.length > OPTION_PREVIEW_COUNT + 1;
                                    const expanded = !collapsible || !!expandedOptions[questionIndex];
                                    const visible = expanded ? options
                                        : options.filter((option, index) => index < OPTION_PREVIEW_COUNT || isOptionSelected(option));
                                    return <>
                                        {(isExplain || isMulti) && (
                                            <Typography sx={{
                                                fontSize: textVar.xxs,
                                                color: theme.palette.text.disabled,
                                                fontStyle: 'italic',
                                                mt: '2px',
                                            }}>
                                                {isExplain ? t('chartRec.explanationFollowupsLabel')
                                                    : t('chartRec.multiChoiceLabel', { defaultValue: 'Select all that apply' })}
                                            </Typography>
                                        )}
                                        <Box role={isMulti ? 'group' : undefined} aria-label={isMulti ? question.text : undefined}
                                            sx={{ display: 'flex', flexWrap: 'wrap', gap: '4px' }}>
                                            {visible.map(option => (
                                                <ResponseOptionButton
                                                    key={`${options.indexOf(option)}-${option.label}`}
                                                    accentColor={accentColor}
                                                    selected={isOptionSelected(option)}
                                                    onClick={() => isMulti
                                                        ? toggleMultiOption(questionIndex, option.label)
                                                        : handleAnswer({
                                                            question_index: questionIndex,
                                                            answer: option.label,
                                                            ...(option.value ? { value: option.value } : {}),
                                                            source: 'option',
                                                        })}
                                                >
                                                    {isMulti && isOptionSelected(option) && <CheckRoundedIcon sx={{ fontSize: iconVar.xs }} />}
                                                    {option.icon && (() => {
                                                        const OptionIcon = OPTION_ICONS[option.icon];
                                                        return <OptionIcon aria-hidden sx={{ fontSize: iconVar.xs, color: theme.palette.text.secondary }} />;
                                                    })()}
                                                    {renderFieldHighlights(option.label, accentColor)}
                                                </ResponseOptionButton>
                                            ))}
                                            {collapsible && (
                                                <ButtonBase
                                                    aria-expanded={expanded}
                                                    onClick={() => setExpandedOptions(previous => ({ ...previous, [questionIndex]: !expanded }))}
                                                    sx={{
                                                        px: '8px', py: '4px', borderRadius: 1.5, fontSize: textVar.xs, lineHeight: 1.4,
                                                        color: theme.palette.text.secondary, fontFamily: theme.typography.fontFamily,
                                                        '&:hover': { color: theme.palette.text.primary, textDecoration: 'underline' },
                                                    }}
                                                >
                                                    {expanded ? t('chartRec.showFewerOptions', { defaultValue: 'Show fewer' })
                                                        : t('chartRec.showMoreOptions', { defaultValue: '+{{count}} more', count: options.length - visible.length })}
                                                </ButtonBase>
                                            )}
                                        </Box>
                                    </>;
                                })()}
                                {/* single_choice questions also accept a typed
                                    answer (chips are shortcuts, not the only
                                    option). explain has no per-question freeform. */}
                                {!isExplain && renderQuestionField(questionIndex, t('chartRec.customAnswerPlaceholder'), fieldTrailing)}
                            </Box>
                        )}
                    </Box>
                    );
                })}
            </Box>

            {/* Footer. Explain keeps a row: panel-level custom-followup input +
                submit. Clarify docks its shared submit button inline to the
                right of the last question's input (above), so no footer row. */}
            {isExplain && (
                <Box sx={{
                    display: 'flex', alignItems: 'center', gap: '6px',
                    pl: '20px', pr: '4px', pb: '8px',
                }}>
                    {renderOverrideInput(t('chartRec.customAnswerPlaceholder'))}
                    <Tooltip title={t('chartRec.submitClarification')}>
                        <span>
                            <IconButton
                                size="small"
                                aria-label={t('chartRec.submitClarification')}
                                disabled={!canSubmit}
                                onClick={handlePanelSubmit}
                                sx={{
                                    width: 26, height: 26, flexShrink: 0,
                                    color: theme.palette.common.white,
                                    backgroundColor: canSubmit ? submitAccent : alpha(theme.palette.text.primary, 0.18),
                                    '&:hover': { backgroundColor: canSubmit ? alpha(submitAccent, 0.85) : alpha(theme.palette.text.primary, 0.18) },
                                    '&.Mui-disabled': { color: theme.palette.common.white, backgroundColor: alpha(theme.palette.text.primary, 0.18) },
                                }}
                            >
                                <ArrowForwardRoundedIcon sx={{ fontSize: iconVar.md }} />
                            </IconButton>
                        </span>
                    </Tooltip>
                </Box>
            )}
        </AgentPauseShell>
    );
};

// ---------------------------------------------------------------------------
// ExplanationPanel
// ---------------------------------------------------------------------------

interface ExplanationPanelProps {
    /** The agent's plain-text answer (markdown) to display read-only. */
    content: string;
    /** Close: de-highlight the panel and switch focus to the previous chart. */
    onClose: () => void;
    /** Delete: remove this explanation block from the thread (absent while the answer is still being written). */
    onDelete?: () => void;
    /** Open the message in the chat view, where a long answer reads in full. */
    onOpen?: () => void;
    /** What the user answers under the message, inside the panel (a sign-in, design-docs/72). */
    children?: ReactNode;
}

/**
 * Read-only display of a completed plain-text answer, surfaced above the
 * chat box when the user clicks that answer's collapsed trace in the data
 * thread. Reuses the `explain` pause chrome (primary accent + AgentToyIcon)
 * but carries no inputs or actions — it's purely "here's what I said",
 * dismissible by the header's delete button or by focusing another item.
 */
export const StepToolCall: FC<{ execution: TerminalExecution | CodeExecution }> = ({ execution }) => {
    const { t } = useTranslation();
    const isCode = 'code' in execution;
    const purpose = execution.purpose || t(isCode ? 'tool.pythonCode' : 'terminal.command', {
        defaultValue: isCode ? 'Python code' : 'Command',
    });
    // Expanded code and output read at the panel's body size, like an explanation.
    return <Box sx={{ minWidth: 0, pb: 1, '& pre': { fontSize: textVar.sm } }}>
        <Typography sx={{ fontSize: textVar.sm, lineHeight: 1.6, overflowWrap: 'anywhere' }}>{purpose}</Typography>
        <Typography sx={{ fontSize: textVar.xs, lineHeight: 1.5, color: execution.status === 'failed' ? 'error.main' : 'text.secondary' }}>
            {t(`terminal.status.${execution.status}`, { defaultValue: execution.status })}
        </Typography>
        {isCode ? <ExecutionCodeBlock code={execution.code} language="python"
            label={t('tool.pythonCode', { defaultValue: 'Python code' })}
            copyLabel={t('tool.copyCode', { defaultValue: 'Copy code' })}
            result={{ output: execution.output, error: execution.error }} />
            : <TerminalExecutionView execution={execution} detailsOnly />}
    </Box>;
};

/** One tool call's code or command and result; steps through the other calls of its step. */
export const ToolActivityPanel: FC<{
    execution: TerminalExecution | CodeExecution;
    calls?: (TerminalExecution | CodeExecution)[];
    onSelect?: (execution: TerminalExecution | CodeExecution) => void;
    onClose: () => void;
}> = ({ execution, calls = [], onSelect, onClose }) => {
    const theme = useTheme();
    const { t } = useTranslation();
    const isCode = 'code' in execution;
    const position = calls.findIndex(call => call.id === execution.id);
    const step = (offset: number) => calls[position + offset] && onSelect?.(calls[position + offset]);
    const navSx = { p: 0, width: 16, height: 16, color: theme.palette.text.secondary, '&:hover': { color: theme.palette.primary.main } };
    const headerActions = calls.length > 1 && position >= 0 && onSelect ? <Box sx={{ display: 'flex', alignItems: 'center', gap: '2px' }}>
        <IconButton size="small" disabled={position === 0} onClick={() => step(-1)} sx={navSx}
            aria-label={t('tool.previousCall', { defaultValue: 'Previous call' })}>
            <ChevronLeftIcon sx={{ fontSize: iconVar.sm }} />
        </IconButton>
        <Typography component="span" sx={{ fontSize: textVar.xxs, color: 'text.secondary', minWidth: 24, textAlign: 'center' }}>
            {position + 1}/{calls.length}
        </Typography>
        <IconButton size="small" disabled={position === calls.length - 1} onClick={() => step(1)} sx={navSx}
            aria-label={t('tool.nextCall', { defaultValue: 'Next call' })}>
            <ChevronRightIcon sx={{ fontSize: iconVar.sm }} />
        </IconButton>
    </Box> : undefined;

    return <AgentPauseShell
        icon={isCode ? <CodeIcon sx={{ fontSize: textVar.xl, color: theme.palette.primary.main }} />
            : <TerminalIcon sx={{ fontSize: textVar.xl, color: theme.palette.primary.main }} />}
        accentColor={theme.palette.primary.main}
        title={t(isCode ? 'tool.pythonCode' : 'terminal.command', { defaultValue: isCode ? 'Python code' : 'Command' })}
        closeTooltip={t('chartRec.pauseClose')}
        onClose={onClose}
        headerActions={headerActions}
    >
        <PauseScrollRegion defaultMaxHeight="clamp(120px, 32vh, 360px)" sx={{ pb: '8px', pl: '20px', pr: '8px', fontSize: textVar.sm }}>
            <StepToolCall key={execution.id} execution={execution} />
        </PauseScrollRegion>
    </AgentPauseShell>;
};

export const ExplanationPanel: FC<ExplanationPanelProps> = ({ content, onClose, onDelete, onOpen, children }) => {
    const theme = useTheme();
    const { t } = useTranslation();

    return (
        <AgentPauseShell
            icon={<AgentToyIcon sx={{ fontSize: textVar.xl, color: theme.palette.primary.main }} />}
            accentColor={theme.palette.primary.main}
            title={t('chartRec.agentTitle', { defaultValue: 'Agent' })}
            closeTooltip={t('chartRec.pauseClose')}
            deleteTooltip={t('chartRec.pauseDelete')}
            onClose={onClose}
            onDelete={onDelete}
            headerActions={onOpen && <Tooltip title={t('chartRec.openInChat', { defaultValue: 'Open in chat' })}>
                <IconButton size="small" onClick={onOpen} aria-label={t('chartRec.openInChat', { defaultValue: 'Open in chat' })}
                    sx={{ p: '3px', color: 'text.secondary', '&:hover': { color: 'primary.main' } }}>
                    <OpenInFullIcon sx={{ fontSize: 15 }} />
                </IconButton>
            </Tooltip>}
        >
            <PauseScrollRegion defaultMaxHeight="clamp(120px, 32vh, 360px)" sx={{ pb: '8px', pl: '20px', pr: '8px', fontSize: textVar.sm }}>
                <TerminalMessageContent content={content} />
            </PauseScrollRegion>
            {/* Outside the scroll region, so the controls stay in view under a long message; in the message's text size. */}
            {children && <Box sx={{ pl: '20px', pr: '8px', pb: '10px', fontSize: textVar.sm }}>{children}</Box>}
        </AgentPauseShell>
    );
};

interface FailedDraftPanelProps {
    prompt?: string;
    error: string;
    onClose: () => void;
    onRetry: () => void;
    retryDisabled?: boolean;
    retryLabel?: string;
}

/** Focused view for a retained failed analysis round. */
export const FailedDraftPanel: FC<FailedDraftPanelProps> = ({
    prompt,
    error,
    onClose,
    onRetry,
    retryDisabled = false,
    retryLabel,
}) => {
    const theme = useTheme();
    const { t } = useTranslation();
    const accent = theme.palette.error.main;

    return (
        <AgentPauseShell
            icon={<ErrorOutlineRoundedIcon sx={{ fontSize: textVar.xl, color: alpha(accent, 0.75) }} />}
            accentColor={accent}
            title={t('chartRec.interruptedTitle', { defaultValue: 'Interrupted' })}
            closeTooltip={t('chartRec.pauseClose')}
            onClose={onClose}
        >
            <Box sx={{ pb: '8px', pl: '20px', pr: '8px' }}>
                {prompt && (
                    <Typography sx={{
                        mb: '5px', fontSize: textVar.sm, fontWeight: weight(500),
                        color: theme.palette.text.primary, wordBreak: 'break-word',
                    }}>
                        {prompt}
                    </Typography>
                )}
                <Typography sx={{
                    fontSize: textVar.xs, lineHeight: 1.45,
                    color: theme.palette.text.secondary, wordBreak: 'break-word',
                }}>
                    {error}
                </Typography>
                <Box sx={{ display: 'flex', alignItems: 'center', gap: '4px', mt: '7px' }}>
                    <ResponseOptionButton
                        accentColor={theme.palette.primary.main}
                        disabled={retryDisabled}
                        onClick={onRetry}
                    >
                        <ReplayRoundedIcon sx={{ fontSize: iconVar.sm }} />
                        {retryLabel || t('messages.retry', { defaultValue: 'Retry' })}
                    </ResponseOptionButton>
                </Box>
            </Box>
        </AgentPauseShell>
    );
};
