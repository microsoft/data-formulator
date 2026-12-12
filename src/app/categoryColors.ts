// Copyright (c) Microsoft Corporation.
// Licensed under the MIT License.

/**
 * Session category colours: a value of a category (a country, a party, a product) keeps one colour
 * across the session's charts, maps and apps, so a follow-up chart that adds values does not recolour
 * the ones readers have already learned (China stays blue when Japan joins it).
 *
 * - Pinned colours (a field's `colors`) win, and apply wherever the same kind of field appears in the
 *   session, in any table. A pin is hex (a thing's own colour, such as a party's) or a role name
 *   (`positive`, `negative`, `neutral`: what the value means), resolved in each chart's theme.
 * - Values with a role (Other, Total, missing answers) take the theme's colours for those roles.
 * - Two-sided fields (true/false, yes/no) follow one fixed rule in every field: true takes the theme's
 *   first strong colour, false its second.
 * - Ordered levels (a field's sortOrder) take fixed places on one ramp; role names on levels set its ends.
 * - Other values (identities) take a rank among the theme's strong colours (no greys, nothing too close
 *   to the surface or to a stronger colour), from a solve over every chart that colours them
 *   (solveCategoryColors). Fields share ranks when their values overlap and their semantic type or name
 *   matches. The solve is functional, with the previous answer as a preference: values keep their ranks
 *   unless two drawn together would clash, deleting a chart never moves a value still drawn, and values
 *   never drawn together may share a rank once the strong colours run out.
 */

import * as d3 from 'd3';
import { scheme as vegaScheme } from 'vega';

import { isBlank, MISSING_LABELS } from '../data/types';

/** For each field (its name and semantic type, see fieldKey), each value's rank among the theme's strong colours. */
export type CategoryAssignment = Record<string, Record<string, number>>;

/** Pinned colours by kind, and value pins that are the same wherever they were set. */
export interface SessionPins {
    byKind: Record<string, Record<string, string>>;
    byValue: Record<string, string>;
}

export interface SessionCategoryColors {
    assignment: CategoryAssignment;
    pins: SessionPins;
}

export const EMPTY_CATEGORY_COLORS: SessionCategoryColors = { assignment: {}, pins: { byKind: {}, byValue: {} } };

/** A chart (or map, or app chart) giving a field's values identity colours: what the solve sees. */
export interface ColorUse {
    field: string;
    semanticType?: string;
    /** The values it colours, as value keys. */
    values: string[];
    /** How many strong colours its theme has: the solve plans each scope for the fewest, so every rank shows everywhere. */
    room?: number;
    /** How many identity colours its theme has in all, the weaker ones after the strong (identityColors). */
    wide?: number;
    /** Pairs of ranks whose colours look alike in its theme (a weaker colour and one it resembles): never drawn together. */
    near?: [number, number][];
    /**
     * The session's answer for a field, as context for a map or app solving on its own: it links scopes and offers
     * previous ranks, but its values are not drawn together and take no ranks of their own.
     */
    context?: boolean;
}

/** The session's answer as context uses, so a map or app solving its own values links them to the session's fields. */
export function contextUses(assignment: CategoryAssignment): ColorUse[] {
    return Object.entries(assignment).map(([member, ranks]) => {
        const [field, semanticType] = member.split('|');
        return { field, ...(semanticType ? { semanticType } : {}), values: Object.keys(ranks), context: true };
    });
}

/** The ranks the solve plans for: the strong colours of Vega's palette, which most themes match or exceed. */
export const STRONG_COLORS = 8;

/**
 * A chart with more values than its theme's identity colours reuses them, so each value keeps its session colour;
 * past this many rounds colour cannot tell values apart anyway, and the chart keeps its own palette.
 */
export const RECYCLE_ROUNDS = 3;

/** A field as the solve knows it: its name and semantic type. */
export const fieldKey = (field: string, semanticType?: string) => `${field.trim().toLowerCase()}|${semanticType ?? ''}`;

/** The parts of a field annotation that decide its colours. */
export interface CategoryAnnotation {
    semanticType?: string;
    sortOrder?: unknown[];
    colors?: Record<string, string>;
    /**
     * How a view reads the values (not stored with the field): `scale` when its colour channel is ordinal or names a
     * ramp scheme, so the levels take places on one ramp in their order.
     */
    reading?: 'scale';
}

/** Vega's categorical palette: what a chart without a theme draws with. */
export const DEFAULT_CATEGORY_PALETTE = ['#4c78a8', '#f58518', '#e45756', '#72b7b2', '#54a24b', '#eeca3b', '#b279a2', '#ff9da6', '#9d755d', '#bab0ac'];

/** Fields that name the same kind of thing in any table share colours; other fields by their column name. */
const ENTITY_TYPES = new Set(['Country', 'State', 'City', 'Region', 'Address', 'ZipCode']);

/** Types whose values are amounts, times or ranks: coloured by ramps, not identities. */
const NOT_IDENTITIES = new Set([
    'DateTime', 'Date', 'Time', 'Timestamp', 'Year', 'Quarter', 'Month', 'Week', 'Day', 'Hour', 'YearMonth', 'YearQuarter',
    'YearWeek', 'Decade', 'Duration', 'Quantity', 'Count', 'Amount', 'Price', 'Percentage', 'Temperature', 'Profit',
    'PercentageChange', 'Sentiment', 'Correlation', 'Rank', 'ID', 'Score', 'Latitude', 'Longitude', 'Range', 'Number',
]);

/** Values charts colour by their role (other, total, missing): never given an identity colour. */
const VALUE_ROLES: Record<'other' | 'total' | 'missing', string[]> = {
    other: ['other', 'others', 'all other', 'all others', 'rest of world', 'rest of the world', 'remainder'],
    total: ['total', 'grand total'],
    missing: MISSING_LABELS,
};
type ValueRole = keyof typeof VALUE_ROLES;
const VALUE_ROLE = new Map(Object.entries(VALUE_ROLES).flatMap(([role, keys]) => keys.map(key => [key, role as ValueRole])));
const ROLE_VALUES = new Set(VALUE_ROLE.keys());

export const valueKey = (value: unknown) => String(value).trim().toLowerCase();

