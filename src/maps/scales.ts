// Copyright (c) Microsoft Corporation.
// Licensed under the MIT License.

/** Colour and size scales for map layers, their legends, aggregation, and value formats. */

import * as d3 from 'd3';

import { isMissingValue } from '../app/categoryColors';

import type { Aggregate, ClassMethod, ColorEncoding, SizeEncoding } from './spec';

export const SEQUENTIAL_SCHEMES: Record<string, (t: number) => string> = {
    blues: d3.interpolateBlues, greens: d3.interpolateGreens, oranges: d3.interpolateOranges, reds: d3.interpolateReds,
    purples: d3.interpolatePurples, greys: d3.interpolateGreys, viridis: d3.interpolateViridis, magma: d3.interpolateMagma,
    inferno: d3.interpolateInferno, plasma: d3.interpolatePlasma, cividis: d3.interpolateCividis, turbo: d3.interpolateTurbo,
    ylOrRd: d3.interpolateYlOrRd, ylOrBr: d3.interpolateYlOrBr, ylGnBu: d3.interpolateYlGnBu, ylGn: d3.interpolateYlGn,
    buGn: d3.interpolateBuGn, buPu: d3.interpolateBuPu, gnBu: d3.interpolateGnBu, orRd: d3.interpolateOrRd, puBuGn: d3.interpolatePuBuGn,
    puRd: d3.interpolatePuRd, rdPu: d3.interpolateRdPu, warm: d3.interpolateWarm, cool: d3.interpolateCool,
};
export const DIVERGING_SCHEMES: Record<string, (t: number) => string> = {
    blueOrange: d3.piecewise(d3.interpolateLab, ['#2166ac', '#92c5de', '#f7f7f7', '#fdb863', '#b35806']),
    rdBu: d3.interpolateRdBu, rdYlBu: d3.interpolateRdYlBu, rdYlGn: d3.interpolateRdYlGn, brBG: d3.interpolateBrBG,
    piYG: d3.interpolatePiYG, puOr: d3.interpolatePuOr, prGn: d3.interpolatePRGn, spectral: d3.interpolateSpectral, rdGy: d3.interpolateRdGy,
};
export const CATEGORICAL_SCHEMES: Record<string, readonly string[]> = {
    tableau10: d3.schemeTableau10, category10: d3.schemeCategory10, observable10: d3.schemeObservable10 ?? d3.schemeTableau10,
    set1: d3.schemeSet1, set2: d3.schemeSet2, set3: d3.schemeSet3, dark2: d3.schemeDark2, paired: d3.schemePaired,
    pastel1: d3.schemePastel1, pastel2: d3.schemePastel2, accent: d3.schemeAccent,
};
/** Which kind of ramp or palette a scheme name is, if it is one the map knows. */
export function schemeKind(scheme: string | undefined): 'sequential' | 'diverging' | 'categorical' | undefined {
    const name = scheme?.toLowerCase();
    if (!name) return undefined;
    const has = (table: Record<string, unknown>) => Object.keys(table).some(key => key.toLowerCase() === name);
    return has(SEQUENTIAL_SCHEMES) ? 'sequential' : has(DIVERGING_SCHEMES) ? 'diverging' : has(CATEGORICAL_SCHEMES) ? 'categorical' : undefined;
}

const schemeKey = (scheme: string | undefined) => {
    if (!scheme) return undefined;
    const all = [...Object.keys(SEQUENTIAL_SCHEMES), ...Object.keys(DIVERGING_SCHEMES), ...Object.keys(CATEGORICAL_SCHEMES)];
    return all.find(name => name.toLowerCase() === scheme.toLowerCase());
};

