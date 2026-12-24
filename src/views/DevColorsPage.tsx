// Copyright (c) Microsoft Corporation.
// Licensed under the MIT License.

/**
 * /dev/colors: examples of how chart colours are decided (app/categoryColors.ts) for plain categories, booleans,
 * and values whose colour carries a meaning. Each tab draws its examples in order, as one session would, beside the
 * decision flow, the theme's role colours and the session registry. Nothing here touches the open session.
 */

import React, { FC, useEffect, useMemo, useRef, useState } from 'react';
import { Box, Chip, MenuItem, TextField, Tooltip, Typography } from '@mui/material';
import embed from 'vega-embed';
import { useSearchParams } from 'react-router-dom';
import { THEME_PRESETS } from 'flint-chart';

import { DevNav } from './DevNav';
import { ColorFlow, flowOutcome } from './DevColorsFlow';
import { assembleVegaChart } from '../app/utils';
import { resolvedChartTheme } from '../app/savedThemes';
import {
    chartCategoryColors, chartColorUse, colorPool, colorScopes, sameAssignment, sessionPins, solveCategoryColors, themeCategoryInk,
    type CategoryAssignment, type CategoryReason, type CategoryTrace, type ColorUse, type SessionCategoryColors,
} from '../app/categoryColors';
import { borderColor, ink, weight } from '../app/tokens';

interface Example {
    title: string;
    field: string;
    values: string[];
    semanticType?: string;
    sortOrder?: string[];
    /** What the agent writes in the field's `colors`: role names or hex. */
    colors?: Record<string, string>;
    note?: string;
}

interface Section { heading: string; about: string; examples: Example[] }

interface Tab { id: string; label: string; about: string; sections: Section[] }

