// Copyright (c) Microsoft Corporation.
// Licensed under the MIT License.

/** `@df/chart`: Flint charts (as on the DF canvas, interactive, with a focus the app sets), raw Vega-Lite, and sparklines. */

import React, { useCallback, useEffect, useId, useMemo, useRef, useState } from 'react';
import Box from '@mui/material/Box';
import { useTheme } from '@mui/material/styles';
import {
    FlintChart as FlintChartView,
    type ChartChange, type ChartUpdate, type FlintChartFit, type FlintChartHandle,
} from 'flint-chart/react';
import type { ChartAssemblyInput } from 'flint-chart';
import { resolveThemeSpec } from 'flint-chart';
import { resolveColumnSorts } from '../../chartSort';
import { choroplethRegion, keepUnmatchedRegions } from '../../chartMaps';
import {
    CHART_COLOR_CHANNELS, STRONG_COLORS, colorUse, contextUses, fieldKey, schemeRampStops, sessionValueColors, solveCategoryColors, themeCategoryInk,
    type CategoryAnnotation, type CategoryAssignment, type CategoryTrace, type ColorUse, type SessionCategoryColors,
} from '../../categoryColors';

import { appConfig, bridge, errorMessage, reportError, type Row } from './bridge';
import { clausesWhere, othersThan, setSourceClauses, useClauses, type Clause } from './selection';
import { optionalModule } from './optional/register';
import { useQuery, useSql, type QueryResult } from './data';
import { resolveAppTheme, usePageChartTheme, type AppTheme } from './appTheme';
import { boardChartTheme, useSize } from './board';
import { ErrorState, FILL_SX, QueryView, useStable } from './states';

type Encoding = string | { field: string; type?: string; aggregate?: string; sortOrder?: string; sortBy?: string; scheme?: string;
    /** A colour channel's extent, shared by charts that should read on one scale. */
    domain?: [number, number];
    /** Colours for a categorical colour channel's values, over the ones the session gave them. */
    colors?: Record<string, string> };

/**
 * A chart takes the width its column gives it and never asks for more: its content does not count toward
 * the layout's sizing (so a wide drawing cannot widen a grid `fr` column or a flex item and squeeze its
 * neighbours), and whatever is wider still is clipped rather than pushing the page sideways.
 */
export const FIT_WIDTH_SX = { width: '100%', minWidth: 0, maxWidth: '100%', contain: 'inline-size', overflowX: 'clip' } as const;

/** The default chart height, and the least a `height="fill"` chart takes when its container gives it less. */
const DEFAULT_HEIGHT = 260;
const FILL_MIN_HEIGHT = 160;
const fixedHeight = (height: ChartHeight | undefined) => (typeof height === 'number' ? height : DEFAULT_HEIGHT);

/** A chart's height: pixels, or 'fill' to take the height its container gives it. */
export type ChartHeight = number | 'fill';


const useWidth = (ref: React.RefObject<HTMLElement | null>) => useSize(ref).width;

const CSS_RGB = /^rgba?\(\s*([\d.]+)[,\s]+([\d.]+)[,\s]+([\d.]+)(?:\s*[,/]\s*([\d.]+)(%?))?\s*\)$/;
const CSS_SRGB = /^color\(srgb\s+([\d.]+)\s+([\d.]+)\s+([\d.]+)(?:\s*\/\s*([\d.]+)(%?))?\s*\)$/;

/** A computed CSS background as [r, g, b, alpha] (0–255, 0–1), or null when it is not a plain color. */
function cssColor(value: string): [number, number, number, number] | null {
    const rgb = CSS_RGB.exec(value.trim());
    const srgb = rgb ? null : CSS_SRGB.exec(value.trim());
    const match = rgb ?? srgb;
    if (!match) return null;
    const scale = srgb ? 255 : 1;
    const alpha = match[4] === undefined ? 1 : Number(match[4]) / (match[5] ? 100 : 1);
    return [Number(match[1]) * scale, Number(match[2]) * scale, Number(match[3]) * scale, alpha];
}

/**
 * The color a chart sits on: its ancestors' backgrounds, translucent ones (a tinted card) blended over
 * what is behind them, as hex. Flint draws a theme that defers to its host on this surface.
 */
export function surfaceBehind(element: Element | null): string {
    const layers: [number, number, number, number][] = [];
    for (let node = element; node; node = node.parentElement) {
        const color = cssColor(getComputedStyle(node).backgroundColor);
        if (!color || color[3] <= 0) continue;
        layers.push(color);
        if (color[3] >= 1) break;
    }
    let [r, g, b] = [255, 255, 255];
    for (const [lr, lg, lb, alpha] of layers.reverse()) {
        [r, g, b] = [lr * alpha + r * (1 - alpha), lg * alpha + g * (1 - alpha), lb * alpha + b * (1 - alpha)];
    }
    return '#' + [r, g, b].map(channel => Math.round(Math.max(0, Math.min(255, channel))).toString(16).padStart(2, '0')).join('');
}

/** The surface behind an element, read once it is laid out. */
function useSurface(ref: React.RefObject<HTMLElement | null>, ready: boolean) {
    const [surface, setSurface] = useState<string | undefined>(undefined);
    useEffect(() => {
        if (ready && ref.current) setSurface(surfaceBehind(ref.current));
    }, [ref, ready]);
    return surface;
}

/**
 * Flint's map basemaps load from the web (vega.github.io, jsDelivr, Flint's site), which the sandbox
 * blocks; `@df/geo/basemaps` vendors the same boundaries, by file name.
 */
const BASEMAP_URL = /\/(world-110m|us-10m|states-10m|counties-albers-10m|world-bank-coarse|world-bank-medium)\.json$/;

const basemapOf = (url: string): unknown => {
    const match = BASEMAP_URL.exec(url);
    if (!match) return undefined;
    const basemaps = optionalModule('@df/geo/basemaps') as Record<string, unknown> | undefined;
    if (!basemaps) throw new Error('Map boundaries did not load in this app. Reload the app to try again.');
    return basemaps[match[1]];
};

/**
 * Charts Flint mounts load their basemap through Vega's loader, which calls `fetch`: answer those
 * requests from `@df/geo`, so maps draw offline like the static ones (`resolveBasemaps`).
 */
function serveBasemapsOffline() {
    const host = globalThis as typeof globalThis & { __dfBasemapFetch?: boolean };
    if (typeof host.fetch !== 'function' || host.__dfBasemapFetch || typeof Response === 'undefined') return;
    const network = host.fetch.bind(host);
    host.fetch = (input: RequestInfo | URL, init?: RequestInit) => {
        const url = typeof input === 'string' ? input : input instanceof URL ? input.href : input.url;
        if (!BASEMAP_URL.test(url)) return network(input, init);
        try {
            return Promise.resolve(new Response(JSON.stringify(basemapOf(url)), { headers: { 'Content-Type': 'application/json' } }));
        } catch (failure) {
            return Promise.reject(failure);
        }
    };
    host.__dfBasemapFetch = true;
}
serveBasemapsOffline();

/** Replace basemap URLs in a spec with the vendored topologies (Flint joins on the same ids). */
export function resolveBasemaps(spec: unknown): unknown {
    if (Array.isArray(spec)) return spec.map(resolveBasemaps);
    if (!spec || typeof spec !== 'object') return spec;
    const node = spec as Record<string, unknown>;
    const data = node.data as { url?: unknown; format?: unknown } | undefined;
    const resolved = Object.fromEntries(Object.entries(node).map(([key, value]) => [key, key === 'data' ? value : resolveBasemaps(value)]));
    if (typeof data?.url !== 'string' || !BASEMAP_URL.test(data.url)) return resolved;
    const { url, ...rest } = data;
    return { ...resolved, data: { ...rest, values: basemapOf(url as string) } };
}

/** Render a Vega/Vega-Lite spec into a div; finalize the view on change and unmount. */
function useVegaView(ref: React.RefObject<HTMLDivElement | null>, spec: Record<string, unknown> | null) {
    const [error, setError] = useState<string | null>(null);
    useEffect(() => {
        const element = ref.current;
        if (!element || !spec) return;
        let disposed = false;
        let view: { finalize(): void } | undefined;
        setError(null);
        let resolved: Record<string, unknown>;
        try {
            resolved = resolveBasemaps(spec) as Record<string, unknown>;
        } catch (failure) {
            setError(errorMessage(failure));
            reportError(`Chart: ${errorMessage(failure)}`);
            return;
        }
        bridge().chart(element, resolved).then(
            result => { view = result; if (disposed) result.finalize(); },
            failure => {
                if (disposed) return;
                setError(errorMessage(failure));
                reportError(`Chart: ${errorMessage(failure)}`);
            },
        );
        return () => { disposed = true; view?.finalize(); };
    }, [ref, spec]);
    return error;
}

function ChartError({ message, height }: { message: string; height?: number }) {
    return <ErrorState error={message} height={height} label="Chart unavailable" />;
}

export interface VegaChartProps {
    /** A Vega-Lite spec without data, or with `data.values`. */
    spec: Record<string, any>;
    /** Rows to bind as `data.values` (or pass `query`). */
    data?: Row[];
    query?: QueryResult;
    /** The whole drawing's height, axes and legend included: pixels (default 260), or 'fill' as for FlintChart. */
    height?: ChartHeight;
}

/** A raw Vega-Lite chart, themed like DF and sized to its container's width. */
export function VegaChart({ spec, data, query, height = 260 }: VegaChartProps) {
    if (query) return <QueryView query={query} height={fixedHeight(height)} fill={height === 'fill'}>{rows => <VegaChart spec={spec} data={rows} height={height} />}</QueryView>;
    return <VegaChartBody spec={spec} data={data} height={height} />;
}

function VegaChartBody({ spec: specProp, data: dataProp, height }: { spec: Record<string, any>; data?: Row[]; height: ChartHeight }) {
    const box = useRef<HTMLDivElement>(null);
    const ref = useRef<HTMLDivElement>(null);
    const spec = useStable(specProp);
    const data = useStable(dataProp);
    const fill = height === 'fill';
    const size = useSize(box);
    const width = Math.floor(size.width / WIDTH_STEP) * WIDTH_STEP;
    const room = fill ? Math.max(FILL_MIN_HEIGHT, Math.floor(size.height / HEIGHT_STEP) * HEIGHT_STEP) : fixedHeight(height);
    const [fullSpec, setFullSpec] = useState<Record<string, unknown> | null>(null);
    useEffect(() => {
        if (!size.width) return;
        // A single view is fitted whole (axes, labels and legend included) into the box: Vega-Lite's own
        // width and height are the plot's, so the drawing would otherwise run past the box by its labels.
        const composed = ['facet', 'repeat', 'concat', 'hconcat', 'vconcat'].some(key => key in spec);
        setFullSpec({
            ...spec,
            ...(data ? { data: { values: data } } : {}),
            ...(composed ? {} : {
                width: typeof spec.width === 'number' ? Math.min(spec.width, size.width) : spec.width ?? size.width,
                height: typeof spec.height === 'number' ? Math.min(spec.height, room) : spec.height ?? room,
                autosize: spec.autosize ?? { type: 'fit', contains: 'padding' },
            }),
        });
    // eslint-disable-next-line react-hooks/exhaustive-deps
    }, [spec, data, width, room]);
    const error = useVegaView(ref, fullSpec);
    return (
        <Box ref={box} data-vega-chart sx={{
            ...FIT_WIDTH_SX,
            ...(fill ? { ...FILL_SX, display: 'block', contain: 'size', minHeight: FILL_MIN_HEIGHT } : { minHeight: room }),
            // Whatever still does not fit is cut at the box, never drawn over what follows it.
            overflow: 'clip',
        }}>
            {error ? <ChartError message={error} height={room} /> : <Box ref={ref} />}
        </Box>
    );
}

