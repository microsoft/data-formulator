// Copyright (c) Microsoft Corporation.
// Licensed under the MIT License.

/**
 * Semantic defaults for map encodings, from Flint's type system (the same one charts use).
 *
 * A field's semantic type comes from the map's `fields` block, else the session's table semantics,
 * else a guess from its name. Flint then resolves what the type implies: number format and unit,
 * aggregation (additive measures sum, rates average), and colour (sequential, or diverging around
 * a midpoint for signed measures and declared pivots). Anything the spec states wins.
 */

import { getRecommendedColorScheme, getRegistryEntry, resolveColorSchemeHint, resolveFieldSemantics } from 'flint-chart';

import { canonicalSemanticType } from '../app/fieldSemantics';
import { isBlank } from '../data/types';
import type { Aggregate, ColorEncoding, SizeEncoding } from './spec';
import { schemeKind } from './scales';

export interface FieldAnnotation {
    semanticType?: string;
    unit?: string;
    intrinsicDomain?: [number, number];
    divergingMidpoint?: number;
    /** Colours pinned to category values (Flint `colors`). */
    colors?: Record<string, string>;
    /** Ordered levels (Flint `sortOrder`): a ranked category, not identities. */
    sortOrder?: (string | number)[];
    displayName?: string;
    /**
     * The field's colour scale on maps, so maps (and a measure switch's options) of the same measure compare:
     * class breaks, or the extent the ramp spans (in equal steps). Where the map's own encoding sets a scale,
     * that wins.
     */
    thresholds?: number[];
    domain?: [number, number];
}

export interface FormatSpec { pattern?: string; prefix?: string; suffix?: string }

/** Words a column name implies about its type, most specific first. */
const NAME_HINTS: [RegExp, FieldAnnotation][] = [
    [/(^|_|\b)(change|growth|delta|diff|margin|swing|anomal)/i, { semanticType: 'PercentageChange' }],
    [/(pct|percent|share|rate|ratio|proportion)(_|\b|$)|%/i, { semanticType: 'Percentage' }],
    [/temp(erature)?(_|\b|$)/i, { semanticType: 'Temperature' }],
    [/(usd|price|cost|revenue|sales|income|gdp|salary|wage|spend|profit|budget|dollar)/i, { semanticType: 'Amount' }],
    [/(^|_)(count|num|number|population|pop|total|cases|deaths|visits|trips|orders|units)(_|\b|$)/i, { semanticType: 'Count' }],
    [/(score|rating|index)(_|\b|$)/i, { semanticType: 'Score' }],
    [/(^|_)(year)(_|$)/i, { semanticType: 'Year' }],
];

/** Units a column name carries: `gdp_usd`, `emissions_kt`, `price_eur`. */
const NAME_UNITS: [RegExp, string][] = [
    [/(^|_)usd($|_)|\$/i, 'USD'], [/(^|_)eur($|_)|€/i, 'EUR'], [/(^|_)gbp($|_)|£/i, 'GBP'],
];

const isNumber = (value: unknown) => typeof value === 'number' && Number.isFinite(value);

/** A field's annotation: declared, else guessed from its name and values. */
export function annotateField(field: string, values: unknown[], declared?: FieldAnnotation): FieldAnnotation {
    if (declared?.semanticType) return withoutContradictedDomain(declared, values);
    const numeric = values.length > 0 && values.filter(value => !isBlank(value)).every(isNumber);
    const guess = numeric ? NAME_HINTS.find(([pattern]) => pattern.test(field))?.[1] : undefined;
    const unit = declared?.unit ?? NAME_UNITS.find(([pattern]) => pattern.test(field))?.[1];
    const semanticType = guess?.semanticType ?? (numeric ? 'Number' : 'Category');
    const annotation: FieldAnnotation = { ...declared, semanticType, ...(unit ? { unit } : {}) };
    // A percentage stored as 0–1 needs its domain to format as %.
    if (semanticType === 'Percentage' && !annotation.intrinsicDomain) {
        const numbers = values.filter(isNumber) as number[];
        if (numbers.length && numbers.every(value => value >= 0 && value <= 1)) annotation.intrinsicDomain = [0, 1];
    }
    return annotation;
}

/**
 * A stored domain the values plainly exceed is dropped: an inferred `[0, 1]` on a share held as 0–100 would format
 * 30 as "3000%" and colour it as diverging around 50%. Sampling noise (a value just past a bound) is tolerated.
 */
