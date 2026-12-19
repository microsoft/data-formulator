// Copyright (c) Microsoft Corporation.
// Licensed under the MIT License.

import React, { useEffect, useState } from 'react';
import { Box, ButtonBase, Link, Typography } from '@mui/material';
import GitHubIcon from '@mui/icons-material/GitHub';
import StarBorderRoundedIcon from '@mui/icons-material/StarBorderRounded';
import { formatStars, useStarCount } from '../app/githubStars';
import { apiRequest } from '../app/apiClient';
import { textVar } from '../app/layout';
import { SPACE_COLUMN, spaceText } from './layout';
import { inkColor } from '../app/look';

import { safeUrl } from './links';
import type { SpaceConfig, SpaceLandingProps } from './types';
import { weight } from '../app/tokens';

export { safeUrl };

// A space's front page below the chat and its dataset tabs (design-docs/69): the visitor's own sessions,
// then what the space is built from (or, before it is installed, the install box). The title, chat and
// dataset tabs with their example sessions are above it (DataFormulator.tsx, SpaceDatasetTabs).

const MONTHS = ['January', 'February', 'March', 'April', 'May', 'June', 'July', 'August', 'September', 'October', 'November', 'December'];

/** "2026-02" → "February 2026"; anything else as given. */
const releaseName = (release: string) => {
    const match = /^(\d{4})-(\d{2})$/.exec(release);
    return match && MONTHS[Number(match[2]) - 1] ? `${MONTHS[Number(match[2]) - 1]} ${match[1]}` : release;
};

/** "{release}" in profile text, as the release's month and year. */
const fillRelease = (text: string, release?: string) => text.split('{release}').join(releaseName(release || ''));

/** Profile text with [label](url) links, opened in a new tab. */
export const LinkedText: React.FC<{ text: string }> = ({ text }) => <>
    {text.split(/(\[[^\]]+\]\([^)\s]+\))/).map((part, index) => {
        const match = /^\[([^\]]+)\]\(([^)\s]+)\)$/.exec(part);
        const href = match ? safeUrl(match[2]) : undefined;
        return match && href
            ? <Link key={index} href={href} target="_blank" rel="noopener noreferrer" underline="hover">{match[1]}</Link>
            : <React.Fragment key={index}>{match ? match[1] : part}</React.Fragment>;
    })}
</>;

interface InstallStatus {
    status: 'ready' | 'not_installed';
    can_install: boolean;
    job: { state: 'running' | 'done' | 'failed'; error?: string | null; log: string[] } | null;
}

