// Copyright (c) Microsoft Corporation.
// Licensed under the MIT License.

/**
 * /dev/about: what Data Formulator is, on still pages in the style of /dev/design (the same frame, header and
 * type sizes): a cover, why it is needed, what it is, what is in it, the NeurIPS demo, and the research behind it. The arrow keys (or a
 * presenter's clicker) move between them; each has its own URL (/dev/about/<page>).
 */

import React, { useEffect, useRef, useState } from 'react';
import { Box, useTheme } from '@mui/material';
import { useNavigate, useParams } from 'react-router-dom';
import PublicRoundedIcon from '@mui/icons-material/PublicRounded';
import PersonOutlineRoundedIcon from '@mui/icons-material/PersonOutlineRounded';
import GitHubIcon from '@mui/icons-material/GitHub';
import PlayCircleOutlineRoundedIcon from '@mui/icons-material/PlayCircleOutlineRounded';
import ClosedCaptionRoundedIcon from '@mui/icons-material/ClosedCaptionRounded';
import ClosedCaptionOffRoundedIcon from '@mui/icons-material/ClosedCaptionOffRounded';
import QRCode from 'qrcode';
import {
    ArchitectureDiagram, DesignFrame, DH, DW, FILL, INK, LINE, MONO, MUTED, Stars, Term, TYPE, u,
} from '../DevDesignPage';
import { fontSans, ink } from '../../app/tokens';
import { LayerSketch, SketchFrame, SketchPointers, type LayerSketchKind, type SketchPointer } from '../DevDesignSketch';
import { CONNECTOR_ICON_MAP } from '../../icons';
import sessionShot from './assets/neurips-session.webp';
import dfPaperThumbnail from './assets/df-paper.png';
import flintPaperThumbnail from './assets/flint-paper.png';
import reuseitPaperThumbnail from './assets/reuseit-paper.png';
import plugmemPaperThumbnail from './assets/plugmem-paper.png';

const REPO = 'https://github.com/microsoft/data-formulator';

// ---------------------------------------------------------------- shared pieces (design units)

/** A box placed in the frame at design-unit coordinates. */
const At: React.FC<{ x: number; y: number; w?: number; h?: number; children: React.ReactNode; sx?: object }> = ({ x, y, w, h, children, sx }) =>
    <Box sx={{ position: 'absolute', left: u(x), top: u(y), width: w === undefined ? undefined : u(w), height: h === undefined ? undefined : u(h), ...sx }}>
        {children}
    </Box>;

/** A heading in the callouts' style: a number, then the title. */
const Heading: React.FC<{ n?: number | string; children: React.ReactNode }> = ({ n, children }) => <Box sx={{
    fontSize: u(TYPE.heading), lineHeight: 1.15, fontWeight: 600, letterSpacing: '-0.015em', color: INK,
}}>
    {n !== undefined && <Box component="span" sx={{ mr: u(10), fontVariantNumeric: 'tabular-nums' }}>{n}</Box>}
    {children}
</Box>;

const Body: React.FC<{ children: React.ReactNode; sx?: object }> = ({ children, sx }) => <Box sx={{
    fontSize: u(TYPE.body), lineHeight: 1.5, color: MUTED, ...sx,
}}>{children}</Box>;

const Card: React.FC<{ children: React.ReactNode; sx?: object }> = ({ children, sx }) => <Box sx={{
    borderRadius: u(14), bgcolor: '#fff', border: `1px solid ${LINE}`, boxShadow: '0 6px 24px rgba(0,0,0,0.06)', overflow: 'hidden', ...sx,
}}>{children}</Box>;

// ---------------------------------------------------------------- 1. what

/** The title, a row (people · Data Formulator · data) and the talking points, top to bottom, laid out DW wide on a
 *  16:9 stage (so WHAT_H tall) and scaled up to fill the stage, which is DH tall. */
const WHAT_ASPECT = 16 / 9, WHAT_H = DW / WHAT_ASPECT, WHAT_SCALE = DH / WHAT_H;
const EDGE = 40;
/** Where every slide's title sits (as on the Why and Research slides); the row starts below a two-line title. */
const SLIDE_TITLE_X = 64, SLIDE_TITLE_Y = 48;
const TITLE_Y = 0, TITLE_H = 90;
const PEOPLE_X = 28, PEOPLE_W = 180;
/** The row is the slide's centre: the screenshot, and the trace stacked over its right edge (as the next slide stacks
 *  its panels), a little lower. */
const SHOT_X = PEOPLE_X + PEOPLE_W + 36, SHOT_W = 900, SHOT_H = SHOT_W * 9 / 16, TRACE_W = 420;
const TRACE_OVERLAP = 72, TRACE_DROP = 40;
const TRACE_X = SHOT_X + SHOT_W - TRACE_OVERLAP;
/** Connector icons sit in two staggered columns right of the trace. */
const CONN_X = TRACE_X + TRACE_W + 52, CONN_STAGGER = 16, CONN_STEP = 52;
const MID_Y = TITLE_Y + TITLE_H + 96;
const TRACE_Y = MID_Y + TRACE_DROP;
const ROW_Y = MID_Y + SHOT_H / 2, TRACE_ROW_Y = TRACE_Y + SHOT_H / 2;
/** The callouts sit under the row, each pointing up at its part. */
const MSG_Y = TRACE_Y + SHOT_H + 52, MSG_H = 110;
/** Centres the content vertically on the stage. */
const WHAT_SHIFT = (WHAT_H - (MSG_Y + MSG_H) - TITLE_Y) / 2;
const QR_SIZE = 116;
/** The slide's four type sizes: its name, its one line, the rest, and small print (labels and the trace). */
const WT = { title: 76, lead: 27, body: 18, small: 14 } as const;