/** The narrowest band per category a discrete x axis is squeezed to before it scrolls instead. */
const MIN_CATEGORY_WIDTH = 14;

/**
 * Fit a compiled chart, legend included, to its card's width. Flint gives a discrete x axis a
 * step per category; fitting it shrinks the steps, unless that would make them too narrow to
 * read (a long axis), which keeps its step and scrolls inside the card. Composite charts keep
 * their own layout.
 */
export function fitChartToWidth(spec: Record<string, any>, width: number, rows: Row[], xField?: string): Record<string, any> {
    if (['facet', 'repeat', 'concat', 'hconcat', 'vconcat'].some(key => key in spec)) return spec;
    const current = spec.width;
    if (current !== undefined && typeof current !== 'number') {
        const stepped = typeof current === 'object' && current !== null && 'step' in current;
        const categories = stepped && xField ? new Set(rows.map(row => row[xField])).size : 0;
        if (!categories || categories * MIN_CATEGORY_WIDTH > width) return spec;
    }
    return { ...spec, width, autosize: { type: 'fit-x', contains: 'padding' } };
}

/** One Flint interaction preset: `{ type: 'click-highlight' }`, with its options, or just the preset name. */
export type ChartInteraction = string | { type: string; id?: string; options?: Record<string, unknown> };

/**
 * A chart in the shape of the session's chart files (`session://charts/<id>`): copy one and change
 * what the app needs, or write one. `config` is Flint's chartProperties.
 */
export interface ChartSpec {
    chart_type: string;
    table?: string;
    title?: string;
    subtitle?: string;
    encodings: Record<string, Encoding>;
    config?: Record<string, unknown>;
    theme?: AppTheme;
}

/**
 * Something the app draws on a chart: a note on one mark (`at` the fields that pick it out, e.g.
 * `{ year: 2020, region: 'West' }`), a line at a value of an axis (`y: 2`, `x: '2020-03'`), or a band
 * between two values (`x: [2008, 2009]`); each with an optional `text`.
 */
export interface ChartAnnotation {
    at?: Record<string, unknown>;
    x?: unknown;
    y?: unknown;
    text?: string;
    /** The line's, band's and text's color (default a quiet gray). */
    color?: string;
    /** Draw a line dashed. */
    dashed?: boolean;
}

export interface FlintChartProps {
    /**
     * A chart on the user's canvas, by id (`session://charts/<id>`): drawn as there (type, fields,
     * title, settings, theme) from its table. Other props change it: `focus`, `select`, `height`, `title`,
     * `encodings` (by channel; `null` drops one), `data`/`query` (other rows, e.g. filtered).
     */
    chart?: string;
    /** A chart written in the chart-file shape ({ chart_type, table, encodings, config, title, theme }); other props change it as for `chart`. */
    spec?: ChartSpec;
    /** A Flint chart type, e.g. "Line Chart", "Bar Chart", "Scatter Plot" (not needed with `chart` or `spec`). */
    chartType?: string;
    /** Channel → field name, or a Flint encoding object ({field, type, aggregate, sortBy, ...}). */
    encodings?: Record<string, Encoding | null>;
    /** The rows to draw; without `data` or `query`, a chart with a `table` reads the table's rows. */
    data?: Row[];
    query?: QueryResult;
    /** Declared table the rows come from; its semantic annotations and display names are used. */
    table?: string;
    /** Extra or overriding semantic types, by field. */
    semanticTypes?: Record<string, string | Record<string, unknown>>;
    /** Axis and legend titles by field, e.g. { metric_value: 'Indexed close' }; '' hides a title. */
    labels?: Record<string, string>;
    /**
     * The chart's own headline, drawn by Flint in the theme's type (the finding, e.g. "Revenue grew 27%"),
     * with `subtitle` (the deck: measure, unit, period), `kicker` (a short line above it), and `source` (the
     * line under it). Use these, or a heading of the app's own above the chart, not both.
     */
    title?: string;
    subtitle?: string;
    kicker?: string;
    source?: string;
    /**
     * Pixels (default 260), or 'fill' to take the height the container gives it (a tile with a set height,
     * a stretched flex item, a sticky graphic box), never less than 160. A fill chart never makes its
     * container taller, so give the container a height.
     */
    height?: ChartHeight;
    chartProperties?: Record<string, unknown>;
    /**
     * A Flint theme preset id (e.g. "economist"), the same themes as the DF canvas, or a Flint theme object
     * (`{ extends: 'economist', … }`). Defaults to the AppTheme's `theme`, then the chart's own.
     */
    theme?: AppTheme;
    /**
     * Let the reader put the focus on part of the chart: `true` to click a mark (a bar, a slice, a line's
     * series, a point; shift-click adds), `'range'` to drag over a period or a range. What they pick goes
     * to `onFocus` (as a focus another chart can take) and `onSelect` (as rows).
     */
    select?: boolean | 'range';
    /** Marks to keep in focus, the rest muted: { region: 'West' }, { model: ['A', 'B'] }, { year: { range: [2010, 2020] } }. */
    focus?: FocusWhere;
    /** A short note on the one mark (or the end of the one line) the focus picks out, in place of its value. */
    note?: string;
    /** Notes on marks, reference lines and bands: `[{ y: 2, text: 'Target' }, { x: [2008, 2009], text: 'Recession' }]`. */
    annotations?: ChartAnnotation[];
    /**
     * Marks to leave out of view, as a focus names them: `{ source: ['Nuclear', 'Solar'] }`. The chart keeps
     * its axes and colors, so a story can reveal series step by step and the chart moves rather than redraws.
     */
    hide?: FocusWhere;
    /**
     * The range the chart frames, by field on its x (or y) axis: `{ date: ['2008-01-01', '2012-12-31'] }`;
     * `null` (or an omitted field) shows everything. The chart moves its view in place, keeping its rows,
     * so a range control can steer it; the reader can also drag over a period on the chart to zoom in
     * (double-click goes back), which `onView` reports in the same shape.
     */
    view?: Record<string, [unknown, unknown] | { range: [unknown, unknown] } | null> | null;
    /** The range the reader zoomed the chart to, as `view` takes it: `{ date: [from, to] }`; null when they go back. */
    onView?: (view: Record<string, [unknown, unknown]> | null) => void;
    /**
     * Rows to keep, as controls hold them (the shapes `queryFilters` takes): `{ category: ['A', 'B'],
     * date: { range: [from, to] }, region: 'West' }`; empty values keep everything. The chart narrows its
     * own rows in place, without loading them again; scales and totals follow.
     */
    filter?: FocusWhere | null;
    /** Advanced: Flint interaction presets. Prefer `select`. */
    interactions?: ChartInteraction[];
    /** Layers the app shows on the chart (emphasis, notes, a viewport), as Flint ChartUpdates; replaced by id. */
    updates?: ChartUpdate[];
    /**
     * What the reader selected, as a focus for other charts: `{region: {in: ['West']}}` for a click,
     * `{year: {range: [2010, 2015]}}` for a drag over a period; null when they clear it. Pass it to other
     * charts' `focus` to link them, or filter rows by it.
     */
    onFocus?: (focus: FocusWhere | null) => void;
    /** The marks the reader selected, as their field values, after each committed change ([] when cleared). */
    onSelect?: (values: Record<string, unknown>[]) => void;
    /** Every change Flint reports: the gesture's phase, interaction, and the chart's state after it. */
    onChange?: (change: ChartChange) => void;
    /** How the chart meets its card: 'relayout' (default) lays it out for the card's width. */
    fit?: FlintChartFit;
    /**
     * How the chart takes part in the app's selection (design-docs/81). By default it follows it: what the
     * reader chose in filter controls and in linked charts narrows its rows, in place when that is exact,
     * else by querying again. `true` also makes the reader's pick (with `select`) part of the selection, so
     * every other view follows it while this chart highlights it; the chart must read its rows itself
     * (`table` or `sql`). `false` leaves the chart out.
     */
    link?: boolean;
    /**
     * Read-only SQL (DuckDB) over the declared tables for the chart's rows, run by the chart itself, so it
     * follows the app's selection except its own pick: `sql="SELECT state, sum(damage) AS damage FROM storms
     * GROUP BY 1"`. `?` placeholders take `params`.
     */
    sql?: string;
    params?: unknown[];
}

/** The props of a chart drawn: a referenced or written chart, with the app's props over it. */
type ResolvedChartProps = Omit<FlintChartProps, 'encodings'> & {
    chartType: string;
    encodings: Record<string, Encoding>;
    /** Fields of the app's selection this chart does not follow (its tables lack them), said on the chart. */
    notLinked?: string[];
};

/**
 * Resolve `chart` (a session chart by id) or `spec` (a chart file) under the app's own props. The
 * theme is the chart's own prop, then the AppTheme's, then the referenced chart's. Returns an error message
 * when the chart cannot be drawn.
 */
export function resolveChartProps(given: FlintChartProps, pageTheme?: AppTheme,
    sessionCharts: Record<string, ChartSpec> | undefined = appConfig().charts): ResolvedChartProps | string {
    let base: ChartSpec | undefined = given.spec;
    if (given.chart !== undefined) {
        base = sessionCharts?.[given.chart];
        if (!base) {
            const ids = Object.keys(sessionCharts ?? {});
            return `No chart "${given.chart}" in this session${ids.length ? `; its charts are ${ids.slice(0, 12).map(id => `"${id}"`).join(', ')}` : ''}.`;
        }
    }
    const encodings = Object.fromEntries(Object.entries({ ...base?.encodings, ...given.encodings })
        .filter((entry): entry is [string, Encoding] => entry[1] !== null && entry[1] !== undefined));
    const chartType = given.chartType ?? base?.chart_type;
    if (!chartType) return 'FlintChart needs a chartType and encodings, a `spec`, or a session `chart` id.';
    if (!base) return { ...given, chartType, encodings, ...(given.theme === undefined && pageTheme ? { theme: pageTheme } : {}) };
    const chartProperties = base.config || given.chartProperties ? { ...base.config, ...given.chartProperties } : undefined;
    return {
        ...given,
        chartType,
        encodings,
        table: given.table ?? base.table,
        title: given.title !== undefined ? given.title : base.title,
        subtitle: given.subtitle !== undefined ? given.subtitle : base.subtitle,
        chartProperties,
        theme: given.theme ?? pageTheme ?? base.theme,
    };
}

/**
 * A chart's error, as the app's author needs it: which chart (its title or type and encodings), the message,
 * and, for a failure inside the chart engine, how to find what triggers it.
 */
export function chartErrorMessage(props: Pick<ResolvedChartProps, 'chartType' | 'encodings' | 'title'>, failure: string): string {
    const channels = Object.entries(props.encodings ?? {}).map(([channel, encoding]) => {
        if (typeof encoding === 'string') return `${channel}: ${encoding}`;
        const extra = [encoding?.aggregate && `${encoding.aggregate}`, encoding?.sortBy && `sortBy ${encoding.sortBy}`].filter(Boolean).join(', ');
        return `${channel}: ${encoding?.field}${extra ? ` (${extra})` : ''}`;
    }).join(', ');
    const name = props.title ? `"${props.title}" (${props.chartType}; ${channels})` : `${props.chartType} (${channels})`;
    const internal = /cannot (read|destructure)|undefined|is not a function|of null/i.test(failure);
    return `FlintChart ${name}: ${failure}`
        + (internal ? ' — this failed inside the chart engine: change this chart\'s props one at a time (sortBy, aggregate, select, chartProperties, a facet) to find the one that triggers it; keep FlintChart.' : '');
}

