// Copyright (c) Microsoft Corporation.
// Licensed under the MIT License.

/**
 * The item card shared by sessions, workflows, and schedules: a title with inline
 * badges (or a rename field), caption lines, an optional meta row (chips or run
 * links), and icon actions. `compact` suits sidebar libraries; `mini` renders
 * the same parts as a one-line sidebar row. Hover-only actions never take space
 * from the title.
 */

import React, { createContext, useCallback, useContext, useState } from 'react';
import { useTranslation } from 'react-i18next';
import { alpha, Box, ButtonBase, IconButton, TextField, Tooltip, TooltipProps, Typography } from '@mui/material';
import StarRoundedIcon from '@mui/icons-material/StarRounded';
import StarBorderRoundedIcon from '@mui/icons-material/StarBorderRounded';
import { iconVar, textVar } from '../app/layout';
import { sidebarRowActionSx, sidebarRowDangerActionSx, sidebarRowMetaSx, sidebarRowSx, sidebarRowTitleSx, ambientShadow, hoverLift, borderColor, ink, paper, weight } from '../app/tokens';


// Transform and shadow only, so hovering never reflows neighbouring cards.
export const cardHoverSx = {
    transition: 'box-shadow 90ms ease, transform 90ms ease, border-color 90ms ease',
    '&:hover': { borderColor: borderColor.view, boxShadow: ambientShadow('0 2px 8px rgba(32, 33, 36, 0.08)'), transform: hoverLift(1) },
    '@media (prefers-reduced-motion: reduce)': { transition: 'none', '&:hover': { transform: 'none' } },
} as const;

/** The landing page's example cards (sessions and workflows): a raised surface that lifts onto the accent border. */
export const exampleCardSx = (disabled = false) => ({
    position: 'relative', display: 'flex', minWidth: 0,
    border: '1px solid', borderColor: borderColor.card, borderRadius: 1,
    bgcolor: 'background.paper',
    boxShadow: ambientShadow('0 1px 3px rgba(32, 33, 36, 0.06)'),
    transition: 'box-shadow 300ms cubic-bezier(0.4, 0, 0.2, 1), border-color 150ms ease',
    ...(disabled ? {} : { '&:hover': { transform: hoverLift(2), borderColor: 'primary.light', boxShadow: ambientShadow('0 4px 12px rgba(32, 33, 36, 0.12)') } }),
    '@media (prefers-reduced-motion: reduce)': { '&:hover': { transform: 'none' } },
} as const);

/** The example card's whole-card button. */
export const exampleCardButtonSx = {
    display: 'flex', alignItems: 'stretch', flex: 1, width: '100%', minWidth: 0, textAlign: 'left', borderRadius: 'inherit',
    '&.Mui-disabled': { opacity: 0.6 }, '&.Mui-focusVisible': { outline: '2px solid', outlineColor: 'primary.main' },
} as const;

/** A heading over a grid of cards (the landing page's sections, Load Data's sources). */
export const cardSectionTitleSx = { fontSize: textVar.md, fontWeight: weight(500), color: 'text.primary', textAlign: 'left', mb: 1 } as const;

/** The type of every full-size card's title (example, saved and listed items), so the landing grids read as one set. */
export const cardTitleType = { fontSize: textVar.md, fontWeight: weight(400), lineHeight: 1.4 } as const;

