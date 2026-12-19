// Copyright (c) Microsoft Corporation.
// Licensed under the MIT License.

/**
 * The map artifact: a declarative spec saved as `files/<name>.map.json` and drawn by
 * the built-in D3 renderer (MapView). The agent writes it with `write_map`; the user
 * edits it from the map's style panel. See design-docs/70-map-artifact.md.
 *
 * A map is where it is (its area: the data's extent, the world, a few places, or a file of its own), drawn either as a
 * drawn map (a style, in any projection) or on a street map, plus layers. Each layer reads rows from a named data source
 * and places them by region key (country code or name, US state, county FIPS, or a
 * feature property of a custom GeoJSON) or by longitude/latitude. Controls (sliders,
 * selects, checkboxes, ranges) hold params; a control bound to a field filters the
 * layers that read its data, and `{ "param": name }` can stand in for a field or a
 * filter value anywhere.
 */

import { validSizeDomain, validSizeRange } from './scales';
import type { FieldAnnotation } from './semantics';
import { compileTemplate, templateErrors, type TemplateSpec } from './templates';

export type Row = Record<string, unknown>;

export const PROJECTIONS = [
    'equalEarth', 'naturalEarth', 'eckert4', 'mercator', 'equirectangular', 'orthographic', 'albersUsa',
    'albers', 'conicEqualArea', 'azimuthalEqualArea', 'stereographic', 'transverseMercator', 'planar',
] as const;
export type ProjectionName = typeof PROJECTIONS[number];

/**
 * The boundaries a map draws and its regions join by default (derived: `MapSpec.boundaries`, from where the map is and
 * what its layers join) — the world's countries, US states or counties, a workspace GeoJSON/TopoJSON file (`files/…`:
 * neighbourhoods, a floor plan), or none.
 */
export type GeographyName = 'world' | 'us-states' | 'us-counties' | 'none' | `files/${string}`;

/** A workspace geo file (`files/…`), as the map's area or a layer's `geo`. */
export const isGeoFile = (value: unknown): value is `files/${string}` => typeof value === 'string' && value.startsWith('files/');

/**
 * Where a map is (view.area): unset frames the data; `world` the whole world; a list of places isolates them (countries
 * by ISO code or name, US states as ISO 3166-2 `US-XX`); a workspace file is a place of its own (a city's
 * neighbourhoods, a floor plan).
 */
export type MapArea = 'world' | `files/${string}` | string[];

/** What shows outside a list-of-places area: the neighbours faded for context (default), hidden, or shown as usual. */
export const OUTSIDES = ['faded', 'hidden', 'shown'] as const;
export type OutsideName = typeof OUTSIDES[number];

const US_NAMES = new Set(['usa', 'us', '840', 'united states', 'united states of america']);
/** The United States, or one of its states (`US-CA`). */
export const isUsPlace = (place: unknown): boolean =>
    typeof place === 'string' && (/^US-[A-Z]{2}$/i.test(place.trim()) || US_NAMES.has(place.trim().toLowerCase()));
/** An area within the US: a US map (states drawn, Albers USA on a drawn base). */
export const isUsArea = (area: unknown): area is string[] => Array.isArray(area) && area.length > 0 && area.every(isUsPlace);

/** What shows outside the map's area. */
export const areaOutside = (view: { area?: unknown; outside?: OutsideName }): OutsideName =>
    view.outside ?? (Array.isArray(view.area) ? 'faded' : 'shown');

/** A drawn map's look (view.style): water, land, borders, place labels and panels, in any projection. */
export const MAP_STYLES = ['light', 'muted', 'atlas', 'dark', 'minimal'] as const;
export type MapStyleName = typeof MAP_STYLES[number];
/** The look of a drawn map whose spec names none. */
export const DEFAULT_MAP_STYLE: MapStyleName = 'dark';

/**
 * A street map (view.streets): the map drawn on OpenStreetMap streets — colourful, or lines (white land, grey water,
 * roads as fine grey lines: the quietest), the two to reach for first; or light or dark grey — in Web Mercator,
 * wrapping sideways. A mode of its own: the drawn map's style and projection wait in the spec, unused, for
 * the map to go back to them.
 */
export const STREET_LOOKS = ['colour', 'lines', 'light', 'dark'] as const;
export type StreetLook = typeof STREET_LOOKS[number];