/** Pins `colors` (value → colour) over a categorical domain; the rest take `palette` in order, skipping pinned colours. */
function pinnedOrdinal(domain: string[], palette: readonly string[], colors: Record<string, string> | undefined) {
    const pinned = new Map(Object.entries(colors ?? {}).filter(([, color]) => d3.color(color))
        .map(([value, color]) => [value.trim().toLowerCase(), color]));
    const taken = new Set([...pinned.values()].map(color => d3.color(color)!.formatHex()));
    const free = palette.filter(color => !taken.has(d3.color(color)?.formatHex() ?? color));
    const rest = d3.scaleOrdinal<string, string>().range(free.length ? free : palette as string[]);
    for (const value of domain) if (!pinned.has(value.trim().toLowerCase())) rest(value);
    return (value: string) => pinned.get(value.trim().toLowerCase()) ?? rest(value);
}

export const NO_DATA_COLOR = '#e3e3e3';

/** A diverging measure is badly skewed when its farthest value is this many times its 95th-percentile distance. */
export const SKEW_TRIGGER = 3;

/** Diverging classes when the map does not say how many: three a side and a neutral middle (a theme's count is for one-way ramps). */
const DIVERGING_CLASSES = 7;

/**
 * Class breaks for a badly skewed diverging measure: quantiles of the distance from the midpoint, evenly spread up to
 * the 95th percentile, mirrored on both sides (equal distances, equal strength), so the bulk spreads over the classes
 * however long the tail, and the far values sit in the end classes. As many a side as half the classes, fewer for few
 * values (about four places a class); rounded to the fewest figures that keep the breaks apart. Undefined when the
 * values are not skewed (or too few to tell): a continuous scale serves them.
 */
export function skewedBreaks(values: number[], mid: number, classes = DIVERGING_CLASSES): number[] | undefined {
    if (values.length < 10) return undefined;
    const distances = values.map(value => Math.abs(value - mid)).sort((a, b) => a - b);
    const p95 = d3.quantileSorted(distances, 0.95) ?? 0;
    if (!(p95 > 0) || distances[distances.length - 1] <= SKEW_TRIGGER * p95) return undefined;
    const perSide = Math.max(1, Math.min(Math.floor(classes / 2), Math.max(2, Math.floor(Math.sqrt(values.length) / 2))));
    const exact = d3.range(1, perSide + 1).map(index => d3.quantileSorted(distances, 0.95 * index / perSide) ?? 0);
    const apart = (steps: number[]) => steps.every((step, index) => step > 0 && (index === 0 || step > steps[index - 1]));
    const steps = [1, 2, 3].map(figures => exact.map(step => Number(step.toPrecision(figures)))).find(apart)
        ?? exact.filter((step, index) => step > 0 && (index === 0 || step > exact[index - 1]));
    return [...steps.slice().reverse().map(step => mid - step), ...steps.map(step => mid + step)];
}

export const DEFAULT_MARK_COLOR = '#4e79a7';

export const toNumber = (value: unknown): number | null => {
    if (typeof value === 'number') return Number.isFinite(value) ? value : null;
    if (typeof value === 'string' && value.trim() !== '') {
        const number = Number(value.replace(/,/g, ''));
        return Number.isFinite(number) ? number : null;
    }
    if (value instanceof Date) return value.getTime();
    return null;
};

export function aggregate(values: unknown[], how: Aggregate = 'mean'): unknown {
    if (how === 'count') return values.length;
    if (how === 'first') return values[0];
    const numbers = values.map(toNumber).filter((value): value is number => value !== null);
    if (!numbers.length) return values.find(value => value !== null && value !== undefined) ?? null;
    switch (how) {
        case 'sum': return d3.sum(numbers);
        case 'median': return d3.median(numbers) ?? null;
        case 'min': return d3.min(numbers) ?? null;
        case 'max': return d3.max(numbers) ?? null;
        default: return d3.mean(numbers) ?? null;
    }
}