/** A chart compiled by Flint from semantic encodings, matching the DF canvas; interactive, with a focus the app sets. */
export function FlintChart(given: FlintChartProps) {
    const pageTheme = usePageChartTheme();
    const accent = useTheme().palette.primary.main;
    const board = useMemo(() => boardChartTheme(accent), [accent]);
    const source = useId();
    const clauses = useClauses();
    const resolved = resolveChartProps(given, pageTheme, appConfig().charts);
    // A chart that links its pick reads its own rows: rows from the app's hooks would follow its own pick too.
    const readsOwnRows = typeof resolved !== 'string' && !resolved.query
        && (resolved.sql !== undefined || (!resolved.data && !!resolved.table));
    const linksPick = given.link === true && !!given.select;
    const publishes = linksPick && readsOwnRows;
    useEffect(() => {
        if (linksPick && !readsOwnRows && typeof resolved !== 'string') {
            reportError(chartErrorMessage(resolved, '`link` makes the reader\'s pick part of the app\'s selection, so the chart must '
                + 'read its rows itself: give it `table` (and its encodings) or `sql` instead of `data`/`query`.'));
        }
    // eslint-disable-next-line react-hooks/exhaustive-deps
    }, [linksPick, readsOwnRows]);
    // A linked chart that goes away takes its pick with it.
    useEffect(() => (publishes ? () => setSourceClauses(source, null) : undefined), [publishes, source]);
    if (typeof resolved === 'string') return <ChartSpecError message={resolved} height={fixedHeight(given.height)} />;
    // A chart no theme reaches (the app's, the page's, its session chart's) takes the board's look.
    const themed = resolved.theme === undefined ? { ...resolved, theme: board } : resolved;
    const own = publishes ? clauses.filter(clause => clause.source === source) : [];
    const props: ResolvedChartProps = publishes ? {
        ...themed,
        onFocus: focus => { setSourceClauses(source, focus); given.onFocus?.(focus); },
        // Its own pick is its focus, so it stays marked as the rows change and goes when the pick is cleared elsewhere.
        ...(given.focus === undefined ? { focus: own.length ? clausesWhere(own) : {} } : {}),
    } : themed;
    const others = given.link === false ? undefined : othersThan(clauses, source);
    const Body = props.chartType === 'Choropleth' ? StaticChoropleth : FlintChartBody;
    const height = fixedHeight(props.height);
    const fill = props.height === 'fill';
    if (props.sql !== undefined) return <SqlChart {...props} body={Body} clauses={others} />;
    if (props.query) {
        // The app's hooks follow the selection themselves; the chart says which fields they could not.
        const notLinked = unlinkedOf(props.query.unlinked, others);
        return <QueryView query={props.query} height={height} fill={fill}>{rows => <Body {...props} data={rows} notLinked={notLinked} />}</QueryView>;
    }
    if (!props.data && props.table) return <TableChart {...props} body={Body} clauses={others} />;
    if (!others) return <Body {...props} />;
    // Rows the app computed: the clauses on fields they carry narrow them in place.
    const rows = props.data ?? [];
    const carried = inPlaceClauses(others, field => rows.some(row => row && field in row));
    return <Body {...props} filter={linkedFilter(props.filter, carried)}
        notLinked={rows.length ? [...new Set(others.filter(clause => !carried.includes(clause)).map(clause => clause.field))] : []} />;
}

/** The fields of the clauses a view follows that its query's tables do not have. */
const unlinkedOf = (unlinked: readonly string[] | undefined, clauses: readonly Clause[] | undefined) =>
    (clauses?.length && unlinked?.length ? unlinked.filter(field => clauses.some(clause => clause.field === field)) : []);

/**
 * The clauses a chart can take in place: on fields `carries` says its rows hold, one clause per field (a field
 * two sources narrow is left to the query, which applies both).
 */
function inPlaceClauses(clauses: readonly Clause[], carries: (field: string) => boolean): Clause[] {
    const counts = new Map<string, number>();
    for (const clause of clauses) counts.set(clause.field, (counts.get(clause.field) ?? 0) + 1);
    return clauses.filter(clause => counts.get(clause.field) === 1 && carries(clause.field));
}

/** A chart's `filter` with the clauses it takes in place; the app's own filter wins on a field both name. */
const linkedFilter = (filter: FocusWhere | null | undefined, clauses: readonly Clause[]): FocusWhere | null =>
    (clauses.length ? { ...clausesWhere(clauses), ...filter } : filter ?? null);

function ChartSpecError({ message, height }: { message: string; height: number }) {
    useEffect(() => reportError(`FlintChart: ${message}`), [message]);
    return <ChartError message={message} height={height} />;
}

/** The columns a chart draws, so a chart that reads its own table asks for just those. */
const chartColumns = (encodings: Record<string, Encoding>) => [...new Set(Object.values(encodings)
    .map(fieldOfEncoding).filter((field): field is string => !!field))];

type LinkedChartProps = ResolvedChartProps & {
    body: React.ComponentType<ResolvedChartProps>;
    /** The selection's clauses the chart follows (all but its own pick); undefined when it is not linked. */
    clauses?: readonly Clause[];
};

/**
 * A chart that reads its table itself (a referenced canvas chart, or one with a `table` and no rows). Linked,
 * it takes the clauses on fields it draws in place (its rows are the table's own, so Flint's marks and
 * aggregates over them are exact) and sends the rest with its query; when the rows are cut short, every
 * clause goes to the query.
 */
function TableChart({ body: Body, clauses, ...props }: LinkedChartProps) {
    const columns = chartColumns(props.encodings);
    const drawn = new Set(columns);
    const [whole, setWhole] = useState(false);
    const inPlace = clauses && !whole ? inPlaceClauses(clauses, field => drawn.has(field)) : [];
    const server = clauses?.filter(clause => !inPlace.includes(clause));
    const query = useQuery(props.table, { ...(columns.length ? { columns } : {}), limit: 50000,
        ...(server ? { clauses: server } : { link: false }) });
    useEffect(() => { if (query.truncated && !query.loading && inPlace.length) setWhole(true); }, [query.truncated, query.loading, inPlace.length]);
    const linked = clauses ? { filter: linkedFilter(props.filter, inPlace), notLinked: unlinkedOf(query.unlinked, server) } : {};
    return <QueryView query={query} height={fixedHeight(props.height)} fill={props.height === 'fill'}>{rows => <Body {...props} {...linked} data={rows} />}</QueryView>;
}

/** The output columns each chart SQL lets a filter narrow after the query (the server says; it depends on the SQL alone). */
const filterableBySql = new Map<string, string[]>();

/**
 * A chart that runs its own SQL, so it follows the app's selection except its own pick (design-docs/81).
 * A clause on a field it draws, which its SQL passes through unchanged and does not rank, limit, or look
 * across rows by (the server's `filterable` columns), is a Flint update in place: dropping those marks gives
 * what the query would. The other clauses go with the query; all of them when its rows come back cut.
 */
function SqlChart({ body: Body, clauses, ...props }: LinkedChartProps) {
    const sql = props.sql!;
    const drawn = new Set(chartColumns(props.encodings));
    const [, learned] = useState(0);
    const [cutFor, setCutFor] = useState<string | null>(null);
    const filterable = new Set(filterableBySql.get(sql) ?? []);
    const inPlace = clauses && cutFor !== sql ? inPlaceClauses(clauses, field => drawn.has(field) && filterable.has(field)) : [];
    const server = clauses?.filter(clause => !inPlace.includes(clause));
    const query = useSql(sql, props.params ?? [], server ? { clauses: server } : { link: false });
    useEffect(() => {
        if (query.loading || query.error) return;
        if (JSON.stringify(filterableBySql.get(sql) ?? null) === JSON.stringify(query.filterable)) return;
        filterableBySql.set(sql, query.filterable);
        learned(count => count + 1);
    }, [sql, query.loading, query.error, query.filterable]);
    useEffect(() => { if (query.truncated && !query.loading && inPlace.length) setCutFor(sql); }, [query.truncated, query.loading, inPlace.length, sql]);
    useEffect(() => { if (query.error) reportError(chartErrorMessage(props, `sql: ${query.error}`)); },
    // eslint-disable-next-line react-hooks/exhaustive-deps
    [query.error]);
    const linked = clauses ? { filter: linkedFilter(props.filter, inPlace), notLinked: unlinkedOf(query.unlinked, server) } : {};
    return <QueryView query={query} height={fixedHeight(props.height)} fill={props.height === 'fill'}>{rows => <Body {...props} {...linked} data={rows} />}</QueryView>;
}

/** Field → a value, a list of values, or `{ range: [from, to] }`. */
export type FocusWhere = Record<string, unknown>;
type FocusPart = { in: unknown[] } | { range: [unknown, unknown] };


/** A focus or filter value that names nothing: `''`, `null`, `[]`, `{in: []}`, or a range with both ends open, as controls hold "all". */
const isEmptyWhereValue = (value: unknown): boolean => {
    if (value === null || value === undefined || value === '') return true;
    if (Array.isArray(value)) return value.length === 0;
    if (typeof value === 'object') {
        const { in: listed, range } = value as { in?: unknown; range?: unknown };
        if (Array.isArray(listed)) return listed.length === 0;
        if ('range' in (value as object)) return !Array.isArray(range) || range.every(end => end === null || end === undefined || end === '');
    }
    return false;
};

/** The fields of a focus or filter that name something. */
const activeWhere = (where: FocusWhere | null | undefined): FocusWhere =>
    Object.fromEntries(Object.entries(where ?? {}).filter(([, value]) => !isEmptyWhereValue(value)));

const focusPart = (value: unknown): FocusPart => Array.isArray(value) ? { in: value }
    : value && typeof value === 'object' && Array.isArray((value as { range?: unknown }).range)
        ? { range: (value as { range: [unknown, unknown] }).range }
        : value && typeof value === 'object' && Array.isArray((value as { in?: unknown }).in) ? { in: (value as { in: unknown[] }).in }
            : { in: [value] };

/** The interaction preset `select` stands for on each kind of chart. */
export function selectPreset(chartType: string, encodings: Record<string, Encoding>, select: boolean | 'range' | undefined): string | undefined {
    if (!select) return undefined;
    const type = chartType.toLowerCase();
    const series = !!(encodings.color || encodings.detail);
    const linear = /line|area|bump|slope|sparkline/.test(type);
    const scatter = /scatter|bubble/.test(type);
    if (select === 'range') return scatter ? 'select' : linear ? 'brush-x' : 'click-highlight';
    if (linear) return series ? 'click-group-focus' : 'click-highlight';
    return 'click-highlight';
}

const fieldOfEncoding = (encoding: Encoding | undefined) => typeof encoding === 'string' ? encoding : encoding?.field;
const isNumber = (value: unknown) => typeof value === 'number' && Number.isFinite(value);
const showNumber = (value: unknown) => isNumber(value)
    ? (value as number).toLocaleString(undefined, { maximumFractionDigits: Math.abs(value as number) >= 100 ? 0 : 1 }) : String(value);

/**
 * The layers that show a focus on a chart: the matching marks emphasized (on the fields the chart's rows
 * carry; the others are not about this chart), and, when the focus picks out one mark or one line, a
 * label with its value.
 */
