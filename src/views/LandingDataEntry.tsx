import React, { useEffect, useLayoutEffect, useRef, useState } from 'react';
import { Alert, Box, Button, Chip, Menu, MenuItem, Tooltip, Typography } from '@mui/material';
import { useSelector } from 'react-redux';
import type { DataFormulatorState } from '../app/dfSlice';
import type { LiveQuestion, livePickCopy } from '../app/liveDataPick';
import type { Theme } from '@mui/material/styles';
import UploadFileIcon from '@mui/icons-material/UploadFile';
import BoltOutlinedIcon from '@mui/icons-material/BoltOutlined';
import AddIcon from '@mui/icons-material/Add';
import CreateNewFolderIcon from '@mui/icons-material/CreateNewFolder';
import { useTranslation } from 'react-i18next';
import { requestToolsDialog } from '../app/toolsSettings';
import { AgentChatInput } from './AgentChatInput';
import { ToolsAccessButton } from '../components/ToolsAccess';
import { ConnectorInstance } from '../components/ComponentType';
import { apiRequest } from '../app/apiClient';
import { getUrls } from '../app/utils';
import { iconVar, textVar } from '../app/layout';
import { frameColor, heroInputLine, inkColor } from '../app/look';
import { SPACE_COLUMN } from '../spaces/layout';
import type { SpaceTip } from '../spaces/types';
import { ambientShadow, cardRadius, metaText, paper, weight } from '../app/tokens';

/** What the user and the deployment have, so the landing tips only suggest what applies. */
export interface LandingTipContext {
    hasUserSources: boolean;
    /** The name of the user's latest session, for prompts about their own work. */
    recentSession?: string;
    /** How many saved sessions the user has. */
    sessionCount?: number;
    /** Whether the deployment offers workflows at all. */
    canWorkflow: boolean;
    canSchedule: boolean;
}

/** A space's landing (design-docs/69): what it offers to ask and to try under its chat, and its chat placeholder. */
export interface LandingSpace {
    /** Example questions, those of the dataset in the tab first. */
    questions: string[];
    /** What visitors can do, that of the dataset in the tab first. */
    tips: SpaceTip[];
    /** The name of the dataset in the tab; the tips start over when it changes. */
    dataset?: string;
    /** What Tab fills in the empty chat. */
    tabSuggestion: string;
    placeholder?: string;
}

/** Pack in order, reserving space for More on the last row only if items overflow. */
export const chipsThatFit = (widths: number[], more: number, available: number, gap: number, rows = 1): number => {
    let count = 0;
    for (let row = 0; row < rows; row++) {
        const start = count;
        let used = 0;
        while (count < widths.length) {
            const width = Math.min(widths[count], available) + (count === start ? 0 : gap);
            if (used + width > available) break;
            used += width;
            count++;
        }
        if (count === widths.length) return count;
        if (row === rows - 1) {
            while (count > start && used + gap + more > available) {
                used -= widths[--count] + gap;
            }
        }
    }
    return Math.max(1, count);
};

// The last child of the hidden row reserves space for the overflow control.
const useRowFit = (items: readonly unknown[], moreText: string, gap: number, rows = 1) => {
    const rowRef = useRef<HTMLDivElement>(null);
    const measureRef = useRef<HTMLDivElement>(null);
    const [shown, setShown] = useState(items.length);
    useLayoutEffect(() => {
        const row = rowRef.current;
        const measure = measureRef.current;
        if (!row || !measure) return;
        const fit = () => {
            const widths = [...measure.children].map(child => Math.ceil(child.getBoundingClientRect().width));
            const more = widths.pop() ?? 0;
            setShown(row.clientWidth ? chipsThatFit(widths, more, row.clientWidth, gap, rows) : items.length);
        };
        fit();
        const observer = typeof ResizeObserver === 'undefined' ? undefined : new ResizeObserver(fit);
        observer?.observe(row);
        observer?.observe(measure);
        return () => observer?.disconnect();
    }, [items, moreText, gap, rows]);
    return { rowRef, measureRef, shown };
};

interface LandingDataEntryProps {
    onStartChat: (prompt: string, images: string[], attachments: string[]) => void;
    ensureActiveWorkspace: () => void;
    onUpload?: () => void;
    onConnect?: () => void;
    onLinkFolder?: () => void;
    onSelectConnector: (connector: ConnectorInstance) => void;
    connectors: ConnectorInstance[];
    hideSources?: boolean;
    readOnly?: boolean;
    tipContext?: LandingTipContext;
    space?: LandingSpace;
}