const BOOLEAN_WORDS: Record<string, boolean> = { true: true, false: false, yes: true, no: false };
/** Codes that read as true/false only as a pair (Y and N) or in a Boolean field; 1/0 only in a Boolean field. */
const BOOLEAN_CODES: [string, string, boolean][] = [['y', 'n', false], ['t', 'f', false], ['1', '0', true]];

/**
 * Each value's side (true for true/yes, false for false/no) when every value of the field is two-sided,
 * else undefined. Such fields take one fixed rule in every chart, whatever the field is called.
 */
export function booleanSides(keys: string[], semanticType?: string): Record<string, boolean> | undefined {
    if (!keys.length) return undefined;
    const typed = semanticType === 'Boolean';
    const sides: Record<string, boolean> = {};
    for (const key of keys) {
        if (key in BOOLEAN_WORDS) { sides[key] = BOOLEAN_WORDS[key]; continue; }
        const code = BOOLEAN_CODES.find(([yes, no]) => key === yes || key === no);
        if (!code) return undefined;
        const [yes, no, typedOnly] = code;
        if (!typed && (typedOnly || !(keys.includes(yes) && keys.includes(no)))) return undefined;
        sides[key] = key === yes;
    }
    return sides;
}

export function categoryKind(field: string, semanticType?: string): string {
    return semanticType && ENTITY_TYPES.has(semanticType) ? semanticType : `field:${field.trim().toLowerCase()}`;
}

const isCssColor = (color: unknown): color is string => typeof color === 'string' && !!d3.color(color);

/** Flint's status roles: what a value means, resolved to a colour in each chart's theme. */
export const COLOR_ROLES = ['positive', 'negative', 'neutral'] as const;
export type ColorRole = typeof COLOR_ROLES[number];
export const isColorRole = (color: unknown): color is ColorRole =>
    typeof color === 'string' && (COLOR_ROLES as readonly string[]).includes(color.trim().toLowerCase());
/** A pinned colour: hex (the thing's own colour) or a role name. */
const isPin = (color: unknown): color is string => isColorRole(color) || isCssColor(color);

/** What a theme gives category colours: its strong colours, its surface, its role colours, and a ramp for ordered levels. */
export interface CategoryInk {
    palette: readonly string[];
    /** The theme's own background: colours rank against it, so a rank names the same colour wherever it is drawn. */
    surface: string;
    /** What the colours are drawn on, when not the theme's surface (a map's land): it only moves a colour that would vanish there. */
    ground?: string;
    roles: Record<ColorRole, string>;
    /** Colours for values with a role: Other, Total, and missing answers (Unknown, N/A). */
    valueRoles: Record<ValueRole, string>;
    /** Stops for ordered levels without a good or bad end, first level first. */
    ordinal: readonly string[];
}

const DEFAULT_ROLES: Record<ColorRole, string> = { positive: '#4c78a8', negative: '#e45756', neutral: '#9e9e9e' };
const DEFAULT_VALUE_ROLES: Record<ValueRole, string> = { other: '#a8a8a8', total: '#4d4d4d', missing: '#d0d0d0' };
const DEFAULT_ORDINAL = ['#c6dbef', '#6baed6', '#2171b5', '#08306b'];
const REFERENCE_RED = '#d62728';

const rampStops = (ramp: unknown): string[] | undefined => {
    const stops = (ramp as { stops?: unknown[] } | undefined)?.stops;
    const valid = Array.isArray(stops) ? stops.filter(isCssColor) : [];
    return valid.length >= 2 ? valid : undefined;
};

/**
 * A theme's role colours: its status colours, else the ends of its diverging ramp (or the points at 1/4 and 3/4
 * when those are more saturated), the end nearer red being negative; else a fixed set close to Vega's.
 */
export function themeRoles(theme: Record<string, any> | undefined): Record<ColorRole, string> {
    const series = theme?.ink?.series ?? {};
    const status = series.status ?? {};
    const neutral = isCssColor(status.neutral) ? status.neutral : isCssColor(series.roles?.missing) ? series.roles.missing : DEFAULT_ROLES.neutral;
    if (isCssColor(status.positive) && isCssColor(status.negative)) return { positive: status.positive, negative: status.negative, neutral };
    const diverging = rampStops(series.diverging);
    if (!diverging) return { ...DEFAULT_ROLES, neutral };
    const at = d3.piecewise(d3.interpolateLab, diverging);
    const chroma = (t: number) => d3.hcl(at(t)).c || 0;
    const [low, high] = chroma(0) + chroma(1) >= chroma(0.25) + chroma(0.75) ? [0, 1] : [0.25, 0.75];
    const [a, b] = [d3.color(at(low))!.formatHex(), d3.color(at(high))!.formatHex()];
    return deltaE(a, REFERENCE_RED) <= deltaE(b, REFERENCE_RED) ? { positive: b, negative: a, neutral } : { positive: a, negative: b, neutral };
}

/** Everything category colours read from a chart theme (Vega's defaults for none). */
export function themeCategoryInk(theme: Record<string, any> | undefined): CategoryInk {
    const series = theme?.ink?.series ?? {};
    const palette = (series.categoricalExtended ?? series.categorical) as string[] | undefined;
    const surface = theme?.ink?.surface?.plot ?? theme?.ink?.surface?.canvas;
    return {
        palette: palette?.length ? palette : DEFAULT_CATEGORY_PALETTE,
        surface: isCssColor(surface) ? surface : '#ffffff',
        roles: themeRoles(theme),
        valueRoles: Object.fromEntries((Object.keys(DEFAULT_VALUE_ROLES) as ValueRole[])
            .map(role => [role, isCssColor(series.roles?.[role]) ? series.roles[role] : DEFAULT_VALUE_ROLES[role]])) as Record<ValueRole, string>,
        ordinal: rampStops(series.ordinal) ?? rampStops(series.sequential) ?? DEFAULT_ORDINAL,
    };
}

