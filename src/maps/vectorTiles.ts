// Copyright (c) Microsoft Corporation.
// Licensed under the MIT License.

/**
 * Street-map backgrounds as OpenFreeMap's OpenStreetMap vector tiles, drawn by MapLibre GL under the map's SVG: sharp at
 * any zoom and on high-density screens, their own borders taken out, their names in the app's language. Raster tiles
 * (256 px pictures) stand in where WebGL is missing or the vector style cannot load.
 */

let webgl: boolean | undefined;
/** Whether this browser can draw vector street maps (WebGL). */
export const vectorAvailable = (): boolean => {
    if (webgl === undefined) {
        try {
            webgl = typeof WebGLRenderingContext !== 'undefined' && !!document.createElement('canvas').getContext('webgl');
        } catch { webgl = false; }
    }
    return webgl;
};

/** OpenFreeMap's style for each tile look: colourful streets, light grey, dark grey. */
const VECTOR_STYLES: Record<string, string> = { streets: 'liberty', light: 'positron', lines: 'positron', dark: 'dark' };

export const vectorStyleUrl = (tiles: string): string | null =>
    VECTOR_STYLES[tiles] ? `https://tiles.openfreemap.org/styles/${VECTOR_STYLES[tiles]}` : null;

export const VECTOR_ATTRIBUTION = 'OpenFreeMap © OpenMapTiles · Data © OpenStreetMap contributors';

/**
 * MapLibre's camera for a d3 Mercator view (`scale`, `translate`, `rotate` as the projection has them): the place at
 * the panel's centre, and the zoom whose world (512 px at zoom 0) is as wide as the projection's, 2π × scale.
 */
export function vectorCamera(scale: number, translate: [number, number], rotate: number, width: number, height: number):
    { center: [number, number]; zoom: number } {
    const radians = 180 / Math.PI;
    const lon = ((width / 2 - translate[0]) / scale) * radians - rotate;
    const lat = (2 * Math.atan(Math.exp((translate[1] - height / 2) / scale)) - Math.PI / 2) * radians;
    return { center: [((lon + 540) % 360) - 180, lat], zoom: Math.log2((2 * Math.PI * scale) / 512) };
}

type StyleLayer = { id: string; type?: string; 'source-layer'?: string; layout?: Record<string, unknown>; paint?: Record<string, unknown>;
    minzoom?: number; maxzoom?: number; filter?: unknown };
interface StyleMap {
    getStyle: () => { layers?: StyleLayer[] } | undefined;
    setLayoutProperty?: (id: string, name: string, value: unknown) => unknown;
    setPaintProperty?: (id: string, name: string, value: unknown) => unknown;
    setLayerZoomRange?: (id: string, minzoom: number, maxzoom: number) => unknown;
    // Method syntax: MapLibre's own takes its narrower filter type.
    setFilter?(id: string, filter: unknown): unknown;
}

/** Languages written in Latin script: a place without a name in one reads best in its Latin form. */
const LATIN_LANGUAGES = new Set(['en', 'de', 'es', 'fr', 'id', 'pt', 'it', 'nl']);

/**
 * One name per place, in the app's language: the style's labels show a Latin and a local name together (Chengdu
 * over 成都市), which doubles every label and crowds the map. Without a name in the language, the Latin form for
 * Latin-script languages, else the local name.
 */
export function placeNameExpression(language: string): unknown[] {
    const lang = (language || 'en').split('-')[0].toLowerCase();
    const own = lang === 'zh' ? [['get', 'name:zh-Hans'], ['get', 'name:zh']] : [['get', `name:${lang}`]];
    const rest = LATIN_LANGUAGES.has(lang) ? [['get', 'name:latin'], ['get', 'name']] : [['get', 'name'], ['get', 'name:latin']];
    return ['coalesce', ...own, ...(lang === 'en' ? [['get', 'name_en']] : []), ...rest];
}

/** Every place-name label of the style in `language` (road numbers and other labels are left as they are). */
export function localizeLabels(map: StyleMap, language: string) {
    const expression = placeNameExpression(language);
    for (const layer of map.getStyle()?.layers ?? []) {
        const field = layer.layout?.['text-field'];
        if (field !== undefined && JSON.stringify(field).includes('"name') && !layer.id.startsWith('df-')) map.setLayoutProperty?.(layer.id, 'text-field', expression);
    }
}

