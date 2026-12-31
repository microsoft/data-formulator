import React from 'react';
import { act, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { configureStore } from '@reduxjs/toolkit';
import { Provider } from 'react-redux';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { dataFormulatorReducer, dfActions, dfSelectors } from '../../../../src/app/dfSlice';
import { syncTableToWorkspace } from '../../../../src/app/useDataRefresh';
import { createTableFromFromObjectArray } from '../../../../src/data/utils';
import { SourceTableShelf } from '../../../../src/views/SourceTableShelf';

vi.mock('../../../../src/app/apiClient', () => ({ apiRequest: vi.fn() }));
vi.mock('../../../../src/app/useDataRefresh', async importOriginal => ({ ...await importOriginal<object>(), syncTableToWorkspace: vi.fn() }));

const oldRows = [{ store: 'West', units: 0 }];
const newRows = [{ store: 'West', units: 100 }, { store: 'East', units: 200 }];

const openShelf = async (workspace: { id: string; displayName: string; readOnly?: boolean }) => {
    const store = configureStore({ reducer: dataFormulatorReducer });
    store.dispatch(dfActions.setActiveWorkspace(workspace));
    const table = { ...createTableFromFromObjectArray('sales', oldRows), source: { type: 'file' as const, fileName: 'sales.csv' } };
    store.dispatch(dfActions.addTableToStore(table));
    render(<Provider store={store}><SourceTableShelf inputTables={[table]} highlightedTableIds={[]} workspaceFiles={[]} /></Provider>);
    fireEvent.click(screen.getByRole('button', { name: 'Actions for sales' }));
    return { store, menuItem: await screen.findByRole('menuitem', { name: 'Replace data' }) };
};

const submitNewRows = async () => {
    const { store, menuItem } = await openShelf({ id: 'first', displayName: 'First' });
    fireEvent.click(menuItem);
    fireEvent.change(screen.getAllByRole('textbox')[0], { target: { value: JSON.stringify(newRows) } });
    fireEvent.click(screen.getByRole('button', { name: 'Refresh Data' }));
    return store;
};

const replaceData = async () => {
    const store = await submitNewRows();
    await waitFor(() => expect(store.getState().messages).toHaveLength(1));
    return { rows: dfSelectors.getAllTables(store.getState())[0].rows, message: store.getState().messages[0].type };
};

describe('Replace data', () => {
    beforeEach(() => { vi.mocked(syncTableToWorkspace).mockReset(); });

    it('saves the new rows to the workspace', async () => {
        expect(await replaceData()).toEqual({ rows: newRows, message: 'success' });
        expect(syncTableToWorkspace).toHaveBeenCalledExactlyOnceWith('sales', newRows, 'first');
    });

    it('keeps the old rows and reports an error when saving fails', async () => {
        vi.mocked(syncTableToWorkspace).mockRejectedValue(new Error('disk full'));
        expect(await replaceData()).toEqual({ rows: oldRows, message: 'error' });
    });

    it('leaves the session opened during a slow save alone', async () => {
        let finishSaving = () => {};
        vi.mocked(syncTableToWorkspace).mockReturnValue(new Promise(resolve => { finishSaving = resolve; }));
        const store = await submitNewRows();
        await waitFor(() => expect(syncTableToWorkspace).toHaveBeenCalled());
        act(() => { store.dispatch(dfActions.setActiveWorkspace({ id: 'second', displayName: 'Second' })); });
        await act(async () => { finishSaving(); });
        expect(dfSelectors.getAllTables(store.getState())[0].rows).toEqual(oldRows);
        expect(store.getState().messages).toEqual([]);
    });

    it('is unavailable while an earlier replacement is being saved', async () => {
        let finishSaving = () => {};
        vi.mocked(syncTableToWorkspace).mockReturnValue(new Promise(resolve => { finishSaving = resolve; }));
        const store = await submitNewRows();
        await waitFor(() => expect(screen.queryByRole('dialog')).not.toBeInTheDocument());
        fireEvent.click(screen.getByRole('button', { name: 'Actions for sales' }));
        const menuItem = await screen.findByRole('menuitem', { name: 'Replace data' });
        expect(menuItem).toHaveAttribute('aria-disabled', 'true');
        await act(async () => { finishSaving(); });
        await waitFor(() => expect(store.getState().messages).toHaveLength(1));
        expect(menuItem).not.toHaveAttribute('aria-disabled');
    });

    it('is unavailable in a read-only session', async () => {
        const { menuItem } = await openShelf({ id: 'first', displayName: 'First', readOnly: true });
        expect(menuItem).toHaveAttribute('aria-disabled', 'true');
    });
});