export function focusLayers(where: FocusWhere | null | undefined, rows: Row[], chartType: string,
    encodings: Record<string, Encoding>, note?: string, inks: NoteInks = NOTE_INKS): ChartUpdate[] {
    const carried = Object.entries(activeWhere(where)).filter(([field]) => rows.some(row => row && field in row));
    if (!carried.length) return [];
    const parts = Object.fromEntries(carried.map(([field, value]) => [field, focusPart(value)]));
    const layers: ChartUpdate[] = [{
        id: 'df-focus',
        ops: [{ op: 'set-style', targets: [{ select: { where: parts } }], value: { state: 'emphasized' } }],
    } as unknown as ChartUpdate];
    const matching = rows.filter(row => Object.entries(parts).every(([field, part]) => meetsPart(row[field], part)));
    const x = fieldOfEncoding(encodings.x);
    const y = fieldOfEncoding(encodings.y);
    const color = fieldOfEncoding(encodings.color);
    const detail = fieldOfEncoding(encodings.detail);
    if (!x || !y || !matching.length) return layers;
    const numericX = rows.every(row => isNumber(row[x]));
    const numericY = rows.every(row => isNumber(row[y]));
    const linear = /line|area/i.test(chartType);
    let target: Row | undefined;
    let text: string | undefined;
    if (numericX && numericY && !linear) {
        // A point: name it.
        if (matching.length === 1) {
            target = matching[0];
            text = String(target[detail ?? ''] ?? target[color ?? ''] ?? `${showNumber(target[x])}, ${showNumber(target[y])}`);
        }
    } else if (linear && color) {
        // One line in focus: its last value.
        const series = new Set(matching.map(row => String(row[color])));
        if (series.size === 1) {
            target = matching.reduce((last, row) => (comparable(row[x]) >= comparable(last[x]) ? row : last));
            text = showNumber(target[y]);
        }
    } else if (matching.length === 1) {
        // One bar or point: its value.
        target = matching[0];
        text = showNumber(numericY ? target[y] : target[x]);
    }
    if (!target || text === undefined) return layers;
    // A note the app wrote says more than the value; it stands where the value would.
    if (note) text = note;
    const keyFields = numericX && numericY && !linear
        ? (detail ? [detail] : [x, y])
        : [x, y, color, detail].filter((field): field is string => !!field && !(field === (numericY ? y : x) && !linear) && !(linear && field === y));
    const key = Object.fromEntries(keyFields.map(field => [field, target![field]]));
    layers.push({ id: 'df-focus-label', ops: pointNote(rows, encodings, chartType, key, text, 'df-focus-label', undefined, inks) } as unknown as ChartUpdate);
    return layers;
}

/** The inks notes are written in: `strong` for a note on a mark, `quiet` for lines, bands, and their labels. */
export interface NoteInks { strong: string; quiet: string }

const NOTE_INKS: NoteInks = { strong: '#333333', quiet: '#6b6f76' };

/**
 * The ops that write a note on the one mark `key` picks out. Flint notes a line or an area only at a
 * series' last point; inside the line, the point is marked and the note written above it.
 */
function pointNote(rows: Row[], encodings: Record<string, Encoding>, chartType: string, key: Record<string, unknown>,
    text: string, name: string, color?: string, inks: NoteInks = NOTE_INKS): Record<string, unknown>[] {
    const linear = /line|area/i.test(chartType);
    const x = fieldOfEncoding(encodings.x);
    const y = fieldOfEncoding(encodings.y);
    const series = fieldOfEncoding(encodings.color) ?? fieldOfEncoding(encodings.detail);
    const row = linear && x && y ? rows.find(item => Object.entries(key).every(([field, value]) => String(item?.[field]) === String(value))) : undefined;
    const last = row && rows.filter(item => !series || item[series] === row[series]).every(item => comparable(item[x!]) <= comparable(row[x!]));
    if (!row || last) {
        // On a line, the note marks the row's own point rather than the segment that starts there.
        return [{ op: 'set-annotation', target: { select: { key } }, value: { text, ...(linear ? { anchor: 'point' } : {}) } }];
    }
    const ink = color ?? inks.strong;
    const at = { x: row[x!], y: row[y!] };
    return [
        { op: 'set-overlay', name: `${name}-point`, value: { mark: 'point', role: 'annotation', data: { values: [at] },
            encodings: { x: { field: 'x' }, y: { field: 'y' } }, style: { fill: ink, pointRadius: 3.5 } } },
        ...(text ? [{ op: 'set-overlay', name: `${name}-text`, value: { mark: 'text', role: 'annotation', data: { values: [{ ...at, text }] },
            encodings: { x: { field: 'x' }, y: { field: 'y' }, text: { field: 'text' } }, style: { fill: ink, fontSize: 11, fontWeight: 'bold', dy: -10 } } }] : []),
    ];
}

/** An axis's ends in the chart's rows: the lowest and highest value, or the first and last category. */
function axisEnds(rows: Row[], field: string | undefined): [unknown, unknown] | null {
    if (!field) return null;
    const values = rows.map(row => row?.[field]).filter(value => value !== undefined && value !== null);
    if (!values.length) return null;
    if (values.every(value => Number.isFinite(comparable(value)))) {
        return [values.reduce((a, b) => (comparable(b) < comparable(a) ? b : a)), values.reduce((a, b) => (comparable(b) > comparable(a) ? b : a))];
    }
    return [values[0], values[values.length - 1]];
}

/** Whether an axis's values are numbers or dates (a continuous axis), not categories. */
const numericAxis = (rows: Row[], field: string | undefined) => !!field
    && rows.some(row => row?.[field] !== undefined && row?.[field] !== null)
    && rows.every(row => row?.[field] === undefined || row?.[field] === null || Number.isFinite(comparable(row[field])));

/**
 * The layers that draw the app's annotations: Flint notes on marks, and overlays (projected through the
 * chart's own scales) for lines and bands, with their text at the plot's far end or top.
 */
export function annotationLayers(annotations: ChartAnnotation[] | undefined, rows: Row[], encodings: Record<string, Encoding>,
    chartType = '', inks: NoteInks = NOTE_INKS): ChartUpdate[] {
    if (!annotations?.length) return [];
    const xEnds = axisEnds(rows, fieldOfEncoding(encodings.x));
    const yEnds = axisEnds(rows, fieldOfEncoding(encodings.y));
    // Each annotation is its own update: Flint skips an update whose target matches nothing, and one
    // note that misses must not take the others with it.
    const layers: ChartUpdate[] = [];
    annotations.forEach((annotation, index) => {
        const name = `df-annotation-${index}`;
        const ops: Record<string, unknown>[] = [];
        const done = () => { if (ops.length) layers.push({ id: name, ops } as unknown as ChartUpdate); };
        const ink = annotation.color ?? inks.quiet;
        const text = (row: Record<string, unknown>, style: Record<string, unknown>) => annotation.text ? [{
            op: 'set-overlay', name: `${name}-text`, value: {
                mark: 'text', role: 'annotation', data: { values: [{ ...row, text: annotation.text }] },
                encodings: { x: { field: 'x' }, y: { field: 'y' }, text: { field: 'text' } },
                style: { fill: ink, fontSize: 11, ...style },
            },
        }] : [];
        if (annotation.at) {
            ops.push(...pointNote(rows, encodings, chartType, annotation.at, annotation.text ?? '', name, annotation.color, inks));
            done();
            return;
        }
        const axis = annotation.x !== undefined ? 'x' : annotation.y !== undefined ? 'y' : null;
        if (!axis) return;
        const value = axis === 'x' ? annotation.x : annotation.y;
        const band = Array.isArray(value) && value.length === 2;
        const [from, to] = band ? value as [unknown, unknown] : [value, value];
        const other = axis === 'x' ? yEnds : xEnds;
        ops.push({
            op: 'set-overlay', name, value: band
                ? { mark: 'rect', role: 'annotation', data: { values: [{ [axis]: from, [`${axis}2`]: to }] },
                    encodings: { [axis]: { field: axis }, [`${axis}2`]: { field: `${axis}2` } }, style: { fill: ink, fillOpacity: 0.12 } }
                : { mark: 'rule', role: 'annotation', data: { values: [{ [axis]: from }] }, encodings: { [axis]: { field: axis } },
                    style: { stroke: ink, strokeWidth: 1, ...(annotation.dashed ? { strokeDash: [4, 3] } : {}) } },
        });
        if (!other) { done(); return; }
        // A line or band across x is labelled at the top, beside its start; one across y at the far end, above
        // it, or below it over bars, where Flint prints the values above the bars' ends.
        const overBars = axis === 'y' && !numericAxis(rows, fieldOfEncoding(encodings.x));
        ops.push(...(axis === 'x'
            ? text({ x: from, y: other[1] }, { textAlign: 'start', dx: 4, dy: 4 })
            : text({ x: other[1], y: band ? to : from }, { textAlign: 'end', dy: band || overBars ? 12 : -4 })));
        done();
    });
    return layers;
}

/** The layer that hides the marks `hide` names (on the fields the chart's rows carry). */
export function hideLayers(hide: FocusWhere | null | undefined, rows: Row[]): ChartUpdate[] {
    const carried = Object.entries(activeWhere(hide)).filter(([field]) => rows.some(row => row && field in row));
    if (!carried.length) return [];
    const where = Object.fromEntries(carried.map(([field, value]) => [field, focusPart(value)]));
    return [{ id: 'df-hide', ops: [{ op: 'set-style', targets: [{ select: { where } }], value: { visible: false } }] } as unknown as ChartUpdate];
}

type ViewProp = FlintChartProps['view'];
const viewRange = (value: unknown): [unknown, unknown] | null => {
    const range = Array.isArray(value) ? value : (value as { range?: unknown } | null)?.range;
    return Array.isArray(range) && range.length === 2 && (range[0] != null || range[1] != null) ? range as [unknown, unknown] : null;
};

/** The axes a `view` frames: each field the chart draws on x or y, with its range (open ends at the data's extent). */
function viewAxes(view: ViewProp, rows: Row[], encodings: Record<string, Encoding>): { x?: [unknown, unknown]; y?: [unknown, unknown] } {
    const axes: { x?: [unknown, unknown]; y?: [unknown, unknown] } = {};
    for (const [field, value] of Object.entries(view ?? {})) {
        const range = viewRange(value);
        const axis = field === fieldOfEncoding(encodings.x) ? 'x' : field === fieldOfEncoding(encodings.y) ? 'y' : null;
        if (!range || !axis) continue;
        const present = rows.map(row => row[field]).filter(item => item !== null && item !== undefined);
        const low = range[0] ?? present.reduce((a, b) => (comparable(b) < comparable(a) ? b : a), present[0]);
        const high = range[1] ?? present.reduce((a, b) => (comparable(b) > comparable(a) ? b : a), present[0]);
        axes[axis] = [low, high];
    }
    return axes;
}

/** The layer that frames a `view`: the chart's viewport on those axes. */
/** Small multiples (a `column`, `row`, or `facet` channel) cannot move their viewport; a view narrows their rows. */
export const isFaceted = (encodings: Record<string, Encoding | null | undefined>) => !!(encodings.column || encodings.row || encodings.facet);

export function viewLayers(view: ViewProp, rows: Row[], encodings: Record<string, Encoding>): ChartUpdate[] {
    if (isFaceted(encodings)) return [];
    const axes = viewAxes(view, rows, encodings);
    const names = (Object.keys(axes) as ('x' | 'y')[]).sort();
    if (!names.length) return [];
    return [{ id: 'df-view', ops: [{ op: 'set-viewport', axes: names.join('') as 'x' | 'y' | 'xy', value: axes }] } as unknown as ChartUpdate];
}

/** The axes a chart that takes a `view` can be framed on: those its view names, else x. */
const viewAxisNames = (view: ViewProp, encodings: Record<string, Encoding>) => {
    const names = Object.keys(view ?? {}).map(field => (field === fieldOfEncoding(encodings.y) ? 'y' : field === fieldOfEncoding(encodings.x) ? 'x' : null))
        .filter((axis): axis is 'x' | 'y' => !!axis);
    return names.includes('x') && names.includes('y') ? 'xy' : names.includes('y') ? 'y' : 'x';
};