const fullInk = (ink: Partial<CategoryInk> | undefined): CategoryInk => ({
    palette: ink?.palette?.length ? ink.palette : DEFAULT_CATEGORY_PALETTE,
    surface: ink?.surface && isCssColor(ink.surface) ? ink.surface : '#ffffff',
    roles: { ...DEFAULT_ROLES, ...ink?.roles },
    valueRoles: { ...DEFAULT_VALUE_ROLES, ...ink?.valueRoles },
    ordinal: ink?.ordinal?.length ? ink.ordinal : DEFAULT_ORDINAL,
    ...(ink?.ground && isCssColor(ink.ground) ? { ground: ink.ground } : {}),
});

/** Whether a colour stands out from what it is drawn on: by hue as well as lightness, as a fill does on a map's land. */
const legible = (color: string, ground: string | undefined) => !ground || deltaE(color, ground) >= 20;

/**
 * Every pinned colour in the session's field annotations, by kind and (where unambiguous) by value. Pins are hex or
 * role names; only hex follows a value into other fields, since what a role means depends on the field.
 */
export function sessionPins(tables: { fields?: Record<string, CategoryAnnotation & { authored?: CategoryAnnotation }> }[]): SessionPins {
    const byKind: Record<string, Record<string, string>> = {};
    const seen: Record<string, Set<string>> = {};
    for (const table of tables) {
        for (const [field, info] of Object.entries(table.fields ?? {})) {
            const merged = { ...info, ...info.authored };
            if (!merged.colors) continue;
            const kind = categoryKind(field, merged.semanticType);
            for (const [value, color] of Object.entries(merged.colors)) {
                if (!isPin(color)) continue;
                const key = valueKey(value);
                (byKind[kind] ??= {})[key] = color;
                // A role name marks the value as never following: a value pinned by role anywhere is ambiguous elsewhere.
                (seen[key] ??= new Set()).add(isColorRole(color) ? `role:${color}` : d3.color(color)!.formatHex());
            }
        }
    }
    const byValue: Record<string, string> = {};
    for (const [key, colors] of Object.entries(seen)) {
        const [only] = [...colors];
        if (colors.size === 1 && !only.startsWith('role:')) byValue[key] = only;
    }
    return { byKind, byValue };
}

const deltaE = (a: string, b: string) => {
    const [x, y] = [d3.lab(a), d3.lab(b)];
    return Math.hypot(x.l - y.l, x.a - y.a, x.b - y.b);
};

/**
 * The palette's slots that can carry an identity: coloured (not grey), clear of the surface, and
 * distinct from every stronger slot before them.
 */
export function colorPool(palette: readonly string[], surface = '#ffffff', rejected?: Record<number, string>): { slot: number; color: string }[] {
    const ground = d3.lab(surface);
    const pool: { slot: number; color: string }[] = [];
    palette.forEach((color, slot) => {
        if (!isCssColor(color)) { if (rejected) rejected[slot] = 'not a colour'; return; }
        const hcl = d3.hcl(color);
        if (!(hcl.c >= 20)) { if (rejected) rejected[slot] = 'grey (low chroma)'; return; }
        if (Math.abs(hcl.l - ground.l) < 18) { if (rejected) rejected[slot] = 'too close to the surface'; return; }
        const twin = pool.find(item => deltaE(item.color, color) < 18);
        if (twin) { if (rejected) rejected[slot] = `too close to slot ${twin.slot}`; return; }
        pool.push({ slot, color });
    });
    return pool;
}

/**
 * Every colour that can carry an identity, strongest first: the strong pool (colorPool), then the palette's weaker
 * colours (near the surface, or near a stronger one), never its greys, which read as missing or other. The weaker ones
 * serve only when the strong ones run out in a chart, and never beside a colour they resemble.
 */
export function identityColors(palette: readonly string[], surface = '#ffffff'): { colors: { slot: number; color: string }[]; strong: number } {
    const rejected: Record<number, string> = {};
    const strong = colorPool(palette, surface, rejected);
    const weaker = palette.map((color, slot) => ({ slot, color }))
        .filter(item => rejected[item.slot] && rejected[item.slot] !== 'not a colour' && !rejected[item.slot].startsWith('grey'));
    return { colors: [...strong, ...weaker], strong: strong.length };
}
export type CategoryReason = 'pinned-field' | 'pinned-kind' | 'pinned-value' | 'role' | 'boolean' | 'ordered' | 'kept' | 'moved' | 'provisional' | 'theme';

/** What sessionValueColors decided and why, value by value (for /dev/colors). */
export interface CategoryTrace {
    kind?: string;
    /** Why the chart's unpinned values keep the theme's colours, when they do. */
    skipped?: string;
    /** Where it stepped aside: the chart picks its own colours, the field is not an identity, or too many values. */
    skippedAt?: 'chart' | 'not-identity' | 'too-many';
    values: Record<string, { reason: CategoryReason; color?: string; slot?: number; note?: string }>;
}

/** The levels a field's colours follow in order: its sortOrder, unless its type is coloured as an amount or a time. */
function orderedLevels(annotation: CategoryAnnotation | undefined): string[] | undefined {
    const order = annotation?.sortOrder;
    if (!Array.isArray(order) || !order.length) return undefined;
    const type = annotation?.semanticType;
    if (type && NOT_IDENTITIES.has(type) && type !== 'Range') return undefined;
    return [...new Set(order.map(valueKey))];
}

/**
 * Each level's colour on one ramp. With role names on levels, the ramp runs from the theme's positive colour through
 * neutral to negative, the named levels at their roles (one named end makes the far end the other); otherwise it is the
 * theme's ordinal ramp, both ends kept clear of the surface.
 */
