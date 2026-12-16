import React from 'react';
import '@testing-library/jest-dom/vitest';
import { act, fireEvent, render, screen, within } from '@testing-library/react';
import * as d3 from 'd3';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';

import '../../../../src/i18n';
import { boundarySet, loadGeoSet, type GeoSet } from '../../../../src/maps/geography';
import { cullShape, MapRenderer, textWidth, viewProjection, type Scene } from '../../../../src/maps/MapRenderer';
import { controlWidth, MapView, useRealOverflow } from '../../../../src/maps/MapView';
import { buildLayer } from '../../../../src/maps/model';
import { parseMapSpec } from '../../../../src/maps/spec';
import { setWorldBoundaries, type WorldBoundaries } from '../../../../src/maps/worldBoundaries';

let countries: GeoSet;
let panelSize = { width: 900, height: 600 };

beforeAll(async () => {
    countries = await loadGeoSet('countries');
    // jsdom has no layout: report a fixed size.
    globalThis.ResizeObserver = class {
        constructor(private callback: ResizeObserverCallback) {}
        observe(target: Element) {
            this.callback([{ target, contentRect: panelSize } as unknown as ResizeObserverEntry], this as unknown as ResizeObserver);
        }
        unobserve() {}
        disconnect() {}
    } as unknown as typeof ResizeObserver;
});

const rows = [
    { country: 'France', year: 2000, gdp: 1, life: 70 }, { country: 'France', year: 2010, gdp: 3, life: 80 },
    { country: 'Brazil', year: 2000, gdp: 2, life: 60 }, { country: 'Brazil', year: 2010, gdp: 4, life: 75 },
    { country: 'Atlantis', year: 2010, gdp: 9, life: 99 },
];

const map = parseMapSpec(JSON.stringify({
    title: 'Indicators',
    data: { d: { values: rows } },
    layers: [{ id: 'c', type: 'regions', data: 'd', key: 'country', color: { field: { param: 'metric' }, method: 'continuous' } }],
    controls: [
        { type: 'select', param: 'metric', label: 'Measure', options: [{ label: 'GDP', value: 'gdp' }, { label: 'Life', value: 'life' }] },
        { type: 'slider', field: 'year', data: 'd', play: true },
    ],
})).spec!;

const flush = () => act(() => new Promise(resolve => requestAnimationFrame(() => resolve(undefined))));

it('keeps the viewer\'s choices for their next visit, and resets them to the map\'s own', async () => {
    const spec = { ...map, layers: [...map.layers, { ...map.layers[0], id: 'c2', name: 'Second' }], controls: [...map.controls, { type: 'layers' as const }] };
    localStorage.clear();
    const first = render(<MapView spec={spec} data={{ d: rows }} geoSets={{ countries }} viewKey="w:indicators" />);
    await flush();
    expect(first.container.querySelector('[data-map-reset]')).toBeNull();
    fireEvent.click(screen.getByRole('button', { name: 'Life' }));
    fireEvent.click(screen.getByRole('checkbox', { name: 'Second' }));
    await flush();
    expect(first.container.querySelector('[data-map-reset]')).not.toBeNull();
    first.unmount();

    // Back again: as they left it.
    const second = render(<MapView spec={spec} data={{ d: rows }} geoSets={{ countries }} viewKey="w:indicators" />);
    await flush();
    expect(screen.getByRole('button', { name: 'Life' })).toHaveAttribute('aria-pressed', 'true');
    expect(screen.getByRole('checkbox', { name: 'Second' })).not.toBeChecked();
    fireEvent.click(second.container.querySelector('[data-map-reset]') as HTMLElement);
    await flush();
    expect(screen.getByRole('button', { name: 'GDP' })).toHaveAttribute('aria-pressed', 'true');
    expect(screen.getByRole('checkbox', { name: 'Second' })).toBeChecked();
    expect(second.container.querySelector('[data-map-reset]')).toBeNull();
    // Nothing differs from the map's own: nothing kept.
    expect(Object.keys(localStorage).filter(key => key.startsWith('df_map_view:'))).toHaveLength(0);
    second.unmount();
});

it('draws regions with a legend, a timeline, and controls that re-encode the map', async () => {
    const { container } = render(<MapView spec={map} data={{ d: rows }} geoSets={{ countries }} />);
    await flush();

    expect(screen.getByRole('heading', { name: 'Indicators' })).toBeInTheDocument();
    const regions = container.querySelectorAll('[data-layer="c"] path');
    expect(regions).toHaveLength(2);
    // The legend titles itself by the selected option, and unmatched rows are counted.
    const legends = container.querySelector('[data-map-legends]') as HTMLElement;
    expect(within(legends).getByText('GDP')).toBeInTheDocument();
    expect(within(legends).getByText(/1 row is not on the map/)).toBeInTheDocument();
    expect(container.querySelector('[data-map-time-value]')).toHaveTextContent('2010');

    fireEvent.click(screen.getByRole('button', { name: 'Life' }));
    await flush();
    expect(within(legends).getByText('Life')).toBeInTheDocument();

    // Hover shows the tooltip with the aggregated value.
    fireEvent.mouseMove(regions[0]);
    expect(await screen.findByRole('tooltip')).toBeInTheDocument();
});

it('shows a layer only for the switch values its when lists, and leaves it out of the layers control', async () => {
    const spec = parseMapSpec(JSON.stringify({
        data: { d: { values: rows } },
        layers: [
            { id: 'c', type: 'regions', name: 'Shares', data: 'd', key: 'country', color: { field: { param: 'metric' } }, when: { param: 'metric', in: ['life'] } },
            { id: 'b', type: 'bubbles', name: 'Counts', data: 'd', key: 'country', size: { field: 'gdp' }, when: { param: 'metric', in: ['gdp'] } },
            { id: 'all', type: 'bubbles', name: 'Always', data: 'd', key: 'country' },
        ],
        controls: [
            { type: 'select', param: 'metric', label: 'Measure', value: 'life', options: [{ label: 'GDP', value: 'gdp' }, { label: 'Life', value: 'life' }] },
            { type: 'layers' },
        ],
    })).spec!;
    const { container, unmount } = render(<MapView spec={spec} data={{ d: rows }} geoSets={{ countries }} />);
    await flush();
    expect(container.querySelectorAll('[data-layer="c"] path')).toHaveLength(2);
    expect(container.querySelectorAll('[data-layer="b"] circle')).toHaveLength(0);
    expect(screen.queryByRole('checkbox', { name: 'Counts' })).toBeNull();

    fireEvent.click(screen.getByRole('button', { name: 'GDP' }));
    await flush();
    expect(container.querySelectorAll('[data-layer="c"] path')).toHaveLength(0);
    expect(container.querySelectorAll('[data-layer="b"] circle.df-map-point')).toHaveLength(2);
    expect(screen.getByRole('checkbox', { name: 'Counts' })).toBeChecked();
    expect(screen.queryByRole('checkbox', { name: 'Shares' })).toBeNull();
    expect(screen.getByRole('checkbox', { name: 'Always' })).toBeChecked();
    unmount();
});

it('selects a region on click and shows its details', async () => {
    const withDetails = { ...map, controls: [...map.controls, { type: 'details' as const, layer: 'c' }] };
    const { container } = render(<MapView spec={withDetails} data={{ d: rows }} geoSets={{ countries }} />);
    await flush();
    fireEvent.click(container.querySelectorAll('[data-layer="c"] path')[0]);
    await flush();
    const details = container.querySelector('[data-map-details]') as HTMLElement;
    expect(details).toBeInTheDocument();
    fireEvent.click(within(details).getByRole('button', { name: 'Clear selection' }));
    expect(container.querySelector('[data-map-details]')).toBeNull();
});

it('keeps a globe\'s controls and timeline together in one panel', async () => {
    panelSize = { width: 900, height: 600 };
    const globe = { ...map, view: { ...map.view, projection: 'orthographic' as const } };
    const { container, unmount } = render(<MapView spec={globe} data={{ d: rows }} geoSets={{ countries }} />);
    await flush();
    await flush();
    const widgets = container.querySelector('[data-map-widgets]') as HTMLElement;
    // Controls and the timeline sit together.
    expect(widgets.querySelector('[data-map-controls]')).not.toBeNull();
    expect(widgets.querySelector('[data-map-timeline]')).not.toBeNull();
    unmount();
    panelSize = { width: 900, height: 600 };
});

it('keeps the chosen layout while the map is used, and follows the spec when it pins one', async () => {
    panelSize = { width: 900, height: 600 };
    const globe = { ...map, view: { ...map.view, projection: 'orthographic' as const } };
    const { container, rerender, unmount } = render(<MapView spec={globe} data={{ d: rows }} geoSets={{ countries }} />);
    await flush();
    const widgets = () => container.querySelector('[data-map-widgets]') as HTMLElement;
    const placement = widgets().getAttribute('data-map-placement');
    expect(placement).not.toBeNull();
    // A filter re-encodes the map; the panels stay put.
    fireEvent.click(screen.getByRole('button', { name: 'Life' }));
    await flush();
    expect(widgets()).toHaveAttribute('data-map-placement', placement);
    // A pinned layout: the controls run along the bottom, and the legend leaves the bottom left to them.
    rerender(<MapView spec={{ ...globe, view: { ...globe.view, layout: 'bottom' } }} data={{ d: rows }} geoSets={{ countries }} />);
    await flush();
    expect(widgets()).toHaveAttribute('data-map-placement', 'bottom');
    expect(container.querySelector('[data-map-legends][data-map-corner="bottom-left"]')).toBeNull();
    unmount();
});

it('minimises the controls to their values, each opening the whole control, and restores them', async () => {
    panelSize = { width: 900, height: 600 };
    const { container, unmount } = render(<MapView spec={map} data={{ d: rows }} geoSets={{ countries }} />);
    await flush();
    const widgets = () => container.querySelector('[data-map-widgets]') as HTMLElement;
    fireEvent.click(screen.getByRole('button', { name: 'Minimize controls' }));
    expect(widgets()).toHaveAttribute('data-map-minimized');
    // No labels, only values: the timeline keeps ▶ and its year; the measure switch shows its choice.
    expect(within(widgets()).queryByText('Measure')).toBeNull();
    expect(within(widgets()).getByRole('button', { name: 'Play' })).toBeInTheDocument();
    const measure = within(widgets()).getByRole('button', { name: 'Measure: GDP' });
    fireEvent.click(measure);
    const life = await screen.findByRole('button', { name: 'Life' });
    fireEvent.click(life);
    fireEvent.keyDown(life, { key: 'Escape' });
    await flush();
    expect(await within(widgets()).findByRole('button', { name: 'Measure: Life' })).toBeInTheDocument();
    expect(within(container.querySelector('[data-map-legends]') as HTMLElement).getByText('Life')).toBeInTheDocument();
    // The corner button that minimised them shows them again.
    fireEvent.click(screen.getByRole('button', { name: 'Show all controls' }));
    expect(widgets()).not.toHaveAttribute('data-map-minimized');
    expect(within(widgets()).getByText('Measure')).toBeInTheDocument();
    unmount();
});

