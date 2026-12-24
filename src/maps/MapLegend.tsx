// Copyright (c) Microsoft Corporation.
// Licensed under the MIT License.

/** Legends for map layers: gradients, classes, categories (click to hide), and sizes. */

import React, { FC } from 'react';
import { Box, Typography } from '@mui/material';

import { arrowPath, type LegendModel } from './scales';
import type { Extent, PackLegend } from './legendPack';
import { textWidth } from './MapRenderer';
import { weight } from '../app/tokens';

const swatch = { width: 12, height: 12, borderRadius: '2px', flexShrink: 0 } as const;

/** A category entry's measures in px (its label's line fixed, so a list's height is known before it is drawn). */
const entryMetrics = (small: boolean | undefined) => small
    ? { font: '0.64rem', fontPx: 10.24, line: 15, swatch: 12, gap: 4, columnGap: 6 }
    : { font: '0.7rem', fontPx: 11.2, line: 17, swatch: 15, gap: 6, columnGap: 8 };
const ENTRY_GAP = 2;
const labelCap = (compact?: boolean, dense?: boolean) => compact ? 64 : dense ? 136 : 160;
/** The title's: font size and line (px), the space under it, and the width it wraps (dense) or is cut (compact) at. */
const titleMetrics = (compact?: boolean, dense?: boolean) => compact || dense
    ? { fontPx: 10.56, line: 10.56 * 1.2, below: 2, cap: compact ? 150 : 160, wraps: !!dense }
    : { fontPx: 11.52, line: 11.52 * 1.2, below: 4, cap: Infinity, wraps: false };

/**
 * A legend's size as drawn (in its corner or joined to the controls; not `thin`), for legendPack.ts: a list of
 * categories by its entries, the rest as a box. Text is measured (textWidth), so the estimate follows the labels.
 */
export function legendExtent(legend: LegendModel, options: { compact?: boolean; dense?: boolean; toggleLabels?: string[] }): PackLegend {
    const { compact, dense, toggleLabels = [] } = options;
    const small = compact || dense;
    const heading = titleMetrics(compact, dense);
    // Semi-bold runs a little wider than the regular face measured.
    const titleWidth = textWidth(legend.title, heading.fontPx) * 1.05 + 1;
    const lines = heading.wraps ? Math.max(1, Math.ceil(titleWidth / heading.cap)) : 1;
    const title: Extent = { width: Math.min(titleWidth, heading.cap), height: lines * heading.line + heading.below };
    const box = (width: number, height: number): PackLegend => ({ kind: 'fixed', width: Math.ceil(Math.max(width, title.width)), height: Math.ceil(title.height + height) });
    switch (legend.kind) {
        case 'categories': {
            const entry = entryMetrics(small);
            const cap = labelCap(compact, dense);
            const entries = legend.items.map(item => Math.ceil(4 + entry.swatch + entry.gap + Math.min(cap, textWidth(item.label, entry.fontPx) + 1)));
            const toggle = Math.ceil(8 + Math.max(0, ...toggleLabels.map(label => textWidth(label, entry.fontPx) * 1.05)));
            return { kind: 'list', title, entries, rowHeight: entry.line + 2 + ENTRY_GAP, columnGap: entry.columnGap, toggle };
        }
        case 'gradient': return box(compact ? 120 : 180, 10 + 2 + 10.88 * 1.5);
        case 'classes': return box(compact ? 130 : 200, 10 + 14);
        case 'bivariate': return { kind: 'fixed', width: Math.ceil(20 + Math.max(54, textWidth(`${legend.title} →`, 10.56))), height: 74 };
        case 'sizes': {
            if (legend.shape === 'circle' && nestedLabelsFit(legend.items)) {
                const largest = Math.max(2, nestedOrder(legend.items)[0]?.radius ?? 2);
                const size = largest * 2 + 2;
                return box(size + (small ? 12 : 18) + 44, size + 2 + 7);
            }
            const labelPx = small ? 9.92 : 10.88;
            const shapes = legend.items.map(item => legend.shape === 'circle' ? { width: Math.max(4, item.radius * 2) + 2, height: Math.max(4, item.radius * 2) + 2 }
                : legend.shape === 'spike' ? { width: 8, height: Math.max(4, Math.min(80, item.radius)) }
                : legend.shape === 'arrow' ? { width: Math.max(8, item.radius) + 2, height: 10 }
                : { width: 28, height: Math.max(1, item.radius) });
            const width = legend.items.reduce((total, item, index) => total + Math.max(shapes[index].width, textWidth(item.label, labelPx)) + (index ? 10 : 0), 0);
            return box(width, Math.max(0, ...shapes.map(shape => shape.height)) + 2 + labelPx * 1.5);
        }
    }
}