function levelColors(levels: string[], anchors: Record<string, ColorRole>, ink: CategoryInk): string[] {
    const n = levels.length;
    const hex = (color: string) => d3.color(color)!.formatHex();
    const find = (role: ColorRole) => levels.findIndex(level => anchors[level] === role);
    let good = find('positive'), bad = find('negative');
    if (good >= 0 || bad >= 0) {
        if (bad < 0) bad = good < n / 2 ? n - 1 : 0;
        if (good < 0) good = bad < n / 2 ? n - 1 : 0;
        const named = find('neutral');
        const pivot = named >= 0 ? named : (good + bad) / 2;
        // Each side runs from a pale tint of its end to the end itself, as a diverging scheme does: a level between the
        // ends leans to its side rather than toward grey, which reads as missing. Only a level at the pivot is neutral.
        const side = (pole: string) => {
            const end = d3.hcl(pole);
            return d3.interpolateHcl(d3.hcl(end.h, Math.max(15, end.c * 0.35), Math.max(end.l, 88)), end);
        };
        const [toGood, toBad] = [side(ink.roles.positive), side(ink.roles.negative)];
        return levels.map((_, i) => {
            const towardBad = (i - pivot) * (bad - pivot) >= 0;
            const span = (towardBad ? bad : good) - pivot;
            const share = span === 0 ? 0 : Math.max(0, Math.min(1, (i - pivot) / span));
            return share === 0 ? hex(ink.roles.neutral) : hex((towardBad ? toBad : toGood)(share));
        });
    }
    const ramp = d3.piecewise(d3.interpolateLab, [...ink.ordinal]);
    const ground = d3.lab(ink.surface).l;
    const clear = (t: number) => Math.abs(d3.lab(ramp(t)).l - ground) >= 18;
    let low = 0, high = 1;
    while (low < 0.45 && !clear(low)) low += 0.05;
    while (high > 0.55 && !clear(high)) high -= 0.05;
    return levels.map((_, i) => hex(ramp(n === 1 ? high : low + (high - low) * i / (n - 1))));
}

/** What a field's values come to before identity colours: pins, role values, and the field's own rules. */
interface Prepared {
    domain: Map<string, string>;
    colors: Record<string, string>;
    /** Colours already given in this chart, which identity colours keep clear of. */
    used: string[];
    /** Values still to colour as identities. */
    open: string[];
    ink: CategoryInk;
    /** The field's own rule (two-sided, ordered) coloured it: no identity colours. */
    settled: boolean;
    /** Why the field is not an identity (amounts, times, numbers). */
    notIdentity?: string;
    /** Colours pinned for this kind of field anywhere in the session. */
    kindColors: string[];
}

function prepare(session: SessionCategoryColors, field: string, annotation: CategoryAnnotation | undefined, values: unknown[],
    themeInk: Partial<CategoryInk> | undefined, trace?: CategoryTrace): Prepared | undefined {
    const ink = fullInk(themeInk);
    const resolve = (pin: string) => isColorRole(pin) ? ink.roles[pin.trim().toLowerCase() as ColorRole] : pin;
    const kind = categoryKind(field, annotation?.semanticType);
    if (trace) trace.kind = kind;
    const domain = new Map<string, string>();
    for (const value of values) {
        if (isBlank(value)) continue;
        const key = valueKey(value);
        if (key && !domain.has(key)) domain.set(key, String(value));
    }
    if (!domain.size) return undefined;
    const note = (key: string, entry: CategoryTrace['values'][string]) => { if (trace) trace.values[domain.get(key)!] = entry; };
    const own = Object.fromEntries(Object.entries(annotation?.colors ?? {}).map(([value, color]) => [valueKey(value), color]));
    const kindPins = session.pins.byKind[kind] ?? {};
    const colors: Record<string, string> = {};
    const used: string[] = [];
    const open: string[] = [];
    // Two-sided values (true/false, yes/no) take the theme's first two strong colours, true first, in every chart and
    // field, and a pin on one boolean field does not follow "true" into others. Missing answers (Unknown, N/A) do not
    // make a field less two-sided: they keep the theme's colour for their role.
    const scale = annotation?.reading === 'scale';
    const sides = scale ? undefined : booleanSides([...domain.keys()].filter(key => !ROLE_VALUES.has(key)), annotation?.semanticType);
    // Ordered levels take fixed places on one ramp; role names on levels say which end is good rather than pin a colour.
    // A view that reads the values as a scale without a sort order takes their natural order.
    const leveled = !(annotation?.semanticType && NOT_IDENTITIES.has(annotation.semanticType) && annotation.semanticType !== 'Range');
    const ordered = sides ? undefined : orderedLevels(annotation) ?? (scale && leveled
        ? [...domain.keys()].filter(key => !ROLE_VALUES.has(key)).sort((a, b) => a.localeCompare(b, undefined, { numeric: true })) : undefined);
    const anchors: Record<string, ColorRole> = {};
    if (ordered) {
        for (const level of ordered) {
            const pin = [own[level], kindPins[level]].find(isPin);
            if (isColorRole(pin)) anchors[level] = pin.trim().toLowerCase() as ColorRole;
        }
    }
    // A sort order alone only orders (a legend by count, say); levels take a ramp when something says they form a scale:
    // a good or bad end named on them (a lone `neutral`, as on a catch-all "Other", is only a grey), bins and bands
    // (Range), or a view that reads them as a scale.
    const ends = Object.values(anchors).some(role => role === 'positive' || role === 'negative');
    const levels = ordered && (ends || annotation?.semanticType === 'Range' || scale) ? ordered : undefined;
    for (const [key, value] of domain) {
        const sources = [own[key], kindPins[key], sides || levels ? undefined : session.pins.byValue[key]];
        const index = sources.findIndex(isPin);
        if (index >= 0 && !(levels && anchors[key])) {
            const color = resolve(sources[index]!);
            colors[value] = color; used.push(color);
            note(key, { reason: (['pinned-field', 'pinned-kind', 'pinned-value'] as const)[index], color,
                ...(isColorRole(sources[index]) ? { note: `role ${sources[index]}` } : {}) });
        } else if (VALUE_ROLE.has(key)) {
            const role = VALUE_ROLE.get(key)!;
            colors[value] = ink.valueRoles[role];
            note(key, { reason: 'role', color: ink.valueRoles[role], note: role });
        } else open.push(key);
    }
    const kindColors = Object.values(kindPins).filter(isPin).map(resolve);
    if (sides) {
        if (trace) trace.kind = 'two-sided';
        const pool = colorPool(ink.palette, ink.surface);
        for (const key of open) {
            const preferred = sides[key] ? 0 : 1;
            // The side's own colour, unless a pinned colour in this chart is too close to it.
            const item = [...pool.slice(preferred), ...pool.slice(0, preferred)]
                .find(candidate => legible(candidate.color, ink.ground) && used.every(color => deltaE(color, candidate.color) >= 15))
                ?? pool[preferred];
            if (!item) { note(key, { reason: 'theme', note: 'the theme has too few usable colours' }); continue; }
            colors[domain.get(key)!] = item.color;
            used.push(item.color);
            note(key, { reason: 'boolean', color: item.color, slot: pool.indexOf(item), ...(item !== pool[preferred] ? { note: `colour ${preferred + 1} is too close to a pinned colour` } : {}) });
        }
        return { domain, colors, used, open, ink, settled: true, kindColors };
    }
    if (levels) {
        if (trace) trace.kind = 'ordered';
        const ramp = levelColors(levels, anchors, ink);
        const roles = Object.keys(anchors).length > 0;
        for (const key of open) {
            const index = levels.indexOf(key);
            if (index < 0) { note(key, { reason: 'theme', note: 'not in the field\'s sort_order' }); continue; }
            colors[domain.get(key)!] = ramp[index];
            note(key, { reason: 'ordered', color: ramp[index],
                note: `level ${index + 1} of ${levels.length}${anchors[key] ? `, the ${anchors[key]} end` : roles ? '' : ', ordinal ramp'}` });
        }
        return { domain, colors, used, open, ink, settled: true, kindColors };
    }
    const notIdentity = annotation?.semanticType && NOT_IDENTITIES.has(annotation.semanticType) ? `${annotation.semanticType} values are amounts, times or ranks`
        : [...domain.values()].every(value => value.trim() !== '' && Number.isFinite(Number(value))) ? 'every value is a number' : undefined;
    return { domain, colors, used, open, ink, settled: false, notIdentity, kindColors };
}

