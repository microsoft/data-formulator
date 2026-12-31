import React from 'react';
import { act, fireEvent, render, screen, within } from '@testing-library/react';
import { configureStore } from '@reduxjs/toolkit';
import { Provider } from 'react-redux';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { dataFormulatorReducer, dfActions } from '../../../../src/app/dfSlice';
import { LandingDataEntry, LandingSources, chipsThatFit, openingQuestion, type LandingSpace } from '../../../../src/views/LandingDataEntry';
import { SpaceDatasetTabs } from '../../../../src/spaces/SpaceDatasetTabs';
import type { SpaceConfig, SpaceStarter } from '../../../../src/spaces/types';

vi.mock('../../../../src/app/apiClient', () => ({ apiRequest: vi.fn() }));

beforeEach(() => vi.stubGlobal('ResizeObserver', class { observe() {} disconnect() {} }));
afterEach(() => vi.unstubAllGlobals());

const starter = (id: string, available = true): SpaceStarter => ({
    id, title: `Title ${id}`, kicker: `Data ${id}`, icon: 'science', questions: [], available, workspace: `/api/spaces/d/starters/${id}`,
    stories: [{ id: `${id}-s`, headline: `Headline ${id}`, prompt: `Prompt ${id}`, available: true, session: '' }],
});

const store = (space?: SpaceConfig) => {
    const result = configureStore({ reducer: dataFormulatorReducer });
    if (space) result.dispatch(dfActions.setServerConfig({ ...result.getState().serverConfig, SPACE: space }));
    return result;
};

