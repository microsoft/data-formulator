// Copyright (c) Microsoft Corporation.
// Licensed under the MIT License.

/**
 * The imperative D3 map renderer behind MapView. It owns an SVG (and a canvas for large
 * point sets), the projection, and zoom: pan and wheel on flat maps, drag to rotate on the
 * globe. React passes it a scene (layer models, selection) and receives hover and click hits.
 */

import * as d3 from 'd3';
import type { Feature, FeatureCollection, Geometry } from 'geojson';

import { isBlank } from '../data/types';
import { areaMembership, stateAbbr, toPlanar, type GeoSet } from './geography';
import { viewProjection } from './view';
import { featureAnchor } from './model';
import { frameBackground, viewStyle, type MapStyle } from './styles';
import type { LayerModel, LonLat, Mark } from './model';
import { arrowPath, CATEGORICAL_SCHEMES, DIVERGING_SCHEMES, SEQUENTIAL_SCHEMES, formatter, rampOnSurface, toNumber, type LegendModel } from './scales';
import { areaOutside, isGeoFile, streetTiles, type Layer, type MapView, type ProjectionName } from './spec';
import { localizeLabels, paintDarkStreets, paintLineStreets, quietPlaceNames, vectorAvailable, waterNamesWhenNear, vectorCamera, vectorStyleUrl } from './vectorTiles';

export interface Hit {
    layerId: string;
    mark: Mark;
    model: LayerModel;
}

export interface Scene {
    view: MapView;
    /** The map's geography: its regions, borders and place names (null for none). */
    geography: GeoSet | null;
    models: LayerModel[];
    selection: { layerId: string; keys: Set<string> } | null;
    /** Categories hidden from the legend, per layer. */
    hidden: Record<string, Set<string>>;
    /** Hovered legend entry: highlight its marks. */
    highlight: { layerIds: string[]; test: (mark: Mark) => boolean } | null;
    interactive: boolean;
    /** Changes when the spec or its data change; filters, frames, and selection keep the user's view. */
    fitVersion?: number;
    /** Floating panels ([x0, y0, x1, y1] in pixels): the map may nudge aside, but stays naturally sized. */
    obstacles?: [number, number, number, number][];
    /** The title and subtitle's box: only a faint wash backs it, so the fit makes room for it and a street map's names leave it clear. */
    title?: [number, number, number, number];
    /**
     * Finer boundaries for the scale being drawn (`worldWidth`: the projected width of 360°): the same regions with
     * the same ids, in more detail. Chosen at each draw, so a zoom never draws a level meant for another scale; joins,
     * label anchors and search stay on the set itself.
     */
    detail?: (set: GeoSet, worldWidth: number) => GeoSet;
    /** The app's language: vector street maps name places in it. */
    language?: string;
}

export interface RendererCallbacks {
    onHover: (hit: Hit | null, point: [number, number]) => void;
    onClick: (hit: Hit | null, event: MouseEvent) => void;
    /** Legends that depend on the zoom (hexbin, density). */
    onDynamicLegends?: (legends: Record<string, LegendModel | null>) => void;
    /** How much points and bubbles are drawn larger than at the opening view (markZoomFactor), when it changes. */
    onMarkScale?: (factor: number) => void;
    onInteract?: () => void;
    /** After a full draw: the projected width of 360° in pixels (picks the boundary detail). */
    onScale?: (worldWidth: number) => void;
    /** Whether the street tiles drawn are vector (OpenFreeMap) or raster, for their credit line. */
    onTileSource?: (vector: boolean) => void;
    /** After a full draw: whether a region shows in the frame (for notes about the regions on the map). */
    onFrame?: (inView: (feature: Feature) => boolean) => void;
    /** A lasso (shift-drag, or drag in lasso mode) selected these marks; null when it caught none. */
    onLasso?: (selection: { layerId: string; keys: Set<string> } | null) => void;
}



const ESRI = 'https://server.arcgisonline.com/ArcGIS/rest/services';
/**
 * How far past its edges the map may be dragged, as a share of the panel on each side (in screen
 * pixels, at any zoom): enough to bring what a floating panel covers into view, never enough to lose the map.
 */
export const PAN_SLACK = 0.5;
/** How small the globe may zoom out, as a share of its fitted size. */
export const GLOBE_MIN_ZOOM = 0.25;

/**
 * d3's pan rule, with the map's extent grown by PAN_SLACK of the panel in screen pixels (so in world units it
 * shrinks as the map zooms in): the map's edge may come in from the panel's edge, as far as that.
 */
export function constrainPan(transform: d3.ZoomTransform, viewport: [[number, number], [number, number]],
    extent: [[number, number], [number, number]], width: number, height: number): d3.ZoomTransform {
    const sx = width * PAN_SLACK / transform.k;
    const sy = height * PAN_SLACK / transform.k;
    const dx0 = transform.invertX(viewport[0][0]) - (extent[0][0] - sx);
    const dx1 = transform.invertX(viewport[1][0]) - (extent[1][0] + sx);
    const dy0 = transform.invertY(viewport[0][1]) - (extent[0][1] - sy);
    const dy1 = transform.invertY(viewport[1][1]) - (extent[1][1] + sy);
    return transform.translate(
        dx1 > dx0 ? (dx0 + dx1) / 2 : Math.min(0, dx0) || Math.max(0, dx1),
        dy1 > dy0 ? (dy0 + dy1) / 2 : Math.min(0, dy0) || Math.max(0, dy1));
}
/** Online street tiles (keyless, with the attribution each provider requires). */
export const TILE_STYLES: Record<string, { url: (z: number, x: number, y: number) => string; attribution: string; maxZoom: number }> = {
    light: { url: (z, x, y) => `${ESRI}/Canvas/World_Light_Gray_Base/MapServer/tile/${z}/${y}/${x}`, attribution: 'Tiles © Esri — Esri, HERE, Garmin, © OpenStreetMap contributors', maxZoom: 16 },
    dark: { url: (z, x, y) => `${ESRI}/Canvas/World_Dark_Gray_Base/MapServer/tile/${z}/${y}/${x}`, attribution: 'Tiles © Esri — Esri, HERE, Garmin, © OpenStreetMap contributors', maxZoom: 16 },
    streets: { url: (z, x, y) => `https://tile.openstreetmap.org/${z}/${x}/${y}.png`, attribution: '© OpenStreetMap contributors', maxZoom: 19 },
};
// The line street map has no picture tiles of its own: where it cannot draw, the light grey canvas stands in.
TILE_STYLES.lines = TILE_STYLES.light;

/** log2 of the most a street tile is stretched (1.15×) before the next level's sharper tiles are drawn. */
const TILE_STRETCH = 0.2;

/** Web Mercator's latitude limit: street tiles cover the world up to here. */
const MERCATOR_LIMIT = 85.0511287798;

const CANVAS_THRESHOLD = 2500;
/** A path of the triangles between nearby points (edges up to two grid steps), and a dot at each point. */
function meshPath(delaunay: d3.Delaunay<unknown>, placed: { point: [number, number] }[], spacing: number): string {
    const { triangles } = delaunay;
    const near = (a: number, b: number) => Math.hypot(placed[a].point[0] - placed[b].point[0], placed[a].point[1] - placed[b].point[1]) <= 2 * spacing;
    const parts: string[] = [];
    for (let index = 0; index < triangles.length; index += 3) {
        const [a, b, c] = [triangles[index], triangles[index + 1], triangles[index + 2]];
        if (near(a, b) && near(b, c) && near(c, a)) parts.push(`M${placed[a].point}L${placed[b].point}L${placed[c].point}Z`);
    }
    // Isolated points: a short closed line, which the round stroke turns into a dot.
    for (const { point: [x, y] } of placed) parts.push(`M${x},${y}h0.01`);
    return parts.join('');
}

/** Ids for the SVG filters and clips each renderer defines. */
let defsCounter = 0;

let measureContext: CanvasRenderingContext2D | null | undefined;
let measureFont: string | undefined;
/** Rendered text width in pixels (a canvas measurement; a per-character estimate without one). */
export function textWidth(text: string, size: number): number {
    if (measureContext === undefined) {
        try { measureContext = document.createElement('canvas').getContext('2d'); } catch { measureContext = null; }
    }
    if (!measureContext) return text.length * size * 0.6;
    measureFont ??= getComputedStyle(document.documentElement).getPropertyValue('--df-font').trim() || 'system-ui, sans-serif';
    measureContext.font = `${size}px ${measureFont}`;
    return measureContext.measureText(text).width;
}

interface Label {
    x: number; y: number; text: string; priority: number; model?: LayerModel; fill?: string;
    /** Font size in pixels (default 11, place names 10). */
    size?: number;
    /** Letter-spacing in em (place names in capitals are spaced out, wider the larger they are). */
    tracking?: number;
    /** A place name's anchor, for drawing it elsewhere (a vector street map's own label layer). */
    at?: LonLat;
    weight?: number;
    /** A basemap place name: smaller, quieter, below data labels. */
    place?: boolean;
    /** Text colour on the basemap (a track's name in its line colour); the halo still applies. */
    ink?: string;
    /** Bold, for the one place a map is about (a route map's hub). */
    strong?: boolean;
    /** A second place to try when the first is taken (below a point instead of above it). */
    alt?: { x: number; y: number };
}

const labelSize = (item: Label) => item.size ?? (item.place ? 9.5 : 11);
/** A label's drawn width, letter-spacing included. */
const labelWidth = (item: Label) => textWidth(item.text, labelSize(item)) + (item.tracking ?? 0) * labelSize(item) * item.text.length;

/** Whether the segment a–b crosses the box [x0, y0, x1, y1] grown by `pad` (Liang–Barsky clipping). */
export function segmentHitsBox(a: [number, number], b: [number, number], box: [number, number, number, number], pad = 0): boolean {
    const [x0, y0, x1, y1] = [box[0] - pad, box[1] - pad, box[2] + pad, box[3] + pad];
    const dx = b[0] - a[0], dy = b[1] - a[1];
    let t0 = 0, t1 = 1;
    for (const [p, q] of [[-dx, a[0] - x0], [dx, x1 - a[0]], [-dy, a[1] - y0], [dy, y1 - a[1]]]) {
        if (p === 0) { if (q < 0) return false; continue; }
        const r = q / p;
        if (p < 0) { if (r > t1) return false; t0 = Math.max(t0, r); } else { if (r < t0) return false; t1 = Math.min(t1, r); }
    }
    return true;
}

/** Signed distance from a point to a polygon's edges: positive inside (even–odd over its rings), negative outside. */
function polygonDistance(x: number, y: number, rings: number[][][]): number {
    let inside = false;
    let least = Infinity;
    for (const ring of rings) {
        for (let i = 0, j = ring.length - 1; i < ring.length; j = i++) {
            const [ax, ay] = ring[i], [bx, by] = ring[j];
            if ((ay > y) !== (by > y) && x < ((bx - ax) * (y - ay)) / (by - ay) + ax) inside = !inside;
            const dx = bx - ax, dy = by - ay;
            const t = dx || dy ? Math.max(0, Math.min(1, ((x - ax) * dx + (y - ay) * dy) / (dx * dx + dy * dy))) : 0;
            least = Math.min(least, (ax + t * dx - x) ** 2 + (ay + t * dy - y) ** 2);
        }
    }
    return (inside ? 1 : -1) * Math.sqrt(least);
}

/**
 * The point inside a polygon farthest from its edges (its pole of inaccessibility), found by refining square
 * cells best-first to `precision`, as Mapbox's polylabel does. Planar coordinates.
 */
export function poleOfInaccessibility(rings: number[][][], precision: number): [number, number] {
    const outer = rings[0] ?? [];
    const xs = outer.map(point => point[0]), ys = outer.map(point => point[1]);
    const [minX, maxX, minY, maxY] = [Math.min(...xs), Math.max(...xs), Math.min(...ys), Math.max(...ys)];
    const size = Math.min(maxX - minX, maxY - minY);
    if (!outer.length || !(size > 0)) return [minX || 0, minY || 0];
    type Cell = { x: number; y: number; h: number; d: number; max: number };
    const cell = (x: number, y: number, h: number): Cell => {
        const d = polygonDistance(x, y, rings);
        return { x, y, h, d, max: d + h * Math.SQRT2 };
    };
    // A max-heap on each cell's best possible distance.
    const heap: Cell[] = [];
    const push = (item: Cell) => {
        heap.push(item);
        for (let i = heap.length - 1; i > 0;) {
            const up = (i - 1) >> 1;
            if (heap[up].max >= heap[i].max) break;
            [heap[up], heap[i]] = [heap[i], heap[up]];
            i = up;
        }
    };
    const pop = () => {
        const top = heap[0];
        const last = heap.pop()!;
        if (heap.length) {
            heap[0] = last;
            for (let i = 0; ;) {
                const [l, r] = [2 * i + 1, 2 * i + 2];
                let m = i;
                if (l < heap.length && heap[l].max > heap[m].max) m = l;
                if (r < heap.length && heap[r].max > heap[m].max) m = r;
                if (m === i) break;
                [heap[m], heap[i]] = [heap[i], heap[m]];
                i = m;
            }
        }
        return top;
    };
    const h = size / 2;
    for (let x = minX; x < maxX; x += size) for (let y = minY; y < maxY; y += size) push(cell(x + h, y + h, h));
    let best = cell((minX + maxX) / 2, (minY + maxY) / 2, 0);
    for (let guard = 0; heap.length && guard < 5000; guard++) {
        const next = pop();
        if (next.d > best.d) best = next;
        if (next.max - best.d <= precision) continue;
        const half = next.h / 2;
        for (const [sx, sy] of [[-1, -1], [1, -1], [-1, 1], [1, 1]]) push(cell(next.x + sx * half, next.y + sy * half, half));
    }
    return [best.x, best.y];
}

const labelAnchors = new WeakMap<Feature, LonLat>();
/**
 * Where a region's name goes: the pole of inaccessibility of its largest part (computed on longitudes scaled by
 * the cosine of its latitude, so it is roughly equal-area), which stays on the land of curved or hollow shapes
 * (Italy, Croatia, Chile) where a centroid would fall off it. Falls back to the centroid anchor.
 */
/** A region's largest polygon (its mainland), where its name goes: the whole region for one polygon. */
const mainParts = new WeakMap<Feature, Feature>();
function mainPart(feature: Feature): Feature {
    const cached = mainParts.get(feature);
    if (cached) return cached;
    const geometry = feature.geometry;
    const polygons = geometry?.type === 'MultiPolygon' ? geometry.coordinates : [];
    const area = (rings: number[][][]) => d3.geoArea({ type: 'Polygon', coordinates: rings } as never);
    const largest = polygons.length > 1 ? polygons.reduce((best, rings) => area(rings) > area(best) ? rings : best) : null;
    const part = largest ? { type: 'Feature', properties: {}, geometry: { type: 'Polygon', coordinates: largest } } as Feature : feature;
    mainParts.set(feature, part);
    return part;
}

function labelAnchor(feature: Feature): LonLat {
    const cached = labelAnchors.get(feature);
    if (cached) return cached;
    const geometry = feature.geometry;
    const polygons = geometry?.type === 'Polygon' ? [geometry.coordinates] : geometry?.type === 'MultiPolygon' ? geometry.coordinates : [];
    let anchor = featureAnchor(feature);
    const largest = polygons.reduce<number[][][] | null>((best, rings) => {
        const area = (rings: number[][][]) => d3.geoArea({ type: 'Polygon', coordinates: rings } as never);
        return !best || area(rings) > area(best) ? rings : best;
    }, null);
    if (largest?.[0]?.length) {
        const lats = largest[0].map(point => point[1]);
        const scale = Math.cos(((Math.min(...lats) + Math.max(...lats)) / 2) * Math.PI / 180) || 1;
        const planar = largest.map(ring => ring.map(([lon, lat]) => [lon * scale, lat]));
        const xs = planar[0].map(point => point[0]);
        const precision = Math.max(Math.max(...xs) - Math.min(...xs), Math.max(...lats) - Math.min(...lats)) / 100;
        const [x, y] = poleOfInaccessibility(planar, precision);
        if (Number.isFinite(x) && Number.isFinite(y)) anchor = [x / scale, y];
    }
    labelAnchors.set(feature, anchor);
    return anchor;
}

/**
 * How far each mark's colour value stands from the middle of its layer's, 0 to 1 by rank: the extremes are
 * what a reader looks for first, so they are named first. Non-numeric colours leave every mark at 0.
 */
function colorExtremity(marks: readonly Mark[]): Map<string, number> {
    const valued = marks.filter(mark => !isBlank(mark.colorValue))
        .map(mark => ({ key: mark.key, value: Number(mark.colorValue) }))
        .filter(item => Number.isFinite(item.value))
        .sort((a, b) => a.value - b.value);
    if (valued.length < 2 || valued.length < marks.length / 2) return new Map();
    return new Map(valued.map((item, index) => [item.key, Math.abs(index / (valued.length - 1) - 0.5) * 2]));
}

/** One data label per this many square px of the plot: zoomed in, the marks in view share the same room. */
const LABEL_ROOM = 36000;
/** Place-name lettering by the place's on-screen box (px²): large countries larger, wider spaced and a touch heavier. */
const PLACE_TIERS = [
    { area: 40000, size: 11, tracking: 0.14, weight: 500 },
    { area: 8000, size: 9.5, tracking: 0.11, weight: 400 },
    { area: 0, size: 8.5, tracking: 0.08, weight: 400 },
] as const;
/** Place names keep this far inside the frame, in px, rather than being cut by its edge. */
const PLACE_MARGIN = 4;
/** Room kept round each data label, in px, so a dense map's names do not run together. */
const LABEL_PAD = { x: 6, y: 3 };

const isDark = (color: string | undefined) => {
    if (!color) return false;
    const rgb = d3.rgb(color);
    return 0.299 * rgb.r + 0.587 * rgb.g + 0.114 * rgb.b < 120;
};

/**
 * Eckert IV, an equal-area projection with rounded sides and a flat pole line: the projection of the UN's world maps
 * (map No. 4651). As d3-geo-projection's geoEckert4, which the app does not bundle.
 */
function eckert4Raw(lambda: number, phi: number): [number, number] {
    const k = (2 + Math.PI / 2) * Math.sin(phi);
    let theta = phi / 2;
    for (let i = 0, delta = Infinity; i < 10 && Math.abs(delta) > 1e-6; i++) {
        const cos = Math.cos(theta);
        theta -= delta = (theta + Math.sin(theta) * (cos + 2) - k) / (2 * cos * (1 + cos));
    }
    return [2 / Math.sqrt(Math.PI * (4 + Math.PI)) * lambda * (1 + Math.cos(theta)), 2 * Math.sqrt(Math.PI / (4 + Math.PI)) * Math.sin(theta)];
}
eckert4Raw.invert = (x: number, y: number): [number, number] => {
    const a = Math.max(-1, Math.min(1, y * Math.sqrt((4 + Math.PI) / Math.PI) / 2));
    const k = Math.asin(a);
    const c = Math.cos(k);
    return [x / (2 / Math.sqrt(Math.PI * (4 + Math.PI)) * (1 + c)), Math.asin(Math.max(-1, Math.min(1, (k + a * (c + 2)) / (2 + Math.PI / 2))))];
};

export function makeProjection(name: ProjectionName): d3.GeoProjection {
    switch (name) {
        case 'mercator': return d3.geoMercator();
        // A plan sits in a degree round 0°, 0° (see PlanarFrame), where the plate carrée is its own flat drawing.
        case 'planar':
        case 'equirectangular': return d3.geoEquirectangular();
        case 'orthographic': return d3.geoOrthographic().clipAngle(90);
        case 'albersUsa': return d3.geoAlbersUsa() as unknown as d3.GeoProjection;
        case 'albers': return d3.geoAlbers();
        case 'conicEqualArea': return d3.geoConicEqualArea();
        case 'azimuthalEqualArea': return d3.geoAzimuthalEqualArea();
        case 'stereographic': return d3.geoStereographic();
        case 'transverseMercator': return d3.geoTransverseMercator();
        case 'naturalEarth': return d3.geoNaturalEarth1();
        case 'eckert4': return d3.geoProjection(eckert4Raw).scale(180.739);
        default: return d3.geoEqualEarth();
    }
}

const SPHERE = { type: 'Sphere' } as unknown as d3.GeoPermissibleObjects;
/** The side (px) of the blank image that stands for a mark's room on the street map. */
const OBSTACLE_IMAGE = 8;
/** How far past its frame a street map pans, as a share of the frame on each side. */
const PIN_SLACK = 1;
/** The web-map zoom (about a metro region) a street map can always zoom out to, however closely it is framed. */
const PIN_ZOOM = 8;
/** Data narrower than this (degrees, about 300 m) is a point; it frames POINT_FRAME round it (about 700 m). */
const POINT_SPAN = 0.003;
const POINT_FRAME = 0.006;
/** Prefer the whole outline if it costs at most a fifth of the data's fitted scale. */
const WHOLE_MAP_MIN_SCALE = 0.8;
/** Land outside a drawn map's area, faded for context. */
const OUTSIDE_FADE = 0.35;
/** The rotation of a Pacific-centred world map (Datawrapper's "World (Pacific)"): centred on 160°E, edge near 20°W. */
const PACIFIC_CENTRED = -160;

/** A flow arc's control point: bowed to the left of travel, so A→B and B→A part ways. */
const arcControl = (from: [number, number], to: [number, number], curve: string): [number, number] => {
    const [dx, dy] = [to[0] - from[0], to[1] - from[1]];
    const bend = curve === 'straight' ? 0 : 0.22;
    return [(from[0] + to[0]) / 2 - dy * bend, (from[1] + to[1]) / 2 + dx * bend];
};

/** The shallow-water rings round the coast, widest first (stroke widths in px; half of each shows in the water). */
const SHORE_RINGS = [{ width: 12, opacity: 0.05 }, { width: 6, opacity: 0.06 }, { width: 2.5, opacity: 0.08 }] as const;
/** Land smaller than this across on screen (px, the square root of its area) takes no shallow-water rings. */
const SHORE_MIN_PX = 10;

type ShoreParts = { polygons: number[][][][]; sizes: number[]; last?: { count: number; geometry: Geometry } };
const shoreParts = new WeakMap<Feature, ShoreParts>();
/**
 * A coastline's land shapes, largest first, each kept with its size (the square root of its spherical area,
 * in radians), and the outline of the shapes at least `minSize` across. The last outline is kept, so redrawing at
 * a scale that keeps the same shapes reuses it.
 */