/** A viewport end the reader zoomed to, written the way the rows write the field (a Date back to "2014-03", 2014, …). */
export function inFieldTerms(value: unknown, sample: unknown): unknown {
    const date = value instanceof Date ? value
        : typeof value === 'string' && /^\d{4}-\d{2}-\d{2}T/.test(value) && !(typeof sample === 'string' && sample.includes('T')) ? new Date(value) : null;
    if (!date) return typeof sample === 'number' && typeof value === 'number' && Number.isInteger(sample) ? Math.round(value) : value;
    if (typeof sample === 'number') return sample >= 1000 && sample <= 3000 ? date.getUTCFullYear() : date.getTime();
    if (typeof sample === 'string') {
        const iso = date.toISOString();
        if (/^\d{4}$/.test(sample)) return iso.slice(0, 4);
        if (/^\d{4}-\d{2}$/.test(sample)) return iso.slice(0, 7);
        if (/^\d{4}-\d{2}-\d{2}$/.test(sample)) return iso.slice(0, 10);
        return iso;
    }
    return date;
}

/**
 * The marks a reader selected, in the terms of the app's own rows: a time axis hands back its instants (a Year of 2004
 * as the epoch milliseconds of 2004-01-01), which become the field's own values again (2004), when they land
 * exactly on one the rows hold. A value the rows already hold is kept as it is, so measures and categories never change.
 */
export function selectedInFieldTerms(values: Record<string, unknown>[], rows: Row[]): Record<string, unknown>[] {
    const own = new Map<string, { known: Set<string>; sample: unknown }>();
    const fieldOf = (field: string) => {
        let entry = own.get(field);
        if (!entry) {
            const present = rows.map(row => row?.[field]).filter(value => value !== null && value !== undefined);
            entry = { known: new Set(present.map(String)), sample: present[0] };
            own.set(field, entry);
        }
        return entry;
    };
    return values.map(value => Object.fromEntries(Object.entries(value ?? {}).map(([field, item]) => {
        const { known, sample } = fieldOf(field);
        if (item === null || item === undefined || sample === undefined || known.has(String(item))) return [field, item];
        // Read as an instant, the value must land on one the rows hold (1970 is instant 0): anything else is kept.
        const instant = item instanceof Date ? item : typeof item === 'number' ? new Date(item) : null;
        const own = instant && !Number.isNaN(instant.getTime()) ? inFieldTerms(instant, sample) : undefined;
        return [field, own !== undefined && known.has(String(own)) ? own : item];
    })));
}

/** The view a reader's zoom stands for, by the fields on the axes it moved. */
function viewOfViewport(viewport: { x?: unknown; y?: unknown } | undefined, rows: Row[], encodings: Record<string, Encoding>):
    Record<string, [unknown, unknown]> | null {
    const out: Record<string, [unknown, unknown]> = {};
    for (const axis of ['x', 'y'] as const) {
        const coordinate = viewport?.[axis] as { kind?: string; start?: unknown; end?: unknown } | undefined;
        const field = fieldOfEncoding(encodings[axis]);
        if (!field || coordinate?.kind !== 'interval') continue;
        const present = rows.map(row => row[field]).filter(value => value !== null && value !== undefined);
        const start = inFieldTerms(coordinate.start, present[0]);
        const end = inFieldTerms(coordinate.end, present[0]);
        // A view over everything is no view: the reader went back to the whole chart.
        const values = present.map(comparable);
        const whole = values.length && comparable(start) <= Math.min(...values.slice(0, 50000)) && comparable(end) >= Math.max(...values.slice(0, 50000));
        if (!whole) out[field] = [start, end];
    }
    return Object.keys(out).length ? out : null;
}

/** Whether a row passes the filters (a range may leave an end open). */
const passes = (row: Row, parts: Record<string, FocusPart>) => Object.entries(parts).every(([field, part]) => {
    if ('in' in part) return part.in.some(item => String(item) === String(row[field]));
    const at = comparable(row[field]);
    const [low, high] = part.range;
    return !Number.isNaN(at) && (low == null || at >= comparable(low)) && (high == null || at <= comparable(high));
});

/** A `filter` as Flint's filter-controls take it: each field the rows carry, empty values left out. */
export function chartFilters(filter: FocusWhere | null | undefined, rows: Row[]): Record<string, FocusPart> {
    const out: Record<string, FocusPart> = {};
    for (const [field, value] of Object.entries(filter ?? {})) {
        if (!rows.some(row => row && field in row)) continue;
        if (value === null || value === undefined || value === '') continue;
        if (Array.isArray(value)) {
            if (value.length) out[field] = { in: value };
            continue;
        }
        const range = viewRange(value);
        if (value && typeof value === 'object' && 'range' in (value as object)) {
            if (range) out[field] = { range };
            continue;
        }
        const listed = (value as { in?: unknown[] })?.in;
        if (Array.isArray(listed)) {
            if (listed.length) out[field] = { in: listed };
            continue;
        }
        out[field] = { in: [value] };
    }
    return out;
}

const isDateText = (value: unknown) => typeof value === 'string' && value.trim() !== '' && isNaN(Number(value)) && !isNaN(Date.parse(value));
const isDateLike = (value: unknown) => value instanceof Date || isDateText(value);
const isYearOrDate = (text: string) => /^\d{4}$/.test(text) || isDateText(text);

/**
 * A value the rows hold that `value` was probably meant to name, though it is written differently: another
 * case or spacing ("west" for "West"), another number format, or a date at another precision (2020 for
 * "2020-03-01", "2020-03-01T00:00:00" for "2020-03-01"). Undefined when nothing comes close.
 */
export function nearMissValue(value: unknown, present: readonly unknown[]): unknown {
    if (value === null || value === undefined || value === '') return undefined;
    const text = String(value);
    const loose = text.trim().toLowerCase();
    const number = typeof value === 'boolean' ? NaN : Number(value);
    for (const item of present) {
        if (item === null || item === undefined || item === '') continue;
        const other = String(item);
        if (other === text) continue;
        if (other.trim().toLowerCase() === loose) return item;
        if (Number.isFinite(number) && typeof item !== 'boolean' && Number(item) === number) return item;
        if (isYearOrDate(text) && isYearOrDate(other) && (text.startsWith(other) || other.startsWith(text))) return item;
    }
    return undefined;
}

const quoted = (value: unknown) => (typeof value === 'string' ? `"${value}"` : String(value));
const fieldList = (fields: string[]) => fields.map(field => `"${field}"`).join(', ');

/**
 * Why a chart's `focus`, `filter`, or `hide` has no effect, which the chart otherwise shows without a
 * word: it names fields the chart's rows do not have (a focus or hide only when it names none of them, as
 * one focus is shared by charts of different fields; a filter for each), a value no row holds but one is
 * written like it ("west" for "West", 2020 for "2020-03-01"), or a range that cannot be compared with the
 * field's values (years against dates). A value no row holds and none resembles is data, not a mistake.
 */
export function linkProblems(prop: 'focus' | 'filter' | 'hide', where: FocusWhere | null | undefined, rows: Row[]): string[] {
    const active = activeWhere(where);
    const fields = Object.keys(active);
    if (!fields.length || !rows.length) return [];
    const sample = rows.slice(0, 5000);
    const carried = fields.filter(field => sample.some(row => row && field in row));
    const missing = fields.filter(field => !carried.includes(field));
    const problems: string[] = [];
    if (missing.length && (prop === 'filter' || !carried.length)) {
        const have = [...new Set(sample.slice(0, 50).flatMap(row => Object.keys(row ?? {})))];
        const fix = prop === 'filter'
            ? 'filter the query that feeds it instead, or give it rows that keep the field'
            : 'give it rows that keep the field (group its query by it too), or leave this chart out of it';
        problems.push(`${prop} on ${fieldList(missing)} does nothing here: this chart's rows have no such field `
            + `(they have ${fieldList(have.slice(0, 12))}${have.length > 12 ? ', …' : ''}); ${fix}.`);
    }
    for (const field of carried) {
        const part = focusPart(active[field]);
        const present = [...new Set(sample.map(row => row?.[field]).filter(value => value !== null && value !== undefined))];
        if (!present.length) continue;
        if ('in' in part) {
            const known = new Set(present.map(String));
            if (part.in.some(value => known.has(String(value)))) continue;
            for (const value of part.in) {
                const near = nearMissValue(value, present);
                if (near === undefined) continue;
                problems.push(`${prop} value ${quoted(value)} on "${field}" matches no row; the rows write it ${quoted(near)}. `
                    + 'Use the values as the rows hold them.');
                break;
            }
            continue;
        }
        const ends = part.range.filter(end => end !== null && end !== undefined && end !== '');
        if (!ends.length) continue;
        const [low, high] = [part.range[0], part.range[1]].map(end => (end === null || end === undefined || end === '' ? null : comparable(end)));
        const values = present.map(comparable);
        const inside = values.some(at => !Number.isNaN(at) && (low === null || at >= low) && (high === null || at <= high));
        if (inside) continue;
        const endsDates = ends.some(isDateLike);
        const valuesDates = present.some(isDateLike);
        const unreadable = ends.some(end => Number.isNaN(comparable(end))) || values.every(at => Number.isNaN(at));
        if (unreadable || endsDates !== valuesDates) {
            problems.push(`${prop} range [${part.range.map(end => (end === null || end === undefined ? 'open' : quoted(end))).join(', ')}] on "${field}" `
                + `cannot be compared with its values, written like ${quoted(present[0])}; write the ends as the rows do.`);
        }
    }
    return problems;
}

/**
 * The focus a reader's selection stands for, for other charts: a click picks the categories its marks
 * belong to (a line's series; a bar's or a point's named fields), a drag the span it covers on the axes it
 * runs along. Null when nothing is selected.
 */
export function selectionFocus(values: Record<string, unknown>[], chartType: string, encodings: Record<string, Encoding>,
    select: boolean | 'range' | undefined): FocusWhere | null {
    if (!values.length) return null;
    const field = (channel: string) => fieldOfEncoding(encodings[channel]);
    const linear = /line|area|bump|slope|sparkline/i.test(chartType);
    const scatter = /scatter|bubble/i.test(chartType);
    const span = (name: string | undefined): [string, unknown] | null => {
        if (!name) return null;
        const present = values.map(row => row[name]).filter(value => value !== undefined && value !== null);
        if (!present.length) return null;
        const low = present.reduce((a, b) => (comparable(b) < comparable(a) ? b : a));
        const high = present.reduce((a, b) => (comparable(b) > comparable(a) ? b : a));
        return [name, { range: [low, high] }];
    };
    if (select === 'range' && (linear || scatter)) {
        const parts = (scatter ? [span(field('x')), span(field('y'))] : [span(field('x'))]).filter((part): part is [string, unknown] => !!part);
        return parts.length ? Object.fromEntries(parts) : null;
    }
    // A click: the categories the selected marks belong to, not the measures they draw.
    const named = linear
        ? [field('color') ?? field('detail')]
        : ['x', 'y', 'color', 'detail', 'column', 'row'].map(field)
            .filter(name => name && !values.every(row => isNumber(row[name])));
    const parts = [...new Set(named.filter((name): name is string => !!name))]
        .map(name => [name, { in: [...new Set(values.map(row => row[name]))] }] as [string, unknown]);
    return parts.length ? Object.fromEntries(parts) : null;
}

const interactionEntries = (interactions: ChartInteraction[] | undefined) =>
    (interactions ?? []).map(entry => typeof entry === 'string' ? { type: entry } : entry);

/** The fields a chart's `filter` narrows, which its filter-controls are mounted for. */
const FILTER_ID = 'df-filter';

