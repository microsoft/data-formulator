// Copyright (c) Microsoft Corporation.
// Licensed under the MIT License.

/**
 * ChartRenderService — headless chart rendering background service.
 *
 * This invisible component watches all charts in the Redux store and
 * renders them off-screen using Vega's headless rendering pipeline:
 *   vegaLite.compile() → vega.parse() → new vega.View() → toSVG() / toImageURL('png')
 *
 * Results are stored in:
 *   1. Module-level chartCache (SVG + PNG) — for VisualizationView to read
 *   2. `state.chartThumbnails[chartId]` in Redux (PNG data URL) — for
 *      DataThread / ChartRecBox / etc. <img> tags. Kept in its own slice
 *      so thumbnail updates don't invalidate the `charts` array reference.
 *
 * This eliminates redundant DOM-based Vega rendering in DataThread
 * and EncodingShelfThread, replacing heavy <VegaLite> / embed() calls
 * with lightweight <img src={thumbnail}> elements.
 */

import { chartTitleFits } from '../components/ComponentType';
import { chartThemeKey, refreshSavedThemes, resolvedChartTheme, useSavedThemes } from '../app/savedThemes';
import { chartCategoryColors, chartColorUse, sameAssignment, solveCategoryColors, type ColorUse } from '../app/categoryColors';
import { FC, useEffect, useRef, useCallback } from 'react';
import { useSelector, useDispatch } from 'react-redux';
import { DataFormulatorState, dfActions, dfSelectors } from '../app/dfSlice';
import { Chart, DictTable, FieldItem, FieldSemanticsInfo } from '../components/ComponentType';
import { assembleVegaChart, chartCanvasBox, containScale, prepVisTable } from '../app/utils';
import { getDataTable, checkChartAvailability } from './ChartUtils';
import { getCachedChart, setCachedChart, computeCacheKey, invalidateChart, ChartCacheEntry } from '../app/chartCache';
import { displayRowsCache, computeDisplayRowsCacheKey } from '../app/displayRowsCache';
import { compile } from 'vega-lite';
import { parse, View } from 'vega';
import _ from 'lodash';

/** Thumbnail rendering dimensions (matches DataThread's 100×80 spec assembly) */
const THUMB_WIDTH = 120;
const THUMB_HEIGHT = 90;

/** Full-size base rendering dimensions */
const FULL_WIDTH = 300;
const FULL_HEIGHT = 300;

interface RenderJob {
    chart: Chart;
    table: DictTable;
    conceptShelfItems: FieldItem[];
    cacheKey: string;
    fieldSemantics?: Record<string, FieldSemanticsInfo>;
    /** The session's colours for the chart's category values. */
    valueColors?: Record<string, string>;
}

/**
 * Render a Vega-Lite spec headlessly to SVG and PNG.
 * Uses vega.View with no DOM attachment — pure string/canvas output.
 */
async function renderHeadless(
    vlSpec: any,
): Promise<{ svg: string; pngDataUrl: string; width: number; height: number }> {
    // Compile Vega-Lite → Vega spec
    const vgSpec = compile(vlSpec as any).spec;

    // Parse into Vega runtime dataflow
    const runtime = parse(vgSpec);

    // Create a headless View (no DOM container needed)
    const view = new View(runtime, { renderer: 'none' });

    // Initialize the view (runs dataflow)
    await view.runAsync();

    // Generate SVG string and PNG data URL in parallel
    const [svg, pngDataUrl] = await Promise.all([
        view.toSVG(),
        view.toImageURL('png', 2),  // scale factor 2 for retina
    ]);

    // Capture the intrinsic size the engine laid the chart out at (includes
    // axes / legends / titles), so consumers can preserve its true aspect
    // ratio instead of forcing a fixed box.
    const { width, height } = extractSvgSize(svg);

    // Finalize the view to free resources
    view.finalize();

    return { svg, pngDataUrl, width, height };
}

/** A Vega-Lite spec drawn as a PNG at `scale` times its size (e.g. sharper than the cache's, for sharing). */
export async function renderChartPng(vlSpec: any, scale: number): Promise<string> {
    const view = new View(parse(compile(vlSpec as any).spec), { renderer: 'none' });
    try {
        await view.runAsync();
        return await view.toImageURL('png', scale);
    } finally {
        view.finalize();
    }
}

