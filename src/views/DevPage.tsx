// Copyright (c) Microsoft Corporation.
// Licensed under the MIT License.

import React from 'react';
import { Box, ToggleButton, ToggleButtonGroup, useTheme } from '@mui/material';
import BuildOutlinedIcon from '@mui/icons-material/BuildOutlined';
import ChevronRightIcon from '@mui/icons-material/ChevronRight';
import CodeIcon from '@mui/icons-material/Code';
import DescriptionOutlinedIcon from '@mui/icons-material/DescriptionOutlined';
import EditNoteIcon from '@mui/icons-material/EditNote';
import KeyboardArrowDownIcon from '@mui/icons-material/KeyboardArrowDown';
import SearchIcon from '@mui/icons-material/Search';
import TerminalIcon from '@mui/icons-material/Terminal';
import UnfoldLessIcon from '@mui/icons-material/UnfoldLess';
import UnfoldMoreIcon from '@mui/icons-material/UnfoldMore';
import { DomainIcon, type GlyphKind } from '../components/look/SharpGlyphs';
import { kindColor } from '../components/look/StepMarker';
import { iconTone, weight } from '../app/tokens';
import {
    BooleanIcon, chartFamily, CONNECTOR_ICON_MAP, DatabaseIcon, DatabaseViewIcon, DateIcon,
    DateTimeIcon, DurationIcon, FileTypeIcon, FolderOpenIcon, InsightIcon, NumericalIcon, RelationalDBIcon, StreamIcon,
    StringIcon, TimeIcon, UnknownIcon, WormholeIcon, WormholeReceiveIcon, WormholeSendIcon,
} from '../icons';
import { CHART_ICONS } from '../components/ChartTemplates';
import { CONNECTOR_BRANDS } from '../connectorBrands';
import { ConnectionFileForm } from '../components/ConnectionFileForm';
import { ArtifactDeleteButton, ThreadArtifactCard } from './DataThreadCards';
import { MiniPage, MiniWindow } from '../components/ArtifactMiniatures';
import { ThreadDeck, ThreadOutput } from '../components/ThreadDeck';
import { WorkspaceSummary } from './SourceTableShelf';
import { ToolsChipFace } from '../components/ToolsAccess';
import { AppComponentsGallery, AppDraftDemo } from './DevAppPieces';
import { DevNav } from './DevNav';

const FILES = [
    'a.py', 'a.ipynb', 'a.sql', 'a.md', 'a.r', 'a.ts', 'a.tsx', 'a.js', 'a.css', 'a.php', 'a.html', 'a.app.jsx',
    'a.json', 'a.csv', 'a.parquet', 'a.xlsx', 'a.txt', 'a.yaml', 'a.toml', 'a.sh', 'a.png', 'a.svg', 'a.pdf',
    'a.docx', 'a.zip', 'a.mp3', 'a.mp4', 'a.xml', 'a.java', 'a.c', 'a.cpp', 'a.rb', 'a',
];
const CHART_TYPES = Object.keys(CHART_ICONS);
const CONNECTORS = Object.keys(CONNECTOR_ICON_MAP);
const THREAD_GLYPHS: GlyphKind[] = ['user', 'agent', 'table', 'report', 'app', 'map', 'file', 'connection', 'mcp', 'workflow', 'form', 'plan'];
const THREAD_ICONS: [string, React.ElementType][] = [
    ['expand', UnfoldMoreIcon], ['collapse', UnfoldLessIcon],
    ['closed', ChevronRightIcon], ['open', KeyboardArrowDownIcon], ['edit', EditNoteIcon], ['tool', BuildOutlinedIcon],
    ['read', DescriptionOutlinedIcon], ['search', SearchIcon],
    ['code', CodeIcon], ['terminal', TerminalIcon],
];
const WORKSPACE_ICONS: [string, React.ElementType][] = [
    ['stream', StreamIcon], ['insight', InsightIcon], ['folder', FolderOpenIcon], ['database', DatabaseIcon],
    ['relational', RelationalDBIcon], ['view', DatabaseViewIcon], ['wormhole', WormholeIcon],
    ['send', WormholeSendIcon], ['receive', WormholeReceiveIcon],
];
const DATA_TYPES: [string, React.ElementType][] = [
    ['boolean', BooleanIcon], ['number', NumericalIcon], ['string', StringIcon], ['date', DateIcon],
    ['datetime', DateTimeIcon], ['time', TimeIcon], ['duration', DurationIcon], ['unknown', UnknownIcon],
];