it('keeps every control in the row usable: a long-labelled range stacks, and long lists show the first few', async () => {
    // Too narrow for all three controls even shrunk to their least, so the layers fold behind "1 more".
    panelSize = { width: 420, height: 700 };
    const many = Array.from({ length: 12 }, (_, index) => ({ label: `Option ${index + 1}`, value: index + 1 }));
    const crowded = parseMapSpec(JSON.stringify({
        view: { layout: 'top' },
        data: { d: { values: rows } },
        layers: Array.from({ length: 7 }, (_, index) => ({ id: `layer${index}`, name: `A long layer name number ${index + 1}`,
            type: 'regions', data: 'd', key: 'country', color: { field: 'gdp' } })),
        controls: [
            { type: 'range', field: 'gdp', data: 'd', label: 'Round-trip starting fare (USD) for the selected week' },
            { type: 'checkboxes', param: 'picks', label: 'Picks', options: many },
            { type: 'layers' },
        ],
    })).spec!;
    const { container } = render(<MapView spec={crowded} data={{ d: rows }} geoSets={{ countries }} />);
    await flush();
    await flush();
    const widgets = container.querySelector('[data-map-widgets]') as HTMLElement;
    expect(widgets).toHaveAttribute('data-map-placement', 'top');

    // The range's label sits above its slider (not beside it, where it would squeeze the slider away), cut short with the whole on hover.
    const rangeLabel = within(widgets).getByTitle('Round-trip starting fare (USD) for the selected week');
    const slider = within(widgets).getAllByRole('slider')[0];
    expect(rangeLabel.parentElement!.contains(slider)).toBe(false);
    expect(rangeLabel).toHaveStyle({ textOverflow: 'ellipsis', whiteSpace: 'nowrap' });

    const picks = within(widgets).getByRole('combobox', { name: 'Picks' });
    expect(picks).toHaveTextContent('All');
    fireEvent.mouseDown(picks);
    const list = await screen.findByRole('listbox');
    expect(list).toHaveAttribute('aria-multiselectable', 'true');
    expect(within(list).getAllByRole('option')).toHaveLength(12);
    fireEvent.click(within(list).getByRole('option', { name: 'Option 12' }));
    const selectedNames = many.slice(0, 11).map(option => option.label).join(', ');
    expect(picks).toHaveTextContent(selectedNames);
    expect(within(picks).getByTitle(selectedNames)).toBeInTheDocument();
    fireEvent.keyDown(list, { key: 'Escape' });

    // The layers wrap past the first row: open the row; seven layers are one multi-select, not a list down the panel.
    fireEvent.click(within(widgets).getByRole('button', { name: /^1 more/ }));
    expect(within(widgets).queryAllByRole('checkbox')).toHaveLength(0);
    const layers = within(widgets).getByRole('combobox', { name: 'Layers' });
    expect(layers).toHaveTextContent('All');
    fireEvent.mouseDown(layers);
    const layerList = await screen.findByRole('listbox');
    expect(within(layerList).getAllByRole('option')).toHaveLength(7);
    fireEvent.click(within(layerList).getByRole('option', { name: 'A long layer name number 7' }));
    expect(layers).toHaveTextContent('A long layer name number 1');
    expect(layers).not.toHaveTextContent('number 7');
    fireEvent.keyDown(layerList, { key: 'Escape' });
    panelSize = { width: 900, height: 600 };
});

it('keeps small filters as chips and large filters as multi-selects with their original value types', async () => {
    const values = [0, 1, 2, 3, 4];
    const points = values.map(value => ({ lon: value * 10, lat: value * 5, category: value }));
    const spec = parseMapSpec(JSON.stringify({
        data: { d: { values: points } },
        layers: [{ id: 'p', type: 'points', data: 'd', lon: 'lon', lat: 'lat' }],
        controls: [{ type: 'checkboxes', param: 'category', field: 'category', data: 'd', label: 'Category' }],
    })).spec!;
    const { container, rerender, unmount } = render(<MapView spec={spec} data={{ d: points.slice(0, 4) }} geoSets={{ countries }} />);
    await flush();
    const widgets = () => container.querySelector('[data-map-widgets]') as HTMLElement;
    expect(within(widgets()).queryByRole('combobox', { name: 'Category' })).toBeNull();
    expect(within(widgets()).getAllByRole('button', { pressed: true })).toHaveLength(4);
    rerender(<MapView spec={spec} data={{ d: points }} geoSets={{ countries }} />);
    await flush();
    const select = within(widgets()).getByRole('combobox', { name: 'Category' });
    expect(select).toHaveTextContent('All');
    fireEvent.click(within(widgets()).getByRole('button', { name: 'None', exact: true }));
    await flush();
    expect(container.querySelectorAll('circle.df-map-point')).toHaveLength(0);
    expect(select).toHaveTextContent('None');
    fireEvent.mouseDown(select);
    const list = await screen.findByRole('listbox');
    fireEvent.click(within(list).getByRole('option', { name: '0', exact: true }));
    await flush();
    expect(select).toHaveTextContent('0');
    expect(within(list).getByRole('option', { name: '0', exact: true })).toHaveAttribute('aria-selected', 'true');
    expect(container.querySelectorAll('circle.df-map-point')).toHaveLength(1);
    fireEvent.keyDown(list, { key: 'Escape' });
    fireEvent.click(within(widgets()).getByRole('button', { name: 'All', exact: true }));
    await flush();
    expect(select).toHaveTextContent('All');
    expect(container.querySelectorAll('circle.df-map-point')).toHaveLength(5);
    unmount();
});

it.each([2, 3])('uses a dropdown for small chip sets only when they exceed two rows (%s rows)', async rowCount => {
    const top = Object.getOwnPropertyDescriptor(HTMLElement.prototype, 'offsetTop')!;
    Object.defineProperty(HTMLElement.prototype, 'offsetTop', { configurable: true,
        get(this: HTMLElement) {
            if (this.parentElement?.hasAttribute('data-map-chips')) {
                const index = Array.from(this.parentElement.children).indexOf(this);
                return Math.min(index, rowCount - 1) * 24;
            }
            return top.get!.call(this);
        } });
    try {
        const spec = parseMapSpec(JSON.stringify({
            data: { d: { values: rows } },
            layers: [{ id: 'c', type: 'regions', data: 'd', key: 'country' }],
            controls: [{ type: 'checkboxes', param: 'picks', label: 'Picks',
                options: ['First long option', 'Second long option', 'Third long option', 'Fourth long option'].map(value => ({ value })) }],
        })).spec!;
        const { container, unmount } = render(<MapView spec={spec} data={{ d: rows }} geoSets={{ countries }} />);
        await flush();
        const widgets = container.querySelector('[data-map-widgets]') as HTMLElement;
        if (rowCount > 2) {
            expect(within(widgets).getByRole('combobox', { name: 'Picks' })).toHaveTextContent('All');
            expect(within(widgets).queryByRole('button', { name: 'First long option' })).toBeNull();
        } else {
            expect(within(widgets).queryByRole('combobox', { name: 'Picks' })).toBeNull();
            expect(within(widgets).getByRole('button', { name: 'First long option' })).toHaveAttribute('aria-pressed', 'true');
        }
        unmount();
    } finally {
        Object.defineProperty(HTMLElement.prototype, 'offsetTop', top);
    }
});

it('shows the first row of controls in the row under the title, the rest on request, and flags a changed one it hides', async () => {
    // Narrow enough that the timeline and the measure switch do not fit side by side, even shrunk to their least.
    panelSize = { width: 300, height: 700 };
    const top = Object.getOwnPropertyDescriptor(HTMLElement.prototype, 'offsetTop')!;
    const height = Object.getOwnPropertyDescriptor(HTMLElement.prototype, 'offsetHeight')!;
    // jsdom has no layout: the first row's height, for the cut.
    const isItem = (element: HTMLElement) => element.hasAttribute('data-map-item');
    Object.defineProperty(HTMLElement.prototype, 'offsetTop', { configurable: true,
        get(this: HTMLElement) { return isItem(this) ? (this.hasAttribute('data-map-timeline') ? 8 : 48) : top.get!.call(this); } });
    Object.defineProperty(HTMLElement.prototype, 'offsetHeight', { configurable: true,
        get(this: HTMLElement) { return isItem(this) ? 30 : height.get!.call(this); } });
    try {
        const { container } = render(<MapView spec={{ ...map, view: { ...map.view, layout: 'top' } }} data={{ d: rows }} geoSets={{ countries }} />);
        await flush();
        const widgets = container.querySelector('[data-map-widgets]') as HTMLElement;
        expect(widgets).toHaveAttribute('data-map-placement', 'top');
        expect(widgets).toHaveAttribute('data-map-compact');
        // The timeline leads and stays in reach; the switch past the first row is out of reach until opened.
        expect(widgets.querySelector('[data-map-item]')).toHaveAttribute('data-map-timeline');
        expect(screen.queryByRole('button', { name: 'Life' })).toBeNull();
        fireEvent.click(screen.getByRole('button', { name: /1 more/ }));
        await flush();
        expect(widgets).not.toHaveAttribute('data-map-compact');
        fireEvent.click(screen.getByRole('button', { name: 'Life' }));
        fireEvent.click(screen.getByRole('button', { name: /Show less/ }));
        await flush();
        expect(widgets).toHaveAttribute('data-map-compact');
        expect(within(widgets.querySelector('[data-map-more]') as HTMLElement).getByTitle('1 changed')).toBeInTheDocument();
    } finally {
        Object.defineProperty(HTMLElement.prototype, 'offsetTop', top);
        Object.defineProperty(HTMLElement.prototype, 'offsetHeight', height);
        panelSize = { width: 900, height: 600 };
    }
});

it('opens source notes from the footer, apart from legends, and keeps selection details short', async () => {
    const wide = [{ country: 'France', a: 1, b: 2, c: 3, d: 4, e: 5, f: 6, g: 7, h: 8, note: 'A long note about how this was measured. '.repeat(6) }];
    const spec = parseMapSpec(JSON.stringify({
        source: 'Snapshots retrieved with a browser; approximate coordinates; not live quotes. '.repeat(4),
        data: { d: { values: wide } },
        layers: [{ id: 'c', type: 'regions', data: 'd', key: 'country', color: { field: 'a' },
            tooltip: ['a', 'b', 'c', 'd', 'e', 'f', 'g', 'h', 'note'] }],
        controls: [{ type: 'details', layer: 'c' }],
    })).spec!;
    const { container } = render(<MapView spec={spec} data={{ d: wide }} geoSets={{ countries }} />);
    await flush();
    expect(container.querySelector('[data-map-legends] [data-map-source]')).toBeNull();
    expect(container.querySelector('[data-map-source]')).toBeNull();
    const footer = container.querySelector('[data-map-footer]') as HTMLElement;
    const disclosure = within(footer).getByRole('button', { name: 'Source / notes' });
    expect(disclosure).toHaveAttribute('aria-expanded', 'false');
    fireEvent.click(disclosure);
    const note = await screen.findByRole('dialog', { name: 'Source / notes' });
    expect(note.textContent).toBe(spec.source);
    expect(disclosure).toHaveAttribute('aria-expanded', 'true');
    fireEvent.keyDown(note, { key: 'Escape' });
    expect(disclosure).toHaveAttribute('aria-expanded', 'false');

    fireEvent.click(container.querySelectorAll('[data-layer="c"] path')[0]);
    await flush();
    const details = container.querySelector('[data-map-details]') as HTMLElement;
    // Nine fields: six, then the rest on request.
    expect(within(details).queryByText('G')).toBeNull();
    fireEvent.click(within(details).getByRole('button', { name: '3 more' }));
    expect(within(details).getByText('G')).toBeInTheDocument();
    expect(within(details).getByTitle(/A long note about how this was measured/)).toHaveStyle({ WebkitLineClamp: '2' });
});

it('shows source-only maps without an empty legend and preserves source notes in still pictures', async () => {
    const spec = parseMapSpec(JSON.stringify({
        view: { borders: false }, source: 'Example source and caveat.',
        data: { d: { values: pipelineRows } },
        layers: [{ id: 'p', type: 'points', data: 'd', lon: 'lon', lat: 'lat' }],
    })).spec!;
    const { container, rerender, unmount } = render(<MapView spec={spec} data={{ d: pipelineRows }} geoSets={{}} />);
    await flush();
    expect(container.querySelector('[data-map-legends]')).toBeNull();
    expect(screen.getByRole('button', { name: 'Source / notes' })).toBeInTheDocument();
    rerender(<MapView spec={spec} data={{ d: pipelineRows }} geoSets={{}} still legendBelow />);
    await flush();
    expect(container.querySelector('[data-map-strip] [data-map-source]')).toHaveTextContent(spec.source!);
    expect(screen.queryByRole('button', { name: 'Source / notes' })).toBeNull();
    rerender(<MapView spec={spec} data={{ d: pipelineRows }} geoSets={{}} still />);
    await flush();
    expect(container.querySelector('[data-map-footer] [data-map-source]')).toHaveTextContent(spec.source!);
    unmount();
});