/**
 * The values a chart gives identity colours, for the solve: undefined when it gives none (its field has its own
 * rule, is not an identity, or has more values than RECYCLE_ROUNDS rounds of the theme's identity colours, so the
 * chart's palette serves).
 */
export function colorUse(session: SessionCategoryColors | undefined, field: string, annotation: CategoryAnnotation | undefined,
    values: unknown[], themeInk?: Partial<CategoryInk>): ColorUse | undefined {
    const prepared = prepare(session ?? EMPTY_CATEGORY_COLORS, field, annotation, values, themeInk);
    if (!prepared || prepared.settled || prepared.notIdentity || !prepared.open.length) return undefined;
    const { colors, strong } = identityColors(prepared.ink.palette, prepared.ink.surface);
    if (prepared.open.length > colors.length * RECYCLE_ROUNDS) return undefined;
    const near: [number, number][] = [];
    for (let weak = strong; weak < colors.length; weak++) {
        for (let other = 0; other < colors.length; other++) if (other !== weak && deltaE(colors[weak].color, colors[other].color) < 18) near.push([weak, other]);
    }
    return { field, ...(annotation?.semanticType ? { semanticType: annotation.semanticType } : {}), values: [...prepared.open].sort(), room: strong, wide: colors.length,
        ...(near.length ? { near } : {}) };
}

/**
 * Colours for a categorical field's values in one chart. Pins, role values, two-sided and ordered fields follow
 * their rules; identities take their ranks from the session's solve, in this chart's theme. A rank this chart
 * cannot use (its theme has fewer strong colours, a value drawn with it holds it, or a pin is too close) moves to a
 * free colour for this chart only; a value the solve has not seen yet takes a free colour until it has.
 */