interface LandingTipItem {
    text: string;
    /** An example question, not something the app can do. */
    question?: boolean;
    /** What trying it puts in the chat. */
    prompt?: string;
    setup?: () => void;
}

/** Enough saved sessions that searching across them helps more than scrolling the list. */
const PAST_SESSIONS_TIP_MIN = 5;

/** What the app can do, as far as the user and the deployment allow. */
const useAppTips = (context?: LandingTipContext): LandingTipItem[] => {
    const { t } = useTranslation();
    const config = useSelector((state: DataFormulatorState) => state.serverConfig);
    const tips: LandingTipItem[] = [
        {
            text: t('upload.tip.create', { defaultValue: 'Ask the agent to turn your data into a dashboard or map.' }),
            prompt: t('upload.tip.createPrompt'),
        },
    ];
    if (!config.DISABLE_DATA_CONNECTORS) {
        tips.push({
            text: t('upload.tip.connectSources', { defaultValue: 'Ask the agent how to connect a database like PostgreSQL.' }),
            prompt: t('upload.tip.connectPrompt', { defaultValue: 'Which data sources can I connect to, and what do I need for each?' }),
        });
    } else if (context?.hasUserSources) {
        tips.push({
            text: t('upload.tip.sources', { defaultValue: 'Ask the agent to compare data from two sources.' }),
            prompt: t('upload.tip.sourcesPrompt', { defaultValue: 'What data is in my connected sources, and what could I learn by combining it?' }),
        });
    }
    if ((context?.sessionCount ?? 0) >= PAST_SESSIONS_TIP_MIN) {
        tips.push({
            text: t('upload.tip.pastSessions', { defaultValue: 'The agent can help you summarize past sessions and find stuff from them.' }),
            prompt: t('upload.tip.pastSessionsPrompt', { defaultValue: 'Summarize what I have explored across my past sessions, and point out anything worth following up on.' }),
        });
    }
    if (context?.canWorkflow) {
        tips.push({
            text: context.canSchedule
                ? t('upload.tip.scheduledWorkflow', { defaultValue: 'Schedule a workflow to refresh your report every week.' })
                : t('upload.tip.workflow', { defaultValue: 'Turn your analysis into a workflow you can rerun on fresh data.' }),
            prompt: context.recentSession
                ? t('upload.tip.workflowPrompt', { session: context.recentSession, defaultValue: 'Turn “{{session}}” into a workflow I can run again.' })
                : t('upload.tip.workflowIdeasPrompt', { defaultValue: 'What kinds of workflows can you build for me?' }),
        });
    }
    if (config.MCP_AVAILABLE) {
        tips.push({
            text: t('upload.tip.mcp', { defaultValue: 'Connect an MCP server to give the agent more tools.' }),
            ...(config.TOOLS_MODE && !config.MCP_SERVERS_ON
                ? { setup: () => requestToolsDialog() }
                : { prompt: t('upload.tip.mcpPrompt', { defaultValue: 'Which tools could I add through MCP, and what would each let me do?' }) }),
        });
    }
    if (config.BROWSER_AVAILABLE) {
        tips.push(config.BROWSER_ENABLED ? {
            text: t('upload.tip.browser', { defaultValue: 'Ask the agent to find and chart data from a website.' }),
            prompt: t('upload.tip.browserPrompt', { defaultValue: 'Find this year\'s global temperatures and chart how they compare with past years.' }),
        } : {
            text: t('upload.tip.enableBrowser', { defaultValue: 'Enable browser access so the agent can find data online.' }),
            setup: () => requestToolsDialog('browser'),
        });
    }
    if (config.IS_LOCAL_MODE && config.TERMINAL_AVAILABLE && (config.TERMINAL_ENABLED || !config.TERMINAL_CONFIG_LOCKED)) {
        tips.push(config.TERMINAL_ENABLED ? {
            text: t('upload.tip.terminal', { defaultValue: 'Ask the agent to find data files in your Downloads folder.' }),
            prompt: t('upload.tip.terminalPrompt', { defaultValue: 'Which data files are in my Downloads folder, and what\'s in them?' }),
        } : {
            text: t('upload.tip.enableTerminal', { defaultValue: 'Enable terminal access so the agent can find local files.' }),
            setup: () => requestToolsDialog('terminal'),
        });
    }
    return tips;
};