/**
 * The chart's interactions: the preset its `select` stands for; for a `view`, the zoom that lets the app
 * frame it and the reader drag a period to zoom (without `select`, which has the drag) or else only the
 * frame; for a `filter`, Flint's filter controls, drawn by the app's own controls; then any advanced ones.
 */
const chartInteractions = (props: Pick<ResolvedChartProps, 'chartType' | 'encodings' | 'select' | 'interactions' | 'view' | 'onView' | 'filter'>,
    filterFields: string[] = []): ChartInteraction[] | undefined => {
    const own = props.interactions ?? [];
    const has = (type: string) => own.some(entry => (typeof entry === 'string' ? entry : entry.type) === type);
    const added: ChartInteraction[] = [];
    const preset = selectPreset(props.chartType, props.encodings, props.select);
    if (preset && !has(preset)) added.push(preset);
    if (('view' in props || props.onView) && !isFaceted(props.encodings) && !has('brush-zoom') && !has('navigate')) {
        const axes = viewAxisNames(props.view, props.encodings);
        added.push(props.select
            ? { type: 'navigate', options: { axes, pan: false, zoom: false } }
            : { type: 'brush-zoom', options: { axes, reset: ['double-click', 'escape'] } });
    }
    if (filterFields.length && !has('filter-controls')) {
        added.push({ type: 'filter-controls', id: FILTER_ID, options: { fields: filterFields, mode: 'filter', render: false } });
    }
    if (!added.length) return props.interactions;
    return [...added, ...own];
};

/**
 * Turn a sort by another channel (`sortBy: 'x'`, which a column on that channel also becomes) into the
 * category order it means, computed from the rows. Flint passes a channel sort to Vega-Lite as `"-x"`, and
 * where a theme lays the chart out in layers that do not all carry that channel (row names above narrow
 * bars, value labels), Vega-Lite fails outright ("Cannot destructure property 'aggregate' …"). An explicit
 * order draws the same and holds in every layer.
 */
export function explicitChannelSorts(encodings: Record<string, Encoding>, rows: Row[]): Record<string, Encoding> {
    const resolved = { ...encodings };
    for (const [channel, encoding] of Object.entries(encodings)) {
        if (typeof encoding !== 'object' || !encoding?.field || !encoding.sortBy || !/^(x|y|color)$/.test(encoding.sortBy)) continue;
        const by = encodings[encoding.sortBy];
        const byField = fieldOfEncoding(by);
        if (!byField || byField === encoding.field) continue;
        const op = (typeof by === 'object' && by?.aggregate) || 'sum';
        const groups = new Map<unknown, number[]>();
        for (const row of rows) {
            const key = row[encoding.field];
            const value = Number(row[byField]);
            if (!groups.has(key)) groups.set(key, []);
            if (row[byField] !== null && row[byField] !== undefined && Number.isFinite(value)) groups.get(key)!.push(value);
        }
        const measure = (values: number[]) => {
            if (op === 'count') return values.length;
            if (!values.length) return -Infinity;
            if (op === 'mean' || op === 'average') return values.reduce((a, b) => a + b, 0) / values.length;
            if (op === 'min') return Math.min(...values);
            if (op === 'max') return Math.max(...values);
            return values.reduce((a, b) => a + b, 0);
        };
        const order = [...groups.entries()].map(([key, values]) => [key, measure(values)] as const)
            .sort((a, b) => a[1] - b[1]).map(([key]) => key);
        resolved[channel] = { ...encoding, sortBy: JSON.stringify(order) };
    }
    return resolved;
}

/**
 * The app's category colours: what its charts draw and the full value lists of the columns they colour, solved
 * against the session's answer, which goes first (categoryColors.ts). The app records nothing back to the session.
 */
let appColors: { source: SessionCategoryColors; uses: Map<string, ColorUse>; assignment: CategoryAssignment; domains: Map<string, Promise<void>> } | undefined;

function appColorState() {
    const source = appConfig().categoryColors;
    if (!source) return undefined;
    if (appColors?.source !== source) appColors = { source, uses: new Map(), assignment: source.assignment, domains: new Map() };
    return appColors;
}

/** Set (or clear) one of the app's uses and solve again; the session the app's charts then draw from. */
function solveAppColors(key: string, use: ColorUse | undefined): SessionCategoryColors | undefined {
    const state = appColorState();
    if (!state) return undefined;
    const before = state.uses.get(key);
    if (use) state.uses.set(key, use); else state.uses.delete(key);
    // The session's fields come in as context, so the app's fields link to them (by shared values and type or name).
    if (JSON.stringify(before) !== JSON.stringify(use)) {
        state.assignment = solveCategoryColors([...state.uses.values(), ...contextUses(state.source.assignment)], state.assignment);
    }
    return { ...state.source, assignment: state.assignment };
}

/** A chart theme as category colours read it. */
function themeInkOf(theme: AppTheme | undefined) {
    let resolved: Record<string, any> | undefined;
    try {
        const spec = resolveAppTheme(theme);
        resolved = spec ? resolveThemeSpec(spec as Parameters<typeof resolveThemeSpec>[0]) as Record<string, any> : undefined;
    } catch {
        resolved = undefined;
    }
    return themeCategoryInk(resolved);
}

/** The categorical field a chart colours by, unless the chart picks its own scheme or colours by a number or a date. */
function colorEncoding(encodings: Record<string, Encoding | null | undefined>): { channel: string; encoding: Exclude<Encoding, string> } | undefined {
    const channel = CHART_COLOR_CHANNELS.find(name => fieldOfEncoding(encodings[name] ?? undefined));
    if (!channel) return undefined;
    const raw = encodings[channel]!;
    const encoding = typeof raw === 'string' ? { field: raw } : raw;
    if (encoding.type === 'quantitative' || encoding.type === 'temporal') return undefined;
    return { channel, encoding };
}

/** How long a chart waits for its colour column's values before drawing without them. */
const DOMAIN_WAIT_MS = 1500;

/**
 * A colour column's full value list, asked of the host once per table and column, and added to the app's solve, so
 * the app's colours do not depend on which values its filters show first. Only as many values as the strong colours
 * are kept; a longer list leaves colours to the order values appear.
 */
export function loadColorDomain(table: string, field: string, annotation: CategoryAnnotation | undefined): Promise<void> {
    const state = appColorState();
    if (!state) return Promise.resolve();
    const key = `${table}\u0000${field}`;
    let request = state.domains.get(key);
    if (!request) {
        request = bridge().query(table, { columns: [field], aggregates: [{ op: 'count' }], limit: STRONG_COLORS + 1 })
            .then(({ rows }) => {
                const values = rows.map(row => row[field]);
                if (values.length > STRONG_COLORS) return;
                const use = colorUse({ ...state.source, assignment: state.assignment }, field, annotation, values);
                if (use) solveAppColors(`domain:${key}`, use);
            })
            .catch(() => undefined);
        state.domains.set(key, request);
    }
    return request;
}

/** Ready once a chart reading a declared table has its colour column's value list, or that fails or takes too long. */
function useColorDomain(table: string | undefined, encodings: Record<string, Encoding | null | undefined>,
    annotation: (field: string) => CategoryAnnotation | undefined): boolean {
    const field = colorEncoding(encodings)?.encoding.field;
    const key = table && field && appConfig().categoryColors ? `${table}\u0000${field}` : '';
    const [ready, setReady] = useState(!key);
    useEffect(() => {
        if (!key) { setReady(true); return; }
        let live = true;
        const timer = setTimeout(() => { if (live) setReady(true); }, DOMAIN_WAIT_MS);
        loadColorDomain(table!, field!, annotation(field!)).then(() => { if (live) setReady(true); });
        return () => { live = false; clearTimeout(timer); };
    // eslint-disable-next-line react-hooks/exhaustive-deps
    }, [key]);
    return ready;
}

/**
 * Bind the colour (or group) channel's values to their colours, as the DF canvas does (categoryColors.ts): role
 * names, booleans and ordered levels by their rules, and identities from the app's solve, in the chart's own theme.
 * `chartKey` names the chart among the app's uses, so its values count once however often it redraws.
 */
export function withSessionColors(encodings: Record<string, Encoding>, rows: Row[], annotation: (field: string) => CategoryAnnotation | undefined,
    theme: AppTheme | undefined, chartKey?: string): Record<string, Encoding> {
    const state = appColorState();
    const target = colorEncoding(encodings);
    if (!state || !target) return encodings;
    const { channel, encoding } = target;
    // An ordinal channel or a named ramp reads the values as a scale; a named categorical scheme colours the plain values.
    const named = encoding.scheme && encoding.scheme !== 'default' ? encoding.scheme : undefined;
    const stops = schemeRampStops(named);
    const pinsOnly = !!named && !stops;
    const themeInk = themeInkOf(theme);
    const ink = stops ? { ...themeInk, ordinal: stops } : themeInk;
    const given = annotation(encoding.field);
    // The chart's own colours pin their values, as a field's do (role names resolved in the chart's theme); the rest keep clear of them.
    const pinned = encoding.colors ? { ...given, colors: { ...given?.colors, ...encoding.colors } } : given;
    const own: CategoryAnnotation | undefined = encoding.type === 'ordinal' || stops ? { ...pinned, reading: 'scale' } : pinned;
    const values = rows.map(row => row[encoding.field]);
    const use = pinsOnly ? undefined : colorUse({ ...state.source, assignment: state.assignment }, encoding.field, own, values, ink);
    const session = solveAppColors(`chart:${chartKey ?? fieldKey(encoding.field, own?.semanticType)}`, use)!;
    const trace: CategoryTrace | undefined = pinsOnly ? { values: {} } : undefined;
    const { colors: all } = sessionValueColors(session, encoding.field, own, values, ink, trace);
    const colors = trace && all ? Object.fromEntries(Object.entries(all).filter(([value]) =>
        ['pinned-field', 'pinned-kind', 'pinned-value', 'role'].includes(trace.values[value]?.reason ?? ''))) : all;
    return colors && Object.keys(colors).length ? { ...encodings, [channel]: { ...encoding, colors } } : encodings;
}
/** What a field means for its colours: its table's annotation, with the chart's own semantic types over it. */
function fieldAnnotation(table: string | undefined, semanticTypes: Record<string, string | Record<string, unknown>> | undefined) {
    const tableSemantics = (table && appConfig().semantics?.[table]) || {};
    return (field: string): CategoryAnnotation | undefined => {
        const info = tableSemantics[field];
        const given = semanticTypes?.[field];
        const base = info ? { ...info, ...info.authored } as CategoryAnnotation : undefined;
        if (typeof given === 'string') return { ...base, semanticType: given };
        return given && typeof given === 'object' ? { ...base, ...given } as CategoryAnnotation : base;
    };
}