export const exampleCardTitleSx = { minWidth: 0, ...cardTitleType, color: 'text.primary',
    overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' } as const;

export const exampleCardDescriptionSx = {
    mt: 0.25, fontSize: textVar.xs, lineHeight: 1.5, color: 'text.secondary', overflowWrap: 'anywhere',
    display: '-webkit-box', WebkitLineClamp: 2, WebkitBoxOrient: 'vertical', overflow: 'hidden',
} as const;

/** Filled background shared by run chips and metadata chips. */
export const mutedChipBg = ink(0.045);

/** An inert metadata chip: optional icon plus short text. */
export const MetaChip: React.FC<{ icon?: React.ReactNode; children: React.ReactNode; label?: string }> = ({ icon, children, label }) =>
    <Box component="span" aria-label={label} sx={{ display: 'inline-flex', alignItems: 'center', gap: 0.5, minWidth: 0, px: 0.625,
        borderRadius: 0.5, bgcolor: mutedChipBg, fontFamily: theme => theme.typography.fontFamily,
        fontSize: textVar.xs, lineHeight: 1.7, color: 'text.secondary', fontVariantNumeric: 'tabular-nums',
        '& .MuiSvgIcon-root': { fontSize: 13 } }}>
        {icon}<span>{children}</span>
    </Box>;

/**
 * Hover surface for information about an item (counts, description, fields), as opposed to
 * the default dark tooltip, which only names an action. A paper card with an arrow at its source.
 */
export const metadataTooltipSlotProps: TooltipProps['slotProps'] = {
    tooltip: { sx: {
        maxWidth: 320, p: 0, maxHeight: 'calc(100vh - 32px)', overflowY: 'auto', overscrollBehavior: 'contain',
        bgcolor: 'background.paper', color: 'text.primary', border: '1px solid', borderColor: 'divider',
        boxShadow: '0 4px 18px rgba(32, 33, 36, 0.14), 0 1px 3px rgba(32, 33, 36, 0.08)', borderRadius: 1,
    } },
    arrow: { sx: { color: 'background.paper', '&::before': { border: '1px solid', borderColor: 'divider', boxSizing: 'border-box' } } },
    popper: { modifiers: [{ name: 'offset', options: { offset: [0, 2] } }] },
};

export const MetadataTooltip: React.FC<{ title: React.ReactNode; children: React.ReactElement; placement?: TooltipProps['placement'] }>
    = ({ title, children, placement = 'right-start' }) =>
    <Tooltip title={title ?? ''} placement={placement} arrow enterDelay={300} enterNextDelay={100} slotProps={metadataTooltipSlotProps}>
        {children}
    </Tooltip>;

/** Content for a metadata hover card: title, one summary line, an optional description, then details (e.g. chips). */
export const MetadataCard: React.FC<{ title: React.ReactNode; summary?: React.ReactNode; description?: React.ReactNode; children?: React.ReactNode }>
    = ({ title, summary, description, children }) =>
    <Box sx={{ p: 1.25 }}>
        <Typography sx={{ fontSize: textVar.sm, fontWeight: weight(600), color: 'text.primary', overflowWrap: 'anywhere' }}>{title}</Typography>
        {summary && <Typography sx={{ fontSize: textVar.xs, color: 'text.secondary', mt: 0.5 }}>{summary}</Typography>}
        {description && <Typography sx={{ fontSize: textVar.xs, lineHeight: 1.55, color: 'text.secondary', mt: 0.5,
            whiteSpace: 'pre-wrap', overflowWrap: 'anywhere' }}>{description}</Typography>}
        {children && <Box sx={{ mt: 0.75 }}>{children}</Box>}
    </Box>;

/** Compact name/detail chips for a metadata card, e.g. columns with types or workflow inputs. */
export const MetadataChips: React.FC<{ items: { name: string; detail?: string }[]; total?: number; limit?: number }>
    = ({ items, total = items.length, limit = 24 }) =>
    <Box sx={{ display: 'flex', flexWrap: 'wrap', gap: 0.5 }}>
        {items.slice(0, limit).map((item, index) => <Box key={`${item.name}-${index}`} component="span" sx={{
            fontSize: textVar.xxs, lineHeight: 1.5, px: 0.5, borderRadius: 0.5, bgcolor: 'action.hover', color: 'text.secondary',
            maxWidth: 130, overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' }}>
            {item.name}{item.detail && <Box component="span" sx={{ color: 'text.disabled', ml: 0.5 }}>{item.detail}</Box>}
        </Box>)}
        {total > limit && <Box component="span" sx={{ fontSize: textVar.xxs, lineHeight: 1.5, px: 0.5, color: 'text.disabled' }}>+{total - limit}</Box>}
    </Box>;

/** Text link beside a panel title that opens the panel's full view; text avoids clashing with the collapse chevron. */
export const ViewAllButton: React.FC<{ label: string; onClick: () => void; disabled?: boolean }> = ({ label, onClick, disabled }) => {
    const { t } = useTranslation();
    return <ButtonBase aria-label={label} title={label} disabled={disabled} onClick={onClick}
        sx={{ ml: 0.75, px: 0.5, borderRadius: 0.5, fontFamily: theme => theme.typography.fontFamily, fontSize: textVar.xs, lineHeight: 1.6,
            color: 'text.secondary', '&:hover': { color: 'primary.main', bgcolor: 'action.hover' },
            '&.Mui-focusVisible': { outline: '2px solid', outlineColor: 'primary.main' }, '&.Mui-disabled': { color: 'text.disabled' } }}>
        {t('app.viewAll')}
    </ButtonBase>;
};

/** Grid for item cards: as many ~220px columns as fit. */
const ITEM_CARD_MIN_WIDTH_PX = 220;
export const itemCardGridSx = {
    display: 'grid',
    gridTemplateColumns: `repeat(auto-fill, minmax(min(100%, ${ITEM_CARD_MIN_WIDTH_PX}px), 1fr))`,
    gap: '16px',
} as const;
/** The landing pages' grid: closer together, for more sessions in the same height (with `dense` cards). */
const DENSE_CARD_GAP_PX = 10;
export const denseCardGridSx = { ...itemCardGridSx, gap: `${DENSE_CARD_GAP_PX}px` } as const;

/** Column count a `denseCardGridSx` grid lays out at its current width, e.g. to cap a grid at whole rows. */
export function useDenseCardGridColumns(): [(element: HTMLElement | null) => void, number] {
    // A common desktop count until the grid is measured (a hidden tab has no width).
    const [columns, setColumns] = useState(4);
    const observerRef = React.useRef<ResizeObserver | null>(null);
    const ref = useCallback((element: HTMLElement | null) => {
        observerRef.current?.disconnect();
        observerRef.current = null;
        if (!element) return;
        const measure = () => element.clientWidth > 0 && setColumns(Math.max(1,
            Math.floor((element.clientWidth + DENSE_CARD_GAP_PX) / (ITEM_CARD_MIN_WIDTH_PX + DENSE_CARD_GAP_PX))));
        measure();
        if (typeof ResizeObserver === 'undefined') return;
        observerRef.current = new ResizeObserver(measure);
        observerRef.current.observe(element);
    }, []);
    return [ref, columns];
}

/** A dense grid of cards kept to `rows` rows: when there are more, the last place is a "Show all" card. `always` shows it
 *  even when these fit, as the full list has others. */
export const CappedCardGrid = <T,>({ items, rows, renderCard, showAllLabel, onShowAll, opensDialog = false, always = false, id }: {
    items: T[]; rows: number; renderCard: (item: T) => React.ReactNode; showAllLabel: string; onShowAll: () => void;
    opensDialog?: boolean; always?: boolean; id?: string;
}) => {
    const [gridRef, columns] = useDenseCardGridColumns();
    const places = rows * columns;
    const capped = items.length + (always ? 1 : 0) > places;
    const showAll = capped || always;
    return <Box ref={gridRef} id={id} sx={denseCardGridSx}>
        {(capped ? items.slice(0, places - 1) : items).map(renderCard)}
        {showAll && <ButtonBase onClick={onShowAll} aria-haspopup={opensDialog ? 'dialog' : undefined}
            sx={{ minHeight: 48, px: 1.5, py: 1, border: '1px dashed', borderColor: borderColor.card, borderRadius: 1, bgcolor: 'background.paper',
                ...cardTitleType, color: 'text.secondary', '&:hover': { color: 'text.primary', borderColor: borderColor.view },
                '&.Mui-focusVisible': { outline: '2px solid', outlineColor: 'primary.main' } }}>
            {showAllLabel}
        </ButtonBase>}
    </Box>;
};

/** Gold accent for starred items. */
export const starredColor = '#e0a526';

/** Star/unstar action for an item card. */
export const StarAction: React.FC<{ starred: boolean; onToggle: () => void }> = ({ starred, onToggle }) => {
    const { t } = useTranslation();
    return <ItemCardAction label={starred ? t('workspace.unstar') : t('workspace.star')} onClick={onToggle}
        icon={starred ? <StarRoundedIcon sx={{ color: starredColor }} /> : <StarBorderRoundedIcon />} />;
};

const StarredMark: React.FC<{ size: number }> = ({ size }) => {
    const { t } = useTranslation();
    return <StarRoundedIcon titleAccess={t('workspace.starred')} sx={{ fontSize: size, color: starredColor, flexShrink: 0 }} />;
};

// Sidebar-sized cards and rows use accent row actions; regular cards use muted ones.
const RowActionContext = createContext(false);

/** Icon action for an item card; `danger` for destructive, `menu` when it opens a menu. */
export const ItemCardAction: React.FC<{ label: string; icon: React.ReactNode; onClick: (anchor: HTMLElement) => void; disabled?: boolean; danger?: boolean;
    menu?: boolean }> = ({ label, icon, onClick, disabled, danger, menu }) => {
    const rowStyle = useContext(RowActionContext);
    return <Tooltip title={label}><span>
        <IconButton size="small" aria-label={label} aria-haspopup={menu ? 'menu' : undefined} disabled={disabled}
            sx={rowStyle ? (danger ? sidebarRowDangerActionSx : sidebarRowActionSx)
                : { p: 0.5, color: danger ? 'error.main' : 'text.secondary', '& .MuiSvgIcon-root': { fontSize: iconVar.md },
                    '&:hover': { color: danger ? 'error.main' : 'text.primary',
                        bgcolor: theme => alpha(danger ? theme.palette.error.main : theme.palette.text.primary, danger ? 0.1 : 0.08) } }}
            onClick={event => { event.stopPropagation(); onClick(event.currentTarget); }}>{icon}</IconButton>
    </span></Tooltip>;
};

export interface ItemCardProps {
    title: React.ReactNode;
    /** Small markers after the title, e.g. a scheduled clock or a demo tag. */
    badges?: React.ReactNode;
    /** Small caption lines under the title; one trailing meta line when `mini`. */
    captions?: React.ReactNode[];
    /** A row under the captions, e.g. metadata chips or run links. */
    meta?: React.ReactNode;
    /** Inline rename editor; replaces the title while present. */
    rename?: { value: string; label: string; onChange: (value: string) => void; onCommit: () => void; onCancel: () => void };
    actions?: React.ReactNode;
    /** Keep actions visible beside the title instead of revealing them on hover. */
    persistentActions?: boolean;
    onOpen?: () => void;
    /** Accessible name of the title button that opens the item. */
    openLabel?: string;
    /** Cmd/Ctrl-click or middle-click, like a link. */
    onOpenInNewTab?: () => void;
    /** Metadata shown in a hover card, usually a `MetadataCard`. */
    tooltip?: React.ReactNode;
    /** Dimmed and inert, e.g. after deletion. */
    inactive?: boolean;
    /** The open item: marked and not clickable. */
    current?: boolean;
    /** Keep the hover state, e.g. while the item's menu is open. */
    active?: boolean;
    /** Sidebar-sized card with wrapping titles. */
    compact?: boolean;
    /** With `compact`: a row of a flat sidebar list, without a box. */
    flat?: boolean;
    /** Cards: less room above and below, for a landing page's grid. */
    dense?: boolean;
    /** One-line sidebar row. */
    mini?: boolean;
    /** Starred by the user: a gold star before the title and, on cards, a faint warm surface. */
    starred?: boolean;
    /** Cards: let a long title wrap to this many lines (in a slightly smaller size) instead of cutting it at one. */
    titleLines?: number;
}

const RenameField: React.FC<{ rename: NonNullable<ItemCardProps['rename']>; mini: boolean }> = ({ rename, mini }) =>
    <TextField autoFocus fullWidth variant="standard" value={rename.value} sx={mini ? { flex: 1 } : undefined}
        onChange={event => rename.onChange(event.target.value)} onClick={event => event.stopPropagation()}
        onBlur={rename.onCommit}
        onKeyDown={event => {
            if (event.nativeEvent.isComposing || event.keyCode === 229) return;
            if (event.key === 'Enter') { event.preventDefault(); rename.onCommit(); }
            else if (event.key === 'Escape') { event.preventDefault(); rename.onCancel(); }
        }}
        slotProps={{ htmlInput: { 'aria-label': rename.label, maxLength: 120 },
            input: { sx: { fontSize: textVar.sm, ...(mini ? { fontWeight: weight(500), py: 0 } : {}) } } }} />;

// Hidden actions take no width; hover, keyboard focus (not a mouse click), or `active` reveal them.
const revealSx = {
    '& .item-actions': { display: 'inline-flex', flexShrink: 0, width: 0, overflow: 'hidden' },
    '&:hover .item-actions, &:has(:focus-visible) .item-actions, &.item-active .item-actions': { width: 'auto', overflow: 'visible' },
    '&:hover .item-meta, &:has(:focus-visible) .item-meta, &.item-active .item-meta': { display: 'none' },
    '@media (hover: none)': { '& .item-actions': { width: 'auto', overflow: 'visible' }, '& .item-meta': { display: 'none' } },
} as const;

const stopClick = (event: React.MouseEvent) => event.stopPropagation();

export const ItemCard: React.FC<ItemCardProps> = ({ title, badges, captions = [], meta, rename, actions, persistentActions = false,
    onOpen, openLabel, onOpenInNewTab, tooltip, inactive = false, current = false, active = false, compact = false, flat = false, dense = false, mini = false, starred = false,
    titleLines = 1 }) => {
    const clickable = !!onOpen && !rename && !inactive && !current;
    const handleClick = (event: React.MouseEvent) => {
        if (rename || inactive) return;
        if ((event.metaKey || event.ctrlKey) && onOpenInNewTab) { onOpenInNewTab(); return; }
        if (clickable) onOpen!();
    };
    const handleAuxClick = (event: React.MouseEvent) => {
        if (event.button === 1 && onOpenInNewTab && !rename && !inactive) { event.preventDefault(); onOpenInNewTab(); }
    };
    const visibleCaptions = captions.filter(Boolean);
    const showActions = !!actions && !inactive && !rename;
    const titleColor = current ? 'primary.main' : 'text.primary';

    if (mini) {
        return <RowActionContext.Provider value>
            <MetadataTooltip title={rename ? '' : tooltip}>
                <Box onClick={handleClick} onAuxClick={handleAuxClick} className={active ? 'item-active sidebar-row-active' : undefined}
                    sx={{ ...sidebarRowSx, ...revealSx, cursor: clickable ? 'pointer' : 'default', opacity: inactive ? 0.55 : 1 }}>
                    {current && <Box sx={{ width: 5, height: 5, borderRadius: '50%', bgcolor: 'primary.main', flexShrink: 0 }} />}
                    {rename ? <RenameField rename={rename} mini /> : <Box sx={{ flex: 1, minWidth: 0, display: 'flex', alignItems: 'center', gap: 0.5 }}>
                        {starred && <StarredMark size={13} />}
                        <Typography noWrap sx={{ ...sidebarRowTitleSx, flex: '0 1 auto',
                            color: titleColor, textDecoration: inactive ? 'line-through' : 'none' }}>{title}</Typography>
                        {badges}
                    </Box>}
                    {!rename && visibleCaptions.length > 0 && <Typography className={showActions ? 'item-meta' : undefined} sx={{ ...sidebarRowMetaSx, ml: 0.5 }}>
                        {visibleCaptions.map((caption, index) => <React.Fragment key={index}>{index > 0 && ' · '}{caption}</React.Fragment>)}
                    </Typography>}
                    {/* The action zone, including the gaps around its icons, never opens the item. */}
                    {showActions && <Box className="item-actions" onClick={stopClick} onAuxClick={stopClick}
                        sx={{ alignSelf: 'stretch', alignItems: 'center', gap: 0.25, my: -0.5, pl: 0.75, cursor: 'default' }}>{actions}</Box>}
                </Box>
            </MetadataTooltip>
        </RowActionContext.Provider>;
    }

    const titleContent = <Box component="span" sx={{ display: 'flex', alignItems: 'center', gap: 0.5, minWidth: 0 }}>
        {starred && <StarredMark size={compact ? 14 : 16} />}
        <Typography component="span" noWrap={!compact && titleLines <= 1} sx={{ color: titleColor, textDecoration: inactive ? 'line-through' : 'none',
            ...(compact ? { ...sidebarRowTitleSx, flex: '0 1 auto', overflowWrap: 'anywhere' }
                : titleLines > 1 ? { minWidth: 0, ...cardTitleType, overflowWrap: 'anywhere', display: '-webkit-box',
                    WebkitLineClamp: titleLines, WebkitBoxOrient: 'vertical', overflow: 'hidden' }
                : { minWidth: 0, ...cardTitleType }) }}>{title}</Typography>
        {badges}
    </Box>;
    const baseSurfaceSx: Record<string, any> = flat ? { ...(clickable ? { '&:hover, &.item-active': { bgcolor: ink(0.045) } } : {}) } : compact
        ? { border: 1, borderColor: 'divider', borderRadius: 1, bgcolor: 'background.paper', ...(clickable ? cardHoverSx : {}) }
        : exampleCardSx(!clickable);
    // Starred: a faint warm wash and a warm-tinted outline; hover keeps the card's own outline. `--item-surface` is the
    // opaque fill the hover actions fade into.
    const starredSurface = `color-mix(in srgb, ${starredColor} 5%, ${paper()})`;
    const surfaceSx = starred ? { ...baseSurfaceSx, '--item-surface': starredSurface, bgcolor: 'var(--item-surface)',
        borderColor: `color-mix(in srgb, ${starredColor} 45%, ${borderColor.card})` } : baseSurfaceSx;
    // The current item in a grid of cards: a primary border.
    const currentSx = current && !compact ? { borderColor: 'primary.main' } : {};
    const card = <Box component="article" onClick={handleClick} onAuxClick={handleAuxClick} className={active ? 'item-active' : undefined} sx={{
        ...surfaceSx,
        ...currentSx,
        position: 'relative', minWidth: 0, textAlign: 'left', fontFamily: theme => theme.typography.fontFamily,
        px: flat ? 1.25 : compact ? 1 : 1.5, py: flat ? 0.5 : compact ? 0.75 : dense ? 1 : 1.5, display: 'flex', flexDirection: 'column', gap: 0.25,
        cursor: clickable ? 'pointer' : 'default', opacity: inactive ? 0.55 : 1,
        '& .item-overlay-actions': { opacity: 0, transition: 'opacity 90ms' },
        '&:hover .item-overlay-actions, &:has(:focus-visible) .item-overlay-actions, &.item-active .item-overlay-actions': { opacity: 1 },
        '@media (hover: none)': { '& .item-overlay-actions': { opacity: 1 } },
    }}>
        <Box sx={{ display: 'flex', alignItems: flat ? 'center' : 'flex-start', gap: 0.5, minWidth: 0 }}>
            {rename ? <RenameField rename={rename} mini={false} />
                : clickable ? <ButtonBase aria-label={openLabel} onClick={event => { event.stopPropagation(); handleClick(event); }}
                    sx={{ flex: 1, minWidth: 0, display: 'block', textAlign: 'left', borderRadius: 0.5,
                        '&.Mui-focusVisible': { outline: '2px solid', outlineColor: 'primary.main' } }}>{titleContent}</ButtonBase>
                : <Box sx={{ flex: 1, minWidth: 0 }}>{titleContent}</Box>}
            {showActions && persistentActions && <RowActionContext.Provider value={compact}>
                <Box onClick={stopClick} sx={{ display: 'inline-flex', flexShrink: 0, alignItems: 'center', gap: 0.25, cursor: 'default' }}>{actions}</Box>
            </RowActionContext.Provider>}
        </Box>
        {visibleCaptions.map((caption, index) => <Typography key={index} component="div"
            sx={{ fontSize: textVar.xs, lineHeight: 1.5, color: 'text.secondary', overflowWrap: 'anywhere' }}>{caption}</Typography>)}
        {meta && <Box sx={{ display: 'flex', flexWrap: 'wrap', alignItems: 'center', gap: 0.5 }}>{meta}</Box>}
        {showActions && !persistentActions && <RowActionContext.Provider value={compact}>
            {/* No box: the card fades to its own background behind the buttons, so captions under them don't read through. */}
            <Box className="item-overlay-actions" onClick={stopClick} onAuxClick={stopClick}
                sx={{ position: 'absolute', bottom: 0, right: 0, display: 'flex', alignItems: 'center', gap: 0.25, cursor: 'default',
                    // A dense card has no room to spare over the buttons, where the title is.
                    pl: 4, pr: 0.5, py: dense ? 0 : 0.5, borderBottomRightRadius: 'inherit',
                    background: theme => `linear-gradient(to right, transparent, var(--item-surface, ${theme.palette.background.paper}) 2rem)` }}>{actions}</Box>
        </RowActionContext.Provider>}
    </Box>;
    return tooltip && !rename ? <MetadataTooltip title={tooltip} placement={compact ? 'right-start' : 'bottom-start'}>{card}</MetadataTooltip> : card;
};
