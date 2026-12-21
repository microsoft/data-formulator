// Copyright (c) Microsoft Corporation.
// Licensed under the MIT License.
//
// Shared chat-style input box for agent surfaces. Renders a rounded
// border with focus glow, an inline image-preview row, a file-attach
// affordance, a multiline `InputBase`, and a send/stop button. Used by
// the landing-page and upload-menu quick-start boxes (paste
// image, drag attach, Shift+Enter, etc.).

import * as React from 'react';
import { useRef, useState } from 'react';
import {
    Box,
    IconButton,
    InputBase,
    MenuItem,
    MenuList,
    Paper,
    Popper,
    Tooltip,
    Typography,
    alpha,
    useTheme,
} from '@mui/material';
import AttachFileIcon from '@mui/icons-material/AttachFile';
import CloseIcon from '@mui/icons-material/Close';
import InsertDriveFileOutlinedIcon from '@mui/icons-material/InsertDriveFileOutlined';
import ArrowUpwardRoundedIcon from '@mui/icons-material/ArrowUpwardRounded';
import StopIcon from '@mui/icons-material/Stop';
import { useTranslation } from 'react-i18next';
import { borderColor, transition, ambientShadow, cardRadius, ink } from '../app/tokens';
import { inputFocusShadow } from '../app/look';
import { iconVar, textVar } from '../app/layout';
import { pastedTextFile } from '../app/pastedText';
import { FileDropOverlay, useFileDrop } from '../components/FileDrop';

/** Something the user can point the agent at by typing @ (e.g. a connected data source). */
export interface MentionOption {
    id: string;
    label: string;
    /** Short note shown at the right, e.g. "not connected". */
    detail?: string;
    icon?: React.ReactNode;
}

/** The @ being typed at the end of the text, if any: where it starts and what follows it. */
export const activeMention = (value: string, options: MentionOption[]): { start: number; query: string } | null => {
    const start = value.lastIndexOf('@');
    if (start < 0 || (start > 0 && !/\s/.test(value[start - 1]))) return null;
    const query = value.slice(start + 1);
    if (query.includes('\n')) return null;
    // Names can contain spaces ("Seattle Open Data"), so a space ends the mention only once nothing matches.
    if (/\s/.test(query) && !options.some(option => option.label.toLowerCase().startsWith(query.toLowerCase()))) return null;
    return { start, query };
};