export function sessionValueColors(session: SessionCategoryColors | undefined, field: string, annotation: CategoryAnnotation | undefined,
    values: unknown[], themeInk?: Partial<CategoryInk>, trace?: CategoryTrace,
): { colors?: Record<string, string> } {
    if (!session) return {};
    const prepared = prepare(session, field, annotation, values, themeInk, trace);
    if (!prepared) return {};
    const { domain, colors, used, open, ink, settled, notIdentity, kindColors } = prepared;
    const result = () => Object.keys(colors).length ? { colors } : {};
    if (settled) return result();
    const note = (key: string, entry: CategoryTrace['values'][string]) => { if (trace) trace.values[domain.get(key)!] = entry; };
    const { colors: pool, strong } = notIdentity ? { colors: [], strong: 0 } : identityColors(ink.palette, ink.surface);
    if (!open.length || !pool.length || open.length > pool.length * RECYCLE_ROUNDS) {
        if (trace && open.length) {
            trace.skipped = notIdentity ?? (pool.length ? `${open.length} values, more than ${RECYCLE_ROUNDS} rounds of the theme's ${pool.length} usable colours` : 'the theme has no usable colours');
            trace.skippedAt = notIdentity ? 'not-identity' : 'too-many';
            for (const key of open) note(key, { reason: 'theme' });
        }
        return result();
    }

    const ranks = session.assignment[fieldKey(field, annotation?.semanticType)] ?? {};
    const owned = new Set(Object.values(ranks));
    const taken = new Set<number>();
    // More values than colours: values share colours (the solve picked which), so a held colour is no reason to move.
    const recycle = open.length > pool.length;
    const holders = new Map<number, number>();
    // A colour close to a pinned one (in this chart, or for this kind anywhere in the session) would read as that value.
    const avoid = [...used, ...kindColors];
    // A weaker colour never sits beside one it resembles.
    const clear = (rank: number) => rank < pool.length && (recycle || !taken.has(rank)) && legible(pool[rank].color, ink.ground)
        && avoid.every(color => deltaE(color, pool[rank].color) >= 15)
        && (recycle || rank < strong || [...taken].every(other => deltaE(pool[other].color, pool[rank].color) >= 18));
    const give = (key: string, rank: number) => { colors[domain.get(key)!] = pool[rank].color; taken.add(rank); holders.set(rank, (holders.get(rank) ?? 0) + 1); };

    const solved = open.filter(key => ranks[key] !== undefined).sort((a, b) => ranks[a] - ranks[b] || a.localeCompare(b));
    const unplaced: string[] = [];
    const why: Record<string, string> = {};
    for (const key of solved) {
        const rank = ranks[key];
        if (clear(rank)) {
            give(key, rank);
            const sharing = Object.keys(ranks).filter(other => other !== key && ranks[other] === rank && !domain.has(other));
            const twins = recycle ? solved.filter(other => other !== key && ranks[other] === rank).map(other => domain.get(other)!) : [];
            const notes = [rank >= strong ? 'a weaker colour: more values than strong colours' : '', sharing.length ? `shares it with ${sharing.slice(0, 3).join(', ')}` : '',
                twins.length ? `recycled: shares it in this chart with ${twins.slice(0, 3).join(', ')}` : ''].filter(Boolean);
            note(key, { reason: 'kept', color: pool[rank].color, slot: rank, ...(notes.length ? { note: notes.join('; ') } : {}) });
            continue;
        }
        unplaced.push(key);
        why[key] = rank >= pool.length ? `colour ${rank + 1} is not in this theme's colours`
            : !legible(pool[rank].color, ink.ground) ? `colour ${rank + 1} would vanish against what it is drawn on`
            : taken.has(rank) ? `colour ${rank + 1} is held in this chart by another value`
            : avoid.some(color => deltaE(color, pool[rank].color) < 15) ? `colour ${rank + 1} is too close to a pinned colour`
            : `colour ${rank + 1} resembles one already in this chart`;
    }
    // Ranks other values in this chart are solved to: a value with nowhere clear to go takes one of these last.
    const reserved = new Set(open.map(key => ranks[key]).filter((rank): rank is number => rank !== undefined));
    // Nothing clear: the least bad free colour, one that shows, then one no other value here is solved to, then one unlike those drawn.
    const lastResort = () => pool.map((_, rank) => rank).filter(rank => !taken.has(rank))
        .map(rank => ({ rank, cost: [legible(pool[rank].color, ink.ground) ? 0 : 1, reserved.has(rank) ? 1 : 0,
            [...taken].some(other => deltaE(pool[other].color, pool[rank].color) < 18) ? 1 : 0] }))
        .sort((a, b) => a.cost[0] - b.cost[0] || a.cost[1] - b.cost[1] || a.cost[2] - b.cost[2] || a.rank - b.rank)[0]?.rank;
    const unsolved = open.filter(key => ranks[key] === undefined).sort((a, b) => a.localeCompare(b, undefined, { numeric: true }));
    for (const key of [...unplaced, ...unsolved]) {
        const free = pool.map((_, rank) => rank).filter(clear);
        if (recycle) free.sort((a, b) => (holders.get(a) ?? 0) - (holders.get(b) ?? 0) || a - b);
        const rank = free.find(candidate => candidate < strong && !owned.has(candidate)) ?? free.find(candidate => candidate < strong)
            ?? free.find(candidate => !owned.has(candidate)) ?? free[0];
        // Nowhere clear: a solved colour that only resembles a neighbour beats another look-alike, and stays the same in every chart.
        const own = ranks[key];
        if (rank === undefined && own !== undefined && own < pool.length && !taken.has(own) && legible(pool[own].color, ink.ground)
            && avoid.every(color => deltaE(color, pool[own].color) >= 15)) {
            give(key, own);
            note(key, { reason: 'kept', color: pool[own].color, slot: own, note: `${why[key]}, but no clearer colour is free` });
            continue;
        }
        const last = rank ?? lastResort();
        if (last === undefined || last < 0) { note(key, { reason: 'theme', note: 'no colour left' }); continue; }
        give(key, last);
        note(key, ranks[key] !== undefined ? { reason: 'moved', color: pool[last].color, slot: last, note: why[key] }
            : { reason: 'provisional', color: pool[last].color, slot: last, note: 'not solved yet: a free colour for now' });
    }
    return result();
}

/** The channels a chart colours series by, in the order Flint reads them. */
export const CHART_COLOR_CHANNELS = ['color', 'group'] as const;

type EncodingMapLike = Record<string, { fieldID?: string; dtype?: string; scheme?: string } | undefined>;

// Vega's long scheme names for d3's ramps.
const RAMP_ALIASES: Record<string, string> = {
    bluegreen: 'bugn', bluepurple: 'bupu', greenblue: 'gnbu', orangered: 'orrd', purpleblue: 'pubu', purplebluegreen: 'pubugn',
    purplered: 'purd', redpurple: 'rdpu', yellowgreen: 'ylgn', yellowgreenblue: 'ylgnbu', yelloworangebrown: 'ylorbr',
    yelloworangered: 'ylorrd', redblue: 'rdbu', redgrey: 'rdgy', redyellowblue: 'rdylbu', redyellowgreen: 'rdylgn',
    brownbluegreen: 'brbg', purplegreen: 'prgn', purpleorange: 'puor', pinkyellowgreen: 'piyg',
};

/**
 * A scheme name as Vega registers it (`ylOrRd` and `YlOrRd` → `yelloworangered`), or undefined when Vega has no such
 * scheme: charts pass the name to Vega, which fails to draw the chart on a name it does not know.
 */
export function vegaSchemeName(name: string | undefined): string | undefined {
    if (!name || name === 'default') return name;
    if (vegaScheme(name)) return name;
    const key = name.toLowerCase().replace(/[^a-z0-9]/g, '');
    const long = Object.keys(RAMP_ALIASES).find(item => RAMP_ALIASES[item] === key) ?? key;
    return vegaScheme(long) ? long : undefined;
}

/** A named colour ramp (`blues`, `viridis`, `redyellowblue`), as stops; undefined for categorical or unknown schemes. */
export function schemeRampStops(name: string | undefined): string[] | undefined {
    if (!name) return undefined;
    const key = name.toLowerCase().replace(/[^a-z]/g, '');
    const target = RAMP_ALIASES[key] ?? key;
    const found = Object.keys(d3).find(item => item.startsWith('interpolate') && item.slice('interpolate'.length).toLowerCase() === target);
    const ramp = found ? (d3 as unknown as Record<string, (t: number) => unknown>)[found] : undefined;
    if (!ramp || !isCssColor(ramp(0.5))) return undefined;
    return d3.range(0, 1.0001, 0.125).map(t => d3.color(ramp(t) as string)!.formatHex());
}

/**
 * The field a chart colours by, how the chart reads it, and the scheme it names; or why the chart keeps its own colours.
 * An ordinal colour channel or a named ramp reads the values as a scale; a named categorical scheme colours the plain
 * values itself, while pinned colours and roles still apply.
 */