/** Natural breaks (Jenks): `classes` groups that minimize within-group variance. */
export function jenksBreaks(input: number[], classes: number): number[] {
    const values = input.length > 2000
        ? d3.range(2000).map(index => input[Math.floor(index * input.length / 2000)]) : input.slice();
    values.sort((a, b) => a - b);
    const n = values.length;
    const k = Math.min(classes, new Set(values).size);
    if (k < 2) return [];
    const lower = Array.from({ length: n + 1 }, () => new Array<number>(k + 1).fill(0));
    const variance = Array.from({ length: n + 1 }, () => new Array<number>(k + 1).fill(Infinity));
    for (let j = 1; j <= k; j++) { lower[1][j] = 1; variance[1][j] = 0; }
    for (let l = 2; l <= n; l++) {
        let sum = 0, sumSquares = 0, w = 0, v = 0;
        for (let m = 1; m <= l; m++) {
            const index = l - m + 1;
            const value = values[index - 1];
            sumSquares += value * value; sum += value; w += 1;
            v = sumSquares - (sum * sum) / w;
            if (index > 1) {
                for (let j = 2; j <= k; j++) {
                    if (variance[l][j] >= v + variance[index - 1][j - 1]) {
                        lower[l][j] = index;
                        variance[l][j] = v + variance[index - 1][j - 1];
                    }
                }
            }
        }
        lower[l][1] = 1;
        variance[l][1] = v;
    }
    const breaks: number[] = [];
    let end = n;
    for (let j = k; j >= 2; j--) {
        const index = lower[end][j] - 1;
        breaks.unshift(values[index]);
        end = index;
    }
    return breaks;
}

export type LegendModel =
    | { kind: 'gradient'; title: string; stops: string[]; domain: [number, number]; format: (value: number) => string; midpoint?: number }
    | { kind: 'classes'; title: string; items: { color: string; label: string; from?: number; to?: number; tick: string }[] }
    | { kind: 'categories'; title: string; items: { color: string; label: string; value: string }[] }
    | { kind: 'sizes'; title: string; items: { radius: number; label: string }[]; shape: SizeShape }
    | { kind: 'bivariate'; title: string; title2: string; colors: string[][]; ticks: string[]; ticks2: string[] };

/** Joshua Stevens' 3×3 bivariate palettes, rows by the second field (low → high), columns by the first. */
export const BIVARIATE_SCHEMES: Record<string, string[][]> = {
    blueRed: [['#e8e8e8', '#e4acac', '#c85a5a'], ['#b0d5df', '#ad9ea5', '#985356'], ['#64acbe', '#627f8c', '#574249']],
    purpleGold: [['#e8e8e8', '#e4d9ac', '#c8b35a'], ['#cbb8d7', '#c8ada0', '#af8e53'], ['#9972af', '#976b82', '#804d36']],
    greenPink: [['#e8e8e8', '#ace4e4', '#5ac8c8'], ['#dfb0d6', '#a5add3', '#5698b9'], ['#be64ac', '#8c62aa', '#3b4994']],
};

export interface ColorScale {
    color: (value: unknown) => string;
    legend: LegendModel | null;
    categorical: boolean;
    /** Full categorical domain, including entries beyond the legend's display limit. */
    categoryDomain?: string[];
    /** Some values name missing data: they are drawn and listed as the map's own "No data". */
    gaps?: boolean;
}

/** A value formatter from a d3-format string, or a compact default. */
/** Numbers as the map shows them; a year or an id reads plainly only when its field says so (`format: 'd'`, from its semantic type). */
export function formatter(format?: string, prefix = '', suffix = ''): (value: unknown) => string {
    let numeric: ((value: number) => string) | null = null;
    if (format) {
        try { numeric = d3.format(format); } catch { numeric = null; }
    }
    const plain = (number: number) => {
        if (numeric) return numeric(number);
        if (Math.abs(number) >= 1e4) return d3.format('.3~s')(number).replace('G', 'B');
        if (Math.abs(number) >= 100) return d3.format(',.0f')(number);
        return d3.format('.3~g')(number);
    };
    return (value: unknown) => {
        if (value === null || value === undefined || value === '') return '—';
        const number = typeof value === 'number' ? value : null;
        if (number === null) return String(value);
        if (!prefix && !suffix) return plain(number);
        // The sign goes before a currency: −$1.2M.
        const text = plain(Math.abs(number));
        return `${number < 0 ? '−' : ''}${prefix}${text}${suffix}`;
    };
}

