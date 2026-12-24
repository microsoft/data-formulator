// Copyright (c) Microsoft Corporation.
// Licensed under the MIT License.

/**
 * A `.map.json` workspace file on the canvas: parse the spec, load its tables (read-only
 * SQL over the workspace, as apps do) and boundary files, and draw it with MapView. The
 * style panel edits the file's JSON; the host saves it like any other file edit.
 */

import React, { FC, useEffect, useMemo, useRef, useState } from 'react';
import { Alert, Box, Button, Typography } from '@mui/material';
import { useTranslation } from 'react-i18next';
import { useDispatch, useSelector } from 'react-redux';

import { apiRequest } from '../app/apiClient';
import { dfActions, dfSelectors, resolveDefaultChartTheme, spaceChartThemeId, type DataFormulatorState } from '../app/dfSlice';
import { getUrls } from '../app/utils';
import { downloadWorkspaceFile } from '../app/workspaceService';
import { customGeoSet, loadGeoSet, planarFrame, type GeoSet } from './geography';
import { MapStylePanel } from './MapStylePanel';
import { MapView, type MapCategoryColors, type MapDrawn } from './MapView';
import { requiredGeoSets } from './model';
import type { FieldAnnotation } from './semantics';
import { isGeoFile, mapTables, parseMapSpec, type DataSource, type MapSpec, type Row } from './spec';
import { weight } from '../app/tokens';

export const MAP_ROW_LIMIT = 50_000;
/** The canvas's buttons at the top right (style, reload, more: three 30px pills, 20px from the edge), and a gap. */
const HOST_BUTTONS_WIDTH = 140;

const quote = (name: string) => `"${name.replace(/"/g, '""')}"`;

async function loadSource(source: DataSource): Promise<{ rows: Row[]; truncated: boolean }> {
    if ('values' in source) return { rows: source.values, truncated: false };
    const tables = 'tables' in source ? source.tables : [source.table];
    const sql = source.sql ?? `select * from ${quote((source as { table: string }).table)}`;
    const { data } = await apiRequest<{ rows: Row[]; truncated?: boolean }>(getUrls().APP_SQL, {
        method: 'POST', headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ tables, sql, params: [], limit: Math.min(source.limit ?? MAP_ROW_LIMIT, MAP_ROW_LIMIT) }),
    });
    return { rows: Array.isArray(data.rows) ? data.rows : [], truncated: !!data.truncated };
}

/** A workspace geo file as it is on disk (the text editor's read caps files at 2 MB; boundaries may be larger). */
const readGeoFile = async (path: string): Promise<unknown> =>
    JSON.parse(await (await downloadWorkspaceFile(path.slice('files/'.length))).text());

/** A geo set; on a planar map (`plan`: its geography's file), workspace files are placed in that plan's frame. */
async function loadGeo(name: string, documents: (path: string) => Promise<unknown>, plan: string | null): Promise<GeoSet> {
    if (!name.startsWith('files/')) return loadGeoSet(name as never);
    const [path, featureKey] = name.split('#');
    const frame = plan ? planarFrame(await documents(plan)) : undefined;
    return customGeoSet(name, await documents(path), featureKey, frame);
}

