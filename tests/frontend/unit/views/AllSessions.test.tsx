import React from 'react';
import '@testing-library/jest-dom/vitest';
import { fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { describe, expect, it, vi } from 'vitest';
import { AllSessions, latestRuns, sessionCardTitle, SessionSortButton } from '../../../../src/views/AllSessions';
import { listWorkspaces } from '../../../../src/app/workspaceService';

const { dispatch } = vi.hoisted(() => ({ dispatch: vi.fn() }));

vi.mock('react-redux', () => ({
    useDispatch: () => dispatch,
    useSelector: (selector: (state: any) => unknown) => selector({ activeWorkspace: { id: 'gas' }, serverConfig: {} }),
}));
vi.mock('react-i18next', () => ({
    initReactI18next: { type: '3rdParty', init: vi.fn() },
    useTranslation: () => ({ t: (key: string, params?: Record<string, any>) => params?.defaultValue || key }),
}));
vi.mock('../../../../src/app/sessionThunks', () => ({
    openSession: (id: string, name: string) => ({ type: 'session/open', payload: { id, name } }),
    renameSession: (id: string, name: string) => ({ type: 'session/rename', payload: { id, name } }),
}));
vi.mock('../../../../src/app/workspaceService', () => ({
    listWorkspaces: vi.fn(),
    deleteWorkspace: vi.fn(),
    exportWorkspace: vi.fn(),
    setWorkspaceStarred: vi.fn(),
    onWorkspaceListChanged: () => () => {},
}));

describe('AllSessions', () => {
    it('opens from its own trigger, lists every session, and opens one', async () => {
        vi.mocked(listWorkspaces).mockResolvedValue([
            { id: 'gas', display_name: 'Gas prices', created_at: null, saved_at: null },
            { id: 'movies', display_name: 'Movies', created_at: null, saved_at: null },
        ] as any);
        render(<AllSessions trigger={open => <button onClick={open}>My sessions</button>} />);
        expect(screen.queryByRole('dialog')).toBeNull();
        expect(listWorkspaces).not.toHaveBeenCalled();

        fireEvent.click(screen.getByRole('button', { name: 'My sessions' }));
        const dialog = await screen.findByRole('dialog', { name: 'Sessions' });
        expect(await within(dialog).findByText('Movies')).toBeVisible();
        expect(within(dialog).getByText('sidebar.currentSession')).toBeVisible();

        fireEvent.click(within(dialog).getByText('Movies'));
        await waitFor(() => expect(screen.queryByRole('dialog', { name: 'Sessions' })).toBeNull());
        expect(dispatch).toHaveBeenCalledWith({ type: 'session/open', payload: { id: 'movies', name: 'Movies' } });
    });

    it('sorts the full list from its own menu, starting in the caller\'s order', async () => {
        vi.mocked(listWorkspaces).mockResolvedValue([
            { id: 'b', display_name: 'Bravo', created_at: '2026-01-01T00:00:00Z', saved_at: '2026-01-01T00:00:00Z' },
            { id: 'a', display_name: 'Alpha', created_at: '2026-01-02T00:00:00Z', saved_at: '2026-01-02T00:00:00Z' },
            { id: 'c', display_name: 'Charlie', created_at: '2026-01-03T00:00:00Z', saved_at: '2026-01-03T00:00:00Z' },
        ] as any);
        render(<AllSessions trigger={open => <button onClick={open}>My sessions</button>} />);
        fireEvent.click(screen.getByRole('button', { name: 'My sessions' }));
        const dialog = await screen.findByRole('dialog', { name: 'Sessions' });
        await within(dialog).findByText('Alpha');
        const names = () => within(dialog).getAllByText(/^(Alpha|Bravo|Charlie)$/).map(item => item.textContent);
        expect(names()).toEqual(['Charlie', 'Alpha', 'Bravo']);
        fireEvent.mouseDown(within(dialog).getByRole('combobox', { name: 'Sort sessions' }));
        fireEvent.click(await screen.findByRole('option', { name: 'sidebar.sortNameAsc' }));
        expect(names()).toEqual(['Alpha', 'Bravo', 'Charlie']);
    });
});

describe('workflow runs among sessions', () => {
    const run = (id: string, day: number, extra: object = {}, name = `Usage (Dec ${day}, 13:55)`) => ({ id, display_name: name,
        scheduled_run: { scheduleId: 's', scheduleName: 'Usage', workflow: 'usage.yaml', scheduledFor: `2026-12-${day}T13:55:00Z`, ...extra } }) as any;

    it('keeps the latest run of each workflow, and every run the user continued', () => {
        const mine = { id: 'mine', display_name: 'Mine' } as any;
        const sessions = [run('old', 19), mine, run('new', 21), run('continued', 18, { forked: true }), run('other', 17, { workflow: 'other.yaml' })];
        expect(latestRuns(sessions).map(session => session.id)).toEqual(['mine', 'new', 'continued', 'other']);
    });

    it('names a run after its workflow, keeping a name the user gave it', () => {
        expect(sessionCardTitle(run('a', 21))).toBe('Usage');
        expect(sessionCardTitle(run('b', 21, {}, 'December bill'))).toBe('December bill');
        expect(sessionCardTitle(run('c', 21, { forked: true }))).toBe('Usage (Dec 21, 13:55)');
    });
});

it('picks a sort order from its menu, writing the order beside the icon only when asked to', async () => {
    const onChange = vi.fn();
    const view = render(<SessionSortButton sort="updated_desc" onChange={onChange} />);
    const button = screen.getByRole('button', { name: 'Sort sessions' });
    expect(button).toHaveTextContent('');
    fireEvent.click(button);
    const options = await screen.findAllByRole('menuitem');
    expect(options).toHaveLength(4);
    expect(options[0]).toHaveClass('Mui-selected');
    fireEvent.click(options[1]);
    expect(onChange).toHaveBeenCalledExactlyOnceWith('created_desc');
    view.rerender(<SessionSortButton labelled sort="created_desc" onChange={onChange} />);
    expect(screen.getByText(/newest|sortNewest/, { selector: 'button' })).toBeInTheDocument();
});
