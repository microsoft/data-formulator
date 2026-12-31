// Copyright (c) Microsoft Corporation.
// Licensed under the MIT License.

/**
 * /dev/samples: apps an agent generated from the sample datasets, shown live from their own sessions, with
 * how each was made (prompt, model, time, tokens) and what the layout checks found, to review issues.
 * The list is `devSamples.json`; each sample is a session (`sample_…`) in the local DF home.
 * `?workspace=<session>&file=<name>.app.jsx` shows one app from any session instead (`&height=` sets its frame), for
 * reviewing an app written by hand (tests/eval/dashboard_gen/preview.py). A sample's `flint` and `d3` files are versions written
 * by hand in the same session; `?version=flint`, `d3` or `all` shows them.
 */

import React, { useEffect, useState } from 'react';
import { Box, Button, Chip, ToggleButton, ToggleButtonGroup } from '@mui/material';

import { ReactAppPreview } from './ReactAppPreview';
import { DevNav } from './DevNav';
import type { Density } from '../app/reactApp/runtime/density';
import { apiRequest } from '../app/apiClient';
import { getUrls } from '../app/utils';
import { refreshSavedThemes } from '../app/savedThemes';
import SAMPLES from './devSamples.json';
import { weight } from '../app/tokens';

interface Sample {
    id: string;
    workspace: string;
    file: string;
    style: string;
    dataset: string;
    prompt: string;
    model: string;
    seconds?: number;
    tokens?: number;
    failed?: string[];
    notes?: string;
    /**
     * Versions written by hand from the same data and prompt, in the same session, to compare with the agent's:
     * the same page and words twice, its charts drawn with FlintChart (`flint`) or by hand with d3 (`d3`).
     */
    flint?: string;
    d3?: string;
    /** What the hand-written versions do differently. */
    tunedNotes?: string;
}

type Version = 'agent' | 'flint' | 'd3' | 'all';

const VERSIONS: { key: Exclude<Version, 'all'>; label: string; file: (sample: Sample) => string | undefined }[] = [
    { key: 'agent', label: 'Agent', file: sample => sample.file },
    { key: 'flint', label: 'Hand-tuned · Flint', file: sample => sample.flint },
    { key: 'd3', label: 'Hand-tuned · d3', file: sample => sample.d3 },
];
const isTuned = (sample: Sample) => !!(sample.flint || sample.d3);

type SampleSession = NonNullable<React.ComponentProps<typeof ReactAppPreview>['session']>;

const FRAME = { width: 1000, height: 760 };

/** One app file of a sample's session, live, with its code beside it when asked. */
function AppFrame({ workspace, file, session, density, frameHeight, reload, code, label }: {
    workspace: string; file: string; session: SampleSession | null; density: Density; frameHeight: number; reload: number; code: boolean; label?: string;
}) {
    const [source, setSource] = useState<string | null>(null);
    const [error, setError] = useState<string | null>(null);
    useEffect(() => {
        let cancelled = false;
        setSource(null);
        setError(null);
        apiRequest<{ content: string }>(`/api/workspace/files/${encodeURIComponent(file)}/text`, {
            method: 'GET', headers: { 'X-Workspace-Id': workspace },
        }).then(({ data }) => { if (!cancelled) setSource(data.content); })
            .catch(failure => { if (!cancelled) setError(failure instanceof Error ? failure.message : String(failure)); });
        return () => { cancelled = true; };
    }, [workspace, file, reload]);
    return (
        <Box sx={{ display: 'flex', flexDirection: 'column', gap: 0.5 }}>
            {label && <Box sx={{ fontSize: 12, fontWeight: weight(600), color: 'text.secondary' }}>{label} · <code>{file}</code></Box>}
            <Box sx={{ display: 'flex', gap: 2, alignItems: 'flex-start' }}>
                <Box data-app-frame sx={{
                    flexShrink: 0, width: FRAME.width, height: frameHeight, position: 'relative',
                    border: 1, borderColor: 'divider', borderRadius: 1, overflow: 'hidden', bgcolor: 'background.paper', boxShadow: 1,
                }}>
                    {error ? <Box sx={{ p: 2, color: 'error.main', fontSize: 13 }}>Could not load the app: {error}</Box>
                        : source && session ? <ReactAppPreview source={source} title={file} reloadKey={reload} density={density}
                            workspaceId={workspace} session={session} />
                            : <Box sx={{ p: 2, color: 'text.secondary', fontSize: 13 }}>Loading…</Box>}
                </Box>
                {code && source && (
                    <Box component="pre" sx={{
                        m: 0, flex: '1 1 0', minWidth: 320, height: frameHeight, overflow: 'auto', p: 1.5, boxSizing: 'border-box',
                        fontSize: 11, lineHeight: 1.5, bgcolor: '#fafafa', border: 1, borderColor: 'divider', borderRadius: 1,
                    }}>{source}</Box>
                )}
            </Box>
        </Box>
    );
}