function coastAbove(feature: Feature, minSize: number): Geometry {
    let parts = shoreParts.get(feature);
    if (!parts) {
        const geometry = feature.geometry;
        const polygons = geometry?.type === 'Polygon' ? [geometry.coordinates] : geometry?.type === 'MultiPolygon' ? geometry.coordinates : [];
        const sized = polygons.map(coordinates => {
            const area = d3.geoArea({ type: 'Polygon', coordinates } as never);
            // A ring wound the other way measures the rest of the sphere.
            return { coordinates, size: Math.sqrt(Math.min(area, 4 * Math.PI - area)) };
        }).sort((a, b) => b.size - a.size);
        parts = { polygons: sized.map(item => item.coordinates), sizes: sized.map(item => item.size) };
        shoreParts.set(feature, parts);
    }
    const index = parts.sizes.findIndex(size => size < minSize);
    const count = index < 0 ? parts.sizes.length : index;
    if (parts.last?.count !== count) parts.last = { count, geometry: { type: 'MultiPolygon', coordinates: parts.polygons.slice(0, count) } as Geometry };
    return parts.last.geometry;
}

/** Layers drawn as flows, one line from place to place: flows, and routes (paths drawn leg by leg). */
const asFlows = (layer: Layer) => layer.type === 'flows' || (layer.type === 'paths' && !!layer.legs);

/** A line's outline narrowing from `width` at its origin to a point at its end (a tapered flow line). */
function taperPath(points: [number, number][], width: number): string {
    if (points.length < 2) return '';
    const left: [number, number][] = [];
    const right: [number, number][] = [];
    points.forEach((point, index) => {
        const before = points[Math.max(0, index - 1)];
        const after = points[Math.min(points.length - 1, index + 1)];
        const length = Math.hypot(after[0] - before[0], after[1] - before[1]) || 1;
        const [nx, ny] = [-(after[1] - before[1]) / length, (after[0] - before[0]) / length];
        const half = (width * (1 - 0.88 * index / (points.length - 1)) + 0.6) / 2;
        left.push([point[0] + nx * half, point[1] + ny * half]);
        right.push([point[0] - nx * half, point[1] - ny * half]);
    });
    const ring = [...left, ...right.reverse()];
    return `M${ring.map(([x, y]) => `${x.toFixed(1)},${y.toFixed(1)}`).join('L')}Z`;
}

type ScreenPoint = [number, number];

/**
 * A line as drawn on screen, for cutting it at its arrowhead: points along it, origin first, each with its
 * position along the line (0 at the origin, 1 at the end); the exact point at a position; and the line's
 * path up to a position.
 */
export interface Course {
    points: ScreenPoint[];
    ts: number[];
    at: (t: number) => ScreenPoint | null;
    upTo: (t: number) => string;
}

/**
 * The head a line of this width takes, in px: its length and half its width, each growing with the line, so
 * a hairline takes a slim small head and a broad line a broad one (to 22 px long) — not one fixed shape.
 */
export function headShape(width: number): { length: number; half: number } {
    const w = Math.max(0, width);
    return { length: Math.min(22, 4 + 2.6 * w), half: Math.min(12, 1 + 1.1 * w) };
}
/** A head wants its line this many head lengths long on screen; a shorter line shrinks it, down to `MIN_HEAD` of its size. */
const SHORT_LINE = 1.6;
const MIN_HEAD = 0.6;
/** A head shorter than this, in px, is not drawn: its line is too short to point anywhere. */
const MIN_HEAD_PX = 3;
/** How far a line runs into its head: a hair, so no seam shows, yet a translucent head does not show the line through it. */
const INTO_HEAD = 0.5;
/** Flow crowding is measured on a grid of this many px. */
const CROWD_CELL = 24;

/**
 * How crowded each flow's run is: the mean, over the grid cells it crosses, of the line ink in the cell (the
 * widths of every line through it, over the cell's size). 1 is a cell as full of line as it is wide.
 */
export function flowCrowding(runs: Map<string, ScreenPoint[]>, widthOf: (key: string) => number): Map<string, number> {
    const cellsOf = new Map<string, Set<number>>();
    const ink = new Map<number, number>();
    for (const [key, points] of runs) {
        const cells = new Set<number>();
        for (let index = 1; index < points.length; index++) {
            const [x0, y0] = points[index - 1];
            const [x1, y1] = points[index];
            const steps = Math.max(1, Math.ceil(Math.hypot(x1 - x0, y1 - y0) / (CROWD_CELL / 4)));
            for (let step = 0; step <= steps; step++) {
                const x = x0 + (x1 - x0) * step / steps;
                const y = y0 + (y1 - y0) * step / steps;
                cells.add(Math.floor(x / CROWD_CELL) * 100003 + Math.floor(y / CROWD_CELL));
            }
        }
        cellsOf.set(key, cells);
        const width = widthOf(key);
        for (const cell of cells) ink.set(cell, (ink.get(cell) ?? 0) + width);
    }
    // A line's crowding is that of the busier stretches it runs through (its 80th percentile cell): a long line
    // crossing a crowd and then open sea is still part of the crowd where it is seen with it.
    return new Map(Array.from(cellsOf, ([key, cells]) => {
        const values = Array.from(cells, cell => (ink.get(cell) ?? 0) / CROWD_CELL).sort((a, b) => a - b);
        return [key, values.length ? values[Math.min(values.length - 1, Math.floor(values.length * 0.8))] : 0];
    }));
}

/**
 * A flow's opacity from its crowding: 0.92 where it runs nearly alone (0.5), down to 0.75 where its cells hold 2.5 times
 * their width in line. A narrow range: it multiplies with a busy map's fade-in, and more turns lines washed out.
 */
export const crowdOpacity = (crowding: number) => 0.92 - 0.17 * Math.min(1, Math.max(0, (crowding - 0.5) / 2));

/** Where a busy map's flows fade in from, as a share of their opacity: enough that a line stays a line at its origin. */
const FADE_FROM = 0.4;

/** A flow map with at most this many places names them, and marks where its flows start with hollow rings. */
const NAMED_PLACES = 40;

/** Lines (and their heads) thinner than this, in px, take no halo. */
const HALO_MIN_WIDTH = 1.5;
/** A place this many flows arrive at takes their heads on a ring round it. */
const RING_ARRIVALS = 3;
/** At most this many flows arriving at one place keep a head: the largest. */
const HEAD_BUDGET = 12;

/** The position along a course `distance` px back from its end, or null where the course is shorter. */
function backFromEnd(points: ScreenPoint[], ts: number[], distance: number): number | null {
    let left = distance;
    for (let index = points.length - 1; index > 0; index--) {
        const step = Math.hypot(points[index][0] - points[index - 1][0], points[index][1] - points[index - 1][1]);
        if (step >= left) return ts[index] + (ts[index - 1] - ts[index]) * (step ? left / step : 0);
        left -= step;
    }
    return null;
}

export interface Arrow {
    /** The head's outline, and its two sides alone (the halo, which leaves its base to the line). */
    head: string;
    sides: string;
    /** The position along the line where the line ends, a hair inside the head. */
    cut: number;
}

/**
 * A filled arrowhead fitted to its line: its tip on the line's end — the place itself, whatever dot is
 * drawn there, which lies beneath it — or `ring` px short of it, where many flows arrive at one place and
 * their heads fan round it. It points from where the line runs a head's length back. A line too short for
 * its head shrinks it to 60% of its size, then to the line's own length; one a few px long has none, as has
 * a line whose end is out of view or cut by the map's edge. `crowd` shrinks a head that arrives among many at one place.
 */
export function fitArrow(course: Course, width: number, ring = 0, crowd = 1): Arrow | null {
    const { points, ts } = course;
    if (points.length < 2 || ts[ts.length - 1] < 1 - 1e-9) return null;
    let total = 0;
    for (let index = 1; index < points.length; index++) total += Math.hypot(points[index][0] - points[index - 1][0], points[index][1] - points[index - 1][1]);
    const shape = headShape(width);
    const full = shape.length * crowd;
    // A short line keeps a head at no less than 60% of its size — and no longer than the line itself, so the head is
    // all of it — rather than losing it and reading as dot–line–dot; only a line a few px long goes without.
    const scale = Math.max(MIN_HEAD, Math.min(1, total / (SHORT_LINE * (ring + full))));
    const length = Math.min(full * scale, 0.95 * total - ring);
    if (length < MIN_HEAD_PX) return null;
    const tipAt = ring > 0 ? backFromEnd(points, ts, ring) : 1;
    const baseAt = backFromEnd(points, ts, ring + length);
    const cut = backFromEnd(points, ts, ring + length - INTO_HEAD);
    if (tipAt === null || baseAt === null || cut === null) return null;
    const tip = course.at(tipAt);
    const base = course.at(baseAt);
    if (!tip || !base) return null;
    const reach = Math.hypot(tip[0] - base[0], tip[1] - base[1]);
    // A line the map's edge cuts jumps across the map between its samples: no head can sit on it there.
    if (!reach || reach > 2 * length) return null;
    const [ux, uy] = [(tip[0] - base[0]) / reach, (tip[1] - base[1]) / reach];
    const half = shape.half * (length / shape.length);
    const [bx, by] = [tip[0] - ux * length, tip[1] - uy * length];
    const f = (value: number) => value.toFixed(2);
    const left = `${f(bx - uy * half)},${f(by + ux * half)}`;
    const right = `${f(bx + uy * half)},${f(by - ux * half)}`;
    const point = `${f(tip[0])},${f(tip[1])}`;
    return { head: `M${point}L${left}L${right}Z`, sides: `M${left}L${point}L${right}`, cut };
}

/** A quadratic curve's point at `t`. */
const quadAt = (from: ScreenPoint, control: ScreenPoint, to: ScreenPoint, t: number): ScreenPoint => [
    (1 - t) ** 2 * from[0] + 2 * (1 - t) * t * control[0] + t ** 2 * to[0],
    (1 - t) ** 2 * from[1] + 2 * (1 - t) * t * control[1] + t ** 2 * to[1],
];

/** A flow's arc (or straight line) on screen as a course: its first stretch up to any `t` is a quadratic curve of its own. */
export function arcCourse(from: ScreenPoint, to: ScreenPoint, curve: string, steps = 32): Course {
    const control = arcControl(from, to, curve);
    const ts = d3.range(steps + 1).map(index => index / steps);
    return {
        points: ts.map(t => quadAt(from, control, to, t)), ts,
        at: t => quadAt(from, control, to, t),
        // De Casteljau: the curve up to t has its control point a share t of the way to the whole curve's.
        upTo: t => {
            const end = quadAt(from, control, to, t);
            return `M${from[0]},${from[1]}Q${from[0] + (control[0] - from[0]) * t},${from[1] + (control[1] - from[1]) * t} ${end[0]},${end[1]}`;
        },
    };
}

/**
 * A line through places on the map as a course: positions run evenly over its legs, each leg a great circle,
 * so the line is cut exactly where it is drawn. Places out of view (a globe's far side) are left out of its points.
 */
export function placesCourse(places: LonLat[], project: (place: LonLat) => ScreenPoint | null, path: d3.GeoPath, steps = 1): Course {
    const legs = places.length - 1;
    const interpolators = places.slice(1).map((place, index) => d3.geoInterpolate(places[index], place));
    const placeAt = (t: number): LonLat => {
        const position = Math.max(0, Math.min(legs, t * legs));
        const leg = Math.min(legs - 1, Math.floor(position));
        return interpolators[leg](position - leg) as LonLat;
    };
    const points: ScreenPoint[] = [];
    const ts: number[] = [];
    for (let index = 0; index <= legs * steps; index++) {
        const t = index / (legs * steps);
        const point = project(index % steps ? placeAt(t) : places[index / steps]);
        if (point) { points.push(point); ts.push(t); }
    }
    return {
        points, ts, at: t => project(placeAt(t)),
        upTo: t => {
            const leg = Math.min(legs - 1, Math.floor(t * legs));
            return path({ type: 'LineString', coordinates: [...places.slice(0, leg + 1), placeAt(t)] } as never) ?? '';
        },
    };
}

/** A lon/lat box: west, south, east, north. */
export type LonLatBox = [number, number, number, number];

const coordinateBoxes = new WeakMap<object, LonLatBox>();

/** The planar lon/lat box of nested coordinates, cached per array (boundaries are drawn many times, never edited). */
function coordinatesBox(coordinates: unknown): LonLatBox {
    const cached = coordinateBoxes.get(coordinates as object);
    if (cached) return cached;
    let west = Infinity, south = Infinity, east = -Infinity, north = -Infinity;
    const visit = (value: unknown[]) => {
        if (typeof value[0] === 'number') {
            const lon = value[0] as number, lat = value[1] as number;
            if (lon < west) west = lon;
            if (lon > east) east = lon;
            if (lat < south) south = lat;
            if (lat > north) north = lat;
        } else for (const item of value) visit(item as unknown[]);
    };
    visit(coordinates as unknown[]);
    const box: LonLatBox = [west, south, east, north];
    coordinateBoxes.set(coordinates as object, box);
    return box;
}

const boxesOverlap = (a: LonLatBox, b: LonLatBox) => a[0] <= b[2] && a[2] >= b[0] && a[1] <= b[3] && a[3] >= b[1];

/**
 * `shape` without the polygons and lines that lie wholly outside `view`, or null when none is left. Shapes come back
 * unchanged when nothing is dropped; anything that is not GeoJSON geometry (the sphere) is kept.
 */
export function cullShape(shape: unknown, view: LonLatBox): unknown {
    const value = shape as { type?: string; geometry?: unknown; features?: unknown[]; geometries?: unknown[]; coordinates?: unknown[] } | null;
    switch (value?.type) {
        case 'Feature': {
            const geometry = cullShape(value.geometry, view);
            return geometry === value.geometry ? shape : geometry ? { ...value, geometry } : null;
        }
        case 'FeatureCollection':
        case 'GeometryCollection': {
            const key = value.type === 'FeatureCollection' ? 'features' : 'geometries';
            const items = value[key] ?? [];
            const kept = items.map(item => cullShape(item, view)).filter(item => item !== null);
            return kept.length === items.length && kept.every((item, index) => item === items[index]) ? shape : kept.length ? { ...value, [key]: kept } : null;
        }
        case 'Polygon':
        case 'LineString':
        case 'MultiPoint':
            return value.coordinates?.length && boxesOverlap(coordinatesBox(value.coordinates), view) ? shape : null;
        case 'MultiPolygon':
        case 'MultiLineString': {
            const parts = value.coordinates ?? [];
            if (!parts.length || !boxesOverlap(coordinatesBox(parts), view)) return null;
            const kept = parts.filter(part => boxesOverlap(coordinatesBox(part), view));
            return kept.length === parts.length ? shape : kept.length ? { ...value, coordinates: kept } : null;
        }
        default:
            return shape;
    }
}

/** A fitted map's collision outline and bounds, in units of its projection's scale from its translate. */
/**
 * Points and bubbles grow as the map zooms in, more slowly than the map (about twice as large for eight times the
 * zoom, as ArcGIS's scale-dependent sizes do), so crowds part and single places grow easier to point at without
 * turning into blots; they shrink a little zoomed out. Sizes stay screen sizes (a size legend shows them at this factor).
 */
const MARK_ZOOM_EXPONENT = 1 / 3;
const MARK_ZOOM_RANGE: [number, number] = [0.7, 3];
export const markZoomFactor = (zoom: number) =>
    Math.round(100 * Math.min(MARK_ZOOM_RANGE[1], Math.max(MARK_ZOOM_RANGE[0], Math.max(1e-6, zoom) ** MARK_ZOOM_EXPONENT))) / 100;
/**
 * Hexagons are bins on the map (not on the screen): they grow with it as it zooms in, and each time the zoom grows by
 * HEX_LEVEL_STEP past the opening view they are binned again that much smaller on the ground (as tools that switch H3
 * resolutions by zoom do), so on screen a hexagon stays between its radius and that much more, and the bins keep still
 * while the map pans. Two levels to a doubling of the zoom, so detail comes in steps rather than all at once.
 */
export const HEX_LEVEL_STEP = Math.SQRT2;
export const hexLevel = (zoom: number) => Math.max(0, Math.floor(Math.log(Math.max(1e-6, zoom)) / Math.log(HEX_LEVEL_STEP) + 1e-9));

/** A bubble sized by zero is drawn as a hollow ring this large (px), so the place shows without claiming an area. */
const ZERO_RING = 2.5;

/** What placing a map among its panels charges for shrinking it (per share of its size) and for moving it (per share of the panel). */
const PLACE_SHRINK_COST = 0.5;
const PLACE_MOVE_COST = 0.25;
/** Data cropped past the panel's edge, per share of it, against data under a panel (1). */
const PLACE_CROP_COST = 3;

interface FitShape { outline: [number, number][]; bounds: [number, number, number, number]; scale: number; translate: [number, number]; keepWhole: boolean }

/** Text the renderer draws (legends, tooltips), translated by the host. */
export interface RendererStrings {
    points: (count: number) => string;
    density: string;
    low: string;
    high: string;
    perHexagon: string;
    total: (field: string) => string;
    logScale: string;
}

const ENGLISH: RendererStrings = {
    points: count => `${count} ${count === 1 ? 'point' : 'points'}`, density: 'Density', low: 'Low', high: 'High',
    perHexagon: 'Points per hexagon', total: field => `Total ${field}`, logScale: 'log scale',
};

export class MapRenderer {
    private svg: d3.Selection<SVGSVGElement, unknown, null, undefined>;
    private fieldIds?: string;
    private canvas: HTMLCanvasElement;
    private root: d3.Selection<SVGGElement, unknown, null, undefined>;
    private width = 0;
    private height = 0;
    private scene: Scene | null = null;
    private projection: d3.GeoProjection = d3.geoEqualEarth();
    private base = { scale: 1, translate: [0, 0] as [number, number], rotate: [0, 0, 0] as [number, number, number] };
    private transform = d3.zoomIdentity;
    private zoom: d3.ZoomBehavior<SVGSVGElement, unknown>;
    private fitKey = '';
    /** The fit's key without the panels' places (see baseProjection). */
    private fitFraming = '';
    /** What the map was last fitted to (null for a set centre and zoom). */
    private fitted: d3.GeoPermissibleObjects | null = null;
    private frame = 0;
    private animate = false;
    private spinTimer: d3.Timer | null = null;
    private canvasMarks: { model: LayerModel; mark: Mark; x: number; y: number; r: number }[] = [];
    private quadtree: d3.Quadtree<{ model: LayerModel; mark: Mark; x: number; y: number; r: number }> | null = null;
    private dynamicLegendKey = '';
    private lassoMode = false;
    private lassoPoints: [number, number][] | null = null;
    private suppressClick = false;
    /** Where point-like marks were drawn, per layer, for the lasso. */
    private positions = new Map<string, Map<string, [number, number]>>();
    /** Bubbles drawn this frame ([x0, y0, x1, y1]): place names stay off them. */
    private circleBoxes: [number, number, number, number][] = [];
    /** Spikes' bodies: no label covers them. */
    private spikeBoxes: [number, number, number, number][] = [];
    /** Lines drawn this frame (flows, routes, tracks) as screen polylines with half their width: place names stay off them. */
    private lineTraces: { points: ScreenPoint[]; half: number }[] = [];
    /** The last shallow-water outline built from several coastline features (see shoreShape). */
    private shoreCollection: { members: Geometry[]; shape: Geometry } | null = null;
    /** Mark states for the current draw, per layer. */
    private states = new Map<string, Map<string, { dim: boolean; selected: boolean; hidden: boolean }>>();
    /** The zoom the map was last fully drawn at; gestures on big maps transform that drawing until they end. */
    private drawnTransform = d3.zoomIdentity;
    private heavy = false;
    /** The vector street map under the SVG, while one is wanted: its MapLibre map once loaded, and its tile look. */
    private vector: { container: HTMLDivElement; style: string; map: import('maplibre-gl').Map | null; ready: boolean;
        /** Its labels' language, and what its layer of the map's own place names (a file area's) shows. */
        language?: string; placesKey?: string; dark?: boolean; obstaclesKey?: string } | null = null;
    /** Tile looks whose vector map could not load here (no WebGL, offline): they stay raster. */
    private vectorFailed = new Set<string>();
    private tileSource: boolean | null = null;
    /** Path data per element, keyed by the projection that produced it. */
    private pathKeys = new WeakMap<Element, { key: string; geometry: unknown }>();
    private projectionKey = '';
    /** The detail a boundary set is drawn in during the current draw (see Scene.detail). */
    private detailOf: (set: GeoSet) => GeoSet = set => set;
    /** Zoomed in on a flat map: the lon/lat box drawn (the panel and a panel's margin); geometry outside it is skipped. */
    private cullBox: LonLatBox | null = null;
    /** Between a zoom gesture's start and end. */
    private gesturing = false;
    /** The street-tile style and zoom level being drawn; earlier levels stay under it until it has loaded. */
    private tileStyle: string | null = null;
    private tileLevel: number | null = null;
    private tilesCovered = false;
    private loadedTiles = new WeakSet<Element>();

    constructor(svgElement: SVGSVGElement, canvas: HTMLCanvasElement, private callbacks: RendererCallbacks, private strings: RendererStrings = ENGLISH) {
        this.svg = d3.select(svgElement);
        this.canvas = canvas;
        this.svg.selectAll('*').remove();
        this.root = this.svg.append('g').attr('class', 'df-map-root');
        // Area layers sit under the basemap's borders (which keep their edges crisp); marks stand over them.
        for (const name of ['ocean', 'tiles', 'graticule', 'shore', 'land', 'layers', 'borders', 'marks', 'labels']) this.root.append('g').attr('class', `df-map-${name}`);
        this.svg.append('path').attr('class', 'df-map-lasso').attr('fill', 'rgba(31,119,180,0.08)').attr('stroke', '#1f77b4')
            .attr('stroke-width', 1).attr('stroke-dasharray', '4 3').style('pointer-events', 'none');
        this.zoom = d3.zoom<SVGSVGElement, unknown>()
            .scaleExtent([1, 4096])
            .constrain((transform, viewport, extent) => this.pinned ? this.keepTiledWorld(transform) : constrainPan(transform, viewport, extent, this.width, this.height))
            .filter(event => (!event.ctrlKey || event.type === 'wheel') && !event.button && event.type !== 'dblclick'
                && (event.type === 'wheel' || (!event.shiftKey && !this.lassoMode)))
            .on('start', () => { this.gesturing = true; this.stopSpin(); this.callbacks.onInteract?.(); this.callbacks.onHover(null, [0, 0]); })
            .on('zoom', event => {
                this.transform = event.transform;
                // Big flat maps follow the gesture with a transform and redraw when it ends.
                if (this.heavy && !this.isGlobe) this.applyGestureTransform();
                else this.schedule(false);
            })
            .on('end', () => {
                this.gesturing = false;
                // Street tiles fetch the level the gesture settled on.
                if ((this.heavy && !this.isGlobe) || this.tileStyle) this.schedule(false);
            });
        this.svg.call(this.zoom).on('dblclick.zoom', null);
        this.svg.on('dblclick', (event: MouseEvent) => this.onDoubleClick(event));
        this.svg.on('click', (event: MouseEvent) => {
            if (this.suppressClick) { this.suppressClick = false; return; }
            if ((event.target as Element).closest?.('[data-mark]')) return;
            const hit = this.canvasHit(d3.pointer(event, this.svg.node()));
            this.callbacks.onClick(hit, event);
        });
        this.svg.on('mousemove', (event: MouseEvent) => {
            if ((event.target as Element).closest?.('[data-mark]')) return;
            const point = d3.pointer(event, this.svg.node()) as [number, number];
            this.callbacks.onHover(this.canvasHit(point), point);
        });
        this.svg.on('mouseleave', () => this.callbacks.onHover(null, [0, 0]));
        this.svg.on('pointerdown.lasso', (event: PointerEvent) => {
            if (event.button || !(event.shiftKey || this.lassoMode) || !this.scene?.interactive) return;
            this.stopSpin();
            this.lassoPoints = [d3.pointer(event, this.svg.node()) as [number, number]];
            (this.svg.node() as SVGSVGElement).setPointerCapture?.(event.pointerId);
            event.preventDefault();
        });
        this.svg.on('pointermove.lasso', (event: PointerEvent) => {
            if (!this.lassoPoints) return;
            this.lassoPoints.push(d3.pointer(event, this.svg.node()) as [number, number]);
            this.svg.select('.df-map-lasso').attr('d', `M${this.lassoPoints.join('L')}Z`);
        });
        this.svg.on('pointerup.lasso', () => {
            const points = this.lassoPoints;
            this.lassoPoints = null;
            this.svg.select('.df-map-lasso').attr('d', null);
            if (points && points.length > 4) {
                this.suppressClick = true;
                window.setTimeout(() => { this.suppressClick = false; }, 0);
                this.callbacks.onLasso?.(this.lassoHits(points));
            }
        });
    }

