// Copyright (c) Microsoft Corporation.
// Licensed under the MIT License.

/**
 * A viewer's choices on a map, kept per map file (in the browser, like the thread's expansion), so leaving the map
 * and coming back, or reloading, finds it as they left it: the controls' values they set, the layers they showed or
 * hid, the legend entries they hid, and whether they minimised the controls. Only what differs from the map's own
 * defaults is kept; a choice for a control or layer the map no longer has is dropped when read.
 */

import type { Params } from './model';

export interface MapViewMemory {
    params?: Params;
    layers?: Record<string, boolean>;
    hidden?: Record<string, string[]>;
    minimized?: boolean;
}

const PREFIX = 'df_map_view:';

export function readMapView(key: string | undefined): MapViewMemory {
    if (!key) return {};
    try {
        const saved = JSON.parse(localStorage.getItem(PREFIX + key) || '{}');
        return saved && typeof saved === 'object' && !Array.isArray(saved) ? saved as MapViewMemory : {};
    } catch {
        return {};
    }
}

/** Keeps the choices, or forgets them when none differ from the map's defaults. */
export function writeMapView(key: string | undefined, memory: MapViewMemory) {
    if (!key) return;
    const empty = !Object.keys(memory.params ?? {}).length && !Object.keys(memory.layers ?? {}).length
        && !Object.keys(memory.hidden ?? {}).length && !memory.minimized;
    try {
        if (empty) localStorage.removeItem(PREFIX + key);
        else localStorage.setItem(PREFIX + key, JSON.stringify(memory));
    } catch { /* storage unavailable or full: the choices last as long as the view */ }
}