/** Ramps and colours a theme (or a field's semantics) supplies when the spec names no scheme. */
export interface Palette {
    single?: string;
    categorical?: readonly string[];
    sequential?: (t: number) => string;
    diverging?: (t: number) => string;
    /** The theme's ramp is designed end to end: do not trim its light end. */
    designed?: boolean;
    /** The theme quantizes into this many classes by default. */
    classes?: number;
    /** Fill for places without a value (the map style's). */
    noData?: string;
    /** What marks sit on (the map style's land): dark surfaces turn sequential ramps around. */
    surface?: string;
    /** The colour field's levels in order (its `sortOrder`): a categorical legend lists them so, the rest after. */
    order?: readonly string[];
    /** Colours pinned on the colour field (hex or role names), kept when the map names a categorical scheme. */
    pins?: Record<string, string>;
    /** The theme's role colours, for role names among pins. */
    roles?: Record<string, string>;
    /** Colours for a categorical domain from the session (values keep the colour they have in other charts and maps). */
    assign?: (domain: string[], palette: readonly string[], surface?: string) => Record<string, string> | undefined;
}

/**
 * A sequential ramp on a dark surface: the same ramp in the same direction, stopped short at its dark end
 * where that end would sink into the surface (reds' near-black red on dark land). Undefined on light
 * surfaces and where the ramp already stands clear.
 */
export function rampOnSurface(interpolate: (t: number) => string, surface: string | undefined): ((t: number) => string) | undefined {
    const ground = surface ? d3.lab(surface) : null;
    if (!ground || !(ground.l < 50)) return undefined;
    const darkEnd = d3.lab(interpolate(0)).l < d3.lab(interpolate(1)).l ? 0 : 1;
    const at = (cut: number) => darkEnd === 0 ? cut : 1 - cut;
    let cut = 0;
    while (cut < 0.5 && d3.lab(interpolate(at(cut))).l < ground.l + 18) cut += 0.02;
    if (cut === 0) return undefined;
    return darkEnd === 0 ? (t: number) => interpolate(cut + (1 - cut) * t) : (t: number) => interpolate((1 - cut) * t);
}

/**
 * A default diverging ramp on a dark surface: each colour keeps its hue and chroma, but the lightness turns around, so
 * the middle (pale, for light pages) recedes a little above the land and the ends glow. Undefined on light surfaces.
 */
export function divergingOnSurface(interpolate: (t: number) => string, surface: string | undefined): ((t: number) => string) | undefined {
    const ground = surface ? d3.lab(surface) : null;
    if (!ground || !(ground.l < 50)) return undefined;
    const middle = ground.l + 18;
    const end = Math.min(80, ground.l + 55);
    return (t: number) => {
        const color = d3.hcl(interpolate(t));
        const hued = Number.isFinite(color.h) && Number.isFinite(color.c);
        return `${d3.hcl(hued ? color.h : 0, hued ? color.c : 0, middle + (end - middle) * Math.abs(2 * t - 1))}`;
    };
}

const isNumericField = (values: unknown[]) => {
    const present = values.filter(value => value !== null && value !== undefined && value !== '');
    return present.length > 0 && present.every(value => toNumber(value) !== null && typeof value !== 'boolean');
};

/**
 * A colour scale over `values` (the layer's mark values after aggregation). Numbers get a
 * sequential (or diverging) scale classed by `method`; anything else is categorical.
 */