export interface AgentChatInputProps {
    value: string;
    onChange: (v: string) => void;
    images: string[];
    onImagesChange: React.Dispatch<React.SetStateAction<string[]>>;
    onSend: () => void;
    onStop?: () => void;
    inProgress?: boolean;
    disabled?: boolean;
    placeholder?: string;
    autoFocus?: boolean;
    /**
     * What `<input type="file">` accepts. Defaults to images + common
     * tabular text files.
     */
    fileAccept?: string;
    /**
     * Called when the user attaches a non-image file. If omitted,
     * non-image files are silently ignored (image-only mode).
     */
    onNonImageFile?: (file: File) => void;
    onFileCreated?: () => void;
    /**
     * Optional list of attached non-image files (e.g. uploaded Excel/CSV).
     * Rendered as removable chips above the input — mirrors the
     * image-preview row. The parent owns the array and handles
     * upload/removal side effects (e.g. stripping the matching
     * `[Uploaded: name]` mention from the prompt).
     */
    attachments?: string[];
    onAttachmentsChange?: (names: string[]) => void;
    sendTooltip?: string;
    stopTooltip?: string;
    attachTooltip?: string;
    inputRef?: React.Ref<HTMLTextAreaElement>;
    /** Min visible rows for the text area. Defaults to 1. */
    minRows?: number;
    /** Max visible rows for the text area. Defaults to 8. */
    maxRows?: number;
    /**
     * Optional leading slot rendered to the left of the attach button —
     * used by surfaces (e.g. landing page) that want a branded icon
     * instead of, or in addition to, the attach affordance.
     */
    leadingSlot?: React.ReactNode;
    /** Rendered right after the attach button, as in the chat box (e.g. the Tools chip). */
    trailingSlot?: React.ReactNode;
    /**
     * If false, the attach button is hidden (paste of images still works).
     */
    showAttachButton?: boolean;
    /**
     * Layout style.
     *  - 'inline'  (default): leading slot, attach, input, send share a single row.
     *  - 'stacked': input occupies its own row; the leading slot + attach button
     *               sit in a bottom-left toolbar, send button in bottom-right.
     *               Recommended when `minRows > 1`.
     */
    layout?: 'inline' | 'stacked';
    /**
     * Optional content rendered above the input (e.g. a chip bar of
     * available data sources). Only used in `'stacked'` layout.
     */
    topSlot?: React.ReactNode;
    /**
     * When set and the input is empty, pressing Tab fills the input
     * with this string (acts as an accept-suggestion shortcut).
     */
    tabSuggestion?: string;
    /**
     * When provided and the input is focused & empty, surfaces these
     * prompts as a Google-style overlay dropdown below the input.
     * Each item's `onClick` is invoked when the user picks it — the
     * caller is responsible for filling text / attaching images so
     * suggestions can hand off arbitrary state (e.g. a sample image
     * plus a long prompt). Does not push surrounding content.
     */
    focusSuggestions?: Array<{ label: string; onClick: () => void; kind?: string; icon?: React.ReactNode }>;
    /**
     * Optional header label shown above the focus-suggestion list.
     * Defaults to "Try asking".
     */
    focusSuggestionsLabel?: string;
    /**
     * Where to anchor the focus-suggestion overlay relative to the input.
     *  - 'bottom' (default): drops down below the input.
     *  - 'top': pops up above the input. Use when the input is pinned to
     *    the bottom of its container and downward overlays would clip.
     */
    focusSuggestionsPlacement?: 'top' | 'bottom';
    /**
     * Things the user can mention with @, already in the order to offer them. Typing filters them
     * (names starting with the text first); picking one inserts `@label `.
     */
    mentionOptions?: MentionOption[];
    /** Accessible name of the @ menu. */
    mentionLabel?: string;
    /** Shown when nothing matches what was typed after @. */
    mentionEmptyText?: string;
    sx?: any;
}