/** Load a spec's data and boundaries; `reloadKey` refetches. */
export function useMapInputs(spec: MapSpec | null, reloadKey = 0) {
    const [state, setState] = useState<{ data: Record<string, Row[]>; geoSets: Record<string, GeoSet>; errors: string[]; truncated: string[]; loading: boolean }>(
        { data: {}, geoSets: {}, errors: [], truncated: [], loading: true });
    const dataKey = JSON.stringify(spec?.data ?? null);
    const plan = spec?.view.projection === 'planar' && isGeoFile(spec.view.area) ? spec.view.area : null;
    const geoKey = JSON.stringify(spec ? [requiredGeoSets(spec), plan] : []);
    useEffect(() => {
        if (!spec) return;
        let cancelled = false;
        setState(current => ({ ...current, loading: true }));
        const sources = Object.entries(spec.data);
        const [geoNames, planFile]: [string[], string | null] = JSON.parse(geoKey);
        // Each file is read once, though a plan's frame and several layers may need it.
        const read = new Map<string, Promise<unknown>>();
        const documents = (path: string) => { if (!read.has(path)) read.set(path, readGeoFile(path)); return read.get(path)!; };
        Promise.all([
            Promise.all(sources.map(([name, source]) => loadSource(source).then(
                result => ({ name, ...result, error: null as string | null }),
                error => ({ name, rows: [] as Row[], truncated: false, error: `Data "${name}": ${error instanceof Error ? error.message : String(error)}` })))),
            Promise.all(geoNames.map(name => loadGeo(name, documents, planFile).then(
                set => ({ name, set, error: null as string | null }),
                error => ({ name, set: null, error: `Boundaries "${name}": ${error instanceof Error ? error.message : String(error)}` })))),
        ]).then(([loaded, geo]) => {
            if (cancelled) return;
            setState({
                data: Object.fromEntries(loaded.map(item => [item.name, item.rows])),
                geoSets: Object.fromEntries(geo.filter(item => item.set).map(item => [item.name, item.set!])),
                errors: [...loaded, ...geo].map(item => item.error).filter((error): error is string => !!error),
                truncated: loaded.filter(item => item.truncated).map(item => item.name),
                loading: false,
            });
        });
        return () => { cancelled = true; };
    // The keys capture the spec's sources by value.
    }, [dataKey, geoKey, reloadKey]);
    return state;
}

/** What a map's look follows besides its spec: the default chart theme, its tables' field annotations, and the session's category colours. */
export function useMapLook(spec: MapSpec | null) {
    const defaultTheme = useSelector((state: DataFormulatorState) => resolveDefaultChartTheme(state.config, spaceChartThemeId(state)));
    const tableSemantics = useSelector((state: DataFormulatorState) => state.tableSemantics);
    const session = useSelector(dfSelectors.getSessionCategoryColors);
    const categoryColors = useMemo<MapCategoryColors>(() => ({ session }), [session]);
    const tablesKey = spec ? mapTables(spec).join('\u0000') : '';
    const annotations = useMemo(() => {
        const tables = new Set(tablesKey.split('\u0000').filter(Boolean));
        const fields: Record<string, FieldAnnotation> = {};
        for (const info of tableSemantics ?? []) {
            if (!tables.has(info.tableId)) continue;
            for (const [name, field] of Object.entries(info.fields ?? {})) {
                const merged = { ...field, ...field.authored };
                if (merged.semanticType || merged.colors) fields[name] = { semanticType: merged.semanticType, unit: merged.unit, intrinsicDomain: merged.intrinsicDomain,
                    divergingMidpoint: merged.divergingMidpoint, colors: merged.colors, sortOrder: merged.sortOrder, displayName: merged.displayName };
            }
        }
        return fields;
    }, [tableSemantics, tablesKey]);
    return { annotations, defaultTheme, categoryColors };
}