const PEOPLE: [string, number][] = [
    ['Analysts', -20],
    ['Scientists', 18],
    ['Journalists', -8],
    ['Students', 28],
    ['Domain experts', -24],
    ['Business users', 12],
    ['Curious minds', -14],
    ['Developers', 22],
    ['...', 4],
];
/** Data sources on the right: [connector type (or null for the web), label]. */
const CONNECTORS: [string | null, string][] = [
    ['postgresql', 'PostgreSQL'], ['snowflake', 'Snowflake'], ['bigquery', 'BigQuery'], ['databricks', 'Databricks'],
    ['kusto', 'Kusto'], ['s3', 'Amazon S3'], ['powerbi', 'Power BI'], ['dataverse', 'Dataverse'],
    ['mongodb', 'MongoDB'], [null, 'Web'],
];
/** A connector's icon centre: x, and y relative to the row. */
const connectorAt = (i: number): [number, number] =>
    [CONN_X + (i % 2) * CONN_STAGGER, (i - (CONNECTORS.length - 1) / 2) * CONN_STEP];
/** Where a person's label ends (it is right-aligned there, its line starts there): x, and y relative to the row. They sit
 *  a little below the row, under the person icon, staggered like the connectors. */
const PEOPLE_STEP = 38, PEOPLE_DROP = 44;
const personAt = (i: number): [number, number] =>
    [PEOPLE_X + PEOPLE_W - 24 + PEOPLE[i][1] * 0.6, PEOPLE_DROP + (i - (PEOPLE.length - 1) / 2) * PEOPLE_STEP];

type CodeKind = 'kw' | 'str' | 'plain' | 'muted';
const CODE_COLOR: Record<CodeKind, string> = { kw: '#1565c0', str: '#2e7d32', plain: INK, muted: 'rgba(0,0,0,0.45)' };
/** The tool calls behind the map, as the analyst made them in the NeurIPS space's story (abridged). */
const TRACE: [string, string, [CodeKind, string][] | null][] = [
    ['load_skill', '("map")', null],
    ['read_file', '("NeurIPS data guide.md")', null],
    ['create_data', '→ papers_by_country_2026', [
        ['kw', 'select country_code, country,'],
        ['plain', '  count(*) as authors,'],
        ['plain', '  round(100.0 * count(*) / total, 1) as share'],
        ['kw', 'from authorships_2026'],
        ['plain', '  join institutions using (institution) …'],
        ['kw', 'group by all order by authors desc'],
    ]],
    ['create_file', '→ papers_by_country_2026.map.json', [
        ['plain', '{ "template": "choropleth",'],
        ['plain', '  "data": { "table": "papers_by_country_2026" },'],
        ['plain', '  "encoding": {'],
        ['plain', '    "region": "country_code", "color": "share" } }'],
    ]],
    ['view', '("papers_by_country_2026.map.json")', null],
];

/** What each part is (the next slide expands each): a coloured name and one short line under the row (x, width), and a
 *  playful arrow rising from the label to just short of its part (the harness and the protocol both point at the trace). */
const CALLOUT_W = 290;
const CALLOUTS: [string, string, number, number, [number, number], string, number][] = [
    ['Data threads', 'Branch, revisit and steer long-horizon exploration.',
        SHOT_X + 10, CALLOUT_W, [SHOT_X + 120, MID_Y + SHOT_H + 14], '#2f6db5', -8],
    ['Interactive canvas', 'Explore results with visualization, maps, reports and apps.',
        SHOT_X + 420, CALLOUT_W, [SHOT_X + 530, MID_Y + SHOT_H + 14], '#d0502a', 8],
    ['Coding harness', 'Agents transform data and reuse what they learn.',
        TRACE_X + 20, CALLOUT_W, [TRACE_X + 84, TRACE_Y + SHOT_H + 12], '#24877b', -6],
    ['Agent-data protocol', 'A unified way to discover, connect and analyze any source.',
        CONN_X - 100, CALLOUT_W, [TRACE_X + TRACE_W - 34, TRACE_Y + SHOT_H + 12], '#a8740f', 6],
];

/** A muted connector icon with its label beside it, centred on (x, y). */
const Spot: React.FC<{ x: number; y: number; label: string; children: React.ReactNode }> = ({ x, y, label, children }) =>
    <At x={x - 23} y={y - 23} w={220} h={46} sx={{
        display: 'flex', alignItems: 'center', gap: u(12), color: ink(0.5),
    }}>
        {children}
        <Box sx={{ fontSize: u(WT.body), color: MUTED, lineHeight: 1.2, whiteSpace: 'nowrap' }}>{label}</Box>
    </At>;