export const AgentChatInput: React.FC<AgentChatInputProps> = ({
    value,
    onChange,
    images,
    onImagesChange,
    onSend,
    onStop,
    inProgress = false,
    disabled = false,
    placeholder,
    autoFocus = false,
    fileAccept = 'image/*,.csv,.json,.xlsx,.xls,.txt,.tsv',
    onNonImageFile,
    attachments,
    onAttachmentsChange,
    sendTooltip,
    stopTooltip,
    attachTooltip,
    inputRef,
    minRows,
    maxRows = 8,
    leadingSlot,
    trailingSlot,
    showAttachButton = true,
    layout = 'inline',
    topSlot,
    tabSuggestion,
    focusSuggestions,
    focusSuggestionsLabel,
    focusSuggestionsPlacement = 'bottom',
    mentionOptions,
    mentionLabel,
    mentionEmptyText,
    sx,
}) => {
    const theme = useTheme();
    const { t } = useTranslation();
    const fileInputRef = useRef<HTMLInputElement>(null);
    const localInputRef = useRef<HTMLTextAreaElement>(null);
    const actualInputRef = (inputRef as React.RefObject<HTMLTextAreaElement>) || localInputRef;
    const [focused, setFocused] = useState(false);
    const cardRef = useRef<HTMLDivElement>(null);
    const [mentionIndex, setMentionIndex] = useState(0);
    const [mentionDismissed, setMentionDismissed] = useState<string | null>(null);
    const mention = mentionOptions?.length ? activeMention(value, mentionOptions) : null;
    const mentionMatches = React.useMemo(() => {
        if (!mention || !mentionOptions) return [];
        const query = mention.query.trim().toLowerCase();
        const starts = mentionOptions.filter(option => option.label.toLowerCase().startsWith(query));
        const contains = mentionOptions.filter(option => !starts.includes(option) && option.label.toLowerCase().includes(query));
        return [...starts, ...contains];
    }, [mention?.query, mentionOptions]);
    // Escape hides the menu until the text before the cursor changes.
    const mentionOpen = Boolean(mention) && focused && mentionDismissed !== value && !inProgress && !disabled;
    React.useEffect(() => { setMentionIndex(0); }, [mention?.query]);
    const confirmMention = (option: MentionOption) => {
        if (!mention) return;
        onChange(value.slice(0, mention.start) + `@${option.label} `);
        setMentionIndex(0);
        actualInputRef.current?.focus();
    };
    const showFocusSuggestions = focused
        && value.length === 0
        && !!focusSuggestions
        && focusSuggestions.length > 0;

    React.useEffect(() => {
        if (autoFocus) actualInputRef.current?.focus();
         
    }, []);

    const canSend = (value.trim().length > 0 || images.length > 0 || !!attachments?.length) && !inProgress && !disabled;

    // Shared file intake: images become inline previews, everything else is
    // handed to `onNonImageFile` (scratch upload → attachment chip). Used by
    // paste, the + attach button, and drag-and-drop so all three behave the
    // same.
    const processFiles = (files: File[]) => {
        files.forEach(file => {
            if (file.type.startsWith('image/')) {
                const reader = new FileReader();
                reader.onload = () => {
                    if (reader.result) onImagesChange(prev => [...prev, reader.result as string]);
                };
                reader.readAsDataURL(file);
            } else if (onNonImageFile) {
                onNonImageFile(file);
            }
        });
    };

    const { active: isDragActive, handlers: dropHandlers } = useFileDrop({ enabled: !inProgress && !disabled, onFiles: processFiles });

    const pasteCount = useRef(0);
    const handlePaste = (e: React.ClipboardEvent<HTMLDivElement>) => {
        // A large text paste is attached as a document when this surface accepts files (see pastedText.ts).
        if (!e.clipboardData?.files?.length && onNonImageFile) {
            const pasted = pastedTextFile(e.clipboardData?.getData('text/plain') ?? '', pasteCount.current + 1);
            if (pasted) {
                e.preventDefault();
                pasteCount.current += 1;
                onNonImageFile(pasted);
                return;
            }
        }
        if (e.clipboardData?.files?.length) {
            const imageFiles = Array.from(e.clipboardData.files).filter(f => f.type.startsWith('image/'));
            if (imageFiles.length > 0) {
                e.preventDefault();
                imageFiles.forEach(file => {
                    const reader = new FileReader();
                    reader.onload = () => {
                        if (reader.result) onImagesChange(prev => [...prev, reader.result as string]);
                    };
                    reader.readAsDataURL(file);
                });
            }
        }
    };

    const handleFileUpload = (e: React.ChangeEvent<HTMLInputElement>) => {
        const file = e.target.files?.[0];
        if (!file) return;
        processFiles([file]);
        if (fileInputRef.current) fileInputRef.current.value = '';
    };

    const handleKeyDown = (e: React.KeyboardEvent) => {
        // While an IME composes (Korean, Japanese, Chinese), Enter and Tab belong to the IME.
        // Safari reports the Enter that confirms a composition as keyCode 229.
        if (e.nativeEvent.isComposing || e.keyCode === 229) return;
        if (mentionOpen) {
            if (e.key === 'ArrowDown' || e.key === 'ArrowUp') {
                e.preventDefault();
                const step = e.key === 'ArrowDown' ? 1 : -1;
                setMentionIndex(index => Math.max(0, Math.min(mentionMatches.length - 1, index + step)));
                return;
            }
            if ((e.key === 'Enter' || e.key === 'Tab') && mentionMatches.length > 0) {
                e.preventDefault();
                confirmMention(mentionMatches[Math.min(mentionIndex, mentionMatches.length - 1)]);
                return;
            }
            if (e.key === 'Escape') {
                e.preventDefault();
                setMentionDismissed(value);
                return;
            }
        }
        if (e.key === 'Enter' && !e.shiftKey) {
            e.preventDefault();
            if (canSend) onSend();
            return;
        }
        if (e.key === 'Tab' && !e.shiftKey && tabSuggestion && value.length === 0) {
            e.preventDefault();
            onChange(tabSuggestion);
        }
    };

    const attachButton = showAttachButton ? (
        <Tooltip title={attachTooltip ?? 'Attach file'}>
            <span>
                <IconButton size="small" aria-label={attachTooltip ?? 'Attach file'}
                    disabled={inProgress || disabled} onClick={() => fileInputRef.current?.click()}>
                    <AttachFileIcon sx={{ fontSize: iconVar.lg }} />
                </IconButton>
            </span>
        </Tooltip>
    ) : null;

    const sendButton = inProgress && onStop ? (
        <Tooltip title={stopTooltip ?? t('dataLoading.stopTooltip')} placement="top">
            <IconButton size="small" onClick={onStop}
                sx={{
                    width: 28, height: 28,
                    bgcolor: alpha(theme.palette.error.main, 0.08),
                    color: 'error.main',
                    border: `1px solid ${alpha(theme.palette.error.main, 0.2)}`,
                    '&:hover': {
                        bgcolor: alpha(theme.palette.error.main, 0.16),
                        color: 'error.dark',
                        borderColor: alpha(theme.palette.error.main, 0.35),
                    },
                }}>
                <StopIcon sx={{ fontSize: iconVar.sm }} />
            </IconButton>
        </Tooltip>
    ) : (
        <Tooltip title={sendTooltip ?? t('dataLoading.sendTooltip')} placement="top">
            <span>
                <IconButton size="small" onClick={onSend} disabled={!canSend}
                    aria-label={sendTooltip ?? t('dataLoading.sendTooltip')}
                    sx={{
                        width: 28, height: 28,
                        bgcolor: canSend ? 'primary.main' : 'transparent',
                        color: canSend ? 'white' : 'text.disabled',
                        '&:hover': { bgcolor: canSend ? 'primary.dark' : 'transparent' },
                        '&.Mui-disabled': { bgcolor: 'transparent', color: 'text.disabled' },
                    }}>
                    <ArrowUpwardRoundedIcon sx={{ fontSize: iconVar.lg }} />
                </IconButton>
            </span>
        </Tooltip>
    );

    const hiddenFileInput = (
        <input type="file" ref={fileInputRef} style={{ display: 'none' }}
            accept={fileAccept}
            onChange={handleFileUpload} />
    );

    const inputField = (
        <InputBase
            inputRef={actualInputRef}
            multiline
            minRows={minRows}
            maxRows={maxRows}
            value={value}
            onChange={(e) => onChange(e.target.value)}
            onKeyDown={handleKeyDown}
            onPaste={handlePaste}
            onFocus={() => setFocused(true)}
            // Delay blur so a mousedown on a suggestion can fire first.
            // Suggestion items also call preventDefault on mousedown, so
            // in practice the textarea stays focused while we fill it.
            onBlur={() => window.setTimeout(() => setFocused(false), 120)}
            placeholder={placeholder}
            disabled={inProgress || disabled}
            sx={{
                flex: 1,
                width: '100%',
                px: 1,
                py: 0.75,
                fontSize: textVar.lg,
                lineHeight: 1.5,
                alignItems: 'flex-start',
                '& .MuiInputBase-input': { width: '100%' },
            }}
        />
    );


    return (
        <Box sx={{ position: 'relative', width: '100%' }}>
            <Box
                ref={cardRef}
                {...dropHandlers}
                sx={{
                    position: 'relative',
                    border: `1px solid ${borderColor.divider}`,
                    borderRadius: cardRadius('12px'),
                    bgcolor: theme.palette.background.paper,
                    boxShadow: ambientShadow('0 1px 6px rgba(32, 33, 36, 0.10), 0 1px 2px rgba(32, 33, 36, 0.06)'),
                    transition: transition.fast,
                    '&:hover': {
                        boxShadow: ambientShadow('0 2px 10px rgba(32, 33, 36, 0.14), 0 1px 3px rgba(32, 33, 36, 0.08)'),
                    },
                    '&:focus-within': {
                        borderColor: theme.palette.primary.main,
                        boxShadow: inputFocusShadow(theme),
                    },
                    display: 'flex',
                    flexDirection: 'column',
                    overflow: 'hidden',
                    ...sx,
                }}
            >
                <FileDropOverlay active={isDragActive} />
                <Popper open={mentionOpen} anchorEl={cardRef.current} placement={focusSuggestionsPlacement === 'top' ? 'top-start' : 'bottom-start'}
                    style={{ zIndex: 1300 }}>
                    <Paper elevation={4} sx={{ my: 0.5, maxHeight: 280, overflow: 'auto', minWidth: 240, maxWidth: 400 }}>
                        <MenuList dense aria-label={mentionLabel} sx={{ py: 0.5 }}>
                            {mentionMatches.map((option, index) => (
                                <MenuItem key={option.id} selected={index === mentionIndex}
                                    // Keep the textarea focused so the menu doesn't close before the click lands.
                                    onMouseDown={event => event.preventDefault()}
                                    onClick={() => confirmMention(option)}
                                    sx={{ fontSize: textVar.sm, py: 0.5, gap: 1 }}>
                                    {option.icon}
                                    <Box component="span" sx={{ flex: 1, minWidth: 0, overflow: 'hidden', textOverflow: 'ellipsis' }}>@{option.label}</Box>
                                    {option.detail && <Box component="span" sx={{ color: 'text.secondary', fontSize: textVar.xs, flexShrink: 0 }}>{option.detail}</Box>}
                                </MenuItem>
                            ))}
                            {mentionMatches.length === 0 && <MenuItem disabled sx={{ fontSize: textVar.sm, py: 0.5 }}>{mentionEmptyText}</MenuItem>}
                        </MenuList>
                    </Paper>
                </Popper>
                {/* Top slot (e.g. data-source chip bar) sits flush with the
                    input area below — no divider, same background. */}
                {topSlot && (
                    <Box sx={{ px: 1, pt: 0.75, pb: 0.25 }}>
                        {topSlot}
                    </Box>
                )}

                {/* Image previews */}
                {images.length > 0 && (
                    <Box sx={{ display: 'flex', gap: 0.75, p: 1, pb: 0, flexWrap: 'wrap' }}>
                        {images.map((img, i) => (
                            <Box key={i} sx={{ position: 'relative', flexShrink: 0 }}>
                                <Box component="img" src={img}
                                    sx={{
                                        width: 56, height: 56, objectFit: 'cover',
                                        borderRadius: 1, border: `1px solid ${borderColor.component}`,
                                    }} />
                                <IconButton size="small"
                                    onClick={() => onImagesChange(prev => prev.filter((_, idx) => idx !== i))}
                                    sx={{
                                        position: 'absolute', top: -4, right: -4,
                                        width: 18, height: 18,
                                        bgcolor: ink(0.55), color: 'white',
                                        '&:hover': { bgcolor: ink(0.75) },
                                    }}>
                                    <CloseIcon sx={{ fontSize: iconVar.xs }} />
                                </IconButton>
                            </Box>
                        ))}
                    </Box>
                )}

                {/* Attached non-image file chips (Excel, CSV, JSON, …) */}
                {attachments && attachments.length > 0 && (
                    <Box sx={{ display: 'flex', gap: 0.5, px: 1, pt: 1, pb: 0, flexWrap: 'wrap' }}>
                        {attachments.map((name, i) => (
                            <Box key={`${name}-${i}`} sx={{
                                display: 'inline-flex', alignItems: 'center', gap: 0.5,
                                pl: 0.75, pr: 0.25, py: 0.25,
                                color: 'text.secondary',
                                bgcolor: alpha(theme.palette.text.primary, 0.04),
                                border: `1px solid ${borderColor.divider}`,
                                borderRadius: 1,
                                maxWidth: 220,
                            }}>
                                <InsertDriveFileOutlinedIcon sx={{ fontSize: iconVar.sm, color: 'text.disabled', flexShrink: 0 }} />
                                <Typography
                                    variant="caption"
                                    title={name}
                                    sx={{
                                        fontSize: textVar.xs, lineHeight: 1.4,
                                        overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap',
                                    }}
                                >
                                    {name}
                                </Typography>
                                {onAttachmentsChange && (
                                    <IconButton size="small"
                                        onClick={() => onAttachmentsChange(attachments.filter((_, idx) => idx !== i))}
                                        sx={{ width: 16, height: 16, p: 0, color: 'text.disabled',
                                            '&:hover': { color: 'text.primary', bgcolor: alpha(theme.palette.text.primary, 0.06) } }}>
                                        <CloseIcon sx={{ fontSize: textVar.xs }} />
                                    </IconButton>
                                )}
                            </Box>
                        ))}
                    </Box>
                )}

                {hiddenFileInput}

                {layout === 'stacked' ? (
                    <>
                        {/* Input takes its own row so multi-line text aligns naturally. */}
                        <Box sx={{ px: 1, pt: 0.5, width: '100%', boxSizing: 'border-box', display: 'flex' }}>
                            {inputField}
                        </Box>
                        {/* Bottom toolbar: leading slot, attach, trailing slot on the left; send on the right. */}
                        <Box sx={{
                            display: 'flex',
                            alignItems: 'center',
                            justifyContent: 'space-between',
                            px: 0.75,
                            pb: 0.5,
                            pt: 0.25,
                            gap: 0.5,
                        }}>
                            <Box sx={{ display: 'flex', alignItems: 'center', gap: 0.5 }}>
                                {leadingSlot}
                                {attachButton}
                                {trailingSlot}
                            </Box>
                            <Box sx={{ display: 'flex', alignItems: 'center', gap: 0.5 }}>
                                {sendButton}
                            </Box>
                        </Box>
                    </>
                ) : (
                    /* Inline layout: everything on a single row. */
                    <Box sx={{ display: 'flex', alignItems: 'flex-end', px: 1, py: 0.5 }}>
                        {leadingSlot}
                        {showAttachButton && (
                            <Box sx={{ mb: 0.25 }}>{attachButton}</Box>
                        )}
                        {trailingSlot}
                        {inputField}
                        <Box sx={{ mb: 0.25 }}>{sendButton}</Box>
                    </Box>
                )}
            </Box>

            {/* Google-style suggestion overlay. Anchored to the outer
                relative wrapper so it overlays content below instead of
                pushing layout. */}
            {showFocusSuggestions && (
                <Box
                    sx={{
                        position: 'absolute',
                        ...(focusSuggestionsPlacement === 'top'
                            ? { bottom: 'calc(100% + 4px)' }
                            : { top: 'calc(100% + 4px)' }),
                        left: 0,
                        right: 0,
                        zIndex: 20,
                        borderRadius: 3,
                        border: `1px solid ${borderColor.divider}`,
                        bgcolor: theme.palette.background.paper,
                        boxShadow: '0 4px 16px rgba(32, 33, 36, 0.16), 0 2px 6px rgba(32, 33, 36, 0.08)',
                        py: 0.5,
                        overflow: 'hidden',
                    }}
                >
                    <Typography
                        variant="caption"
                        sx={{
                            display: 'block',
                            px: 1.5,
                            py: 0.5,
                            color: 'text.secondary',
                            fontSize: '0.7rem',
                            letterSpacing: '0.02em',
                        }}
                    >
                        {focusSuggestionsLabel ?? 'Try asking'}
                    </Typography>
                    {focusSuggestions!.map((s, i) => (
                        <Box
                            key={i}
                            onMouseDown={(e) => {
                                // Prevent the textarea from blurring so the
                                // overlay doesn't disappear mid-click.
                                e.preventDefault();
                                s.onClick();
                                actualInputRef.current?.focus();
                            }}
                            sx={{
                                display: 'flex',
                                alignItems: 'center',
                                gap: 1,
                                px: 1.5,
                                py: 0.5,
                                cursor: 'pointer',
                                color: 'text.primary',
                                '&:hover': { bgcolor: 'action.hover', color: 'text.primary' },
                            }}
                        >
                            {s.icon ? (
                                <Box
                                    aria-hidden
                                    sx={{
                                        display: 'flex',
                                        alignItems: 'center',
                                        justifyContent: 'center',
                                        width: 16, flexShrink: 0,
                                        color: 'text.secondary',
                                    }}
                                >
                                    {s.icon}
                                </Box>
                            ) : null}
                            <Typography
                                variant="body2"
                                sx={{
                                    flex: 1, minWidth: 0,
                                    fontSize: textVar.lg,
                                    overflow: 'hidden',
                                    textOverflow: 'ellipsis',
                                    whiteSpace: 'nowrap',
                                    color: 'inherit',
                                    ...(s.icon ? {} : {
                                        '&::before': {
                                            content: '"–"',
                                            display: 'inline-block',
                                            width: '1em',
                                            color: 'text.disabled',
                                        },
                                    }),
                                }}
                            >
                                {s.label}
                            </Typography>
                        </Box>
                    ))}
                </Box>
            )}
        </Box>
    );
};