export const MapLegend: FC<{
    legend: LegendModel;
    hidden?: Set<string>;
    onToggle?: (value: string) => void;
    onHover?: (item: { value?: string; from?: number; to?: number } | null) => void;
    /** On a small panel: narrower ramps and shorter category labels, so the legend covers less of the map. */
    compact?: boolean;
    /** Crowded legends use smaller text and swatches without changing symbol sizes. */
    dense?: boolean;
    /** Under a still map: slim ramps and categories in a row. */
    thin?: boolean;
    /** Categories in this many columns, filled column by column (legendPack.ts chooses). */
    columns?: number;
    /** A cut list shows only its first entries, then `toggle` (which opens the legend whole). */
    shown?: number;
    /** In a list's last place: "N more" on a cut list, "Show less" on the opened legend. */
    toggle?: { label: string; onClick: () => void; expanded: boolean };
}> = ({ legend, hidden, onToggle, onHover, compact, dense, thin, columns = 1, shown, toggle }) => {
    const bar = thin ? 6 : 10;
    const small = compact || dense;
    const entry = entryMetrics(small);
    return <Box data-map-legend data-map-legend-compact={compact || undefined} data-map-legend-dense={dense || undefined} sx={{ minWidth: 0, maxWidth: '100%' }}>
        {legend.kind !== 'bivariate' && <Typography title={legend.title} sx={{ fontSize: small ? '0.66rem' : '0.72rem', fontWeight: weight(600), color: 'text.secondary',
            mb: small ? 0.25 : 0.5, lineHeight: 1.2, overflow: 'hidden', textOverflow: 'ellipsis',
            whiteSpace: dense ? 'normal' : 'nowrap', maxWidth: compact ? 150 : dense ? 160 : undefined }}>{legend.title}</Typography>}
        {legend.kind === 'gradient' && <Box sx={{ width: compact ? 120 : 180 }}>
            <Box sx={{ height: bar, borderRadius: '2px', background: `linear-gradient(to right, ${legend.stops.join(', ')})` }} />
            <Box sx={{ display: 'flex', justifyContent: 'space-between', mt: 0.25 }}>
                {(legend.midpoint !== undefined ? [legend.domain[0], legend.midpoint, legend.domain[1]] : legend.domain).map((value, index) =>
                    <Typography key={index} sx={{ fontSize: '0.68rem', color: 'text.secondary' }}>{legend.format(value)}</Typography>)}
            </Box>
        </Box>}
        {legend.kind === 'classes' && <Box sx={{ width: compact ? 130 : 200, pb: 1.75 }}>
            <Box sx={{ display: 'flex', height: bar, borderRadius: '2px', overflow: 'hidden' }}>
                {legend.items.map(item => <Box key={item.label} title={item.label} onMouseEnter={() => onHover?.({ from: item.from, to: item.to })}
                    onMouseLeave={() => onHover?.(null)} sx={{ flex: 1, bgcolor: item.color }} />)}
            </Box>
            <Box sx={{ position: 'relative' }}>
                {legend.items.slice(1).map((item, index) => <Typography key={item.label} sx={{ position: 'absolute', top: 2,
                    left: `${(index + 1) * 100 / legend.items.length}%`, transform: 'translateX(-50%)', fontSize: '0.66rem', color: 'text.secondary',
                    whiteSpace: 'nowrap', fontVariantNumeric: 'tabular-nums' }}>{item.tick}</Typography>)}
            </Box>
        </Box>}
        {legend.kind === 'categories' && <Box data-map-legend-columns={thin ? undefined : columns} sx={thin
            ? { display: 'flex', flexWrap: 'wrap', columnGap: 1.25, rowGap: '2px', maxWidth: 560 }
            : { display: 'grid', gridAutoFlow: 'column', gridAutoColumns: 'max-content', columnGap: `${entry.columnGap}px`, rowGap: `${ENTRY_GAP}px`,
                gridTemplateRows: `repeat(${Math.max(1, Math.ceil(((shown ?? legend.items.length) + (toggle ? 1 : 0)) / columns))}, auto)` }}>
            {(shown === undefined ? legend.items : legend.items.slice(0, shown)).map(item => {
                const off = hidden?.has(item.value);
                return <Box key={item.value} component={onToggle ? 'button' : 'div'} type={onToggle ? 'button' : undefined}
                    aria-pressed={onToggle ? !off : undefined}
                    onClick={() => onToggle?.(item.value)} onMouseEnter={() => onHover?.({ value: item.value })} onMouseLeave={() => onHover?.(null)}
                    sx={{ display: 'flex', alignItems: 'center', gap: `${entry.gap}px`, p: '1px 2px', m: 0, border: 0, bgcolor: 'transparent', font: 'inherit',
                        textAlign: 'left', cursor: onToggle ? 'pointer' : 'default', borderRadius: 0.75, opacity: off ? 0.4 : 1,
                        '&:hover': onToggle ? { bgcolor: 'action.hover' } : {} }}>
                    <Box sx={{ ...swatch, width: entry.swatch, height: entry.swatch, boxSizing: 'border-box', borderRadius: '50%', bgcolor: off ? 'transparent' : item.color, border: `1.5px solid ${item.color}` }} />
                    <Typography title={item.label} sx={{ fontSize: entry.font, lineHeight: `${entry.line}px`, color: 'text.primary', whiteSpace: 'nowrap', overflow: 'hidden', textOverflow: 'ellipsis',
                        maxWidth: labelCap(compact, dense) }}>{item.label}</Typography>
                </Box>;
            })}
            {toggle && <Box component="button" type="button" data-map-legend-more aria-expanded={toggle.expanded} onClick={toggle.onClick}
                sx={{ justifySelf: 'start', alignSelf: 'center', p: '1px 4px', m: 0, border: 0, borderRadius: 0.75, bgcolor: 'transparent', cursor: 'pointer',
                    font: 'inherit', fontSize: entry.font, lineHeight: `${entry.line}px`, fontWeight: weight(600), color: 'primary.main', whiteSpace: 'nowrap',
                    '&:hover': { bgcolor: 'action.hover' } }}>{toggle.label}</Box>}
        </Box>}
        {legend.kind === 'bivariate' && <Box sx={{ display: 'flex', alignItems: 'flex-end', gap: 0.5 }}>
            <Typography sx={{ fontSize: '0.66rem', color: 'text.secondary', writingMode: 'vertical-rl', transform: 'rotate(180deg)', whiteSpace: 'nowrap',
                maxHeight: 72, overflow: 'hidden', textOverflow: 'ellipsis' }}>{legend.title2} →</Typography>
            <Box>
                <Box sx={{ display: 'grid', gridTemplateColumns: 'repeat(3, 18px)', gridAutoRows: '18px' }}>
                    {legend.colors.slice().reverse().flatMap((row, rowIndex) => row.map((color, columnIndex) =>
                        <Box key={`${rowIndex}-${columnIndex}`} sx={{ bgcolor: color }} />))}
                </Box>
                <Typography sx={{ fontSize: '0.66rem', color: 'text.secondary', mt: 0.25, whiteSpace: 'nowrap' }}>{legend.title} →</Typography>
            </Box>
        </Box>}
        {legend.kind === 'sizes' && legend.shape === 'circle' && nestedLabelsFit(legend.items) && <NestedCircles items={legend.items} dense={small} />}
        {legend.kind === 'sizes' && (legend.shape !== 'circle' || !nestedLabelsFit(legend.items)) && <Box sx={{ display: 'flex', alignItems: 'flex-end', gap: 1.25 }}>
            {legend.items.map(item => <Box key={item.label} sx={{ display: 'flex', flexDirection: 'column', alignItems: 'center', gap: 0.25 }}>
                {legend.shape === 'circle'
                    ? <Box sx={{ width: Math.max(4, item.radius * 2), height: Math.max(4, item.radius * 2), borderRadius: '50%', border: '1px solid', borderColor: 'text.disabled' }} />
                    : legend.shape === 'spike'
                        ? <svg width={8} height={Math.max(4, Math.min(80, item.radius))}><path d={`M0,${Math.min(80, item.radius)}L4,0L8,${Math.min(80, item.radius)}`} fill="none" stroke="currentColor" opacity={0.7} /></svg>
                        : legend.shape === 'arrow'
                        ? <svg width={Math.max(8, item.radius) + 2} height={10} style={{ overflow: 'visible' }}><path d={arrowPath(1, 5, Math.max(6, item.radius) + 1, 5)}
                            fill="none" stroke="currentColor" strokeWidth={1.3} strokeLinecap="round" strokeLinejoin="round" opacity={0.75} /></svg>
                        : <Box sx={{ width: 28, height: Math.max(1, item.radius), bgcolor: 'text.secondary', opacity: 0.7, borderRadius: 1 }} />}
                <Typography sx={{ fontSize: small ? '0.62rem' : '0.68rem', color: 'text.secondary' }}>{item.label}</Typography>
            </Box>)}
        </Box>}
    </Box>;
};

