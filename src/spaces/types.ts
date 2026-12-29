// Copyright (c) Microsoft Corporation.
// Licensed under the MIT License.

import type { ReactNode } from 'react';

import type { WorldBoundaries } from '../maps/worldBoundaries';

/** An example analysis of a starter's data: a saved session answering its prompt, or run live without one. */
export interface SpaceStory {
    id: string;
    /** A short name for the story's tab, e.g. "The wealth gap". */
    label?: string;
    /** What the story's map or dashboard shows, e.g. "Completion rates for the richest and poorest households". */
    title?: string;
    /** The story's finding. */
    headline: string;
    dek?: string;
    /** The dataset's lead story, shown large. */
    featured?: boolean;
    /** The story's question: answered in its saved session, or asked live when there is none. Shown on the page. */
    prompt: string;
    /** Questions offered for continuing the analysis once it is open. */
    follow_ups?: string[];
    /** True when the story's saved session is installed; opening it then needs no analyst run. */
    available: boolean;
    /** URL of the story's saved session ZIP. */
    session: string;
    /** URL of the cover image, if there is one. */
    image?: string | null;
    /** A few of the story's findings, each a chart image with a short label, shown as a stack of cards. */
    stack?: { label: string; image: string }[];
    /** For a session holding several findings: its stories and maps, listed on its card. */
    chapters?: SpaceChapter[];
}

/** One finding of a story's session: a dashboard, map or chart in it. */
export interface SpaceChapter {
    /** A short name, e.g. "Three cities". */
    label: string;
    /** 'story', 'dashboard', 'map' or 'chart'. */
    kind?: string;
    /** Its finding. */
    headline?: string;
    /** Its key figure, short ("67%", "101×"), shown large on the card with `message`, in place of the headline. */
    stat?: string;
    /** What the figure counts, a short phrase ("of the posters are shown in Sydney"). */
    message?: string;
}

/** What a space's visitors can do, and a request that does it (what trying it puts in the chat). */
export interface SpaceTip { text: string; prompt: string }

/** A dataset on the space's front page, with a starter session (see spaces/README.md). */
export interface SpaceStarter {
    id: string;
    title: string;
    subtitle?: string;
    description?: string;
    /** What the dataset holds, in a couple of plain sentences for the page; the description (for the analyst)
     *  shows on hover. */
    summary?: string;
    /** Short questions to start from. */
    questions: string[];
    /** What visitors can do with this dataset. */
    tips?: SpaceTip[];
    /** False until the starter-session ZIP has been built into the space's content folder. */
    available: boolean;
    /** URL of the starter-session ZIP. */
    workspace: string;
    /** A short name for the dataset, e.g. "SDG 4 education", used where the title is too long. */
    kicker?: string;
    /** The dataset's page at its source, linked from its section. */
    source_url?: string;
    /** The dataset's name at its source (e.g. UIS's), shown as the source link's label. */
    source_name?: string;
    /** The quick link's icon: 'school', 'science', 'landmark', 'chart' or 'table' (the default). */
    icon?: string;
    /** A line on the new-session card about what it starts from; defaults to "Start from the full dataset". */
    start_note?: string;
    stories?: SpaceStory[];
}

export interface SpaceConfig {
    id: string;
    name: string;
    /** The front page's title, when it should say more than the space's name. */
    headline?: string;
    /** A small label beside the title, e.g. "Beta". */
    badge?: string;
    tagline?: string;
    /** Questions about the whole space, offered under the chat after those of the dataset in the tab. */
    suggestions?: string[];
    /** What visitors can do here, shown in turn with the questions; `prompt` is what trying one puts in the chat. */
    tips?: SpaceTip[];
    /** The chat box's placeholder. */
    chat_placeholder?: string;
    /** Short points on what the space is built from, shown as bullets before the intro; [text](url) is a link. */
    about?: string[];
    intro?: string;
    release?: string;
    /** URL of a picture of the app at work, for the front page; null until the image is in the content folder. */
    hero_image?: string | null;
    /** URL of the space's logo, shown beside its name; null until the image is in the content folder. */
    logo?: string | null;
    /** The space's chart theme (a Flint ThemeSpec): new charts and maps on the space use it unless the user picks another. */
    chart_theme?: { id: string; label: string; [part: string]: unknown };
    /** The world boundaries the space's maps draw instead of the World Bank's (e.g. the UN's), once installed. */
    boundaries?: WorldBoundaries;
    attribution?: string;
    /** The label of the attribution's line at the foot of the page (default "Data"), e.g. "UIS Data". */
    data_label?: string;
    /** Who made the space, the first line at the foot of the page (labelled Collaboration); [text](url) is a link. */
    collaboration?: string;
    /** A note after "Powered by Data Formulator" at the foot of the page; [text](url) is a link. */
    disclaimer?: string;
    links?: { label: string; url: string }[];
    /** Sessions start with the workspace folded into its summary card. */
    workspace_collapsed?: boolean;
    starters: SpaceStarter[];
    /** "ready" once the space's content is installed on this server. */
    status?: 'ready' | 'not_installed';
    /** Whether the page may install the space's content (local installs). */
    can_install?: boolean;
    /** What installing the space downloads and builds, shown before it is installed. */
    install_note?: string;
}

export interface SpaceLandingProps {
    space: SpaceConfig;
    /** The visitor's saved sessions on this space, already rendered with their heading. */
    sessions?: ReactNode;
}
