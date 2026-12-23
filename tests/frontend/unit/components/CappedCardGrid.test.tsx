import React from 'react';
import { fireEvent, render, screen } from '@testing-library/react';
import { afterEach, expect, it, vi } from 'vitest';
import { CappedCardGrid } from '../../../../src/components/ItemCard';

afterEach(() => vi.restoreAllMocks());

const grid = (count: number, onShowAll = vi.fn()) => {
    // Wide enough for one column only.
    vi.spyOn(HTMLElement.prototype, 'clientWidth', 'get').mockReturnValue(200);
    render(<CappedCardGrid items={Array.from({ length: count }, (_, i) => i)} rows={3} showAllLabel="Show all"
        renderCard={i => <article key={i}>{i}</article>} onShowAll={onShowAll} />);
    return onShowAll;
};

it('gives the last place to Show all when the items need more rows', () => {
    const onShowAll = grid(4);
    expect(screen.getAllByRole('article')).toHaveLength(2);
    fireEvent.click(screen.getByRole('button', { name: 'Show all' }));
    expect(onShowAll).toHaveBeenCalledOnce();
});

it('shows every item, and no Show all, when they just fit', () => {
    grid(3);
    expect(screen.getAllByRole('article')).toHaveLength(3);
    expect(screen.queryByRole('button', { name: 'Show all' })).toBeNull();
});