    private applyGestureTransform() {
        const drawn = this.drawnTransform;
        const t = this.transform;
        const ratio = t.k / drawn.k;
        const x = t.x - ratio * drawn.x;
        const y = t.y - ratio * drawn.y;
        this.root.attr('transform', `translate(${x},${y}) scale(${ratio})`);
        this.canvas.style.transformOrigin = '0 0';
        this.canvas.style.transform = `matrix(${ratio},0,0,${ratio},${x},${y})`;
        this.followVector();
    }

    /**
     * The vector street map for `style` (a tile look), made on first need: MapLibre GL is loaded then, in its own
     * layer under the SVG, never handling input (the map's own zoom drives it). Null takes it away. A style that fails
     * to load before drawing (no WebGL, offline) is marked failed, and the map draws raster tiles instead.
     */
    private drawVector(style: string | null) {
        if (!style) { this.dropVector(); return; }
        const url = vectorStyleUrl(style)!;
        if (this.vector) {
            if (this.vector.style !== style) {
                this.vector.style = style;
                this.vector.ready = false;
                // Styles that share a source style (Lines and Light grey are both Positron) reload whole: a diff would
                // keep the other's repaint.
                this.vector.map?.setStyle(url, { diff: false });
            }
            this.followVector();
            return;
        }
        const svg = this.svg.node()!;
        const container = document.createElement('div');
        container.className = 'df-map-vector';
        Object.assign(container.style, { position: 'absolute', inset: '0', pointerEvents: 'none' });
        svg.parentElement?.insertBefore(container, svg);
        const vector: NonNullable<MapRenderer['vector']> = { container, style, map: null, ready: false };
        this.vector = vector;
        const fail = () => {
            if (this.vector !== vector || vector.ready) return;
            this.vectorFailed.add(vector.style);
            this.dropVector();
            this.schedule(false);
        };
        Promise.all([import('maplibre-gl'), import('maplibre-gl/dist/maplibre-gl.css')]).then(([maplibre]) => {
            if (this.vector !== vector) return;
            const camera = this.vectorView();
            const map = new maplibre.Map({
                container, style: url, interactive: false, attributionControl: false,
                // Still pictures copy the map's canvas.
                canvasContextAttributes: { preserveDrawingBuffer: true },
                fadeDuration: 0, minZoom: -2, maxZoom: 22, ...(camera ?? {}),
                // The camera is the map's own view, as it is: MapLibre would otherwise keep the world's top and bottom
                // edges out of view, moving a zoomed-out map off the place it shows (a world map slides to the equator).
                transformConstrain: (center, zoom) => ({ center, zoom }),
            });
            vector.map = map;
            map.on('style.load', () => {
                if (this.vector !== vector) return;
                vector.language = this.scene?.language ?? 'en';
                localizeLabels(map, vector.language);
                vector.dark = this.style.mode === 'dark';
                quietPlaceNames(map, vector.dark);
                waterNamesWhenNear(map);
                if (vector.style === 'dark') paintDarkStreets(map);
                if (vector.style === 'lines') paintLineStreets(map);
                vector.placesKey = undefined;
                vector.obstaclesKey = undefined;
                vector.ready = true;
                this.schedule(false);
            });
            map.on('error', fail);
        }).catch(fail);
    }

    /**
     * The map's place names (chosen as on any map: the larger places whose names fit inside them, in three sizes, within
     * a budget) as a label layer of the vector street map, in the map's own lettering, larger places first: MapLibre
     * places them and its city and town names together, dropping whichever would overlap, so the two never crowd each
     * other. Also keeps the street map's own names in the app's language.
     */
    private nameOnVector(names: Label[]) {
        const vector = this.vector;
        const map = vector?.map;
        if (!vector?.ready || !map) return;
        const language = this.scene?.language ?? 'en';
        if (vector.language !== language) { localizeLabels(map, language); vector.language = language; }
        const style = this.style;
        if (vector.dark !== (style.mode === 'dark')) { vector.dark = style.mode === 'dark'; quietPlaceNames(map, vector.dark); }
        const key = JSON.stringify([names.map(name => [name.text, name.size]), style.placeLabel, style.halo]);
        if (vector.placesKey === key) return;
        vector.placesKey = key;
        const data = { type: 'FeatureCollection', features: names.filter(name => name.at).map(name => ({ type: 'Feature',
            properties: { name: name.text, size: name.size ?? 10, tracking: name.tracking ?? 0, priority: name.priority },
            geometry: { type: 'Point', coordinates: name.at } })) };
        const source = map.getSource('df-places') as import('maplibre-gl').GeoJSONSource | undefined;
        if (source) {
            source.setData(data as never);
            map.setPaintProperty('df-places', 'text-color', style.placeLabel);
            map.setPaintProperty('df-places', 'text-halo-color', style.halo);
            return;
        }
        const font = ['Noto Sans Regular'];
        map.addSource('df-places', { type: 'geojson', data: data as never });
        map.addLayer({ id: 'df-places', type: 'symbol', source: 'df-places',
            layout: { 'text-field': ['get', 'name'], 'text-font': font.map(item => item.replace(/Bold/, 'Regular')), 'text-size': ['get', 'size'],
                'text-letter-spacing': ['get', 'tracking'], 'text-max-width': 8, 'symbol-sort-key': ['*', -1, ['get', 'priority']] },
            paint: { 'text-color': style.placeLabel, 'text-halo-color': style.halo, 'text-halo-width': 1.2 } } as never);
    }

    /**
     * The data's labels and larger marks as room the street map's own names must leave: an invisible label layer on top
     * of the street map's (MapLibre places the top layer's symbols first, and nothing after may overlap them), so a city
     * or road name that would run under a park's label or a bubble is dropped rather than drawn through it.
     */
    private obstaclesOnVector(labels: Label[], projection: d3.GeoProjection) {
        const vector = this.vector;
        const map = vector?.map;
        if (!vector?.ready || !map) return;
        const at = (x: number, y: number) => projection.invert?.([x, y]) ?? null;
        const features: { type: 'Feature'; properties: { text: string; size: number; icon: number }; geometry: { type: 'Point'; coordinates: [number, number] } }[] = [];
        for (const item of labels) {
            const place = item.place ? null : at(item.x, item.y);
            if (place) features.push({ type: 'Feature', properties: { text: item.text, size: labelSize(item), icon: 0 }, geometry: { type: 'Point', coordinates: place as [number, number] } });
        }
        const room = (x: number, y: number, side: number) => {
            const place = at(x, y);
            if (place) features.push({ type: 'Feature', properties: { text: '', size: 0, icon: side / OBSTACLE_IMAGE }, geometry: { type: 'Point', coordinates: place as [number, number] } });
        };
        for (const [x0, y0, x1, y1] of this.circleBoxes) room((x0 + x1) / 2, (y0 + y1) / 2, x1 - x0);
        // The title too, as a row of squares (a symbol's room is square): no street name shows through it. (The panels have
        // backing of their own.) Fixed on screen, its room moves on the map as it pans: kept as it was until the gesture ends.
        const title = this.scene?.title;
        if (title && this.gesturing && vector.obstaclesKey) return;
        if (title) {
            const [x0, y0, x1, y1] = title;
            const side = Math.max(8, (y1 - y0) / 2);
            for (let j = 0; j < 2; j++) for (let i = 0; i < Math.min(60, Math.ceil((x1 - x0) / side)); i++) {
                room(Math.min(x1 - side / 2, x0 + side * (i + 0.5)), y0 + side * (j + 0.5), side);
            }
        }
        const key = JSON.stringify(features.map(item => [item.properties.text, Math.round(item.properties.icon * 10),
            ...item.geometry.coordinates.map(value => Math.round(value * 1e5))]));
        if (vector.obstaclesKey === key) return;
        vector.obstaclesKey = key;
        const data = { type: 'FeatureCollection', features };
        const source = map.getSource('df-obstacles') as import('maplibre-gl').GeoJSONSource | undefined;
        if (source) { source.setData(data as never); return; }
        if (!map.hasImage('df-blank')) map.addImage('df-blank', { width: OBSTACLE_IMAGE, height: OBSTACLE_IMAGE, data: new Uint8Array(OBSTACLE_IMAGE * OBSTACLE_IMAGE * 4) });
        map.addSource('df-obstacles', { type: 'geojson', data: data as never });
        map.addLayer({ id: 'df-obstacles', type: 'symbol', source: 'df-obstacles',
            layout: { 'text-field': ['get', 'text'], 'text-size': ['get', 'size'], 'text-font': ['Noto Sans Regular'], 'text-padding': 3,
                'text-allow-overlap': true, 'text-ignore-placement': false, 'text-optional': true,
                'icon-image': 'df-blank', 'icon-size': ['get', 'icon'], 'icon-allow-overlap': true, 'icon-ignore-placement': false, 'icon-optional': true },
            paint: { 'text-opacity': 0, 'icon-opacity': 0 } } as never);
    }

    private dropVector() {
        if (!this.vector) return;
        this.vector.map?.remove();
        this.vector.container.remove();
        this.vector = null;
    }

    /** The vector map's camera for the map as it stands now (mid-gesture too). */
    private vectorView(): { center: [number, number]; zoom: number } | null {
        if (!this.scene || !this.width || !this.height) return null;
        const frame = this.flatFrame(this.transform);
        return vectorCamera(frame.scale, frame.translate, frame.rotate, this.width, this.height);
    }

    /**
     * A flat map's scale, translate and rotation under a zoom transform. A tiled map turns rather than slides as it is
     * panned sideways: the pan becomes a turn of the projection's central meridian, so the world wraps without end, the
     * map's own borders, data and names always drawn for what is in view, and the street map, whose world repeats,
     * follows the same centre.
     */
    private flatFrame(t: d3.ZoomTransform): { scale: number; translate: [number, number]; rotate: number } {
        const scale = this.base.scale * t.k;
        const x = this.base.translate[0] * t.k + t.x;
        const y = this.base.translate[1] * t.k + t.y;
        if (!this.tiledWorld) return { scale, translate: [x, y], rotate: this.base.rotate[0] };
        const turned = this.base.rotate[0] + ((x - this.width / 2) / scale) * (180 / Math.PI);
        return { scale, translate: [this.width / 2, y], rotate: ((turned + 540) % 360) - 180 };
    }

    private followVector() {
        const map = this.vector?.map;
        const camera = map ? this.vectorView() : null;
        if (!map || !camera) return;
        map.jumpTo(camera);
        // Drawn now, with the SVG over it, not on MapLibre's next frame: the two never part, even where frames are held
        // back (a page in the background, a still picture being taken).
        if (map.isStyleLoaded()) map.redraw();
    }

    /** Resolves once the vector street map has drawn what is in view (at once without one; at most `timeout` ms). */
    settled(timeout = 8000): Promise<void> {
        const map = this.vector?.map;
        if (!map || (this.vector!.ready && map.areTilesLoaded())) return Promise.resolve();
        return new Promise(resolve => {
            const timer = window.setTimeout(resolve, timeout);
            map.once('idle', () => { window.clearTimeout(timer); resolve(); });
        });
    }

    /** Set `d` only when the projection or geometry changed since the element was last drawn. */
    private setPath<E extends SVGPathElement, D>(selection: d3.Selection<E, D, d3.BaseType, unknown>, geometry: (datum: D) => unknown, path: d3.GeoPath) {
        const keys = this.pathKeys;
        const key = this.projectionKey;
        const view = this.cullBox;
        selection.each(function (datum) {
            const shape = geometry(datum);
            const drawn = keys.get(this);
            if (drawn && drawn.key === key && drawn.geometry === shape) return;
            // Zoomed in, geometry far outside the view is left out before d3 projects it: detailed boundaries for
            // the whole world would otherwise be projected and clipped on every draw.
            const visible = view ? cullShape(shape, view) : shape;
            this.setAttribute('d', visible ? path(visible as never) ?? '' : '');
            keys.set(this, { key, geometry: shape });
        });
    }

    setLassoMode(on: boolean) {
        this.lassoMode = on;
        this.svg.style('cursor', on ? 'crosshair' : '');
    }

    /** The layer with the most marks inside the lasso, and those marks. */
    private lassoHits(polygon: [number, number][]): { layerId: string; keys: Set<string> } | null {
        let best: { layerId: string; keys: Set<string> } | null = null;
        for (const model of this.scene?.models ?? []) {
            if (model.layer.visible === false || model.layer.type === 'heatmap' || model.layer.type === 'hexbin') continue;
            const drawn = this.positions.get(model.layer.id);
            const keys = new Set<string>();
            for (const mark of model.marks) {
                const point = drawn?.get(mark.key) ?? (mark.at ? this.project(mark.at) : null);
                if (point && d3.polygonContains(polygon, point)) keys.add(mark.key);
            }
            if (keys.size && (!best || keys.size >= best.keys.size)) best = { layerId: model.layer.id, keys };
        }
        return best;
    }

    destroy() {
        this.stopSpin();
        if (this.frame) cancelAnimationFrame(this.frame);
        this.svg.on('.zoom', null).on('click', null).on('mousemove', null).on('mouseleave', null).on('dblclick', null).on('.lasso', null);
        this.svg.selectAll('*').remove();
        this.dropVector();
    }

    setSize(width: number, height: number) {
        if (width === this.width && height === this.height) return;
        this.width = width;
        this.height = height;
        this.svg.attr('width', width).attr('height', height).attr('viewBox', `0 0 ${width} ${height}`);
        const ratio = window.devicePixelRatio || 1;
        this.canvas.width = Math.round(width * ratio);
        this.canvas.height = Math.round(height * ratio);
        this.canvas.style.width = `${width}px`;
        this.canvas.style.height = `${height}px`;
        this.vector?.map?.resize();
        this.fitKey = '';
        this.fitFraming = '';
        if (this.scene) this.draw(false);
    }

    update(scene: Scene, animate = true) {
        const previous = this.scene;
        this.scene = scene;
        if (!previous || previous.view !== scene.view) { this.fitKey = ''; this.fitFraming = ''; }
        this.schedule(animate && !!previous);
    }

    private get style(): MapStyle { return viewStyle(this.scene?.view ?? {}); }

    get isGlobe() { return viewProjection(this.scene?.view ?? {}) === 'orthographic'; }

    zoomBy(factor: number) {
        this.stopSpin();
        this.svg.transition().duration(250).call(this.zoom.scaleBy, factor);
    }

    /** A tiled map's fit, shrunk onto the whole tile level below it (so its data stays framed) about the fit's middle. */
    private snapFitToTileLevel(projection: d3.GeoProjection, fitted: d3.GeoPermissibleObjects) {
        const scale = 256 * 2 ** Math.floor(Math.log2(2 * Math.PI * projection.scale() / 256) + 1e-6) / (2 * Math.PI);
        if (!(scale > 0) || Math.abs(scale - projection.scale()) / scale < 1e-6) return;
        const [[x0, y0], [x1, y1]] = d3.geoPath(projection).bounds(fitted);
        const middle: [number, number] = [x0, y0, x1, y1].every(Number.isFinite) ? [(x0 + x1) / 2, (y0 + y1) / 2] : [this.width / 2, this.height / 2];
        const center = projection.invert?.(middle);
        if (!center) return;
        projection.scale(scale);
        const [x, y] = projection(center) ?? middle;
        const [tx, ty] = projection.translate();
        projection.translate([tx + middle[0] - x, ty + middle[1] - y]);
    }

    reset() {
        this.stopSpin();
        this.svg.transition().duration(400).call(this.zoom.transform, this.openedTransform);
    }

    /** Zoom to a feature or a point, as when a region is double-clicked or found by search. */
    zoomTo(target: Feature | LonLat) {
        if (!this.scene) return;
        this.stopSpin();
        if (this.isGlobe) {
            const [lon, lat] = Array.isArray(target) ? target : d3.geoCentroid(target);
            const start = this.transform;
            const k = Math.max(start.k, 1.5);
            // Globe pans rotate it; aim the pan so the target faces the viewer.
            const radians = 180 / Math.PI;
            const x = (-lon - this.base.rotate[0]) * (this.base.scale * k) / radians;
            const y = -(-lat - this.base.rotate[1]) * (this.base.scale * k) / radians;
            this.svg.transition().duration(700).call(this.zoom.transform, d3.zoomIdentity.translate(x, y).scale(k));
            return;
        }
        const base = this.baseProjection();
        const path = d3.geoPath(base);
        const bounds = Array.isArray(target)
            ? (() => { const point = base(target); return point ? [[point[0] - 40, point[1] - 40], [point[0] + 40, point[1] + 40]] : null; })()
            : path.bounds(target);
        if (!bounds || !bounds.flat().every(Number.isFinite)) return;
        const [[x0, y0], [x1, y1]] = bounds as [[number, number], [number, number]];
        const k = Math.min(64, 0.8 / Math.max((x1 - x0) / this.width, (y1 - y0) / this.height, 1e-6));
        const transform = d3.zoomIdentity.translate(this.width / 2, this.height / 2).scale(k).translate(-(x0 + x1) / 2, -(y0 + y1) / 2);
        this.svg.transition().duration(700).call(this.zoom.transform, transform);
    }

    /**
     * Where what the map is fitted to (its data, or its basemap) falls at the panel's current size, in its pixels:
     * [x0, y0, x1, y1]. Fitted now, so it holds before the next drawing.
     */
    fittedBounds(): [number, number, number, number] | null {
        if (!this.scene || !this.width || !this.height) return null;
        const projection = this.baseProjection();
        if (!this.fitted) return null;
        const [[x0, y0], [x1, y1]] = d3.geoPath(projection).bounds(this.fitted);
        return [x0, y0, x1, y1].every(Number.isFinite) ? [x0, y0, x1, y1] : null;
    }

    /** Draw now what waits for the next frame (a still picture is taken from what is drawn). */
    drawNow() {
        if (!this.frame) return;
        cancelAnimationFrame(this.frame);
        this.frame = 0;
        const animate = this.animate;
        this.animate = false;
        this.draw(animate);
    }

    /** The current projection, for placing HTML overlays. */
    project(point: LonLat): [number, number] | null {
        if (!this.visible(point)) return null;
        return this.projection(point) as [number, number] | null;
    }

    private stopSpin() {
        this.spinTimer?.stop();
        this.spinTimer = null;
    }

    private schedule(animate: boolean) {
        this.animate = this.animate || animate;
        if (this.frame) return;
        this.frame = requestAnimationFrame(() => {
            this.frame = 0;
            const animateNow = this.animate;
            this.animate = false;
            this.draw(animateNow);
        });
    }

    /** The fitted projection before zoom. */
    private baseProjection(): d3.GeoProjection {
        const scene = this.scene!;
        const view = scene.view;
        const name = viewProjection(view);
        const obstacles = scene.obstacles ?? [];
        const framing = JSON.stringify([name, view.center, view.zoom, view.rotate, view.area, view.streets, this.width, this.height,
            scene.geography?.name, scene.fitVersion ?? 0]);
        const key = JSON.stringify([framing, obstacles, scene.title]);
        // Panels that resize (a legend gaining a line as a slider steps) move a map the viewer has not touched; once
        // they have zoomed or panned, their view stays, and the panels' new places count at the next refit.
        // Moved by the viewer: away from where the fit itself left it (a tiled map opens zoomed in, which is not a move).
        const opened = this.openedTransform;
        const moved = this.transform.k !== opened.k || this.transform.x !== opened.x || this.transform.y !== opened.y;
        if (key === this.fitKey || (moved && framing === this.fitFraming)) {
            const projection = makeProjection(name);
            projection.scale(this.base.scale).translate(this.base.translate);
            if (name !== 'albersUsa') projection.rotate(this.base.rotate);
            return projection;
        }
        const { projection, fitted, collision, keepWhole } = this.prepareFit();
        this.fitted = fitted;
        const tiled = name === 'mercator' && !!streetTiles(view);
        const shape = fitted && collision && (obstacles.length || tiled) ? this.fitShape(projection, fitted, collision, keepWhole) : null;
        const placed = shape && this.placeAround(shape, obstacles, tiled, scene.title);
        if (placed) projection.scale(placed.scale).translate([placed.tx, placed.ty]);
        else if (fitted && tiled) this.snapFitToTileLevel(projection, fitted);
        this.base = {
            scale: projection.scale(), translate: projection.translate() as [number, number],
            rotate: name === 'albersUsa' ? [0, 0, 0] : projection.rotate() as [number, number, number],
        };
        this.fitKey = key;
        this.fitFraming = framing;
        this.transform = d3.zoomIdentity;
        this.svg.property('__zoom', d3.zoomIdentity);
        this.limitZoom(projection, name);
        // A tiled map opens within the world, like its zoom and pans: zoomed in until the world fills the panel's height.
        const [lowest] = this.zoom.scaleExtent();
        const opening = this.tiledWorld && lowest > 1
            ? d3.zoomIdentity.translate(this.width / 2, this.height / 2).scale(lowest).translate(-this.width / 2, -this.height / 2) : d3.zoomIdentity;
        const held = this.keepTiledWorld(opening);
        if (held !== d3.zoomIdentity) { this.transform = held; this.svg.property('__zoom', held); }
        this.openedTransform = this.transform;
        if (name === 'orthographic' && view.spin && this.scene?.interactive) this.startSpin();
        return projection;
    }