const WhatPage: React.FC = () => {
    const accent = useTheme().palette.primary.main;
    const fan = 'rgba(0,0,0,0.12)';
    const iconSx = { fontSize: u(46), display: 'block', flexShrink: 0 };
    return <Box sx={{
        position: 'absolute', inset: 0, transformOrigin: 'top center',
        transform: `scale(${WHAT_SCALE}) translateY(${u(WHAT_SHIFT)})`,
    }}>
        {/* What it is, in one sentence, where the other slides put their titles (the row below is shifted to centre it). */}
        <At x={SLIDE_TITLE_X} y={SLIDE_TITLE_Y - WHAT_SHIFT} w={1260}>
            <Box component="h1" sx={{
                m: 0, fontSize: u(TYPE.display), fontWeight: 650, letterSpacing: '-0.025em', lineHeight: 1.05, color: INK, textWrap: 'balance',
            }}>
                Data Formulator{' '}
                <Box component="span" sx={{ color: MUTED }}>is an interactive agent harness bridging any person × any data</Box>
            </Box>
        </At>

        {/* Its repository, at the top right. */}
        <At x={DW - EDGE - 360} y={SLIDE_TITLE_Y - WHAT_SHIFT} w={360} h={56} sx={{ display: 'flex', alignItems: 'center', justifyContent: 'flex-end' }}>
            <Box component="a" href={REPO} target="_blank" rel="noreferrer" sx={{
                display: 'flex', alignItems: 'center', gap: u(8), color: INK, textDecoration: 'none', whiteSpace: 'nowrap',
                px: u(14), py: u(6), borderRadius: u(999), border: `1px solid ${LINE}`, bgcolor: '#fff',
                fontSize: u(WT.body), fontWeight: 500, '&:hover': { color: accent, borderColor: accent },
                '&:focus-visible': { outline: `2px solid ${accent}`, outlineOffset: u(4) },
            }}>
                <GitHubIcon sx={{ fontSize: u(22) }} />microsoft/data-formulator<Stars repo="microsoft/data-formulator" />
            </Box>
        </At>

        {/* People and data fan into it: any person, any data. */}
        <svg viewBox={`0 0 ${DW} ${DH}`} width="100%" height="100%" style={{ position: 'absolute', inset: 0, overflow: 'visible', pointerEvents: 'none' }}>
            {PEOPLE.map(([label], i) => {
                const [x, dy] = personAt(i);
                return <line key={label} x1={x + 8} y1={ROW_Y + dy} x2={SHOT_X - 8} y2={ROW_Y} stroke={fan} />;
            })}
            {CONNECTORS.map(([, label], i) => {
                const [x, dy] = connectorAt(i);
                return <line key={label} x1={TRACE_X + TRACE_W + 8} y1={TRACE_ROW_Y} x2={x - 34} y2={TRACE_ROW_Y + dy} stroke={fan} />;
            })}
        </svg>
        <At x={PEOPLE_X} y={ROW_Y + personAt(0)[1] - 12 - 22 - 60} w={PEOPLE_W - 20} h={60} sx={{ display: 'flex', justifyContent: 'center', color: ink(0.5) }}>
            <PersonOutlineRoundedIcon sx={{ fontSize: u(60) }} />
        </At>
        {PEOPLE.map(([label], i) => {
            const [x, dy] = personAt(i);
            return <At key={label} x={x - 220} y={ROW_Y + dy - 12} w={220} h={24} sx={{
                display: 'flex', alignItems: 'center', justifyContent: 'flex-end', fontSize: u(WT.body), lineHeight: 1.2, color: MUTED, whiteSpace: 'nowrap',
            }}>{label}</At>;
        })}
        {CONNECTORS.map(([type, label], i) => {
            const [x, dy] = connectorAt(i);
            const Icon = type ? CONNECTOR_ICON_MAP[type] : PublicRoundedIcon;
            return <Spot key={label} x={x} y={ROW_Y + dy} label={label}><Icon sx={iconSx} /></Spot>;
        })}

        {/* What people see: Data Formulator, with the answer open on its canvas. */}
        <At x={SHOT_X} y={MID_Y} w={SHOT_W} h={SHOT_H}>
            <Card sx={{ height: '100%' }}>
                <Box component="img" src={sessionShot} alt="Data Formulator with a NeurIPS session: its data threads and a map of where NeurIPS 2026 authors work"
                    sx={{ display: 'block', width: '100%', height: '100%' }} />
            </Card>
        </At>
        {/* What the agents do with the data: the tool calls and code behind the map. */}
        <At x={TRACE_X} y={TRACE_Y} w={TRACE_W} h={SHOT_H}>
            <Card sx={{ height: '100%', display: 'flex', flexDirection: 'column', boxShadow: '0 18px 50px rgba(0,0,0,0.16)' }}>
                <Box sx={{
                    display: 'flex', justifyContent: 'space-between', px: u(16), py: u(9), borderBottom: `1px solid ${LINE}`,
                    fontSize: u(WT.small), fontWeight: 600, letterSpacing: '0.06em', textTransform: 'uppercase', color: MUTED,
                }}>
                    <span>Agent trace</span><span>{TRACE.length} tool calls</span>
                </Box>
                <Box sx={{ flex: 1, minHeight: 0, overflow: 'hidden', px: u(16), py: u(14), fontFamily: MONO, fontSize: u(WT.small - 2), lineHeight: 1.7 }}>
                    {TRACE.map(([tool, arg, code], i) => <Box key={tool + i} sx={{ mt: i ? u(12) : 0 }}>
                        <Box sx={{ display: 'flex', alignItems: 'center', gap: u(8), whiteSpace: 'nowrap' }}>
                            <Box sx={{
                                width: u(18), height: u(18), borderRadius: '50%', bgcolor: accent, color: '#fff', fontFamily: fontSans,
                                fontSize: u(WT.small - 2), fontWeight: 700, display: 'flex', alignItems: 'center', justifyContent: 'center', flexShrink: 0,
                            }}>{i + 1}</Box>
                            <Box component="span" sx={{ color: accent, fontWeight: 600 }}>{tool}</Box>
                            <Box component="span" sx={{ color: MUTED }}>{arg}</Box>
                        </Box>
                        {code && <Box sx={{ ml: u(26), mt: u(4), pl: u(10), borderLeft: `2px solid ${LINE}`, whiteSpace: 'pre-wrap', overflowWrap: 'anywhere', color: INK }}>
                            {code.map(([kind, text], j) => <Box key={j} sx={{ color: CODE_COLOR[kind] }}>{text || ' '}</Box>)}
                        </Box>}
                    </Box>)}
                </Box>
            </Card>
        </At>

        <At x={0} y={0} w={DW} h={WHAT_H} sx={{ pointerEvents: 'none' }}>
            <SketchPointers width={DW} height={WHAT_H} pointers={CALLOUTS.map(([, , x, , to, color, bend]) => (
                { from: [x + 40, MSG_Y - 6], to, color, bend }
            ))} />
        </At>
        {CALLOUTS.map(([label, line, x, w, , color]) => <At key={label} x={x} y={MSG_Y} w={w} h={MSG_H}>
            <Box sx={{ fontSize: u(24), fontWeight: 650, lineHeight: 1.25, color, textWrap: 'balance' }}>{label}</Box>
            <Body sx={{ mt: u(6), fontSize: u(WT.body), lineHeight: 1.45, textWrap: 'balance' }}>{line}</Body>
        </At>)}
    </Box>;
};