function SampleSection({ sample, density, version, frameHeight = FRAME.height }: { sample: Sample; density: Density; version: Version; frameHeight?: number }) {
    const [session, setSession] = useState<SampleSession | null>(null);
    const [shown, setShown] = useState(false);
    const [reload, setReload] = useState(0);
    const [code, setCode] = useState(false);
    useEffect(() => {
        if (!shown) return;
        let cancelled = false;
        // The sample's own session: its tables and charts, which the app may draw by id.
        apiRequest<{ state: Record<string, any> }>(getUrls().SESSION_LOAD, {
            method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ id: sample.workspace }),
        }).then(({ data }) => {
            const state = data.state ?? {};
            if (!cancelled) setSession({ tables: [...(state.inputTables ?? []), ...(state.derivedTables ?? [])], fields: state.conceptShelfItems ?? [],
                tableSemantics: state.tableSemantics ?? [], charts: state.charts ?? [] });
        }).catch(() => { if (!cancelled) setSession({ tables: [], fields: [], tableSemantics: [], charts: [] }); });
        return () => { cancelled = true; };
    }, [shown, sample.workspace]);
    // Load each app when it scrolls near, so the page does not start ten apps at once.
    const ref = React.useRef<HTMLDivElement>(null);
    useEffect(() => {
        const element = ref.current;
        if (!element || shown) return;
        const observer = new IntersectionObserver(entries => { if (entries.some(entry => entry.isIntersecting)) setShown(true); }, { rootMargin: '600px' });
        observer.observe(element);
        return () => observer.disconnect();
    }, [shown]);
    const files = VERSIONS.filter(entry => version === 'all' || entry.key === version)
        .map(entry => ({ file: entry.file(sample), label: entry.label }))
        .filter((entry): entry is { file: string; label: string } => !!entry.file);
    return (
        <Box component="section" id={sample.id} ref={ref} sx={{ scrollMarginTop: 52 }}>
            <Box sx={{ display: 'flex', alignItems: 'baseline', gap: 1.5, mb: 0.5, flexWrap: 'wrap' }}>
                <Box component="h2" sx={{ m: 0, fontSize: 16, fontWeight: weight(600) }}>{sample.style} · {sample.dataset}</Box>
                <Box sx={{ fontSize: 12, color: 'text.secondary' }}>
                    {sample.model}{sample.seconds ? ` · ${Math.round(sample.seconds)} s` : ''}{sample.tokens ? ` · ${Math.round(sample.tokens / 1000)}k tokens` : ''}
                </Box>
                {(sample.failed ?? []).map(check => <Chip key={check} size="small" color="warning" variant="outlined" label={check} />)}
                {sample.flint && <Chip size="small" color="primary" variant="outlined" label="Flint" />}
                {sample.d3 && <Chip size="small" color="primary" variant="outlined" label="d3" />}
                <Box sx={{ flex: 1 }} />
                <Button size="small" sx={{ textTransform: 'none' }} onClick={() => setCode(value => !value)}>{code ? 'Hide code' : 'Code'}</Button>
                <Button size="small" sx={{ textTransform: 'none' }} href={`/?session=${encodeURIComponent(sample.workspace)}`} target="_blank">Open session</Button>
                <Button size="small" sx={{ textTransform: 'none' }} onClick={() => setReload(value => value + 1)}>Reload</Button>
            </Box>
            {sample.prompt && <Box sx={{ fontSize: 13, mb: 1 }}>“{sample.prompt}”</Box>}
            {sample.notes && <Box sx={{ fontSize: 12, color: 'text.secondary', mb: 1 }}>{sample.notes}</Box>}
            {sample.tunedNotes && version !== 'agent' && <Box sx={{ fontSize: 12, color: 'text.secondary', mb: 1 }}><b>Hand-tuned:</b> {sample.tunedNotes}</Box>}
            {shown && <Box sx={{ display: 'flex', gap: 2, flexWrap: 'wrap', alignItems: 'flex-start' }}>
                {files.map(({ file, label }) => <AppFrame key={file} workspace={sample.workspace} file={file} session={session} density={density}
                    frameHeight={frameHeight} reload={reload} code={code} label={isTuned(sample) ? label : undefined} />)}
            </Box>}
        </Box>
    );
}