    /**
     * How the map would sit with panels in each of these arrangements, for choosing where the panels go (see
     * layout.ts): the fitted scale, the share of the data's places the panels cover, and how far the map's centre
     * is from the panel's (as a share of its size). Draws nothing and keeps the current view.
     */
    measureLayouts(scene: Scene, width: number, height: number, arrangements: [number, number, number, number][][]):
        ({ scale: number; covered: number; offset: number } | null)[] {
        const saved = { scene: this.scene, width: this.width, height: this.height, dataTarget: this.dataTarget, fittedToData: this.fittedToData };
        this.scene = scene;
        this.width = width;
        this.height = height;
        try {
            const { projection, fitted, collision, keepWhole } = this.prepareFit();
            const scale0 = projection.scale();
            const [tx0, ty0] = projection.translate();
            const shape = fitted && collision ? this.fitShape(projection, fitted, collision, keepWhole) : null;
            const places = this.dataPlaces(projection);
            return arrangements.map(boxes => {
                const tiled = viewProjection(scene.view) === 'mercator' && !!streetTiles(scene.view);
                const placed = shape && (boxes.length || tiled) ? this.placeAround(shape, boxes, tiled, scene.title) : null;
                const { scale, tx, ty } = placed ?? { scale: scale0, tx: tx0, ty: ty0 };
                const k = scale / scale0;
                const inside = ([x, y]: [number, number]) => {
                    const px = (x - tx0) * k + tx;
                    const py = (y - ty0) * k + ty;
                    return boxes.some(([x0, y0, x1, y1]) => px >= x0 && px <= x1 && py >= y0 && py <= y1);
                };
                const offScreen = ([x, y]: [number, number]) => {
                    const px = (x - tx0) * k + tx;
                    const py = (y - ty0) * k + ty;
                    return px < 0 || px > width || py < 0 || py > height;
                };
                // Hidden: under a panel, or past the panel's edge.
                const covered = places.length ? places.filter(place => inside(place) || offScreen(place)).length / places.length : 0;
                let offset = 0;
                if (shape) {
                    const [bx0, by0, bx1, by1] = shape.bounds;
                    offset = Math.hypot(((bx0 + bx1) / 2 * scale + tx - width / 2) / width, ((by0 + by1) / 2 * scale + ty - height / 2) / height);
                }
                return { scale, covered, offset };
            });
        } finally {
            Object.assign(this, saved);
        }
    }

    /** Where the data's places fall in a projection (a sample of them), for how much a panel would cover. */
    private dataPlaces(projection: d3.GeoProjection): [number, number][] {
        const globe = viewProjection(this.scene!.view) === 'orthographic';
        const rotate = globe ? projection.rotate() : [0, 0];
        const facing: LonLat = [-rotate[0], -rotate[1]];
        const points: [number, number][] = [];
        for (const { model, marks } of this.framedMarks(1500)) {
            for (const mark of marks) {
                for (const place of [mark.at ?? (mark.feature ? featureAnchor(mark.feature) : mark.line?.[0]), mark.to]) {
                    // The globe's far side is out of view.
                    if (!place || (globe && d3.geoDistance(place, facing) > Math.PI / 2)) continue;
                    const point = projection(place);
                    if (point && Number.isFinite(point[0]) && Number.isFinite(point[1])) points.push(point as [number, number]);
                }
            }
        }
        return points;
    }

    /**
     * The projection fitted to the whole panel, before the floating panels: what it frames (null for a set centre
     * and zoom, which stays put), and the data to consider when nudging around panels.
     */
    private prepareFit() {
        const scene = this.scene!;
        const view = scene.view;
        const name = viewProjection(view);
        const projection = makeProjection(name);
        const pad = 16;
        // Floating panels may nudge this natural fit, but never shrink it.
        const extent: [[number, number], [number, number]] = [[pad, pad], [Math.max(pad + 1, this.width - pad), Math.max(pad + 1, this.height - pad)]];
        const middle: [number, number] = [this.width / 2, this.height / 2];
        let fitted: d3.GeoPermissibleObjects | null = null;
        let keepWhole = false;
        // A plan's centre is in its own x/y.
        const planar = name === 'planar' ? scene.geography?.planar : undefined;
        const center = view.center && planar ? toPlanar(planar, view.center[0], view.center[1]) : view.center;
        if (name !== 'albersUsa' && view.rotate && name !== 'planar') projection.rotate(view.rotate as [number, number, number]);
        if (name === 'orthographic') {
            const listed = this.area();
            const middleOfData = center ?? (listed?.features.length ? d3.geoCentroid(listed.collection) as [number, number] : null) ?? this.dataCenter() ?? [0, 20];
            projection.rotate(view.rotate as [number, number, number] ?? [-middleOfData[0], -middleOfData[1], 0]);
            projection.fitExtent(extent, SPHERE);
            fitted = SPHERE;
        } else if (center && name !== 'albersUsa') {
            projection.fitExtent(extent, SPHERE);
            const scale = projection.scale() * (view.zoom ?? 1);
            if (name === 'mercator' || name === 'equirectangular' || name === 'transverseMercator' || name === 'planar') {
                // Placed by translate alone (not d3's center), so the cached base projection keeps it.
                projection.scale(scale).translate(middle);
                const [x, y] = projection(center as [number, number]) ?? middle;
                projection.translate([2 * middle[0] - x, 2 * middle[1] - y]);
            } else {
                projection.rotate([-center[0], -center[1], 0]).scale(scale).translate(middle);
            }
        } else {
            // A flat world turns so its edge falls where the data leaves the most room (routes across the
            // Pacific stay whole instead of being cut at the date line), unless the spec sets a rotation.
            // A few countries turn to the middle of the map instead, so none is cut at the edge.
            const listed = this.area();
            if (!view.rotate && name !== 'albersUsa' && scene.geography?.name.startsWith('countries')) {
                projection.rotate([listed?.features.length ? -d3.geoCentroid(listed.collection)[0] : this.edgeRotation(), 0, 0]);
            }
            let target = this.fitTarget(name);
            projection.fitExtent(extent, target);
            // Flow arcs bow out on screen past their ends: frame the arcs as drawn, not just their ends.
            const bulge = this.fittedToData ? this.flowBulge(projection) : [];
            if (bulge.length) {
                target = { type: 'FeatureCollection', features: [...(target as unknown as FeatureCollection).features,
                    { type: 'Feature', properties: {}, geometry: { type: 'MultiPoint', coordinates: bulge } } as Feature] } as unknown as d3.GeoPermissibleObjects;
                projection.fitExtent(extent, target);
            }
            // Compare at this panel's aspect ratio, in projected pixels. Include the marks and flow arcs
            // in the wider fit too: some can lie beyond the coastline.
            if (this.fittedToData && 'features' in target && scene.geography?.outline
                && !view.area && !view.center && !view.zoom && !streetTiles(view)) {
                const land = scene.geography.name.startsWith('countries') ? this.worldLand() : scene.geography.outline;
                const whole: d3.GeoPermissibleObjects = { type: 'FeatureCollection', features: [
                    ...target.features, ...(land.type === 'FeatureCollection' ? land.features : [land]),
                ] };
                const scale = projection.scale();
                const translate = projection.translate();
                projection.fitExtent(extent, whole);
                if (projection.scale() >= scale * WHOLE_MAP_MIN_SCALE) {
                    target = whole;
                    keepWhole = true;
                } else projection.scale(scale).translate(translate);
            }
            if (view.zoom && view.zoom !== 1) projection.scale(projection.scale() * view.zoom);
            else fitted = target;
        }
        return { projection, fitted, collision: fitted ? this.dataOutline(projection) : null, keepWhole };
    }

    /**
     * What the floating panels should avoid, in the projection's pixels: the data as drawn (its regions' edges
     * and middles, its points with their size, its routes and tracks along their curves). Basemap land and sea that
     * carry no data may sit under a panel, so the map stays large rather than dodging every coastline.
     */
    private dataOutline(projection: d3.GeoProjection): [number, number][] {
        const globe = viewProjection(this.scene!.view) === 'orthographic';
        const rotate = globe ? projection.rotate() : [0, 0];
        const facing: LonLat = [-rotate[0], -rotate[1]];
        const points: [number, number][] = [];
        const push = (point: [number, number] | null | undefined, radius = 0) => {
            if (!point || !Number.isFinite(point[0]) || !Number.isFinite(point[1])) return;
            points.push(point);
            if (radius > 2) points.push([point[0] - radius, point[1]], [point[0] + radius, point[1]], [point[0], point[1] - radius], [point[0], point[1] + radius]);
        };
        // The globe's far side is out of view.
        const at = (place: LonLat, radius = 0) => { if (!globe || d3.geoDistance(place, facing) < Math.PI / 2) push(projection(place) as [number, number] | null, radius); };
        const collect = (x: number, y: number) => push([x, y]);
        // Region edges, sampled as drawn (and clipped to the globe's near side).
        const edges = d3.geoPath(projection, { moveTo: collect, lineTo: collect, arc: collect, closePath: () => {} } as never);
        const steps = d3.range(0, 1.0001, 1 / 16);
        for (const { model, marks } of this.framedMarks(3000)) {
            const type = model.layer.type;
            if (type === 'labels') continue;
            const curve = asFlows(model.layer) ? model.layer.curve ?? (globe ? 'great-circle' : 'arc') : null;
            for (const mark of marks) {
                if (mark.feature && (type === 'regions' || type === 'shapes')) {
                    edges(mark.feature);
                    // A panel inside a large region touches none of its edges: its middle counts too.
                    at(featureAnchor(mark.feature));
                } else if (mark.line) {
                    mark.line.forEach(place => at(place));
                } else if (curve && mark.at && mark.to) {
                    if (curve === 'great-circle') {
                        const interpolate = d3.geoInterpolate(mark.at, mark.to);
                        steps.forEach(t => at(interpolate(t) as LonLat));
                        continue;
                    }
                    const from = projection(mark.at) as [number, number] | null;
                    const to = projection(mark.to) as [number, number] | null;
                    if (!from || !to) continue;
                    const control = arcControl(from, to, curve);
                    steps.forEach(t => push([(1 - t) ** 2 * from[0] + 2 * (1 - t) * t * control[0] + t * t * to[0],
                        (1 - t) ** 2 * from[1] + 2 * (1 - t) * t * control[1] + t * t * to[1]]));
                } else {
                    const radius = type === 'bubbles' || type === 'points' ? model.size.size(mark.sizeValue) : 0;
                    if (mark.at) at(mark.at, Number.isFinite(radius) ? radius : 0);
                    if (mark.to) at(mark.to);
                }
            }
        }
        return points;
    }

    /**
     * The marks the map is framed on, as chooseFitTarget takes them: the visible layers' (every layer's when all are
     * hidden), across all of a timeline's frames, so the panels keep clear of the data the frame was made for (not
     * just the frame showing). At most `limit` per layer, spread through them.
     */
    private framedMarks(limit: number): { model: LayerModel; marks: Mark[] }[] {
        const models = this.scene!.models;
        const shown = models.filter(model => model.layer.visible !== false);
        return (shown.length ? shown : models).map(model => {
            const all = model.fitMarks ?? model.marks;
            const step = Math.max(1, Math.ceil(all.length / limit));
            return { model, marks: step > 1 ? all.filter((_, index) => index % step === 0) : all };
        });
    }

    /**
     * The fitted map's outline (where panels collide) and bounds, in units of the projection's scale from its
     * translate: candidate fits differ only in scale and offset, so the outline is projected once and moved linearly.
     */
    private fitShape(projection: d3.GeoProjection, target: d3.GeoPermissibleObjects, collision: [number, number][], keepWhole: boolean): FitShape | null {
        const scale0 = projection.scale();
        const [tx0, ty0] = projection.translate();
        const toUnit = ([x, y]: [number, number]): [number, number] => [(x - tx0) / scale0, (y - ty0) / scale0];
        const points = collision.map(toUnit);
        const step = Math.max(1, Math.floor(points.length / 3000));
        const outline = step > 1 ? points.filter((_, index) => index % step === 0) : points;
        const [[bx0, by0], [bx1, by1]] = d3.geoPath(projection).bounds(target).map(point => toUnit(point as [number, number]));
        if (![bx0, by0, bx1, by1].every(Number.isFinite) || bx1 <= bx0 || by1 <= by0) return null;
        return { outline, bounds: [bx0, by0, bx1, by1], scale: scale0, translate: [tx0, ty0], keepWhole };
    }

    /**
     * Where the fitted map sits among the floating panels: its zoom and its middle chosen together. Each choice is
     * charged for the data it hides (under a panel or past the panel's edge), for shrinking the map, and for moving
     * it off its natural place: a map shrinks a little or slides aside to clear a panel when that shows data, and
     * keeps its natural fit when the panels only cover empty land. A tiled map (street tiles) takes the whole tile level
     * below its natural zoom, so its data stays framed; it slides to clear the panels. The title is no panel to read
     * through: data under it counts as data cropped, so the map makes room for it wherever it can.
     */
    private placeAround(shape: FitShape, obstacles: [number, number, number, number][], tiled = false,
        title?: [number, number, number, number]): { scale: number; tx: number; ty: number } {
        const { scale, translate: [tx, ty] } = shape;
        const [bx0, by0, bx1, by1] = shape.bounds;
        // The data's middle on screen: the map shrinks about it.
        const cx = (bx0 + bx1) / 2 * scale + tx;
        const cy = (by0 + by1) / 2 * scale + ty;
        // A sample is enough to compare choices.
        const step = Math.max(1, Math.floor(shape.outline.length / 1200));
        const outline = shape.outline.filter((_, index) => index % step === 0).map(([ux, uy]) => [ux * scale + tx - cx, uy * scale + ty - cy] as const);
        const margin = 6;
        const under = (x: number, y: number, [x0, y0, x1, y1]: [number, number, number, number]) =>
            x >= x0 - margin && x <= x1 + margin && y >= y0 - margin && y <= y1 + margin;
        // Data under a panel, and (counting for more: out of reach until panned, or under the title) past the panel's edge.
        const hidden = (factor: number, dx: number, dy: number) => {
            if (!outline.length) return 0;
            let covered = 0;
            let cropped = 0;
            for (const [ox, oy] of outline) {
                const x = cx + ox * factor + dx;
                const y = cy + oy * factor + dy;
                if (x < 2 || x > this.width - 2 || y < 2 || y > this.height - 2 || (title && under(x, y, title))) cropped++;
                else if (obstacles.some(box => under(x, y, box))) covered++;
            }
            return (covered + PLACE_CROP_COST * cropped) / outline.length;
        };
        // A tiled map takes the whole tile level below its natural zoom, so its data stays framed; others keep the
        // natural zoom or shrink by up to a fifth.
        const level = tiled ? 256 * 2 ** Math.floor(Math.log2(2 * Math.PI * scale / 256) + 1e-6) / (2 * Math.PI) : 0;
        const factors = tiled && level > 0 ? [level / scale] : [1, 0.95, 0.9, 0.85, 0.8];
        const shifts = [0, -0.03, 0.03, -0.06, 0.06, -0.1, 0.1, -0.15, 0.15];
        let best = { scale, tx, ty };
        let bestCost = Infinity;
        for (const factor of factors) {
            for (const x of shifts) {
                for (const y of shifts) {
                    const dx = x * this.width;
                    const dy = y * this.height;
                    if (shape.keepWhole && (Math.abs(dx) + (bx1 - bx0) * scale * factor / 2 > this.width / 2
                        || Math.abs(dy) + (by1 - by0) * scale * factor / 2 > this.height / 2)) continue;
                    const cost = hidden(factor, dx, dy) + PLACE_SHRINK_COST * Math.max(0, 1 - factor) + PLACE_MOVE_COST * Math.hypot(x, y);
                    if (cost < bestCost - 1e-9) {
                        bestCost = cost;
                        best = { scale: scale * factor, tx: cx + (tx - cx) * factor + dx, ty: cy + (ty - cy) * factor + dy };
                    }
                }
            }
        }
        return best;
    }

    /**
     * Keep the map anchored: no zooming out past the whole map, and no panning past its edges by more than
     * PAN_SLACK of the panel (see the zoom's constrain). The globe only limits zoom, and may shrink below its
     * fitted size (to see it whole beside the panels, or as a small globe); dragging rotates it.
     */
    private limitZoom(projection: d3.GeoProjection, name: ProjectionName) {
        const viewport: [[number, number], [number, number]] = [[0, 0], [this.width, this.height]];
        // Street tiles end where Web Mercator does (±85.05°): a tiled map stops at the world's top and bottom, as web maps
        // do, and zooms out no further than one turn of the world spans the panel; sideways it wraps (see flatFrame).
        const tiled = name === 'mercator' && !!streetTiles(this.scene?.view ?? {});
        const top = tiled ? projection([0, MERCATOR_LIMIT])?.[1] : undefined;
        const bottom = tiled ? projection([0, -MERCATOR_LIMIT])?.[1] : undefined;
        const [cx] = projection.translate();
        const half = Math.PI * projection.scale();
        this.tiledWorld = top !== undefined && bottom !== undefined && bottom > top ? [cx - half, top, cx + half, bottom] : null;
        // A street map is a local map, pinned round the place it frames: it pans no more than PIN_SLACK of a frame beyond
        // it (never past the world's top and bottom), and so zooms out only a few steps — though always as far as a
        // region round it (PIN_ZOOM), so a map framed on a few streets can still show the city they are in.
        const regional = (2 * Math.PI * projection.scale()) / (512 * 2 ** PIN_ZOOM);
        const slack = Math.max(PIN_SLACK, (regional - 1) / 2);
        this.pinned = this.tiledWorld ? [-slack * this.width, Math.max(this.tiledWorld[1], -slack * this.height),
            (1 + slack) * this.width, Math.min(this.tiledWorld[3], (1 + slack) * this.height)] : null;
        if (name === 'orthographic') {
            this.zoom.scaleExtent([GLOBE_MIN_ZOOM, 64]).translateExtent([[-Infinity, -Infinity], [Infinity, Infinity]]);
            return;
        }
        const basemap = this.scene?.geography;
        // A flat world stops zooming out at its land, as it is framed.
        const whole = name === 'albersUsa' || (basemap && !basemap.name.startsWith('countries') && basemap.outline)
            ? (basemap?.outline as d3.GeoPermissibleObjects | undefined)
            : basemap?.name.startsWith('countries') && name !== 'mercator' ? this.worldLand() : SPHERE;
        let content: [[number, number], [number, number]] = viewport;
        if (whole) {
            const bounds = d3.geoPath(projection).bounds(whole);
            if (bounds.flat().every(Number.isFinite) && bounds[1][0] > bounds[0][0] && bounds[1][1] > bounds[0][1]) content = bounds;
        }
        // The extent covers the whole map and the fitted view, so the starting view is always allowed.
        const extent: [[number, number], [number, number]] = [
            [Math.min(content[0][0], 0), Math.min(content[0][1], 0)],
            [Math.max(content[1][0], this.width), Math.max(content[1][1], this.height)],
        ];
        // A map framed on its data can zoom out until the whole basemap shows, no further.
        const minK = Math.min(1, this.width / Math.max(this.width, content[1][0] - content[0][0]), this.height / Math.max(this.height, content[1][1] - content[0][1]));
        // A street map zooms out no further than its pinned surroundings fill the panel.
        const pinnedK = this.pinned ? Math.max(this.width / (this.pinned[2] - this.pinned[0]), this.height / (this.pinned[3] - this.pinned[1])) : 0;
        this.zoom.scaleExtent([Math.max(0.05, pinnedK || minK), 4096]).translateExtent(extent);
    }

    /** The view the last fit opened at (zoomed in on a tiled map), so only the viewer's own zoom or pan counts as a move. */
    private openedTransform: d3.ZoomTransform = d3.zoomIdentity;
    /** The marks' size factor last drawn (markZoomFactor). */
    private markScale = 1;
    /** How far the viewer has zoomed from the opening view (1 there; 2 at twice its scale). */
    private zoomRatio(): number {
        return this.transform.k / (this.openedTransform.k || 1);
    }
    /** The tiled world's edges (one turn of longitude, Web Mercator's ±85.05°) in the fitted projection's pixels: [x0, y0, x1, y1]. */
    private tiledWorld: [number, number, number, number] | null = null;
    /** Where a street map may be panned, in the fitted projection's pixels: [x0, y0, x1, y1]. */
    private pinned: [number, number, number, number] | null = null;

    /** A view of a street map held within its pinned surroundings (centred on an axis where they are smaller than the panel). */
    private keepTiledWorld(transform: d3.ZoomTransform): d3.ZoomTransform {
        if (!this.pinned) return transform;
        const [x0, y0, x1, y1] = this.pinned;
        const k = transform.k;
        const hold = (at: number, low: number, high: number, size: number) => (high - low) * k <= size ? (size - (low + high) * k) / 2
            : Math.min(-low * k, Math.max(size - high * k, at));
        const x = hold(transform.x, x0, x1, this.width);
        const y = hold(transform.y, y0, y1, this.height);
        return x === transform.x && y === transform.y ? transform : d3.zoomIdentity.translate(x, y).scale(k);
    }

    private startSpin() {
        this.stopSpin();
        let last = 0;
        this.spinTimer = d3.timer(elapsed => {
            if (elapsed - last < 50) return;
            const step = (elapsed - last) * 0.004;
            last = elapsed;
            this.base.rotate = [this.base.rotate[0] + step, this.base.rotate[1], this.base.rotate[2]];
            this.draw(false);
        });
    }

    /**
     * The rotation (degrees) for a flat world map. Like Datawrapper's world basemaps, the edge only ever runs
     * through open ocean from pole to pole, so no continent is split: the Pacific (0°, the familiar map) or
     * the Atlantic (−160°, Pacific-centred, edge near 20°W). The Pacific-centred map is used only when it cuts
     * fewer flows and tracks along their shortest (great-circle) routes. A space's own boundaries may centre the
     * familiar map elsewhere (the UN's on 11°E).
     */
    private edgeRotation(): number {
        const home = -(this.scene?.geography?.boundaries?.central_meridian ?? 0);
        const routes: number[][] = [];
        for (const model of this.scene!.models) {
            if (model.layer.visible === false) continue;
            for (const mark of model.marks.slice(0, 1000)) {
                if (mark.at && mark.to) {
                    const interpolate = d3.geoInterpolate(mark.at, mark.to);
                    routes.push(d3.range(0, 1.0001, 1 / 24).map(t => interpolate(t)[0]));
                } else if (mark.line && mark.line.length > 1) routes.push(mark.line.map(point => point[0]));
            }
        }
        if (!routes.length) return home;
        const wrap = (lon: number) => ((lon + 540) % 360) - 180;
        const cuts = (rotation: number) => routes.filter(route => route.some((lon, index) =>
            // A step that jumps more than half the world crosses the edge.
            index > 0 && Math.abs(wrap(lon + rotation) - wrap(route[index - 1] + rotation)) > 180)).length;
        return cuts(PACIFIC_CENTRED) < cuts(home) ? PACIFIC_CENTRED : home;
    }