/** A question short enough for the line under the chat: its opening question ("Who pays for heritage? Compare public
 *  spending…" gives "Who pays for heritage?"); undefined when even that is long. */
export const openingQuestion = (text: string): string | undefined => {
    const opening = text.slice(0, text.indexOf('?') + 1) || text;
    return opening.length <= 100 ? opening : undefined;
};

/** A space's tips: its questions, in turn with what its visitors can do there. */
const useSpaceTips = (space: LandingSpace): LandingTipItem[] => {
    const { t } = useTranslation();
    const questions = space.questions.map(openingQuestion).filter((text): text is string => !!text)
        .map(text => ({ text, prompt: text, question: true }));
    const tips: LandingTipItem[] = space.tips.length || !space.dataset ? space.tips : [{
        text: t('upload.tip.create', { defaultValue: 'Ask the agent to turn your data into a dashboard or map.' }),
        prompt: t('upload.tip.createFromPrompt', { dataset: space.dataset, defaultValue: 'Build a dashboard from the “{{dataset}}” data.' }),
    }];
    return Array.from({ length: Math.max(questions.length, tips.length) }, (_, i) => [questions[i], tips[i]]).flat().filter(Boolean);
};

const AppTips = ({ context, onTry }: { context?: LandingTipContext; onTry?: (prompt: string) => void }) => {
    const tips = useAppTips(context);
    const [start] = useState(() => Math.floor(Math.random() * tips.length));
    return <LandingTips tips={tips} start={start} onTry={onTry} />;
};

const SpaceTips = ({ space, onTry }: { space: LandingSpace; onTry?: (prompt: string) => void }) =>
    <LandingTips tips={useSpaceTips(space)} onTry={onTry} />;

/** One tip at a time under the chat, changing by itself while the user isn't on it. */
const LandingTips = ({ tips, start = 0, onTry }: {
    tips: LandingTipItem[]; start?: number; onTry?: (prompt: string) => void;
}) => {
    const { t } = useTranslation();
    const config = useSelector((state: DataFormulatorState) => state.serverConfig);
    const [index, setIndex] = useState(start);
    const current = index % tips.length;
    const [hovered, setHovered] = useState(false);
    const [focused, setFocused] = useState(false);
    const count = tips.length;
    useEffect(() => {
        if (count < 2 || hovered || focused) return;
        const timer = window.setInterval(() => setIndex(i => (i + 1) % count), 15_000);
        return () => window.clearInterval(timer);
    }, [count, hovered, focused]);
    if (!count) return null;
    const { text, question, prompt, setup } = tips[current];
    return <Box onMouseEnter={() => setHovered(true)} onMouseLeave={() => setHovered(false)}
        onFocus={() => setFocused(true)} onBlur={() => setFocused(false)}
        sx={{ display: 'flex', alignItems: 'center', gap: 0.75, color: 'text.secondary', fontSize: textVar.sm }}>
        <Box sx={{ marginInlineStart: 'auto', minWidth: 0, textAlign: 'start', overflowWrap: 'anywhere' }}>
            <span role="status" aria-live="off">{question ? t('upload.tip.tryAsking', { defaultValue: 'Try asking:' }) : t('upload.tip.prefix', { defaultValue: 'Tips:' })} {text}</span>
            {((prompt && onTry) || (setup && config.TOOLS_MODE)) &&
                <Button size="small" aria-haspopup={setup ? 'dialog' : undefined}
                    onClick={setup ?? (() => prompt && onTry?.(prompt))}
                    sx={{ ml: 0.75, minWidth: 0, minHeight: 22, p: 0, gap: 0.375, fontSize: 'inherit',
                        textTransform: 'none', whiteSpace: 'nowrap', verticalAlign: 'baseline',
                        '&:hover, &.Mui-focusVisible': { bgcolor: 'transparent', textDecoration: 'underline' } }}>
                    {setup ? t('upload.tip.setUp', { defaultValue: 'Set up' }) : t('upload.tip.tryIt', { defaultValue: 'Try' })}
                    <svg width="11" height="11" viewBox="0 0 12 12" aria-hidden>
                        <path d="M2 10 10 2M3 2h7v7" stroke="currentColor" fill="none" />
                    </svg>
                </Button>}
        </Box>
        {count > 1 && <Box sx={{ display: 'flex', alignItems: 'center', flexShrink: 0, fontVariantNumeric: 'tabular-nums',
            // The arrow itself, not its button, ends at the input's edge.
            mr: '-10px', '& button': { minWidth: 24, minHeight: 0, height: 24, p: 0 } }}>
            <Button color="inherit" aria-label={t('app.back', { defaultValue: 'Back' })}
                onMouseDown={event => event.preventDefault()} onClick={() => setIndex(i => (i + count - 1) % count)}>
                <svg width="12" height="12" viewBox="0 0 12 12" aria-hidden><path d="M8 2 4 6l4 4" fill="none" stroke="currentColor" /></svg>
            </Button>
            <span>{current + 1}</span>
            <Button color="inherit" aria-label={t('upload.tip.next', { defaultValue: 'Next tip' })}
                onMouseDown={event => event.preventDefault()} onClick={() => setIndex(i => (i + 1) % count)}>
                <svg width="12" height="12" viewBox="0 0 12 12" aria-hidden><path d="M4 2l4 4-4 4" fill="none" stroke="currentColor" /></svg>
            </Button>
        </Box>}
    </Box>;
};