/** The size a Vega-Lite spec lays out at (axes, legends and titles included), without drawing an image. */
async function measureHeadless(vlSpec: any): Promise<{ width: number; height: number }> {
    const view = new View(parse(compile(vlSpec as any).spec), { renderer: 'none' });
    try {
        await view.runAsync();
        return extractSvgSize(await view.toSVG());
    } finally {
        view.finalize();
    }
}

/**
 * Extract the intrinsic pixel dimensions from a Vega-rendered SVG string.
 * Vega emits `<svg ... width="W" height="H" ...>`; we read those so the
 * chart's engine-decided aspect ratio is preserved downstream. Falls back to
 * the base render size if the attributes can't be parsed.
 */
function extractSvgSize(svg: string): { width: number; height: number } {
    const tag = svg.match(/<svg\b[^>]*>/i)?.[0] ?? '';
    const w = tag.match(/\bwidth="([\d.]+)"/);
    const h = tag.match(/\bheight="([\d.]+)"/);
    return {
        width: w ? Math.round(parseFloat(w[1])) : FULL_WIDTH,
        height: h ? Math.round(parseFloat(h[1])) : FULL_HEIGHT,
    };
}

/**
 * Scale a PNG data URL down to the given dimensions.
 * Renders the full-size image onto a smaller canvas to produce a
 * properly downscaled thumbnail that preserves the chart's visual
 * appearance (avoiding Vega-Lite layout optimizations for small sizes).
 */
async function scalePngDown(
    pngDataUrl: string,
    targetWidth: number,
    targetHeight: number,
): Promise<string> {
    const img = new Image();
    await new Promise<void>((resolve, reject) => {
        img.onload = () => resolve();
        img.onerror = reject;
        img.src = pngDataUrl;
    });

    // Compute scaled size that fits within target bounds while preserving aspect ratio
    const scale = Math.min(targetWidth / img.width, targetHeight / img.height, 1);
    const w = Math.round(img.width * scale);
    const h = Math.round(img.height * scale);

    const canvas = document.createElement('canvas');
    canvas.width = w * 2;   // 2x for retina
    canvas.height = h * 2;
    const ctx = canvas.getContext('2d')!;
    ctx.fillStyle = 'white';
    ctx.fillRect(0, 0, canvas.width, canvas.height);
    ctx.drawImage(img, 0, 0, canvas.width, canvas.height);

    return canvas.toDataURL('image/png');
}

