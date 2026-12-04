// Copyright (c) Microsoft Corporation.
// Licensed under the MIT License.

/** /dev/colors: how a value gets its colour (app/categoryColors.ts), as a flow, with one value's path lit. */

import React, { FC } from 'react';
import { Box } from '@mui/material';
import { alpha, useTheme } from '@mui/material/styles';

import type { CategoryTrace } from '../app/categoryColors';
import { ink, paper } from '../app/tokens';

type Outcome = 'chart' | 'pinned' | 'role' | 'boolean' | 'ordered' | 'not-identity' | 'too-many' | 'kept' | 'moved' | 'provisional';

interface FlowNode { id: string; kind: 'decision' | 'outcome'; row: number; column: 0 | 1; text: string }

const NODES: FlowNode[] = [
    { id: 'chart?', kind: 'decision', row: 0, column: 0, text: 'Does the chart pick its own scheme, or colour by a number or date?' },
    { id: 'chart', kind: 'outcome', row: 0, column: 1, text: 'Chart\'s own colours' },
    { id: 'pinned?', kind: 'decision', row: 1, column: 0, text: 'Pinned? On this field or its kind; hex also by value (plain names). Roles on ordered levels set the ends' },
    { id: 'pinned', kind: 'outcome', row: 1, column: 1, text: 'The set colour (hex or role)' },
    { id: 'role?', kind: 'decision', row: 2, column: 0, text: 'A role value? Other, Total, or missing (Unknown, N/A, None)' },
    { id: 'role', kind: 'outcome', row: 2, column: 1, text: 'The role\'s colour (grey by default)' },
    { id: 'boolean?', kind: 'decision', row: 3, column: 0, text: 'Are all the field\'s values two-sided? true/false, yes/no' },
    { id: 'boolean', kind: 'outcome', row: 3, column: 1, text: 'true → colour 1, false → colour 2' },
    { id: 'ordered?', kind: 'decision', row: 4, column: 0, text: 'Ordered levels? The field has a sort_order' },
    { id: 'ordered', kind: 'outcome', row: 4, column: 1, text: 'A fixed place on one ramp' },
    { id: 'identity?', kind: 'decision', row: 5, column: 0, text: 'An identity? Not an amount, time or rank; not all numbers' },
    { id: 'not-identity', kind: 'outcome', row: 5, column: 1, text: 'Chart\'s palette · not tracked' },
    { id: 'too-many?', kind: 'decision', row: 6, column: 0, text: 'More than 3 rounds of the theme\'s distinct colours? Strong first, then weaker, never grey; recycled past them' },
    { id: 'too-many', kind: 'outcome', row: 6, column: 1, text: 'Chart\'s palette · not tracked' },
    { id: 'solved?', kind: 'decision', row: 7, column: 0, text: 'Has a rank in the session\'s solve? Fields share ranks when values overlap and type or name match' },
    { id: 'slot?', kind: 'decision', row: 8, column: 0, text: 'Is that colour in this theme, and free in this chart?' },
    { id: 'kept', kind: 'outcome', row: 8, column: 1, text: 'Its solved colour' },
    { id: 'moved', kind: 'outcome', row: 9, column: 0, text: 'Moved: a free colour, for this chart only' },
    { id: 'provisional', kind: 'outcome', row: 10, column: 0, text: 'Not solved yet: a free colour until the next solve' },
];

/** Edges: from, to, the answer that takes it, and how it is drawn. */
const EDGES: { from: string; to: string; label: string; route: 'down' | 'right' | 'rail' }[] = [
    { from: 'chart?', to: 'chart', label: 'yes', route: 'right' }, { from: 'chart?', to: 'pinned?', label: 'no', route: 'down' },
    { from: 'pinned?', to: 'pinned', label: 'yes', route: 'right' }, { from: 'pinned?', to: 'role?', label: 'no', route: 'down' },
    { from: 'role?', to: 'role', label: 'yes', route: 'right' }, { from: 'role?', to: 'boolean?', label: 'no', route: 'down' },
    { from: 'boolean?', to: 'boolean', label: 'yes', route: 'right' }, { from: 'boolean?', to: 'ordered?', label: 'no', route: 'down' },
    { from: 'ordered?', to: 'ordered', label: 'yes', route: 'right' }, { from: 'ordered?', to: 'identity?', label: 'no', route: 'down' },
    { from: 'identity?', to: 'not-identity', label: 'no', route: 'right' }, { from: 'identity?', to: 'too-many?', label: 'yes', route: 'down' },
    { from: 'too-many?', to: 'too-many', label: 'yes', route: 'right' }, { from: 'too-many?', to: 'solved?', label: 'no', route: 'down' },
    { from: 'solved?', to: 'slot?', label: 'yes', route: 'down' }, { from: 'solved?', to: 'provisional', label: 'no', route: 'rail' },
    { from: 'slot?', to: 'kept', label: 'yes', route: 'right' }, { from: 'slot?', to: 'moved', label: 'no', route: 'down' },
];

const PATHS: Record<Outcome, string[]> = (() => {
    const spine = ['chart?', 'pinned?', 'role?', 'boolean?', 'ordered?', 'identity?', 'too-many?', 'solved?'];
    const upTo = (node: string) => spine.slice(0, spine.indexOf(node) + 1);
    return {
        chart: ['chart?', 'chart'],
        pinned: [...upTo('pinned?'), 'pinned'],
        role: [...upTo('role?'), 'role'],
        boolean: [...upTo('boolean?'), 'boolean'],
        ordered: [...upTo('ordered?'), 'ordered'],
        'not-identity': [...upTo('identity?'), 'not-identity'],
        'too-many': [...upTo('too-many?'), 'too-many'],
        kept: [...spine, 'slot?', 'kept'],
        moved: [...spine, 'slot?', 'moved'],
        provisional: [...spine, 'provisional'],
    };
})();

