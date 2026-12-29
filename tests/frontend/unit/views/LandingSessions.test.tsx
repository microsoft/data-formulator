import React from 'react';
import { render, screen } from '@testing-library/react';
import { expect, it } from 'vitest';
import '../../../../src/i18n';
import { LandingSessions } from '../../../../src/views/DataFormulator';

const groups = (recentEmpty: boolean) => [
    { id: 'recent', title: 'Recent', empty: recentEmpty, content: () => <p>mine</p> },
    { id: 'examples', title: 'Example sessions', heading: 'Example sessions', empty: false, content: () => <p>demo</p> },
];
const headings = () => screen.getAllByRole('heading').map(heading => heading.textContent);

it('puts the first group straight under the heading, and titles the ones after it', () => {
    render(<LandingSessions actions={<button>Import</button>} groups={groups(false)} />);
    expect(headings()).toEqual(['Sessions', 'Example sessions']);
    expect(screen.getByRole('region', { name: 'Recent' })).toHaveTextContent('mine');
});

it('leaves out an empty group, so a new user sees only the examples, named as such', () => {
    render(<LandingSessions actions={<button>Import</button>} groups={groups(true)} />);
    expect(headings()).toEqual(['Example sessions']);
    expect(screen.queryByText('mine')).toBeNull();
    expect(screen.getByRole('button', { name: 'Import' })).toBeVisible();
});

it('takes a space’s own title, and needs no actions', () => {
    render(<LandingSessions title="Your sessions" groups={groups(false).slice(0, 1)} />);
    expect(headings()).toEqual(['Your sessions']);
    expect(screen.queryByRole('button')).toBeNull();
});

it('says the list is loading: over placeholder cards at first, then beside the cards it already has', () => {
    const view = render(<LandingSessions loading groups={groups(true).slice(0, 1)} />);
    expect(headings()).toEqual(['Sessions']);
    expect(screen.getByRole('progressbar', { name: 'Loading sessions...' })).toBeVisible();
    expect(view.container.querySelectorAll('.MuiSkeleton-root').length).toBeGreaterThan(0);
    view.rerender(<LandingSessions loading groups={groups(false)} />);
    expect(screen.getByRole('progressbar')).toBeVisible();
    expect(view.container.querySelector('.MuiSkeleton-root')).toBeNull();
    view.rerender(<LandingSessions groups={groups(false)} />);
    expect(screen.queryByRole('progressbar')).toBeNull();
});