function chartColorField(encodingMap: EncodingMapLike, fields: { id: string; name: string }[],
    fieldSemantics: Record<string, CategoryAnnotation & { authored?: CategoryAnnotation }> | undefined,
): { field: string; annotation?: CategoryAnnotation; stops?: string[]; pinsOnly?: boolean } | { skipped: string } | undefined {
    const channel = CHART_COLOR_CHANNELS.find(name => encodingMap[name]?.fieldID);
    const encoding = channel ? encodingMap[channel] : undefined;
    const field = encoding && fields.find(item => item.id === encoding.fieldID)?.name;
    if (!encoding || !field) return undefined;
    if (encoding.dtype === 'quantitative' || encoding.dtype === 'temporal') return { skipped: `the colour channel is ${encoding.dtype}` };
    const info = fieldSemantics?.[field];
    const base = info ? { ...info, ...info.authored } : undefined;
    const named = encoding.scheme && encoding.scheme !== 'default' ? encoding.scheme : undefined;
    const stops = schemeRampStops(named);
    const scale = encoding.dtype === 'ordinal' || !!stops;
    return { field, annotation: scale ? { ...base, reading: 'scale' } : base, ...(stops ? { stops } : {}), ...(named && !stops ? { pinsOnly: true } : {}) };
}

/**
 * A chart's colours: for the field on its colour (or group) channel, unless the chart picks its own scheme or
 * colours by a number or a date.
 */
export function chartCategoryColors(session: SessionCategoryColors | undefined, encodingMap: EncodingMapLike,
    fields: { id: string; name: string }[], rows: Record<string, unknown>[],
    fieldSemantics: Record<string, CategoryAnnotation & { authored?: CategoryAnnotation }> | undefined, theme: Record<string, any> | undefined,
    trace?: CategoryTrace,
): { colors?: Record<string, string> } {
    const target = chartColorField(encodingMap, fields, fieldSemantics);
    if (!session || !target) return {};
    if ('skipped' in target) {
        if (trace) { trace.skipped = target.skipped; trace.skippedAt = 'chart'; }
        return {};
    }
    const ink = themeCategoryInk(theme);
    const seen = trace ?? (target.pinsOnly ? { values: {} } as CategoryTrace : undefined);
    const result = sessionValueColors(session, target.field, target.annotation, rows.map(row => row[target.field]),
        target.stops ? { ...ink, ordinal: target.stops } : ink, seen);
    if (!target.pinsOnly || !result.colors) return result;
    // The chart's scheme colours the plain values; what a value means (pins, roles, missing and Other) still holds.
    const kept = Object.fromEntries(Object.entries(result.colors).filter(([value]) =>
        ['pinned-field', 'pinned-kind', 'pinned-value', 'role'].includes(seen!.values[value]?.reason ?? '')));
    return Object.keys(kept).length ? { colors: kept } : {};
}

/** The identity colours a chart gives, for the solve (see colorUse). */
export function chartColorUse(session: SessionCategoryColors | undefined, encodingMap: EncodingMapLike,
    fields: { id: string; name: string }[], rows: Record<string, unknown>[],
    fieldSemantics: Record<string, CategoryAnnotation & { authored?: CategoryAnnotation }> | undefined, theme: Record<string, any> | undefined,
): ColorUse | undefined {
    const target = chartColorField(encodingMap, fields, fieldSemantics);
    // A named categorical scheme colours the plain values: they take no session colours.
    if (!target || 'skipped' in target || target.pinsOnly) return undefined;
    return colorUse(session, target.field, target.annotation, rows.map(row => row[target.field]), themeCategoryInk(theme));
}

/** Share of the smaller value set that the two sets have in common for their fields to share colours. */
const SCOPE_OVERLAP = 0.5;

/**
 * Fields that colour the same things: they share values (at least half of the smaller set) and their semantic type
 * or their name. Linked fields form one scope, transitively.
 */
export function colorScopes(uses: ColorUse[]): string[][] {
    const fields = new Map<string, { name: string; type?: string; values: Set<string> }>();
    for (const use of uses) {
        const key = fieldKey(use.field, use.semanticType);
        const entry = fields.get(key) ?? { name: use.field.trim().toLowerCase(), type: use.semanticType, values: new Set<string>() };
        for (const value of use.values) entry.values.add(value);
        fields.set(key, entry);
    }
    const keys = [...fields.keys()].sort();
    const parent = new Map(keys.map(key => [key, key]));
    const find = (key: string): string => parent.get(key) === key ? key : find(parent.get(key)!);
    for (let i = 0; i < keys.length; i++) {
        for (let j = i + 1; j < keys.length; j++) {
            const [a, b] = [fields.get(keys[i])!, fields.get(keys[j])!];
            if (!((a.type && a.type === b.type) || a.name === b.name)) continue;
            const [small, large] = a.values.size <= b.values.size ? [a.values, b.values] : [b.values, a.values];
            let shared = 0;
            for (const value of small) if (large.has(value)) shared++;
            if (shared > 0 && shared >= SCOPE_OVERLAP * small.size) parent.set(find(keys[j]), find(keys[i]));
        }
    }
    const scopes = new Map<string, string[]>();
    for (const key of keys) scopes.set(find(key), [...(scopes.get(find(key)) ?? []), key]);
    return [...scopes.values()];
}

/**
 * Each value's rank among the strong colours, for every field the uses colour: a function of the uses, with the
 * previous answer as a preference. Within a scope, values keep their previous ranks unless two drawn together would
 * clash (the one in fewer charts moves); others take an unowned rank, else one whose owners are never drawn with
 * them. Fields no use colours keep their previous ranks, as preferences should they return; one that shares a scope
 * with drawn fields (e.g. a chart's field before its semantic type arrived) takes the scope's ranks for its values,
 * so a map or app that reads it agrees with the charts.
 */
