import React from 'react';
import { cleanup, fireEvent, render, screen } from '@testing-library/react';
import { EditorState } from '@codemirror/state';
import { EditorView } from '@codemirror/view';
import { openSearchPanel, search } from '@codemirror/search';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { Type } from '../../../../src/data/types';
import { ColumnFilterPopover } from '../../../../src/views/ColumnFilterPopover';
import { TableSearchField } from '../../../../src/views/DataView';
import { createSavedStateSearchPanel } from '../../../../src/views/LogViewerDialog';

afterEach(cleanup);

/** The keys an IME uses to confirm or cancel a composition; Safari sends the Enter late, as keyCode 229. */
const pressComposingKeys = (input: Element) => {
    fireEvent.keyDown(input, { key: 'Enter', isComposing: true });
    fireEvent.keyDown(input, { key: 'Enter', keyCode: 229 });
    fireEvent.keyDown(input, { key: 'Escape', isComposing: true });
};

describe('search and filter fields with an IME', () => {
    it('table search waits for the composition to end', () => {
        const onSearch = vi.fn();
        render(<TableSearchField query="" onSearch={onSearch} />);
        const input = screen.getByRole('textbox');
        fireEvent.change(input, { target: { value: '서울' } });

        pressComposingKeys(input);
        expect(onSearch).not.toHaveBeenCalled();
        expect(input).toHaveValue('서울');

        fireEvent.keyDown(input, { key: 'Enter' });
        expect(onSearch).toHaveBeenCalledExactlyOnceWith('서울');
    });

    it('the column text filter waits for the composition to end', () => {
        const onApply = vi.fn();
        render(<ColumnFilterPopover anchor={document.body} open onClose={() => {}} columnId="city" columnLabel="city"
            dataType={Type.String} onApply={onApply} isSorted={false} sortOrder="asc"
            onSortAsc={() => {}} onSortDesc={() => {}} onClearSort={() => {}} />);
        const input = screen.getByRole('textbox');
        fireEvent.change(input, { target: { value: '東京' } });

        pressComposingKeys(input);
        expect(onApply).not.toHaveBeenCalled();

        fireEvent.keyDown(input, { key: 'Enter' });
        expect(onApply).toHaveBeenCalledExactlyOnceWith({ op: 'contains', field: 'city', value: '東京' });
    });

    it('the saved state search panel stays open and keeps its match while composing', () => {
        const parent = document.body.appendChild(document.createElement('div'));
        const view = new EditorView({
            parent,
            state: EditorState.create({ doc: '서울 서울', extensions: [search({ createPanel: createSavedStateSearchPanel })] }),
        });
        try {
            openSearchPanel(view);
            const input = view.dom.querySelector<HTMLInputElement>('.cm-search input')!;
            fireEvent.input(input, { target: { value: '서울' } });

            pressComposingKeys(input);
            expect(view.state.selection.main.empty).toBe(true);
            expect(view.dom.querySelector('.cm-search')).not.toBeNull();

            fireEvent.keyDown(input, { key: 'Enter' });
            expect(view.state.selection.main.empty).toBe(false);
            fireEvent.keyDown(input, { key: 'Escape' });
            expect(view.dom.querySelector('.cm-search')).toBeNull();
        } finally {
            view.destroy();
            parent.remove();
        }
    });
});