/**
 * The zooms each level of place is named at, [from, to): the zoom a level starts at is its threshold. Levels overlap, as
 * on Stamen's Toner Lite (Cartokit's basemap): the large countries name a world map (where Toner Lite names continents),
 * cities join them from about a continent's scale, the largest first (PLACE_RANKS), states from a large country's, and
 * the countries give way only once the map is inside one.
 */
export const PLACE_NAME_ZOOMS = {
    largeCountry: [0, 7], country: [2.5, 7], smallCountry: [4, 8], state: [3.5, 8],
    major: [3, 24], city: [3, 24], town: [9, 24], suburb: [12, 24],
} as const satisfies Record<string, readonly [number, number]>;

/**
 * How important a city or town must be to be named as the map closes in: [zoom, rank] steps (OpenMapTiles rank: 1–10
 * the most important cities, then counting up by local importance), so places come in a few at a time, the largest
 * first, rather than a whole level at once.
 */
export const PLACE_RANKS: Partial<Record<keyof typeof PLACE_NAME_ZOOMS, [number, number][]>> = {
    city: [[2.5, 4], [3, 6], [4, 9], [5, 12], [6, 16], [7, 99]],
    town: [[2, 6], [6, 12], [7, 16], [8, 99]],
};

const sizes = (...stops: number[]) => ['interpolate', ['linear'], ['zoom'], ...stops];
const RANK = ['coalesce', ['get', 'rank'], 99];
/** Names sized by importance, as on Toner Lite: at each zoom, `[size, rank, size, …]` steps down as rank grows. */
const rankSizes = (...stops: [number, number[]][]) => ['interpolate', ['linear'], ['zoom'],
    ...stops.flatMap(([zoom, steps]) => [zoom, steps.length > 1 ? ['step', RANK, ...steps] : steps[0]])];

/**
 * The street map's place names (countries, states, cities, towns) in quiet lettering: countries and states in spaced
 * capitals, cities and towns as written, one regular weight, sizes a step below the styles' own, in greys (countries and major cities a shade darker, states lighter), with
 * a halo of the map's own, so the names never outweigh the data; and fewer of them, each level of place only at the
 * zooms it is about (PLACE_NAME_ZOOMS). Dark maps take light greys.
 */
export function quietPlaceNames(map: StyleMap, dark: boolean) {
    // Crisp on a solid halo, as on Toner Lite, but a step lighter than the data's own labels, which stay the darkest text
    // on the map; the hierarchy in shade and size.
    const ink = { country: dark ? '#c9ced3' : '#60656a', major: dark ? '#d3d8dc' : '#585d62', city: dark ? '#b3b9bf' : '#73787d',
        state: dark ? '#8f979e' : '#9a9fa4', small: dark ? '#9aa1a8' : '#868b90' };
    const halo = dark ? 'rgba(24,28,32,0.9)' : '#ffffff';
    for (const layer of map.getStyle()?.layers ?? []) {
        if (layer['source-layer'] !== 'place' || layer.id.startsWith('df-') || layer.layout?.['text-field'] === undefined) continue;
        const kind = /country/i.test(layer.id) ? 'country' : /state/i.test(layer.id) ? 'state' : /capital|large|major/i.test(layer.id) ? 'major'
            : /city/i.test(layer.id) ? 'city' : 'small';
        map.setPaintProperty?.(layer.id, 'text-color', ink[kind]);
        map.setPaintProperty?.(layer.id, 'text-halo-color', halo);
        map.setPaintProperty?.(layer.id, 'text-halo-width', dark ? 1.2 : 1.6);
        // Countries and states in spaced capitals (states smaller and lighter), towns and cities as written.
        map.setLayoutProperty?.(layer.id, 'text-transform', kind === 'country' || kind === 'state' ? 'uppercase' : 'none');
        map.setLayoutProperty?.(layer.id, 'text-letter-spacing', kind === 'country' ? 0.08 : kind === 'state' ? 0.1 : 0);
        // Cities and towns sized by importance (a big city's name larger, a small one's smaller, so more fit), and the more
        // important placed first where names compete; long names wrap.
        map.setLayoutProperty?.(layer.id, 'text-size', kind === 'country' ? sizes(2, 9.5, 6, 12) : kind === 'state' ? sizes(3.5, 8.5, 8, 10.5)
            : kind === 'major' || kind === 'city' ? rankSizes([3, [11, 3, 10]], [6, [13, 3, 12, 6, 10.5]], [9, [14.5, 4, 13, 8, 11.5]], [13, [16, 4, 14.5, 8, 13]])
            : rankSizes([6, [9.5]], [10, [11.5, 12, 10.5]], [14, [13, 12, 12]]));
        map.setLayoutProperty?.(layer.id, 'symbol-sort-key', RANK);
        map.setLayoutProperty?.(layer.id, 'text-max-width', 7);
        // Each level of place named only at the zooms it is about, handing over to the next as the map closes in
        // (PLACE_NAME_ZOOMS), with a little room round each name (MapLibre drops the ones that crowd).
        map.setLayoutProperty?.(layer.id, 'text-padding', 2);
        const level = kind === 'country' ? (/other|_3$/i.test(layer.id) ? 'smallCountry' : /minor|_2$/i.test(layer.id) ? 'country' : 'largeCountry')
            : kind === 'small' ? (/suburb|other|neighbourhood|quarter/i.test(layer.id) ? 'suburb' : 'town') : kind;
        let [from, to]: readonly [number, number] = PLACE_NAME_ZOOMS[level];
        // States, and cities and towns by importance, follow the map's own thresholds, earlier than the styles start them
        // (the tiles carry them): New York, then Buffalo, then Ithaca. Other levels never start before the style does.
        let own = level === 'state';
        const steps = PLACE_RANKS[level];
        if (steps && map.setFilter) {
            if (!JSON.stringify(layer.filter ?? null).includes('"zoom"')) {
                const ranks = ['step', ['zoom'], steps[0][1], ...steps.slice(1).flat()];
                map.setFilter(layer.id, ['all', layer.filter ?? true, ['<=', RANK, ranks]]);
            }
            from = steps[0][0];
            own = true;
        }
        const min = own ? from : Math.max(layer.minzoom ?? 0, from);
        const max = Math.min(layer.maxzoom ?? 24, to);
        if (min !== (layer.minzoom ?? 0) || max !== (layer.maxzoom ?? 24)) map.setLayerZoomRange?.(layer.id, min, Math.max(min, max));
        const font = layer.layout?.['text-font'];
        if (Array.isArray(font)) map.setLayoutProperty?.(layer.id, 'text-font', font.map(item => String(item).replace(/Bold|Italic/, 'Regular')));
    }
}