// ---------------------------------------------------------------- 0. cover

/** The deck's front page: Data Formulator, what it is in one line, and where to find it. */
const CoverPage: React.FC = () => {
    const accent = useTheme().palette.primary.main;
    const qr = useQrCode(REPO);
    return <Box sx={{
        position: 'absolute', inset: 0, transformOrigin: 'top center', transform: `scale(${WHAT_SCALE})`,
        display: 'flex', flexDirection: 'column', alignItems: 'center', justifyContent: 'center', height: u(WHAT_H),
    }}>
        <Box component="h1" sx={{
            m: 0, display: 'flex', alignItems: 'center', gap: u(24),
            fontSize: u(120), fontWeight: 650, letterSpacing: '-0.035em', lineHeight: 1.05, color: INK,
        }}>
            <Box component="img" src="/data-formulator-logo-128.png" alt="" sx={{ width: u(124), height: u(124) }} />
            Data Formulator
        </Box>
        <Box sx={{ mt: u(24), fontSize: u(36), fontWeight: 500, letterSpacing: '-0.01em', lineHeight: 1.3, color: MUTED }}>
            An interactive agent harness bridging any person × any data
        </Box>
        <Box sx={{ mt: u(64), display: 'flex', alignItems: 'center', gap: u(28) }}>
            {qr && <Box component="a" href={REPO} target="_blank" rel="noreferrer" aria-label="Data Formulator on GitHub" sx={{
                display: 'block', borderRadius: u(10), '&:focus-visible': { outline: `2px solid ${accent}`, outlineOffset: u(4) },
            }}>
                <Box component="img" src={qr} alt={`QR code for ${REPO}`} sx={{
                    display: 'block', width: u(150), height: u(150), borderRadius: u(10), border: `1px solid ${LINE}`,
                }} />
            </Box>}
            <Box component="a" href={REPO} target="_blank" rel="noreferrer" sx={{
                display: 'flex', alignItems: 'center', gap: u(10), color: INK, textDecoration: 'none', whiteSpace: 'nowrap',
                px: u(18), py: u(8), borderRadius: u(999), border: `1px solid ${LINE}`, bgcolor: '#fff',
                fontSize: u(24), fontWeight: 500, '&:hover': { color: accent, borderColor: accent },
                '&:focus-visible': { outline: `2px solid ${accent}`, outlineOffset: u(4) },
            }}>
                <GitHubIcon sx={{ fontSize: u(28) }} />microsoft/data-formulator<Stars repo="microsoft/data-formulator" />
            </Box>
        </Box>
    </Box>;
};

// ---------------------------------------------------------------- 2. why

/** The three challenges Data Formulator takes on, one card each: a sketch, the challenge, and what it calls for. */
const CHALLENGES: [LayerSketchKind, string, React.ReactNode, React.ReactNode, string][] = [
    ['scatteredData', 'Data is large and lives in heterogeneous systems', <>
        Files, databases, warehouses and BI tools each speak their own language, and data is often too large to
        load.</>,
        <>Needs a <b>scalable and reliable connector</b> for agents for heterogeneous and large data.</>, '#24877b'],
    ['missingData', 'New data is hard to discover and reach', <>
        Open-ended questions need agents to find new data, overcome access issues, and fetch it efficiently.</>,
        <>Needs a <b>memory</b> for agents to discover data effectively and reuse what they have learned.</>, '#a8740f'],
    ['lostThread', 'Users easily get lost in long explorations', <>
        Users need to refine and steer their exploration, but they often struggle with managing long-horizon
        conversations.</>,
        <>Humans need an <b>interactive system</b> to work with long-horizon, branching analysis.</>, '#2f6db5'],
];
const WHY_EDGE_X = 64, WHY_TOP = 48, WHY_GAP = 40, WHY_CARD_Y = 176;
const WHY_CARD_W = (DW - 2 * WHY_EDGE_X - 2 * WHY_GAP) / 3, WHY_CARD_H = 516;
/** What each challenge calls for: a sketched callout under its card, pointing up at it. */
const NEED_Y = WHY_CARD_Y + WHY_CARD_H + 48, NEED_H = WHAT_H - NEED_Y - 32;