/** Where a value of a traced chart ended up. */
export function flowOutcome(trace: CategoryTrace, value: string): Outcome | undefined {
    if (trace.skippedAt === 'chart') return 'chart';
    const entry = trace.values[value];
    if (!entry) return undefined;
    switch (entry.reason) {
        case 'pinned-field': case 'pinned-kind': case 'pinned-value': return 'pinned';
        case 'theme': return trace.skippedAt === 'not-identity' ? 'not-identity' : trace.skippedAt === 'too-many' ? 'too-many'
            : trace.kind === 'two-sided' ? 'boolean' : trace.kind === 'ordered' ? 'ordered' : 'too-many';
        default: return entry.reason;
    }
}

const W = 440, RAIL = 8, DX = 20, DW = 236, DH = 44, OX = 290, OW = 146, OH = 36, PITCH = 66, TOP = 10;
const top = (row: number) => TOP + row * PITCH;
const box = (node: FlowNode) => node.column === 0
    ? { x: DX, y: top(node.row) + (node.kind === 'outcome' ? (DH - OH) / 2 : 0), w: DW, h: node.kind === 'outcome' ? OH : DH }
    : { x: OX, y: top(node.row) + (DH - OH) / 2, w: OW, h: OH };

/**
 * The decision flow. `outcome` lights the path one value took, in `color`; `counts` numbers how many of
 * the scenario's values end at each outcome.
 */
export const ColorFlow: FC<{ outcome?: Outcome; color?: string; counts: Partial<Record<Outcome, number>> }> = ({ outcome, color, counts }) => {
    const primary = useTheme().palette.primary.main;
    const lit = new Set(outcome ? PATHS[outcome] : []);
    const litEdge = (from: string, to: string) => lit.has(from) && lit.has(to);
    const byId = Object.fromEntries(NODES.map(node => [node.id, node]));
    const height = top(10) + DH + TOP;
    const line = (active: boolean) => ({ stroke: active ? primary : ink(0.3), strokeWidth: active ? 2 : 1, fill: 'none' });
    const text = (active: boolean) => ({ fill: active ? primary : ink(0.5), fontSize: 10, fontWeight: active ? 600 : 400 });
    return <Box component="svg" viewBox={`0 0 ${W} ${height}`} sx={{ width: '100%', maxWidth: W, display: 'block' }}>
        <defs>
            {[false, true].map(active => <marker key={String(active)} id={`df-flow-arrow-${active ? 'lit' : 'dim'}`} viewBox="0 0 8 8" refX="7" refY="4"
                markerWidth="7" markerHeight="7" markerUnits="userSpaceOnUse" orient="auto-start-reverse">
                <path d="M0,0 L8,4 L0,8 z" style={{ fill: active ? primary : ink(0.35) }} />
            </marker>)}
        </defs>
        {EDGES.map(edge => {
            const from = box(byId[edge.from]), to = box(byId[edge.to]);
            const active = litEdge(edge.from, edge.to);
            const marker = `url(#df-flow-arrow-${active ? 'lit' : 'dim'})`;
            let d: string, lx: number, ly: number;
            if (edge.route === 'right') {
                const y = from.y + from.h / 2;
                d = `M${from.x + from.w},${y} L${to.x - 1},${y}`;
                lx = from.x + from.w + 6; ly = y - 4;
            } else if (edge.route === 'down') {
                const x = from.x + from.w / 2;
                d = `M${x},${from.y + from.h} L${x},${to.y - 1}`;
                lx = x + 6; ly = from.y + from.h + (to.y - from.y - from.h) / 2 + 3;
            } else {
                const y1 = from.y + from.h / 2, y2 = to.y + to.h / 2;
                d = `M${from.x},${y1} L${RAIL},${y1} L${RAIL},${y2} L${to.x - 1},${y2}`;
                lx = RAIL + 3; ly = y1 + 14;
            }
            return <g key={`${edge.from}>${edge.to}`}>
                <path d={d} style={line(active)} markerEnd={marker} />
                <text x={lx} y={ly} style={text(active)}>{edge.label}</text>
            </g>;
        })}
        {NODES.map(node => {
            const { x, y, w, h } = box(node);
            const active = lit.has(node.id);
            const end = node.kind === 'outcome';
            const count = end ? counts[node.id as Outcome] : undefined;
            return <g key={node.id}>
                <rect x={x} y={y} width={w} height={h} rx={end ? h / 2 : 5} style={{
                    fill: active ? (end ? paper(1) : alpha(primary, 0.08)) : end ? ink(0.04) : paper(1),
                    stroke: active ? primary : ink(end ? 0.15 : 0.3), strokeWidth: active ? 2 : 1,
                }} />
                <foreignObject x={x} y={y} width={w} height={h}>
                    <Box sx={{ height: '100%', display: 'flex', alignItems: 'center', gap: 0.75, px: end ? 1.25 : 1, boxSizing: 'border-box',
                        fontSize: 10.5, lineHeight: 1.2, color: active ? 'text.primary' : 'text.secondary', fontWeight: active ? 500 : 400 }}>
                        {end && active && color && <Box component="span" sx={{ width: 10, height: 10, borderRadius: '50%', bgcolor: color, flexShrink: 0 }} />}
                        <Box component="span" sx={{ flex: 1 }}>{node.text}</Box>
                        {count ? <Box component="span" sx={{ fontSize: 10, color: 'text.secondary', flexShrink: 0 }}>×{count}</Box> : null}
                    </Box>
                </foreignObject>
            </g>;
        })}
    </Box>;
};
