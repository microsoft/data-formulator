import React from 'react';
import { fireEvent, render, screen } from '@testing-library/react';
import { describe, expect, it, vi } from 'vitest';
import { ItemCard } from '../../../../src/components/ItemCard';

describe('ItemCard rename field with an IME', () => {
    it('ignores the Enter and Escape that confirm or cancel a composition', () => {
        const onCommit = vi.fn();
        const onCancel = vi.fn();
        render(<ItemCard title="세션" rename={{ value: '분석', label: 'Rename session',
            onChange: () => {}, onCommit, onCancel }} />);
        const input = screen.getByLabelText('Rename session');

        fireEvent.keyDown(input, { key: 'Enter', isComposing: true });
        fireEvent.keyDown(input, { key: 'Escape', isComposing: true });
        // Safari sends the confirming Enter after compositionend, as keyCode 229.
        fireEvent.keyDown(input, { key: 'Enter', keyCode: 229 });
        expect(onCommit).not.toHaveBeenCalled();
        expect(onCancel).not.toHaveBeenCalled();

        fireEvent.keyDown(input, { key: 'Enter' });
        expect(onCommit).toHaveBeenCalledTimes(1);
        fireEvent.keyDown(input, { key: 'Escape' });
        expect(onCancel).toHaveBeenCalledTimes(1);
    });
});