/** The Flint input for a chart: the rows, what the fields mean, the chart, and its behaviour. */
export function flintChartInput(props: ResolvedChartProps, rows: Row[], width: number, surface?: string, chartKey?: string): ChartAssemblyInput {
    const { chartType, table, title, subtitle, theme, semanticTypes, labels, chartProperties } = props;
    const height = fixedHeight(props.height);
    const tableSemantics = (table && appConfig().semantics?.[table]) || {};
    const semantic_types: Record<string, unknown> = {};
    const field_display_names: Record<string, string> = {};
    for (const [field, info] of Object.entries(tableSemantics)) {
        const { displayName, authored: _authored, ...annotation } = info;
        if (annotation.semanticType) semantic_types[field] = Object.keys(annotation).length === 1 ? annotation.semanticType : annotation;
        if (displayName) field_display_names[field] = displayName;
    }
    Object.assign(semantic_types, semanticTypes);
    // An empty label hides the title: Flint names an untitled axis after its field, and a space draws nothing.
    Object.assign(field_display_names, Object.fromEntries(Object.entries(labels ?? {}).map(([field, label]) => [field, label === '' ? ' ' : label])));
    const annotation = fieldAnnotation(table, semanticTypes);
    const encodings = withSessionColors(explicitChannelSorts(resolveColumnSorts(Object.fromEntries(Object.entries(props.encodings)
        .map(([channel, encoding]) => [channel, typeof encoding === 'string' ? { field: encoding } : encoding])), rows), rows),
        rows, annotation, theme, chartKey);
    const properties = choroplethRegion(chartType, encodings as Record<string, { field?: string }>, rows, chartProperties);
    const interactions = interactionEntries(chartInteractions(props));
    return {
        data: { values: rows },
        semantic_types,
        chart_spec: {
            chartType,
            encodings,
            // The box is the chart's ceiling as well as its base: it lays out for the box, axes and keys included.
            baseSize: { width: Math.max(160, width), height },
            canvasSize: { width: Math.max(160, width), height },
            ...(title ? { title } : {}),
            ...(subtitle ? { subtitle } : {}),
            ...(props.kicker ? { label: props.kicker } : {}),
            ...(props.source ? { source: props.source } : {}),
            ...(properties ? { chartProperties: properties } : {}),
        },
        // A card is the room the chart has: sparse category axes widen into it rather than keep a fixed step.
        options: { addTooltips: true, bandStepFit: 1, ...(surface ? { background: surface } : {}) },
        ...(resolveAppTheme(theme) ? { theme_spec: resolveAppTheme(theme) } : {}),
        ...(Object.keys(field_display_names).length ? { field_display_names } : {}),
        ...(interactions.length ? { interaction_spec: { interactions } } : {}),
    } as unknown as ChartAssemblyInput;
}

/** How long a chart's updates stay unchanged before they are checked (a story's steps pass quickly). */
const UPDATE_CHECK_DELAY_MS = 300;

/** The runtime's own layers for `focus` and `hide`, which `useLinkCheck` checks instead of Flint's validator. */
const LINK_UPDATE_IDS = new Set(['df-focus', 'df-focus-label', 'df-hide']);

type ChartValidator = (input: ChartAssemblyInput, backend: string, options: { updates: ChartUpdate[] }) =>
    { updates?: { id: string; ops: { ok: boolean; text?: string; reason?: string }[] }[] };

/**
 * Report the app's updates Flint cannot apply (a key that names no mark, a viewport on a chart that
 * cannot move), which the chart otherwise skips without a word. Each problem is reported once.
 */
function useUpdateCheck(input: ChartAssemblyInput | null, updates: ChartUpdate[] | undefined, title?: string) {
    const reported = useRef(new Set<string>());
    useEffect(() => {
        const validate = (optionalModule('flint-links') as { validateChart?: ChartValidator } | undefined)?.validateChart;
        if (!validate || !input || !updates?.length || !(input.data.values?.length)) return;
        const timer = setTimeout(() => {
            let result: ReturnType<ChartValidator>;
            try {
                result = validate(input, 'vegalite', { updates });
            } catch {
                return;
            }
            const chart = title ? `"${title}"` : `the ${input.chart_spec.chartType}`;
            for (const update of result.updates ?? []) {
                // A focus or hide naming values this chart does not hold is the data, not a mistake (a region
                // outside a top-10); `useLinkCheck` reports the focus and hide mistakes.
                if (LINK_UPDATE_IDS.has(update.id)) continue;
                for (const op of update.ops) {
                    if (op.ok) continue;
                    const message = `FlintChart ${chart}: update "${update.id}" ${op.text ?? ''} cannot apply: ${op.reason ?? 'unsupported'}`;
                    if (reported.current.has(message)) continue;
                    reported.current.add(message);
                    reportError(message);
                }
            }
        }, UPDATE_CHECK_DELAY_MS);
        return () => clearTimeout(timer);
    }, [input, updates, title]);
}

/**
 * Report a `focus`, `filter`, or `hide` that has no effect on this chart (see `linkProblems`), once each,
 * after the rows and the links have settled (a query reloading, a story moving on).
 */
function useLinkCheck(props: ResolvedChartProps, rows: Row[]) {
    const reported = useRef(new Set<string>());
    const latest = useRef(props);
    latest.current = props;
    const key = JSON.stringify([props.focus ?? null, props.filter ?? null, props.hide ?? null]);
    useEffect(() => {
        if (!rows.length) return;
        const timer = setTimeout(() => {
            const current = latest.current;
            const problems = [
                ...linkProblems('focus', current.focus, rows),
                ...linkProblems('filter', current.filter, rows),
                ...linkProblems('hide', current.hide, rows),
            ];
            for (const problem of problems) {
                const message = chartErrorMessage(current, problem);
                if (reported.current.has(message)) continue;
                reported.current.add(message);
                reportError(message);
            }
        }, UPDATE_CHECK_DELAY_MS);
        return () => clearTimeout(timer);
    }, [key, rows]);
}

/** Widths change in steps, so a chart is laid out again only when its card really changes size. */
const WIDTH_STEP = 40;
const HEIGHT_STEP = 4;

function FlintChartBody(props: ResolvedChartProps) {
    const { chartType, fit = 'relayout' } = props;
    const fill = props.height === 'fill';
    const encodings = useStable(props.encodings);
    const rows = useStable(props.data ?? []);
    const semanticTypes = useStable(props.semanticTypes);
    const labels = useStable(props.labels);
    const chartProperties = useStable(props.chartProperties);
    // The chart's place among the app's colour uses, and its colour column's full value list (see useColorDomain).
    const chartKey = useId();
    const colorsReady = useColorDomain(props.table, encodings, fieldAnnotation(props.table, semanticTypes));
    useEffect(() => () => { solveAppColors(`chart:${chartKey}`, undefined); }, [chartKey]);
    // A filter on fields the chart draws narrows its rows in place (Flint's filter controls); on other fields
    // (a bar chart of averages filtered by date) it narrows the rows before they reach the chart.
    // Small multiples cannot be framed, so their view narrows their rows instead.
    const viewAsFilter = isFaceted(encodings) && props.view
        ? Object.fromEntries(Object.entries(props.view).map(([field, value]) => [field, { range: viewRange(value) }]))
        : {};
    const allFilters = chartFilters({ ...viewAsFilter, ...props.filter }, rows);
    // Flint's in-place filter loses a chart's own aggregates (a bar of averages draws nothing), so such a
    // chart takes its rows narrowed instead.
    const aggregates = Object.values(encodings).some(encoding => typeof encoding === 'object' && !!(encoding as { aggregate?: unknown })?.aggregate);
    const drawn = new Set(aggregates ? [] : Object.values(encodings).map(fieldOfEncoding).filter((field): field is string => !!field));
    const filters = useStable(Object.fromEntries(Object.entries(allFilters).filter(([field]) => drawn.has(field))));
    const outside = useStable(Object.fromEntries(Object.entries(allFilters).filter(([field]) => !drawn.has(field))));
    const data = useMemo(() => (Object.keys(outside).length ? rows.filter(row => passes(row, outside)) : rows), [rows, outside]);
    // The fields a filter-controls preset is mounted for: every field the app has filtered on so far, so a
    // control that empties keeps the chart as mounted.
    const filterFieldsSeen = useRef<string[]>([]);
    for (const field of Object.keys(filters)) if (!filterFieldsSeen.current.includes(field)) filterFieldsSeen.current = [...filterFieldsSeen.current, field].sort();
    const filterFields = 'filter' in props ? filterFieldsSeen.current : [];
    const interactions = useStable(chartInteractions(props, filterFields));
    const focus = useStable(props.focus);
    const note = props.note;
    // A chart the app gives a focus (even an empty one, as a step without a focus does) keeps the
    // same kind of chart as its focus comes and goes, so it moves rather than being drawn again.
    const focusable = 'focus' in props || 'note' in props || 'annotations' in props || 'hide' in props || 'view' in props;
    const annotations = useStable(props.annotations);
    const hide = useStable(props.hide);
    const view = useStable(props.view);
    // Notes are written in the page's inks, so they read on a dark page too.
    const palette = useTheme().palette;
    const inks = useMemo(() => ({ strong: palette.text.primary, quiet: palette.text.secondary }), [palette.text.primary, palette.text.secondary]);
    const layers = useMemo(() => [...hideLayers(hide, data), ...focusLayers(focus, data, chartType, encodings, note, inks),
        ...annotationLayers(annotations, data, encodings, chartType, inks), ...viewLayers(view, data, encodings)],
    [hide, focus, data, chartType, encodings, note, annotations, view, inks]);
    const updates = useStable(focusable || props.updates ? [...layers, ...(props.updates ?? [])] : undefined);
    const ref = useRef<HTMLDivElement>(null);
    const size = useSize(ref);
    const width = Math.floor(size.width / WIDTH_STEP) * WIDTH_STEP;
    // A fill chart takes its box's height to the nearest few pixels (a box's height seldom changes, unlike its width).
    const height = fill ? Math.max(FILL_MIN_HEIGHT, Math.floor(size.height / HEIGHT_STEP) * HEIGHT_STEP) : fixedHeight(props.height);
    const surface = useSurface(ref, width > 0);
    const theme = useStable(props.theme);
    const [error, setError] = useState<string | null>(null);
    // Flint lays a chart out for its box but can draw it wider or taller (a legend, long labels), and the view
    // then scales the whole drawing down, leaving empty bands in the box. Measure what it drew and lay it out
    // again with the overshoot taken off, so it fills the box at full size (a few rounds at most).
    const rowsVersion = useRef(0);
    const rowsKey = useMemo(() => ++rowsVersion.current, [data]);
    const layoutKey = JSON.stringify([width, height, chartType, encodings, labels, props.title, props.subtitle, props.kicker, props.source, chartProperties, theme, rowsKey]);
    const [shrink, setShrink] = useState({ key: '', w: 0, h: 0, rounds: 0, settled: false });
    // The first fit for a box is not shown while it settles; later ones (new rows) redraw in view.
    const sizeKey = `${width}x${height}`;
    const fittedSizes = useRef(new Set<string>());
    if (shrink.settled && shrink.key === layoutKey) fittedSizes.current.add(sizeKey);
    const settling = !fittedSizes.current.has(sizeKey);
    const taken = shrink.key === layoutKey ? shrink : { w: 0, h: 0 };
    const input = useMemo(() => width > 0 && surface && colorsReady ? flintChartInput({ ...props, height: Math.max(80, height - taken.h), encodings, semanticTypes, labels,
        chartProperties, interactions, theme, select: undefined }, data, Math.max(120, size.width - taken.w), surface, chartKey) : null,
    // eslint-disable-next-line react-hooks/exhaustive-deps
    [chartType, encodings, data, props.table, semanticTypes, labels, props.title, props.subtitle, props.kicker, props.source, height, chartProperties, theme, interactions, width, surface, taken.w, taken.h, colorsReady, chartKey]);
    // `size.width` changes with every pixel; the layout follows it only when `width` (its 40 px step) does.

    const onSelect = useRef(props.onSelect);
    onSelect.current = props.onSelect;
    const onFocus = useRef(props.onFocus);
    onFocus.current = props.onFocus;
    const focusOf = useRef({ chartType, encodings, select: props.select });
    focusOf.current = { chartType, encodings, select: props.select };
    const onChange = useRef(props.onChange);
    onChange.current = props.onChange;
    const onView = useRef(props.onView);
    onView.current = props.onView;
    const viewOf = useRef({ data, encodings });
    const reportedView = useRef<string>('null');
    // A view the app sets (a slider) is the chart's now: the next zoom reports even if it lands on the last one.
    useEffect(() => { reportedView.current = ''; }, [view]);
    viewOf.current = { data, encodings };
    const chartRef = useRef<FlintChartHandle>(null);
    // The reader's own selection layers, by interaction id, and the focus this chart last reported.
    const readerLayers = useRef(new Set<string>());
    const reported = useRef<string | null>(null);
    const handleChange = useCallback((change: ChartChange) => {
        onChange.current?.(change);
        // Only the reader's own selections: the app's `updates` (its focus) also commit, and would echo back.
        if (change.source !== 'reader') return;
        // The reader zoomed (or went back): the range the gesture framed, which the state shows only later.
        const zoomed = change.interactionId === 'brush-zoom' || change.interactionId === 'navigate';
        // A double-click or Escape is "back to everything", even when the app's view holds the frame in place.
        const back = change.reset === 'double-click' || change.reset === 'escape';
        if (onView.current && (back || (change.phase === 'commit' && zoomed))) {
            const domain = change.reset ? undefined : (change.geometry as { domain?: { x?: unknown; y?: unknown } } | undefined)?.domain ?? change.state.viewport;
            const view = domain ? viewOfViewport(domain, viewOf.current.data, viewOf.current.encodings) : null;
            const key = JSON.stringify(view);
            if (key !== reportedView.current) {
                reportedView.current = key;
                onView.current?.(view);
            }
            return;
        }
        const report = (selected: Record<string, unknown>[]) => {
            const values = selectedInFieldTerms(selected, viewOf.current.data as Row[]);
            onSelect.current?.(values);
            const { chartType: type, encodings: channels, select } = focusOf.current;
            const focus = selectionFocus(values, type, channels, select);
            reported.current = JSON.stringify(focus);
            onFocus.current?.(focus);
        };
        // A click on nothing or Escape lets the selection go, even when the chart holds none of its own.
        if (change.reset) {
            report([]);
            return;
        }
        if (change.phase !== 'commit' || !change.changed.includes('selected')) return;
        // The state's `selected` is every emphasis on the chart, the app's focus included: read the
        // reader's own layer, the marks this gesture picked.
        const own = change.interactionId ? change.state.entries?.get(change.interactionId) : undefined;
        if (change.interactionId) readerLayers.current.add(change.interactionId);
        const elements = own ? own.elements : change.state.selected;
        report(elements.map(element => element.value as Record<string, unknown>));
    }, []);
    // A focus the app sets from elsewhere (a control, another chart) replaces what the reader picked here.
    const focusKey = JSON.stringify(props.focus ?? null);
    useEffect(() => {
        if (!('focus' in props) || focusKey === reported.current) return;
        reported.current = null;
        for (const id of readerLayers.current) void chartRef.current?.clearUpdate(id);
        readerLayers.current.clear();
    // eslint-disable-next-line react-hooks/exhaustive-deps
    }, [focusKey]);
    // The app's filter reaches the chart through its filter-controls, after every mount and whenever it changes.
    const filtersKey = JSON.stringify(filters);
    const latestFilters = useRef(filters);
    latestFilters.current = filters;
    const sendFilters = useCallback(() => {
        if (!filterFields.length) return;
        void chartRef.current?.dispatch(FILTER_ID, { filters: latestFilters.current })?.catch(() => {});
    // eslint-disable-next-line react-hooks/exhaustive-deps
    }, [filterFields.join('|')]);
    useEffect(() => { sendFilters(); }, [filtersKey, sendFilters]);
    const room = useRef({ width: 0, height: 0, key: '' });
    room.current = { width: size.width, height, key: layoutKey };
    const handleRender = useCallback(() => {
        sendFilters();
        const svg = ref.current?.querySelector('svg');
        const drawnWidth = parseFloat(svg?.getAttribute('width') ?? '');
        const drawnHeight = parseFloat(svg?.getAttribute('height') ?? '');
        if (!Number.isFinite(drawnWidth) || !Number.isFinite(drawnHeight)) return;
        const { width: roomWidth, height: roomHeight, key } = room.current;
        setShrink(previous => {
            const current = previous.key === key ? previous : { key, w: 0, h: 0, rounds: 0, settled: false };
            const overWidth = drawnWidth - roomWidth;
            const overHeight = drawnHeight - roomHeight;
            // Take off what it drew past the box; give back what it left unused, never more than was taken.
            const next = (taken: number, over: number) => (Math.abs(over) <= 2 ? taken : Math.max(0, taken + Math.round(over)));
            const w = next(current.w, overWidth);
            const h = next(current.h, overHeight);
            if (current.rounds >= 4 || (w === current.w && h === current.h)) {
                return current.settled && current === previous ? previous : { ...current, settled: true };
            }
            return { key, w, h, rounds: current.rounds + 1, settled: false };
        });
    }, [sendFilters]);
    const errorSource = useRef(props);
    errorSource.current = props;
    const handleError = useCallback((failure: Error) => {
        setError(errorMessage(failure));
        reportError(chartErrorMessage(errorSource.current, errorMessage(failure)));
    }, []);
    useEffect(() => setError(null), [input]);

    useUpdateCheck(input, updates, props.title);
    useLinkCheck(props, rows);

    return (
        <Box ref={ref} data-flint-chart data-chart-type={chartType} sx={{
            ...FIT_WIDTH_SX,
            position: 'relative',
            // A fill chart's own drawing never counts toward its container's height, so it cannot grow it.
            ...(fill ? { ...FILL_SX, display: 'block', contain: 'size', minHeight: FILL_MIN_HEIGHT, overflow: 'clip' }
                : { minHeight: height }),
            opacity: settling && !error ? 0 : 1, transition: 'opacity 120ms ease-out',
            // Without a theme, Vega paints white whatever the chart sits on; let what is behind it show.
            ...(resolveAppTheme(theme) ? {} : { '& svg': { backgroundColor: 'transparent !important' } }),
        }}>
            {error && <ChartError message={error} height={height} />}
            {props.notLinked && props.notLinked.length > 0 && <NotLinked fields={props.notLinked} labels={props.labels} />}
            {input && !error && <FlintChartView ref={chartRef} spec={input} width="100%" height={height} fit={fit === 'relayout' ? 'scale-down' : fit} renderer="svg" background={surface}
                ariaLabel={props.title} onError={handleError} onRender={handleRender}
                onChange={handleChange} {...(updates ? { updates } : {})} />}
        </Box>
    );
}

