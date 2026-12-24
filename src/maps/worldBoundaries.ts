// Copyright (c) Microsoft Corporation.
// Licensed under the MIT License.

/**
 * The world boundaries maps draw: the World Bank's (geography.ts), or a space's own (its profile's `boundaries`;
 * py-src/data_formulator/spaces/README.md), e.g. the United Nations' (spaces/un_boundaries.py). Kept apart from
 * geography.ts so the app can set them without loading the maps.
 */

import type { ProjectionName } from './spec';

/** A note under a map, shown while its regions (by id, or by the source's status, e.g. "nsgt") are on the map. */
export interface BoundaryNote { text: string; regions: string[]; status?: string }

export interface WorldBoundaries {
    /** URL of the boundaries file: `{areas: FeatureCollection, lines: {coast, border, undetermined, control}}`. */
    data: string;
    /** World maps that name no projection use this one. */
    projection?: ProjectionName;
    /** The longitude at the middle of the world map. */
    central_meridian?: number;
    /** The source's credit under each map, linked to `url`. */
    credit?: string;
    url?: string;
    /** Always shown under a map. */
    statement?: string;
    notes?: BoundaryNote[];
}

let current: WorldBoundaries | null = null;

/** A space's world boundaries, or null for the World Bank's. */
export const currentWorldBoundaries = (): WorldBoundaries | null => current;

/** Draw a space's world boundaries on maps from now on (null: the World Bank's). */
export function setWorldBoundaries(next: WorldBoundaries | null | undefined): void {
    current = next?.data ? next : null;
}