const TABS: Tab[] = [
    {
        id: 'categories', label: 'Categories',
        about: 'Plain names: the colour says which one, not how good. The theme colours them from its strong colours, solved over every chart in the session: a value keeps its colour in every chart and map, and deleting a chart never moves a colour still shown.',
        sections: [
            {
                heading: 'Places', about: 'Countries, states and cities.',
                examples: [
                    { title: 'Countries', field: 'country', semanticType: 'Country', values: ['China', 'India', 'United States', 'Brazil'] },
                    { title: 'A follow-up chart', field: 'nation', semanticType: 'Country', values: ['Brazil', 'China', 'Japan'],
                        note: 'Another column of countries: Brazil and China keep their colours, Japan takes a free one.' },
                    { title: 'US states', field: 'state', semanticType: 'State', values: ['California', 'New York', 'Texas'] },
                ],
            },
            {
                heading: 'Which fields share colours', about: 'Two fields share colours when their values overlap (at least half of the smaller set) and their semantic type or name match. Nothing is guessed from names.',
                examples: [
                    { title: 'Exports by origin', field: 'source_country', semanticType: 'Country', values: ['China', 'Germany', 'United States', 'Mexico'] },
                    { title: 'Imports by destination', field: 'dest_country', semanticType: 'Country', values: ['Mexico', 'China', 'Canada'],
                        note: 'Same type, shared values: a country has one colour whether it sends or receives.' },
                    { title: 'Top exporters', field: 'exporter', semanticType: 'Country', values: ['China', 'Germany'],
                        note: 'Two of all the countries: they share, at least half of the smaller set.' },
                    { title: 'Caucasus', field: 'nation', semanticType: 'Country', values: ['Armenia', 'Azerbaijan', 'Georgia'] },
                    { title: 'Southern states', field: 'state', semanticType: 'State', values: ['Alabama', 'Florida', 'Georgia'],
                        note: 'Georgia the state and Georgia the country: one shared value, different types and names, so apart.' },
                    { title: 'Sales regions', field: 'region', semanticType: 'Region', values: ['East', 'North', 'South', 'West'] },
                    { title: 'Regions, typed otherwise', field: 'region', semanticType: 'Category', values: ['East', 'West'],
                        note: 'Another table typed it Category: same name and shared values, so shared.' },
                    { title: 'Grades', field: 'grade', semanticType: 'Category', values: ['A', 'B', 'C', 'D'] },
                    { title: 'Blood types', field: 'blood_type', semanticType: 'Category', values: ['A', 'B', 'AB', 'O'],
                        note: 'Half shared and both Category: linked to grades, harmlessly (never drawn together).' },
                ],
            },
            {
                heading: 'Things and groups', about: 'Other categories.',
                examples: [
                    { title: 'Product categories', field: 'category', semanticType: 'Category', values: ['Furniture', 'Office Supplies', 'Technology'] },
                    { title: 'Customer segments', field: 'segment', semanticType: 'Category', values: ['Consumer', 'Corporate', 'Home Office'] },
                    { title: 'Car origin', field: 'origin', semanticType: 'Category', values: ['Europe', 'Japan', 'USA'] },
                    { title: 'Movie genres', field: 'genre', semanticType: 'Category', values: ['Action', 'Comedy', 'Documentary', 'Drama', 'Horror'] },
                ],
            },
            {
                heading: 'Around the edges', about: 'Values with a role keep the theme\'s colour for it; more values than colours recycle them; far too many values, amounts and numbers are left to the chart.',
                examples: [
                    { title: 'Other and Unknown', field: 'country', semanticType: 'Country', values: ['China', 'India', 'Rest of world', 'Unknown'],
                        note: 'Rest of world and Unknown take the theme\'s colours for those roles.' },
                    { title: 'More values than strong colours', field: 'country', semanticType: 'Country',
                        values: ['Argentina', 'Canada', 'Denmark', 'Egypt', 'France', 'Ghana', 'Hungary', 'Iceland', 'Jordan', 'Kenya', 'Laos', 'Mexico'],
                        note: 'The chart\'s own palette; none of these is recorded, so later charts still start with the strongest colours.' },
                    { title: 'Years', field: 'year', semanticType: 'Year', values: ['2021', '2022', '2023'], note: 'Times are not categories.' },
                    { title: 'Numeric codes', field: 'code', values: ['10', '20', '30'], note: 'Numbers are not categories.' },
                ],
            },
        ],
    },
    {
        id: 'booleans', label: 'Booleans',
        about: 'Two-sided fields with no good or bad side: true takes the theme\'s first strong colour, false its second, in every field and order. Missing answers keep the theme\'s colour for missing. When one side is good or bad, the agent names it by role (Meanings).',
        sections: [
            {
                heading: 'Recognised', about: 'true/false and yes/no in any case; Y/N and T/F as a pair or in a Boolean field; 1/0 only in a Boolean field.',
                examples: [
                    { title: 'true / false', field: 'is_weekend', semanticType: 'Boolean', values: ['true', 'false'] },
                    { title: 'Order flipped, another field', field: 'has_discount', semanticType: 'Boolean', values: ['false', 'true'], note: 'Still true first.' },
                    { title: 'Yes / No', field: 'subscribed', values: ['Yes', 'No'], note: 'No semantic type needed.' },
                    { title: 'Y / N', field: 'flag', values: ['Y', 'N'] },
                    { title: '1 / 0 in a Boolean field', field: 'churned', semanticType: 'Boolean', values: ['1', '0'] },
                ],
            },
            {
                heading: 'Missing answers', about: 'Unknown, N/A, None and null do not stop a field being two-sided.',
                examples: [
                    { title: 'With Unknown', field: 'is_verified', semanticType: 'Boolean', values: ['true', 'false', 'Unknown'] },
                    { title: 'With N/A', field: 'answered', values: ['Yes', 'No', 'N/A'] },
                ],
            },
            {
                heading: 'Not booleans', about: 'Two values are not enough.',
                examples: [
                    { title: 'F / M', field: 'gender', values: ['F', 'M'], note: 'F alone is not a pair: plain category colours.' },
                    { title: 'On / Off', field: 'power', values: ['On', 'Off'], note: 'Not in the recognised list: plain category colours.' },
                    { title: '1 / 0 without a type', field: 'code_flag', values: ['1', '0'], note: 'Numbers: left to the chart.' },
                ],
            },
            {
                heading: 'With a meaning', about: 'The agent names the sides by role.',
                examples: [
                    { title: 'is_evicted', field: 'is_evicted', semanticType: 'Boolean', values: ['true', 'false'], colors: { true: 'negative', false: 'neutral' },
                        note: 'true is bad news here.' },
                    { title: 'is_compliant', field: 'is_compliant', semanticType: 'Boolean', values: ['true', 'false'], colors: { true: 'positive', false: 'negative' } },
                ],
            },
        ],
    },
    {
        id: 'meanings', label: 'Meanings',
        about: 'Values whose colour carries meaning. The agent names it: a role (positive, negative, neutral) resolved in each chart\'s theme, or hex for a thing\'s own colour. Try other themes: roles change with them, hex does not.',
        sections: [
            {
                heading: 'Good and bad sides', about: 'Which side is good depends on the data; the agent decides.',
                examples: [
                    { title: 'Profit and loss', field: 'result', semanticType: 'Category', values: ['Profit', 'Break-even', 'Loss'],
                        colors: { Profit: 'positive', 'Break-even': 'neutral', Loss: 'negative' } },
                    { title: 'Exam outcome', field: 'outcome', semanticType: 'Category', values: ['Pass', 'Fail'], colors: { Pass: 'positive', Fail: 'negative' } },
                    { title: 'Delivery', field: 'delivery', semanticType: 'Status', values: ['On time', 'Late'], colors: { 'On time': 'positive', Late: 'negative' } },
                    { title: 'Customers', field: 'retention', semanticType: 'Status', values: ['Retained', 'Churned'], colors: { Retained: 'positive', Churned: 'negative' } },
                    { title: 'Change in cost', field: 'cost_change', semanticType: 'Category', values: ['Increase', 'Decrease'],
                        colors: { Increase: 'negative', Decrease: 'positive' }, note: 'A rise in cost is bad news.' },
                    { title: 'Proposals', field: 'decision', semanticType: 'Status', values: ['Approved', 'Pending', 'Rejected'],
                        colors: { Approved: 'positive', Pending: 'neutral', Rejected: 'negative' } },
                ],
            },
            {
                heading: 'Ordered, with a good end', about: 'sort_order places the levels on one ramp; roles on the ends say which is good, and a neutral level is the middle.',
                examples: [
                    { title: 'Risk', field: 'risk', semanticType: 'Category', values: ['Low', 'Medium', 'High'], sortOrder: ['Low', 'Medium', 'High'],
                        colors: { Low: 'positive', High: 'negative' } },
                    { title: 'Only High shown', field: 'risk', semanticType: 'Category', values: ['High'], sortOrder: ['Low', 'Medium', 'High'],
                        colors: { Low: 'positive', High: 'negative' }, note: 'Same colour as in the full chart.' },
                    { title: 'Satisfaction', field: 'satisfaction', semanticType: 'Category',
                        values: ['Very dissatisfied', 'Dissatisfied', 'Neutral', 'Satisfied', 'Very satisfied'],
                        sortOrder: ['Very dissatisfied', 'Dissatisfied', 'Neutral', 'Satisfied', 'Very satisfied'],
                        colors: { 'Very dissatisfied': 'negative', Neutral: 'neutral', 'Very satisfied': 'positive' } },
                    { title: 'Air quality', field: 'air_quality', semanticType: 'Category', values: ['Good', 'Moderate', 'Unhealthy', 'Hazardous'],
                        sortOrder: ['Good', 'Moderate', 'Unhealthy', 'Hazardous'], colors: { Good: 'positive', Hazardous: 'negative' } },
                ],
            },
            {
                heading: 'Ordered, no good end', about: 'bins and bands (semantic type Range), or a chart whose colour channel is ordinal: the theme\'s ordinal ramp, light to dark. sort_order alone only orders.',
                examples: [
                    { title: 'Income bands', field: 'income_band', semanticType: 'Range', values: ['<25k', '25–50k', '50–100k', '>100k'], sortOrder: ['<25k', '25–50k', '50–100k', '>100k'] },
                    { title: 'Only >100k shown', field: 'income_band', semanticType: 'Range', values: ['>100k'], sortOrder: ['<25k', '25–50k', '50–100k', '>100k'],
                        note: 'Keeps its place on the ramp.' },
                    { title: 'Age groups', field: 'age_group', semanticType: 'Range', values: ['18–24', '25–34', '35–44', '45+'], sortOrder: ['18–24', '25–34', '35–44', '45+'] },
                    { title: 'Sizes', field: 'size', values: ['S', 'M', 'L', 'XL'], sortOrder: ['S', 'M', 'L', 'XL'],
                        note: 'sort_order alone: the order, with distinct colours.' },
                ],
            },
            {
                heading: 'Their own colours', about: 'Hex for colours that belong to the thing, the same in every theme.',
                examples: [
                    { title: 'Parties', field: 'party', semanticType: 'Category', values: ['Democratic', 'Republican', 'Independent'],
                        colors: { Democratic: '#1f5fbf', Republican: '#d62728', Independent: 'neutral' } },
                    { title: 'Energy sources', field: 'source', semanticType: 'Category', values: ['Coal', 'Hydro', 'Solar', 'Wind'],
                        colors: { Coal: '#4d4d4d', Hydro: '#1f78b4', Solar: '#f2c12e', Wind: '#7fb8d8' } },
                    { title: 'Medals', field: 'medal', semanticType: 'Category', values: ['Gold', 'Silver', 'Bronze'],
                        colors: { Gold: '#c9a227', Silver: '#a8a9ad', Bronze: '#b0703c' } },
                ],
            },
        ],
    },
];