export const LandingDataEntry: React.FC<LandingDataEntryProps> = ({
    onStartChat, ensureActiveWorkspace, onUpload, onConnect, onLinkFolder, onSelectConnector, connectors, hideSources, readOnly = false, tipContext, space,
}) => {
    const { t } = useTranslation();
    const [input, setInput] = useState('');
    const inputRef = useRef<HTMLTextAreaElement>(null);
    const tried = useRef<string | null>(null);
    const tryPrompt = (prompt: string) => {
        tried.current = prompt;
        setInput(prompt);
    };
    // Once the prompt is in the chat, put the cursor after it, ready to send or change.
    useLayoutEffect(() => {
        if (tried.current !== input) return;
        tried.current = null;
        inputRef.current?.focus();
        inputRef.current?.setSelectionRange(input.length, input.length);
    }, [input]);
    const [images, setImages] = useState<string[]>([]);
    const [attachments, setAttachments] = useState<string[]>([]);
    const [uploadCount, setUploadCount] = useState(0);
    const [error, setError] = useState('');
    const disabled = readOnly || uploadCount > 0;
    const submit = (text: string, imageValues: string[], attachmentValues: string[]) => {
        if (disabled || (!text.trim() && !imageValues.length && !attachmentValues.length)) return;
        onStartChat(text.trim(), imageValues, attachmentValues);
        setInput('');
        setImages([]);
        setAttachments([]);
    };
    // @ points the agent at a source: connected ones first, each keeping the status dot it has below.
    const sourceMentions = React.useMemo(() => {
        const ready = (connector: ConnectorInstance) => connector.connected || Boolean(connector.sso_auto_connect);
        return [...connectors.filter(ready), ...connectors.filter(connector => !ready(connector))].map(connector => ({
            id: connector.id,
            label: connector.display_name,
            detail: ready(connector) ? undefined : t('upload.mentionNotConnected', { defaultValue: 'not connected' }),
            icon: <Box component="span" sx={{ width: 7, height: 7, borderRadius: '50%', flexShrink: 0,
                bgcolor: ready(connector) ? 'success.main' : 'error.main' }} />,
        }));
    }, [connectors, t]);
    const onTry = disabled || input || images.length || attachments.length ? undefined : tryPrompt;
    const quickActions = space ? [
        { label: t('upload.quickActions.space'), prompt: t('upload.quickActions.spacePrompt') },
    ] : [
        { label: t('upload.quickActions.summary'), prompt: t('upload.sessionStart.summary') },
    ];
    if (!space && (hideSources || !onConnect)) {
        quickActions.push({ label: t('upload.quickActions.householdIncome'), prompt: t('upload.tip.createPrompt') });
    }
    return <Box sx={{ width: '100%', maxWidth: space ? SPACE_COLUMN : 800, mx: 'auto', textAlign: 'left' }}>
        {error && <Alert severity="error" onClose={() => setError('')} sx={{ mb: 1 }}>{error}</Alert>}
        <AgentChatInput inputRef={inputRef} value={input} onChange={setInput} images={images} onImagesChange={setImages}
            trailingSlot={<ToolsAccessButton />}
            onSend={() => submit(input, images, attachments)} disabled={disabled} layout="stacked" minRows={space ? 3 : 4}
            attachments={attachments} onAttachmentsChange={setAttachments}
            onNonImageFile={async file => {
                if (readOnly) return;
                ensureActiveWorkspace();
                setUploadCount(count => count + 1);
                setError('');
                try {
                    const formData = new FormData();
                    formData.append('file', file);
                    const { data } = await apiRequest(getUrls().SCRATCH_UPLOAD_URL, { method: 'POST', body: formData });
                    const name = (data?.path || `scratch/${file.name}`).replace(/^scratch\//, '');
                    setAttachments(previous => [...previous, name]);
                } catch (reason) { setError(String(reason)); }
                finally { setUploadCount(count => count - 1); }
            }}
            tabSuggestion={space ? space.tabSuggestion : t('upload.agentChatTabSuggestion', { defaultValue: 'What dataset do we have here?' })}
            mentionOptions={space ? undefined : sourceMentions}
            mentionLabel={t('upload.mentionSources', { defaultValue: 'Data sources' })}
            mentionEmptyText={t('upload.mentionNoMatch', { defaultValue: 'No sources match' })}
            placeholder={space ? space.placeholder || t('upload.demoChatPlaceholder', { defaultValue: 'Ask a question about the data…' })
                : t('upload.agentChatPlaceholder', { defaultValue: 'What would you like to explore?' })}
            sendTooltip={t('upload.agentChatSendTooltip', { defaultValue: 'Start chatting with the agent' })}
            sx={{ borderColor: (theme: Theme) => heroInputLine(theme),
                boxShadow: ambientShadow('0 5px 18px rgba(32, 33, 36, 0.11), 0 1px 4px rgba(32, 33, 36, 0.07)'),
                '&:hover': { boxShadow: ambientShadow('0 6px 20px rgba(32, 33, 36, 0.11), 0 2px 6px rgba(32, 33, 36, 0.06)') } }} />
        <Box sx={{ display: 'flex', flexWrap: 'wrap', alignItems: 'center', columnGap: 3, rowGap: 1, mt: 1.25 }}>
                <Box sx={{ display: 'flex', gap: 1, flexWrap: 'wrap',
                    '& .MuiButton-root': { textTransform: 'none', fontSize: textVar.sm, py: 0.25, px: 1,
                        borderColor: 'divider', color: 'text.primary', '&:hover': { borderColor: 'primary.main', color: 'primary.main' } },
                    '& .MuiButton-startIcon': { ml: 0, mr: 0.5, '& > *:first-of-type': { fontSize: iconVar.md } } }}>
                    {quickActions.map(({ label, prompt }) => <Button key={prompt} size="small" variant="outlined"
                        disabled={!onTry} title={prompt} startIcon={<BoltOutlinedIcon />} onClick={() => submit(prompt, [], [])}>
                        {label}
                    </Button>)}
                </Box>
                <Box sx={{ flex: '1 1 50%', minWidth: 0, lineHeight: 1.5,
                    '& [role="status"]': { color: 'text.primary' } }}>
                    {space ? <SpaceTips key={space.dataset} space={space} onTry={onTry} />
                        : <AppTips context={tipContext} onTry={onTry} />}
                </Box>
        </Box>
        {!space && !hideSources && <LandingSources connectors={connectors} onSelectConnector={onSelectConnector} onUpload={onUpload}
            onLinkFolder={onLinkFolder} onConnect={onConnect} />}
    </Box>;
};

type LandingSourcesProps = Pick<LandingDataEntryProps, 'connectors' | 'onSelectConnector' | 'onUpload' | 'onLinkFolder' | 'onConnect'>;

/** Up to four things to ask the agent, as a block of chips two to a row, in equal columns so the block stays
 *  balanced (a long one wraps in its chip); picking one sends it. */
export const QuickChatOptions: React.FC<{ onPick: (text: string) => void; suggestions: string[] }> = ({ onPick, suggestions }) => {
    // Opaque, so the canvas behind doesn't show through; hover and focus tint it from above.
    const tinted = { bgcolor: paper(), backgroundImage: (theme: Theme) => `linear-gradient(${theme.palette.action.hover}, ${theme.palette.action.hover})` };
    return <Box sx={{ mt: 1.5, display: 'grid', gridTemplateColumns: { xs: 'minmax(0, 1fr)', sm: 'repeat(2, minmax(0, 1fr))' }, gap: 0.75 }}>
        {suggestions.slice(0, 4).map(text => <Chip key={text} label={text} title={text} onClick={() => onPick(text)}
            variant="outlined" size="small" sx={{ fontSize: textVar.xs, minHeight: 26, height: 'auto', py: 0.5, maxWidth: '100%',
                borderRadius: cardRadius('8px'), bgcolor: paper(), color: 'text.secondary', borderColor: (theme: Theme) => frameColor(theme, 0.12, 'divider'),
                // `&&` outranks MUI's clickable-chip hover and focus fills, which are translucent.
                '&&:hover': { ...tinted, borderColor: (theme: Theme) => frameColor(theme, 0.2) }, '&&.Mui-focusVisible': tinted,
                justifyContent: 'flex-start', textAlign: 'left',
                '& .MuiChip-label': { whiteSpace: 'normal', lineHeight: 1.4, px: 1.25 } }} />)}
    </Box>;
};

// Line glyphs on a 12-unit grid, drawn like the sharp look's (components/look/SharpGlyphs): one stroke weight, no fills.
const LIVE_GLYPHS: Record<LiveQuestion, React.ReactNode> = {
    umbrella: <><path d="M1.25 6.5a4.75 4.75 0 0 1 9.5 0z" /><path d="M6 6.5v3.25a1.1 1.1 0 0 1-2.2 0" /></>,
    warmer: <><path d="M4.9 7.4V2.4a1.1 1.1 0 0 1 2.2 0v5" /><circle cx="6" cy="8.9" r="1.85" /></>,
    daylight: <><path d="M1 9.75h10" /><path d="M3.25 9.75a2.75 2.75 0 0 1 5.5 0" /><path d="M6 3.5v1.5M2.4 5.3l1 1M9.6 5.3l-1 1" /></>,
    wiki: <><path d="M6 3.25C4.75 2.4 3.1 2.1 1.5 2.4v7c1.6-.3 3.25 0 4.5.85 1.25-.85 2.9-1.15 4.5-.85v-7C8.9 2.1 7.25 2.4 6 3.25z" /><path d="M6 3.25v7" /></>,
    // A globe, as on the sharp look's map glyph.
    countries: <><circle cx="6" cy="6" r="4.4" /><ellipse cx="6" cy="6" rx="1.9" ry="4.4" /><path d="M1.6 6h8.8" /></>,
    // A crescent moon.
    moon: <><path d="M8.9 8.5A4.6 4.6 0 0 1 4.1 1.6a4.6 4.6 0 1 0 6.3 6.1 4.6 4.6 0 0 1-1.5.8z" /></>,
};
const LiveGlyph: React.FC<{ question: LiveQuestion }> = ({ question }) =>
    <Box component="svg" viewBox="0 0 12 12" aria-hidden sx={{ width: 14, height: 14, flexShrink: 0, overflow: 'visible' }}
        fill="none" stroke="currentColor" strokeWidth={1.1} strokeLinecap="round" strokeLinejoin="round">{LIVE_GLYPHS[question]}</Box>;

/** A blank session's live-data pick, under its chips: an everyday question (`copy`) that loads a live dataset and has
 *  the agent chart it (`onRun`). */
export const LiveDataPick: React.FC<{ onRun: () => Promise<void>; copy: ReturnType<typeof livePickCopy>; onBusy?: (busy: boolean) => void }> = ({
    onRun, copy, onBusy,
}) => {
    const { t } = useTranslation();
    const [state, setState] = useState<'idle' | 'busy' | 'failed'>('idle');
    const run = async () => {
        if (state === 'busy') return;
        setState('busy');
        onBusy?.(true);
        try { await onRun(); setState('idle'); }
        catch (error) { console.warn('Live data pick failed:', error); setState('failed'); }
        finally { onBusy?.(false); }
    };
    return <Box sx={{ display: 'flex', alignItems: 'center', gap: 1, flexWrap: 'wrap', minWidth: 0 }}>
        <Tooltip describeChild title={copy.hint} placement="bottom-start">
            <Button disableRipple onClick={run} disabled={state === 'busy'} startIcon={<LiveGlyph question={copy.question} />} sx={{
                p: 0, minWidth: 0, textTransform: 'none', fontSize: textVar.xs, fontWeight: weight(500), color: 'text.secondary',
                '& .MuiButton-startIcon': { mr: 0.75, ml: 0, '& svg': { transition: 'transform 0.25s ease' } },
                '&:hover': { background: 'none', color: 'primary.main' },
                // The glyph tips when pointed at, and rocks while the data loads.
                '&:hover .MuiButton-startIcon svg': { transform: 'rotate(-10deg)' },
                '&.Mui-disabled': { color: 'text.secondary' },
                '&.Mui-disabled .MuiButton-startIcon svg': { animation: 'liveWobble 0.6s ease-in-out infinite alternate' },
                '@keyframes liveWobble': { from: { transform: 'rotate(-10deg)' }, to: { transform: 'rotate(10deg)' } },
            }}>
                {state === 'busy' ? copy.busy : copy.ask}
            </Button>
        </Tooltip>
        {state === 'failed' && <Typography sx={{ fontSize: textVar.xs, color: 'text.disabled' }}>
            {t('upload.livePick.failed', { defaultValue: "That didn't come through. Try again in a bit." })}
        </Typography>}
    </Box>;
};

const CAROUSEL_MS = 5000;

/**
 * The live-data questions one at a time, in an order shuffled for each visit, under a blank session's chips. They
 * turn every few seconds, but not while pointed at, focused, or loading.
 */
export const LiveQuestionCarousel: React.FC<{
    questions: LiveQuestion[];
    copyFor: (question: LiveQuestion) => ReturnType<typeof livePickCopy>;
    onRun: (question: LiveQuestion) => Promise<void>;
}> = ({ questions, copyFor, onRun }) => {
    const [order] = useState(() => {
        const shuffled = [...questions];
        for (let index = shuffled.length - 1; index > 0; index--) {
            const other = Math.floor(Math.random() * (index + 1));
            [shuffled[index], shuffled[other]] = [shuffled[other], shuffled[index]];
        }
        return shuffled;
    });
    const [index, setIndex] = useState(0);
    const [held, setHeld] = useState(false);
    const [busy, setBusy] = useState(false);
    const reduceMotion = typeof window !== 'undefined' && window.matchMedia?.('(prefers-reduced-motion: reduce)').matches;
    useEffect(() => {
        if (held || busy || order.length < 2 || reduceMotion) return;
        const timer = window.setTimeout(() => setIndex(current => (current + 1) % order.length), CAROUSEL_MS);
        return () => window.clearTimeout(timer);
    }, [index, held, busy, order.length, reduceMotion]);
    if (!order.length) return null;
    const question = order[index % order.length];
    return <Box sx={{ mt: 1.25, display: 'flex', alignItems: 'center', gap: 1.25, minHeight: 22 }}
        onMouseEnter={() => setHeld(true)} onMouseLeave={() => setHeld(false)}
        onFocus={() => setHeld(true)} onBlur={event => { if (!event.currentTarget.contains(event.relatedTarget as Node)) setHeld(false); }}>
        <Box key={question} sx={{ minWidth: 0, animation: reduceMotion ? 'none' : 'liveTurn 0.35s ease-out',
            '@keyframes liveTurn': { from: { opacity: 0, transform: 'translateY(4px)' }, to: { opacity: 1, transform: 'none' } } }}>
            <LiveDataPick copy={copyFor(question)} onRun={() => onRun(question)} onBusy={setBusy} />
        </Box>
    </Box>;
};

/** Under the landing chat: the sources it is connected to, and the ways to add data this deployment allows. A space
 *  page places it after its centred chat, and gets only the space's sources (the server limits them). */
export const LandingSources: React.FC<LandingSourcesProps> = ({ connectors, onSelectConnector, onUpload, onLinkFolder, onConnect }) => {
    const { t } = useTranslation();
    const [anchor, setAnchor] = useState<HTMLElement | null>(null);
    const more = (count: number) => t('sidebar.andMore', { count, defaultValue: '+{{count}} more' });
    const gap = 12;
    const { rowRef, measureRef, shown } = useRowFit(connectors, more(connectors.length), gap, 2);
    const hidden = connectors.slice(shown);
    const dot = (connector: ConnectorInstance) => <Box component="span" sx={{ width: 7, height: 7, borderRadius: '50%', flexShrink: 0,
        bgcolor: connector.connected || connector.sso_auto_connect ? 'success.main' : 'error.main' }} />;
    const linkStyle = {
        display: 'inline-flex', alignItems: 'center', gap: 0.5, p: 0, border: 'none', borderRadius: 0,
        background: 'none', maxWidth: '100%', minWidth: 0, minHeight: 0, textTransform: 'none', whiteSpace: 'normal',
        fontWeight: weight(400), fontSize: '0.8125rem', lineHeight: 1.4, textAlign: 'left', overflowWrap: 'anywhere',
        color: (theme: Theme) => inkColor(theme, 0.76), transition: 'color 120ms ease',
        '& .MuiButton-startIcon': { m: 0, flexShrink: 0, '& .MuiSvgIcon-root': { fontSize: iconVar.md } },
        '&:hover': { background: 'none', color: 'primary.main', textDecoration: 'underline', textUnderlineOffset: 2 },
    } as const;
    const labelStyle = { fontWeight: weight(600), ...metaText({ fontSize: '0.8rem' }),
        // As tall as a line of items, so the label centres on the first one.
        lineHeight: 'calc(0.8125rem * 1.4)', color: (theme: Theme) => inkColor(theme, 0.72) } as const;
    if (!connectors.length && !onUpload && !onLinkFolder && !onConnect) return null;
    // One label column, so both rows' items start together; rows sit further apart than a row's own wrapped lines.
    return <Box sx={{ mt: 4, display: 'grid', gridTemplateColumns: 'max-content minmax(0, 1fr)', alignItems: 'start', columnGap: 1.5, rowGap: 1.5 }}>
        {connectors.length > 0 && <>
            <Typography variant="body2" sx={labelStyle}>
                {t('upload.connectedLabel', { defaultValue: 'Connected:' })}
            </Typography>
            <Box ref={rowRef} sx={{ position: 'relative', minWidth: 0, display: 'flex', flexWrap: 'wrap',
                alignItems: 'center', columnGap: `${gap}px`, rowGap: 0.75 }}>
                <Box aria-hidden sx={{ position: 'absolute', inset: 0, overflow: 'hidden', visibility: 'hidden' }}>
                    <Box ref={measureRef} sx={{ display: 'flex', width: 'max-content' }}>
                        {connectors.map(connector => <Button component="span" key={connector.id} startIcon={dot(connector)}
                            sx={{ ...linkStyle, whiteSpace: 'nowrap' }}>{connector.display_name}</Button>)}
                        <Button component="span" sx={{ ...linkStyle, whiteSpace: 'nowrap' }}>{more(connectors.length)}</Button>
                    </Box>
                </Box>
                {connectors.slice(0, shown).map(connector => <Button disableRipple key={connector.id}
                    onClick={() => onSelectConnector(connector)} title={connector.connection_identity || connector.display_name}
                    sx={linkStyle} startIcon={dot(connector)}>
                    <Box component="span" sx={{ whiteSpace: 'nowrap', overflow: 'hidden', textOverflow: 'ellipsis' }}>{connector.display_name}</Box>
                </Button>)}
                {hidden.length > 0 && <>
                    <Button disableRipple aria-haspopup="menu" aria-expanded={!!anchor} onClick={event => setAnchor(event.currentTarget)}
                        sx={{ ...linkStyle, flexShrink: 0, whiteSpace: 'nowrap', color: 'text.secondary' }}>{more(hidden.length)}</Button>
                    <Menu anchorEl={anchor} open={!!anchor} onClose={() => setAnchor(null)}>
                        {hidden.map(connector => <MenuItem key={connector.id} title={connector.connection_identity || connector.display_name}
                            sx={{ gap: 1, fontSize: textVar.sm, whiteSpace: 'normal', overflowWrap: 'anywhere' }}
                            onClick={() => { setAnchor(null); onSelectConnector(connector); }}>
                            {dot(connector)}{connector.display_name}
                        </MenuItem>)}
                    </Menu>
                </>}
            </Box>
        </>}
        {(onUpload || onLinkFolder || onConnect) && <>
            <Typography variant="body2" sx={labelStyle}>
                {t('upload.addSourceLabel', { defaultValue: 'Add data:' })}
            </Typography>
            <Box sx={{ minWidth: 0, display: 'flex', flexWrap: 'wrap', alignItems: 'center', columnGap: `${gap}px`, rowGap: 0.75 }}>
                {onUpload && <Button disableRipple startIcon={<UploadFileIcon />} onClick={onUpload} sx={linkStyle}>
                    {t('upload.uploadData', { defaultValue: 'Upload data' })}
                </Button>}
                {onLinkFolder && <Button disableRipple startIcon={<CreateNewFolderIcon />} onClick={onLinkFolder} sx={linkStyle}>
                    {t('upload.localFolder', { defaultValue: 'Link local folder' })}
                </Button>}
                {onConnect && <Button disableRipple startIcon={<AddIcon />} onClick={onConnect} sx={linkStyle}>
                    {t('upload.addConnection', { defaultValue: 'Connect databases' })}
                </Button>}
            </Box>
        </>}
    </Box>;
};