const WhyPage: React.FC = () => {
    const accent = useTheme().palette.primary.main;
    return <Box sx={{ position: 'absolute', inset: 0, transformOrigin: 'top center', transform: `scale(${WHAT_SCALE})` }}>
        <At x={WHY_EDGE_X} y={WHY_TOP} w={DW - 2 * WHY_EDGE_X}>
            <Box component="h1" sx={{ m: 0, fontSize: u(TYPE.display), fontWeight: 650, letterSpacing: '-0.025em', lineHeight: 1.05, color: INK }}>
                Why Data Formulator,{' '}
                <Box component="span" sx={{ color: MUTED }}>why a new harness for data analysis?</Box>
            </Box>
        </At>
        {CHALLENGES.map(([kind, title, text, needs, color], i) => <At key={title} x={WHY_EDGE_X + i * (WHY_CARD_W + WHY_GAP)} y={WHY_CARD_Y}
            w={WHY_CARD_W} h={WHY_CARD_H}>
            <Card sx={{ height: '100%', boxSizing: 'border-box', px: u(36), py: u(48), display: 'flex', flexDirection: 'column', justifyContent: 'center' }}>
                <Box sx={{ height: u(170), mx: u(-8), flexShrink: 0 }}><LayerSketch kind={kind} label={title} /></Box>
                {/* The number hangs in its own column, so the title's lines and the text share one left edge. */}
                <Box sx={{ mt: u(24), display: 'grid', gridTemplateColumns: `${u(30)} minmax(0, 1fr)`, columnGap: u(10) }}>
                    <Box sx={{ fontSize: u(32), fontWeight: 650, lineHeight: 1.15, color: accent, fontVariantNumeric: 'tabular-nums' }}>{i + 1}</Box>
                    <Box>
                        <Box component="h2" sx={{ m: 0, fontSize: u(32), fontWeight: 650, letterSpacing: '-0.02em', lineHeight: 1.15, color: INK }}>
                            {title}
                        </Box>
                        <Body sx={{ mt: u(16), fontSize: u(21), lineHeight: 1.55 }}>{text}</Body>
                    </Box>
                </Box>
            </Card>
        </At>)}
        {CHALLENGES.map(([, title, , needs, color], i) => <At key={`${title}-needs`} x={WHY_EDGE_X + i * (WHY_CARD_W + WHY_GAP) + 12}
            y={NEED_Y} w={WHY_CARD_W - 24} h={NEED_H} sx={{ display: 'flex', alignItems: 'center', px: u(32), boxSizing: 'border-box' }}>
            <SketchFrame color={color} seed={i * 40} />
            <Body sx={{ position: 'relative', fontSize: u(26), lineHeight: 1.45, fontWeight: 500, color, '& b': { fontWeight: 700 } }}>
                {needs}
            </Body>
        </At>)}
        <At x={0} y={0} w={DW} h={WHAT_H} sx={{ pointerEvents: 'none' }}>
            <SketchPointers width={DW} height={WHAT_H} pointers={CHALLENGES.map(([, , , , color], i) => {
                const x = WHY_EDGE_X + (i + 0.5) * WHY_CARD_W + i * WHY_GAP;
                return { from: [x, NEED_Y - 2], to: [x, WHY_CARD_Y + WHY_CARD_H + 10], color };
            })} />
        </At>
    </Box>;
};

// ---------------------------------------------------------------- 3. architecture

/** The architecture diagram under its own title, placed like every other slide's title; the diagram rises a little to
 *  balance the slide's top and bottom margins. */
const ARCH_RISE = 18;
const ArchitecturePage: React.FC = () => <>
    <Box sx={{ position: 'absolute', inset: 0, transformOrigin: 'top center', transform: `scale(${WHAT_SCALE})`, pointerEvents: 'none' }}>
        <At x={SLIDE_TITLE_X} y={SLIDE_TITLE_Y} w={DW - 2 * SLIDE_TITLE_X}>
            <Box component="h1" sx={{ m: 0, fontSize: u(TYPE.display), fontWeight: 650, letterSpacing: '-0.025em', lineHeight: 1.05, color: INK }}>
                Inside Data Formulator
            </Box>
        </At>
    </Box>
    <Box sx={{ position: 'absolute', inset: 0, transform: `translateY(-${u(ARCH_RISE)})` }}>
        <ArchitectureDiagram />
    </Box>
</>;

// ---------------------------------------------------------------- 4. NeurIPS demo

/** The demo video (a 1080p web encode of video-production/neurips-demo, served from public/); null shows a placeholder. */
const DEMO_VIDEO: string | null = '/demos/neurips-demo.mp4';
const DEMO_POSTER = '/demos/neurips-demo-poster.webp';
/** Captions for the voice-over, on by default (a booth is loud). */
const DEMO_CAPTIONS = '/demos/neurips-demo.en.vtt';

/** The demo player. The captions are drawn here rather than by the browser, small and low so they cover little of
 *  the app, and rise above the player's controls while those show (paused, or the pointer is over the video). A CC
 *  button in the corner turns them on and off. */