export default function DevSamplesPage() {
    const [density, setDensity] = useState<Density>('compact');
    const params = new URLSearchParams(window.location.search);
    const single = params.get('workspace') && params.get('file')
        ? { id: 'preview', workspace: params.get('workspace')!, file: params.get('file')!, style: 'Preview', dataset: params.get('file')!, prompt: '', model: '' }
        : null;
    const [version, setVersionState] = useState<Version>(() => {
        const given = params.get('version');
        return given === 'flint' || given === 'd3' || given === 'all' ? given : 'agent';
    });
    const setVersion = (next: Version) => {
        setVersionState(next);
        const url = new URL(window.location.href);
        if (next === 'agent') url.searchParams.delete('version'); else url.searchParams.set('version', next);
        window.history.replaceState(null, '', url);
    };
    const all = SAMPLES as Sample[];
    // The hand-tuned views list only the samples that have that version.
    const samples = single ? [single] : all.filter(sample => version === 'agent' || (version === 'all' ? isTuned(sample) : sample[version]));
    const frameHeight = Number(params.get('height')) || FRAME.height;
    // The user's saved themes, which apps use by id as the app shell loads them; the apps wait for them.
    const [themesLoaded, setThemesLoaded] = useState(false);
    useEffect(() => { void refreshSavedThemes().finally(() => setThemesLoaded(true)); }, []);
    return (
        <Box sx={{ height: '100vh', overflow: 'auto', bgcolor: 'background.default' }}>
            <DevNav />
            <Box sx={{ maxWidth: version === 'all' ? 3200 : 1800, mx: 'auto', px: 3, py: 2.5, display: 'flex', flexDirection: 'column', gap: 4 }}>
                <Box>
                    <Box sx={{ display: 'flex', alignItems: 'center', gap: 2 }}>
                        <Box component="h1" sx={{ m: 0, fontSize: 20, fontWeight: weight(600) }}>Sample reports</Box>
                        <ToggleButtonGroup size="small" exclusive value={density} aria-label="Density"
                            onChange={(_event, next) => next && setDensity(next)}>
                            <ToggleButton value="compact" sx={{ textTransform: 'none', py: 0.25 }}>Compact</ToggleButton>
                            <ToggleButton value="normal" sx={{ textTransform: 'none', py: 0.25 }}>Normal</ToggleButton>
                        </ToggleButtonGroup>
                        {!single && <ToggleButtonGroup size="small" exclusive value={version} aria-label="Version"
                            onChange={(_event, next) => next && setVersion(next)}>
                            <ToggleButton value="agent" sx={{ textTransform: 'none', py: 0.25 }}>Agent</ToggleButton>
                            <ToggleButton value="flint" sx={{ textTransform: 'none', py: 0.25 }}>Hand-tuned · Flint</ToggleButton>
                            <ToggleButton value="d3" sx={{ textTransform: 'none', py: 0.25 }}>Hand-tuned · d3</ToggleButton>
                            <ToggleButton value="all" sx={{ textTransform: 'none', py: 0.25 }}>All three</ToggleButton>
                        </ToggleButtonGroup>}
                    </Box>
                    <Box sx={{ fontSize: 13, color: 'text.secondary', mt: 0.5 }}>
                        Apps the agent wrote from the sample datasets, each from one prompt, shown live from its own session at the
                        size of the DF canvas. Warnings are the layout checks that failed when it was generated. Hand-tuned
                        versions are written by hand from the same data, to learn what the agent's apps should do: the same
                        page twice, its charts drawn with Flint or by hand with d3.
                        {' '}{samples.map(sample => <a key={sample.id} href={`#${sample.id}`} style={{ marginRight: 12 }}>{sample.style}</a>)}
                    </Box>
                </Box>
                {themesLoaded && samples.map(sample => <SampleSection key={sample.id} sample={sample} density={density} version={single ? 'agent' : version} frameHeight={frameHeight} />)}
            </Box>
        </Box>
    );
}