export function solveCategoryColors(uses: ColorUse[], previous: CategoryAssignment = {}): CategoryAssignment {
    const result: CategoryAssignment = {};
    const used = new Set(uses.map(use => fieldKey(use.field, use.semanticType)));
    const drawnKeys = new Set(uses.filter(use => !use.context).map(use => fieldKey(use.field, use.semanticType)));
    const remembered = contextUses(Object.fromEntries(Object.entries(previous).filter(([member]) => !used.has(member))));
    const contextKeys = new Set(uses.filter(use => use.context).map(use => fieldKey(use.field, use.semanticType)));
    for (const unordered of colorScopes([...uses, ...remembered])) {
        // Drawn fields' ranks first: a remembered field's are only a fallback.
        const scope = [...unordered].sort((a, b) => Number(drawnKeys.has(b)) - Number(drawnKeys.has(a)));
        const members = new Set(scope);
        // Context uses (the session's answer, for a map or app) link fields and offer ranks; only drawn uses are solved.
        const inScope = uses.filter(use => !use.context && members.has(fieldKey(use.field, use.semanticType)));
        if (!inScope.length) continue;
        // As many ranks as the scope's sparest theme shows, so every chart can draw every rank: its strong colours first,
        // then its weaker ones, taken only when a value's companions in some chart hold every strong one.
        const strong = Math.min(...inScope.map(use => use.room ?? STRONG_COLORS));
        // A chart with more values than its theme's colours recycles them: the scope never plans past its widest theme.
        const wide = inScope.map(use => use.wide ?? use.room ?? STRONG_COLORS);
        const size = Math.max(strong, Math.min(...wide), Math.min(Math.max(...inScope.map(use => use.values.length)), Math.max(...wide)));
        const ranks = Array.from({ length: size }, (_, rank) => rank);
        const alike = new Map<number, Set<number>>();
        for (const [a, b] of inScope.flatMap(use => use.near ?? [])) {
            alike.set(a, (alike.get(a) ?? new Set()).add(b));
            alike.set(b, (alike.get(b) ?? new Set()).add(a));
        }
        const tiers = [ranks.slice(0, strong), ranks.slice(strong)];
        const charts = new Map<string, number>();
        // How many charts draw each pair of values together.
        const together = new Map<string, Map<string, number>>();
        for (const use of inScope) {
            for (const value of use.values) {
                charts.set(value, (charts.get(value) ?? 0) + 1);
                const others = together.get(value) ?? new Map<string, number>();
                for (const other of use.values) if (other !== value) others.set(other, (others.get(other) ?? 0) + 1);
                together.set(value, others);
            }
        }
        const before = (value: string) => {
            for (const member of scope) {
                const rank = previous[member]?.[value];
                if (Number.isInteger(rank) && rank >= 0 && rank < size) return rank;
            }
            return undefined;
        };
        // A reader (a map or app) keeps the session's rank for a value unless another holds that very rank: where
        // the session accepted two look-alike colours, the reader does not settle it another way.
        const settled = (value: string) => scope.some(member => contextKeys.has(member) && Number.isInteger(previous[member]?.[value]));
        const order = [...charts.keys()].sort((a, b) => Number(before(b) !== undefined) - Number(before(a) !== undefined)
            || charts.get(b)! - charts.get(a)! || a.localeCompare(b, undefined, { numeric: true }));
        const assigned = new Map<string, number>();
        const owners = new Map<number, number>();
        for (const value of order) {
            const clash = (rank: number) => [...together.get(value)!.keys()].some(other => {
                const held = assigned.get(other);
                return held === rank || (held !== undefined && !!alike.get(rank)?.has(held));
            });
            // When every rank clashes (a chart with more values than colours), share the one drawn with this value least.
            const shared = (rank: number) => [...together.get(value)!].reduce((sum, [other, count]) => sum + (assigned.get(other) === rank ? count : 0), 0);
            const leastOwned = (candidates: number[]) => [...candidates].sort((a, b) => (owners.get(a) ?? 0) - (owners.get(b) ?? 0) || a - b)[0];
            let rank = before(value);
            const taken = rank !== undefined && [...together.get(value)!.keys()].some(other => assigned.get(other) === rank);
            if (rank === undefined || (settled(value) ? taken : clash(rank))) {
                rank = undefined;
                // A strong colour first: an unowned one, else one whose owners are never drawn with this value.
                for (const tier of tiers) {
                    const open = tier.filter(candidate => !clash(candidate));
                    rank = open.find(candidate => !owners.has(candidate)) ?? leastOwned(open);
                    if (rank !== undefined) break;
                }
                // Ties go to the colour whose holders appear in the fewest charts, keeping well-seen values' colours their own.
                const seen = (rank: number) => [...assigned].reduce((sum, [other, held]) => sum + (held === rank ? charts.get(other)! : 0), 0);
                rank ??= [...ranks].sort((a, b) => shared(a) - shared(b) || seen(a) - seen(b) || a - b)[0];
            }
            assigned.set(value, rank);
            owners.set(rank, (owners.get(rank) ?? 0) + 1);
        }
        for (const member of scope) {
            const drawn = new Set(inScope.filter(use => fieldKey(use.field, use.semanticType) === member).flatMap(use => use.values));
            const values = drawn.size ? [...drawn] : used.has(member) ? [] : Object.keys(previous[member] ?? {}).filter(value => assigned.has(value));
            if (!values.length) continue;
            const own = Object.fromEntries(values.map(value => [value, assigned.get(value)!]));
            result[member] = Object.fromEntries(Object.entries({ ...previous[member], ...own }).sort(([a], [b]) => a < b ? -1 : a > b ? 1 : 0));
        }
    }
    for (const [member, entries] of Object.entries(previous)) if (!result[member]) result[member] = entries;
    return Object.fromEntries(Object.keys(result).sort().map(member => [member, result[member]]));
}

/** Whether two assignments give every value the same rank (a solve that changed nothing). */
export const sameAssignment = (a: CategoryAssignment, b: CategoryAssignment) => JSON.stringify(a) === JSON.stringify(b);

/** A saved session's assignment, or none: earlier sessions kept a per-column registry, which the solve replaces. */
export function savedAssignment(saved: unknown): CategoryAssignment {
    if (!saved || typeof saved !== 'object') return {};
    const result: CategoryAssignment = {};
    for (const [member, entries] of Object.entries(saved as Record<string, unknown>)) {
        if (!entries || typeof entries !== 'object') continue;
        const ranks = Object.entries(entries as Record<string, unknown>).filter((entry): entry is [string, number] => Number.isInteger(entry[1]) && (entry[1] as number) >= 0);
        if (ranks.length) result[member] = Object.fromEntries(ranks);
    }
    return result;
}