const Section: React.FC<{ title: string; id?: string; children: React.ReactNode }> = ({ title, id, children }) => <>
    <Box id={id} sx={{ fontSize: 12, fontWeight: weight(600), mt: 2, mb: 1, scrollMarginTop: 52 }}>{title}</Box>
    <Box sx={{ display: 'flex', flexWrap: 'wrap', gap: 1 }}>{children}</Box>
</>;

const REPORT_TITLE = 'U.S. gasoline grade prices and premium surcharge';
const ARTIFACT_CARDS: [string, React.ReactNode][] = [
    ['report', <ThreadArtifactCard key="report" artifactType="report" title={REPORT_TITLE} selected={false} onClick={() => {}} actions={<ArtifactDeleteButton label="Delete" onClick={() => {}} />}
        preview={<MiniPage chartSrc="/demos/gas_prices-thumbnail.webp" width={48} peek />} />],
    ['report · writing', <ThreadArtifactCard key="report · writing" artifactType="report" title={REPORT_TITLE} selected={false} onClick={() => {}} actions={<ArtifactDeleteButton label="Delete" onClick={() => {}} />}
        preview={<MiniPage width={48} peek />} notes="Composing…" />],
    ['report · selected', <ThreadArtifactCard key="report · selected" artifactType="report" title={REPORT_TITLE} selected onClick={() => {}} actions={<ArtifactDeleteButton label="Delete" onClick={() => {}} />}
        preview={<MiniPage chartSrc="/demos/movies-thumbnail.webp" width={48} peek />} />],
    ['table', <ThreadArtifactCard key="table" artifactType="table" title="Premium Surcharge by Decade" selected={false} onClick={() => {}}
        actions={<ArtifactDeleteButton label="Delete" onClick={() => {}} />} />],
    ['app · filters, KPIs, main grid', <ThreadArtifactCard key="app-a" artifactType="app" title="Sales explorer" selected={false} onClick={() => {}}
        preview={<MiniWindow layout={[{ kind: 'filters', count: 2 }, { kind: 'kpis', count: 3 }, { kind: 'cells', cells: ['chart', 'table'], main: true }]} />} />],
    ['app · charts and a table', <ThreadArtifactCard key="app-b" artifactType="app" title="Gas price explorer" selected={false} onClick={() => {}}
        preview={<MiniWindow layout={[{ kind: 'filters', count: 1 }, { kind: 'cells', cells: ['chart', 'chart'] }, { kind: 'cells', cells: ['table'] }]} />} />],
    ['app · one big chart', <ThreadArtifactCard key="app-c" artifactType="app" title="Earthquake map" selected={false} onClick={() => {}}
        preview={<MiniWindow layout={[{ kind: 'tabs' }, { kind: 'cells', cells: ['chart'] }]} />} />],
    ['app', <ThreadArtifactCard key="app" artifactType="app" title="Earthquake explorer" selected={false} onClick={() => {}} actions={<ArtifactDeleteButton label="Delete" onClick={() => {}} />} preview={<MiniWindow />} />],
];

const DECK_IMAGES = ['unemployment', 'global_energy', 'screenshot-stock-price-live', 'movies', 'gas_prices'];
const deckOutputs = (count: number): ThreadOutput[] => [
    ...Array.from({ length: count }, (_, index) => ({ id: `${index}`, src: `/demos/${DECK_IMAGES[index % DECK_IMAGES.length]}-thumbnail.webp` })),
    ...(count % 2 ? [] : [{ kind: 'report' as const, id: 'report', title: 'U.S. gasoline grade prices and premium surcharge', chartIds: [] },
        { kind: 'app' as const, id: 'app', title: 'Gas price and premium surcharge explorer', path: 'apps/gas.app.jsx' }]),
];