const REASONS: Record<CategoryReason, { label: string; about: string }> = {
    'pinned-field': { label: 'set on field', about: 'The field\'s `colors`: hex, or a role resolved in this theme.' },
    'pinned-kind': { label: 'set on its kind', about: 'Set on the same kind of field in another table.' },
    'pinned-value': { label: 'set elsewhere', about: 'A hex colour set for this value on another field, the same wherever it was set.' },
    role: { label: 'role', about: 'Other, Total, or a missing answer: the theme\'s colour for that role (greys by default), never a category colour.' },
    boolean: { label: 'two-sided', about: 'true takes the theme\'s first strong colour, false its second.' },
    ordered: { label: 'ordered', about: 'A fixed place on one ramp from the field\'s sort_order.' },
    kept: { label: 'solved', about: 'Its colour from the session\'s solve over every chart.' },
    moved: { label: 'moved', about: 'Its solved colour is held in this chart or missing from this theme; another one, for this chart only.' },
    provisional: { label: 'provisional', about: 'Not in the solve yet: a free colour until the next solve.' },
    theme: { label: 'chart\'s own', about: 'Left to the chart\'s palette.' },
};

const THEMES = ['none', ...Object.keys(THEME_PRESETS)];

const amount = (value: string) => 20 + [...value].reduce((sum, char) => (sum * 31 + char.charCodeAt(0)) % 997, 7) % 60;