function withoutContradictedDomain(annotation: FieldAnnotation, values: unknown[]): FieldAnnotation {
    const domain = annotation.intrinsicDomain;
    if (!domain) return annotation;
    const numbers = values.filter(isNumber) as number[];
    if (!numbers.length) return annotation;
    const [low, high] = domain;
    const slack = Math.abs(high - low) * 0.05;
    if (numbers.every(value => value >= low - slack && value <= high + slack)) return annotation;
    const { intrinsicDomain: _dropped, ...rest } = annotation;
    return rest;
}

/** `life_expectancy` → "Life expectancy". */
export const humanize = (field: string): string => {
    const words = field.replace(/([a-z])([A-Z])/g, '$1 $2').replace(/[_-]+/g, ' ').trim();
    return words ? words.charAt(0).toUpperCase() + words.slice(1) : field;
};

export interface ResolvedField {
    /** Legend and tooltip label: display name, else the humanized field, with its unit. */
    label: string;
    /** Number format: a declared Year, Rank, ID or other naming number reads as a plain integer (2020, not 2,020). */
    format?: FormatSpec;
    aggregate?: Aggregate;
    colorType: 'sequential' | 'diverging' | 'categorical';
    midpoint?: number;
    /** Flint's recommended (Vega) scheme name, used when no theme sets the ramps. */
    scheme?: string;
    /** The field's declared colour scale (FieldAnnotation thresholds / domain). */
    thresholds?: number[];
    domain?: [number, number];
    /** Additive measures (counts, amounts) make misleading choropleths; rates do not. */
    additive: boolean;
    /** Colours pinned to category values. */
    colors?: Record<string, string>;
}

const UNIT_LABELS: Record<string, string> = { USD: 'US$', EUR: '€', GBP: '£' };

/** Types whose numbers are names, not amounts, show plain (2022, not 2,022): only when declared, never guessed. */
const PLAIN_NUMBER_TYPES = new Set([
    'Year', 'Quarter', 'Month', 'Week', 'Day', 'Hour', 'Decade', 'YearMonth', 'YearQuarter', 'YearWeek',
    'ID', 'ZipCode', 'Rank',
]);

export function resolveField(field: string, values: unknown[], declared?: FieldAnnotation): ResolvedField {
    const annotation = annotateField(field, values, declared);
    const plainInteger = PLAIN_NUMBER_TYPES.has(canonicalSemanticType(declared?.semanticType) ?? '');
    const type = annotation.semanticType ?? 'Unknown';
    let semantics: ReturnType<typeof resolveFieldSemantics> | null = null;
    try { semantics = resolveFieldSemantics(annotation as never, field, values as never[]); } catch { semantics = null; }
    const entry = getRegistryEntry(type);
    const numeric = (entry?.visEncodings ?? []).includes('quantitative') && values.some(isNumber);
    let colorType: ResolvedField['colorType'] = numeric ? 'sequential' : 'categorical';
    let midpoint: number | undefined;
    if (numeric) {
        try {
            const hint = resolveColorSchemeHint(type, annotation as never, values as never[]);
            if (hint.type === 'diverging') { colorType = 'diverging'; midpoint = hint.divergingMidpoint; }
        } catch { /* keep sequential */ }
    }
    let scheme: string | undefined;
    try {
        const distinct = new Set(values.map(String)).size;
        scheme = getRecommendedColorScheme(type, numeric ? 'quantitative' : 'nominal', distinct, field, values as never[],
            { type: colorType }).scheme;
    } catch { scheme = undefined; }
    const aggregation = semantics?.aggregationDefault;
    const unit = annotation.unit && !['USD', 'EUR', 'GBP'].includes(annotation.unit.toUpperCase()) ? annotation.unit : undefined;
    // A guessed name drops a trailing unit word ("Nuclear electricity twh") since the unit follows in parentheses.
    const unitWord = annotation.unit?.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
    const name = annotation.displayName ?? (unitWord ? humanize(field).replace(new RegExp(`\\s+${unitWord}$`, 'i'), '') : humanize(field));
    const currency = annotation.unit ? UNIT_LABELS[annotation.unit.toUpperCase()] : undefined;
    // Flint guesses a share stored as 0–1 when most values are under 1 (most countries hold under 1% of papers); a
    // value well past 1 says it is held as 0–100, so a fraction format (46 → "4600%") is dropped.
    let format = plainInteger ? { pattern: 'd' } : semantics?.tooltipFormat ?? semantics?.format;
    if (format?.pattern?.includes('%') && values.some(value => isNumber(value) && Math.abs(value as number) > 1.05)) {
        const { pattern: _fraction, ...rest } = format;
        format = rest;
    }
    return {
        label: unit && !name.toLowerCase().includes(unit.toLowerCase()) ? `${name} (${unit})` : currency && !/\$|€|£/.test(name) ? `${name} (${currency})` : name,
        format,
        aggregate: aggregation === 'sum' ? 'sum' : aggregation === 'average' ? 'mean' : undefined,
        colorType, midpoint, scheme,
        ...(annotation.thresholds?.length ? { thresholds: annotation.thresholds } : {}),
        ...(annotation.domain ? { domain: annotation.domain } : {}),
        additive: entry?.aggRole === 'additive' || entry?.aggRole === 'signed-additive',
        ...(annotation.colors ? { colors: annotation.colors } : {}),
    };
}