/**
 * OpenFreeMap's dark style in the dark map's own colours. As served it is near-black land on near-black water
 * (12 vs 27 grey), which hides the coastline; here water is the dark map's sea, land a step lighter, and parks,
 * buildings and roads steps above that, so the place reads at every zoom while staying quiet under the data.
 */
const DARK_STREETS: [RegExp, Record<string, unknown>][] = [
    [/^background$/, { 'background-color': '#2a3036' }],
    [/^water$/, { 'fill-color': '#181c20' }],
    [/^waterway$/, { 'line-color': '#181c20' }],
    [/^landcover_(ice|glacier)/, { 'fill-color': '#323940' }],
    [/^landuse_residential$/, { 'fill-color': '#2e343a' }],
    [/^(landcover_wood|landuse_park)$/, { 'fill-color': '#2c3535' }],
    [/^building$/, { 'fill-color': '#343b42', 'fill-outline-color': '#3b434b' }],
    [/^aeroway-(area|runway)$/, { 'fill-color': '#353c43', 'line-color': '#3d454d' }],
    [/^highway_(path|minor)$/, { 'line-color': '#394047' }],
    [/casing$/, { 'line-color': '#2a3036' }],
    [/^highway_major_(inner|subtle)$/, { 'line-color': '#434b53' }],
    [/^highway_motorway_(inner|subtle)$/, { 'line-color': '#4d565f' }],
    [/^railway/, { 'line-color': '#3a4148' }],
    [/^highway_name/, { 'text-color': '#848d96', 'text-halo-color': '#2a3036' }],
    [/^water_name/, { 'text-color': '#6f7f8d', 'text-halo-color': '#181c20' }],
];

export function paintDarkStreets(map: StyleMap) {
    for (const layer of map.getStyle()?.layers ?? []) {
        const paint = DARK_STREETS.find(([pattern]) => pattern.test(layer.id))?.[1];
        if (!paint) continue;
        for (const [key, value] of Object.entries(paint)) {
            if (key.split('-')[0] === layer.type || (layer.type === 'symbol' && key.startsWith('text-'))) map.setPaintProperty?.(layer.id, key, value);
        }
    }
}

/**
 * OpenFreeMap's Positron as a line map, after Stamen's Toner Lite (Cartokit's basemap): white land, flat light grey
 * water, no land use, parks or woods, buildings as outlines, and each road one fine grey line (no casing), darker the
 * more important it is, but all well under the data; borders soft grey. The quietest street map: the data carries the
 * colour.
 */