    /** The middle of the data's places: flows count both ends, so routes face the viewer whole. */
    private dataCenter(): LonLat | null {
        const points = this.scene!.models.flatMap(model => model.layer.visible === false ? [] : model.marks.flatMap(mark => [mark.at, mark.to]))
            .filter((point): point is LonLat => !!point);
        if (!points.length) return null;
        return d3.geoCentroid({ type: 'MultiPoint', coordinates: points } as unknown as d3.GeoPermissibleObjects) as LonLat;
    }

/** Whether the data reaches Antarctica: a region keyed to it, or places south of 60°S (Antarctic meteorites, stations). */
    private showsAntarctica(): boolean {
        const south = (point: LonLat | undefined) => !!point && point[1] < -60;
        return this.scene!.models.some(model => model.layer.visible !== false && (model.fitMarks ?? model.marks).some(mark =>
            mark.regionId === 'ATA' || south(mark.at) || south(mark.to) || !!mark.line?.some(south)));
    }

    private areaCache: { key: string; test: ((id: string) => boolean) | null; collection: FeatureCollection; features: Feature[] } | null = null;

    /** The map's list-of-places area in its boundaries (a test of region ids, and its regions); null without one. */
    private area(): { test: (id: string) => boolean; features: Feature[]; collection: d3.GeoPermissibleObjects } | null {
        const scene = this.scene;
        const set = scene?.geography;
        if (!scene || !set || !Array.isArray(scene.view.area)) return null;
        const key = JSON.stringify([scene.view.area, set.name]);
        if (this.areaCache?.key !== key) {
            const test = areaMembership(scene.view.area, set.name);
            const features: Feature[] = test ? set.features.filter(item => test(String(item.properties.id))) : [];
            this.areaCache = { key, test, features, collection: { type: 'FeatureCollection', features } };
        }
        const { test, features, collection } = this.areaCache;
        return test ? { test, features, collection: collection as d3.GeoPermissibleObjects } : null;
    }

    /** Whether a region of the map's boundaries is in its area (all are without a list of places). */
    private inArea(id: unknown): boolean {
        const area = this.area();
        return !area || area.test(String(id));
    }

    /** Antarctica as a land feature when the data reaches it and the boundaries leave it out (the World Bank set does). */
    private antarctica(): Feature[] {
        const basemap = this.scene?.geography;
        if (!basemap?.antarctica || !this.showsAntarctica() || basemap.byId.has('ATA')) return [];
        return [basemap.antarctica];
    }

    /** The world's land as one target, Antarctica only when the data includes it. */
    private worldLandCache: { key: string; target: FeatureCollection } | null = null;
    private worldLand(): FeatureCollection {
        const scene = this.scene!;
        const withAntarctica = this.showsAntarctica();
        const key = `${scene.geography!.name}:${withAntarctica}`;
        if (this.worldLandCache?.key !== key) {
            const features = [...this.antarctica(), ...scene.geography!.features.filter(item => withAntarctica || item.properties.id !== 'ATA')];
            this.worldLandCache = { key, target: { type: 'FeatureCollection', features } };
        }
        return this.worldLandCache.target;
    }

    /** Whether the last fit target was the data (not the basemap): only then do the flows' arcs widen the frame. */
    private fittedToData = false;

    /**
     * Where flow lines leave the straight line between their ends, as places: each arc's apex (a screen-space
     * curve, so its apex is an affine mix of the ends and stays put under the fit's scale and offset), or
     * points along a great circle. Empty when no flows bow.
     */
    private flowBulge(projection: d3.GeoProjection): LonLat[] {
        const points: LonLat[] = [];
        for (const model of this.scene!.models) {
            if (model.layer.visible === false || !asFlows(model.layer)) continue;
            const curve = model.layer.curve ?? (this.isGlobe ? 'great-circle' : 'arc');
            if (curve === 'straight') continue;
            for (const mark of model.marks.slice(0, 2000)) {
                if (!mark.at || !mark.to) continue;
                if (curve === 'great-circle') {
                    const interpolate = d3.geoInterpolate(mark.at, mark.to);
                    for (const t of [0.25, 0.5, 0.75]) points.push(interpolate(t) as LonLat);
                    continue;
                }
                const from = projection(mark.at);
                const to = projection(mark.to);
                if (!from || !to) continue;
                const control = arcControl(from as [number, number], to as [number, number], curve);
                // The quadratic curve's point halfway along, where it is furthest from the chord.
                const apex: [number, number] = [0.25 * from[0] + 0.5 * control[0] + 0.25 * to[0], 0.25 * from[1] + 0.5 * control[1] + 0.25 * to[1]];
                const place = projection.invert?.(apex);
                if (place && place.every(Number.isFinite)) points.push(place as LonLat);
            }
        }
        return points;
    }

    /** What the map frames: the data (default) or the basemap. */
    private fitTarget(name: ProjectionName): d3.GeoPermissibleObjects {
        const target = this.chooseFitTarget(name);
        this.fittedToData = target === this.dataTarget;
        return target;
    }

    private dataTarget: d3.GeoPermissibleObjects | null = null;

    private chooseFitTarget(name: ProjectionName): d3.GeoPermissibleObjects {
        this.dataTarget = null;
        const scene = this.scene!;
        const basemapTarget = (): d3.GeoPermissibleObjects => {
            if (scene.geography?.outline) {
                if (scene.geography.name.startsWith('countries')) {
                    if (name === 'mercator') return { type: 'Feature', properties: {}, geometry: { type: 'Polygon', coordinates: [[[-179.9, -58], [179.9, -58], [179.9, 78], [-179.9, 78], [-179.9, -58]]] } } as d3.GeoPermissibleObjects;
                    // A flat world frames its land, not the whole sphere: without Antarctica it is wider
                    // (about 2.3:1) and wastes no band of empty Southern Ocean (as Our World in Data does).
                    return name === 'orthographic' ? SPHERE : this.worldLand();
                }
                return scene.geography.outline as d3.GeoPermissibleObjects;
            }
            return name === 'albersUsa' ? { type: 'Feature', properties: {}, geometry: { type: 'MultiPoint', coordinates: [[-124.7, 49.4], [-66.9, 24.5], [-160, 19], [-150, 61]] } } as d3.GeoPermissibleObjects : SPHERE;
        };
        // The map's area frames it: the world, a file of its own, or a few places; without one, the data does.
        if (scene.view.area === 'world' || isGeoFile(scene.view.area)) return basemapTarget();
        const listed = this.area();
        if (listed?.features.length) return listed.collection;
        const features: Feature[] = [];
        const points: LonLat[] = [];
        // The visible layers frame the map; with every layer hidden, all of them do (the frame stays on the data, not the world).
        const shown = scene.models.filter(model => model.layer.visible !== false);
        for (const model of shown.length ? shown : scene.models) {
            for (const mark of model.fitMarks ?? model.marks) {
                // Marks keyed to a region (choropleths, and bubbles or spikes at a state's or country's centre) frame the
                // whole region, not just its centre, so the places stay whole on the map.
                if (mark.feature && !mark.to && !mark.line || model.layer.type === 'shapes') { if (mark.feature) features.push(mark.feature); }
                else if (mark.line) points.push(...mark.line);
                else {
                    if (mark.at) points.push(mark.at);
                    if (mark.to) points.push(mark.to);
                }
            }
        }
        if (!features.length && !points.length) return basemapTarget();
        // Regions covering most of the basemap frame the whole basemap (bounds across the antimeridian mislead).
        if (scene.geography && features.length >= 0.4 * scene.geography.features.length) return basemapTarget();
        const collection = {
            type: 'FeatureCollection',
            features: [...features, ...(points.length ? [{ type: 'Feature', properties: {}, geometry: { type: 'MultiPoint', coordinates: points } } as Feature] : [])],
        } as FeatureCollection;
        const [[west, south], [east, north]] = d3.geoBounds(collection);
        const lonSpan = east >= west ? east - west : 360 + east - west;
        // Data spread over most of the world frames the whole basemap.
        if (lonSpan > 250 && north - south > 90) return basemapTarget();
        // A single point (or places a few steps apart) frames a small area round it, a few streets across; anything larger,
        // however small (a walk round a campus), frames itself.
        if (lonSpan < POINT_SPAN && north - south < POINT_SPAN) {
            const [lon, lat] = d3.geoCentroid(collection);
            const half = POINT_FRAME / 2;
            return { type: 'Feature', properties: {}, geometry: { type: 'MultiPoint', coordinates: [[lon - half, lat - half], [lon + half, lat + half]] } } as d3.GeoPermissibleObjects;
        }
        this.dataTarget = collection as d3.GeoPermissibleObjects;
        return this.dataTarget;
    }

    /** Apply the zoom transform to the fitted projection: pan/scale on flat maps, rotate on the globe. */
    private currentProjection(): d3.GeoProjection {
        const projection = this.baseProjection();
        const t = this.transform;
        if (viewProjection(this.scene!.view) === 'orthographic') {
            const scale = this.base.scale * t.k;
            const radians = 180 / Math.PI;
            const lambda = this.base.rotate[0] + (t.x / scale) * radians;
            const phi = Math.max(-90, Math.min(90, this.base.rotate[1] - (t.y / scale) * radians));
            projection.scale(scale).rotate([lambda, phi, this.base.rotate[2]]).translate(this.base.translate);
        } else {
            const frame = this.flatFrame(t);
            projection.scale(frame.scale).translate(frame.translate);
            if (this.tiledWorld) projection.rotate([frame.rotate, this.base.rotate[1], this.base.rotate[2]]);
            // Zoomed in, clip far off-screen geometry so detailed boundaries stay cheap (with room for a pan).
            if (viewProjection(this.scene!.view) !== 'albersUsa' && this.zoomedIn(projection)) {
                projection.clipExtent([[-this.width, -this.height], [2 * this.width, 2 * this.height]]);
            }
        }
        return projection;
    }

    /**
     * Closer than the whole world (360° spans over twice the panel), whether by zooming or by a fit to the data:
     * finer boundaries are drawn, so off-screen geometry is culled and gestures transform the last drawing.
     */
    private zoomedIn(projection: d3.GeoProjection): boolean {
        return 2 * Math.PI * projection.scale() > 2 * this.width;
    }

    /** The coastline the shallow-water rings follow: its land shapes at least `minSize` across (radians), as one stable geometry. */
    private shoreShape(coast: Feature | FeatureCollection, minSize: number): Geometry {
        const features = coast.type === 'FeatureCollection' ? coast.features : [coast];
        const members = features.map(feature => coastAbove(feature, minSize));
        if (members.length === 1) return members[0];
        const cached = this.shoreCollection;
        if (cached && cached.members.length === members.length && cached.members.every((member, index) => member === members[index])) return cached.shape;
        const shape = { type: 'GeometryCollection', geometries: members } as Geometry;
        this.shoreCollection = { members, shape };
        return shape;
    }

    private visible(point: LonLat): boolean {
        if (!this.scene || viewProjection(this.scene.view) !== 'orthographic') return true;
        const [lambda, phi] = this.projection.rotate();
        return d3.geoDistance(point, [-lambda, -phi]) < Math.PI / 2 - 0.01;
    }

    /**
     * Zoomed in on a flat map (where the projection clips to a panel's margin around the view), the lon/lat box of
     * that clipped area, sampled through the inverse projection and padded. Null when the whole map may show.
     */
    private drawnBox(projection: d3.GeoProjection): LonLatBox | null {
        const name = this.scene ? viewProjection(this.scene.view) : null;
        if (!name || name === 'orthographic' || name === 'albersUsa' || !this.zoomedIn(projection) || !projection.invert) return null;
        let west = Infinity, south = Infinity, east = -Infinity, north = -Infinity;
        const steps = 12;
        for (let i = 0; i <= steps; i++) for (let j = 0; j <= steps; j++) {
            const point = projection.invert([-this.width + (3 * this.width * i) / steps, -this.height + (3 * this.height * j) / steps]);
            if (!point || !Number.isFinite(point[0]) || !Number.isFinite(point[1])) return null;
            west = Math.min(west, point[0]); east = Math.max(east, point[0]);
            south = Math.min(south, point[1]); north = Math.max(north, point[1]);
        }
        // Across the antimeridian the box would wrap; draw everything instead.
        if (east - west > 300) return null;
        const padX = (east - west) * 0.1 + 1, padY = (north - south) * 0.1 + 1;
        return [west - padX, south - padY, east + padX, north + padY];
    }

    private draw(animate: boolean) {
        const scene = this.scene;
        if (!scene || !this.width || !this.height) return;
        this.projection = this.currentProjection();
        const projection = this.projection;
        const path = d3.geoPath(projection);
        this.root.attr('transform', null);
        this.canvas.style.transform = '';
        this.drawnTransform = this.transform;
        // Albers USA is a composite projection without rotate().
        this.projectionKey = JSON.stringify([projection.scale(), projection.translate(), typeof projection.rotate === 'function' ? projection.rotate() : 0]);
        this.cullBox = this.drawnBox(projection);
        const worldWidth = 2 * Math.PI * projection.scale();
        // Each boundary set is drawn in the detail its scale calls for, chosen now (see Scene.detail).
        const details = new Map<GeoSet, GeoSet>();
        this.detailOf = set => {
            let found = details.get(set);
            if (!found) { found = scene.detail?.(set, worldWidth) ?? set; details.set(set, found); }
            return found;
        };
        const drawnBasemap = scene.geography ? this.detailOf(scene.geography) : null;
        this.states.clear();
        this.heavy = (scene.geography?.features.length ?? 0) + scene.models.reduce((count, model) => count + model.marks.length, 0) > 1500
            || !!scene.geography?.name.startsWith('countries') && this.zoomedIn(projection);
        this.callbacks.onScale?.(worldWidth);
        if (this.callbacks.onFrame) {
            const [width, height] = [this.width, this.height];
            this.callbacks.onFrame(feature => {
                // Bounds of what is drawn: empty for a region on a globe's far side.
                const [[x0, y0], [x1, y1]] = path.bounds(feature);
                return x1 >= x0 && x1 >= 0 && y1 >= 0 && x0 <= width && y0 <= height;
            });
        }
        const name = viewProjection(scene.view);
        const tiles = streetTiles(scene.view);
        // Transitions only on small maps; thousands of animated paths stutter.
        const duration = animate && scene.models.reduce((count, model) => count + model.marks.length, 0) <= 800 ? 300 : 0;

        const style = this.style;
        // A vector street map draws under the SVG once loaded; until then (and where it cannot) raster tiles show.
        const vectorStyle = tiles && vectorAvailable() && !this.vectorFailed.has(tiles) && vectorStyleUrl(tiles) ? tiles : null;
        this.drawVector(vectorStyle);
        const vectorShown = !!vectorStyle && !!this.vector?.ready;
        if (vectorShown !== this.tileSource && tiles) { this.tileSource = vectorShown; this.callbacks.onTileSource?.(vectorShown); }
        this.svg.style('background', vectorShown ? 'transparent' : frameBackground(style, name));
        // Ocean / sphere outline.
        const ocean = this.root.select<SVGGElement>('.df-map-ocean');
        // Quiet styles leave flat oceans unpainted: the land floats, and panels never cut an outline.
        const showSphere = !tiles && name !== 'albersUsa' && !!scene.geography?.name.startsWith('countries')
            && (name === 'orthographic' || style.sphere);
        ocean.selectAll<SVGPathElement, unknown>('path').data(showSphere ? [SPHERE] : [])
            .join('path').attr('d', path as never).attr('fill', style.ocean).attr('stroke', style.coast).attr('stroke-width', 0.6);

        this.drawTiles(vectorShown ? null : tiles, projection);

        const graticule = this.root.select<SVGGElement>('.df-map-graticule');
        graticule.selectAll<SVGPathElement, unknown>('path').data(scene.view.graticule && !tiles && name !== 'planar' ? [d3.geoGraticule10()] : [])
            .join('path').attr('d', path as never).attr('fill', 'none').attr('stroke', style.graticule).attr('stroke-width', 0.5);

        // Over a vector field (wind, currents) the field is the background, as on Windy: the basemap is only
        // its outlines (no land fill for the field to fade into), drawn to read on any colour.
        const overField = scene.models.some(model => model.layer.type === 'vectors' && model.layer.visible !== false && !!model.colorField);
        const fieldLine = (alpha: number) => style.mode === 'dark' ? `rgba(255,255,255,${alpha})` : `rgba(30,30,30,${alpha})`;
        // Basemap regions (no data), then their borders on top of the data layers.
        const land = this.root.select<SVGGElement>('.df-map-land');
        const regionsLayerIds = new Set(scene.models.filter(model => model.layer.type === 'regions' && model.layer.visible !== false && model.geoSet === scene.geography).map(model => model.layer.id));
        // Antarctica only takes room on world maps, unless the data includes it.
        const showsAntarctica = this.showsAntarctica();
        const withoutAntarctica = (set: GeoSet | null) => (set?.features ?? []).filter(item => showsAntarctica || item.properties.id !== 'ATA');
        // Outside a drawn map's list-of-places area the land is faded for context, or left out. A street map shows its own.
        const outside = this.area() && !tiles ? areaOutside(scene.view) : 'shown';
        const landFeatures = [...this.antarctica(), ...withoutAntarctica(drawnBasemap)].filter(item => outside !== 'hidden' || this.inArea(item.properties?.id));
        // A workspace file's lines (streets, rivers, transit) are drawn as lines, not filled.
        const isLine = (item: Feature) => /LineString$/.test(item.geometry?.type ?? '');
        const landPaths = land.selectAll<SVGPathElement, Feature>('path').data(tiles ? [] : landFeatures, item => String(item.id))
            .join('path').attr('fill', item => overField || isLine(item) ? 'none' : regionsLayerIds.size ? style.noData : style.land)
            .attr('stroke', item => isLine(item) ? (overField ? fieldLine(0.4) : style.coast) : 'none').attr('stroke-width', 0.8)
            .attr('fill-opacity', item => outside === 'faded' && !this.inArea(item.properties?.id) ? OUTSIDE_FADE : null)
            .attr('vector-effect', 'non-scaling-stroke');
        this.setPath(landPaths, item => item, path);
        const borders = this.root.select<SVGGElement>('.df-map-borders');
        // Interior borders, then the coastline (the land's outline) a shade darker. A space's own boundaries bring
        // their coastline as lines, and Antarctica as one of their areas.
        const antarcticaArea = showsAntarctica && drawnBasemap?.coastline ? drawnBasemap.byId.get('ATA') : undefined;
        const coastLines = drawnBasemap?.coastline
            ? (antarcticaArea ? { type: 'GeometryCollection', geometries: [drawnBasemap.coastline, antarcticaArea.geometry] } : drawnBasemap.coastline)
            : null;
        // A street map draws its own borders and names; over it the map draws only a workspace file's outlines (its own places).
        const fileOutlines = isGeoFile(scene.view.area);
        // An area alone (its outside hidden) is drawn by its own outlines: the world's borders would run on through empty space.
        const alone = outside === 'hidden' ? { type: 'FeatureCollection', features: (drawnBasemap?.features ?? []).filter(item => this.inArea(item.properties.id)) } : null;
        const outlines = alone ? [{ kind: 'coast', shape: alone as unknown }] : tiles && !fileOutlines ? [] : [
            ...(drawnBasemap?.borders ? [{ kind: 'border', shape: drawnBasemap.borders as unknown }] : []),
            ...(drawnBasemap?.undeterminedBorders ? [{ kind: 'undetermined', shape: drawnBasemap.undeterminedBorders as unknown }] : []),
            ...(drawnBasemap?.disputedBorders ? [{ kind: 'disputed', shape: drawnBasemap.disputedBorders as unknown }] : []),
            ...(coastLines && !tiles ? [{ kind: 'coast', shape: coastLines as unknown }] : []),
            ...(!coastLines && drawnBasemap?.outline && !tiles ? [{ kind: 'coast', shape: (showsAntarctica
                ? { type: 'FeatureCollection', features: [...(drawnBasemap.outline.type === 'FeatureCollection' ? drawnBasemap.outline.features : [drawnBasemap.outline]), ...this.antarctica()] }
                : drawnBasemap.outlineWithoutAntarctica ?? drawnBasemap.outline) as unknown }] : []),
        ];
        // Over a street map, a file's outlines read clearly but quietly (light on dark streets).
        const ink = (alpha: number) => style.mode === 'dark' ? `rgba(235,235,235,${alpha})` : `rgba(50,50,50,${alpha})`;
        const clearLine = ink(0.45);
        // Disputed borders are dotted, undetermined ones dashed (tightly dashed where the World Bank says so), grey as on
        // Datawrapper's world maps: visible on any fill.
        const marked = (kind: string) => kind === 'disputed' || kind === 'undetermined' || kind === 'tight';
        const borderPaths = borders.selectAll<SVGPathElement, { kind: string; shape: unknown }>('path').data(outlines, item => item.kind)
            .join('path').attr('fill', 'none').attr('vector-effect', 'non-scaling-stroke')
            .attr('stroke', item => marked(item.kind) ? (style.mode === 'dark' ? '#8a939b' : '#888888')
                : tiles ? clearLine : overField ? fieldLine(item.kind === 'coast' ? 0.55 : 0.25) : item.kind === 'coast' ? style.coast : style.border)
            .attr('stroke-width', item => item.kind === 'disputed' ? 1.2 : item.kind === 'undetermined' || item.kind === 'tight' ? 0.9 : item.kind === 'coast' ? 0.6
                : tiles ? 1 : 0.7).attr('stroke-linejoin', 'round')
            .attr('stroke-linecap', item => item.kind === 'disputed' ? 'round' : null)
            .attr('stroke-dasharray', item => item.kind === 'disputed' ? '0.5,3' : item.kind === 'undetermined' ? '3,2' : item.kind === 'tight' ? '1.5,1.5' : null)
            .style('pointer-events', 'none');
        this.setPath(borderPaths, item => item.shape, path);

        // Shallow water: the coastline again under the land, in widening translucent rings, so the sea darkens
        // towards the shore. The land covers each ring's inner half. Islands too small on screen to carry the rings
        // are left out: round a speck of land they would read as a smudge on the water.
        const coastShape = (coastLines && drawnBasemap?.outline
            ? (antarcticaArea ? { type: 'FeatureCollection', features: [...(drawnBasemap.outline as FeatureCollection).features, antarcticaArea] } : drawnBasemap.outline)
            : outlines.find(item => item.kind === 'coast')?.shape) as Feature | FeatureCollection | undefined;
        const shore = this.root.select<SVGGElement>('.df-map-shore');
        // A plan has rooms, not coasts: no shallow water round them.
        const shoreShape = style.shore && coastShape && !overField && name !== 'planar' && !alone ? this.shoreShape(coastShape, SHORE_MIN_PX / projection.scale()) : null;
        const shorePaths = shore.selectAll<SVGPathElement, typeof SHORE_RINGS[number]>('path').data(shoreShape ? SHORE_RINGS : [])
            .join('path').attr('fill', 'none').attr('vector-effect', 'non-scaling-stroke').attr('stroke-linejoin', 'round')
            .attr('stroke', style.shore ?? 'none').attr('stroke-width', ring => ring.width).attr('stroke-opacity', ring => ring.opacity)
            .style('pointer-events', 'none');
        // The rings share one outline: project it once, then copy its path data.
        this.setPath(shorePaths.filter((_, index) => index === 0), () => shoreShape, path);
        const shoreD = shorePaths.node()?.getAttribute('d') ?? '';
        shorePaths.filter((_, index) => index > 0).each(function () { if (this.getAttribute('d') !== shoreD) this.setAttribute('d', shoreD); });
        const visibleModels = scene.models.filter(model => model.layer.visible !== false);
        // Regions, shapes and fields fill areas, so borders draw over them; spikes, points, flows and paths stand over the
        // borders (a coastline must not cut through a spike).
        const areaTypes = new Set(['regions', 'shapes', 'heatmap', 'hexbin', 'vectors']);
        const layerGroups = (parent: string, models: LayerModel[]) => {
            const joined = this.root.select<SVGGElement>(parent).selectAll<SVGGElement, LayerModel>('g.df-map-layer').data(models, model => model.layer.id)
                .join('g').attr('class', 'df-map-layer').attr('data-layer', model => model.layer.id)
                .attr('opacity', model => model.layer.opacity ?? (model.layer.type === 'heatmap' ? 0.75 : 1));
            joined.order();
            return joined;
        };
        const areaGroups = layerGroups('.df-map-layers', visibleModels.filter(model => areaTypes.has(model.layer.type)));
        // Point markers lie beneath the lines and arrows that run to them, whatever order the layers are listed in:
        // an arrow's tip sits on its place, and a dot over it would hide it. Bubbles keep their place in the list:
        // their area is data, which lines drawn across them would hatch over.
        const dotTypes = new Set(['points']);
        const marks = visibleModels.filter(model => !areaTypes.has(model.layer.type));
        const markGroups = layerGroups('.df-map-marks', [...marks.filter(model => dotTypes.has(model.layer.type)), ...marks.filter(model => !dotTypes.has(model.layer.type))]);
        this.canvasMarks = [];
        this.positions.clear();
        this.circleBoxes = [];
        this.spikeBoxes = [];
        this.lineTraces = [];
        const dynamicLegends: Record<string, LegendModel | null> = {};
        const labelCandidates: Label[] = [];
        // Points and bubbles drawn at the zoom's size (their size function scaled for this drawing only).
        const markScale = markZoomFactor(this.zoomRatio());
        if (markScale !== this.markScale) { this.markScale = markScale; this.callbacks.onMarkScale?.(markScale); }
        const sized = (model: LayerModel): LayerModel => markScale === 1 || (model.layer.type !== 'points' && model.layer.type !== 'bubbles') ? model
            : { ...model, size: { ...model.size, size: (value: unknown) => model.size.size(value) * markScale } };
        for (const groups of [areaGroups, markGroups]) {
            groups.each((model, index, nodes) => {
                const group = d3.select<SVGGElement, LayerModel>(nodes[index]) as unknown as d3.Selection<SVGGElement, LayerModel, null, undefined>;
                const legend = this.drawLayer(group, sized(model), path, duration, labelCandidates);
                if (legend !== undefined) dynamicLegends[model.layer.id] = legend;
            });
        }
        this.drawCanvas();
        // A street map names its own places. A workspace file's places (neighbourhoods, a plan's rooms) are the map's own: their
        // names go into the street map as a label layer, so MapLibre spaces them against its city names.
        if (vectorShown) {
            const names: Label[] = [];
            if (scene.view.labels !== false && fileOutlines) this.placeLabels(scene.geography?.features ?? [], path, names);
            this.nameOnVector(names);
        }
        if (scene.view.labels !== false && !tiles && scene.interactive) {
            this.placeLabels([...this.antarctica(), ...withoutAntarctica(scene.geography)].filter(item => this.inArea(item.properties?.id)), path, labelCandidates);
        }
        const drawn = this.drawLabels(labelCandidates);
        if (vectorShown) this.obstaclesOnVector(drawn, projection);
        const legendKey = JSON.stringify(Object.entries(dynamicLegends).map(([id, legend]) => [id, legend && 'items' in legend ? legend.items.map(item => item.label) : legend && 'domain' in legend ? legend.domain : null]));
        if (legendKey !== this.dynamicLegendKey) {
            this.dynamicLegendKey = legendKey;
            this.callbacks.onDynamicLegends?.(dynamicLegends);
        }
    }