/** The street tiles a view draws ('streets' colourful, 'light' and 'dark' grey, 'lines'), or null on a drawn map. */
export const streetTiles = (view: { streets?: string }): 'streets' | 'light' | 'lines' | 'dark' | null =>
    view.streets === 'colour' ? 'streets' : view.streets === 'light' || view.streets === 'lines' || view.streets === 'dark' ? view.streets : null;

const LEGACY_STREETS: Record<string, StreetLook> = { streets: 'colour', light: 'light', dark: 'dark', 'light-streets': 'light', 'dark-streets': 'dark' };
const LEGACY_KEYS = ['basemap', 'geography', 'tiles', 'background', 'base', 'fit'];

/**
 * A view in today's terms (area, style, streets). Earlier maps named their places `basemap` or `geography` (world, US
 * states or counties, a file, none), their street map `tiles` or `background`, and framed the whole geography with `fit`.
 */
export function normalizeView<T extends Record<string, unknown>>(view: T): T {
    if (!LEGACY_KEYS.some(key => key in view)) return view;
    const { basemap, geography, tiles, background, base, fit, ...rest } = view as Record<string, unknown>;
    const next: Record<string, unknown> = { ...rest };
    const places = geography ?? basemap;
    if (next.area === undefined) {
        if (places === 'us-states' || places === 'us-counties') next.area = ['USA'];
        else if (isGeoFile(places)) next.area = places;
        else if (fit === 'geography' || fit === 'basemap') next.area = 'world';
    }
    if (places === 'none' && next.borders === undefined) next.borders = false;
    const street = [background, tiles, base].find(value => typeof value === 'string' && LEGACY_STREETS[value]) as string | undefined;
    if (next.streets === undefined && street) next.streets = LEGACY_STREETS[street];
    if (next.style === undefined && typeof base === 'string' && (MAP_STYLES as readonly string[]).includes(base)) next.style = base;
    return next as T;
}

/**
 * A map in today's terms: its view (normalizeView), and, on an earlier US-counties map, its region layers keep
 * joining counties (the counties were the map's places; now its area is the US and its layers say what they join).
 */
export function normalizeMap<T extends Record<string, unknown>>(raw: T): T {
    const view = isRecord(raw.view) ? raw.view : undefined;
    if (!view || !LEGACY_KEYS.some(key => key in view)) return raw;
    const counties = (view.geography ?? view.basemap) === 'us-counties';
    const pin = (location: unknown) => isRecord(location) && location.key && !location.geo && !location.keyType ? { ...location, geo: 'us-counties' } : location;
    const layers = counties && Array.isArray(raw.layers)
        ? raw.layers.map(layer => isRecord(layer) ? { ...(pin(layer) as Record<string, unknown>), ...(layer.from ? { from: pin(layer.from) } : {}), ...(layer.to ? { to: pin(layer.to) } : {}) } : layer)
        : raw.layers;
    return { ...raw, view: normalizeView(view), ...(layers !== undefined ? { layers } : {}) };
}

/** The boundaries a map draws: a file area's own shapes, a US area's states (counties when a layer joins them), else the world's countries. */
export function mapBoundaries(view: MapView, layers: Layer[]): GeographyName {
    if (view.borders === false) return 'none';
    if (isGeoFile(view.area)) return view.area;
    if (isUsArea(view.area)) {
        const counties = layers.some(layer => [layer, layer.from, layer.to].some(location =>
            location?.key && (location.geo === 'us-counties' || (!location.geo && location.keyType === 'fips'))));
        return counties ? 'us-counties' : 'us-states';
    }
    return 'world';
}

/** Where the controls go (view.layout); auto picks the place that serves the map best. */
export const MAP_LAYOUTS = ['auto', 'top', 'bottom', 'side'] as const;
export type MapLayoutName = typeof MAP_LAYOUTS[number];

/** Where a layer's region features come from. */
export const GEO_SETS = ['countries', 'us-states', 'us-counties'] as const;
export type GeoSetName = typeof GEO_SETS[number];

export const KEY_TYPES = ['auto', 'iso3', 'iso2', 'iso-numeric', 'country-name', 'us-state', 'fips', 'property'] as const;
export type KeyType = typeof KEY_TYPES[number];

export const LAYER_TYPES = ['regions', 'bubbles', 'points', 'heatmap', 'hexbin', 'flows', 'spikes', 'labels', 'paths', 'shapes', 'vectors'] as const;
export type LayerType = typeof LAYER_TYPES[number];