const WORKSPACE_CASES: [string, string | null, string[], string[]][] = [
    ['culture', 'Culture: SDG 11.4', ['sdg11_indicators', 'sdg11_national', 'sdg11_sources', 'dem_indicators', 'dem_national', 'countries'],
        ['UIS data guide.md', 'culture-background.md', 'SDG11 README.md']],
    ['education · long title', 'Education: Other policy-relevant indicators', ['opri_indicators', 'opri_national'], []],
    ['two tables, no title', null, ['weekly_us_fuel_prices', 'grades'], []],
    ['one table, no title', null, ['weekly_us_fuel_prices'], []],
];

function IconReview() {
    const theme = useTheme();
    const [size, setSize] = React.useState(20);
    const [tone, setTone] = React.useState<'muted' | 'rest' | 'active'>('active');
    const sample = (label: string, icon: React.ReactNode, activeColor = iconTone.rest) =>
        <Box key={label} sx={{ display: 'grid', justifyItems: 'center', alignContent: 'start', gap: 0.5, textAlign: 'center', overflowWrap: 'anywhere' }}>
            <Box sx={{ display: 'flex', fontSize: size, color: tone === 'active' ? activeColor : iconTone[tone] }}>{icon}</Box>
            {label}
        </Box>;
    const samples = (icons: [string, React.ElementType][]) => icons.map(([label, Icon]) =>
        sample(label, <Icon sx={{ width: size, height: size, fontSize: size }} />));
    const row = (title: string, icons: React.ReactNode, width = 70) =>
        <Box sx={{ display: 'grid', gridTemplateColumns: '76px minmax(0, 1fr)',
            alignItems: 'center', py: 1, borderTop: 1, borderColor: 'divider' }}>
            <Box sx={{ fontWeight: weight(600) }}>{title}</Box>
            <Box sx={{ display: 'grid', gridTemplateColumns: `repeat(auto-fill, minmax(min(${width}px, 100%), 1fr))`, rowGap: 1 }}>{icons}</Box>
        </Box>;
    return <Box id="thread-icons" sx={{ maxWidth: 1080, color: 'text.secondary', fontSize: 11, scrollMarginTop: 52 }}>
        <Box id="icons" sx={{ display: 'flex', alignItems: 'center', gap: 1, flexWrap: 'wrap', py: 1, scrollMarginTop: 52,
            '& .MuiToggleButton-root': { px: 1, py: 0.25, fontSize: 11, textTransform: 'none' } }}>
            <Box sx={{ fontWeight: weight(600), fontSize: 12, mr: 'auto' }}>Icon review</Box>
            <ToggleButtonGroup exclusive value={size} aria-label="Icon size" onChange={(_, value) => { if (value !== null) setSize(value); }}>
                {[12, 14, 16, 20, 24, 32].map(px => <ToggleButton key={px} value={px}>{px}px</ToggleButton>)}
            </ToggleButtonGroup>
            <ToggleButtonGroup exclusive value={tone} aria-label="Icon tone" onChange={(_, value) => { if (value) setTone(value); }}>
                <ToggleButton value="muted">Muted</ToggleButton>
                <ToggleButton value="rest">Rest</ToggleButton>
                <ToggleButton value="active">Active</ToggleButton>
            </ToggleButtonGroup>
        </Box>
        {row('Domain', THREAD_GLYPHS.map(kind => sample(kind, <DomainIcon kind={kind} fontSize="inherit" />, kindColor(theme.palette, kind))))}
        {row('Activity', samples(THREAD_ICONS))}
        {row('Workspace', samples(WORKSPACE_ICONS))}
        {row('Data types', samples(DATA_TYPES))}
        {row('Files', FILES.map(path => sample(path, <FileTypeIcon path={path} size={size} active={tone === 'active'} />)))}
        {row('Charts', CHART_TYPES.map(type => {
            const { Icon, color } = chartFamily(type);
            return sample(type, <Icon fontSize="inherit" />, color);
        }), 120)}
        {row('Connectors', CONNECTORS.map(type => {
            const Icon = CONNECTOR_ICON_MAP[type];
            return sample(type, <Icon fontSize="inherit" />, CONNECTOR_BRANDS[type]?.color);
        }), 110)}
    </Box>;
}