/** Before a space's content is on this server: install it (local installs) or say it is not available. */
export const SpaceInstall: React.FC<{ space: SpaceConfig }> = ({ space }) => {
    const url = `/api/spaces/${encodeURIComponent(space.id)}/install`;
    const [install, setInstall] = useState<InstallStatus | null>(null);
    const [error, setError] = useState<string | null>(null);
    const running = install?.job?.state === 'running';

    const request = async (options?: RequestInit) => {
        try {
            const { data } = await apiRequest<InstallStatus>(url, options);
            setInstall(data);
            setError(null);
            // The page reloads with the space's datasets and stories.
            if (data.status === 'ready' && data.job?.state === 'done') window.location.reload();
        } catch (e) {
            setError(e instanceof Error ? e.message : String(e));
        }
    };
    useEffect(() => { void request(); }, [url]);
    useEffect(() => {
        if (!running) return;
        const timer = window.setInterval(() => void request(), 1500);
        return () => window.clearInterval(timer);
    }, [running, url]);

    const canInstall = install?.can_install ?? space.can_install;
    const failed = install?.job?.state === 'failed';
    const log = install?.job?.log ?? [];
    return <Box component="section" aria-labelledby="space-install" sx={{ p: { xs: 2, sm: 3 }, border: '1px solid', borderColor: 'divider',
        borderRadius: 1, bgcolor: 'background.paper', textAlign: 'left' }}>
        <Typography component="h2" id="space-install" sx={{ fontSize: textVar.xl, fontWeight: weight(400) }}>
            {canInstall ? 'Install this space' : 'This space is not available yet'}
        </Typography>
        <Typography variant="body2" color="text.secondary" sx={{ mt: 1 }}>
            {canInstall
                ? space.install_note || 'Installing downloads the space\'s data and builds its example sessions on this computer.'
                : 'Its data has not been installed on this server.'}
        </Typography>
        {canInstall && <Box sx={{ mt: 2, display: 'flex', alignItems: 'center', gap: 2, flexWrap: 'wrap' }}>
            <ButtonBase disabled={running} onClick={() => void request({ method: 'POST' })} sx={{ px: 2, py: 1, borderRadius: 1,
                bgcolor: 'text.primary', color: 'background.paper', fontSize: textVar.md, fontWeight: weight(500), ...(running && { opacity: 0.6 }) }}>
                {running ? 'Installing…' : failed ? 'Try again' : 'Install space'}
            </ButtonBase>
            {running && <Typography variant="body2" color="text.secondary">This takes a minute or two; you can leave this page open.</Typography>}
        </Box>}
        {(failed || error) && <Typography role="alert" variant="body2" color="error" sx={{ mt: 2 }}>
            {failed ? `The install stopped: ${install?.job?.error}` : `Could not reach the server: ${error}`}
        </Typography>}
        {log.length > 0 && <Box component="pre" aria-label="Install progress" sx={{ mt: 2, mb: 0, p: 1.5, maxHeight: 180, overflow: 'auto',
            fontSize: textVar.xs, lineHeight: 1.5, color: 'text.secondary', bgcolor: 'action.hover', borderRadius: 1, whiteSpace: 'pre-wrap' }}>
            {log.slice(-12).join('\n')}
        </Box>}
    </Box>;
};

const sectionTitleSx = { fontSize: textVar.xl, fontWeight: weight(400), minHeight: 40, display: 'flex', alignItems: 'center' } as const;

const SpacePage: React.FC<SpaceLandingProps> = ({ space, sessions }) => {
    const installed = !space.status || space.status === 'ready';
    // The chat's column, so everything on the page shares one centre line and one pair of edges.
    return <Box data-space-library sx={{ mx: 'auto', width: '100%', maxWidth: SPACE_COLUMN, textAlign: 'left' }}>
        {!installed && <SpaceInstall space={space} />}

        {sessions && <Box component="section" aria-labelledby="space-sessions" sx={{ mt: installed ? 2 : 5 }}>
            <Typography component="h2" id="space-sessions" sx={{ ...sectionTitleSx, mb: 1.5 }}>Your sessions</Typography>
            {sessions}
        </Box>}

        <Box component="section" aria-label="About this space" sx={{ mt: 6, pt: 3, borderTop: '1px solid', borderColor: 'divider',
            color: theme => inkColor(theme, 0.8), fontSize: spaceText.small, lineHeight: 1.65 }}>
            {/* One labelled line each: the tool, what the space is, its data, who made it. */}
            <Box component="dl" sx={{ m: 0, display: 'grid', gridTemplateColumns: { xs: '1fr', sm: 'max-content 1fr' },
                columnGap: 3, rowGap: { xs: 0.25, sm: 1 } }}>
                {aboutRows(space).map(([label, text]) => <React.Fragment key={label}>
                    <Box component="dt" sx={{ fontWeight: weight(600), color: 'text.primary', mt: { xs: 0.75, sm: 0 } }}>{label}</Box>
                    <Box component="dd" sx={{ m: 0 }}>{text}</Box>
                </React.Fragment>)}
            </Box>
            <Box component="p" sx={{ m: 0, mt: 2, fontSize: textVar.xs, color: 'text.secondary' }}>
                {space.disclaimer ? <LinkedText text={space.disclaimer} /> : 'AI analyses can be wrong; check them against the source data.'}
            </Box>
        </Box>
    </Box>;
};

