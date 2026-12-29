// Copyright (c) Microsoft Corporation.
// Licensed under the MIT License.

import type { Layer } from './spec';
import { currentWorldBoundaries } from './worldBoundaries';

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

/** Where the controls go (view.layout); auto picks the place that serves the map best. */
export const MAP_LAYOUTS = ['auto', 'top', 'bottom', 'side'] as const;
export type MapLayoutName = typeof MAP_LAYOUTS[number];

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
    /** Boundaries for a data-fitted view. An explicit area supplies its own geography. */
    boundaries?: 'us-states' | 'us-counties';
    /** False hides the basemap's boundaries. */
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

/** The geography of a view, independent of whether borders are visible. */
function viewGeography({ area, boundaries }: MapView): GeographyName {
    if (area === undefined) return boundaries ?? 'world';
    if (isGeoFile(area)) return area;
    return isUsArea(area) ? 'us-states' : 'world';
}

/** A US map draws counties when a layer joins them. */
export function mapBoundaries(view: MapView, layers: Layer[]): GeographyName {
    if (view.borders === false) return 'none';
    const geography = viewGeography(view);
    if (geography !== 'us-states') return geography;
    const counties = layers.some(layer => [layer, layer.from, layer.to].some(location =>
        location?.key && (location.geo === 'us-counties' || (!location.geo && location.keyType === 'fips'))));
    return counties ? 'us-counties' : 'us-states';
}

/**
 * The projection a view uses: Web Mercator on a street map; on a drawn map its own, else Albers USA for a US area,
 * Mercator for a few places or a workspace file (flat, as web maps draw a country, city or region), and for the world
 * the projection of the space's own boundaries (the UN's Eckert IV) or Equal Earth.
 */
export function viewProjection(view: MapView): ProjectionName {
    if (view.projection === 'planar') return 'planar';
    if (streetTiles(view)) return 'mercator';
    if (view.projection) return view.projection;
    const geography = viewGeography(view);
    if (geography === 'us-states' || geography === 'us-counties') return 'albersUsa';
    if (isGeoFile(view.area) || Array.isArray(view.area)) return 'mercator';
    return defaultWorldProjection();
}

/** A flat world map's projection when its spec names none. */
export const defaultWorldProjection = (): ProjectionName => currentWorldBoundaries()?.projection ?? 'equalEarth';