export const CLASS_METHODS = ['continuous', 'quantile', 'equal', 'jenks', 'threshold', 'log'] as const;
export type ClassMethod = typeof CLASS_METHODS[number];

export const AGGREGATES = ['sum', 'mean', 'median', 'min', 'max', 'count', 'first'] as const;
export type Aggregate = typeof AGGREGATES[number];

export const CONTROL_TYPES = ['slider', 'select', 'checkboxes', 'range', 'search', 'layers', 'details', 'stats'] as const;
export type ControlType = typeof CONTROL_TYPES[number];

export const FILTER_OPS = ['==', '!=', '>', '>=', '<', '<=', 'in', 'between', 'contains'] as const;
export type FilterOp = typeof FILTER_OPS[number];

export type ParamRef = { param: string };
export type FieldRef = string | ParamRef;

export interface ColorEncoding {
    field?: FieldRef;
    /** Bivariate colour (`type: "bivariate"`): the second field, on the legend's vertical axis. */
    field2?: FieldRef;
    /** A constant colour (a CSS colour) when there is no field. */
    value?: string;
    /** `ordinal`: categories read as a scale, their levels (in `sortOrder`) on the theme's ramp. */
    type?: 'quantitative' | 'categorical' | 'ordinal' | 'diverging' | 'bivariate';
    scheme?: string;
    /** Categorical: colours pinned to values (trimmed, case-insensitive); other values take the palette. */
    colors?: Record<string, string>;
    method?: ClassMethod;
    classes?: number;
    thresholds?: number[];
    domain?: (number | string)[];
    /** Diverging scales: the neutral value (default 0). */
    midpoint?: number;
    reverse?: boolean;
    aggregate?: Aggregate;
    format?: string;
    /** Text around formatted numbers: a currency ("$") or unit (" kt", "%"). */
    prefix?: string;
    suffix?: string;
    title?: string;
}

export interface SizeEncoding {
    field?: FieldRef;
    value?: number;
    /**
     * `[smallest, largest]` mark size in pixels on a full canvas: radius (bubbles, points), height (spikes), width
     * (flows, routes, tracks), length (vectors). Bubbles stay area-true from zero, so their smallest is the least a
     * bubble is drawn at. Unset, sized circles fit the data and the panel and other marks take their defaults.
     */
    range?: number[];
    /** Older maps' range ends: read as `range`. */
    max?: number;
    min?: number;
    /** The values sizes span, `[low, high]`, instead of the data's: keeps sizes comparable across maps. Bubbles start at zero. */
    domain?: number[];
    aggregate?: Aggregate;
    format?: string;
    prefix?: string;
    suffix?: string;
    title?: string;
}

export interface TooltipField { field: string; label?: string; format?: string }

export interface Filter {
    field: FieldRef;
    op?: FilterOp;
    value?: unknown;
}

/** Where a row sits: a region key or a longitude/latitude pair. */
export interface Location {
    key?: string;
    keyType?: KeyType;
    /** Region features: a built-in set or a workspace GeoJSON/TopoJSON file (`files/…`). */
    geo?: GeoSetName | string;
    /** For custom geo files: the feature property the key matches (default: the feature id or `name`). */
    featureKey?: string;
    lon?: string;
    lat?: string;
    /** Flows: a field naming the place when it is placed by lon/lat (shown at the flow's ends). */
    label?: string;
}

