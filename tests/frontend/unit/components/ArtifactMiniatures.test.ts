import React from 'react';
import { configureStore } from '@reduxjs/toolkit';
import { act, render } from '@testing-library/react';
import { Provider } from 'react-redux';
import { describe, expect, it, vi } from 'vitest';
import { dataFormulatorReducer, dfActions } from '../../../../src/app/dfSlice';
import { saveThumbnail, useThumbnailKey } from '../../../../src/app/artifactThumbnails';
import * as workspace from '../../../../src/app/workspaceService';
import { AppMiniature, MiniPage, parseAppLayout } from '../../../../src/components/ArtifactMiniatures';

it.each([true, false])('replaces the report placeholder instead of stacking it above the preview (peek: %s)', peek => {
    const view = render(React.createElement(MiniPage, { peek }));
    const page = view.container.firstElementChild!;
    expect(page.childElementCount).toBeGreaterThan(1);
    view.rerender(React.createElement(MiniPage, { peek, chartSrc: 'chart.png' }));
    expect(page.childElementCount).toBe(1);
    expect(page.firstElementChild).toHaveAttribute('src', 'chart.png');
    expect(getComputedStyle(page.firstElementChild!).objectPosition).toBe('center top');
});

it.each(['dashboard.app.jsx', 'places.map.json'])('upgrades %s in place only for the matching workspace and version', path => {
    const store = configureStore({ reducer: dataFormulatorReducer });
    store.dispatch(dfActions.setActiveWorkspace({ id: 'one', displayName: 'One' }));
    const read = vi.spyOn(workspace, 'readWorkspaceTextFile').mockImplementation(() => new Promise(() => {}));
    const draw = vi.fn();
    const context = vi.spyOn(HTMLCanvasElement.prototype, 'getContext').mockReturnValue({ drawImage: draw } as CanvasRenderingContext2D);
    const encode = vi.spyOn(HTMLCanvasElement.prototype, 'toDataURL').mockReturnValue('data:image/png;base64,AA==');
    let key: string | undefined;
    function Card({ version }: { version: string }) {
        key = useThumbnailKey(path, version);
        return React.createElement(AppMiniature, { path, version });
    }
    const card = (version: string) => React.createElement(Provider, { store, children: React.createElement(Card, { version }) });
    const view = render(card('v1'));
    try {
        const canvas = document.createElement('canvas');
        canvas.width = 1280;
        canvas.height = 800;
        expect(view.container.querySelector('img')).toBeNull();
        act(() => saveThumbnail(key!, canvas));
        expect(draw).toHaveBeenCalledWith(canvas, 0, 0, 1280, 800, 0, 0, 320, 200);
        const preview = getComputedStyle(view.container.querySelector('img')!);
        expect(preview.objectFit).toBe('cover');
        expect(preview.objectPosition).toBe(path.endsWith('.map.json') ? 'center' : 'center top');
        expect(read).toHaveBeenCalledTimes(1);
        view.rerender(card('v2'));
        expect(view.container.querySelector('img')).toBeNull();
        view.rerender(card('v1'));
        expect(view.container.querySelector('img')).toBeTruthy();
        act(() => { store.dispatch(dfActions.setActiveWorkspace({ id: 'two', displayName: 'Two' })); });
        expect(view.container.querySelector('img')).toBeNull();
    } finally {
        view.unmount();
        read.mockRestore();
        context.mockRestore();
        encode.mockRestore();
    }
});

describe('parseAppLayout', () => {
    it('outlines a dashboard: filters, KPIs, then a chart beside a table', () => {
        const code = `<FilterBar><Select label="Region" /><Segmented label="Metric" /></FilterBar>
          <KpiGrid><Kpi label="Total" /><Kpi label="Orders" /></KpiGrid>
          <Grid main><ChartCard>{d => <FlintChart data={d} />}</ChartCard><ChartCard>{d => <DataTable data={d} />}</ChartCard></Grid>`;
        expect(parseAppLayout(code)).toEqual([
            { kind: 'filters', count: 2 },
            { kind: 'kpis', count: 2 },
            { kind: 'cells', cells: ['chart', 'table'], main: true },
        ]);
    });

    it('reads plain HTML apps the same way', () => {
        expect(parseAppLayout('<select></select><canvas></canvas><svg></svg><svg></svg>')).toEqual([
            { kind: 'filters', count: 1 },
            { kind: 'cells', cells: ['chart', 'chart'], main: false },
            { kind: 'cells', cells: ['chart', 'chart'] },
        ]);
    });

    it('returns nothing it does not recognise, so the card falls back to a generic window', () => {
        expect(parseAppLayout('<div>hello</div>')).toEqual([]);
    });
});
