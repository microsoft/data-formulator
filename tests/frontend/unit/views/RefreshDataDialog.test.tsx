import React from 'react';
import { fireEvent, render, screen, waitFor } from '@testing-library/react';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { createTableFromFromObjectArray } from '../../../../src/data/utils';
import { RefreshDataDialog } from '../../../../src/views/RefreshDataDialog';

vi.mock('react-i18next', () => ({ useTranslation: () => ({ t: (key: string) => key }) }));

describe('RefreshDataDialog', () => {
    const onRefreshComplete = vi.fn();
    const rows = [{ id: 1 }, { id: 2, note: 'late' }];

    const paste = (newRows: object[]) => {
        render(<RefreshDataDialog open onClose={() => {}} table={createTableFromFromObjectArray('t', rows)}
            onRefreshComplete={onRefreshComplete} />);
        fireEvent.change(screen.getAllByRole('textbox')[0], { target: { value: JSON.stringify(newRows) } });
        fireEvent.click(screen.getByRole('button', { name: 'refresh.refreshData' }));
    };

    beforeEach(() => onRefreshComplete.mockClear());

    it('accepts rows whose first row omits a column', () => {
        paste(rows);
        expect(onRefreshComplete).toHaveBeenCalledWith(rows);
    });

    it('still rejects rows with a column the table does not have', () => {
        paste([{ id: 1, note: 'a' }, { id: 2, extra: 'b' }]);
        expect(onRefreshComplete).not.toHaveBeenCalled();
        expect(screen.getByText(/refresh.errorColumnCountMismatch/)).toBeInTheDocument();
    });

    it.each([
        ['data.csv', 'application/vnd.ms-excel', ','],
        ['DATA.CSV', 'application/vnd.ms-excel', ','],
        ['data.csv', '', ','],
        ['data.tsv', '', '\t'],
        ['data.csv', 'text/csv', ','],
    ])('reads %s when the browser reports its type as "%s"', async (name, type, delimiter) => {
        const { baseElement } = render(<RefreshDataDialog open onClose={() => {}}
            table={createTableFromFromObjectArray('t', rows)} onRefreshComplete={onRefreshComplete} />);
        fireEvent.click(screen.getAllByRole('tab')[1]);
        const text = `id${delimiter}note\n7${delimiter}new`;
        fireEvent.change(baseElement.querySelector('input[type="file"]')!, { target: { files: [new File([text], name, { type })] } });

        await waitFor(() => expect(onRefreshComplete).toHaveBeenCalledWith([{ id: 7, note: 'new' }]));
    });
});