export interface Layer extends Location {
    id: string;
    type: LayerType;
    name?: string;
    data?: string;
    filter?: Filter[];
    visible?: boolean;
    /** Shown only while a control's param holds one of `in` (one switch trades, say, shaded shares for sized counts). */
    when?: LayerWhen;
    opacity?: number;
    color?: ColorEncoding;
    size?: SizeEncoding;
    stroke?: string;
    /** Flows: the origin and destination of each row. */
    from?: Location;
    to?: Location;
    /** Labels: the text field; other layers: a label drawn beside each mark. */
    text?: string;
    /** Paths: rows sharing `group` form one line, ordered by `order`. */
    group?: string;
    order?: string;
    /**
     * Paths: draw each leg between consecutive rows as its own flow (a route of stops, not a track): it bows
     * as `curve` says, takes the colour and width of the row it leaves, and carries its own arrowhead.
     */
    legs?: boolean;
    /** Hexbin radius / heatmap bandwidth, in pixels. */
    radius?: number;
    weight?: string;
    tooltip?: (string | TooltipField)[] | false;
    /** Click a region to zoom to it. */
    zoomOnClick?: boolean;
    /** Show only rows whose `field` matches the rows selected in another layer (`by`: that layer's field, default `field`). */
    selectionFilter?: { layer: string; field: string; by?: string };
    /** Flows and routes: curved arcs (default on flat maps), great circles (default on the globe), or straight lines. */
    curve?: 'arc' | 'great-circle' | 'straight';
    /** Bubbles: `dorling` spreads circles so they do not overlap (a Dorling cartogram). */
    layout?: 'dorling';
    /**
     * Flows and paths: how the direction of travel shows — an arrowhead at the end, a line tapering
     * from origin to destination, or dashes moving along it. Without it a line reads both ways.
     */
    direction?: FlowDirection;
    /** Vectors: the heading in degrees clockwise from north (where the arrow points)… */
    angle?: string;
    /** …or eastward and northward components, the heading and, without a size field, the length. */
    u?: string;
    v?: string;
}

export interface LayerWhen { param: string; in: unknown[] }

/** Whether a layer's `when` lets it show under these params (a layer without one always may). */
export const layerSwitchedOn = (layer: Layer, params: Record<string, unknown>) => !layer.when
    || layer.when.in.some(value => JSON.stringify(value) === JSON.stringify(params[layer.when!.param]));

export const FLOW_DIRECTIONS = ['arrow', 'taper', 'animate', 'none'] as const;
export type FlowDirection = typeof FLOW_DIRECTIONS[number];

export interface ControlOption { label?: string; value: unknown }

export interface Control {
    type: ControlType;
    param?: string;
    label?: string;
    /** Bound field: the control filters the layers that read `data` (unless `filter` is false). */
    field?: string;
    data?: string;
    filter?: boolean;
    options?: ControlOption[];
    value?: unknown;
    min?: number;
    max?: number;
    step?: number;
    play?: boolean;
    /** Play speed: milliseconds per step. */
    interval?: number;
    /** details/stats: the layer they describe, and its fields. */
    layer?: string;
    fields?: (string | TooltipField)[];
}

export interface MapView {
    /** Where the map is: unset frames the data; `world`, a list of places, or a workspace file (MapArea). */
    area?: MapArea;
    /** Outside a list-of-places area: faded (default), hidden, or shown. */
    outside?: OutsideName;
    /** A drawn map's look (default DEFAULT_MAP_STYLE, dark). */
    style?: MapStyleName;
    /** A drawn map's projection; default from the area. */
    projection?: ProjectionName;
    /** Draw the map on a street map instead (Web Mercator); style and projection then wait unused. */
    streets?: StreetLook;
    /** false leaves the boundaries off (data alone, or the street map's own look). */
    borders?: boolean;
    center?: [number, number];
    zoom?: number;
    rotate?: [number, number] | [number, number, number];
    graticule?: boolean;
    /** Globe: rotate slowly until the user interacts. */
    spin?: boolean;
    /** A Flint chart theme for text, palettes, and ramps ("none" for Flint's own); default: the app's chart theme. */
    theme?: string;
    /** Names of the map's places (default on). */
    labels?: boolean;
    /**
     * Where the controls go: a row under the title (top), a row along the bottom, or a column at the left (side).
     * Default auto: the place that leaves the map largest and least covered.
     */
    layout?: MapLayoutName;
}

export type DataSource =
    | { table: string; sql?: string; limit?: number }
    | { sql: string; tables: string[]; limit?: number }
    | { values: Row[] };

export interface MapSpec {
    version: 1;
    title?: string;
    subtitle?: string;
    /** Credit line: data sources, notes. */
    source?: string;
    view: MapView;
    /** The boundaries it draws and its regions join by default (derived from the area and the layers; not saved). */
    boundaries: GeographyName;
    data: Record<string, DataSource>;
    layers: Layer[];
    controls: Control[];
    /** What fields are (Flint semantic annotations): type, unit, display name, diverging midpoint. */
    fields: Record<string, FieldAnnotation>;
}

export interface ParsedMap {
    spec: MapSpec | null;
    errors: string[];
    warnings: string[];
    /** The template the map was written as, if any (the spec is its compiled form). */
    template?: TemplateSpec;
}