const Swatch: FC<{ color?: string; size?: number; faded?: boolean; title?: string }> = ({ color, size = 12, faded, title }) =>
    <Tooltip title={title ?? color ?? ''} disableInteractive>
        <Box component="span" sx={{ display: 'inline-block', width: size, height: size, borderRadius: '3px', flexShrink: 0, verticalAlign: 'middle',
            bgcolor: color ?? 'transparent', border: color ? 'none' : `1px dashed ${ink(0.3)}`, opacity: faded ? 0.25 : 1 }} />
    </Tooltip>;

/** Draws a spec as the canvas does, and reports the colour it gave each value on its colour scale. */
const DemoChart: FC<{ spec: any; values: string[]; onColors: (colors: Record<string, string>) => void }> = ({ spec, values, onColors }) => {
    const ref = useRef<HTMLDivElement>(null);
    const report = useRef(onColors);
    report.current = onColors;
    useEffect(() => {
        const el = ref.current;
        if (!el || !spec) return;
        let cancelled = false;
        let finalize: (() => void) | undefined;
        el.innerHTML = '';
        const host = document.createElement('div');
        el.appendChild(host);
        embed(host, { ...spec }, { actions: false, renderer: 'svg' })
            .then(result => {
                if (cancelled) { result.finalize(); return; }
                finalize = result.finalize;
                let scale: ((value: string) => string) | undefined;
                try { scale = result.view.scale('color') as unknown as typeof scale; } catch { scale = undefined; }
                const draw = scale;
                if (draw) report.current(Object.fromEntries(values.map(value => [value, String(draw(value))])));
            })
            .catch(error => { if (!cancelled) host.textContent = `Chart failed: ${error instanceof Error ? error.message : String(error)}`; });
        return () => { cancelled = true; finalize?.(); host.remove(); };
    }, [spec]);
    return <Box ref={ref} sx={{ minHeight: 120 }} />;
};