describe('automatic landing tips', () => {
    beforeEach(() => { vi.useFakeTimers({ toFake: ['setInterval', 'clearInterval'] }); });
    afterEach(() => { vi.useRealTimers(); });
    const advanceTip = () => act(() => { vi.advanceTimersByTime(15_000); });
    const tip = () => screen.getByRole('status');

    it('cycles inline tips without opening suggestions, changing the draft or sending a chat', () => {
        const onStartChat = vi.fn();
        render(<Provider store={store()}>
            <LandingDataEntry onStartChat={onStartChat} ensureActiveWorkspace={vi.fn()} onSelectConnector={vi.fn()} connectors={[]} />
        </Provider>);
        const first = tip().textContent;
        act(() => { vi.advanceTimersByTime(14_999); });
        expect(tip().textContent).toBe(first);
        act(() => { vi.advanceTimersByTime(1); });
        expect(tip().textContent).not.toBe(first);
        fireEvent.click(screen.getByRole('button', { name: 'Back' }));
        expect(tip().textContent).toBe(first);
        const input = screen.getByPlaceholderText('What would you like to explore?');
        fireEvent.focus(input);
        expect(screen.queryByText('Try asking')).toBeNull();
        expect(screen.queryByRole('button', { name: 'List tables from my connected sources' })).toBeNull();
        fireEvent.change(input, { target: { value: 'My draft' } });
        const next = screen.getByRole('button', { name: 'Next tip' });
        const position = screen.getByText(/^\d+$/);
        const start = position.textContent;
        fireEvent.mouseEnter(tip());
        advanceTip();
        expect(tip().textContent).toBe(first);
        fireEvent.mouseLeave(tip());
        const seen = new Set([first]);
        do {
            expect(tip()).toHaveTextContent(/^Tips: /);
            advanceTip();
            if (tip().textContent === first) break;
            expect(seen.has(tip().textContent)).toBe(false);
            seen.add(tip().textContent);
        } while (seen.size < 50);
        expect(seen.size).toBeGreaterThan(1);
        expect(tip().textContent).toBe(first);
        fireEvent.click(next);
        expect(tip().textContent).not.toBe(first);
        expect(position.textContent).toBe(String(Number(start) % seen.size + 1));
        fireEvent.click(screen.getByRole('button', { name: 'Back' }));
        expect(position.textContent).toBe(start);
        expect(tip().textContent).toBe(first);
        expect(input).toHaveValue('My draft');
        expect(onStartChat).not.toHaveBeenCalled();
    });

    it('offers setup guidance only for available tools and skips disabled workflows', () => {
        const app = store();
        app.dispatch(dfActions.setServerConfig({ ...app.getState().serverConfig,
            MCP_AVAILABLE: true, BROWSER_AVAILABLE: true, BROWSER_ENABLED: false,
            IS_LOCAL_MODE: false, TERMINAL_AVAILABLE: false,
        }));
        render(<Provider store={app}>
            <LandingDataEntry onStartChat={vi.fn()} ensureActiveWorkspace={vi.fn()} onSelectConnector={vi.fn()} connectors={[]}
                tipContext={{ recentSession: 'Gas prices', hasUserSources: true,
                    canWorkflow: false, canSchedule: false }} />
        </Provider>);
        const seen = new Set<string>();
        while (!seen.has(tip().textContent!) && seen.size < 50) {
            seen.add(tip().textContent!);
            advanceTip();
        }
        const copy = [...seen].join(' ');
        expect(copy).toContain('PostgreSQL');
        expect(copy).toContain('MCP');
        expect(copy).toContain('Enable browser access');
        expect(copy).not.toMatch(/fresh data|schedule|terminal|interactive websites/i);
    });

    it('fills the composer without sending or replacing a draft', () => {
        const onStartChat = vi.fn();
        render(<Provider store={store()}>
            <LandingDataEntry onStartChat={onStartChat} ensureActiveWorkspace={vi.fn()} onSelectConnector={vi.fn()} connectors={[]} />
        </Provider>);
        if (!within(tip()).queryByText(/PostgreSQL/)) advanceTip();
        const input = screen.getByRole('textbox');
        fireEvent.change(input, { target: { value: 'My draft' } });
        expect(screen.queryByRole('button', { name: 'Try' })).toBeNull();
        fireEvent.change(input, { target: { value: '' } });
        fireEvent.click(screen.getByRole('button', { name: 'Try' }));
        expect(input).toHaveFocus();
        expect(input).toHaveValue('Which data sources can I connect to, and what do I need for each?');
        expect(onStartChat).not.toHaveBeenCalled();
    });

    it('keeps cross-source analysis without advertising setup when new connections are disabled', () => {
        const app = store();
        app.dispatch(dfActions.setServerConfig({ ...app.getState().serverConfig, DISABLE_DATA_CONNECTORS: true,
            MCP_AVAILABLE: false, BROWSER_AVAILABLE: false, TERMINAL_AVAILABLE: false }));
        render(<Provider store={app}>
            <LandingDataEntry onStartChat={vi.fn()} ensureActiveWorkspace={vi.fn()} onSelectConnector={vi.fn()} connectors={[]}
                tipContext={{ hasUserSources: true,
                    canWorkflow: false, canSchedule: false }} />
        </Provider>);
        const first = tip().textContent;
        advanceTip();
        const pair = [first, tip().textContent].join(' ');
        expect(pair).toContain('two sources');
        expect(pair).not.toContain('PostgreSQL');
    });

    it.each([true, false])('offers one workflow tip alongside one creation tip (scheduling: %s)', canSchedule => {
        const app = store();
        app.dispatch(dfActions.setServerConfig({ ...app.getState().serverConfig, DISABLE_DATA_CONNECTORS: true,
            MCP_AVAILABLE: false, BROWSER_AVAILABLE: false, TERMINAL_AVAILABLE: false }));
        render(<Provider store={app}>
            <LandingDataEntry onStartChat={vi.fn()} ensureActiveWorkspace={vi.fn()} onSelectConnector={vi.fn()} connectors={[]}
                tipContext={{ hasUserSources: false,
                    canWorkflow: true, canSchedule }} />
        </Provider>);
        const first = tip().textContent;
        advanceTip();
        const pair = [first, tip().textContent].join(' ');
        expect(pair).toContain('dashboard');
        expect(pair).toContain(canSchedule ? 'Schedule a workflow' : 'on fresh data');
        advanceTip();
        expect(tip().textContent).toBe(first);
    });
});