function bivariateScale(encoding: ColorEncoding, values: unknown[], title: string, title2: string, noData = NO_DATA_COLOR): ColorScale {
    const pairs = values.filter(Array.isArray) as unknown[][];
    const tertiles = (index: number) => {
        const sorted = pairs.map(pair => toNumber(pair[index])).filter((value): value is number => value !== null).sort((a, b) => a - b);
        return sorted.length ? [d3.quantileSorted(sorted, 1 / 3)!, d3.quantileSorted(sorted, 2 / 3)!] : [0, 0];
    };
    const [x, y] = [tertiles(0), tertiles(1)];
    const schemeName = Object.keys(BIVARIATE_SCHEMES).find(name => name.toLowerCase() === encoding.scheme?.toLowerCase()) ?? 'blueRed';
    const colors = BIVARIATE_SCHEMES[schemeName];
    const bin = (value: number, cuts: number[]) => value < cuts[0] ? 0 : value < cuts[1] ? 1 : 2;
    const format = formatter(encoding.format);
    return {
        color: value => {
            if (!Array.isArray(value)) return noData;
            const [a, b] = [toNumber(value[0]), toNumber(value[1])];
            return a === null || b === null ? noData : colors[bin(b, y)][bin(a, x)];
        },
        legend: { kind: 'bivariate', title, title2, colors, ticks: x.map(value => format(value)), ticks2: y.map(value => format(value)) },
        categorical: false,
    };
}

