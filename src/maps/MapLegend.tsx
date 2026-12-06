// Copyright (c) Microsoft Corporation.
// Licensed under the MIT License.

/** Legends for map layers: gradients, classes, categories (click to hide), and sizes. */

import React, { FC } from 'react';
import { Box, Typography } from '@mui/material';

import { arrowPath, type LegendModel } from './scales';
import { weight } from '../app/tokens';

const swatch = { width: 12, height: 12, borderRadius: '2px', flexShrink: 0 } as const;


export const MapLegend: FC<{
    legend: LegendModel;
    hidden?: Set<string>;
    onToggle?: (value: string) => void;
    onHover?: (item: { value?: string; from?: number; to?: number } | null) => void;
    /** On a small panel: narrower ramps, and categories in two columns, so the legend covers less of the map. */
    compact?: boolean;
    /** Crowded legends use smaller text and swatches without changing symbol sizes. */
    dense?: boolean;
    /** Under a still map: slim ramps and categories in a row. */
    thin?: boolean;
}> = ({ legend, hidden, onToggle, onHover, compact, dense, thin }) => {
    const bar = thin ? 6 : 10;
    const small = compact || dense;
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
        {legend.kind === 'categories' && <Box sx={thin
            ? { display: 'flex', flexWrap: 'wrap', columnGap: 1.25, rowGap: '2px', maxWidth: 560 }
            : compact
            ? { display: 'grid', gridTemplateColumns: legend.items.length > 4 ? 'repeat(2, minmax(0, 76px))' : 'minmax(0, 150px)', columnGap: 0.5, rowGap: '1px', maxHeight: 96, overflowY: 'auto', scrollbarWidth: 'thin' }
            // A crowded list shows about six and a half rows, the cut row saying it scrolls.
            : { display: 'flex', flexDirection: 'column', gap: '2px', maxHeight: dense ? 120 : 180, overflowY: 'auto', scrollbarWidth: 'thin' }}>
            {legend.items.map(item => {
                const off = hidden?.has(item.value);
                return <Box key={item.value} component={onToggle ? 'button' : 'div'} type={onToggle ? 'button' : undefined}
                    aria-pressed={onToggle ? !off : undefined}
                    onClick={() => onToggle?.(item.value)} onMouseEnter={() => onHover?.({ value: item.value })} onMouseLeave={() => onHover?.(null)}
                    sx={{ display: 'flex', alignItems: 'center', gap: small ? 0.5 : 0.75, p: '1px 2px', m: 0, border: 0, bgcolor: 'transparent', font: 'inherit',
                        textAlign: 'left', cursor: onToggle ? 'pointer' : 'default', borderRadius: 0.75, opacity: off ? 0.4 : 1,
                        '&:hover': onToggle ? { bgcolor: 'action.hover' } : {} }}>
                    <Box sx={{ ...swatch, ...(small ? { width: 9, height: 9 } : {}), borderRadius: '50%', bgcolor: off ? 'transparent' : item.color, border: `1.5px solid ${item.color}` }} />
                    <Typography title={item.label} sx={{ fontSize: small ? '0.64rem' : '0.7rem', color: 'text.primary', whiteSpace: 'nowrap', overflow: 'hidden', textOverflow: 'ellipsis', maxWidth: compact ? 64 : dense ? 136 : 160 }}>{item.label}</Typography>
                </Box>;
            })}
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