    /**
     * Street tiles, one group per zoom level. A new level draws over the last, which stays (scaled) until
     * every new tile in view has loaded, so zooming never flashes blank. Mid-gesture the drawn level is
     * scaled rather than fetching every level passed; the gesture's end fetches the level it settled on.
     */
    private drawTiles(style: string | null, projection: d3.GeoProjection) {
        const group = this.root.select<SVGGElement>('.df-map-tiles');
        const definition = style ? TILE_STYLES[style] : null;
        if (!definition || style !== this.tileStyle) {
            group.selectAll('*').remove();
            this.tileStyle = definition ? style : null;
            this.tileLevel = null;
            this.tilesCovered = false;
        }
        if (!definition) return;
        const origin = projection([-180, 85.05112878]);
        if (!origin) return;
        const size = 2 * Math.PI * projection.scale();
        // The level whose tiles are stretched least: at most 1.15× (rounding would stretch them up to 1.41×, which blurs,
        // twice over on a high-density screen), shrunk at most to 0.57×, where their names stay legible.
        const target = Math.max(0, Math.min(definition.maxZoom, Math.ceil(Math.log2(size / 256) - TILE_STRETCH)));
        const level = this.gesturing && this.tileLevel !== null ? this.tileLevel : target;
        this.tileLevel = level;
        const levels = () => group.selectAll<SVGGElement, number>(':scope > g');
        if (levels().filter(z => z === level).empty()) group.append('g').datum(level);
        levels().filter(z => z === level).raise();
        // Two earlier levels are enough to cover a quick zoom; farther ones go.
        levels().filter(z => z !== level).nodes()
            .sort((a, b) => Math.abs(d3.select<SVGGElement, number>(a).datum() - level) - Math.abs(d3.select<SVGGElement, number>(b).datum() - level))
            .slice(2).forEach(node => node.remove());

        const { width, height, loadedTiles } = this;
        const prune = () => this.pruneTiles();
        let covered = false;
        levels().each(function (z) {
            const count = 2 ** z;
            const tileSize = size / count;
            const x0 = Math.floor(-origin[0] / tileSize);
            const x1 = Math.floor((width - origin[0]) / tileSize);
            const y0 = Math.max(0, Math.floor(-origin[1] / tileSize));
            const y1 = Math.min(count - 1, Math.floor((height - origin[1]) / tileSize));
            const current = z === level;
            const place = (image: d3.Selection<SVGImageElement, { x: number; y: number }, null, undefined>) => image
                // Overlap by a pixel so tile seams do not show.
                .attr('x', tile => origin[0] + tile.x * tileSize - 0.25).attr('y', tile => origin[1] + tile.y * tileSize - 0.25)
                .attr('width', tileSize + 0.5).attr('height', tileSize + 0.5);
            const drawn = new Set<string>();
            d3.select(this).selectAll<SVGImageElement, { x: number; y: number }>('image').each(function (tile) {
                // An earlier level keeps only what it shows: loaded tiles in view.
                if (tile.x < x0 || tile.x > x1 || tile.y < y0 || tile.y > y1 || (!current && !loadedTiles.has(this))) { this.remove(); return; }
                drawn.add(`${tile.x}/${tile.y}`);
                place(d3.select(this));
            });
            // Zoomed out mid-gesture, the drawn tiles shrink rather than fetch many small ones.
            if (!current || level > target || (x1 - x0 + 1) * (y1 - y0 + 1) > 400) return;
            for (let x = x0; x <= x1; x++) {
                for (let y = y0; y <= y1; y++) {
                    if (drawn.has(`${x}/${y}`)) continue;
                    const wrapped = ((x % count) + count) % count;
                    d3.select(this).append('image').datum({ x, y }).attr('href', definition.url(z, wrapped, y)).attr('preserveAspectRatio', 'none')
                        .on('load error', function () { loadedTiles.add(this); prune(); })
                        .call(place);
                }
            }
            covered = true;
        });
        this.tilesCovered = covered;
        this.pruneTiles();
    }

    /** Once the current level covers the view and has loaded, the earlier levels under it go. */
    private pruneTiles() {
        if (!this.tilesCovered || this.tileLevel === null) return;
        const level = this.tileLevel;
        const groups = this.root.select('.df-map-tiles').selectAll<SVGGElement, number>(':scope > g');
        const current = groups.filter(z => z === level);
        if (current.selectAll<SVGImageElement, unknown>('image').nodes().some(node => !this.loadedTiles.has(node))) return;
        groups.filter(z => z !== level).remove();
    }

    private markState(model: LayerModel, mark: Mark): { dim: boolean; selected: boolean; hidden: boolean } {
        let layerStates = this.states.get(model.layer.id);
        if (!layerStates) { layerStates = new Map(); this.states.set(model.layer.id, layerStates); }
        let state = layerStates.get(mark.key);
        if (!state) { state = this.computeMarkState(model, mark); layerStates.set(mark.key, state); }
        return state;
    }

    private computeMarkState(model: LayerModel, mark: Mark): { dim: boolean; selected: boolean; hidden: boolean } {
        const scene = this.scene!;
        const hiddenSet = scene.hidden[model.layer.id];
        const hidden = !!hiddenSet?.size && model.color.categorical && hiddenSet.has(String(mark.colorValue));
        const selection = scene.selection?.layerId === model.layer.id ? scene.selection : null;
        const selected = !!selection?.keys.has(mark.key);
        const highlight = scene.highlight?.layerIds.includes(model.layer.id) ? scene.highlight : null;
        const dim = (!!selection && selection.keys.size > 0 && !selected) || (!!highlight && !highlight.test(mark));
        return { dim, selected, hidden };
    }

    private bindMarkEvents<E extends SVGElement>(selection: d3.Selection<E, Mark, SVGGElement, unknown>, model: LayerModel) {
        if (!this.scene?.interactive) return;
        selection
            .attr('data-mark', '')
            .style('cursor', 'pointer')
            .on('mousemove', (event: MouseEvent, mark) => this.callbacks.onHover({ layerId: model.layer.id, mark, model }, d3.pointer(event, this.svg.node()) as [number, number]))
            .on('mouseleave', () => this.callbacks.onHover(null, [0, 0]))
            .on('click', (event: MouseEvent, mark) => {
                event.stopPropagation();
                if (this.suppressClick) { this.suppressClick = false; return; }
                this.callbacks.onClick({ layerId: model.layer.id, mark, model }, event);
            })
            .on('dblclick', (event: MouseEvent, mark) => {
                event.stopPropagation();
                if (mark.feature && model.layer.zoomOnClick !== false) this.zoomTo(mark.feature);
                else if (mark.at) this.zoomTo(mark.at);
            });
    }

    /**
     * A vector layer's colour as a field under its arrows: each point colours the area nearest it
     * (its Voronoi cell), kept within reach of the data and blurred so the field reads as continuous.
     * Hovering the field describes the nearest point.
     */
    private drawVectorField(group: d3.Selection<SVGGElement, LayerModel, null, undefined>, model: LayerModel,
        placed: { mark: Mark; point: [number, number] }[]) {
        const layerGroup = group.selectAll<SVGGElement, number>('g.df-map-field').data(placed.length ? [0] : [])
            .join(enter => enter.insert('g', ':first-child').attr('class', 'df-map-field'));
        if (!placed.length) return;
        const delaunay = d3.Delaunay.from(placed, item => item.point[0], item => item.point[1]);
        // The grid's spacing: the typical distance to a point's nearest neighbour.
        const gaps = placed.map((item, index) => d3.min(Array.from(delaunay.neighbors(index)), other =>
            Math.hypot(placed[other].point[0] - item.point[0], placed[other].point[1] - item.point[1])) ?? Infinity).filter(Number.isFinite);
        const spacing = Math.max(2, d3.median(gaps) ?? 10);
        const [x0, x1] = d3.extent(placed, item => item.point[0]) as [number, number];
        const [y0, y1] = d3.extent(placed, item => item.point[1]) as [number, number];
        const voronoi = delaunay.voronoi([x0 - spacing, y0 - spacing, x1 + spacing, y1 + spacing]);

        const ids = (this.fieldIds ??= `df-map-field-${++defsCounter}`);
        const defs = this.svg.selectAll<SVGDefsElement, number>('defs.df-map-defs').data([0]).join('defs').attr('class', 'df-map-defs');
        const id = `${ids}-${model.layer.id.replace(/[^\w-]/g, '_')}`;
        defs.selectAll<SVGFilterElement, string>(`filter#${id}-blur`).data([id]).join(enter => enter.append('filter').attr('id', `${id}-blur`)
            .attr('x', '-10%').attr('y', '-10%').attr('width', '120%').attr('height', '120%')
            .call(filter => filter.append('feGaussianBlur')))
            .select('feGaussianBlur').attr('stdDeviation', spacing * 0.35);
        // Within reach of a point, so scattered stations do not colour the empty space between them; the
        // mask is blurred a few pixels, so the edge is soft but short (a long fade would read as calm).
        defs.selectAll<SVGFilterElement, string>(`filter#${id}-soft`).data([id]).join(enter => enter.append('filter').attr('id', `${id}-soft`)
            .attr('x', '-20%').attr('y', '-20%').attr('width', '140%').attr('height', '140%')
            .call(filter => filter.append('feGaussianBlur')))
            .select('feGaussianBlur').attr('stdDeviation', Math.min(4, spacing * 0.2));
        defs.selectAll<SVGMaskElement, string>(`mask#${id}-mask`).data([id]).join('mask').attr('id', `${id}-mask`)
            .attr('maskUnits', 'userSpaceOnUse').attr('x', x0 - 3 * spacing).attr('y', y0 - 3 * spacing)
            .attr('width', x1 - x0 + 6 * spacing).attr('height', y1 - y0 + 6 * spacing)
            .selectAll<SVGGElement, number>('g').data([0]).join('g').attr('filter', `url(#${id}-soft)`)
            // The data's triangles (not those bridging gaps), thickened by half a step: straight edges, round corners.
            .selectAll('path').data([meshPath(delaunay, placed, spacing)]).join('path')
            .attr('d', d => d).attr('fill', 'white').attr('stroke', 'white').attr('stroke-width', spacing).attr('stroke-linejoin', 'round');

        layerGroup.attr('filter', `url(#${id}-blur)`).attr('mask', `url(#${id}-mask)`);
        const cells = layerGroup.selectAll<SVGPathElement, Mark>('path.df-map-cell').data(placed.map(item => item.mark), mark => mark.key)
            .join('path').attr('class', 'df-map-cell')
            .attr('d', (_mark, index) => voronoi.renderCell(index))
            .attr('fill', mark => model.color.color(mark.colorValue))
            .attr('stroke', mark => model.color.color(mark.colorValue)).attr('stroke-width', 0.6)
            .attr('opacity', mark => this.markState(model, mark).dim ? 0.25 : 1);
        this.bindMarkEvents(cells, model);
    }