const isRecord = (value: unknown): value is Record<string, unknown> =>
    typeof value === 'object' && value !== null && !Array.isArray(value);

export const isParamRef = (value: unknown): value is ParamRef =>
    isRecord(value) && typeof value.param === 'string' && Object.keys(value).length === 1;

const oneOf = <T extends string>(values: readonly T[], value: unknown): value is T =>
    typeof value === 'string' && (values as readonly string[]).includes(value);

/** Tables a map reads, for loading and for the manifest. */
export function mapTables(spec: MapSpec): string[] {
    const tables = Object.values(spec.data).flatMap(source =>
        'table' in source ? [source.table] : 'tables' in source ? source.tables : []);
    return Array.from(new Set(tables));
}

/** Workspace geo files a map draws (`files/…`). */
export function mapGeoFiles(spec: MapSpec): string[] {
    const files = [spec.view.area, ...spec.layers.flatMap(layer => [layer.geo, layer.from?.geo, layer.to?.geo])].filter(isGeoFile);
    return Array.from(new Set(files));
}

/**
 * Parse and check a map spec. Errors stop the map from drawing; warnings point at parts
 * that are ignored. Shapes are kept loose so a hand edit with an unknown key still draws.
 */
/**
 * A template's controls, then the spec's own. A slider of the spec's on a field the template already steps (its
 * `time` channel) refines that slider (start value, play) rather than adding a second one.
 */
function mergeTemplateControls(compiled: Control[], extra: unknown[]): unknown[] {
    const merged: unknown[] = compiled.slice();
    for (const control of extra) {
        const index = isRecord(control) && control.type === 'slider' && typeof control.field === 'string'
            ? merged.findIndex(item => isRecord(item) && item.type === 'slider' && item.field === control.field) : -1;
        if (index >= 0) merged[index] = { ...(merged[index] as Record<string, unknown>), ...(control as Record<string, unknown>) };
        else merged.push(control);
    }
    return merged;
}