const DemoVideo: React.FC<{ src: string }> = ({ src }) => {
    const videoRef = useRef<HTMLVideoElement>(null);
    const [captionsOn, setCaptionsOn] = useState(true);
    const [caption, setCaption] = useState<string[]>([]);
    const [paused, setPaused] = useState(true);
    const [hover, setHover] = useState(false);
    const controlsShown = paused || hover;

    useEffect(() => {
        const video = videoRef.current;
        if (!video) return;
        const tracks = video.textTracks;
        const read = () => {
            const track = tracks[0];
            if (!track) return;
            // The browser draws captions only in its fullscreen, where ours can't show; otherwise its caption menu
            // turns ours on instead.
            if (document.fullscreenElement !== video && track.mode === 'showing') { track.mode = 'hidden'; setCaptionsOn(true); }
            setCaption([...(track.activeCues ?? [])].flatMap(cue => (cue as VTTCue).text.split('\n')));
        };
        const listen = () => {
            const track = tracks[0];
            if (!track) return;
            if (track.mode !== 'hidden') track.mode = 'hidden';
            track.addEventListener('cuechange', read);
            read();
        };
        listen();
        tracks.addEventListener('addtrack', listen);
        tracks.addEventListener('change', read);
        return () => {
            tracks[0]?.removeEventListener('cuechange', read);
            tracks.removeEventListener('addtrack', listen);
            tracks.removeEventListener('change', read);
        };
    }, []);

    const captionsOnRef = useRef(captionsOn);
    captionsOnRef.current = captionsOn;
    useEffect(() => {
        const video = videoRef.current;
        if (!video) return;
        const onFullscreen = () => {
            const track = video.textTracks[0];
            if (!track) return;
            if (document.fullscreenElement === video) {
                track.mode = captionsOnRef.current ? 'showing' : 'hidden';
            } else {
                // Keep what was chosen in fullscreen.
                if (track.mode === 'showing') setCaptionsOn(true);
                else if (captionsOnRef.current && track.mode === 'disabled') setCaptionsOn(false);
                track.mode = 'hidden';
            }
        };
        document.addEventListener('fullscreenchange', onFullscreen);
        return () => document.removeEventListener('fullscreenchange', onFullscreen);
    }, []);

    return <Box onMouseEnter={() => setHover(true)} onMouseLeave={() => setHover(false)}
        sx={{ position: 'relative', width: '100%', height: '100%', containerType: 'inline-size' }}>
        <Box component="video" ref={videoRef} src={src} poster={DEMO_POSTER} controls playsInline preload="metadata"
            onPlay={() => setPaused(false)} onPause={() => setPaused(true)}
            sx={{ display: 'block', width: '100%', height: '100%', bgcolor: '#000' }}>
            <track kind="captions" src={DEMO_CAPTIONS} srcLang="en" label="English" default />
        </Box>
        {captionsOn && caption.length > 0 && <Box sx={{
            position: 'absolute', left: '50%', transform: 'translateX(-50%)', bottom: controlsShown ? '6cqw' : '0.8cqw',
            transition: 'bottom 160ms ease', pointerEvents: 'none', textAlign: 'center', width: 'max-content', maxWidth: '80%',
        }}>
            {caption.map((line, i) => <Box key={i} sx={{
                display: 'table', mx: 'auto', px: '0.5em', py: '0.08em', fontSize: '1.35cqw', lineHeight: 1.35,
                color: '#fff', bgcolor: 'rgba(0,0,0,0.72)', fontFamily: fontSans,
            }}>{line}</Box>)}
        </Box>}
        <Box component="button" type="button" onClick={() => setCaptionsOn(on => !on)}
            aria-pressed={captionsOn} aria-label={captionsOn ? 'Turn captions off' : 'Turn captions on'}
            title={captionsOn ? 'Captions on' : 'Captions off'}
            sx={{
                position: 'absolute', top: '1cqw', right: '1cqw', display: 'flex', alignItems: 'center', gap: '0.4cqw',
                px: '0.7cqw', py: '0.35cqw', border: 0, borderRadius: '0.5cqw', cursor: 'pointer',
                bgcolor: 'rgba(0,0,0,0.55)', color: '#fff', fontFamily: fontSans, fontSize: '1cqw',
                opacity: controlsShown ? 1 : 0, transition: 'opacity 160ms ease',
                '&:hover': { bgcolor: 'rgba(0,0,0,0.75)' }, '&:focus-visible': { opacity: 1, outline: '2px solid #fff' },
            }}>
            {captionsOn
                ? <ClosedCaptionRoundedIcon sx={{ fontSize: '1.8cqw' }} />
                : <ClosedCaptionOffRoundedIcon sx={{ fontSize: '1.8cqw', opacity: 0.8 }} />}
            {captionsOn ? 'Captions on' : 'Captions off'}
        </Box>
    </Box>;
};

/** The video fills the stage, 16:9, as large as its width or height allows less a small margin. The stage (not the
 *  deck's DW-wide canvas) is the limit, so it grows on wide screens. */
const VIDEO_MARGIN = 12;
const VIDEO_WIDTH = `min(calc(100cqw - ${u(2 * VIDEO_MARGIN)}), calc((100cqh - ${u(2 * VIDEO_MARGIN)}) * 16 / 9))`;

const NeuripsPage: React.FC = () => {
    const accent = useTheme().palette.primary.main;
    return <>
        <Box sx={{
            position: 'absolute', left: '50%', top: '50%', transform: 'translate(-50%, -50%)',
            width: VIDEO_WIDTH, aspectRatio: '16 / 9',
        }}>
            <Card sx={{ width: '100%', height: '100%', boxShadow: '0 24px 70px rgba(0,0,0,0.14)' }}>
                {DEMO_VIDEO
                    ? <DemoVideo src={DEMO_VIDEO} />
                    : <Box sx={{
                        height: '100%', display: 'flex', flexDirection: 'column', alignItems: 'center', justifyContent: 'center', gap: u(18),
                        bgcolor: FILL,
                    }}>
                        <PlayCircleOutlineRoundedIcon sx={{ fontSize: u(96), color: accent }} />
                        <Heading>A session at NeurIPS</Heading>
                        <Body>Demo video coming soon.</Body>
                    </Box>}
            </Card>
        </Box>
    </>;
};

// ---------------------------------------------------------------- 5. projects

const useQrCode = (text: string) => {
    const [src, setSrc] = useState<string | null>(null);
    useEffect(() => {
        let live = true;
        QRCode.toDataURL(text, { margin: 1, width: 320, errorCorrectionLevel: 'M' }).then(url => { if (live) setSrc(url); }, () => undefined);
        return () => { live = false; };
    }, [text]);
    return src;
};

interface Project {
    name: string; blurb: string; repo?: string; paper: string; paperTitle: string; authors: string;
    paperThumbnail: string;
    /** Its part in Data Formulator, the colour that marks it, and its sketch. */
    role: string; roleColor: string; sketch: LayerSketchKind;
}