const labelSx = { fontSize: 11, color: 'text.secondary' } as const;
const codeSx = { fontFamily: 'ui-monospace, monospace', fontSize: 10.5, color: 'text.secondary', wordBreak: 'break-word' } as const;

/** What the agent writes for the example's field, as field_metadata. */
const authored = (example: Example) => {
    const parts = [
        example.semanticType && `semantic_type: ${example.semanticType}`,
        example.sortOrder && `sort_order: [${example.sortOrder.join(', ')}]`,
        example.colors && `colors: {${Object.entries(example.colors).map(([value, color]) => `${value}: ${color}`).join(', ')}}`,
    ].filter(Boolean);
    return parts.length ? parts.join(' · ') : 'nothing';
};

interface Drawn { example: Example; trace: CategoryTrace; spec: any }

/** An example as a chart: its fields, encoding, annotations and rows. */
function exampleChart(example: Example) {
    const fields = [{ id: 'f1', name: example.field }, { id: 'f2', name: 'amount' }];
    const encodingMap: any = { x: { fieldID: 'f1' }, y: { fieldID: 'f2' }, color: { fieldID: 'f1' } };
    const fieldSemantics: any = {
        [example.field]: {
            ...(example.semanticType ? { semanticType: example.semanticType } : {}),
            ...(example.sortOrder ? { sortOrder: example.sortOrder } : {}),
            ...(example.colors ? { colors: example.colors } : {}),
        },
        amount: { semanticType: 'Amount' },
    };
    const rows = example.values.map(value => ({ [example.field]: value, amount: amount(value) }));
    return { fields, encodingMap, fieldSemantics, rows };
}

const tabPins = (tab: Tab) => sessionPins(tab.sections.flatMap(section => section.examples).filter(example => example.colors)
    .map(example => ({ fields: { [example.field]: { semanticType: example.semanticType, colors: example.colors } } })));

/** What the tab's charts that are not deleted give identity colours: the solve's input, as the canvas gathers it. */
function tabUses(tab: Tab, deleted: Set<number>, pins: SessionCategoryColors['pins'], theme: Record<string, any> | undefined): ColorUse[] {
    const session = { assignment: {}, pins };
    return tab.sections.flatMap(section => section.examples).flatMap((example, index) => {
        if (deleted.has(index)) return [];
        const { fields, encodingMap, fieldSemantics, rows } = exampleChart(example);
        const use = chartColorUse(session, encodingMap, fields, rows, fieldSemantics, theme);
        return use ? [use] : [];
    });
}