describe('the landing chat in a space', () => {
    it('offers the dataset’s questions in turn with tips, filling the chat, and leaves the sources to the page', () => {
        const onStartChat = vi.fn();
        const dataverse = { id: 'dataverse', display_name: 'Dataverse', connected: true } as any;
        const landing = (dataset: string, questions: LandingSpace['questions']) => <Provider store={app}>
            <LandingDataEntry onStartChat={onStartChat} ensureActiveWorkspace={vi.fn()} onUpload={vi.fn()} onSelectConnector={vi.fn()} connectors={[dataverse]}
                space={{ dataset, questions, tips: [{ text: 'Your agent can draw maps.', prompt: 'Map heritage spending.' }],
                    tabSuggestion: 'What is here?', placeholder: 'Ask about the data' }} /></Provider>;
        const app = store();
        const { rerender } = render(landing('culture', ['Who pays for heritage? Compare public spending at every level.', 'How much is spent?']));
        const tip = () => screen.getByRole('status').textContent;
        const next = () => fireEvent.click(screen.getByRole('button', { name: 'Next tip' }));
        // The chat keeps the screen's middle: the source rows are not under it.
        expect(screen.queryByRole('button', { name: 'Dataverse' })).toBeNull();
        const overview = screen.getByRole('button', { name: 'What’s in this space?' });
        fireEvent.click(overview);
        expect(onStartChat).toHaveBeenCalledWith('Give me a brief overview of this space and what I can explore here.', [], []);
        onStartChat.mockClear();
        expect(tip()).toBe('Try asking: Who pays for heritage?');
        next();
        expect(tip()).toBe('Tips: Your agent can draw maps.');
        next();
        expect(tip()).toBe('Try asking: How much is spent?');
        // Another dataset's tab starts on its own questions.
        rerender(landing('science', ['Who does research?']));
        expect(tip()).toBe('Try asking: Who does research?');
        rerender(landing('culture', ['Who pays for heritage?']));
        fireEvent.click(screen.getByRole('button', { name: 'Try' }));
        expect(screen.getByPlaceholderText('Ask about the data')).toHaveValue('Who pays for heritage?');
        expect(overview).toBeDisabled();
        expect(onStartChat).not.toHaveBeenCalled();
    });

    it('lists only the sources and ways to add data it is given', () => {
        const onSelectConnector = vi.fn();
        const dataverse = { id: 'dataverse', display_name: 'Dataverse', connected: true } as any;
        // A space's page lists the sources and ways to add data it is given.
        const { container, rerender } = render(<LandingSources connectors={[dataverse]} onSelectConnector={onSelectConnector}
            onUpload={vi.fn()} />);
        expect(screen.getByRole('button', { name: 'Upload Data' })).toBeInTheDocument();
        expect(screen.queryByRole('button', { name: 'Connect databases' })).toBeNull();
        fireEvent.click(screen.getByRole('button', { name: 'Dataverse' }));
        expect(onSelectConnector).toHaveBeenLastCalledWith(dataverse);
        rerender(<LandingSources connectors={[]} onSelectConnector={onSelectConnector} />);
        expect(container).toBeEmptyDOMElement();
    });
});

describe('the dataset tabs', () => {
    it('shows one dataset at a time, with its example sessions as picture cards, and loads it', () => {
        const onLoad = vi.fn();
        const onOpenStory = vi.fn();
        const onSelect = vi.fn();
        const a = { ...starter('a'), description: 'About a.', source_url: 'https://source.example/a' };
        a.stories = [{ ...a.stories![0], image: '/a1.png' }, { id: 'a2', headline: 'Lead', prompt: 'Lead question', available: true, session: '',
            featured: true, image: '/a2.png' }];
        const b = { ...starter('b', false), stories: [], questions: ['Ask b?'] };
        render(<SpaceDatasetTabs starters={[a, b]} onLoad={onLoad} onOpenStory={onOpenStory} onSelect={onSelect} />);
        expect(onSelect).toHaveBeenLastCalledWith(expect.objectContaining({ id: 'a' }));
        const panel = screen.getByRole('tabpanel', { name: 'Data a' });
        expect(panel).toHaveTextContent('Title a');
        expect(panel).toHaveTextContent('About a.');
        expect(screen.getByRole('link', { name: 'View source' })).toHaveAttribute('href', 'https://source.example/a');
        // Its example sessions, the lead one first, each with its chart, open their sessions.
        expect([...panel.querySelectorAll('img')].map(img => img.getAttribute('src'))).toEqual(['/a2.png', '/a1.png']);
        const examples = screen.getByRole('list', { name: 'Example sessions' });
        expect(within(examples).getAllByRole('listitem').map(item => item.textContent)).toEqual([
            expect.stringContaining('Lead'), expect.stringContaining('Headline a')]);
        fireEvent.click(within(examples).getByRole('button', { name: 'Headline a' }));
        expect(onOpenStory).toHaveBeenLastCalledWith(expect.objectContaining({ id: 'a' }), expect.objectContaining({ id: 'a-s' }));
        // Starting one's own analysis is a quiet link after them.
        fireEvent.click(screen.getByRole('button', { name: 'Or start your own analysis with this dataset' }));
        expect(onLoad).toHaveBeenLastCalledWith(expect.objectContaining({ id: 'a' }));

        fireEvent.click(screen.getByRole('tab', { name: 'Data b' }));
        expect(onSelect).toHaveBeenLastCalledWith(expect.objectContaining({ id: 'b' }));
        expect(screen.getByRole('tabpanel', { name: 'Data b' })).toHaveTextContent('Not available yet');
        // Without examples, starting an analysis is the main action.
        expect(screen.getByRole('button', { name: 'Start an analysis with this dataset' })).toBeDisabled();
        // Without examples, its questions to start from.
        expect(within(screen.getByRole('list', { name: 'Questions' })).getByText('Ask b?')).toBeInTheDocument();
    });

    it('shows a session with chapters as one card that opens it, listing what is inside', () => {
        const onOpenStory = vi.fn();
        const a = starter('a');
        a.stories = [{ id: 'topic', headline: 'Three findings', prompt: 'What is in it?', available: true, session: '', image: '/cover.png',
            chapters: [{ label: 'Map', kind: 'map', headline: 'Where it is', stat: '67%', message: 'of it is here' },
                { label: 'Story', kind: 'story', headline: 'What it is' }] }];
        render(<SpaceDatasetTabs starters={[a]} onLoad={vi.fn()} onOpenStory={onOpenStory} />);
        expect(screen.queryByRole('list', { name: 'Example sessions' })).toBeNull();
        const chapters = screen.getByRole('list', { name: 'Inside this session' });
        // A chapter's key figure, with its message, in place of its name and headline (on hover).
        expect(within(chapters).getAllByRole('listitem').map(item => item.textContent)).toEqual(['67%of it is here', 'Story · What it is']);
        expect(within(chapters).getAllByRole('listitem')[0]).toHaveAttribute('title', 'Where it is');
        fireEvent.click(within(chapters).getByText('Story'));
        expect(onOpenStory).toHaveBeenLastCalledWith(expect.objectContaining({ id: 'a' }), expect.objectContaining({ id: 'topic' }));
        expect(screen.getByRole('button', { name: 'Open: Three findings' })).toBeInTheDocument();
    });
});