it('locates a searched place and returns to the whole map when the search is cleared', async () => {
    const withSearch = { ...map, controls: [...map.controls, { type: 'search' as const, layer: 'c' }, { type: 'details' as const, layer: 'c' }] };
    const { container } = render(<MapView spec={withSearch} data={{ d: rows }} geoSets={{ countries }} />);
    await flush();
    const search = screen.getByRole('combobox', { name: 'Find a place' });
    fireEvent.change(search, { target: { value: 'Fra' } });
    fireEvent.click(await screen.findByRole('option', { name: 'France' }));
    await flush();
    expect(container.querySelector('[data-map-details]')).not.toBeNull();
    // MUI's clear button (shown on hover).
    fireEvent.click(container.querySelector('.MuiAutocomplete-clearIndicator') as HTMLElement);
    await flush();
    expect(container.querySelector('[data-map-details]')).toBeNull();
    expect(search).toHaveValue('');
});

it('draws a flat world without a sea-coloured oval (land on the page, or water filling the frame) and a globe on the page', async () => {
    const world = (style?: string, projection?: string) => parseMapSpec(JSON.stringify({ ...JSON.parse(JSON.stringify(map)),
        view: { area: 'world', ...(style ? { style } : {}), ...(projection ? { projection } : {}) } })).spec!;
    for (const [style, projection, ovals, background] of [[undefined, undefined, 0, 'rgb(29, 34, 39)'], ['light', undefined, 0, 'rgb(255, 255, 255)'],
        ['atlas', undefined, 0, 'rgb(219, 233, 242)'], [undefined, 'orthographic', 1, 'rgb(21, 24, 27)'], ['atlas', 'orthographic', 1, 'rgb(255, 255, 255)']] as const) {
        const { container, unmount } = render(<MapView spec={world(style, projection)} data={{ d: rows }} geoSets={{ countries }} />);
        await flush();
        expect(container.querySelectorAll('.df-map-ocean path')).toHaveLength(ovals);
        expect((container.querySelector('svg') as SVGElement).style.background).toBe(background);
        unmount();
    }
});

it('points vector arrows along their heading and shows flow direction', async () => {
    const wind = parseMapSpec(JSON.stringify({ view: { projection: 'equirectangular' }, data: { w: { values: [
        { lon: 0, lat: 0, u: 5, v: 0 }, { lon: 10, lat: 10, u: 0, v: -5 },
    ] } }, layers: [{ id: 'w', type: 'vectors', data: 'w', lon: 'lon', lat: 'lat', u: 'u', v: 'v' }] })).spec!;
    const { container, unmount } = render(<MapView spec={wind} data={{ w: wind.data.w.values as never }} geoSets={{ countries }} />);
    await flush();
    const arrows = Array.from(container.querySelectorAll('path.df-map-vector')).map(path => path.getAttribute('d')!.match(/-?[\d.]+/g)!.map(Number));
    expect(arrows).toHaveLength(2);
    // The eastward arrow runs left to right; the southward one top to bottom.
    expect(arrows[0][2]).toBeGreaterThan(arrows[0][0]);
    expect(Math.abs(arrows[0][3] - arrows[0][1])).toBeLessThan(0.5);
    expect(arrows[1][3]).toBeGreaterThan(arrows[1][1]);
    unmount();

    const flows = (direction: string) => parseMapSpec(JSON.stringify({ view: {}, data: { f: { values: [{ a: 'France', b: 'Brazil', n: 5 }] } },
        layers: [{ id: 'f', type: 'flows', data: 'f', from: { key: 'a' }, to: { key: 'b' }, size: { field: 'n' }, direction }] })).spec!;
    for (const [direction, check] of [
        ['arrow', (root: HTMLElement) => {
            // A map with few places: a head where the flow ends, no casing or halo, and a hollow ring where it starts.
            expect(root.querySelectorAll('path.df-map-arrow')).toHaveLength(1);
            expect(root.querySelectorAll('path.df-map-arrow-halo, path.df-map-casing')).toHaveLength(0);
            const rings = Array.from(root.querySelectorAll('circle.df-map-node'));
            expect(rings).toHaveLength(1);
            expect(rings[0].classList.contains('df-map-start-ring')).toBe(true);
            // The line ends square at its head, whose tip is past the line's end, on the destination itself.
            const line = root.querySelector('path.df-map-line')!;
            expect(line.getAttribute('stroke-linecap')).toBe('butt');
            const tip = root.querySelector('path.df-map-arrow')!.getAttribute('d')!.match(/-?[\d.]+/g)!.map(Number).slice(0, 2);
            const lineEnd = line.getAttribute('d')!.match(/-?[\d.]+/g)!.map(Number).slice(-2);
            const france = [Number(rings[0].getAttribute('cx')), Number(rings[0].getAttribute('cy'))];
            expect(Math.hypot(tip[0] - france[0], tip[1] - france[1])).toBeGreaterThan(Math.hypot(lineEnd[0] - france[0], lineEnd[1] - france[1]) + 9);
        }],
        ['taper', (root: HTMLElement) => expect(root.querySelector('path.df-map-line')!.getAttribute('fill')).not.toBe('none')],
        ['animate', (root: HTMLElement) => expect((root.querySelector('path.df-map-line') as SVGElement).style.animation).toContain('df-map-flow')],
    ] as const) {
        const view = render(<MapView spec={flows(direction)} data={{ f: [{ a: 'France', b: 'Brazil', n: 5 }] }} geoSets={{ countries }} />);
        await flush();
        check(view.container);
        view.unmount();
    }
});

it('marks an unnamed flow’s end by its head alone, and lays a point layer beneath the arrows whatever its place in the list', async () => {
    const tracks = [{ x0: -97, y0: 35, x1: -95, y1: 36, n: 5 }, { x0: -90, y0: 33, x1: -87, y1: 34.5, n: 9 }];
    const spec = parseMapSpec(JSON.stringify({ view: {}, data: { t: { values: tracks } },
        layers: [
            { id: 'paths', type: 'flows', data: 't', from: { lon: 'x0', lat: 'y0' }, to: { lon: 'x1', lat: 'y1' }, size: { field: 'n' }, direction: 'arrow' },
            { id: 'lift', type: 'points', data: 't', lon: 'x1', lat: 'y1' },
        ] })).spec!;
    const { container, unmount } = render(<MapView spec={spec} data={{ t: tracks }} geoSets={{ countries }} />);
    await flush();
    // A dot where each track starts; where it ends, its head.
    expect(container.querySelectorAll('path.df-map-arrow')).toHaveLength(2);
    expect(container.querySelectorAll('circle.df-map-node')).toHaveLength(2);
    // The lift-off points come first in the marks, beneath the arrows.
    expect(Array.from(container.querySelectorAll('.df-map-marks > g.df-map-layer')).map(group => group.getAttribute('data-layer'))).toEqual(['lift', 'paths']);
    unmount();

    // With a touchdown layer too, the flows draw no dot of their own: each end is already marked.
    const both = parseMapSpec(JSON.stringify({ view: {}, data: { t: { values: tracks } },
        layers: [...JSON.parse(JSON.stringify(spec.layers)), { id: 'touch', type: 'points', data: 't', lon: 'x0', lat: 'y0' }] })).spec!;
    const marked = render(<MapView spec={both} data={{ t: tracks }} geoSets={{ countries }} />);
    await flush();
    expect(marked.container.querySelectorAll('circle.df-map-node')).toHaveLength(0);
    marked.unmount();
});

it('checks every value of a checklist once its rows arrive, though it first drew with none', async () => {
    const rows = [{ lon: 0, lat: 0, kind: 'a' }, { lon: 10, lat: 10, kind: 'b' }];
    const spec = parseMapSpec(JSON.stringify({ view: {}, data: { p: { values: rows } },
        layers: [{ id: 'p', type: 'points', data: 'p', lon: 'lon', lat: 'lat' }],
        controls: [{ type: 'checkboxes', field: 'kind', data: 'p' }] })).spec!;
    const view = render(<MapView spec={spec} data={{ p: [] }} geoSets={{ countries }} />);
    await flush();
    view.rerender(<MapView spec={spec} data={{ p: rows }} geoSets={{ countries }} />);
    await flush();
    expect(view.container.querySelectorAll('[data-layer="p"] circle')).toHaveLength(2);
    view.unmount();
});

it('heads flows only where few arrive: lines converging on a place show the way, and a busy map fades them in', async () => {
    const spokes = (count: number) => Array.from({ length: count }, (_, index) => {
        const angle = (2 * Math.PI * index) / count;
        return { x0: 10 + 25 * Math.cos(angle), y0: 20 + 18 * Math.sin(angle), x1: 10, y1: 20, n: index + 1 };
    });
    const draw = async (rows: Record<string, number>[]) => {
        const spec = parseMapSpec(JSON.stringify({ view: {}, data: { f: { values: rows } },
            layers: [{ id: 'f', type: 'flows', data: 'f', from: { lon: 'x0', lat: 'y0' }, to: { lon: 'x1', lat: 'y1' }, size: { field: 'n' }, direction: 'arrow' }] })).spec!;
        const view = render(<MapView spec={spec} data={{ f: rows }} geoSets={{ countries }} />);
        await flush();
        const drawn = { heads: view.container.querySelectorAll('path.df-map-arrow').length, fades: view.container.querySelectorAll('.df-map-fade').length, strokes: Array.from(view.container.querySelectorAll('path.df-map-line')).slice(0, 2).map(line => line.getAttribute('stroke')),
            dots: Array.from(view.container.querySelectorAll('circle.df-map-node')).map(dot => dot.classList.contains('df-map-start-ring')) };
        view.unmount();
        return drawn;
    };
    // Two arrivals keep their heads; four converging on one place (the hub, with its dot) take none.
    expect((await draw(spokes(2))).heads).toBe(2);
    const four = await draw(spokes(4));
    expect(four.heads).toBe(0);
    expect(four.dots.filter(ring => !ring)).toHaveLength(1);
    // Few places: hollow rings where flows start, no fade. Many (60 spokes, 61 places): only the hub's dot, and each line fades in.
    expect(four.dots.filter(ring => ring)).toHaveLength(4);
    expect(four.fades).toBe(0);
    const busy = await draw(spokes(60));
    expect(busy.dots).toHaveLength(1);
    expect(busy.fades).toBe(60);
    expect(busy.strokes.every(stroke => stroke?.startsWith('url(#df-fade-'))).toBe(true);
});

it('names the most salient regions first, within a budget of the plot’s area', async () => {
    const names = ['France', 'Brazil', 'China', 'India', 'Canada', 'Australia', 'Mexico', 'Germany', 'Spain', 'Italy', 'Egypt', 'Kenya', 'Japan', 'Peru',
        'Chile', 'Argentina', 'Nigeria', 'Russia', 'Turkey', 'Iran'];
    const rows = names.map((country, index) => ({ country, v: index }));
    const spec = parseMapSpec(JSON.stringify({ view: {}, data: { d: { values: rows } },
        layers: [{ id: 'c', type: 'regions', data: 'd', key: 'country', color: { field: 'v' }, text: 'country' }] })).spec!;
    panelSize = { width: 400, height: 300 };
    const { container, unmount } = render(<MapView spec={spec} data={{ d: rows }} geoSets={{ countries }} />);
    await flush();
    const named = Array.from(container.querySelectorAll('.df-map-labels text')).map(text => text.textContent);
    panelSize = { width: 900, height: 600 };
    unmount();
    // A 400 × 300 plot names at most a dozen; Russia, the largest and at the top of the scale, is among them.
    expect(named.length).toBeLessThanOrEqual(12);
    expect(named).toContain('Russia');
});

it('switches a world map between flat and globe without changing the saved spec', async () => {
    const world = parseMapSpec(JSON.stringify({ ...JSON.parse(JSON.stringify(map)), view: {} })).spec!;
    const { container } = render(<MapView spec={world} data={{ d: rows }} geoSets={{ countries }} />);
    await flush();
    expect(container.querySelectorAll('.df-map-ocean path')).toHaveLength(0);
    fireEvent.click(screen.getByRole('button', { name: 'Globe view' }));
    await flush();
    expect(container.querySelectorAll('.df-map-ocean path')).toHaveLength(1);
    expect(world.view.projection).toBeUndefined();
    fireEvent.click(screen.getByRole('button', { name: 'Flat map' }));
    await flush();
    expect(container.querySelectorAll('.df-map-ocean path')).toHaveLength(0);
});