/** Research projects, with papers and repositories where available. */
const PROJECTS: Project[] = [
    {
        name: 'Data Formulator', role: 'the interactive system', roleColor: '#2f6db5', sketch: 'interaction',
        blurb: 'A data thread model to support long-horizon interaction between users and agents.',
        repo: 'microsoft/data-formulator', paper: 'https://arxiv.org/abs/2408.16119',
        paperTitle: 'Data Formulator 2: Iterative Creation of Data Visualizations, with AI Transforming Data Along the Way',
        authors: 'Chenglong Wang, Bongshin Lee, Steven Drucker, Dan Marshall, Jianfeng Gao',
        paperThumbnail: dfPaperThumbnail,
    },
    {
        name: 'Flint', role: 'the visualization language', roleColor: '#d0502a', sketch: 'spec',
        blurb: 'Distills LLM visualization knowledge into a compiler, so agents create expressive charts reliably with a simple language.',
        repo: 'microsoft/flint-chart', paper: 'https://arxiv.org/abs/2607.20775',
        paperTitle: 'Flint: A Semantics-Driven Data Visualization Intermediate Language',
        authors: 'Yunhai Wang, Kecheng Lu, Junhao Chen, Alper Sarikaya, Chenglong Wang',
        paperThumbnail: flintPaperThumbnail,
    },
    {
        name: 'ReUseIt', role: 'the workflow mechanism', roleColor: '#24877b', sketch: 'workflow',
        blurb: 'Distills agent traces into verifiable workflows for future reuse and generalization.',
        paper: 'https://arxiv.org/abs/2510.14308',
        paperTitle: 'ReUseIt: Synthesizing Reusable AI Agent Workflows for Web Automation',
        authors: 'Yimeng Liu, Misha Sra, Jeevana Priya Inala, Chenglong Wang',
        paperThumbnail: reuseitPaperThumbnail,
    },
    {
        name: 'PlugMem', role: 'the memory layer', roleColor: '#a8740f', sketch: 'memory',
        blurb: 'A plug-in memory module that gives AI agents reusable facts and skills.',
        paper: 'https://arxiv.org/abs/2603.03296',
        paperTitle: 'PlugMem: A Task-Agnostic Plugin Memory Module for LLM Agents',
        authors: 'Ke Yang, Zixi Chen, Xuan He, Jize Jiang, Michel Galley, Chenglong Wang, Jianfeng Gao, Jiawei Han, ChengXiang Zhai',
        paperThumbnail: plugmemPaperThumbnail,
    },
];

/** Laid out like the "what" page: DW wide on a 16:9 stage, scaled to fill it. A table of the projects (name, repository,
 *  paper) on the left; what each one does, as a sketched callout pointing at its row, on the right. */
const CHECK_EDGE_X = 64, CHECK_TOP = 48, TABLE_Y = 150;
const TABLE_W = 1040;
/** Each row as tall as it needs: the two with a repository (and QR code) taller than the two with a paper only. */
const ROW_HEIGHTS = [210, 190, 150, 160];
const rowTop = (i: number) => TABLE_Y + ROW_HEIGHTS.slice(0, i).reduce((sum, h) => sum + h, 0);
const NAME_W = 236, QR_COL = 96;
/** Each callout: an arrow back to its row, a sketch of what the project does, and the words for it. */
const SKETCH_X = TABLE_W + CHECK_EDGE_X + 92, SKETCH_W = 112, SKETCH_H = 84;
const NOTE_X = SKETCH_X + SKETCH_W + 18, NOTE_W = DW - CHECK_EDGE_X - NOTE_X;

const RepositoryQrCode: React.FC<{ name: string; repo: string; size?: number }> = ({ name, repo, size = 82 }) => {
    const url = `https://github.com/${repo}`;
    const qr = useQrCode(url);
    const accent = useTheme().palette.primary.main;
    return qr && <Box component="a" href={url} target="_blank" rel="noreferrer" aria-label={`Scan ${name} repository`} sx={{
        display: 'block', flexShrink: 0, borderRadius: u(4),
        '&:focus-visible': { outline: `2px solid ${accent}`, outlineOffset: u(4) },
    }}>
        <Box component="img" src={qr} alt={`QR code for ${url}`} sx={{
            display: 'block', width: u(size), height: u(size), border: `1px solid ${LINE}`, borderRadius: u(4),
        }} />
    </Box>;
};