/** `floor`: where a sequential ramp starts (0–1), for marks whose lightest colour must not read as empty. */
export function colorScale(encoding: ColorEncoding | undefined, values: unknown[], fieldName: string, fieldName2?: string, palette: Palette = {},
    options: { floor?: number } = {}): ColorScale {
    const noData = palette.noData ?? NO_DATA_COLOR;
    if (encoding?.type === 'bivariate' && encoding.field !== undefined) {
        return bivariateScale(encoding, values, encoding.title ?? fieldName, fieldName2 ?? '', noData);
    }
    if (!encoding || (encoding.field === undefined && encoding.value !== undefined) || encoding.field === undefined) {
        const fixed = encoding?.value ?? palette.single ?? DEFAULT_MARK_COLOR;
        return { color: () => fixed, legend: null, categorical: false };
    }
    const title = encoding.title ?? fieldName;
    const scheme = schemeKey(encoding.scheme);
    const categorical = encoding.type === 'categorical' || encoding.type === 'ordinal' || (encoding.type === undefined && !isNumericField(values))
        || (!!scheme && scheme in CATEGORICAL_SCHEMES);
    if (categorical) {
        const rank = new Map((palette.order ?? []).map((level, index) => [String(level).trim().toLowerCase(), index]));
        const place = (value: string) => rank.get(value.trim().toLowerCase()) ?? Infinity;
        const domain = (encoding.domain?.map(String) ?? Array.from(new Set(values.filter(value => value !== null && value !== undefined && value !== '').map(String)))
            .sort((a, b) => place(a) - place(b) || a.localeCompare(b, undefined, { numeric: true })));
        const colors = scheme && scheme in CATEGORICAL_SCHEMES ? CATEGORICAL_SCHEMES[scheme] : palette.categorical ?? CATEGORICAL_SCHEMES.tableau10;
        // A scheme the spec names is the map's own choice; otherwise values keep their session colours, which already
        // carry the layer's own colours (role names resolved in the theme).
        const session = scheme ? undefined : palette.assign?.(domain, colors, palette.surface);
        // A named scheme colours the plain values; pinned colours and role names keep their meaning.
        const pinned = Object.fromEntries(Object.entries({ ...(scheme ? palette.pins : undefined), ...encoding.colors })
            .map(([value, color]) => [value, palette.roles?.[color.trim().toLowerCase()] ?? color]));
        // "No data" and "Unknown" values are the map's no-data places: one grey and one legend entry.
        const gap = (value: string) => isMissingValue(value);
        const listed = domain.filter(value => !gap(value));
        // A ramp named for categories (ordered levels with `viridis`, say) places the levels along it, in their order.
        const ramp = scheme ? SEQUENTIAL_SCHEMES[scheme] ?? DIVERGING_SCHEMES[scheme] : undefined;
        const steps = palette.order?.length ? palette.order.map(String).filter(level => !gap(level)) : listed;
        const step = (value: string) => {
            const index = steps.findIndex(level => level.trim().toLowerCase() === value.trim().toLowerCase());
            return index >= 0 ? index : steps.length + listed.indexOf(value);
        };
        const span = Math.max(1, steps.length - 1 + listed.filter(value => step(value) >= steps.length).length);
        const start = scheme && scheme in SEQUENTIAL_SCHEMES ? 0.15 : 0;
        const along = (value: string) => { const t = start + (1 - start) * step(value) / span; return ramp!(encoding.reverse ? 1 - t : t); };
        const placed = ramp ? Object.fromEntries(listed.map(value => [value, d3.color(along(value))!.formatHex()])) : undefined;
        const ordinal = pinnedOrdinal(domain, colors, { ...placed, ...pinned, ...session });
        return {
            color: value => value === null || value === undefined || value === '' || gap(String(value)) ? noData : ordinal(String(value)),
            legend: { kind: 'categories', title, items: listed.slice(0, 24).map(value => ({ value, label: value, color: ordinal(value) })) },
            categorical: true,
            categoryDomain: domain,
            ...(listed.length < domain.length ? { gaps: true } : {}),
        };
    }
    const numbers = values.map(toNumber).filter((value): value is number => value !== null);
    const format = formatter(encoding.format, encoding.prefix, encoding.suffix);
    const fmt = (value: number) => format(value);
    if (!numbers.length) return { color: () => noData, legend: null, categorical: false };
    const diverging = encoding.type === 'diverging' || (!!scheme && scheme in DIVERGING_SCHEMES);
    const named = diverging ? (scheme && scheme in DIVERGING_SCHEMES ? DIVERGING_SCHEMES[scheme] : undefined)
        : (scheme && scheme in SEQUENTIAL_SCHEMES ? SEQUENTIAL_SCHEMES[scheme] : undefined);
    const themed = named ? undefined : diverging ? palette.diverging : palette.sequential;
    const base = named ?? themed ?? (diverging ? DIVERGING_SCHEMES.rdBu : SEQUENTIAL_SCHEMES.blues);
    // A scheme the spec names is drawn as designed. The default ramp (theme or semantics) suits the style: on a dark
    // map a sequential ramp keeps its direction with a dark end cut short of the land, and a diverging one turns its
    // lightness around so the middle recedes.
    const onDark = !!palette.surface && d3.lab(palette.surface).l < 50;
    const adapted = named ? undefined : diverging ? divergingOnSurface(base, palette.surface) : rampOnSurface(base, palette.surface);
    const interpolate = adapted ?? base;
    const ramp = (t: number) => interpolate(encoding.reverse ? 1 - t : t);
    // Built-in sequential ramps skip their near-white start so light classes stay visible on a light basemap.
    const trim = !diverging && !onDark && !(themed && palette.designed);
    const start = diverging ? 0 : Math.max(trim ? 0.12 : 0, options.floor ?? 0);
    const sequential = (t: number) => ramp(start + (1 - start) * t);
    const [min, max] = encoding.domain && encoding.domain.length >= 2
        ? [Number(encoding.domain[0]), Number(encoding.domain[encoding.domain.length - 1])]
        : (d3.extent(numbers) as [number, number]);
    // A badly skewed diverging measure (a few places far out) is classed up to its 95th percentile, unless the map chose.
    const skewed = diverging && !encoding.method && !encoding.thresholds?.length && !encoding.domain
        ? skewedBreaks(numbers, encoding.midpoint ?? (min < 0 && max > 0 ? 0 : (min + max) / 2), encoding.classes) : undefined;
    const method: ClassMethod = encoding.method ?? (encoding.thresholds || skewed ? 'threshold' : diverging ? 'continuous' : 'quantile');

    if (method === 'continuous' || method === 'log') {
        let scale: (value: number) => number;
        let legendDomain: [number, number] = [min, max];
        let midpoint: number | undefined;
        if (diverging) {
            const mid = encoding.midpoint ?? (min < 0 && max > 0 ? 0 : (min + max) / 2);
            const extent = Math.max(Math.abs(max - mid), Math.abs(mid - min)) || 1;
            scale = value => 0.5 + (value - mid) / (2 * extent);
            // The ramp is symmetric around the midpoint, so the legend is too.
            legendDomain = [mid - extent, mid + extent];
            midpoint = mid;
        } else if (method === 'log' && min > 0) {
            const log = d3.scaleLog().domain([min, max === min ? min * 10 : max]).clamp(true);
            scale = value => value > 0 ? log(value) : 0;
        } else {
            const linear = d3.scaleLinear().domain([min, max === min ? min + 1 : max]).clamp(true);
            scale = linear;
        }
        const color = (value: unknown) => {
            const number = toNumber(value);
            return number === null ? noData : sequential(Math.max(0, Math.min(1, scale(number))));
        };
        return {
            color,
            legend: { kind: 'gradient', title, stops: d3.range(0, 1.0001, 0.1).map(sequential), domain: legendDomain, format: fmt, midpoint },
            categorical: false,
        };
    }

    const classes = Math.max(2, Math.min(9, encoding.classes ?? palette.classes ?? 5));
    let breaks: number[];
    const given = encoding.thresholds?.length ? encoding.thresholds : skewed;
    if (method === 'threshold' && given?.length) breaks = given.slice().sort((a, b) => a - b);
    else if (method === 'equal') breaks = d3.range(1, classes).map(index => min + (max - min) * index / classes);
    else if (method === 'jenks') breaks = jenksBreaks(numbers, classes);
    else {
        const sorted = numbers.slice().sort((a, b) => a - b);
        breaks = d3.range(1, classes).map(index => d3.quantileSorted(sorted, index / classes) as number);
    }
    breaks = Array.from(new Set(breaks)).filter(value => Number.isFinite(value));
    const count = breaks.length + 1;
    const bounds = [min, ...breaks, max];
    // Diverging classes take their colour by side and distance from the midpoint (as many steps each side as the
    // longer side has), so equally far classes match in strength and a class spanning the midpoint is neutral.
    const mid = encoding.midpoint ?? (min < 0 && max > 0 ? 0 : (min + max) / 2);
    const below = d3.range(count).filter(index => index < count - 1 && breaks[index] <= mid).length;
    const above = d3.range(count).filter(index => index > 0 && breaks[index - 1] >= mid).length;
    const steps = Math.max(below, above, 1);
    const colors = d3.range(count).map(index => !diverging ? sequential(count === 1 ? 0.5 : index / (count - 1))
        : index < below ? sequential(0.5 - 0.5 * (below - index) / steps)
        : index >= count - above ? sequential(0.5 + 0.5 * (index - (count - above) + 1) / steps)
        : sequential(0.5));
    const threshold = d3.scaleThreshold<number, string>().domain(breaks).range(colors);
    return {
        color: value => {
            const number = toNumber(value);
            return number === null ? noData : threshold(number);
        },
        legend: {
            kind: 'classes', title, items: colors.map((color, index) => ({
                color, from: bounds[index], to: bounds[index + 1], tick: fmt(bounds[index]),
                label: index === 0 ? `< ${fmt(bounds[1])}` : index === count - 1 ? `≥ ${fmt(bounds[index])}` : `${fmt(bounds[index])} – ${fmt(bounds[index + 1])}`,
            })),
        },
        categorical: false,
    };
}