const LINE_STREETS: [RegExp, Record<string, unknown>][] = [
    [/^background$/, { 'background-color': '#ffffff' }],
    [/^water$/, { 'fill-color': '#e4e4e4' }],
    [/^waterway$/, { 'line-color': '#e4e4e4' }],
    [/^building$/, { 'fill-color': '#ffffff', 'fill-outline-color': '#dadada' }],
    [/^aeroway-area$/, { 'fill-color': '#f4f4f4' }],
    [/^aeroway-(runway|taxiway)$/, { 'line-color': '#e2e2e2' }],
    [/^road_(area_pier|pier)$/, { 'fill-color': '#ffffff', 'line-color': '#ffffff' }],
    [/motorway_(inner|bridge_inner)$/, { 'line-color': '#c2c2c2' }],
    [/motorway_subtle$/, { 'line-color': '#d0d0d0' }],
    [/^highway_major_inner$/, { 'line-color': '#d9d9d9' }],
    [/^highway_major_subtle$/, { 'line-color': '#e4e4e4' }],
    [/^highway_minor$/, { 'line-color': '#e9e9e9' }],
    [/^highway_path$/, { 'line-color': '#f1f1f1' }],
    [/^railway/, { 'line-color': '#dedede' }],
    [/^boundary_2$|^boundary_disputed$/, { 'line-color': '#b0b0b0' }],
    [/^boundary_/, { 'line-color': '#d2d2d2' }],
];
/** Fills and casings a line map leaves out. */
const LINE_STREETS_HIDDEN = /^(park|landuse_|landcover_)|_casing$|_dashline$/;
/** A line map's lines are finer than Positron's: roads, railways and borders at these shares of their width. */
const LINE_WIDTHS: [RegExp, number][] = [[/^railway/, 0.6], [/^boundary_/, 0.7], [/^(highway_|tunnel_|road_|aeroway-)/, 0.55]];

/** Lines finer than this blur into grey smears rather than read as lines. */
const FINEST_LINE = 0.8;

/** A width (a number, or a zoom curve's `interpolate` or `step`) scaled by `share`, the curve's shape kept, never under FINEST_LINE. */
export function scaleWidth(width: unknown, share: number): unknown {
    const scaled = (value: number) => value > 0 ? Math.max(FINEST_LINE, value * share) : value;
    if (typeof width === 'number') return scaled(width);
    if (!Array.isArray(width)) return width;
    const outputs = width[0] === 'interpolate' ? 4 : width[0] === 'step' ? 3 : -1;
    if (outputs < 0) return width;
    // interpolate: [op, curve, input, stop, out, …]; step: [op, input, out, stop, out, …].
    return width.map((item, index) => typeof item === 'number' && (width[0] === 'step' ? index === 2 || (index > 2 && index % 2 === 0)
        : index >= outputs && (index - outputs) % 2 === 0) ? scaled(item) : item);
}

export function paintLineStreets(map: StyleMap) {
    for (const layer of map.getStyle()?.layers ?? []) {
        if (LINE_STREETS_HIDDEN.test(layer.id)) { map.setLayoutProperty?.(layer.id, 'visibility', 'none'); continue; }
        const share = layer.type === 'line' ? LINE_WIDTHS.find(([pattern]) => pattern.test(layer.id))?.[1] : undefined;
        if (share && layer.paint?.['line-width'] !== undefined) map.setPaintProperty?.(layer.id, 'line-width', scaleWidth(layer.paint['line-width'], share));
        const paint = LINE_STREETS.find(([pattern]) => pattern.test(layer.id))?.[1];
        if (!paint) continue;
        for (const [key, value] of Object.entries(paint)) {
            if (key.split('-')[0] === layer.type || (layer.type === 'symbol' && key.startsWith('text-'))) map.setPaintProperty?.(layer.id, key, value);
        }
    }
}

/** The zoom (about a region's scale) from which seas, gulfs, straits, oceans and lakes are named. */
export const WATER_NAME_ZOOM = 5;

/**
 * Names of seas, oceans, gulfs, straits and lakes only once the map is on them (regional scale): on a world or
 * continent map they fill the water with words the data does not need. Rivers keep their own names.
 */
export function waterNamesWhenNear(map: StyleMap) {
    for (const layer of map.getStyle()?.layers ?? []) {
        if (layer['source-layer'] !== 'water_name') continue;
        map.setLayerZoomRange?.(layer.id, Math.max(layer.minzoom ?? 0, WATER_NAME_ZOOM), layer.maxzoom ?? 24);
    }
}
