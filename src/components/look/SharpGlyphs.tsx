// Copyright (c) Microsoft Corporation.
// Licensed under the MIT License.

import React from 'react';
import { SvgIcon, type SvgIconProps } from '@mui/material';

/** What a step or item is, for its sharp glyph. */
export type GlyphKind = 'user' | 'agent' | 'table' | 'chart' | 'report' | 'app' | 'map' | 'file' | 'connection' | 'mcp' | 'workflow' | 'form' | 'plan';

const stroke = { fill: 'none', stroke: 'currentColor', strokeWidth: 1 } as const;

const globe = <g {...stroke}><circle cx="6" cy="6" r="4.375" /><ellipse cx="6" cy="6" rx="1.875" ry="4.375" /><path d="M1.625 6h8.75" /></g>;

const charts = {
    heatmap: [0, 1, 2].flatMap(r => [0, 1, 2].map(c =>
        <rect key={`${r}${c}`} x={1.5 + c * 3.25} y={1.5 + r * 3.25} width="2.5" height="2.5" fill="currentColor"
            opacity={[[1, 0.7, 0.4], [0.7, 0.5, 0.3], [0.4, 0.3, 0.2]][r][c]} />)),
    pie: <g {...stroke}><circle cx="6" cy="6" r="4.375" /><path d="M6 1.625V6l3.25 2.875" /></g>,
    box: <g><path d="M3.5 1.5v9M8.5 2.5v8" {...stroke} />
        <rect x="2.25" y="3.5" width="2.5" height="5" fill="currentColor" /><rect x="7.25" y="5" width="2.5" height="3.5" fill="currentColor" /></g>,
    area: <path d="M1.5 10.5V7.5L4.5 4.5L7 6.5L10.5 2.5V10.5z" fill="currentColor" />,
    scatter: <g fill="currentColor">
        <rect x="1.75" y="7.75" width="2" height="2" /><rect x="4.75" y="4.25" width="2" height="2" />
        <rect x="8.25" y="2.25" width="2" height="2" /><rect x="7.75" y="7" width="2" height="2" /></g>,
    line: <path d="M1.25 9.5L4.5 5.75L7 7.75L10.75 2.75" {...stroke} />,
    bar: <g fill="currentColor"><rect x="1.5" y="6" width="2.5" height="4.5" /><rect x="4.75" y="2.5" width="2.5" height="8" />
        <rect x="8" y="4.5" width="2.5" height="6" /></g>,
};

const GLYPHS: Record<GlyphKind, React.ReactNode> = {
    chart: charts.bar,
    form: <path {...stroke} d="M4 2H1.75v9h8.5V2H8M4 1h4v2H4zM3.5 5.5h5M3.5 8h3.25" />,
    plan: <path {...stroke} d="M1 3l1.5 1.5L5 1.75M6 3.25h5M1 8.25l1.5 1.5L5 7M6 8.5h5" />,
    // The user solid: a round head over chamfered shoulders.
    user: <g fill="currentColor"><circle cx="6" cy="3.25" r="2.25" /><path d="M1.5 11.5V9.25L3.25 7.5h5.5L10.5 9.25V11.5z" /></g>,
    // The agent in outline: a square head with solid eyes and a capped antenna.
    agent: <g><rect x="1.625" y="4.125" width="8.75" height="7.25" {...stroke} /><path d="M6 1.75v2.375" {...stroke} />
        <g fill="currentColor"><rect x="5" y="0.5" width="2" height="1.75" /><rect x="3.5" y="6.5" width="1.75" height="1.75" />
            <rect x="6.75" y="6.5" width="1.75" height="1.75" /></g></g>,
    table: <g {...stroke}><rect x="1.625" y="1.625" width="8.75" height="8.75" /><path d="M1.625 4.75h8.75M5.25 4.75v5.625" /></g>,
    report: <g {...stroke}><rect x="2.125" y="1.125" width="7.75" height="9.75" /><path d="M4 4h4M4 6h4M4 8h2.5" /></g>,
    app: <g {...stroke}><rect x="1.125" y="2.125" width="9.75" height="7.75" /><path d="M1.125 4.625h9.75" /></g>,
    map: globe,
    file: <g {...stroke}><path d="M2.625 1.125h4.5l2.25 2.25v7.5h-6.75z" /><path d="M7.125 1.125v2.25h2.25" /></g>,
    // Setup files: a plug with its cord, a puzzle piece, two linked steps.
    connection: <g {...stroke}><path d="M4.375 0.75v3M7.625 0.75v3" /><path d="M2.625 3.75h6.75v2.5L7.5 8.375h-3L2.625 6.25z" />
        <path d="M6 8.375v2.875" /></g>,
    mcp: <g {...stroke}><path d="M1.625 3.125h2.75v-1.75h2.25v1.75h2.75v2.75h1.5v2.25h-1.5v2.75H1.625v-2.75h1.5v-2.25h-1.5z" /></g>,
    workflow: <g {...stroke}><rect x="1.625" y="1.625" width="3.75" height="3" /><rect x="6.625" y="7.375" width="3.75" height="3" />
        <path className="workflow-path" d="M3.5 4.625v4.25h3.125" /></g>,
};

/** Shared 12-unit drawings. Surfaces supply size, tone and live state. */
export const DomainIcon = React.forwardRef<SVGSVGElement, SvgIconProps & { kind: GlyphKind; family?: keyof typeof charts }>(
    function DomainIcon({ kind, family, ...props }, ref) {
        return <SvgIcon {...props} ref={ref} viewBox="0 0 12 12" data-domain-icon={kind}>
            {family ? charts[family] : GLYPHS[kind]}
        </SvgIcon>;
    });

export const McpIcon = (props: SvgIconProps) => <DomainIcon kind="mcp" {...props} />;
export const chartGlyph = (family: keyof typeof charts): React.FC<SvgIconProps> =>
    props => <DomainIcon kind="chart" family={family} {...props} />;