    /** Draw one layer; returns a legend for zoom-dependent layers (hexbin, heatmap). */
    private drawLayer(group: d3.Selection<SVGGElement, LayerModel, null, undefined>, model: LayerModel, path: d3.GeoPath,
        duration: number, labels: Label[]): LegendModel | null | undefined {
        const projection = this.projection;
        const { layer } = model;
        const type = layer.type;
        const stroke = layer.stroke;
        const project = (point: LonLat | undefined) => point && this.visible(point) ? projection(point) as [number, number] | null : null;
        // A layer whose mark type changed (an edit) starts empty: old marks would never be redrawn.
        if (group.attr('data-type') !== type) group.selectAll('*').remove();
        group.attr('data-type', type);

        if (type === 'regions' || type === 'shapes') {
            // Regions of the map's own boundaries outside its area are not drawn: the area is what the map is about.
            const shown = model.geoSet === this.scene?.geography && this.area() ? model.marks.filter(mark => this.inArea(mark.regionId)) : model.marks;
            const regions = group.selectAll<SVGPathElement, Mark>('path.df-map-region').data(shown, mark => mark.key)
                .join('path').attr('class', 'df-map-region').attr('stroke-linejoin', 'round').attr('vector-effect', 'non-scaling-stroke');
            // Regions draw in the detail their set is drawn in at this scale; the mark keeps its own feature for anchors.
            const detail = model.geoSet ? this.detailOf(model.geoSet) : undefined;
            this.setPath(regions, mark => detail && detail !== model.geoSet && mark.regionId ? detail.byId.get(mark.regionId) ?? mark.feature : mark.feature, path);
            const fill = (mark: Mark) => model.color.color(mark.colorValue);
            (duration ? regions.transition().duration(duration) as unknown as typeof regions : regions).attr('fill', mark => this.markState(model, mark).hidden ? this.style.noData : fill(mark));
            regions
                .attr('fill-opacity', mark => this.markState(model, mark).dim ? 0.3 : 1)
                // Regions on other boundaries than the basemap's draw their own hairline borders.
                .attr('stroke', mark => this.markState(model, mark).selected ? this.style.selection
                    : stroke ?? (type === 'shapes' || model.geoSet !== this.scene?.geography ? this.style.border : 'none'))
                .attr('stroke-width', mark => this.markState(model, mark).selected ? 1.6 : 0.6);
            regions.filter(mark => this.markState(model, mark).selected).raise();
            this.bindMarkEvents(regions, model);
            if (layer.text) {
                // Large regions and those at the ends of the colour scale are named first; a selected one always.
                const extremity = colorExtremity(model.marks);
                for (const mark of model.marks) {
                    const point = project(mark.at);
                    const priority = d3.geoArea(mark.feature as never) * (1 + (extremity.get(mark.key) ?? 0)) + (this.markState(model, mark).selected ? 1e12 : 0);
                    if (point && mark.text) labels.push({ x: point[0], y: point[1], text: mark.text, priority, model,
                        fill: this.markState(model, mark).hidden ? undefined : model.color.color(mark.colorValue) });
                }
            }
            return undefined;
        }

        if (type === 'heatmap') return this.drawHeatmap(group, model, project);
        if (type === 'hexbin') return this.drawHexbin(group, model, project);

        if (type === 'flows' || type === 'paths') {
            const direction = layer.direction ?? 'none';
            // Flows, and routes drawn leg by leg, run from place to place; tracks run through their fixes.
            const flows = asFlows(layer);
            const curve = layer.curve ?? (this.isGlobe ? 'great-circle' : 'arc');
            const ink = (mark: Mark) => this.markState(model, mark).selected ? this.style.selection : model.color.color(mark.colorValue);
            // White on light styles and the page's dark on dark ones, flat or globe: a halo in the water's colour
            // would trace a blue outline over the land.
            const halo = this.style.mode === 'dark' ? this.style.page : '#ffffff';
            // Origin-to-destination flows (not routes or tracks) drawn with heads or plain: no casing, heads only where
            // few flows arrive (lines converging on a place already show where they go, and a pile of heads hides it), and
            // either a fade from origin to destination (a busy map) or hollow rings at their origins (a map whose places
            // are few enough to name). A taper or animation shows the way on its own and keeps its own drawing.
            const plain = layer.type === 'flows' && (direction === 'arrow' || direction === 'none');

            // Flows start and end at places: a node dot at each, once per place, drawn under the lines.
            // Flows anchored to nodes are read far more accurately than ones fading into an area. A hub (the
            // place most flows share) gets a larger dot and a bold name, as editorial route maps do.
            type Node = { x: number; y: number; color: string; dim: boolean; name: string; flows: number; volume: number; starts: number };
            const nodes = new Map<string, Node>();
            const nodeKey = (point: ScreenPoint) => `${Math.round(point[0])},${Math.round(point[1])}`;
            if (flows) {
                for (const mark of model.marks) {
                    if (this.markState(model, mark).hidden) continue;
                    [mark.at, mark.to].forEach((end, index) => {
                        const point = project(end);
                        if (!point) return;
                        const key = nodeKey(point);
                        const dim = this.markState(model, mark).dim;
                        const node = nodes.get(key) ?? { x: point[0], y: point[1], color: ink(mark), dim, name: mark.ends?.[index] ?? '', flows: 0, volume: 0, starts: 0 };
                        node.flows += 1;
                        if (index === 0) node.starts += 1;
                        node.volume += Number(mark.sizeValue) || 1;
                        if (node.dim && !dim) Object.assign(node, { dim, color: ink(mark) });
                        nodes.set(key, node);
                    });
                }
            }
            const ranked = Array.from(nodes.values()).sort((a, b) => b.flows - a.flows);
            const hub = ranked.length > 3 && ranked[0].flows >= 3 && ranked[0].flows > 2 * (ranked[1]?.flows ?? 0) ? ranked[0] : null;
            const sparse = ranked.length <= NAMED_PLACES;
            const nodeRadius = (node: Node) => node === hub ? 4.5 : 2.6;
            const nodeStroke = (node: Node) => node === hub ? 1.5 : 1;
            // Where several flows arrive at one place, their heads stop on a ring round it and fan out, rather
            // than stacking on the point; past a budget, only the largest arrivals keep a head, the rest
            // converging on the ring shows the way well enough.
            const arrivals = new Map<string, Mark[]>();
            if (flows && direction === 'arrow') {
                for (const mark of model.marks) {
                    const point = !this.markState(model, mark).hidden && mark.to ? project(mark.to) : null;
                    if (point) arrivals.set(nodeKey(point), [...(arrivals.get(nodeKey(point)) ?? []), mark]);
                }
            }
            const headless = new Set<string>();
            for (const arriving of arrivals.values()) {
                if (arriving.length <= HEAD_BUDGET) continue;
                const bySize = [...arriving].sort((a, b) => (Number(b.sizeValue) || 0) - (Number(a.sizeValue) || 0));
                for (const mark of bySize.slice(HEAD_BUDGET)) headless.add(mark.key);
            }
            const arrivingAt = (mark: Mark) => {
                const point = mark.to ? project(mark.to) : null;
                return point ? arrivals.get(nodeKey(point))?.length ?? 0 : 0;
            };
            const ringOf = (mark: Mark) => {
                const count = arrivingAt(mark);
                return count >= RING_ARRIVALS ? Math.min(8, 2 + 1.5 * Math.sqrt(count)) : 0;
            };
            // Heads crowding one place shrink with their number, to 60% of their size.
            const crowdOf = (mark: Mark) => {
                const count = arrivingAt(mark);
                return count >= RING_ARRIVALS ? Math.max(0.6, Math.sqrt(RING_ARRIVALS / count)) : 1;
            };

            // The line on screen, origin first: where its arrowhead sits and its line ends, and a taper's outline.
            const courseOf = (mark: Mark): Course | null => {
                if (!flows && mark.line) return placesCourse(mark.line, project, path, Math.max(1, Math.round(48 / (mark.line.length - 1))));
                if (!mark.at || !mark.to) return null;
                if (curve === 'great-circle') return placesCourse([mark.at, mark.to], project, path, 40);
                const from = project(mark.at);
                const to = project(mark.to);
                return from && to ? arcCourse(from, to, curve) : null;
            };
            const lineData = model.marks.map(mark => {
                let d = '';
                let arrow: Arrow | null = null;
                const course = direction === 'taper' || direction === 'arrow' || !flows ? courseOf(mark) : null;
                if (direction === 'taper') d = course ? taperPath(course.points, Math.max(1, model.size.size(mark.sizeValue))) : '';
                else {
                    const wantsHead = !plain || arrivingAt(mark) < RING_ARRIVALS;
                    if (course && direction === 'arrow' && wantsHead && !headless.has(mark.key)) arrow = fitArrow(course, model.size.size(mark.sizeValue), ringOf(mark), crowdOf(mark));
                    // A line with a head ends at the head's base (a hair inside it), so the two read as one arrow.
                    if (arrow && course) d = course.upTo(arrow.cut);
                    else if (!flows && mark.line) d = path({ type: 'LineString', coordinates: mark.line } as never) ?? '';
                    else if (mark.at && mark.to && curve === 'great-circle') d = path({ type: 'LineString', coordinates: [mark.at, mark.to] } as never) ?? '';
                    else if (mark.at && mark.to) {
                        const from = project(mark.at);
                        const to = project(mark.to);
                        if (from && to) {
                            const control = arcControl(from, to, curve);
                            d = `M${from[0]},${from[1]}Q${control[0]},${control[1]} ${to[0]},${to[1]}`;
                        }
                    }
                }
                return { mark, d, arrow, points: course?.points ?? [] };
            }).filter(item => item.d);
            // Small flows over large ones (Dent; Jenny et al. 2017), so the big ones never bury the rest.
            const sorted = lineData.sort((a, b) => model.size.size(b.mark.sizeValue) - model.size.size(a.mark.sizeValue));
            const runs = new Map<string, ScreenPoint[]>();
            for (const item of sorted) {
                if (this.markState(model, item.mark).hidden) continue;
                const points = item.points.length ? item.points : courseOf(item.mark)?.points ?? [];
                runs.set(item.mark.key, points);
                if (points.length > 1) this.lineTraces.push({ points, half: Math.max(0.5, model.size.size(item.mark.sizeValue)) / 2 + 1 });
            }
            // Lines stay nearly opaque where they run alone, as most published flow maps draw them, and fade where they
            // crowd, so a map scales with its density: each line's opacity follows how much line ink shares the cells it
            // crosses (flowCrowding). A layer the author gives its own opacity is faded by that alone: the two would
            // multiply to a muddy line.
            const widths = new Map(sorted.map(item => [item.mark.key, Math.max(0.5, model.size.size(item.mark.sizeValue))]));
            const crowding = layer.opacity !== undefined ? null : flowCrowding(runs, key => widths.get(key) ?? 0);
            const baseOf = (mark: Mark) => crowding ? crowdOpacity(crowding.get(mark.key) ?? 0) : 0.92;
            // Dashed (animated) lines show the map through their gaps; a casing would fill them white.
            // Plain flows take none: over a crowd of lines it turns them into pale tubes and hides the map under them.
            const cased = direction !== 'taper' && direction !== 'animate' && !plain;
            // A line ending at its head ends square, flush with the head's base (a round end would show inside a
            // translucent head); corners stay round, as do lines without heads.
            const headed = new Map(sorted.map(item => [item.mark.key, !!item.arrow]));
            const cap = (key: string) => headed.get(key) ? 'butt' : 'round';
            // A thin line takes no halo: round a hairline it outweighs the line and darkens the map under a crowd of them.
            const haloed = (mark: Mark) => model.size.size(mark.sizeValue) >= HALO_MIN_WIDTH;
            const casings = group.selectAll<SVGPathElement, { mark: Mark; d: string }>('path.df-map-casing')
                .data(cased ? sorted.filter(item => !this.markState(model, item.mark).hidden && haloed(item.mark)) : [], item => item.mark.key)
                .join('path').attr('class', 'df-map-casing').attr('fill', 'none').attr('stroke-linejoin', 'round')
                .style('pointer-events', 'none').attr('stroke-linecap', item => cap(item.mark.key))
                .attr('d', item => item.d).attr('stroke', halo).attr('stroke-opacity', item => this.markState(model, item.mark).dim ? 0.3 : Math.min(0.9, baseOf(item.mark) + 0.05))
                // A hairline each side, never wider than the line itself: a thin line in a broad dark sleeve reads as dark.
                .attr('stroke-width', item => {
                    const width = Math.max(0.5, model.size.size(item.mark.sizeValue));
                    return width + Math.min(flows ? 2 : 3, Math.max(0.6, width));
                });
            const lines = group.selectAll<SVGPathElement, Mark>('path.df-map-line').data(sorted.map(item => item.mark), mark => mark.key)
                .join('path').attr('class', 'df-map-line').attr('fill', 'none').attr('stroke-linejoin', 'round')
                .attr('stroke-linecap', mark => cap(mark.key));
            const ds = new Map(sorted.map(item => [item.mark.key, item.d]));
            const opacity = (mark: Mark) => {
                const state = this.markState(model, mark);
                return state.hidden ? 0 : state.dim ? 0.12 : state.selected ? 1 : baseOf(mark);
            };
            const tapered = direction === 'taper';
            // On a busy map, each plain flow fades in along its run, from origin to destination: where many lines meet,
            // the strong ends show which way they go without a head on each.
            const fades = plain && !sparse ? sorted.filter(item => !this.markState(model, item.mark).hidden && item.mark.at && item.mark.to) : [];
            const fadeId = (mark: Mark) => `df-fade-${model.layer.id}-${mark.key}`.replace(/[^\w-]/g, '_');
            const gradients = group.selectAll<SVGLinearGradientElement, { mark: Mark }>('linearGradient.df-map-fade').data(fades, item => item.mark.key)
                .join(enter => enter.append('linearGradient').attr('class', 'df-map-fade').attr('gradientUnits', 'userSpaceOnUse'))
                .attr('id', item => fadeId(item.mark))
                .each(function (item) {
                    const from = project(item.mark.at!);
                    const to = project(item.mark.to!);
                    const node = d3.select(this).attr('x1', from?.[0] ?? 0).attr('y1', from?.[1] ?? 0).attr('x2', to?.[0] ?? 0).attr('y2', to?.[1] ?? 0);
                    node.selectAll('stop').data([0, 1]).join('stop').attr('offset', d => d).attr('stop-color', ink(item.mark))
                        .attr('stop-opacity', d => d === 0 ? FADE_FROM : 1);
                });
            const faded = new Set(fades.map(item => item.mark.key));
            gradients.lower();
            lines.attr('d', mark => ds.get(mark.key) ?? '')
                // A taper is a filled outline; the other lines are strokes.
                .attr('fill', mark => tapered ? ink(mark) : 'none').attr('fill-opacity', mark => tapered ? opacity(mark) : null)
                // A taper's casing is a thin halo around its outline.
                .attr('stroke', mark => tapered ? halo : faded.has(mark.key) ? `url(#${fadeId(mark)})` : ink(mark)).attr('paint-order', tapered ? 'stroke' : null)
                .attr('stroke-width', mark => tapered ? 1.5 : Math.max(0.5, model.size.size(mark.sizeValue)))
                .attr('stroke-opacity', mark => opacity(mark))
                .attr('stroke-dasharray', direction === 'animate' ? '6 9' : null)
                .style('animation', () => direction === 'animate' ? 'df-map-flow 0.9s linear infinite' : null);
            if (direction === 'animate') this.ensureFlowAnimation();
            // Each line directly over its own casing, in draw order, so a small flow crossing a big one
            // cuts a clean gap through it.
            const casingOf = new Map<string, SVGPathElement>();
            casings.each(function (item) { casingOf.set(item.mark.key, this); });
            const parent = group.node()!;
            lines.order().each(function (mark) {
                const casing = casingOf.get(mark.key);
                if (casing) parent.appendChild(casing);
                parent.appendChild(this);
            });
            this.bindMarkEvents(lines, model);
            // Arrowheads over the lines, each on a halo along its two sides only: the halo keeps heads apart where
            // several flows arrive at one place, and leaves the head's base, where its line runs in, without a seam.
            type Headed = { mark: Mark; arrow: Arrow | null };
            const arrows = sorted.filter(item => item.arrow && !this.markState(model, item.mark).hidden);
            // A place an arrowhead marks takes no dot of its own, unless its name is drawn there (the dot anchors
            // it) or it is the hub; a place no head reaches keeps its dot.
            const tipped = new Set(arrows.map(item => project(item.mark.to)).filter((point): point is ScreenPoint => !!point).map(nodeKey));
            const named = (node: Node) => ranked.length <= 40 && !!node.name && !node.dim;
            // A place another visible layer marks with a point of its own (a touchdown, a lift-off) needs no second dot.
            const marked = new Set<string>();
            for (const other of this.scene?.models ?? []) {
                if (other === model || other.layer.visible === false || (other.layer.type !== 'points' && other.layer.type !== 'bubbles')) continue;
                for (const mark of other.marks) {
                    const point = project(mark.at);
                    if (point) marked.add(nodeKey(point));
                }
            }
            // Plain flows: on a busy map only the hub keeps a dot (the fade shows the ends); on a sparse one a hollow ring
            // marks where flows start (as a track starts), and a named place no head reaches keeps a dot for its name.
            const dotted = Array.from(nodes).filter(([key, node]) => node === hub || (!marked.has(key) && (plain
                ? sparse && (node.starts > 0 || (named(node) && !tipped.has(key)))
                : named(node) || !tipped.has(key))));
            const hollow = (node: Node) => plain && node !== hub && node.starts > 0;
            // Two passes, as a road map draws its casings: the heads' halos, then the places' dots, then the heads,
            // so a halo parts an arrow from the ground but never cuts the dot it lands on.
            const rims = group.selectAll<SVGPathElement, Headed>('path.df-map-arrow-halo').data(plain ? [] : arrows.filter(item => haloed(item.mark)), item => item.mark.key)
                .join('path').attr('class', 'df-map-arrow-halo').style('pointer-events', 'none').attr('fill', 'none')
                .attr('d', item => item.arrow!.sides).attr('stroke', halo).attr('stroke-width', 2).attr('stroke-linejoin', 'round')
                .attr('stroke-opacity', item => this.markState(model, item.mark).dim ? 0.3 : Math.min(0.9, baseOf(item.mark) + 0.05));
            rims.order().each(function () { parent.appendChild(this); });
            // The places' dots over the lines' starts (a square start hides under its dot) and under the arrowheads.
            group.selectAll<SVGCircleElement, [string, Node]>('circle.df-map-node')
                .data(dotted, ([key]) => key)
                .join('circle').attr('class', 'df-map-node').style('pointer-events', 'none')
                .attr('cx', ([, node]) => node.x).attr('cy', ([, node]) => node.y).attr('r', ([, node]) => nodeRadius(node))
                .classed('df-map-start-ring', ([, node]) => hollow(node))
                .attr('fill', ([, node]) => node === hub ? this.style.text : hollow(node) ? halo : node.color)
                .attr('stroke', ([, node]) => hollow(node) ? node.color : halo)
                .attr('stroke-width', ([, node]) => hollow(node) ? 1.3 : plain && node !== hub ? 0 : nodeStroke(node))
                .attr('opacity', ([, node]) => node.dim ? 0.2 : 1)
                .raise();
            const heads = group.selectAll<SVGPathElement, Headed>('path.df-map-arrow').data(arrows, item => item.mark.key)
                .join('path').attr('class', 'df-map-arrow').style('pointer-events', 'none')
                .attr('d', item => item.arrow!.head)
                .attr('fill', item => ink(item.mark)).attr('fill-opacity', item => Math.min(1, opacity(item.mark) + 0.1));
            heads.order().each(function () { parent.appendChild(this); });
            // A track starts at a hollow dot and is named there, in its own colour: it reads "from here, that way".
            const starts = !flows ? sorted.filter(item => item.points.length >= 2 && !this.markState(model, item.mark).hidden) : [];
            group.selectAll<SVGCircleElement, { mark: Mark; points: [number, number][] }>('circle.df-map-start').data(starts, item => item.mark.key)
                .join('circle').attr('class', 'df-map-start').style('pointer-events', 'none')
                .attr('cx', item => item.points[0][0]).attr('cy', item => item.points[0][1])
                .attr('r', item => Math.max(2.5, model.size.size(item.mark.sizeValue) * 0.9))
                .attr('fill', halo).attr('stroke', item => ink(item.mark)).attr('stroke-width', item => Math.max(1.2, model.size.size(item.mark.sizeValue) * 0.6))
                .attr('opacity', item => this.markState(model, item.mark).dim ? 0.3 : 1)
                .raise();
            if (layer.group && starts.length <= 20) {
                for (const { mark, points } of starts) {
                    // Beside the start, away from where the track heads.
                    const [x0, y0] = points[0];
                    const next = points.find(point => Math.hypot(point[0] - x0, point[1] - y0) > 6) ?? points[1];
                    const length = Math.hypot(next[0] - x0, next[1] - y0) || 1;
                    const [ux, uy] = [(x0 - next[0]) / length, (y0 - next[1]) / length];
                    const half = textWidth(mark.label, 11) / 2;
                    const offset = 8 + half * Math.abs(ux);
                    // Kept inside the frame: a track starting at the edge is named just inside it.
                    const x = Math.min(this.width - half - 6, Math.max(half + 6, x0 + ux * offset));
                    labels.push({ x, y: y0 + uy * 12, text: mark.label, priority: 1000 + model.size.size(mark.sizeValue), model,
                        ink: d3.color(ink(mark))?.darker(0.6).formatHex() });
                }
            }
            // Path heads, unless an arrow or taper already shows where they end.
            const ends = group.selectAll<SVGCircleElement, Mark>('circle.df-map-end').data(flows || direction === 'arrow' || direction === 'taper' ? []
                : model.marks.filter(mark => !this.markState(model, mark).hidden), mark => mark.key)
                .join('circle').attr('class', 'df-map-end')
                .attr('r', mark => Math.max(1.8, model.size.size(mark.sizeValue) * 0.75))
                .attr('fill', mark => model.color.color(mark.colorValue))
                .attr('opacity', mark => this.markState(model, mark).dim ? 0.15 : 0.9)
                .style('pointer-events', 'none')
                .each(function (mark) {
                    const point = project(mark.at);
                    d3.select(this).attr('display', point ? null : 'none').attr('cx', point?.[0] ?? 0).attr('cy', point?.[1] ?? 0);
                });
            ends.raise();
            // Names beside the places when there are few enough to read: the hub always, then the busiest.
            if (ranked.length <= 40) {
                for (const node of ranked) {
                    if (!node.name || node.dim) continue;
                    labels.push({ x: node.x, y: node.y - (node === hub ? 13 : 9), text: node.name, size: node === hub ? 12 : 10,
                        priority: node === hub ? 1e9 : 1e6 + node.volume, model, strong: node === hub });
                }
            }
            return undefined;
        }

        // Point-like marks: bubbles, points, spikes, labels, vectors.
        const placed = model.marks.map(mark => ({ mark, point: project(mark.at) })).filter(item => item.point && !this.markState(model, item.mark).hidden) as { mark: Mark; point: [number, number] }[];
        // Coloured by category, the common ones go down first and the rare ones on top, so a few Cs among thousands of
        // As still show (a stable sort: bubbles then order by size, these within a size).
        if (model.color.categorical && placed.length > 1) {
            const counts = new Map<string, number>();
            for (const item of placed) { const key = String(item.mark.colorValue); counts.set(key, (counts.get(key) ?? 0) + 1); }
            if (counts.size > 1) placed.sort((a, b) => counts.get(String(b.mark.colorValue))! - counts.get(String(a.mark.colorValue))!);
        }
        if (type === 'vectors') {
            // Coloured by a column, the colour fills the area as a smooth field and the arrows only show the way (as Windy draws wind).
            const field = !!model.colorField && placed.length >= 3;
            this.drawVectorField(group, model, field ? placed : []);
            const vectors = group.selectAll<SVGPathElement, Mark>('path.df-map-vector').data(placed.map(item => item.mark), mark => mark.key)
                .join('path').attr('class', 'df-map-vector');
            const arrowInk = this.style.mode === 'dark' ? 'rgba(255,255,255,0.85)' : 'rgba(30,30,30,0.6)';
            const points = new Map(placed.map(item => [item.mark.key, item.point]));
            vectors.attr('d', mark => {
                const [x, y] = points.get(mark.key)!;
                const [ux, uy] = this.screenHeading(mark.at!, mark.angle ?? 0, [x, y]);
                const half = model.size.size(mark.sizeValue) / 2;
                return arrowPath(x - ux * half, y - uy * half, x + ux * half, y + uy * half);
            })
                .attr('fill', 'none').attr('stroke-linecap', 'round').attr('stroke-linejoin', 'round')
                .attr('stroke', mark => this.markState(model, mark).selected ? this.style.selection : field ? arrowInk : model.color.color(mark.colorValue))
                .attr('stroke-width', mark => this.markState(model, mark).selected ? 2 : field ? 1.1 : 1.3)
                .style('pointer-events', field ? 'none' : 'visiblePainted')
                .attr('stroke-opacity', mark => this.markState(model, mark).dim ? 0.2 : 0.9);
            this.bindMarkEvents(vectors, model);
            return undefined;
        }
        if (type === 'labels') {
            group.selectAll('*').remove();
            for (const item of placed) {
                labels.push({ x: item.point[0], y: item.point[1], text: item.mark.text ?? item.mark.label, priority: Number(item.mark.sizeValue ?? item.mark.colorValue ?? 0) || 0, model });
            }
            return undefined;
        }
        if (type === 'points' && placed.length > CANVAS_THRESHOLD) {
            group.selectAll('*').remove();
            for (const item of placed) this.canvasMarks.push({ model, mark: item.mark, x: item.point[0], y: item.point[1], r: model.size.size(item.mark.sizeValue) });
            return undefined;
        }
        if (type === 'spikes') {
            const width = 7;
            // A negative value's spike points down from its place (a loss under a gain), as tall as its magnitude.
            const tipOf = (mark: Mark, [x, y]: [number, number]) => {
                const h = model.size.size(mark.sizeValue);
                return { x, y, h, tip: Number(mark.sizeValue) < 0 ? y + h : y - h };
            };
            const spikes = group.selectAll<SVGPathElement, Mark>('path.df-map-spike').data(placed.sort((a, b) => a.point[1] - b.point[1]).map(item => item.mark), mark => mark.key)
                .join('path').attr('class', 'df-map-spike');
            const points = new Map(placed.map(item => [item.mark.key, item.point]));
            (duration ? spikes.transition().duration(duration) as unknown as typeof spikes : spikes).attr('d', mark => {
                const { x, y, tip } = tipOf(mark, points.get(mark.key)!);
                return `M${x - width / 2},${y}L${x},${tip}L${x + width / 2},${y}Z`;
            });
            // Solid, so a thin spike does not split into two tones where land meets sea behind it; outlined in the map's
            // halo, so spikes standing in front of one another (drawn back to front) stay apart.
            spikes.attr('fill', mark => model.color.color(mark.colorValue)).attr('fill-opacity', mark => this.markState(model, mark).dim ? 0.15 : 1)
                .attr('stroke', mark => this.markState(model, mark).selected ? this.style.selection : this.style.halo)
                .attr('stroke-width', mark => this.markState(model, mark).selected ? 1.5 : 0.6).attr('stroke-linejoin', 'round');
            spikes.order();
            this.bindMarkEvents(spikes, model);
            for (const { mark, point } of placed) {
                const { x, y, h, tip } = tipOf(mark, point);
                this.spikeBoxes.push([x - width / 2, Math.min(y, tip), x + width / 2, Math.max(y, tip)]);
                // A spike's name sits past its tip.
                if (layer.text && mark.text) labels.push({ x, y: tip < y ? tip - 7 : tip + 12, text: mark.text, priority: h, model });
            }
            return undefined;
        }
        const bubbles = type === 'bubbles';
        if (bubbles && layer.layout === 'dorling' && placed.length <= 2000) {
            // Spread circles apart around their true positions (a Dorling cartogram).
            const nodes = placed.map(item => ({ item, x: item.point[0], y: item.point[1], tx: item.point[0], ty: item.point[1], r: model.size.size(item.mark.sizeValue) }));
            const simulation = d3.forceSimulation(nodes)
                .force('x', d3.forceX<typeof nodes[number]>(node => node.tx).strength(0.4))
                .force('y', d3.forceY<typeof nodes[number]>(node => node.ty).strength(0.4))
                .force('collide', d3.forceCollide<typeof nodes[number]>(node => node.r + 1).iterations(3))
                .stop();
            for (let tick = 0; tick < 120; tick++) simulation.tick();
            for (const node of nodes) node.item.point = [node.x, node.y];
        }
        // A bubble sized by zero (a report with no damage) has no area, but it is still there: a small hollow ring.
        const zero = (mark: Mark) => bubbles && !!model.sizeField && toNumber(mark.sizeValue) === 0;
        const radiusOf = (mark: Mark) => zero(mark) ? ZERO_RING : model.size.size(mark.sizeValue);
        const sorted = placed.sort((a, b) => radiusOf(b.mark) - radiusOf(a.mark));
        // A bubble's edge is a darker shade of its own fill: overlaps read as overlaps, without a web of white rings.
        const outline = (mark: Mark) => d3.color(model.color.color(mark.colorValue))?.darker(0.9).formatHex() ?? this.style.border;
        // Over a street map, marks stand firmer off the roads and names under them: nearly opaque, points ringed in the
        // map's own light (or dark), bubbles edged a little more strongly.
        const streets = !!streetTiles(this.scene?.view ?? {});
        const markOpacity = streets ? { bubbles: 0.88, points: 0.95 } : { bubbles: 0.78, points: 0.85 };
        const ring = this.style.mode === 'dark' ? 'rgba(10,12,14,0.85)' : '#ffffff';
        // On a globe, marks lie on the surface: circles drawn on the sphere foreshorten toward the edge and
        // are clipped at the horizon, instead of flat discs hanging off it. (Dorling spreads screen discs.)
        const onSphere = this.isGlobe && layer.layout !== 'dorling';
        const circles = group.selectAll<SVGCircleElement, Mark>('circle.df-map-point').data(onSphere ? [] : sorted.map(item => item.mark), mark => mark.key)
            .join('circle').attr('class', 'df-map-point');
        const discs = group.selectAll<SVGPathElement, Mark>('path.df-map-disc').data(onSphere ? sorted.map(item => item.mark) : [], mark => mark.key)
            .join('path').attr('class', 'df-map-disc');
        if (onSphere) {
            // A pixel radius at the globe's centre, as degrees of arc.
            const degreesPerPixel = 180 / Math.PI / projection.scale();
            const circle = d3.geoCircle().precision(4);
            discs.attr('d', mark => path(circle.center(mark.at!).radius(Math.max(0.01, radiusOf(mark) * degreesPerPixel))()) ?? '')
                .attr('fill', mark => zero(mark) ? 'none' : model.color.color(mark.colorValue))
                .attr('fill-opacity', mark => this.markState(model, mark).dim ? 0.25 : bubbles ? markOpacity.bubbles : markOpacity.points)
                .attr('stroke', mark => this.markState(model, mark).selected ? this.style.selection : zero(mark) ? model.color.color(mark.colorValue)
                    : stroke ?? (bubbles ? outline(mark) : streets ? ring : 'none'))
                .attr('stroke-width', mark => this.markState(model, mark).selected ? 1.6 : zero(mark) ? 1.2 : bubbles ? (streets ? 1 : 0.75) : streets ? 1 : 0);
            discs.order();
            this.bindMarkEvents(discs, model);
        }
        const points = new Map(sorted.map(item => [item.mark.key, item.point]));
        this.positions.set(layer.id, points);
        for (const item of sorted) {
            const radius = radiusOf(item.mark);
            if (radius >= 3) this.circleBoxes.push([item.point[0] - radius, item.point[1] - radius, item.point[0] + radius, item.point[1] + radius]);
        }
        circles.attr('cx', mark => points.get(mark.key)![0]).attr('cy', mark => points.get(mark.key)![1]);
        (duration ? circles.transition().duration(duration) as unknown as typeof circles : circles)
            .attr('r', mark => radiusOf(mark))
            .attr('fill', mark => zero(mark) ? 'none' : model.color.color(mark.colorValue));
        circles
            .attr('fill-opacity', mark => this.markState(model, mark).dim ? 0.25 : bubbles ? markOpacity.bubbles : markOpacity.points)
            .attr('stroke', mark => this.markState(model, mark).selected ? this.style.selection : zero(mark) ? model.color.color(mark.colorValue)
                : stroke ?? (bubbles ? outline(mark) : streets ? ring : 'none'))
            .attr('stroke-width', mark => this.markState(model, mark).selected ? 1.6 : zero(mark) ? 1.2 : bubbles ? (streets ? 1 : 0.75) : streets ? 1 : 0)
            .attr('stroke-opacity', mark => zero(mark) && this.markState(model, mark).dim ? 0.25 : null);
        circles.order();
        this.bindMarkEvents(circles, model);
        if (layer.text) {
            // Large marks and those at the ends of the colour scale are named first; a selected one always.
            const extremity = colorExtremity(sorted.map(item => item.mark));
            for (const item of sorted) {
                if (!item.mark.text) continue;
                const radius = model.size.size(item.mark.sizeValue);
                const priority = radius * (1 + (extremity.get(item.mark.key) ?? 0)) + (this.markState(model, item.mark).selected ? 1e12 : 0);
                // A label goes inside a circle only if it fits (at 11px, else 9px); otherwise above it, with a halo.
                const size = [11, 9].find(candidate => textWidth(item.mark.text!, candidate) + 4 <= 2 * radius * 0.9 && candidate + 2 <= 2 * radius * 0.8);
                const inside = bubbles && size !== undefined;
                labels.push({ x: item.point[0], y: inside ? item.point[1] : item.point[1] - radius - 7, text: item.mark.text, priority, model,
                    size: inside ? size : 11, fill: inside ? model.color.color(item.mark.colorValue) : undefined,
                    alt: inside ? undefined : { x: item.point[0], y: item.point[1] + radius + 8 } });
            }
        }
        return undefined;
    }