export interface SizeScale {
    size: (value: unknown) => number;
    legend: LegendModel | null;
}

/** Area-true radius (bubbles) or linear length (spikes, flows) over the layer's values. */
/** An arrow from (x0, y0) to (x1, y1) with an open head, sized to its length. */
export const arrowPath = (x0: number, y0: number, x1: number, y1: number) => {
    const length = Math.hypot(x1 - x0, y1 - y0) || 1;
    const [ux, uy] = [(x1 - x0) / length, (y1 - y0) / length];
    const head = Math.min(6, Math.max(2.5, length * 0.32));
    const wing = head * 0.6;
    return `M${x0},${y0}L${x1},${y1}M${x1 - ux * head - uy * wing},${y1 - uy * head + ux * wing}L${x1},${y1}L${x1 - ux * head + uy * wing},${y1 - uy * head - ux * wing}`;
};

/** How a size reads: a circle's radius, a spike's height, a line's width, or an arrow's length. */
export type SizeShape = 'circle' | 'spike' | 'line' | 'arrow';

/** A size domain `[low, high]` (finite, 0 ≤ low < high), or undefined. */
/** A size range in pixels, `[smallest, largest]`, with 0 ≤ smallest ≤ largest and largest > 0. */
export function validSizeRange(range: unknown): [number, number] | undefined {
    if (!Array.isArray(range) || range.length !== 2) return undefined;
    const [low, high] = range;
    return typeof low === 'number' && typeof high === 'number' && Number.isFinite(low) && Number.isFinite(high) && low >= 0 && high >= low && high > 0
        ? [low, high] : undefined;
}