/** Says which fields of the app's selection a chart does not follow, so a partial dashboard reads as intended. */
function NotLinked({ fields, labels }: { fields: string[]; labels?: Record<string, string> }) {
    const names = fields.map(field => labels?.[field] || field);
    return (
        <Box data-df-not-linked sx={{
            position: 'absolute', top: 2, right: 4, zIndex: 1, px: 0.75, py: '1px', borderRadius: 1, pointerEvents: 'none',
            fontSize: 11, lineHeight: 1.5, color: 'text.secondary', bgcolor: 'background.paper', opacity: 0.9,
        }}>
            Not filtered by {names.join(', ')}
        </Box>
    );
}

/** A choropleth: Flint's static compiler, so places without data keep their shape in a quiet grey. */
function StaticChoropleth(props: ResolvedChartProps) {
    const height = fixedHeight(props.height);
    const given = useStable(props.data ?? []);
    // A static drawing has no filter-controls: the filter narrows its rows.
    const filters = useStable(chartFilters(props.filter, given));
    const data = useMemo(() => (Object.keys(filters).length ? given.filter(row => passes(row, filters)) : given), [given, filters]);
    const unsupported = (['focus', 'select', 'onFocus', 'onSelect', 'view', 'onView', 'hide', 'note'] as const)
        .filter(name => name in props && props[name] !== undefined && props[name] !== false);
    const unsupportedKey = unsupported.join(', ');
    useEffect(() => {
        if (!unsupportedKey) return;
        reportError(chartErrorMessage(props, `a Choropleth is drawn static, so ${unsupportedKey} ha${unsupported.length > 1 ? 've' : 's'} no effect on it; `
            + 'link it through its rows (a filtered query or `filter`), or use a Map of points to select places.'));
    // eslint-disable-next-line react-hooks/exhaustive-deps
    }, [unsupportedKey]);
    useLinkCheck({ ...props, focus: undefined, hide: undefined }, given);
    const ref = useRef<HTMLDivElement>(null);
    const width = useWidth(ref);
    const surface = useSurface(ref, width > 0);
    const [spec, setSpec] = useState<Record<string, unknown> | null>(null);
    const [buildError, setBuildError] = useState<string | null>(null);
    const input = useMemo(() => width > 0 && surface ? flintChartInput(props, data, width, surface) : null,
    // eslint-disable-next-line react-hooks/exhaustive-deps
    [JSON.stringify({ ...props, data: undefined, query: undefined }), data, width, surface]);
    useEffect(() => {
        if (!input) return;
        try {
            const flint = optionalModule('@df/geo/flint') as { assembleVegaLite(input: ChartAssemblyInput): Record<string, any> } | undefined;
            if (!flint) throw new Error('Map boundaries did not load in this app. Reload the app to try again.');
            const { interaction_spec: _interactions, ...staticInput } = input as ChartAssemblyInput & { interaction_spec?: unknown };
            setSpec(keepUnmatchedRegions(flint.assembleVegaLite(staticInput as ChartAssemblyInput)));
            setBuildError(null);
        } catch (failure) {
            setSpec(null);
            setBuildError(errorMessage(failure));
            reportError(chartErrorMessage(props, errorMessage(failure)));
        }
    }, [input]);
    const renderError = useVegaView(ref, spec ? fitChartToWidth(spec, width, data) : null);
    const error = buildError ?? renderError;
    return (
        <Box sx={{ ...FIT_WIDTH_SX, overflowX: 'auto',
            ...(resolveAppTheme(props.theme) ? {} : { '& svg': { backgroundColor: 'transparent !important' } }) }}>
            {error && <ChartError message={error} height={height} />}
            <Box ref={ref} sx={{ minHeight: error ? 0 : height, display: error ? 'none' : 'block' }} />
        </Box>
    );
}

type LinkPartValue = { in?: unknown[]; range?: [unknown, unknown] } | null | undefined;

const comparable = (value: unknown) => value instanceof Date ? value.getTime()
    : typeof value === 'string' && isNaN(Number(value)) ? Date.parse(value) : Number(value);

const meetsPart = (value: unknown, part: LinkPartValue) => {
    if (!part) return true;
    if (part.in) return part.in.some(item => String(item) === String(value));
    if (part.range) {
        const [low, high] = part.range.map(comparable);
        const at = comparable(value);
        return at >= Math.min(low, high) && at <= Math.max(low, high);
    }
    return true;
};

export interface SparklineProps {
    data?: Row[];
    query?: QueryResult;
    x: string;
    y: string;
    color?: string;
    height?: number;
}

/** An axis-free trend line, e.g. inside a Kpi. */
export function Sparkline({ data, query, x, y, color, height = 32 }: SparklineProps) {
    const rows = useStable(query ? query.rows : data ?? []);
    const ref = useRef<HTMLDivElement>(null);
    useEffect(() => {
        const element = ref.current;
        if (!element || rows.length === 0) return;
        let disposed = false;
        let view: { finalize(): void } | undefined;
        bridge().sparkline(element, rows, { x, y, color, height }).then(
            result => { view = result; if (disposed) result.finalize(); },
            failure => reportError(`Sparkline: ${errorMessage(failure)}`),
        );
        return () => { disposed = true; view?.finalize(); };
    }, [rows, x, y, color, height]);
    return <Box ref={ref} sx={{ ...FIT_WIDTH_SX, height }} />;
}