/** Flint (Vega) scheme names → this renderer's d3 schemes. */
const SCHEME_NAMES: Record<string, string> = {
    blues: 'blues', reds: 'reds', oranges: 'oranges', purples: 'purples', greens: 'greens', greys: 'greys', viridis: 'viridis',
    goldgreen: 'ylGn', yelloworangebrown: 'ylOrBr', yelloworangered: 'ylOrRd', redblue: 'rdBu', blueorange: 'blueOrange',
    tableau10: 'tableau10', tableau20: 'tableau10', set2: 'set2', set3: 'set3', category10: 'category10',
};
export const schemeFromFlint = (name: string | undefined) => name ? SCHEME_NAMES[name.toLowerCase()] : undefined;

/**
 * Flint's unit (prefix/suffix) and percent pattern, and plain integers for years and ids; other patterns (`,d`,
 * `,.2f`) give way to the map's compact numbers, which keep legends short ("$1.2M").
 */
export const keptPattern = (pattern: string | undefined) => pattern && (pattern.includes('%') || pattern === 'd') ? pattern : undefined;

function semanticFormat(encoding: { prefix?: string; suffix?: string }, resolved: ResolvedField) {
    const format = resolved.format;
    if (!format) return {};
    const pattern = keptPattern(format.pattern);
    return {
        ...(pattern ? { format: pattern } : {}),
        prefix: encoding.prefix ?? format.prefix,
        suffix: encoding.suffix ?? format.suffix,
    };
}

/** Fill in what the spec leaves unsaid about a colour encoding. */
export function colorDefaults(encoding: ColorEncoding, resolved: ResolvedField): ColorEncoding {
    // A one-way scheme the map names keeps the scale one-way, whatever the values' sign suggests (altitude with a -69).
    const named = schemeKind(encoding.scheme);
    const diverging = encoding.type === undefined && resolved.colorType === 'diverging' && named !== 'sequential' && named !== 'categorical';
    return {
        ...encoding,
        ...(diverging ? { type: 'diverging' as const, midpoint: encoding.midpoint ?? resolved.midpoint } : {}),
        ...(encoding.type === undefined && resolved.colorType === 'categorical' ? { type: 'categorical' as const } : {}),
        aggregate: encoding.aggregate ?? resolved.aggregate,
        title: encoding.title ?? resolved.label,
        ...(resolved.colors && !encoding.colors ? { colors: resolved.colors } : {}),
        // The field's own scale, unless the encoding sets one: breaks as given, or equal steps over its extent.
        ...(!encoding.thresholds && !encoding.domain && resolved.thresholds
            ? { thresholds: resolved.thresholds, method: encoding.method ?? 'threshold' as const } : {}),
        ...(!encoding.thresholds && !encoding.domain && !resolved.thresholds && resolved.domain
            ? { domain: resolved.domain, method: encoding.method ?? (diverging ? 'continuous' as const : 'equal' as const) } : {}),
        ...(encoding.format === undefined ? semanticFormat(encoding, resolved) : {}),
    };
}

export function sizeDefaults(encoding: SizeEncoding, resolved: ResolvedField): SizeEncoding {
    return {
        ...encoding,
        aggregate: encoding.aggregate ?? resolved.aggregate,
        title: encoding.title ?? resolved.label,
        ...(encoding.format === undefined ? semanticFormat(encoding, resolved) : {}),
    };
}