export function validSizeDomain(domain: unknown): [number, number] | undefined {
    if (!Array.isArray(domain) || domain.length !== 2) return undefined;
    const [low, high] = domain;
    return typeof low === 'number' && typeof high === 'number' && Number.isFinite(low) && Number.isFinite(high) && low >= 0 && high > low
        ? [low, high] : undefined;
}

export function sizeScale(encoding: SizeEncoding | undefined, values: unknown[], fieldName: string,
    shape: SizeShape, defaults: { min: number; max: number; value: number }): SizeScale {
    if (!encoding || encoding.field === undefined) {
        const fixed = encoding?.value ?? defaults.value;
        return { size: () => fixed, legend: null };
    }
    // A spike stands for a value's magnitude; a negative one points down (MapRenderer), so changes read both ways.
    const signed = shape === 'spike';
    const numbers = values.map(toNumber).filter((value): value is number => value !== null && (signed || value >= 0)).map(value => signed ? Math.abs(value) : value);
    // A fixed domain keeps sizes comparable across maps; circles stay area-true from zero.
    const fixed = validSizeDomain(encoding.domain);
    const max = fixed?.[1] ?? d3.max(numbers) ?? 1;
    const low = shape === 'circle' ? 0 : fixed?.[0] ?? 0;
    const range = validSizeRange(encoding.range);
    const minSize = range?.[0] ?? encoding.min ?? defaults.min;
    const maxSize = range?.[1] ?? encoding.max ?? defaults.max;
    const scale = shape === 'circle'
        ? d3.scaleSqrt().domain([0, max || 1]).range([0, maxSize]).clamp(true)
        : d3.scaleLinear().domain([low, max > low ? max : low + 1]).range([minSize, maxSize]).clamp(true);
    const size = (value: unknown) => {
        const raw = toNumber(value);
        const number = raw !== null && signed ? Math.abs(raw) : raw;
        if (number === null || number < 0) return 0;
        return Math.max(shape === 'circle' && number > 0 ? minSize : 0, scale(number));
    };
    const custom = formatter(encoding.format, encoding.prefix, encoding.suffix);
    const compact = formatter(undefined, encoding.prefix, encoding.suffix);
    // Legend ticks are round numbers: keep the spec's format unless it makes them long.
    const format = (value: number) => { const label = custom(value); return label.length > 7 ? compact(value) : label; };
    const ticks = max > 0 ? niceSizeTicks(max) : [];
    return {
        size,
        legend: ticks.length ? { kind: 'sizes', title: encoding.title ?? fieldName, shape, items: ticks.map(value => ({ radius: size(value), label: format(value) })) } : null,
    };
}

/** Two or three round values up to `max` for a size legend. */
function niceSizeTicks(max: number): number[] {
    const top = Number(d3.format('.1~r')(max));
    const nice = top > max ? Number(d3.format('.2~r')(max)) : top;
    return Array.from(new Set([nice / 10, nice / 2, nice].map(value => Number(d3.format('.2~r')(value))))).filter(value => value > 0);
}