export function parseMapSpec(text: string): ParsedMap {
    const errors: string[] = [];
    const warnings: string[] = [];
    let raw: unknown;
    try {
        raw = JSON.parse(text);
    } catch (error) {
        return { spec: null, errors: [`The map file is not valid JSON: ${(error as Error).message}`], warnings };
    }
    if (!isRecord(raw)) return { spec: null, errors: ['The map file must be a JSON object.'], warnings };
    // A template map compiles into the layer form, then is checked like any other map.
    let template: TemplateSpec | undefined;
    if (raw.template !== undefined) {
        const problems = templateErrors(raw);
        if (raw.layers !== undefined) problems.push('Give template (with encoding) or layers, not both.');
        if (problems.length) return { spec: null, errors: problems, warnings };
        template = { template: raw.template, data: raw.data, encoding: raw.encoding, properties: raw.properties } as TemplateSpec;
        const compiled = compileTemplate(template);
        raw = { ...raw, data: compiled.data, layers: compiled.layers, controls: mergeTemplateControls(compiled.controls, Array.isArray(raw.controls) ? raw.controls : []),
            view: { ...compiled.view, ...(isRecord(raw.view) ? normalizeView(raw.view) : {}) } };
    }
    if (!isRecord(raw)) return { spec: null, errors: ['The map file must be a JSON object.'], warnings };
    raw = normalizeMap(raw);
    if (!isRecord(raw)) return { spec: null, errors: ['The map file must be a JSON object.'], warnings };

    const view: Record<string, unknown> = isRecord(raw.view) ? { ...raw.view } : {};
    if (raw.view !== undefined && !isRecord(raw.view)) errors.push('view must be an object.');
    if (view.projection !== undefined && !oneOf(PROJECTIONS, view.projection)) {
        errors.push(`view.projection must be one of ${PROJECTIONS.join(', ')}.`);
    }
    const area = view.area;
    if (area !== undefined && !(area === 'world' || isGeoFile(area)
        || (Array.isArray(area) && area.length > 0 && area.every(place => typeof place === 'string' && place.trim())))) {
        errors.push('view.area must be "world", a list of places (countries by ISO code or name, US states as US-XX), or a workspace GeoJSON/TopoJSON file (files/…). To centre on a point, leave area unset (the map frames the data) or set view.center [lon, lat] with view.zoom.');
    }
    if (view.outside !== undefined && !oneOf(OUTSIDES, view.outside)) errors.push(`view.outside must be one of ${OUTSIDES.join(', ')}.`);
    if (view.style !== undefined && !oneOf(MAP_STYLES, view.style)) errors.push(`view.style must be one of ${MAP_STYLES.join(', ')}.`);
    if (view.streets !== undefined && !oneOf(STREET_LOOKS, view.streets)) errors.push(`view.streets must be one of ${STREET_LOOKS.join(', ')}.`);
    if (view.borders !== undefined && typeof view.borders !== 'boolean') errors.push('view.borders must be true or false.');
    if (view.streets !== undefined && view.area === 'world') {
        warnings.push('A street map is a local map (a city, a region, a state or country): for the world, use a drawn map (leave streets unset).');
    }
    if (view.projection === 'planar') {
        if (!isGeoFile(view.area)) errors.push('view.projection planar draws a plan\'s own x/y: set view.area to the plan\'s files/… GeoJSON.');
        // A plan is not on the earth: no street map goes under it.
        if (view.streets !== undefined) {
            warnings.push('A plan is a drawn map; the street map is left off.');
            delete view.streets;
        }
    }
    if (view.theme !== undefined && typeof view.theme !== 'string') errors.push('view.theme must be a chart theme id.');
    if (view.layout !== undefined && !oneOf(MAP_LAYOUTS, view.layout)) errors.push(`view.layout must be one of ${MAP_LAYOUTS.join(', ')}.`);
    const fields: Record<string, FieldAnnotation> = {};
    if (raw.fields !== undefined && !isRecord(raw.fields)) errors.push('fields must map field names to annotations.');
    for (const [name, annotation] of Object.entries(isRecord(raw.fields) ? raw.fields : {})) {
        if (typeof annotation === 'string') fields[name] = { semanticType: annotation };
        else if (isRecord(annotation)) {
            fields[name] = annotation as FieldAnnotation;
            if (annotation.thresholds !== undefined && !(Array.isArray(annotation.thresholds) && annotation.thresholds.length > 0
                && annotation.thresholds.every(value => typeof value === 'number'))) {
                errors.push(`fields.${name}.thresholds must list colour class breaks as numbers, such as [20, 40, 60, 80].`);
            }
            const order = annotation.sortOrder;
            if (order !== undefined && !(Array.isArray(order) && order.length > 0 && order.every(value => typeof value === 'string' || typeof value === 'number'))) {
                errors.push(`fields.${name}.sortOrder must list the field's values in order, such as ["Low", "Medium", "High"].`);
            }
            const domain = annotation.domain;
            if (domain !== undefined && !(Array.isArray(domain) && domain.length === 2 && domain.every(value => typeof value === 'number')
                && (domain[0] as number) < (domain[1] as number))) {
                errors.push(`fields.${name}.domain must be [min, max] numbers with min < max.`);
            }
        } else errors.push(`fields.${name} must be a semantic type or an annotation object.`);
    }
    for (const key of ['center', 'rotate'] as const) {
        const value = view[key];
        if (value !== undefined && !(Array.isArray(value) && value.length >= 2 && value.length <= 3 && value.every(item => typeof item === 'number'))) {
            errors.push(`view.${key} must be [longitude, latitude]${key === 'rotate' ? ' (or [λ, φ, γ])' : ''} numbers.`);
        }
    }

    const data: Record<string, DataSource> = {};
    if (raw.data !== undefined && !isRecord(raw.data)) errors.push('data must be an object of named sources.');
    for (const [name, source] of Object.entries(isRecord(raw.data) ? raw.data : {})) {
        if (!isRecord(source)) { errors.push(`data.${name} must be an object.`); continue; }
        if (typeof source.table === 'string' && source.table) data[name] = source as DataSource;
        else if (typeof source.sql === 'string' && Array.isArray(source.tables) && source.tables.every(table => typeof table === 'string')) data[name] = source as DataSource;
        else if (Array.isArray(source.values)) data[name] = { values: source.values.filter(isRecord) };
        else errors.push(`data.${name} needs a table, sql with tables, or inline values.`);
    }

    const layers: Layer[] = [];
    if (!Array.isArray(raw.layers)) errors.push('layers must be a list.');
    (Array.isArray(raw.layers) ? raw.layers : []).forEach((item, index) => {
        if (!isRecord(item)) { errors.push(`layers[${index}] must be an object.`); return; }
        const where = `layers[${index}]${typeof item.name === 'string' ? ` (${item.name})` : ''}`;
        if (!oneOf(LAYER_TYPES, item.type)) { errors.push(`${where}.type must be one of ${LAYER_TYPES.join(', ')}.`); return; }
        const layer = { ...item, id: typeof item.id === 'string' && item.id ? item.id : `layer${index + 1}` } as Layer;
        if (layer.data !== undefined && !data[layer.data]) errors.push(`${where} reads data "${layer.data}", which is not defined in data.`);
        if (layer.type !== 'shapes' && !layer.data) errors.push(`${where} needs data.`);
        const located = (location: Location | undefined) => !!location && (!!location.key || (!!location.lon && !!location.lat));
        if (layer.type === 'flows') {
            if (!located(layer.from) || !located(layer.to)) errors.push(`${where}: flows need from and to, each a key or lon/lat.`);
        } else if (layer.type === 'regions') {
            if (!layer.key) errors.push(`${where}: regions need key, the field naming each row's region.`);
        } else if (['points', 'heatmap', 'hexbin', 'paths', 'vectors'].includes(layer.type)) {
            if (!layer.lon || !layer.lat) errors.push(`${where}: ${layer.type} need lon and lat fields.`);
            if (layer.type === 'vectors' && !layer.angle && !(layer.u && layer.v)) {
                errors.push(`${where}: vectors need angle (degrees clockwise from north) or u and v (east and north components).`);
            }
        } else if (layer.type === 'shapes') {
            if (typeof layer.geo !== 'string') errors.push(`${where}: shapes need geo, a built-in set or a files/… GeoJSON.`);
        } else if (!located(layer)) {
            errors.push(`${where}: ${layer.type} need key or lon and lat.`);
        }
        if (layer.type === 'labels' && !layer.text) errors.push(`${where}: labels need text, the field to show.`);
        if (layer.type === 'paths' && !layer.group && !layer.legs) warnings.push(`${where}: paths without group draw one line through all rows.`);
        if (layer.legs !== undefined && typeof layer.legs !== 'boolean') errors.push(`${where}.legs must be true or false.`);
        for (const location of [layer, layer.from, layer.to]) {
            if (location?.keyType !== undefined && !oneOf(KEY_TYPES, location.keyType)) errors.push(`${where}.keyType must be one of ${KEY_TYPES.join(', ')}.`);
        }
        if (layer.color && !isRecord(layer.color)) {
            layer.color = typeof layer.color === 'string' ? { value: layer.color } : undefined;
        }
        if (layer.color?.method !== undefined && !oneOf(CLASS_METHODS, layer.color.method)) {
            errors.push(`${where}.color.method must be one of ${CLASS_METHODS.join(', ')}.`);
        }
        for (const encoding of [layer.color, layer.size]) {
            if (encoding?.aggregate !== undefined && !oneOf(AGGREGATES, encoding.aggregate)) errors.push(`${where}: aggregate must be one of ${AGGREGATES.join(', ')}.`);
        }
        if (layer.size !== undefined && !isRecord(layer.size)) {
            layer.size = typeof layer.size === 'number' ? { value: layer.size } : undefined;
        }
        if (layer.size?.domain !== undefined && !validSizeDomain(layer.size.domain)) {
            errors.push(`${where}.size.domain must be [low, high] numbers with 0 ≤ low < high.`);
        }
        if (layer.size?.range !== undefined && !validSizeRange(layer.size.range)) {
            errors.push(`${where}.size.range must be [smallest, largest] pixel sizes with 0 ≤ smallest ≤ largest.`);
        }
        if (layer.color?.type === 'bivariate' && (layer.color.field === undefined || layer.color.field2 === undefined)) {
            errors.push(`${where}.color: a bivariate colour needs field and field2.`);
        }
        if (layer.curve !== undefined && !['arc', 'great-circle', 'straight'].includes(layer.curve)) errors.push(`${where}.curve must be arc, great-circle, or straight.`);
        if (layer.layout !== undefined && layer.layout !== 'dorling') errors.push(`${where}.layout must be dorling.`);
        if (layer.direction !== undefined && !oneOf(FLOW_DIRECTIONS, layer.direction)) errors.push(`${where}.direction must be one of ${FLOW_DIRECTIONS.join(', ')}.`);
        if ((layer.u === undefined) !== (layer.v === undefined)) errors.push(`${where}: u and v go together.`);
        if (layer.selectionFilter !== undefined && !(isRecord(layer.selectionFilter) && typeof layer.selectionFilter.layer === 'string'
            && typeof layer.selectionFilter.field === 'string')) errors.push(`${where}.selectionFilter needs layer and field.`);
        if (layer.when !== undefined && !(isRecord(layer.when) && typeof layer.when.param === 'string' && Array.isArray(layer.when.in))) {
            errors.push(`${where}.when needs param and in, the list of values that show the layer.`);
            delete layer.when;
        }
        if (layer.filter !== undefined && !Array.isArray(layer.filter)) { errors.push(`${where}.filter must be a list.`); layer.filter = []; }
        for (const filter of layer.filter ?? []) {
            if (!isRecord(filter) || !filter.field) errors.push(`${where}: each filter needs a field.`);
            else if (filter.op !== undefined && !oneOf(FILTER_OPS, filter.op)) errors.push(`${where}: filter op must be one of ${FILTER_OPS.join(', ')}.`);
        }
        layers.push(layer);
    });
    const ids = layers.map(layer => layer.id);
    for (const layer of layers) {
        if (layer.selectionFilter?.layer && !ids.includes(layer.selectionFilter.layer)) errors.push(`${layer.id}.selectionFilter names layer "${layer.selectionFilter.layer}", which does not exist.`);
    }
    const duplicate = ids.find((id, index) => ids.indexOf(id) !== index);
    if (duplicate) errors.push(`Layer id "${duplicate}" is used twice.`);

    const controls: Control[] = [];
    if (raw.controls !== undefined && !Array.isArray(raw.controls)) errors.push('controls must be a list.');
    (Array.isArray(raw.controls) ? raw.controls : []).forEach((item, index) => {
        if (!isRecord(item) || !oneOf(CONTROL_TYPES, item.type)) {
            errors.push(`controls[${index}].type must be one of ${CONTROL_TYPES.join(', ')}.`);
            return;
        }
        const control = { ...item } as unknown as Control;
        if (['slider', 'select', 'checkboxes', 'range'].includes(control.type)) {
            control.param = control.param || control.field;
            if (!control.param) { errors.push(`controls[${index}] (${control.type}) needs param or field.`); return; }
            if (control.field && control.data && !data[control.data]) errors.push(`controls[${index}] reads data "${control.data}", which is not defined.`);
            if (control.type === 'select' && !control.options && !(control.field && control.data)) {
                errors.push(`controls[${index}] (select) needs options, or field and data to list values from.`);
            }
        }
        if ((control.type === 'details' || control.type === 'stats') && control.layer && !ids.includes(control.layer)) {
            errors.push(`controls[${index}] (${control.type}) names layer "${control.layer}", which does not exist.`);
        }
        controls.push(control);
    });
    const params = new Set(controls.map(control => control.param).filter(Boolean));
    const checkRef = (value: unknown, where: string) => {
        if (isParamRef(value) && !params.has(value.param)) errors.push(`${where} uses param "${value.param}", which no control defines.`);
    };
    layers.forEach(layer => {
        checkRef(layer.color?.field, `${layer.id}.color.field`);
        checkRef(layer.size?.field, `${layer.id}.size.field`);
        if (layer.when) checkRef({ param: layer.when.param }, `${layer.id}.when`);
        (layer.filter ?? []).forEach(filter => { checkRef(filter.field, `${layer.id}.filter`); checkRef(filter.value, `${layer.id}.filter`); });
    });

    if (!layers.length && !errors.length) warnings.push('The map has no layers; it shows only its places.');
    const spec: MapSpec = {
        version: 1,
        ...(typeof raw.title === 'string' ? { title: raw.title } : {}),
        ...(typeof raw.subtitle === 'string' ? { subtitle: raw.subtitle } : {}),
        ...(typeof raw.source === 'string' ? { source: raw.source } : {}),
        view: view as MapView,
        boundaries: mapBoundaries(view as MapView, layers),
        data,
        layers,
        controls,
        fields,
    };
    return { spec: errors.length ? null : spec, errors, warnings, ...(template ? { template } : {}) };
}

/** Serialize a spec edited in the style panel, keeping the file readable. */
export const stringifyMapSpec = (spec: unknown): string => `${JSON.stringify(spec, null, 2)}\n`;
