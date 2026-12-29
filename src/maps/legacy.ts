// Copyright (c) Microsoft Corporation.
// Licensed under the MIT License.

import { isGeoFile, MAP_STYLES, type StreetLook } from './view';

const isRecord = (value: unknown): value is Record<string, unknown> =>
    typeof value === 'object' && value !== null && !Array.isArray(value);

const LEGACY_STREETS: Record<string, StreetLook> = { streets: 'colour', light: 'light', dark: 'dark', 'light-streets': 'light', 'dark-streets': 'dark' };

/**
 * A view in today's terms (area, style, streets). Earlier maps named their places `basemap` or `geography` (world, US
 * states or counties, a file, none), their street map `tiles` or `background`, and framed the whole geography with `fit`.
 */
function normalizeView(view: Record<string, unknown>) {
    const { basemap, geography, tiles, background, base, fit, ...next } = view;
    if (next.borders === 'us-states' || next.borders === 'us-counties') {
        next.boundaries ??= next.borders;
        delete next.borders;
    }
    const places = geography ?? basemap;
    if (next.area === undefined) {
        if (places === 'us-states' || places === 'us-counties') {
            // The old basemap chose the boundaries, not the extent, unless fit explicitly requested it.
            if (fit === 'geography' || fit === 'basemap') next.area = ['USA'];
            else next.boundaries ??= places;
        } else if (isGeoFile(places)) next.area = places;
        else if (fit === 'geography' || fit === 'basemap') next.area = 'world';
    }
    if (places === 'none' && next.borders === undefined) next.borders = false;
    const street = [background, tiles, base].find(value => typeof value === 'string' && LEGACY_STREETS[value]) as string | undefined;
    if (next.streets === undefined && street) next.streets = LEGACY_STREETS[street];
    if (next.style === undefined && typeof base === 'string' && (MAP_STYLES as readonly string[]).includes(base)) next.style = base;
    return next;
}

/**
 * A map in today's terms: its view (normalizeView), and, on an earlier US-counties map, its region layers keep
 * joining counties even if the user later changes the area.
 */
export function normalizeMap(raw: Record<string, unknown>): Record<string, unknown> {
    const view = isRecord(raw.view) ? raw.view : undefined;
    if (!view) return raw;
    const counties = (view.geography ?? view.basemap) === 'us-counties';
    const pin = (location: Record<string, unknown>) => location.key && !location.geo && !location.keyType ? { ...location, geo: 'us-counties' } : location;
    const layers = counties && Array.isArray(raw.layers)
        ? raw.layers.map(layer => isRecord(layer) ? {
            ...pin(layer),
            ...(isRecord(layer.from) ? { from: pin(layer.from) } : {}),
            ...(isRecord(layer.to) ? { to: pin(layer.to) } : {}),
        } : layer)
        : raw.layers;
    return { ...raw, view: normalizeView(view), ...(layers !== undefined ? { layers } : {}) };
}