it('draws a street map in the look of its streets: light streets light, dark streets dark', async () => {
    const places = [{ name: 'Oakland', lon: -122.2, lat: 37.75 }];
    const titleColor = async (streets: string, style?: string) => {
        const spec = parseMapSpec(JSON.stringify({ title: 'Places', view: { streets, ...(style ? { style } : {}) },
            data: { p: { values: places } }, layers: [{ id: 'p', type: 'points', data: 'p', lon: 'lon', lat: 'lat' }] })).spec!;
        const { unmount } = render(<MapView spec={spec} data={{ p: places }} geoSets={{ countries }} />);
        await flush();
        const color = getComputedStyle(screen.getByRole('heading', { name: 'Places' })).color;
        unmount();
        return color;
    };
    expect(await titleColor('dark')).toBe('rgb(232, 234, 236)');
    expect(await titleColor('light')).not.toBe('rgb(232, 234, 236)');
    // The street map sets the tone: the drawn map's style waits unused.
    expect(await titleColor('dark', 'light')).toBe('rgb(232, 234, 236)');
});

it('keeps the street tiles it has under a new zoom level until that level loads', async () => {
    const places = [{ name: 'Oakland', lon: -122.2, lat: 37.75 }, { name: 'Berkeley', lon: -122.27, lat: 37.87 }];
    const spec = parseMapSpec(JSON.stringify({ title: 'Places', view: { streets: 'light' },
        data: { p: { values: places } }, layers: [{ id: 'p', type: 'points', data: 'p', lon: 'lon', lat: 'lat' }] })).spec!;
    const { container, unmount } = render(<MapView spec={spec} data={{ p: places }} geoSets={{ countries }} />);
    await flush();
    const tiles = () => Array.from(container.querySelectorAll<SVGImageElement>('.df-map-tiles image'));
    const level = (image: SVGImageElement) => Number(image.getAttribute('href')!.match(/tile\/(\d+)\//)![1]);
    const levels = () => [...new Set(tiles().map(level))].sort((a, b) => a - b);
    const [start] = levels();
    expect(levels()).toEqual([start]);
    tiles().forEach(image => image.dispatchEvent(new Event('load')));

    const zoomIn = async () => {
        const before = levels();
        fireEvent.click(screen.getByRole('button', { name: 'Zoom in' }));
        // Mid-gesture the drawn level is scaled, not refetched.
        await act(() => new Promise(resolve => setTimeout(resolve, 100)));
        expect(levels()).toEqual(before);
        await act(() => new Promise(resolve => setTimeout(resolve, 300)));
        await flush();
    };
    await zoomIn();
    await zoomIn();
    const [, next] = levels();
    expect(levels()).toEqual([start, next]);
    expect(next).toBeGreaterThan(start);

    tiles().filter(image => level(image) === next).forEach(image => image.dispatchEvent(new Event('load')));
    expect(levels()).toEqual([next]);
    unmount();
});

it('pins a street map round the place it frames: it zooms out to the region round it, no further, and the streets cover the panel', async () => {
    const places = [{ name: 'Oakland', lon: -122.2, lat: 37.75 }, { name: 'Berkeley', lon: -122.27, lat: 37.87 }];
    const spec = parseMapSpec(JSON.stringify({ title: 'Places', view: { streets: 'light' },
        data: { p: { values: places } }, layers: [{ id: 'p', type: 'points', data: 'p', lon: 'lon', lat: 'lat' }] })).spec!;
    const { container, unmount } = render(<MapView spec={spec} data={{ p: places }} geoSets={{ countries }} />);
    await flush();
    const tiles = () => Array.from(container.querySelectorAll<SVGImageElement>('.df-map-tiles > g:last-child image'));
    const level = () => Number(tiles()[0].getAttribute('href')!.match(/tile\/(\d+)\//)![1]);
    const opened = level();
    for (let index = 0; index < 6; index++) {
        fireEvent.click(screen.getByRole('button', { name: 'Zoom out' }));
        await act(() => new Promise(resolve => setTimeout(resolve, 300)));
    }
    await flush();
    // Six steps out would reach the world; pinned, it stops at the region round the bay (web-map zoom 8).
    expect(opened).toBeGreaterThan(9);
    expect(level()).toBeGreaterThanOrEqual(7);
    const svg = container.querySelector('svg')!;
    const [width, height] = [Number(svg.getAttribute('width')), Number(svg.getAttribute('height'))];
    const edge = (attribute: 'x' | 'y', size: 'width' | 'height') => [Math.min(...tiles().map(image => Number(image.getAttribute(attribute)))),
        Math.max(...tiles().map(image => Number(image.getAttribute(attribute)) + Number(image.getAttribute(size))))];
    const [top, bottom] = edge('y', 'height');
    const [left, right] = edge('x', 'width');
    expect([top <= 0.5, bottom >= height - 0.5, left <= 0.5, right >= width - 0.5]).toEqual([true, true, true, true]);
    unmount();
});

it('stands points firmer over a street map: nearly opaque and ringed, where a drawn map leaves them soft', async () => {
    const places = [{ lon: -122.33, lat: 47.6 }, { lon: -122.2, lat: 47.61 }];
    const point = async (view: object) => {
        const spec = parseMapSpec(JSON.stringify({ view, data: { p: { values: places } }, layers: [{ id: 'p', type: 'points', data: 'p', lon: 'lon', lat: 'lat' }] })).spec!;
        const { container, unmount } = render(<MapView spec={spec} data={{ p: places }} geoSets={{ countries }} />);
        await flush();
        const circle = container.querySelector('circle.df-map-point')!;
        const look = [circle.getAttribute('fill-opacity'), circle.getAttribute('stroke')];
        unmount();
        return look;
    };
    expect(await point({ streets: 'lines' })).toEqual(['0.95', '#ffffff']);
    expect(await point({ style: 'light' })).toEqual(['0.85', 'none']);
});

it('frames a walk round a campus by itself, at street level', async () => {
    const stops = [{ lon: -122.1419, lat: 47.6396 }, { lon: -122.1385, lat: 47.6420 }, { lon: -122.1368, lat: 47.6412 }, { lon: -122.1390, lat: 47.6388 }];
    const spec = parseMapSpec(JSON.stringify({ view: { streets: 'light' }, data: { s: { values: stops } },
        layers: [{ id: 's', type: 'points', data: 's', lon: 'lon', lat: 'lat' }] })).spec!;
    const { container, unmount } = render(<MapView spec={spec} data={{ s: stops }} geoSets={{ countries }} />);
    await flush();
    const tile = container.querySelector<SVGImageElement>('.df-map-tiles image')!;
    // About 400 m of campus fills the panel: the tiles are at a street level, not a city's.
    expect(Number(tile.getAttribute('href')!.match(/tile\/(\d+)\//)![1])).toBeGreaterThanOrEqual(15);
    unmount();
});

it('isolates a drawn map\'s places: the outside faded, or left out with its borders', async () => {
    const land = async (outside?: string) => {
        const spec = parseMapSpec(JSON.stringify({ view: { area: ['FRA'], ...(outside ? { outside } : {}) }, data: {}, layers: [] })).spec!;
        const { container, unmount } = render(<MapView spec={spec} data={{}} geoSets={{ countries }} />);
        await flush();
        const paths = Array.from(container.querySelectorAll<SVGPathElement>('.df-map-land path'));
        const result = { drawn: paths.length, faded: paths.filter(path => path.getAttribute('fill-opacity')).length,
            borders: container.querySelectorAll('.df-map-borders path').length };
        unmount();
        return result;
    };
    const faded = await land();
    expect(faded.faded).toBe(faded.drawn - 1);
    // Hidden: France alone, drawn by its own outline (the world's borders would run on through empty space).
    expect(await land('hidden')).toEqual({ drawn: 1, faded: 0, borders: 1 });
});

it('names marks close together that share a name once', async () => {
    const turbines = [{ farm: 'Moose Lake', lon: -110, lat: 52 }, { farm: 'Moose Lake', lon: -110.02, lat: 52.01 }, { farm: 'Moose Lake', lon: -110.01, lat: 51.99 },
        { farm: 'Blue Trail', lon: -100, lat: 50 }];
    const spec = parseMapSpec(JSON.stringify({ template: 'points', data: { values: turbines }, encoding: { lat: 'lat', lon: 'lon', label: 'farm' } })).spec!;
    const { container, unmount } = render(<MapView spec={spec} data={{ main: turbines }} geoSets={{ countries }} />);
    await flush();
    await flush();
    const labels = Array.from(container.querySelectorAll('.df-map-labels text')).map(text => text.textContent);
    expect(labels.filter(text => text === 'Moose Lake')).toHaveLength(1);
    expect(labels).toContain('Blue Trail');
    unmount();
});

it('slides names of marks at the edge of the frame inside it', async () => {
    const ends = [{ city: 'Westernmost Long Name', lon: -120, lat: 40 }, { city: 'Easternmost Long Name', lon: 10, lat: 45 }];
    const spec = parseMapSpec(JSON.stringify({ template: 'points', data: { values: ends }, encoding: { lat: 'lat', lon: 'lon', label: 'city' } })).spec!;
    const { container, unmount } = render(<MapView spec={spec} data={{ main: ends }} geoSets={{ countries }} />);
    await flush();
    await flush();
    const width = Number(container.querySelector('svg.df-map, svg')!.getAttribute('width'));
    const labels = Array.from(container.querySelectorAll('.df-map-labels text')).filter(label => label.textContent!.endsWith('Long Name'));
    expect(labels).toHaveLength(2);
    for (const label of labels) {
        const half = textWidth(label.textContent!, 11) / 2;
        const x = Number(label.getAttribute('x'));
        expect(x - half).toBeGreaterThanOrEqual(0);
        expect(x + half).toBeLessThanOrEqual(width);
    }
    unmount();
});

it('labels every size of small bubbles, and tells apart legends of layers sized by the same field', async () => {
    const places = [{ iso3: 'FRA', n: 65 }, { iso3: 'BRA', n: 1900 }, { iso3: 'IND', n: 3750 }];
    const small = parseMapSpec(JSON.stringify({ template: 'bubbles', data: { values: places }, encoding: { region: 'iso3', size: 'n' }, properties: { keyType: 'iso3', sizeRange: [1.5, 9] } })).spec!;
    const first = render(<MapView spec={small} data={{ main: places }} geoSets={{ countries }} />);
    await flush();
    const legend = first.container.querySelector('[data-map-legends]') as HTMLElement;
    for (const label of ['380', '1,900', '3,800']) expect(within(legend).getByText(label)).toBeInTheDocument();
    first.unmount();

    const bars = places.map(({ iso3, n }) => ({ iso3, reviewed_bars: n }));
    const twice = parseMapSpec(JSON.stringify({ data: { d: { values: bars } }, layers: [
        { id: 'a', name: 'Origins', type: 'bubbles', data: 'd', key: 'iso3', keyType: 'iso3', size: { field: 'reviewed_bars' } },
        { id: 'b', name: 'Makers (reviewed bars)', type: 'bubbles', data: 'd', key: 'iso3', keyType: 'iso3', size: { field: 'reviewed_bars' } },
    ] })).spec!;
    const second = render(<MapView spec={twice} data={{ d: bars }} geoSets={{ countries }} />);
    await flush();
    const legends = second.container.querySelector('[data-map-legends]') as HTMLElement;
    expect(within(legends).getByText('Origins · Reviewed bars')).toBeInTheDocument();
    expect(within(legends).getByText('Makers (reviewed bars)')).toBeInTheDocument();
    second.unmount();
});

const pipelineRows = [
    { lon: 2, lat: 48, region: 'Europe', other: 'Europe', pipeline: 0 },
    { lon: 3, lat: 49, region: 'Europe', other: 'Europe', pipeline: 100 },
    { lon: -50, lat: -20, region: 'Americas', other: 'Americas', pipeline: 0 },
    { lon: -51, lat: -21, region: 'Americas', other: 'Americas', pipeline: 200 },
];

const pipelineMap = () => parseMapSpec(JSON.stringify({
    data: { d: { values: pipelineRows }, other: { values: pipelineRows } },
    layers: [
        { id: 'zero', name: 'No pipeline', type: 'points', data: 'd', lon: 'lon', lat: 'lat',
            filter: [{ field: 'pipeline', op: '==', value: 0 }], color: { field: 'region' }, size: { value: 3 } },
        { id: 'open', name: 'Open pipeline', type: 'bubbles', data: 'd', lon: 'lon', lat: 'lat',
            filter: [{ field: 'pipeline', op: '>', value: 0 }], color: { field: 'region' }, size: { field: 'pipeline' } },
    ],
})).spec!;

it('keeps the stats summary visible when collapsed and expands current details from the faded edge', async () => {
    const spec = pipelineMap();
    spec.controls = [
        { type: 'stats', layer: 'open', label: 'Open pipeline', fields: ['pipeline'] },
        { type: 'checkboxes', param: 'region', field: 'region', data: 'd' },
    ];
    const { container, unmount } = render(<MapView spec={spec} data={{ d: pipelineRows }} geoSets={{ countries }} />);
    await flush();
    const stats = container.querySelector('[data-map-stats]') as HTMLElement;
    const toggle = within(stats).getByRole('button', { name: 'Open pipeline' });
    const content = document.getElementById(toggle.getAttribute('aria-controls')!)!;
    expect(toggle).toHaveAttribute('aria-expanded', 'true');
    expect(content).toBeVisible();
    expect(within(stats).getByText('300')).toBeVisible();
    fireEvent.click(toggle);
    expect(toggle).toHaveAttribute('aria-expanded', 'false');
    expect(content).not.toBeVisible();
    const summary = stats.querySelector('[data-map-stats-summary]') as HTMLElement;
    expect(within(summary).getByText('Places')).toBeVisible();
    expect(within(summary).getByText('300')).toBeVisible();
    expect(within(stats).getByRole('button', { name: '2 more' })).toBeVisible();
    const controls = container.querySelector('[data-map-controls]') as HTMLElement;
    fireEvent.click(within(controls).getByRole('button', { name: 'Americas', exact: true }));
    await flush();
    expect(toggle).toHaveAttribute('aria-expanded', 'false');
    expect(content).not.toBeVisible();
    expect(within(summary).getByText('100')).toBeVisible();
    fireEvent.click(within(stats).getByRole('button', { name: '1 more' }));
    expect(toggle).toHaveAttribute('aria-expanded', 'true');
    expect(content).toBeVisible();
    for (const value of within(stats).getAllByText('100')) expect(value).toBeVisible();
    expect(within(stats).queryByText('300')).toBeNull();
    expect(stats.querySelector('[data-map-stats-preview]')).toBeNull();
    unmount();
});

it.each([true, false])('shows either overview or detail, restoring the overview expansion state (%s)', async expanded => {
    const spec = pipelineMap();
    spec.controls = [
        { type: 'stats', layer: 'open', label: 'Open pipeline', fields: ['pipeline'] },
        { type: 'details' },
    ];
    const { container, unmount } = render(<MapView spec={spec} data={{ d: pipelineRows }} geoSets={{ countries }} />);
    await flush();
    const stats = container.querySelector('[data-map-stats]') as HTMLElement;
    const toggle = within(stats).getByRole('button', { name: 'Open pipeline' });
    if (!expanded) fireEvent.click(toggle);
    expect(stats).toBeVisible();
    fireEvent.click(container.querySelector('[data-layer="open"] circle.df-map-point')!);
    await flush();
    const details = container.querySelector('[data-map-details]') as HTMLElement;
    expect(details).toBeVisible();
    expect(stats).not.toBeVisible();
    expect(screen.queryByRole('button', { name: 'Open pipeline', exact: true })).toBeNull();
    fireEvent.click(within(details).getByRole('button', { name: 'Clear selection' }));
    await flush();
    expect(container.querySelector('[data-map-details]')).toBeNull();
    expect(stats).toBeVisible();
    expect(toggle).toHaveAttribute('aria-expanded', String(expanded));
    expect(within(stats).getByText('300')).toBeVisible();
    unmount();
});

it.each(['equalEarth', 'orthographic'] as const)('keeps %s maps near their natural size and place under crowded panels, shrinking at most a fifth', projection => {
    const spec = pipelineMap();
    const geoSets = { countries };
    const scene: Scene = { view: { ...spec.view, projection }, geography: countries,
        models: spec.layers.map(layer => buildLayer(spec, layer, { d: pipelineRows }, {}, geoSets)),
        selection: null, hidden: {}, highlight: null, interactive: true };
    const renderer = new MapRenderer(document.createElementNS('http://www.w3.org/2000/svg', 'svg'), document.createElement('canvas'),
        { onHover: () => {}, onClick: () => {} });
    try {
        const [natural, crowded, covered] = renderer.measureLayouts(scene, 900, 600, [
            [],
            [[16, 12, 884, 60], [630, 70, 884, 270], [16, 300, 350, 570]],
            [[0, 0, 900, 600]],
        ]);
        // Shrunk or slid aside to clear the panels where that shows data, but never by more than a fifth, or far off its place.
        expect(crowded!.scale).toBeLessThanOrEqual(natural!.scale + 1e-6);
        expect(crowded!.scale).toBeGreaterThanOrEqual(natural!.scale * 0.8 - 1e-6);
        expect(crowded!.offset).toBeLessThanOrEqual(natural!.offset + Math.hypot(0.15, 0.15));
        // Under a panel covering everything nothing is gained but keeping big bubbles inside the frame: still within a fifth.
        expect(covered!.scale).toBeLessThanOrEqual(natural!.scale + 1e-6);
        expect(covered!.scale).toBeGreaterThanOrEqual(natural!.scale * 0.8 - 1e-6);
        expect(covered!.offset).toBeCloseTo(natural!.offset);
        expect(covered!.covered).toBe(1);
    } finally {
        renderer.destroy();
    }
});

it('slides or shrinks the map off data a panel would hide, rather than drawing under it', () => {
    const line = Array.from({ length: 21 }, (_, index) => ({ lon: -125 + index * 3, lat: 38 + (index % 3) }));
    const spec = parseMapSpec(JSON.stringify({ view: { projection: 'mercator' }, data: { d: { values: line } },
        layers: [{ id: 'p', type: 'points', data: 'd', lon: 'lon', lat: 'lat' }] })).spec!;
    const scene: Scene = { view: spec.view, geography: null, models: spec.layers.map(layer => buildLayer(spec, layer, { d: line }, {}, {})),
        selection: null, hidden: {}, highlight: null, interactive: true };
    const renderer = new MapRenderer(document.createElementNS('http://www.w3.org/2000/svg', 'svg'), document.createElement('canvas'),
        { onHover: () => {}, onClick: () => {} });
    try {
        // A column over the left fifth: at the natural fit (edge to edge) it would hide about a fifth of the points.
        const [natural, column] = renderer.measureLayouts(scene, 900, 600, [[], [[0, 0, 180, 600]]]);
        expect(column!.covered).toBeLessThan(0.1);
        expect(column!.scale).toBeGreaterThanOrEqual(natural!.scale * 0.8 - 1e-6);
    } finally {
        renderer.destroy();
    }
});

it('shares one colour ramp between layers that split a field by a filter, but not between different ramps', async () => {
    const rows = pipelineRows.map((row, index) => ({ ...row, high: 20 + index * 10 }));
    const layers = (dryDomain: [number, number]) => parseMapSpec(JSON.stringify({ data: { d: { values: rows } }, layers: [
        { id: 'wet', name: 'Wet', type: 'bubbles', data: 'd', lon: 'lon', lat: 'lat', filter: [{ field: 'pipeline', op: '>', value: 0 }],
            color: { field: 'high', type: 'sequential', method: 'continuous', domain: [20, 85] }, size: { field: 'pipeline' } },
        { id: 'dry', name: 'Dry', type: 'points', data: 'd', lon: 'lon', lat: 'lat', filter: [{ field: 'pipeline', op: '==', value: 0 }],
            color: { field: 'high', type: 'sequential', method: 'continuous', domain: dryDomain }, size: { value: 4 } },
    ] })).spec!;
    const same = render(<MapView spec={layers([20, 85])} data={{ d: rows }} geoSets={{ countries }} />);
    await flush();
    let legends = same.container.querySelector('[data-map-legends]') as HTMLElement;
    expect(within(legends).getAllByText('High')).toHaveLength(1);
    expect(within(legends).queryByText(/^(Wet|Dry) · High$/)).toBeNull();
    same.unmount();

    const different = render(<MapView spec={layers([0, 100])} data={{ d: rows }} geoSets={{ countries }} />);
    await flush();
    legends = different.container.querySelector('[data-map-legends]') as HTMLElement;
    expect(within(legends).getByText('Wet · High')).toBeInTheDocument();
    expect(within(legends).getByText('Dry · High')).toBeInTheDocument();
    different.unmount();
});

it('shares matching category legends across layers, including hover, toggling, and still pictures', async () => {
    const spec = pipelineMap();
    const data = { d: pipelineRows, other: pipelineRows };
    const { container, rerender, unmount } = render(<MapView spec={spec} data={data} geoSets={{ countries }} />);
    await flush();
    const legends = container.querySelector('[data-map-legends]') as HTMLElement;
    expect(legends.querySelectorAll('[data-map-legend]')).toHaveLength(2);
    expect(legends.querySelectorAll('[data-map-legend-dense]')).toHaveLength(2);
    expect(legends.querySelector('[data-map-legend-items]')).toHaveStyle({ display: 'flex', flexWrap: 'wrap' });
    expect(within(legends).getByText('Region')).toBeInTheDocument();
    expect(within(legends).getByText('Pipeline')).toBeInTheDocument();
    const radii = (selector: string) => Array.from(container.querySelectorAll(selector), circle => Number(circle.getAttribute('r')));
    expect(Math.max(...radii('[data-map-legend] circle'))).toBeCloseTo(Math.max(...radii('[data-layer="open"] circle.df-map-point')));
    const europe = within(legends).getByRole('button', { name: 'Europe' });
    const marks = (id: string) => Array.from(container.querySelectorAll(`[data-layer="${id}"] circle.df-map-point`));
    const opacity = (mark: Element) => Number(mark.getAttribute('fill-opacity'));
    fireEvent.mouseEnter(europe);
    await flush();
    for (const id of ['zero', 'open']) {
        expect(marks(id)).toHaveLength(2);
        expect(new Set(marks(id).map(opacity)).size).toBe(2);
    }
    fireEvent.mouseLeave(europe);
    await flush();
    for (const id of ['zero', 'open']) expect(new Set(marks(id).map(opacity)).size).toBe(1);
    fireEvent.click(europe);
    await flush();
    expect(europe).toHaveAttribute('aria-pressed', 'false');
    for (const id of ['zero', 'open']) expect(marks(id)).toHaveLength(1);
    fireEvent.click(europe);
    await flush();
    for (const id of ['zero', 'open']) expect(marks(id)).toHaveLength(2);
    rerender(<MapView spec={spec} data={data} geoSets={{ countries }} still legendBelow />);
    await flush();
    expect(container.querySelectorAll('[data-map-strip] [data-map-legend]')).toHaveLength(2);
    unmount();
});

it.each(['palette', 'domain', 'field', 'source', 'title'] as const)('keeps category legends separate for a different %s', async difference => {
    const spec = pipelineMap();
    const layer = spec.layers[1];
    if (difference === 'palette') layer.color = { field: 'region', scheme: 'set1' };
    if (difference === 'domain') layer.color = { field: 'region', domain: ['Europe'] };
    if (difference === 'field') layer.color = { field: 'other', title: 'Region' };
    if (difference === 'source') layer.data = 'other';
    if (difference === 'title') layer.color = { field: 'region', title: 'Different meaning' };
    const { container, unmount } = render(<MapView spec={spec} data={{ d: pipelineRows, other: pipelineRows }} geoSets={{ countries }} />);
    await flush();
    expect(container.querySelectorAll('[data-map-legends] [data-map-legend]')).toHaveLength(3);
    unmount();
});

it('does not merge categorical scales that differ beyond the visible legend entries', async () => {
    const spec = pipelineMap();
    const domain = Array.from({ length: 25 }, (_, index) => `Region ${index}`);
    spec.layers[0].color = { field: 'region', domain };
    spec.layers[1].color = { field: 'region', domain: [...domain.slice(0, 24), 'Different region'] };
    const { container, unmount } = render(<MapView spec={spec} data={{ d: pipelineRows }} geoSets={{ countries }} />);
    await flush();
    expect(container.querySelectorAll('[data-map-legends] [data-map-legend]')).toHaveLength(3);
    unmount();
});

it('shrinks bubbles with a small panel, and edges each in a darker shade of its own colour', async () => {
    const places = [{ iso3: 'FRA', n: 10 }, { iso3: 'BRA', n: 100 }];
    const spec = parseMapSpec(JSON.stringify({ template: 'bubbles', data: { values: places }, encoding: { region: 'iso3', size: 'n' }, properties: { keyType: 'iso3' } })).spec!;
    const largest = async (width: number, height: number) => {
        panelSize = { width, height };
        const { container, unmount } = render(<MapView spec={spec} data={{ main: places }} geoSets={{ countries }} still />);
        await flush();
        const circles = Array.from(container.querySelectorAll('circle.df-map-point'));
        const radius = Math.max(...circles.map(circle => Number(circle.getAttribute('r'))));
        const circle = circles[0];
        const [fill, stroke] = [circle.getAttribute('fill')!, circle.getAttribute('stroke')!];
        unmount();
        return { radius, fill, stroke };
    };
    const full = await largest(1000, 800);
    const thumbnail = await largest(340, 240);
    panelSize = { width: 900, height: 600 };
    expect(full.radius).toBeCloseTo(32, 0);
    expect(thumbnail.radius).toBeLessThan(full.radius / 2);
    expect(full.stroke).not.toBe('#ffffff');
    expect(d3.hcl(full.stroke).h).toBeCloseTo(d3.hcl(full.fill).h, -1);
    expect(d3.lab(full.stroke).l).toBeLessThan(d3.lab(full.fill).l);
});

it('draws Antarctica on a world map when places lie there', async () => {
    const drawsAntarctica = async (finds: { lon: number; lat: number }[]) => {
        const map = parseMapSpec(JSON.stringify({ template: 'points', data: { values: finds }, encoding: { lat: 'lat', lon: 'lon' } })).spec!;
        const { container, unmount } = render(<MapView spec={map} data={{ main: finds }} geoSets={{ countries }} />);
        await flush();
        const ids = Array.from(container.querySelectorAll('.df-map-land path')).map(path => (path as unknown as { __data__?: { properties?: { id?: string } } }).__data__?.properties?.id);
        unmount();
        return ids.includes('ATA');
    };
    expect(await drawsAntarctica([{ lon: 10, lat: 45 }, { lon: 150, lat: -75 }, { lon: -60, lat: -10 }])).toBe(true);
    expect(await drawsAntarctica([{ lon: 10, lat: 45 }, { lon: -60, lat: -10 }])).toBe(false);
});

it('frames bubbles keyed to countries by the countries, not their centres', async () => {
    const places = [{ iso3: 'USA', n: 5 }, { iso3: 'BRA', n: 3 }];
    const map = parseMapSpec(JSON.stringify({ template: 'bubbles', data: { values: places }, encoding: { region: 'iso3', size: 'n' }, properties: { keyType: 'iso3' } })).spec!;
    const { container, unmount } = render(<MapView spec={map} data={{ main: places }} geoSets={{ countries }} />);
    await flush();
    // Alaska's land (west of the USA's centre by far) lies inside the panel.
    const xs = Array.from(container.querySelectorAll('.df-map-land path')).filter(path => (path as unknown as { __data__?: { properties?: { id?: string } } }).__data__?.properties?.id === 'USA')
        .flatMap(path => (path.getAttribute('d')!.match(/-?[\d.]+/g) ?? []).filter((_, index) => index % 2 === 0).map(Number));
    expect(Math.min(...xs)).toBeGreaterThanOrEqual(-1);
    unmount();
});

it('puts a still picture\'s legend in a thin strip under the map, not over it', async () => {
    panelSize = { width: 360, height: 260 };
    const { container, unmount } = render(<MapView spec={map} data={{ d: rows }} geoSets={{ countries }} still legendBelow />);
    await flush();
    const strip = container.querySelector('[data-map-strip]') as HTMLElement;
    expect(strip.querySelector('[data-map-legend]')).not.toBeNull();
    expect(container.querySelector('[data-map-corner]')).toBeNull();
    // Small as the picture is, the legend under it keeps its full size.
    expect(container.querySelector('[data-map-legend-compact]')).toBeNull();
    // The strip sits outside the map's own box.
    expect(container.querySelector('[data-map-view]')!.contains(strip)).toBe(false);
    unmount();
    panelSize = { width: 900, height: 600 };
});

it('folds the legend into a chip on a small interactive map, and keeps a compact one in a small still picture', async () => {
    panelSize = { width: 360, height: 260 };
    const interactive = render(<MapView spec={map} data={{ d: rows }} geoSets={{ countries }} />);
    await flush();
    const toggle = screen.getByRole('button', { name: /Legend/ });
    expect(toggle).toHaveAttribute('aria-expanded', 'false');
    expect(interactive.container.querySelector('[data-map-legend]')).toBeNull();
    fireEvent.click(toggle);
    expect(interactive.container.querySelector('[data-map-legend][data-map-legend-compact]')).not.toBeNull();
    interactive.unmount();
    const still = render(<MapView spec={map} data={{ d: rows }} geoSets={{ countries }} still />);
    await flush();
    expect(screen.queryByRole('button', { name: /Legend/ })).toBeNull();
    expect(still.container.querySelector('[data-map-legend][data-map-legend-compact]')).not.toBeNull();
    still.unmount();
    panelSize = { width: 900, height: 600 };
    const full = render(<MapView spec={map} data={{ d: rows }} geoSets={{ countries }} />);
    await flush();
    expect(full.container.querySelector('[data-map-legend]:not([data-map-legend-compact])')).not.toBeNull();
    full.unmount();
});

it('keeps a set centre and zoom on a flat web map when it redraws', async () => {
    panelSize = { width: 900, height: 600 };
    const places = [{ name: 'Oakland', lon: -122.2, lat: 37.75 }];
    const spec = parseMapSpec(JSON.stringify({ view: { projection: 'mercator', center: [-122.2, 37.75], zoom: 8 },
        data: { p: { values: places } }, layers: [{ id: 'p', type: 'points', data: 'p', lon: 'lon', lat: 'lat' }] })).spec!;
    const { container, rerender, unmount } = render(<MapView spec={spec} data={{ p: places }} geoSets={{ countries }} />);
    await flush();
    rerender(<MapView spec={spec} data={{ p: [...places] }} geoSets={{ countries }} />);
    await flush();
    const point = container.querySelector('circle.df-map-point')!;
    expect(Number(point.getAttribute('cx'))).toBeCloseTo(450, 0);
    expect(Number(point.getAttribute('cy'))).toBeCloseTo(300, 0);
    unmount();
});

it('draws bubbles on a globe as circles on the sphere, clipped at the horizon', async () => {
    const places = [{ name: 'Front', lon: 0, lat: 0, n: 10 }, { name: 'Edge', lon: 85, lat: 0, n: 10 }];
    const globe = parseMapSpec(JSON.stringify({ view: { projection: 'orthographic', rotate: [0, 0, 0] }, data: { p: { values: places } },
        layers: [{ id: 'b', type: 'bubbles', data: 'p', lon: 'lon', lat: 'lat', size: { field: 'n', max: 30 } }] })).spec!;
    const { container } = render(<MapView spec={globe} data={{ p: places }} geoSets={{ countries }} />);
    await flush();
    expect(container.querySelectorAll('circle.df-map-point')).toHaveLength(0);
    const discs = container.querySelectorAll('path.df-map-disc');
    expect(discs).toHaveLength(2);
    // The disc near the horizon is foreshortened: narrower than tall.
    const extent = (element: Element) => {
        const numbers = element.getAttribute('d')!.match(/-?[\d.]+/g)!.map(Number);
        const xs = numbers.filter((_, index) => index % 2 === 0);
        const ys = numbers.filter((_, index) => index % 2 === 1);
        return [Math.max(...xs) - Math.min(...xs), Math.max(...ys) - Math.min(...ys)];
    };
    const [frontWidth, frontHeight] = extent(discs[0]);
    const [edgeWidth, edgeHeight] = extent(discs[1]);
    expect(Math.abs(frontWidth - frontHeight)).toBeLessThan(frontHeight * 0.1);
    expect(edgeWidth).toBeLessThan(edgeHeight * 0.6);
});

it('draws small flows over large ones without casings, and fades lines where they crowd', async () => {
    const flowsOf = (rows: Record<string, unknown>[]) => parseMapSpec(JSON.stringify({ view: {}, data: { f: { values: rows } },
        layers: [{ id: 'f', type: 'flows', data: 'f', from: { lon: 'x0', lat: 'y0' }, to: { lon: 'x1', lat: 'y1' }, size: { field: 'n' }, direction: 'arrow' }] })).spec!;
    const few = [{ x0: 0, y0: 0, x1: 30, y1: 10, n: 4 }, { x0: 0, y0: 0, x1: 30, y1: -10, n: 10 }, { x0: 5, y0: 5, x1: -30, y1: 20, n: 7 }];
    const { container, unmount } = render(<MapView spec={flowsOf(few)} data={{ f: few }} geoSets={{ countries }} />);
    await flush();
    const group = container.querySelector('[data-layer="f"]')!;
    const order = Array.from(group.children).filter(element => element.matches('path.df-map-line, path.df-map-casing'));
    // Lines alone, no casings: widest first.
    expect(order.map(element => element.getAttribute('class'))).toEqual(['df-map-line', 'df-map-line', 'df-map-line']);
    const widths = order.map(element => Number(element.getAttribute('stroke-width')));
    expect(widths).toEqual([...widths].sort((a, b) => b - a));
    expect(Number(order[0].getAttribute('stroke-opacity'))).toBeCloseTo(0.92);
    unmount();

    const many = Array.from({ length: 120 }, (_, index) => ({ x0: index - 60, y0: 0, x1: index - 50, y1: 20, n: index + 1 }));
    const crowded = render(<MapView spec={flowsOf(many)} data={{ f: many }} geoSets={{ countries }} />);
    await flush();
    // Lines fade where they crowd, down to 0.75: 60 flows running the same way fade; the three above did not.
    const bundle = [...Array.from({ length: 60 }, (_, index) => ({ x0: 0, y0: 0, x1: 30 + (index % 6) * 0.3, y1: 10 + Math.floor(index / 6) * 0.3, n: 50 + index })),
        { x0: -100, y0: -40, x1: -60, y1: -30, n: 55, lone: true }];
    const bundled = render(<MapView spec={flowsOf(bundle)} data={{ f: bundle }} geoSets={{ countries }} />);
    await flush();
    const opacities = Array.from(bundled.container.querySelectorAll('path.df-map-line')).map(line => Number(line.getAttribute('stroke-opacity'))).sort((a, b) => a - b);
    expect(opacities[0]).toBeGreaterThanOrEqual(0.75);
    expect(opacities[Math.floor(opacities.length / 2)]).toBeLessThan(0.85);
    // A line running alone in the same map stays nearly opaque: the fade is local, not the map's count.
    expect(opacities[opacities.length - 1]).toBeGreaterThan(0.9);
    bundled.unmount();
    // Its lines also thin: the widest of 120 is narrower than the widest of three.
    const widest = (root: HTMLElement) => Math.max(...Array.from(root.querySelectorAll('path.df-map-line')).map(line => Number(line.getAttribute('stroke-width'))));
    expect(widest(crowded.container)).toBeLessThan(Math.max(...widths));
    crowded.unmount();
});

it('turns a flat world to the Pacific-centred view when that cuts fewer routes, and names the hub', async () => {
    const routes = [['Tokyo', 139.7, 35.7], ['Sydney', 151.2, -33.9], ['Manila', 121, 14.6], ['London', -0.1, 51.5], ['Lima', -77, -12]]
        .map(([name, lon, lat]) => ({ hub: 'Seattle', hx: -122.3, hy: 47.6, name, lon, lat }));
    const spec = parseMapSpec(JSON.stringify({ title: 'Routes', template: 'flows', data: { values: routes },
        encoding: { origin: 'hub', destination: 'name', originLat: 'hy', originLon: 'hx', destinationLat: 'lat', destinationLon: 'lon' },
        properties: { geography: 'world', curve: 'great-circle', direction: 'none' } })).spec!;
    const { container } = render(<MapView spec={spec} data={{ main: routes }} geoSets={{ countries }} />);
    await flush();
    await flush();
    // The map turns to the Pacific-centred view (edge in the Atlantic, near 20°W): the Pacific routes stay
    // whole; the one to London crosses the new edge, as on Datawrapper's Pacific map.
    const pieces = Object.fromEntries(Array.from(container.querySelectorAll('path.df-map-line')).map(line =>
        [(line as unknown as { __data__: { ends: [string, string] } }).__data__.ends[1], (line.getAttribute('d')!.match(/M/g) ?? []).length]));
    expect([pieces.Tokyo, pieces.Sydney, pieces.Manila, pieces.Lima]).toEqual([1, 1, 1, 1]);
    const labels = Array.from(container.querySelectorAll('.df-map-labels text'));
    const hub = labels.find(label => label.textContent === 'Seattle');
    expect(hub?.getAttribute('font-weight')).toBe('650');
    expect(labels.some(label => label.textContent === 'Tokyo')).toBe(true);
});

it('uses World Bank boundaries: areas of non-determined status apart from countries, their borders dotted', async () => {
    const { container } = render(<MapView spec={parseMapSpec(JSON.stringify({ view: { style: 'light' }, data: {}, layers: [] })).spec!} data={{}} geoSets={{ countries }} />);
    await flush();
    // The UN depiction: Taiwan is part of China, Crimea of Ukraine; Jammu and Kashmir and Western Sahara stand apart.
    expect(countries.byId.has('TWN')).toBe(false);
    expect(countries.byId.has('ESH')).toBe(true);
    expect(countries.byId.get('NDLSA-Jammu-and-Kashmir-IND')?.properties.ndlsa).toBe(true);
    expect(countries.byId.has('ATA')).toBe(false);
    const borders = Array.from(container.querySelectorAll('.df-map-borders path'));
    const dotted = borders.filter(path => path.getAttribute('stroke-dasharray'));
    expect(dotted).toHaveLength(1);
    expect(dotted[0].getAttribute('stroke')).toBe('#888888');
    // The basemap is cited along the bottom, linking to the source, with the disclaimer on hover.
    const credit = container.querySelector('[data-map-boundaries]')!;
    expect(credit.textContent).toBe('Map based on World Bank Official Boundaries (CC BY 4.0)');
    expect(credit.querySelector('a')?.getAttribute('href')).toContain('datacatalog.worldbank.org');
    expect(container.querySelector('[data-map-legends] [data-map-boundaries]')).toBeNull();
});

describe('a space\'s own world boundaries (the UN\'s)', () => {
    const square = (x0: number, y0: number, x1: number, y1: number) => ({ type: 'Polygon', coordinates: [[[x0, y0], [x1, y0], [x1, y1], [x0, y1], [x0, y0]]] });
    const area = (id: string, status: string, geometry: object) => ({ type: 'Feature', id, properties: { name: id, status }, geometry });
    const document = {
        areas: { type: 'FeatureCollection', features: [
            area('SDN', 'state', square(20, 10, 30, 20)), area('SSD', 'state', square(20, 0, 30, 10)),
            area('FRA', 'state', square(0, 44, 6, 50)), area('FLK', 'nsgt', square(-61, -52, -58, -51)),
            area('NDLSA-Jammu-and-Kashmir', 'undetermined', square(74, 32, 78, 36)),
        ] },
        lines: {
            coast: { type: 'MultiLineString', coordinates: [[[0, 44], [6, 44], [6, 50]]] },
            border: { type: 'MultiLineString', coordinates: [[[20, 20], [30, 20]]] },
            undetermined: { type: 'MultiLineString', coordinates: [[[20, 10], [30, 10]]] },
            control: { type: 'MultiLineString', coordinates: [[[75, 33], [77, 35]]] },
        },
    };
    const source: WorldBoundaries = {
        data: '/api/spaces/unesco/boundaries', projection: 'eckert4', central_meridian: 11, credit: 'Boundaries: United Nations',
        statement: 'The boundaries shown do not imply endorsement.',
        notes: [
            { text: 'Sudan note.', regions: ['SDN', 'SSD'] }, { text: 'Kashmir note.', regions: ['NDLSA-Jammu-and-Kashmir'] },
            { text: 'Falklands note.', regions: ['FLK'] }, { text: '* Non-Self-Governing Territory', regions: [], status: 'nsgt' },
        ],
    };
    const un = boundarySet(document as never, 'countries', source);
    beforeAll(() => setWorldBoundaries(source));
    afterAll(() => setWorldBoundaries(null));
    const view = (extra: object = {}) => parseMapSpec(JSON.stringify({ view: { style: 'light', ...extra }, data: {}, layers: [] })).spec!;

    it('draws in its projection, with its undetermined boundaries dashed and the Line of Control dotted', async () => {
        expect(viewProjection({})).toBe('eckert4');
        expect(un.byId.get('FLK')?.properties.name).toMatch(/ \*$/);
        expect(un.byId.get('NDLSA-Jammu-and-Kashmir')?.properties.ndlsa).toBe(true);
        const { container } = render(<MapView spec={view()} data={{}} geoSets={{ countries: un }} />);
        await flush();
        const dashes = Array.from(container.querySelectorAll('.df-map-borders path')).map(path => path.getAttribute('stroke-dasharray')).filter(Boolean);
        expect(dashes.sort()).toEqual(['0.5,3', '3,2']);
    });

    it('always shows its statement, and opens the notes about the regions on the map with the source', async () => {
        const spec = { ...view(), source: 'UIS, November 2026 release' };
        const { container } = render(<MapView spec={spec} data={{}} geoSets={{ countries: un }} />);
        await flush();
        expect(container.querySelector('[data-map-boundaries-credit]')).toHaveTextContent('Boundaries: United Nations');
        expect(container.querySelector('[data-map-footer] [data-map-boundaries]')).toHaveTextContent('The boundaries shown do not imply endorsement.');
        expect(screen.getAllByRole('button', { name: /Source \/ notes/ })).toHaveLength(1);
        fireEvent.click(screen.getByRole('button', { name: /Source \/ notes/ }));
        const notes = await screen.findByRole('dialog');
        for (const text of ['UIS, November 2026 release', 'Sudan note.', 'Kashmir note.', 'Falklands note.', '* Non-Self-Governing Territory']) expect(notes).toHaveTextContent(text);
    });

    it('lists only the notes about regions in view', async () => {
        render(<MapView spec={view({ center: [25, 12], zoom: 12 })} data={{}} geoSets={{ countries: un }} />);
        await flush();
        fireEvent.click(screen.getByRole('button', { name: /Source \/ notes/ }));
        const notes = await screen.findByRole('dialog');
        expect(notes).toHaveTextContent('Sudan note.');
        expect(notes).not.toHaveTextContent('Kashmir note.');
    });

    it('keeps the statement and every note in view whole under a still picture', async () => {
        const { container } = render(<MapView spec={view()} data={{}} geoSets={{ countries: un }} still legendBelow />);
        await flush();
        const strip = container.querySelector('[data-map-strip] [data-map-boundaries]')!;
        for (const text of ['Boundaries: United Nations', 'do not imply endorsement', 'Sudan note.', '* Non-Self-Governing Territory']) expect(strip).toHaveTextContent(text);
    });
});

it('colours hexagon counts piled into a few cells by their logarithm, so the rest are not all the palest', async () => {
    // One cell of 2,000 finds among cells of a handful each.
    const finds = [...Array.from({ length: 2000 }, () => ({ lon: 0, lat: -80 })),
        ...Array.from({ length: 30 }, (_, index) => Array.from({ length: 1 + (index % 4) }, () => ({ lon: -150 + 10 * index, lat: 30 }))).flat()];
    const spec = parseMapSpec(JSON.stringify({ view: {}, data: { p: { values: finds } },
        layers: [{ id: 'h', type: 'hexbin', data: 'p', lon: 'lon', lat: 'lat', radius: 8 }] })).spec!;
    const { container, unmount } = render(<MapView spec={spec} data={{ p: finds }} geoSets={{ countries }} />);
    await flush();
    const fills = new Set(Array.from(container.querySelectorAll('[data-layer="h"] path')).map(hex => hex.getAttribute('fill')));
    unmount();
    // A linear scale would draw every small cell in one colour; a log one tells 1 from 2 from 3.
    expect(fills.size).toBeGreaterThan(2);
    expect(container.textContent ?? '').not.toContain('NaN');
});

it('draws boundaries in the detail chosen for the scale of each draw, so a world view never draws a finer level', () => {
    // The "fine" France is a small square: short path data when drawn, long for the real outline.
    const square = { type: 'Polygon', coordinates: [[[1, 45], [1, 47], [3, 47], [3, 45], [1, 45]]] };
    const fine: GeoSet = { ...countries, features: countries.features.map(item => item.properties.id === 'FRA' ? { ...item, geometry: square } as typeof item : item) };
    fine.byId = new Map(fine.features.map(item => [item.properties.id, item]));
    const spec = parseMapSpec(JSON.stringify({ data: { d: { values: [{ country: 'FRA', v: 1 }] } },
        layers: [{ id: 'c', type: 'regions', data: 'd', key: 'country', color: { field: 'v' } }] })).spec!;
    const models = spec.layers.map(layer => buildLayer(spec, layer, { d: [{ country: 'FRA', v: 1 }] }, {}, { countries }));
    const scales: number[] = [];
    const detail = (set: GeoSet, worldWidth: number) => { scales.push(worldWidth); return worldWidth > 10000 ? fine : set; };
    const svg = document.createElementNS('http://www.w3.org/2000/svg', 'svg');
    const renderer = new MapRenderer(svg, document.createElement('canvas'), { onHover: () => {}, onClick: () => {} });
    const france = () => Array.from(svg.querySelectorAll<SVGPathElement>('path.df-map-region'))
        .find(path => (path as unknown as { __data__: { regionId?: string } }).__data__.regionId === 'FRA')!.getAttribute('d')!;
    try {
        renderer.setSize(900, 600);
        const scene = (view: Scene['view']): Scene => ({ view, geography: countries, models, selection: null, hidden: {}, highlight: null, interactive: true, detail });
        // The whole world, then framed on France (its data), then the world again.
        renderer.update(scene({ projection: 'equalEarth', area: 'world' }), false);
        renderer.drawNow();
        expect(Math.max(...scales)).toBeLessThan(10000);
        expect(france().length).toBeGreaterThan(200);
        renderer.update(scene({ projection: 'equalEarth' }), false);
        renderer.drawNow();
        expect(Math.max(...scales)).toBeGreaterThan(10000);
        expect(france().length).toBeLessThan(80);
        renderer.update(scene({ projection: 'equalEarth', area: 'world' }), false);
        renderer.drawNow();
        expect(france().length).toBeGreaterThan(200);
    } finally {
        renderer.destroy();
    }
});

it('leaves geometry wholly outside the drawn box out of a path, keeping what crosses it', () => {
    const view: [number, number, number, number] = [0, 40, 10, 50];
    const inside = [[[1, 41], [1, 42], [2, 42], [2, 41], [1, 41]]];
    const crossing = [[[9, 45], [9, 55], [12, 55], [12, 45], [9, 45]]];
    const outside = [[[100, 0], [100, 1], [101, 1], [101, 0], [100, 0]]];
    const multi = { type: 'MultiPolygon', coordinates: [inside, crossing, outside] };
    expect(cullShape(multi, view)).toEqual({ type: 'MultiPolygon', coordinates: [inside, crossing] });
    const kept = { type: 'Feature', properties: {}, geometry: { type: 'Polygon', coordinates: inside } };
    expect(cullShape(kept, view)).toBe(kept);
    expect(cullShape({ type: 'Polygon', coordinates: outside }, view)).toBeNull();
    expect(cullShape({ type: 'MultiLineString', coordinates: [[[1, 41], [3, 43]], [[100, 0], [101, 1]]] }, view))
        .toEqual({ type: 'MultiLineString', coordinates: [[[1, 41], [3, 43]]] });
});

it('keeps a zoomed-in view when a panel resizes, and refits to the panels once the view is reset', () => {
    const spec = pipelineMap();
    const models = spec.layers.map(layer => buildLayer(spec, layer, { d: pipelineRows }, {}, { countries }));
    const svg = document.createElementNS('http://www.w3.org/2000/svg', 'svg');
    const renderer = new MapRenderer(svg, document.createElement('canvas'), { onHover: () => {}, onClick: () => {} });
    const landPath = () => svg.querySelector('.df-map-land path')!.getAttribute('d');
    try {
        renderer.setSize(900, 600);
        const scene = (obstacles: [number, number, number, number][]): Scene =>
            ({ view: spec.view, geography: countries, models, selection: null, hidden: {}, highlight: null, interactive: true, obstacles });
        renderer.update(scene([[16, 12, 300, 200]]), false);
        renderer.drawNow();
        // A zoom the viewer made (as d3-zoom stores it on the svg), then a legend grows a line.
        const zoomed = d3.zoomIdentity.translate(-450, -300).scale(2);
        (renderer as unknown as { transform: d3.ZoomTransform }).transform = zoomed;
        renderer.update(scene([[16, 12, 300, 200]]), false);
        renderer.drawNow();
        const before = landPath();
        renderer.update(scene([[16, 12, 300, 230]]), false);
        renderer.drawNow();
        expect(landPath()).toBe(before);
    } finally {
        renderer.destroy();
    }
});

it('grows points with the zoom more slowly than the map, and re-bins hexagons twice for each doubling of it', () => {
    const rows = Array.from({ length: 40 }, (_, index) => ({ lon: -100 + (index % 8) * 2, lat: 35 + Math.floor(index / 8) * 2, n: index + 1 }));
    const spec = parseMapSpec(JSON.stringify({ view: { projection: 'mercator' }, data: { d: { values: rows } }, layers: [
        { id: 'h', type: 'hexbin', data: 'd', lon: 'lon', lat: 'lat', radius: 10 },
        { id: 'b', type: 'bubbles', data: 'd', lon: 'lon', lat: 'lat', size: { field: 'n' } },
    ] })).spec!;
    const models = spec.layers.map(layer => buildLayer(spec, layer, { d: rows }, {}, {}));
    const svg = document.createElementNS('http://www.w3.org/2000/svg', 'svg');
    const scales: number[] = [];
    const renderer = new MapRenderer(svg, document.createElement('canvas'), { onHover: () => {}, onClick: () => {}, onMarkScale: factor => scales.push(factor) });
    const scene: Scene = { view: spec.view, geography: null, models, selection: null, hidden: {}, highlight: null, interactive: true };
    // The hexagon's radius, from its first corner (straight up from its middle), and the largest bubble's.
    const hexRadius = () => -Number(svg.querySelector('[data-layer="h"] path')!.getAttribute('d')!.match(/m(-?[\d.]+),(-?[\d.]+)/)![2]) / 0.96;
    const bubble = () => Math.max(...Array.from(svg.querySelectorAll('[data-layer="b"] circle'), circle => Number(circle.getAttribute('r'))));
    const zoomTo = (k: number) => {
        (renderer as unknown as { transform: d3.ZoomTransform }).transform = d3.zoomIdentity.translate(450 * (1 - k), 300 * (1 - k)).scale(k);
        renderer.update(scene, false);
        renderer.drawNow();
    };
    try {
        renderer.setSize(900, 600);
        renderer.update(scene, false);
        renderer.drawNow();
        const hex = hexRadius();
        const size = bubble();
        expect(hex).toBeCloseTo(10, 1);
        // Short of a level: the hexagons grow with the map; at each √2 of zoom they are binned again, back to their radius.
        zoomTo(1.3);
        expect(hexRadius()).toBeCloseTo(13, 1);
        zoomTo(Math.SQRT2);
        expect(hexRadius()).toBeCloseTo(10, 1);
        zoomTo(1.7);
        expect(hexRadius()).toBeCloseTo(17 / Math.SQRT2, 1);
        zoomTo(2);
        expect(hexRadius()).toBeCloseTo(10, 1);
        // Eight times the zoom: bubbles twice as large, and the size legend told.
        zoomTo(8);
        expect(bubble()).toBeCloseTo(size * 2, 1);
        expect(scales.at(-1)).toBe(2);
    } finally {
        renderer.destroy();
    }
});

it('draws a bubble sized by zero as a small hollow ring, and leaves a blank one out', () => {
    const rows = [{ lon: 0, lat: 0, damage: 100 }, { lon: 1, lat: 0, damage: 0 }, { lon: 2, lat: 0, damage: null }];
    const spec = parseMapSpec(JSON.stringify({ view: { projection: 'mercator' }, data: { d: { values: rows } },
        layers: [{ id: 'b', type: 'bubbles', data: 'd', lon: 'lon', lat: 'lat', size: { field: 'damage' } }] })).spec!;
    const models = spec.layers.map(layer => buildLayer(spec, layer, { d: rows }, {}, {}));
    const svg = document.createElementNS('http://www.w3.org/2000/svg', 'svg');
    const renderer = new MapRenderer(svg, document.createElement('canvas'), { onHover: () => {}, onClick: () => {} });
    try {
        renderer.setSize(900, 600);
        renderer.update({ view: spec.view, geography: null, models, selection: null, hidden: {}, highlight: null, interactive: true }, false);
        renderer.drawNow();
        const circles = Array.from(svg.querySelectorAll('[data-layer="b"] circle'));
        const ring = circles.filter(circle => circle.getAttribute('fill') === 'none');
        expect(ring).toHaveLength(1);
        expect(Number(ring[0].getAttribute('r'))).toBeGreaterThan(1);
        expect(ring[0].getAttribute('stroke')).not.toBe('none');
        expect(circles.filter(circle => Number(circle.getAttribute('r')) > 0)).toHaveLength(2);
    } finally {
        renderer.destroy();
    }
});

it('draws a rare category over a common one, so a few Cs among many As still show', () => {
    const rows = [...Array.from({ length: 30 }, (_, index) => ({ lon: index * 0.01, lat: 0, grade: 'A' })), { lon: 0.15, lat: 0, grade: 'C' }];
    const spec = parseMapSpec(JSON.stringify({ view: { projection: 'mercator' }, data: { d: { values: rows } },
        layers: [{ id: 'p', type: 'points', data: 'd', lon: 'lon', lat: 'lat', color: { field: 'grade' } }] })).spec!;
    const models = spec.layers.map(layer => buildLayer(spec, layer, { d: rows }, {}, {}));
    const svg = document.createElementNS('http://www.w3.org/2000/svg', 'svg');
    const renderer = new MapRenderer(svg, document.createElement('canvas'), { onHover: () => {}, onClick: () => {} });
    try {
        renderer.setSize(900, 600);
        renderer.update({ view: spec.view, geography: null, models, selection: null, hidden: {}, highlight: null, interactive: true }, false);
        renderer.drawNow();
        const fills = Array.from(svg.querySelectorAll('[data-layer="p"] circle'), circle => circle.getAttribute('fill'));
        expect(fills).toHaveLength(31);
        expect(fills.at(-1)).toBe(models[0].color.color('C'));
    } finally {
        renderer.destroy();
    }
});

it('points a negative spike down from its place, as tall as a positive one of the same size', async () => {
    panelSize = { width: 900, height: 600 };
    const rows = [{ city: 'Gain', lon: -100, lat: 40, change: 20 }, { city: 'Loss', lon: -80, lat: 35, change: -20 }];
    const spec = parseMapSpec(JSON.stringify({ template: 'spikes', data: { values: rows },
        encoding: { lat: 'lat', lon: 'lon', size: 'change', color: 'change' }, properties: { geography: 'world' } })).spec!;
    const { container, unmount } = render(<MapView spec={spec} data={{ main: rows }} geoSets={{ countries }} />);
    await flush();
    const spikes = Array.from(container.querySelectorAll('path.df-map-spike'), path => {
        const [, baseY, , tipY] = (path.getAttribute('d')!.match(/-?\d+(\.\d+)?/g) ?? []).map(Number);
        return tipY - baseY;
    });
    expect(spikes).toHaveLength(2);
    expect(spikes.filter(rise => rise < 0)).toHaveLength(1);
    expect(spikes.filter(rise => rise > 0)).toHaveLength(1);
    expect(Math.abs(spikes[0])).toBeCloseTo(Math.abs(spikes[1]), 3);
    unmount();
});

it('sizes each control in the row to what it shows', () => {
    const t = (key: string) => key;
    const short = controlWidth({ type: 'select', param: 'p', label: 'Mode', options: [{ value: 'a', label: 'A' }, { value: 'b', label: 'B' }, { value: 'c', label: 'C' }, { value: 'd', label: 'D' }] }, [], [], t);
    const long = controlWidth({ type: 'select', param: 'p', label: 'Mode', options: [{ value: 'a', label: 'A rather long option name' }, { value: 'b', label: 'B' }, { value: 'c', label: 'C' }, { value: 'd', label: 'D' }] }, [], [], t);
    expect(short.preferred).toBeLessThan(long.preferred);
    expect(short.min).toBeLessThanOrEqual(short.preferred);
    // A timeline of a few steps needs a shorter slider than one of many.
    const timeline = (steps: number) => controlWidth({ type: 'slider', field: 'month' }, Array.from({ length: steps }, (_, index) => `m${index}`), [], t, true).preferred;
    expect(timeline(6)).toBeLessThan(timeline(30));
});

it('builds the overflow observer once per panel and follows children as they come and go', async () => {
    const previous = globalThis.ResizeObserver;
    const instances: { observed: Set<Element>; disconnected: boolean; trigger: () => void }[] = [];
    globalThis.ResizeObserver = class {
        observed = new Set<Element>();
        disconnected = false;
        constructor(private callback: ResizeObserverCallback) { instances.push(this); }
        trigger() { this.callback([], this as unknown as ResizeObserver); }
        observe(target: Element) { this.observed.add(target); }
        unobserve(target: Element) { this.observed.delete(target); }
        disconnect() { this.disconnected = true; this.observed.clear(); }
    } as unknown as typeof ResizeObserver;
    let scrollHeight = 100;
    const probeRef: { current: HTMLElement | null } = { current: null };
    const Probe = ({ tick, extra }: { tick: number; extra?: boolean }) => {
        const [overflow, attach] = useRealOverflow(probeRef);
        return <div ref={attach} data-overflow={String(overflow)} data-tick={tick}>
            <span>first</span>{extra && <span>second</span>}
        </div>;
    };
    try {
        const view = render(<Probe tick={0} />);
        const panel = view.container.firstElementChild as HTMLElement;
        Object.defineProperty(panel, 'scrollHeight', { configurable: true, get: () => scrollHeight });
        Object.defineProperty(panel, 'clientHeight', { configurable: true, get: () => 100 });
        // Re-renders alone must not tear the observer down and rebuild it.
        view.rerender(<Probe tick={1} />);
        view.rerender(<Probe tick={2} />);
        expect(instances).toHaveLength(1);
        expect(panel.dataset.overflow).toBe('false');
        expect(instances[0].observed.size).toBe(2);
        expect(probeRef.current).toBe(panel);

        // A resize alone rechecks, with no DOM change at all.
        scrollHeight = 160;
        act(() => instances[0].trigger());
        expect(panel.dataset.overflow).toBe('true');
        scrollHeight = 100;
        act(() => instances[0].trigger());
        expect(panel.dataset.overflow).toBe('false');

        // A child arriving after mount is observed, and the overflow is rechecked.
        scrollHeight = 160;
        view.rerender(<Probe tick={3} extra />);
        await act(async () => { await Promise.resolve(); });
        expect(instances).toHaveLength(1);
        expect(instances[0].observed.size).toBe(3);
        expect(panel.dataset.overflow).toBe('true');

        // A child leaving is unobserved, and the overflow settles back.
        scrollHeight = 100;
        view.rerender(<Probe tick={4} />);
        await act(async () => { await Promise.resolve(); });
        expect(instances[0].observed.size).toBe(2);
        expect(panel.dataset.overflow).toBe('false');

        // The panel moving to a new element (a legend joining the controls, or taking a
        // corner) retires the old observer and builds one for the new node.
        view.rerender(<Probe key="moved" tick={5} />);
        const moved = view.container.firstElementChild as HTMLElement;
        expect(moved).not.toBe(panel);
        expect(instances).toHaveLength(2);
        expect(instances[0].disconnected).toBe(true);
        expect(probeRef.current).toBe(moved);

        view.unmount();
        expect(instances[1].disconnected).toBe(true);
        expect(probeRef.current).toBeNull();
    } finally {
        globalThis.ResizeObserver = previous;
    }
});