type SizeItem = { radius: number; label: string };

const nestedOrder = (items: SizeItem[]) => items.filter(item => item.radius > 0).sort((a, b) => b.radius - a.radius);

/** Nested circles label each one at its top: a label within 9px of the one above it does not fit. */
const nestedCrowded = (sorted: SizeItem[], index: number) =>
    index > 0 && 2 * (Math.max(1.5, sorted[index - 1].radius) - Math.max(1.5, sorted[index].radius)) < 9;

/** Small bubbles nest too tightly to label every size: they go side by side instead. */
const nestedLabelsFit = (items: SizeItem[]) => { const sorted = nestedOrder(items); return sorted.every((_, index) => !nestedCrowded(sorted, index)); };

/** Bubble sizes as nested circles on one baseline, each labelled at its top: compact and true to scale. */
const NestedCircles: FC<{ items: SizeItem[]; dense?: boolean }> = ({ items, dense }) => {
    const sorted = nestedOrder(items);
    if (!sorted.length) return null;
    const largest = Math.max(2, sorted[0].radius);
    const size = largest * 2 + 2;
    const labelX = size + (dense ? 12 : 18);
    // Room above the largest circle for its label (centred on the circle's top), so it does not ride over the title.
    const above = 7;
    return <svg width={labelX + 44} height={size + 2 + above} style={{ display: 'block', overflow: 'visible' }} aria-hidden>
        {sorted.map((item, index) => {
            const radius = Math.max(1.5, item.radius);
            const cy = size + 1 - radius + above;
            const top = cy - radius;
            const crowded = nestedCrowded(sorted, index);
            return <g key={item.label}>
                <circle cx={largest + 1} cy={cy} r={radius} fill="none" stroke="currentColor" strokeOpacity={0.35} />
                {!crowded && <>
                    <line x1={largest + 1} x2={labelX - 3} y1={top} y2={top} stroke="currentColor" strokeOpacity={0.25} strokeDasharray="2 2" />
                    <text x={labelX} y={top} dominantBaseline="middle" fontSize={dense ? 9.5 : 10.5} fill="currentColor" opacity={0.7}>{item.label}</text>
                </>}
            </g>;
        })}
    </svg>;
};