const DATA_FORMULATOR_REPO = 'microsoft/data-formulator';

/** Data Formulator: what it is, its repository (and stars, once GitHub answers) as a GitHub badge, and the desktop app. */
const DataFormulatorIntro: React.FC = () => {
    const stars = useStarCount(DATA_FORMULATOR_REPO);
    // Each sentence starts its own line; the badge closes the first.
    return <>
        <Box component="span" sx={{ display: 'block' }}>
            Data Formulator is an open-source AI-powered data exploration and analysis tool from Microsoft Research.{' '}
            <Link href={`https://github.com/${DATA_FORMULATOR_REPO}`} target="_blank" rel="noopener noreferrer" underline="none"
                aria-label={`Data Formulator on GitHub${stars === null ? '' : `, ${stars} stars`}`}
                sx={{ display: 'inline-flex', alignItems: 'center', gap: 0.5, verticalAlign: 'middle', ml: 0.5, px: 1, py: '1px',
                    border: '1px solid', borderColor: 'divider', borderRadius: 999, color: 'text.primary', fontSize: textVar.xs,
                    lineHeight: 1.6, whiteSpace: 'nowrap', '&:hover': { borderColor: 'text.secondary', bgcolor: 'action.hover' } }}>
                <GitHubIcon sx={{ fontSize: 14 }} />
                {DATA_FORMULATOR_REPO}
                {stars !== null && <Box component="span" sx={{ display: 'inline-flex', alignItems: 'center', gap: 0.25, ml: 0.25, pl: 0.75,
                    borderLeft: '1px solid', borderColor: 'divider', color: 'text.secondary', fontVariantNumeric: 'tabular-nums' }}>
                    <StarBorderRoundedIcon sx={{ fontSize: 14 }} />{formatStars(stars)}
                </Box>}
            </Link>
        </Box>
        <Box component="span" sx={{ display: 'block', mt: 0.5 }}>
            You can{' '}
            <Link href={`https://github.com/${DATA_FORMULATOR_REPO}/releases/latest`} target="_blank" rel="noopener noreferrer"
                underline="hover">download the desktop app</Link>{' '}
            (macOS and Windows) to enjoy the full, flexible Data Formulator with your own data, models and connectors.
        </Box>
    </>;
};

/** The foot of the page's lines, by label: who made the space (`collaboration`), what it is (`about`, `intro`),
 *  Data Formulator, and its data (`attribution`, `links`; labelled `data_label`). */
const aboutRows = (space: SpaceConfig): [string, React.ReactNode][] => {
    const text = (value: string) => <LinkedText text={fillRelease(value, space.release)} />;
    // Older profiles introduce Data Formulator themselves; its own line does that now.
    const about = [...(space.about ?? []), ...(space.intro ? [space.intro] : [])]
        .filter(item => !/^\s*\[?Data Formulator\]?(\([^)]*\))? is\b/.test(item));
    const links = (space.links ?? []).filter(link => safeUrl(link.url));
    return [
        ...(space.collaboration ? [['Collaboration', text(space.collaboration)] as [string, React.ReactNode]] : []),
        ...(about.length ? [['About', <>{about.map((item, index) => <React.Fragment key={index}>{index > 0 && ' '}{text(item)}</React.Fragment>)}</>] as [string, React.ReactNode]] : []),
        ['Data Formulator', <DataFormulatorIntro />],
        ...(space.attribution || links.length ? [[space.data_label || 'Data', <>
            {/* Older profiles start the line with its label. */}
            {space.attribution && text(space.attribution.replace(/^Data:\s*/i, ''))}
            {links.map((link, index) => <React.Fragment key={link.url}>{index > 0 ? ' · ' : ' '}<Link href={safeUrl(link.url)}
                target="_blank" rel="noopener noreferrer" underline="hover">{link.label}</Link></React.Fragment>)}
        </>] as [string, React.ReactNode]] : []),
    ];
};

export default SpacePage;