export default function DevPage() {
    const [galleryThumbnail, setGalleryThumbnail] = React.useState<string>();
    return <Box sx={{ height: '100vh', overflow: 'auto', bgcolor: 'background.default' }}>
        <DevNav />
        <Box sx={{ p: 2, pt: 0 }}>
        <IconReview />
        <Section title="tools chip · count and mode">
            <Box sx={{ p: 1, border: 1, borderColor: 'divider', display: 'grid', gridTemplateColumns: 'auto auto auto', columnGap: 3, rowGap: 1.25, alignItems: 'center' }}>
                {(['off', 'ask', 'auto'] as const).map(mode => <Box key={mode} sx={{ fontSize: 10, color: 'text.disabled', fontFamily: 'var(--df-font-mono, monospace)' }}>{mode}</Box>)}
                {[0, 1, 2].flatMap(count => (['off', 'ask', 'auto'] as const).map(mode =>
                    <ToolsChipFace key={`${count}-${mode}`} count={count} mode={mode} />))}
            </Box>
        </Section>
        <Section title="workspace · collapsed">
            {WORKSPACE_CASES.map(([label, title, tables, documents]) => <Box key={label} sx={{ width: 240 }}>
                <Box sx={{ fontSize: 10, mb: 0.5, fontFamily: 'var(--df-font-mono, monospace)', color: 'text.disabled' }}>{label}</Box>
                <WorkspaceSummary title={title} tables={tables} documents={documents} onExpand={() => {}} />
            </Box>)}
        </Section>
        <Section title="report & app cards" id="cards">
            <Box sx={{ width: 230, display: 'flex', flexDirection: 'column', gap: 0.75 }}>
                <Box sx={{ fontSize: 11, fontFamily: 'var(--df-font-mono, monospace)', color: 'text.secondary' }}>app · live preview</Box>
                <ThreadArtifactCard artifactType="app" title="App components" selected={false}
                    onClick={() => document.getElementById('components')?.scrollIntoView()} preview={<MiniWindow src={galleryThumbnail} />} />
            </Box>
            {ARTIFACT_CARDS.map(([label, card]) => <Box key={label} sx={{ width: 230, display: 'flex', flexDirection: 'column', gap: 0.75 }}>
                <Box sx={{ fontSize: 11, fontFamily: 'var(--df-font-mono, monospace)', color: 'text.secondary' }}>{label}</Box>{card}
            </Box>)}
        </Section>
        <Section title="thread deck" id="thread-deck">
            {[0, 1, 2, 3, 4, 5, 6, 9].map(count => <Box key={count} sx={{ width: 270, p: 1.5, border: 1, borderColor: 'divider' }}>
                <ThreadDeck outputs={deckOutputs(count)} heading="How have gas prices changed over the last two decades, and which grades moved most?"
                    onSelect={() => {}} />
            </Box>)}
        </Section>
        <Section title="connector form · canvas">
            {['mssql', 'azure_blob'].map(type => <Box key={type} sx={{ width: 560, p: 2, border: 1, borderColor: 'divider' }}>
                <ConnectionFileForm fileName={`dev-${type}.connection.json`} spec={{ type }} onChange={() => {}} />
            </Box>)}
        </Section>
        <Section title="app components · @df/chart" id="components"><AppComponentsGallery onThumbnail={setGalleryThumbnail} /></Section>
        <Section title="app draft" id="app-draft"><AppDraftDemo /></Section>
        </Box>
    </Box>;
}