export const ChartRenderService: FC = () => {
    const dispatch = useDispatch();

    const charts = useSelector(dfSelectors.getAllCharts);
    const tables = useSelector(dfSelectors.getAllTables);
    const conceptShelfItems = useSelector((state: DataFormulatorState) => state.conceptShelfItems);
    // The canvas types fields (and so picks color scales) from these, so the
    // thumbnail must read them too or the two renders disagree.
    const tableSemantics = useSelector((state: DataFormulatorState) => state.tableSemantics);
    // Category values keep their session colours in thumbnails too.
    const sessionColors = useSelector(dfSelectors.getSessionCategoryColors);
    const chartSynthesisInProgress = useSelector((state: DataFormulatorState) => state.chartSynthesisInProgress);
    const maxStretchFactor = useSelector((state: DataFormulatorState) => state.config.maxStretchFactor);
    const canvasChartWidth = useSelector((state: DataFormulatorState) => state.config.defaultChartWidth);
    const canvasChartHeight = useSelector((state: DataFormulatorState) => state.config.defaultChartHeight);
    // A saved theme that changes redraws the charts that use it (their cache keys carry the theme).
    const savedThemeList = useSavedThemes();
    useEffect(() => { void refreshSavedThemes(); }, []);
    // Re-run when the focused canvas caches a fresh display-row sample so
    // thumbnails can use the same richer data the main chart is rendering.
    const displayRowsTick = useSelector((state: DataFormulatorState) => state.displayRowsTick);
    // Read the thumbnails map via a ref so we can check current values inside
    // the effect without adding the map to the dep list (the dispatch we
    // issue below mutates it, and including it would re-enter the effect).
    const chartThumbnailsRef = useRef<Record<string, string>>({});
    chartThumbnailsRef.current = useSelector((state: DataFormulatorState) => state.chartThumbnails) || {};

    // Track which charts are currently being rendered to avoid duplicates
    const renderingRef = useRef<Set<string>>(new Set());

    // Track previous chart count for cleanup
    const prevChartIdsRef = useRef<Set<string>>(new Set());

    const processChart = useCallback(async (job: RenderJob) => {
        const { chart, table, conceptShelfItems: items, cacheKey, fieldSemantics, valueColors } = job;

        // Skip if already rendering this chart
        if (renderingRef.current.has(chart.id)) return;
        renderingRef.current.add(chart.id);

        try {
            // --- Prepare data (mirror MemoizedChartObject's pipeline) ---
            // Prefer the same sample VisualizationView fetched for the
            // focused canvas — for virtual tables `table.rows` is only a
            // small preview slice, so rendering from it produces a
            // thumbnail that doesn't match the main chart. The canvas
            // populates `displayRowsCache` with the chart's server-sampled
            // display rows (see `displayRowBudget`); reuse them when present.
            const dispKey = computeDisplayRowsCacheKey(table, chart, items);
            const cachedDisplay = displayRowsCache.get(dispKey);
            const visTableRows: any[] = cachedDisplay
                ? structuredClone(cachedDisplay.rows)
                : prepVisTable(structuredClone(table.rows), items, chart.encodingMap);

            // The chart's title and subtitle, when still current for its encodings (as on the canvas).
            const titled = chartTitleFits(chart);
            const fullSpec: any = assembleVegaChart(
                chart.chartType,
                chart.encodingMap,
                items,
                visTableRows,
                table.metadata,
                FULL_WIDTH,
                FULL_HEIGHT,
                true,   // add tooltips
                chart.config,
                1,
                maxStretchFactor,
                undefined,
                fieldSemantics,
                titled ? chart.title : undefined,
                titled ? chart.subtitle : undefined,
                chart.themeId,
                valueColors,
            );

            if (!fullSpec || fullSpec === "Table") return;
            const box = chartCanvasBox(fullSpec);
            // --- Render headlessly (single full-size render) ---
            const fullResult = await renderHeadless(fullSpec);
            const fit = containScale(fullResult, box);

            // The size it draws at on the canvas, which lays charts out for the user's default size.
            let canvasSize: { width: number; height: number } | undefined;
            try {
                const canvasSpec: any = assembleVegaChart(
                    chart.chartType, chart.encodingMap, items, visTableRows, table.metadata,
                    canvasChartWidth, canvasChartHeight, false, chart.config, 1, maxStretchFactor, undefined,
                    fieldSemantics, titled ? chart.title : undefined, titled ? chart.subtitle : undefined, chart.themeId, valueColors,
                );
                if (canvasSpec && canvasSpec !== 'Table') {
                    const drawn = await measureHeadless(canvasSpec);
                    const scale = containScale(drawn, chartCanvasBox(canvasSpec));
                    canvasSize = { width: Math.round(drawn.width * scale), height: Math.round(drawn.height * scale) };
                }
            } catch (failure) {
                console.warn(`ChartRenderService: could not measure chart ${chart.id} at canvas size`, failure);
            }

            // Scale the full-size PNG down to thumbnail dimensions
            const thumbnailPng = await scalePngDown(
                fullResult.pngDataUrl,
                THUMB_WIDTH,
                THUMB_HEIGHT,
            );

            // --- Store in cache ---
            const entry: ChartCacheEntry = {
                svg: fullResult.svg,
                thumbnailDataUrl: thumbnailPng,
                fullPngDataUrl: fullResult.pngDataUrl,
                specKey: cacheKey,
                naturalWidth: fullResult.width,
                naturalHeight: fullResult.height,
                displayWidth: Math.round(fullResult.width * fit),
                displayHeight: Math.round(fullResult.height * fit),
                ...(canvasSize ? { canvasWidth: canvasSize.width, canvasHeight: canvasSize.height } : {}),
                spec: fullSpec,
            };
            setCachedChart(chart.id, entry);

            // --- Dispatch thumbnail to Redux for DataThread ---
            dispatch(dfActions.updateChartThumbnail({
                chartId: chart.id,
                thumbnail: thumbnailPng,
            }));

        } catch (err) {
            // Rendering failures are non-fatal — chart will just show skeleton
            console.warn(`ChartRenderService: failed to render chart ${chart.id}`, err);
        } finally {
            renderingRef.current.delete(chart.id);
        }
    }, [dispatch, maxStretchFactor, canvasChartWidth, canvasChartHeight]);

    useEffect(() => {
        // Clean up cache entries for deleted charts
        const currentIds = new Set(charts.map(c => c.id));
        for (const prevId of prevChartIdsRef.current) {
            if (!currentIds.has(prevId)) {
                invalidateChart(prevId);
            }
        }
        prevChartIdsRef.current = currentIds;

        // Build render jobs for charts that need (re-)rendering
        const jobs: RenderJob[] = [];
        // Every drawable chart, with what it draws, so the category colours can be solved over all of them first.
        const drawable: { chart: Chart; table: DictTable; rows: any[]; displayFingerprint: string; fieldSemantics?: Record<string, FieldSemanticsInfo> }[] = [];
        const uses: ColorUse[] = [];

        for (const chart of charts) {
            // Skip non-renderable chart types
            if (['Auto', '?', 'Table'].includes(chart.chartType)) continue;

            // Skip charts whose synthesis is in progress
            if (chartSynthesisInProgress.includes(chart.id)) continue;

            // Get the chart's data table
            const table = getDataTable(chart, tables, charts, conceptShelfItems);
            if (!table || table.rows.length === 0) continue;

            // Check if chart fields are available in the table
            if (!checkChartAvailability(chart, conceptShelfItems, table.rows)) continue;

            // Mix in the canvas's display-row sample fingerprint so a
            // thumbnail rendered from the preview slice gets re-rendered
            // once the richer server sample arrives in `displayRowsCache`.
            const displayEntry = displayRowsCache.get(
                computeDisplayRowsCacheKey(table, chart, conceptShelfItems),
            );
            const displayFingerprint = displayEntry
                ? `disp:${displayEntry.rows.length}/${displayEntry.totalCount}`
                : `preview:${table.rows.length}`;
            const fieldSemantics = tableSemantics.find(info => info.tableId === table.id)?.fields;
            const rows = displayEntry?.rows ?? table.rows;
            const use = chartColorUse(sessionColors, chart.encodingMap, conceptShelfItems, rows, fieldSemantics, resolvedChartTheme(chart.themeId));
            if (use) uses.push(use);
            drawable.push({ chart, table, rows, displayFingerprint, fieldSemantics });
        }

        // The category colours are a function of every chart that draws them, with the last answer as a preference.
        // A changed answer is stored first; the pass it starts draws with it.
        const assignment = solveCategoryColors(uses, sessionColors.assignment);
        if (!sameAssignment(assignment, sessionColors.assignment)) {
            dispatch(dfActions.setCategoryColors(assignment));
            return;
        }

        for (const { chart, table, rows, displayFingerprint, fieldSemantics } of drawable) {
            const { colors: valueColors } = chartCategoryColors(sessionColors, chart.encodingMap, conceptShelfItems,
                rows, fieldSemantics, resolvedChartTheme(chart.themeId));
            // Compute cache key and check if rendering is needed
            const cacheKey = computeCacheKey(
                chart.chartType,
                chart.encodingMap,
                chart.config,
                table.rows.length,
                `${table.contentHash || ''}|${displayFingerprint}`,
                table.id,
                table.metadata,
                fieldSemantics,
                `${chartThemeKey(chart.themeId)}|${chartTitleFits(chart) ? `${chart.title}|${chart.subtitle || ''}` : ''}|${JSON.stringify(valueColors ?? null)}`,
                `stretch:${maxStretchFactor ?? ''}|canvas:${canvasChartWidth}x${canvasChartHeight}`,
            );

            const cached = getCachedChart(chart.id);
            if (cached && cached.specKey === cacheKey) {
                // Already up-to-date — but ensure the Redux thumbnail slice
                // matches (e.g. after a page reload where the module cache
                // is repopulated but the slice was reset to {}).
                const current = chartThumbnailsRef.current[chart.id];
                if (!current || current !== cached.thumbnailDataUrl) {
                    dispatch(dfActions.updateChartThumbnail({
                        chartId: chart.id,
                        thumbnail: cached.thumbnailDataUrl,
                    }));
                }
                continue;
            }

            jobs.push({ chart, table, conceptShelfItems, cacheKey, fieldSemantics, valueColors });
        }

        // Process jobs sequentially to avoid overwhelming the browser
        // Use a small delay between renders to keep the UI responsive
        if (jobs.length > 0) {
            let cancelled = false;

            const processJobs = async () => {
                for (const job of jobs) {
                    // Yield first, so the change that queued the job (and the focused chart) paints before thumbnails redraw
                    await new Promise(resolve => setTimeout(resolve, 16));
                    if (cancelled) break;
                    await processChart(job);
                }
            };

            processJobs();

            return () => { cancelled = true; };
        }
    }, [charts, tables, conceptShelfItems, tableSemantics, sessionColors, chartSynthesisInProgress, displayRowsTick, maxStretchFactor, canvasChartWidth, canvasChartHeight, processChart, dispatch, savedThemeList]);

    // This component renders nothing
    return null;
};