it('fills both source rows before reserving room for overflow on the second', () => {
    expect(chipsThatFit([90, 90, 90, 90], 60, 192, 12, 2)).toBe(4);
    expect(chipsThatFit([90, 90, 90, 90, 90], 60, 192, 12, 2)).toBe(3);
    expect(chipsThatFit([300, 300, 90], 60, 192, 12, 2)).toBe(1);
});

describe('chips on one row', () => {
    it('shows them all when they fit, else as many as fit beside "More", and never none', () => {
        expect(chipsThatFit([100, 100, 100], 60, 312, 6)).toBe(3);
        expect(chipsThatFit([100, 100, 100], 60, 311, 6)).toBe(2);
        expect(chipsThatFit([100, 100, 100], 60, 200, 6)).toBe(1);
        expect(chipsThatFit([400, 100], 60, 200, 6)).toBe(1);
    });
});

it('names the user’s latest session in the prompts about their own work', () => {
    const app = store();
    app.dispatch(dfActions.setServerConfig({ ...app.getState().serverConfig, DISABLE_DATA_CONNECTORS: true,
        MCP_AVAILABLE: false, BROWSER_AVAILABLE: false, TERMINAL_AVAILABLE: false }));
    render(<Provider store={app}>
        <LandingDataEntry onStartChat={vi.fn()} ensureActiveWorkspace={vi.fn()} onSelectConnector={vi.fn()} connectors={[]}
            tipContext={{ recentSession: 'Gas prices', hasUserSources: false, canWorkflow: false, canSchedule: false }} />
    </Provider>);
    if (!screen.getByRole('status').textContent!.includes('past session')) fireEvent.click(screen.getByRole('button', { name: 'Next tip' }));
    fireEvent.click(screen.getByRole('button', { name: 'Try' }));
    expect(screen.getByPlaceholderText('What would you like to explore?')).toHaveValue('What did I find in “Gas prices”, and what should I look at next?');
});

it('keeps a question to its opening, and leaves out one that is long from the start', () => {
    expect(openingQuestion('Who pays for heritage? Compare public spending.')).toBe('Who pays for heritage?');
    expect(openingQuestion('Map research spending.')).toBe('Map research spending.');
    expect(openingQuestion(`Profile the workforce: ${'compute ratios, '.repeat(8)}and compare.`)).toBeUndefined();
});