    private densityScheme(model: LayerModel) {
        const name = model.layer.color?.scheme;
        const key = name && Object.keys(SEQUENTIAL_SCHEMES).find(scheme => scheme.toLowerCase() === name.toLowerCase());
        const interpolate = SEQUENTIAL_SCHEMES[key ?? 'ylOrRd'];
        const onSurface = rampOnSurface(interpolate, this.style.land) ?? interpolate;
        return (t: number) => onSurface(model.layer.color?.reverse ? 1 - t : t);
    }

    /** The keyframes that move dashes along animated flows, added once. */
    private ensureFlowAnimation() {
        if (!this.svg.select('style.df-map-flow-style').empty()) return;
        this.svg.insert('style', ':first-child').attr('class', 'df-map-flow-style')
            .text('@keyframes df-map-flow { to { stroke-dashoffset: -15; } } @media (prefers-reduced-motion: reduce) { .df-map-line { animation: none !important; } }');
    }

    /** A compass heading at a place as a unit vector on screen (north is not always up). */
    private screenHeading(at: LonLat, angle: number, point: [number, number]): [number, number] {
        const radians = angle * Math.PI / 180;
        const step = 0.05;
        const ahead = this.projection([at[0] + Math.sin(radians) * step / Math.max(0.05, Math.cos(at[1] * Math.PI / 180)), at[1] + Math.cos(radians) * step]);
        if (ahead && Number.isFinite(ahead[0]) && Number.isFinite(ahead[1])) {
            const length = Math.hypot(ahead[0] - point[0], ahead[1] - point[1]);
            if (length > 1e-9) return [(ahead[0] - point[0]) / length, (ahead[1] - point[1]) / length];
        }
        return [Math.sin(radians), -Math.cos(radians)];
    }

    private drawHeatmap(group: d3.Selection<SVGGElement, LayerModel, null, undefined>, model: LayerModel,
        project: (point: LonLat | undefined) => [number, number] | null): LegendModel | null {
        const points = model.marks.map(mark => ({ point: project(mark.at), weight: mark.weight ?? 1 })).filter(item => item.point) as { point: [number, number]; weight: number }[];
        const bandwidth = model.layer.radius ?? 18;
        const contours = points.length ? d3.contourDensity<{ point: [number, number]; weight: number }>()
            .x(item => item.point[0]).y(item => item.point[1]).weight(item => item.weight)
            .size([this.width, this.height]).bandwidth(bandwidth).thresholds(12)(points) : [];
        const max = d3.max(contours, contour => contour.value) ?? 1;
        const scheme = this.densityScheme(model);
        group.selectAll<SVGPathElement, d3.ContourMultiPolygon>('path').data(contours)
            .join('path').attr('d', d3.geoPath() as never).attr('fill', contour => scheme(0.15 + 0.85 * contour.value / max))
            .attr('fill-opacity', (contour, index) => index === 0 ? 0.35 : 0.55).attr('stroke', 'none').style('pointer-events', 'none');
        return points.length ? { kind: 'gradient', title: model.layer.name ?? this.strings.density, stops: d3.range(0, 1.0001, 0.1).map(t => scheme(0.15 + 0.85 * t)), domain: [0, 1],
            format: value => value === 0 ? this.strings.low : this.strings.high } : null;
    }

    /** Where hexagon grids are pinned: the middle of the fitted view, as a place on the map. */
    private hexAnchor(): LonLat {
        const base = makeProjection(viewProjection(this.scene!.view));
        base.scale(this.base.scale).translate(this.base.translate);
        if (viewProjection(this.scene!.view) !== 'albersUsa') base.rotate(this.base.rotate);
        return (base.invert?.([this.width / 2, this.height / 2]) as LonLat | null) ?? [0, 0];
    }

    private drawHexbin(group: d3.Selection<SVGGElement, LayerModel, null, undefined>, model: LayerModel,
        project: (point: LonLat | undefined) => [number, number] | null): LegendModel | null {
        // On screen, the level's hexagons at this zoom: between the layer's radius and HEX_LEVEL_STEP times that.
        const zoom = this.zoomRatio();
        const radius = (model.layer.radius ?? 12) * zoom / HEX_LEVEL_STEP ** hexLevel(zoom);
        const dx = radius * Math.sqrt(3);
        const dy = radius * 1.5;
        // The grid is pinned to a place on the map, so it moves with the map rather than the screen.
        const [ox, oy] = project(this.hexAnchor()) ?? [0, 0];
        const bins = new Map<string, { x: number; y: number; marks: Mark[] }>();
        for (const mark of model.marks) {
            const projected = project(mark.at);
            if (!projected) continue;
            const point = [projected[0] - ox, projected[1] - oy];
            const py = point[1] / dy;
            let pj = Math.round(py);
            const px = point[0] / dx - (pj & 1) / 2;
            let pi = Math.round(px);
            const py1 = py - pj;
            if (Math.abs(py1) * 3 > 1) {
                const px1 = px - pi;
                const pi2 = pi + (px < pi ? -1 : 1) / 2;
                const pj2 = pj + (py < pj ? -1 : 1);
                const px2 = px - pi2;
                const py2 = py - pj2;
                if (px1 * px1 + py1 * py1 > px2 * px2 + py2 * py2) { pi = pi2 + (pj & 1 ? 1 : -1) / 2; pj = pj2; }
            }
            const key = `${pi},${pj}`;
            let bin = bins.get(key);
            if (!bin) { bin = { x: ox + (pi + (pj & 1) / 2) * dx, y: oy + pj * dy, marks: [] }; bins.set(key, bin); }
            bin.marks.push(mark);
        }
        const colorField = model.colorField;
        const how = model.layer.color?.aggregate ?? (colorField ? 'mean' : 'count');
        const values = Array.from(bins.values()).map(bin => {
            if (!colorField || how === 'count') return d3.sum(bin.marks, mark => mark.weight ?? 1);
            const numbers = bin.marks.map(mark => Number(mark.colorValue)).filter(Number.isFinite);
            return how === 'sum' ? d3.sum(numbers) : how === 'max' ? d3.max(numbers) ?? 0 : how === 'min' ? d3.min(numbers) ?? 0 : d3.mean(numbers) ?? 0;
        });
        const max = d3.max(values) ?? 1;
        // Counts piled into a few cells (finds in Antarctica's ice) would leave every other cell the palest
        // colour on a linear scale: where all are positive and the largest is ten times the typical, colour
        // follows their logarithm, from the smallest count to the largest.
        const least = d3.min(values) ?? 0;
        const totals = !colorField || how === 'count' || how === 'sum';
        const logged = totals && least > 0 && max > least && max >= 10 * (d3.median(values) ?? max);
        const share = (value: number) => logged ? Math.log(value / least) / Math.log(max / least) : max ? value / max : 0;
        const scheme = this.densityScheme(model);
        const corners = d3.range(0, 2 * Math.PI, Math.PI / 3).map(angle => [Math.sin(angle) * radius * 0.96, -Math.cos(angle) * radius * 0.96]);
        const hexagon = `m${corners.map((corner, index) => {
            const previous = corners[(index + 5) % 6];
            return index === 0 ? `${corner[0]},${corner[1]}` : `${corner[0] - previous[0]},${corner[1] - previous[1]}`;
        }).join('l')}z`;
        // Keyed by cell, so a pan moves the hexagons rather than replacing them.
        const binList = Array.from(bins.entries()).map(([cell, bin], index) => ({ ...bin, value: values[index], key: cell }));
        const hexes = group.selectAll<SVGPathElement, typeof binList[number]>('path').data(binList, bin => bin.key)
            .join('path').attr('d', bin => `M${bin.x},${bin.y}${hexagon}`)
            .attr('fill', bin => scheme(0.1 + 0.9 * share(bin.value))).attr('fill-opacity', 0.85).attr('stroke', '#fff').attr('stroke-width', 0.4);
        if (this.scene?.interactive) {
            hexes.attr('data-mark', '').style('cursor', 'default')
                .on('mousemove', (event: MouseEvent, bin) => {
                    const mark: Mark = { key: bin.key, rows: bin.marks.flatMap(item => item.rows), label: this.strings.points(bin.marks.length), colorValue: bin.value };
                    this.callbacks.onHover({ layerId: model.layer.id, mark, model: { ...model, colorField: colorField && how !== 'count' ? `${how} ${colorField}` : 'count' } }, d3.pointer(event, this.svg.node()) as [number, number]);
                })
                .on('mouseleave', () => this.callbacks.onHover(null, [0, 0]));
        }
        if (!binList.length) return null;
        const title = model.layer.color?.title ?? (colorField && how !== 'count' ? `${how} ${colorField}` : model.layer.weight ? this.strings.total(model.layer.weight) : this.strings.perHexagon);
        const format = formatter(model.layer.color?.format);
        return { kind: 'gradient', title: logged ? `${title} · ${this.strings.logScale}` : title, stops: d3.range(0, 1.0001, 0.1).map(t => scheme(0.1 + 0.9 * t)),
            domain: logged ? [least, max] : [0, max], ...(logged ? { midpoint: Math.sqrt(least * max) } : {}), format: value => format(value) };
    }

    private drawCanvas() {
        const context = this.canvas.getContext('2d');
        if (!context) return;
        const ratio = window.devicePixelRatio || 1;
        context.setTransform(ratio, 0, 0, ratio, 0, 0);
        context.clearRect(0, 0, this.width, this.height);
        this.quadtree = this.canvasMarks.length ? d3.quadtree(this.canvasMarks, item => item.x, item => item.y) : null;
        for (const item of this.canvasMarks) {
            const state = this.markState(item.model, item.mark);
            context.globalAlpha = state.dim ? 0.1 : 0.75;
            context.fillStyle = item.model.color.color(item.mark.colorValue);
            context.beginPath();
            context.arc(item.x, item.y, Math.max(0.8, item.r), 0, 2 * Math.PI);
            context.fill();
            if (state.selected) {
                context.globalAlpha = 1;
                context.strokeStyle = this.style.selection;
                context.lineWidth = 1.5;
                context.stroke();
            }
        }
        context.globalAlpha = 1;
    }

    private canvasHit(point: [number, number]): Hit | null {
        if (!this.quadtree) return null;
        const found = this.quadtree.find(point[0], point[1], 8);
        return found ? { layerId: found.model.layer.id, mark: found.mark, model: found.model } : null;
    }

    /** Draw labels by priority, skipping any that would overlap one already placed. */
    /**
     * Name the basemap's countries or states where the name fits inside them (states fall back to
     * postal codes), below data labels. Over a data fill the label takes the contrasting ink.
     */
    private placeLabels(features: Feature[], path: d3.GeoPath, labels: Label[]) {
        const basemap = this.scene?.geography;
        if (!basemap || !(basemap.name.startsWith('countries') || basemap.name === 'us-states' || basemap.named)) return;
        const fills = new Map<string, string>();
        const labelled = new Set<string>();
        for (const model of this.scene!.models) {
            if (model.layer.visible === false || model.geoSet !== basemap) continue;
            for (const mark of model.marks) {
                if (!mark.regionId) continue;
                // A place a layer already names (a region label, a bubble label) is not named twice.
                if (model.layer.text) labelled.add(mark.regionId);
                else if (model.layer.type === 'regions' && !this.markState(model, mark).hidden) fills.set(mark.regionId, model.color.color(mark.colorValue));
            }
        }
        const candidates: Label[] = [];
        for (const feature of features) {
            const properties = feature.properties as { id: string; name: string };
            if (labelled.has(properties.id) || !/Polygon$/.test(feature.geometry?.type ?? '')) continue;
            if (this.cullBox && !cullShape(feature, this.cullBox)) continue;
            const [[x0, y0], [x1, y1]] = path.bounds(feature as never);
            const width = x1 - x0;
            const height = y1 - y0;
            if (!(width > 18 && height > 10) || x1 < 0 || x0 > this.width || y1 < 0 || y0 > this.height) continue;
            // Atlas lettering: names in spaced capitals, in three sizes by how much room the place takes on screen.
            const tier = PLACE_TIERS.find(item => width * height >= item.area) ?? PLACE_TIERS[PLACE_TIERS.length - 1];
            // A name needs comfortable room on the land it sits on (the mainland, not the reach of far islands or
            // Alaska), so small countries stay unnamed until you zoom in.
            const [[mx0, my0], [mx1, my1]] = path.bounds(mainPart(feature) as never);
            const fits = (text: string) => labelWidth({ text, size: tier.size, tracking: tier.tracking } as Label) + 10 <= (mx1 - mx0) * 0.6 && my1 - my0 >= 16;
            const name = properties.name.toLocaleUpperCase();
            const text = fits(name) ? name : basemap.name === 'us-states' ? stateAbbr(properties.id) : undefined;
            if (!text || !fits(text)) continue;
            const anchor = labelAnchor(feature);
            if (!this.visible(anchor)) continue;
            const point = this.projection(anchor);
            if (!point) continue;
            // The whole name lies on the place, in the frame and clear of the panels: a name is shown whole or not at all.
            const half = labelWidth({ text, size: tier.size, tracking: tier.tracking } as Label) / 2 + 2;
            const [bx0, by0, bx1, by1] = [point[0] - half, point[1] - tier.size * 0.7, point[0] + half, point[1] + tier.size * 0.7];
            if (bx0 < PLACE_MARGIN || by0 < PLACE_MARGIN || bx1 > this.width - PLACE_MARGIN || by1 > this.height - PLACE_MARGIN) continue;
            if ((this.scene?.obstacles ?? []).some(([ox0, oy0, ox1, oy1]) => bx0 < ox1 + 4 && bx1 > ox0 - 4 && by0 < oy1 + 4 && by1 > oy0 - 4)) continue;
            const land = mainPart(feature);
            const corners: [number, number][] = [[bx0, by0], [bx1, by0], [bx0, by1], [bx1, by1], [point[0], by0], [point[0], by1], [bx0, point[1]], [bx1, point[1]]];
            if (!corners.every(corner => { const place = this.projection.invert?.(corner); return !!place && d3.geoContains(land as never, place); })) continue;
            candidates.push({ x: point[0], y: point[1], text, place: true, priority: -1e9 + width * height, fill: fills.get(properties.id),
                size: tier.size, tracking: tier.tracking, weight: tier.weight, at: anchor });
        }
        // A budget by map area keeps the basemap quiet: the largest places, more as the map zooms in.
        const budget = Math.max(6, Math.min(60, Math.round(this.width * this.height / 26000)));
        labels.push(...candidates.sort((a, b) => b.priority - a.priority).slice(0, budget));
    }

    /** Places and draws the labels; returns those drawn, at the spots they took. */
    private drawLabels(candidates: Label[]): Label[] {
        const group = this.root.select<SVGGElement>('.df-map-labels');
        const style = this.style;
        const streets = !!streetTiles(this.scene?.view ?? {});
        const placed: [number, number, number, number][] = [];
        // Marks close together that share a name (turbines of one wind farm) are named once.
        const named = new Map<string, [number, number][]>();
        const obstacles = this.scene?.obstacles ?? [];
        // Data labels share the plot by its area, most salient first; place names keep their own budget.
        let dataBudget = Math.max(12, Math.round((this.width * this.height) / LABEL_ROOM));
        const kept = candidates.filter(item => item.text && Number.isFinite(item.x) && Number.isFinite(item.y)
            && item.x > -50 && item.x < this.width + 50 && item.y > -20 && item.y < this.height + 20)
            .sort((a, b) => b.priority - a.priority)
            .filter(item => {
                if (!item.place && dataBudget <= 0) return false;
                const width = labelWidth(item) + (item.place ? 16 : 4 + 2 * LABEL_PAD.x);
                // A mark's name at the frame's edge slides inside it rather than being cut off.
                if (!item.place && item.x >= 0 && item.x <= this.width) {
                    const inside = (x: number) => Math.min(this.width - width / 2, Math.max(width / 2, x));
                    item.x = inside(item.x);
                    if (item.alt) item.alt = { ...item.alt, x: inside(item.alt.x) };
                }
                if (named.get(item.text)?.some(([x, y]) => Math.hypot(x - item.x, y - item.y) < Math.max(80, width))) return false;
                const fits = ({ x, y }: { x: number; y: number }) => {
                    const pad = item.place ? 0 : LABEL_PAD.y;
                    const [above, below] = item.place ? [labelSize(item) * 0.8, labelSize(item) * 0.65] : [8, 6];
                    const box: [number, number, number, number] = [x - width / 2, y - above - pad, x + width / 2, y + below + pad];
                    const overlaps = (other: [number, number, number, number]) => box[0] < other[2] && box[2] > other[0] && box[1] < other[3] && box[3] > other[1];
                    // No label covers a spike; place names also give way to bubbles (data labels belong on them).
                    if (placed.some(overlaps) || this.spikeBoxes.some(overlaps) || (item.place && this.circleBoxes.some(overlaps))) return null;
                    // Place names stay whole inside the frame, off the floating panels, and off the data's lines.
                    if (item.place) {
                        // The box's 16px of room is the name's spacing from others, not ink: the frame may take some of it.
                        const ink: [number, number, number, number] = [box[0] + 6, box[1], box[2] - 6, box[3]];
                        if (ink[0] < PLACE_MARGIN || ink[1] < PLACE_MARGIN || ink[2] > this.width - PLACE_MARGIN || ink[3] > this.height - PLACE_MARGIN) return null;
                        if (obstacles.some(overlaps)) return null;
                        if (this.lineTraces.some(trace => trace.points.some((point, index) => index > 0
                            && segmentHitsBox(trace.points[index - 1], point, ink, trace.half)))) return null;
                    }
                    return box;
                };
                const spot = fits(item) ? item : item.alt && fits(item.alt) ? item.alt : null;
                if (!spot) return false;
                const anchors = named.get(item.text) ?? [];
                anchors.push([item.x, item.y]);
                named.set(item.text, anchors);
                item.x = spot.x;
                item.y = spot.y;
                placed.push(fits(spot)!);
                if (!item.place) dataBudget -= 1;
                return placed.length <= 300;
            });
        group.selectAll<SVGTextElement, typeof kept[number]>('text').data(kept)
            .join('text').attr('x', item => item.x).attr('y', item => item.y).text(item => item.text)
            .attr('text-anchor', 'middle').attr('dominant-baseline', 'middle')
            .attr('font-size', labelSize).attr('font-family', 'var(--df-font, system-ui, sans-serif)')
            .attr('font-weight', item => item.weight ?? (item.strong ? 650 : item.place ? 400 : streets ? 600 : 500))
            .attr('letter-spacing', item => item.tracking ? `${item.tracking}em` : item.place ? '0.01em' : null)
            // On a filled region, labels take the contrasting ink and no halo; on the basemap, a halo.
            // Place names on a fill stay soft (they name, the colour speaks); data labels are firm.
            .attr('fill', item => item.fill ? (isDark(item.fill) ? `rgba(255,255,255,${item.place ? 0.72 : 0.92})` : `rgba(30,30,30,${item.place ? 0.5 : 0.78})`)
                : item.ink ?? (item.place ? style.placeLabel : style.text))
            // Over a street map, data labels stand on a solid halo, a little wider, clear of the roads and names under them.
            .attr('stroke', item => item.fill ? 'none' : streets && !item.place ? (style.mode === 'dark' ? style.page : '#ffffff') : style.halo)
            .attr('stroke-width', item => item.fill ? 0 : streets && !item.place ? 3.5 : 3).attr('paint-order', 'stroke').attr('stroke-linejoin', 'round')
            .style('pointer-events', 'none');
        return kept;
    }

    private onDoubleClick(event: MouseEvent) {
        const point = d3.pointer(event, this.svg.node());
        const inverted = this.projection.invert?.(point);
        if (!this.isGlobe && inverted) {
            this.svg.transition().duration(300).call(this.zoom.scaleBy, 2, point as [number, number]);
        } else {
            this.zoomBy(2);
        }
    }
}

export const ALL_SCHEMES = {
    sequential: Object.keys(SEQUENTIAL_SCHEMES),
    diverging: Object.keys(DIVERGING_SCHEMES),
    categorical: Object.keys(CATEGORICAL_SCHEMES),
};

export type { Geometry };