export const MapPreview: FC<{
    source: string;
    reloadKey?: number;
    styleOpen?: boolean;
    onStyleClose?: () => void;
    /** Save-able edits from the style panel; absent when read-only. */
    onSourceChange?: (source: string) => void;
    onAskFix?: (errors: string[]) => void;
    /** Where the viewer's choices on the map are kept between visits (MapView viewKey). */
    viewKey?: string;
    thumbnailKey?: string;
}> = ({ source, reloadKey = 0, styleOpen = false, onStyleClose, onSourceChange, onAskFix, viewKey, thumbnailKey }) => {
    const { t } = useTranslation();
    const parsed = useMemo(() => parseMapSpec(source), [source]);
    const inputs = useMapInputs(parsed.spec, reloadKey);
    // Maps share charts' look and field semantics: the default chart theme and the tables' annotations.
    const { annotations, defaultTheme, categoryColors } = useMapLook(parsed.spec);
    const [askedFix, setAskedFix] = useState(false);
    useEffect(() => setAskedFix(false), [source]);
    const frame = useRef<HTMLDivElement>(null);
    // One picture per settled render, not another on every pan, selection or hover.
    const onDrawn = useMemo(() => {
        if (!thumbnailKey || inputs.loading || inputs.errors.length) return undefined;
        let taken = false;
        let timer: number | undefined;
        const cancel = () => { window.clearTimeout(timer); };
        const interacted = () => { taken = true; cancel(); };
        const draw = (drawn: MapDrawn) => {
            if (taken) return;
            cancel();
            timer = window.setTimeout(async () => {
                const view = frame.current?.querySelector<HTMLElement>('[data-map-view]');
                if (!view) return;
                taken = true;
                try {
                    const { captureMapThumbnail } = await import('./MapSnapshot');
                    await captureMapThumbnail(view, drawn, thumbnailKey);
                } catch (error) {
                    console.warn('Map thumbnail unavailable:', error);
                }
            }, 300);
        };
        return { draw, cancel, interacted };
    }, [thumbnailKey, inputs, defaultTheme]);
    useEffect(() => onDrawn?.cancel, [onDrawn]);

    if (!parsed.spec) {
        return <Box sx={{ height: '100%', display: 'grid', placeItems: 'center', p: 3 }}>
            <Box sx={{ maxWidth: 560 }}>
                <Typography sx={{ fontSize: '0.95rem', fontWeight: weight(600), mb: 1 }}>{t('map.cannotDraw')}</Typography>
                <Box component="ul" sx={{ m: 0, pl: 2.5, mb: 1.5 }}>
                    {parsed.errors.map(error => <Typography component="li" key={error} sx={{ fontSize: '0.8rem', color: 'text.secondary' }}>{error}</Typography>)}
                </Box>
                {onAskFix && <Button size="small" variant="outlined" disabled={askedFix} onClick={() => { setAskedFix(true); onAskFix(parsed.errors); }}
                    sx={{ textTransform: 'none' }}>{askedFix ? t('map.askedFix') : t('map.askFix')}</Button>}
            </Box>
        </Box>;
    }
    const spec = parsed.spec;
    const footer = inputs.errors.length || inputs.truncated.length ? <Box>
        {inputs.errors.map(error => <Typography key={error} sx={{ fontSize: '0.68rem', color: 'error.main' }}>{error}</Typography>)}
        {inputs.truncated.map(name => <Typography key={name} sx={{ fontSize: '0.68rem', color: 'text.secondary' }}>
            {t('map.firstRows', { count: MAP_ROW_LIMIT, formatted: MAP_ROW_LIMIT.toLocaleString(), name })}</Typography>)}
        {inputs.errors.length > 0 && onAskFix && <Button size="small" disabled={askedFix} onClick={() => { setAskedFix(true); onAskFix(inputs.errors); }}
            sx={{ textTransform: 'none', fontSize: '0.7rem', p: 0, minWidth: 0, mt: 0.25 }}>{askedFix ? t('map.askedFix') : t('map.askFix')}</Button>}
    </Box> : null;
    return <Box sx={{ position: 'relative', width: '100%', height: '100%', display: 'flex' }}>
        <Box ref={frame} onPointerDownCapture={onDrawn?.interacted} onWheelCapture={onDrawn?.interacted}
            onKeyDownCapture={onDrawn?.interacted} sx={{ position: 'relative', flex: 1, minWidth: 0 }}>
            {inputs.loading && !Object.keys(inputs.geoSets).length
                ? <Box sx={{ height: '100%', display: 'grid', placeItems: 'center' }}><Typography sx={{ fontSize: '0.8rem', color: 'text.secondary' }}>{t('map.loading')}</Typography></Box>
                : <MapView spec={spec} data={inputs.data} geoSets={inputs.geoSets} reserveTopRight={styleOpen ? 0 : HOST_BUTTONS_WIDTH} reserveBottomRight={styleOpen ? 0 : 28} footer={footer}
                    annotations={annotations} defaultTheme={defaultTheme} categoryColors={categoryColors} viewKey={viewKey} onDrawn={onDrawn?.draw} />}
            {parsed.warnings.length > 0 && !inputs.loading && <Alert severity="info" sx={{ position: 'absolute', top: 56, right: 16, maxWidth: 320, py: 0, fontSize: '0.75rem' }}>
                {parsed.warnings[0]}</Alert>}
        </Box>
        {styleOpen && <MapStylePanel source={source} spec={spec} data={inputs.data} readOnly={!onSourceChange}
            onChange={next => onSourceChange?.(next)} onClose={() => onStyleClose?.()} />}
    </Box>;
};

export default MapPreview;