/** Draw a tab's examples with the session's solved colours, as the canvas does. */
function drawTab(tab: Tab, session: SessionCategoryColors, themeId: string | undefined, theme: Record<string, any> | undefined): Drawn[] {
    return tab.sections.flatMap(section => section.examples).map(example => {
        const { fields, encodingMap, fieldSemantics, rows } = exampleChart(example);
        const trace: CategoryTrace = { values: {} };
        const { colors } = chartCategoryColors(session, encodingMap, fields, rows, fieldSemantics, theme, trace);
        let spec: any = null;
        try {
            spec = assembleVegaChart('Bar Chart', encodingMap, fields as any, rows, {}, 220, 110, false, undefined, 1, undefined, undefined,
                fieldSemantics, undefined, undefined, themeId, colors);
        } catch (error) {
            console.warn('DevColorsPage: chart assembly failed', error);
        }
        return { example, trace, spec };
    });
}

export default function DevColorsPage() {
    const [params, setParams] = useSearchParams();
    const tab = TABS.find(item => item.id === params.get('tab')) ?? TABS[0];
    const [themeId, setThemeId] = useState('none');
    const theme = themeId === 'none' ? undefined : themeId;
    const resolved = useMemo(() => resolvedChartTheme(theme), [theme]);
    // Charts deleted on this page, and the last solve: the next solve's preference, as in a session.
    const [deleted, setDeleted] = useState<Set<number>>(new Set());
    const [previous, setPrevious] = useState<CategoryAssignment>({});
    useEffect(() => { setDeleted(new Set()); setPrevious({}); }, [tab.id]);
    const pins = useMemo(() => tabPins(tab), [tab]);
    const uses = useMemo(() => tabUses(tab, deleted, pins, resolved), [tab, deleted, pins, resolved]);
    const assignment = useMemo(() => solveCategoryColors(uses, previous), [uses, previous]);
    useEffect(() => { if (!sameAssignment(assignment, previous)) setPrevious(assignment); }, [assignment, previous]);
    const scopes = useMemo(() => colorScopes(uses), [uses]);
    const drawn = useMemo(() => drawTab(tab, { assignment, pins }, theme, resolved), [tab, assignment, pins, theme, resolved]);
    // The colours each chart drew, read from its colour scale (for values left to the chart).
    const [shown, setShown] = useState<Record<number, Record<string, string>>>({});
    const [selected, setSelected] = useState<{ index: number; value: string } | null>(null);
    useEffect(() => { setSelected(null); setShown({}); }, [tab.id]);
    const toggleDeleted = (at: number) => setDeleted(current => {
        const next = new Set(current);
        if (next.has(at)) next.delete(at); else next.add(at);
        return next;
    });

    const { palette, surface, roles } = themeCategoryInk(resolved);
    const pool = colorPool(palette, surface);
    const poolBySlot = new Map(pool.map(item => [item.slot, item.color]));
    const counts: Record<string, number> = {};
    drawn.forEach(({ example, trace }, at) => {
        if (deleted.has(at)) return;
        for (const value of example.values) {
            const outcome = flowOutcome(trace, value);
            if (outcome) counts[outcome] = (counts[outcome] ?? 0) + 1;
        }
    });
    const pick = selected && drawn[selected.index];
    const selectedOutcome = pick ? flowOutcome(pick.trace, selected.value) : undefined;
    const selectedColor = pick ? pick.trace.values[selected.value]?.color ?? shown[selected.index]?.[selected.value] : undefined;

    let index = -1;
    return <Box sx={{ display: 'flex', flexDirection: 'column', height: '100vh' }}>
        <DevNav />
        <Box sx={{ display: 'flex', alignItems: 'center', gap: 1, px: 2, py: 1, borderBottom: 1, borderColor: 'divider', flexWrap: 'wrap' }}>
            <Typography sx={{ fontWeight: weight(600), mr: 1 }}>Chart colours</Typography>
            {TABS.map(item => <Chip key={item.id} label={item.label} size="small" color={item.id === tab.id ? 'primary' : 'default'}
                variant={item.id === tab.id ? 'filled' : 'outlined'} onClick={() => setParams({ tab: item.id }, { replace: true })} />)}
            <Box sx={{ flex: 1 }} />
            <TextField select size="small" label="Theme" value={themeId} onChange={event => setThemeId(event.target.value)} sx={{ minWidth: 170 }}>
                {THEMES.map(id => <MenuItem key={id} value={id}>{id === 'none' ? 'none (Vega default)' : id}</MenuItem>)}
            </TextField>
        </Box>
        <Box sx={{ display: 'flex', flex: 1, minHeight: 0 }}>
            <Box sx={{ flex: 1, minWidth: 0, overflowY: 'auto', p: 2, display: 'flex', flexDirection: 'column', gap: 2.5 }}>
                <Typography sx={{ fontSize: 13, color: 'text.secondary', maxWidth: 900 }}>{tab.about}</Typography>
                {tab.sections.map(section => <Box key={section.heading}>
                    <Typography sx={{ fontSize: 13, fontWeight: weight(600) }}>{section.heading}</Typography>
                    <Typography sx={{ ...labelSx, mb: 1 }}>{section.about}</Typography>
                    <Box sx={{ display: 'grid', gridTemplateColumns: 'repeat(auto-fill, minmax(300px, 1fr))', gap: 1.5 }}>
                        {section.examples.map(example => {
                            index += 1;
                            const at = index;
                            const { trace, spec } = drawn[at];
                            const gone = deleted.has(at);
                            return <Box key={at} sx={{ border: 1, borderColor: borderColor.card, borderRadius: '6px', p: 1.25, bgcolor: 'background.paper',
                                display: 'flex', flexDirection: 'column', gap: 0.5, ...(gone ? { opacity: 0.45 } : {}) }}>
                                <Box sx={{ display: 'flex', alignItems: 'baseline', gap: 1 }}>
                                    <Typography sx={{ fontSize: 12, fontWeight: weight(600), flex: 1 }}>{example.title}{gone ? ' (deleted)' : ''}</Typography>
                                    <Box component="button" onClick={() => toggleDeleted(at)} sx={{ all: 'unset', cursor: 'pointer', fontSize: 11, color: 'primary.main' }}>
                                        {gone ? 'Restore' : 'Delete'}
                                    </Box>
                                </Box>
                                {example.note && <Typography sx={labelSx}>{example.note}</Typography>}
                                <Box sx={codeSx}>{example.field} → {authored(example)}</Box>
                                {gone ? <Typography sx={labelSx}>Left out of the solve: other charts keep their colours.</Typography> : <>
                                <DemoChart spec={spec} values={example.values} onColors={colors => setShown(current => ({ ...current, [at]: colors }))} />
                                {trace.skipped && <Typography sx={labelSx}>Left to the chart: {trace.skipped}.</Typography>}</>}
                                {!gone && <Box component="table" sx={{ borderCollapse: 'collapse', fontSize: 12, '& td': { py: 0.25, pr: 1, verticalAlign: 'middle' } }}>
                                    <tbody>
                                        {example.values.map(value => {
                                            const entry = trace.values[value];
                                            const color = entry?.color ?? shown[at]?.[value];
                                            const isSelected = selected?.index === at && selected.value === value;
                                            const reason = entry ? REASONS[entry.reason] : trace.skippedAt === 'chart' ? REASONS.theme : undefined;
                                            return <Box component="tr" key={value} onClick={() => setSelected(isSelected ? null : { index: at, value })}
                                                sx={{ cursor: 'pointer', bgcolor: isSelected ? 'action.selected' : undefined, '&:hover': { bgcolor: isSelected ? 'action.selected' : 'action.hover' } }}>
                                                <td><Swatch color={color} /></td>
                                                <td>{value}</td>
                                                <td>{reason && <Tooltip title={reason.about} disableInteractive>
                                                    <Chip size="small" variant="outlined" label={reason.label} sx={{ height: 18, fontSize: 10.5 }} /></Tooltip>}</td>
                                                <td style={{ color: ink(0.5), fontSize: 11 }}>{entry?.note ?? ''}</td>
                                            </Box>;
                                        })}
                                    </tbody>
                                </Box>}
                            </Box>;
                        })}
                    </Box>
                </Box>)}
            </Box>
            <Box sx={{ width: 440, flexShrink: 0, borderLeft: 1, borderColor: 'divider', overflowY: 'auto', p: 2, display: 'flex', flexDirection: 'column', gap: 2 }}>
                <Box>
                    <Typography sx={{ fontSize: 12, fontWeight: weight(600), mb: 0.5 }}>How a value gets its colour</Typography>
                    <Typography sx={{ ...labelSx, mb: 1 }}>
                        {pick ? <>Path of <b>{selected!.value}</b> in “{pick.example.title}”. Click it again to clear.</>
                            : 'Click a value in any example to light its path. ×n: how many of this tab\'s values end there.'}
                    </Typography>
                    <ColorFlow outcome={selectedOutcome} color={selectedColor} counts={counts} />
                </Box>
                <Box>
                    <Typography sx={{ fontSize: 12, fontWeight: weight(600), mb: 0.5 }}>Role colours ({themeId})</Typography>
                    <Typography sx={{ ...labelSx, mb: 1 }}>What positive, negative and neutral resolve to: the theme's status colours, else its diverging ramp.</Typography>
                    <Box sx={{ display: 'flex', gap: 2, fontSize: 12 }}>
                        {Object.entries(roles).map(([role, color]) => <Box key={role} sx={{ display: 'flex', alignItems: 'center', gap: 0.75 }}>
                            <Swatch color={color} /> {role}
                        </Box>)}
                    </Box>
                </Box>
                <Box>
                    <Typography sx={{ fontSize: 12, fontWeight: weight(600), mb: 0.5 }}>Strong colours ({themeId})</Typography>
                    <Typography sx={{ ...labelSx, mb: 1 }}>The palette slots categories take: {poolBySlot.size} of {palette.length} (greys and colours near the background are skipped).</Typography>
                    <Box sx={{ display: 'flex', gap: 0.5, flexWrap: 'wrap' }}>
                        {palette.map((color, slot) => <Swatch key={slot} color={color} size={16} faded={!poolBySlot.has(slot)}
                            title={`slot ${slot}: ${color}${poolBySlot.has(slot) ? '' : ' (skipped)'}`} />)}
                    </Box>
                </Box>
                <Box>
                    <Typography sx={{ fontSize: 12, fontWeight: weight(600), mb: 0.5 }}>Solved colours</Typography>
                    <Typography sx={{ ...labelSx, mb: 1 }}>
                        Fields are linked when their values overlap (at least half of the smaller set) and their semantic type or name match; linked
                        fields share colours. Each value's colour is its rank among the strong colours.
                    </Typography>
                    {scopes.length === 0 && <Typography sx={labelSx}>No charts give identity colours.</Typography>}
                    {scopes.map(scope => {
                        const values = new Map<string, number>();
                        for (const member of scope) for (const [value, rank] of Object.entries(assignment[member] ?? {})) values.set(value, rank);
                        return <Box key={scope.join()} sx={{ mb: 1.25 }}>
                            <Typography sx={{ fontSize: 11.5, fontWeight: weight(500) }}>
                                {scope.map(member => { const [name, type] = member.split('|'); return type ? `${name} (${type})` : name; }).join(' · ')}
                            </Typography>
                            <Box sx={{ display: 'flex', gap: 1.25, flexWrap: 'wrap', fontSize: 11.5 }}>
                                {[...values].sort((a, b) => a[1] - b[1] || a[0].localeCompare(b[0])).map(([value, rank]) =>
                                    <Box key={value} sx={{ display: 'flex', alignItems: 'center', gap: 0.5 }}>
                                        <Swatch color={pool[rank]?.color} title={`colour ${rank + 1}`} /> {value}
                                    </Box>)}
                            </Box>
                        </Box>;
                    })}
                </Box>
            </Box>
        </Box>
    </Box>;
}