/** One row of the table: the project's name, its repository and paper, and its repository's QR code. */
const ProjectRow: React.FC<{ project: Project; first: boolean }> = ({ project, first }) => {
    const accent = useTheme().palette.primary.main;
    // An icon slot, then the text: the GitHub link's and the paper's text line up.
    const linkSx = {
        display: 'grid', gridTemplateColumns: `${u(40)} minmax(0, 1fr)`, alignItems: 'center', columnGap: u(14),
        color: INK, textDecoration: 'none', minWidth: 0, fontSize: u(20), fontWeight: 500, '&:hover': { color: accent },
        '&:focus-visible': { outline: `2px solid ${accent}`, outlineOffset: u(4) },
    };
    return <Box sx={{
        height: '100%', boxSizing: 'border-box', display: 'grid', alignItems: 'center', columnGap: u(20),
        gridTemplateColumns: `${u(NAME_W)} minmax(0, 1fr) ${u(QR_COL)}`, pr: u(4),
        borderTop: first ? `1px solid ${LINE}` : 'none', borderBottom: `1px solid ${LINE}`,
    }}>
        <Box sx={{ minWidth: 0 }}>
            <Box component="h2" sx={{ m: 0, fontSize: u(30), fontWeight: 650, letterSpacing: '-0.02em', lineHeight: 1.1, color: INK, whiteSpace: 'nowrap' }}>
                {project.name}
            </Box>
            <Box sx={{ mt: u(6), fontSize: u(17), fontWeight: 600, color: project.roleColor, whiteSpace: 'nowrap' }}>
                ({project.role})
            </Box>
        </Box>
        <Box sx={{ minWidth: 0, display: 'flex', flexDirection: 'column', gap: u(16) }}>
            {project.repo && <Box component="a" href={`https://github.com/${project.repo}`} target="_blank" rel="noreferrer"
                aria-label={`${project.name} on GitHub`} sx={linkSx}>
                <GitHubIcon sx={{ fontSize: u(28), justifySelf: 'center' }} />
                <Box sx={{ display: 'flex', alignItems: 'center', gap: u(10), minWidth: 0, whiteSpace: 'nowrap' }}>
                    GitHub: https://github.com/{project.repo}<Stars repo={project.repo} />
                </Box>
            </Box>}
            <Box component="a" href={project.paper} target="_blank" rel="noreferrer" aria-label={project.paperTitle} sx={linkSx}>
                <Box component="img" src={project.paperThumbnail} alt="" sx={{
                    width: u(40), height: u(52), objectFit: 'contain', bgcolor: 'background.paper', border: `1px solid ${LINE}`, borderRadius: u(2),
                }} />
                <Box sx={{ minWidth: 0 }}>
                    <Box sx={{ fontSize: u(19), lineHeight: 1.3, textWrap: 'balance' }}>{project.paperTitle}</Box>
                    <Box sx={{ mt: u(4), fontSize: u(15), lineHeight: 1.4, fontWeight: 400, color: MUTED, textWrap: 'balance' }}>{project.authors}</Box>
                </Box>
            </Box>
        </Box>
        {project.repo ? <RepositoryQrCode name={project.name} repo={project.repo} size={QR_COL} /> : <span />}
    </Box>;
};

const ProjectsPage: React.FC = () => {
    const rowMid = (i: number) => rowTop(i) + ROW_HEIGHTS[i] / 2;
    const pointers: SketchPointer[] = PROJECTS.map((project, i) => ({
        from: [SKETCH_X - 10, rowMid(i)], to: [CHECK_EDGE_X + TABLE_W + 16, rowMid(i)], color: project.roleColor,
    }));
    return <Box sx={{ position: 'absolute', inset: 0, transformOrigin: 'top center', transform: `scale(${WHAT_SCALE})` }}>
        <At x={CHECK_EDGE_X} y={CHECK_TOP} w={DW - 2 * CHECK_EDGE_X}>
            <Box component="h1" sx={{ m: 0, fontSize: u(TYPE.display), fontWeight: 650, letterSpacing: '-0.025em', lineHeight: 1.05, color: INK }}>
                Research behind Data Formulator
            </Box>
        </At>
        {PROJECTS.map((project, i) => <React.Fragment key={project.name}>
            <At x={CHECK_EDGE_X} y={rowTop(i)} w={TABLE_W} h={ROW_HEIGHTS[i]}><ProjectRow project={project} first={i === 0} /></At>
            <At x={SKETCH_X} y={rowMid(i) - SKETCH_H / 2} w={SKETCH_W} h={SKETCH_H}>
                <LayerSketch kind={project.sketch} label={`${project.name}: ${project.role}`} />
            </At>
            <At x={NOTE_X} y={rowTop(i)} w={NOTE_W} h={ROW_HEIGHTS[i]} sx={{ display: 'flex', alignItems: 'center' }}>
                <Body sx={{ fontSize: u(19), lineHeight: 1.45, fontWeight: 500, color: project.roleColor, textWrap: 'pretty' }}>{project.blurb}</Body>
            </At>
        </React.Fragment>)}
        <At x={0} y={0} w={DW} h={WHAT_H} sx={{ pointerEvents: 'none' }}>
            <SketchPointers width={DW} height={WHAT_H} pointers={pointers} />
        </At>
    </Box>;
};

// ---------------------------------------------------------------- the page

const PAGES: { id: string; label: string; Content: React.FC; header?: boolean; slide?: boolean }[] = [
    { id: 'cover', label: 'Data Formulator', Content: CoverPage, header: false, slide: true },
    { id: 'why', label: 'Why', Content: WhyPage, header: false, slide: true },
    { id: 'what', label: 'What', Content: WhatPage, header: false, slide: true },
    { id: 'architecture', label: 'Architecture', Content: ArchitecturePage, header: false, slide: true },
    { id: 'neurips', label: 'NeurIPS demo', Content: NeuripsPage, header: false },
    { id: 'resources', label: 'Research', Content: ProjectsPage, header: false, slide: true },
];
export default function DevAboutPage() {
    const { page } = useParams();
    const navigate = useNavigate();
    const current = Math.max(0, PAGES.findIndex(p => p.id === page));
    const { Content } = PAGES[current];
    useEffect(() => { document.title = `${PAGES[current].label} · About Data Formulator`; }, [current]);
    // The arrow keys (or a presenter's clicker, which sends page keys) move a page at a time.
    useEffect(() => {
        const onKey = (event: KeyboardEvent) => {
            if (event.metaKey || event.ctrlKey || event.altKey || (event.target as HTMLElement)?.closest?.('input, textarea, [contenteditable]')) return;
            const step = ['ArrowRight', 'PageDown'].includes(event.key) ? 1 : ['ArrowLeft', 'PageUp'].includes(event.key) ? -1 : 0;
            const next = current + step;
            if (step && next >= 0 && next < PAGES.length) {
                event.preventDefault();
                navigate(`/dev/about/${PAGES[next].id}`);
            }
        };
        window.addEventListener('keydown', onKey);
        return () => window.removeEventListener('keydown', onKey);
    }, [current, navigate]);
    return <DesignFrame header={PAGES[current].header !== false} aspectRatio={PAGES[current].slide ? WHAT_ASPECT : undefined}>
        <Content />
    </DesignFrame>;
}
