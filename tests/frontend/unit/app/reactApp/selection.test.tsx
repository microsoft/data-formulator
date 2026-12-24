import React from 'react';
import { act, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { ThemeProvider } from '@mui/material/styles';
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';

import bridgeSource from '../../../../../src/app/htmlApp/dfAppRuntime.js?raw';
import { createDfTheme } from '../../../../../src/app/theme';
import { FlintChart } from '../../../../../src/app/reactApp/runtime/chart';
import { FocusChips, ValueSelect } from '../../../../../src/app/reactApp/runtime/controls';
import { clearQueryCache, useQuery } from '../../../../../src/app/reactApp/runtime/data';
import { resetSelection, useSelection } from '../../../../../src/app/reactApp/runtime/selection';

let format: unknown;
const themed = (node: React.ReactNode) => render(<ThemeProvider theme={createDfTheme('fluent')}>{node}</ThemeProvider>);

/** A bridge whose tables hold `region` and `year`; distinct-value queries answer with regions. */
const installBridge = () => {
    const query = vi.fn(async (_table: string, options: any) => (options.columns?.[0] === 'region' && options.aggregates
        ? { rows: [{ region: 'East', _count: 1 }, { region: 'West', _count: 1 }], totalRowCount: 2 }
        : { rows: [{ region: 'East', year: 2020, revenue: 1 }], totalRowCount: 1 }));
    const sql = vi.fn(async () => ({ rows: [{ state: 'TX', damage: 5 }], totalRowCount: 1, truncated: false, unlinked: ['region'] }));
    (window as any).DF = { ready: Promise.resolve(), manifest: { tables: ['sales'] }, theme: {}, query, sql, format, reportError: vi.fn() };
    return { query, sql };
};

/** The selection a call sent, as field names. */
const selected = (call: any[]) => (call[1]?.selection ?? []).map((clause: any) => clause.field);

beforeAll(() => {
    vi.spyOn(window, 'postMessage').mockImplementation(() => undefined);
    (window as any).__DF_APP_CONFIG__ = { channel: 'test', manifest: { tables: ['sales'] }, theme: {} };
    new Function(bridgeSource)();
    format = (window as any).DF.format;
    vi.restoreAllMocks();
});
beforeEach(() => act(() => resetSelection()));
afterEach(() => { clearQueryCache(); delete (window as any).DF; });

const choose = async (label: string, option: string) => {
    fireEvent.mouseDown(within(screen.getByText(label).parentElement!).getByRole('combobox'));
    fireEvent.click(await screen.findByRole('option', { name: option }));
};

describe('the app selection', () => {
    const Totals = ({ link }: { link?: boolean }) => {
        const result = useQuery('sales', { aggregates: [{ op: 'count' }], ...(link === false ? { link } : {}) });
        return <div>{result.loading ? 'loading' : 'ready'}</div>;
    };

    it('makes a control without value/onChange a source every query follows, but not its own choices', async () => {
        const { query } = installBridge();
        themed(<><ValueSelect table="sales" column="region" label="Region" /><Totals /><Totals link={false} /></>);
        await choose('Region', 'West');
        await waitFor(() => expect(query.mock.calls.some(call => selected(call).includes('region') && !call[1].columns)).toBe(true));
        const sent = query.mock.calls.filter(call => selected(call).includes('region'));
        // The region filter reaches the totals; the control's own distinct-values query and the opted-out one ignore it.
        expect(sent.every(call => !(call[1].columns?.[0] === 'region' && call[1].aggregates))).toBe(true);
        expect(sent[0][1].selection).toEqual([{ field: 'region', op: 'in', values: ['West'] }]);
        expect(screen.getByRole('combobox')).toHaveTextContent('West');
    });

    it('takes clauses on fields a table chart draws in place, and queries the rest', async () => {
        const { query } = installBridge();
        const Set = () => {
            const { set } = useSelection();
            return <button onClick={() => set({ region: 'West', year: { range: [2020, 2021] } })}>pick</button>;
        };
        themed(<><Set /><FlintChart chartType="Bar Chart" table="sales" encodings={{ x: 'region', y: 'revenue' }} /></>);
        fireEvent.click(screen.getByText('pick'));
        await waitFor(() => expect(query.mock.calls.some(call => selected(call).length > 0)).toBe(true));
        const chartCalls = query.mock.calls.filter(call => call[1].columns?.includes('revenue'));
        expect(selected(chartCalls[chartCalls.length - 1])).toEqual(['year']);
    });

    it('runs a chart\'s own SQL with the selection and says which fields it does not follow', async () => {
        const { sql } = installBridge();
        const Set = () => <button onClick={useSelection().set.bind(null, { region: 'West' })}>pick</button>;
        themed(<><Set /><FlintChart chartType="Bar Chart" sql="SELECT state, sum(damage) AS damage FROM storms GROUP BY 1"
            encodings={{ x: 'state', y: 'damage' }} labels={{ region: 'Region' }} /></>);
        fireEvent.click(screen.getByText('pick'));
        await waitFor(() => expect(sql.mock.calls.some((call: any[]) => call[2]?.selection?.[0]?.field === 'region')).toBe(true));
        expect(await screen.findByText('Not filtered by Region')).toBeInTheDocument();
    });

    it('takes a clause on a field its SQL passes through as a Flint update, not a new query', async () => {
        const sql = vi.fn(async () => ({ rows: [{ state: 'TX', damage: 5 }, { state: 'OK', damage: 3 }], totalRowCount: 2,
            truncated: false, filterable: ['state'] }));
        (window as any).DF = { ready: Promise.resolve(), manifest: { tables: ['sales'] }, theme: {}, query: vi.fn(), sql, format, reportError: vi.fn() };
        const Pick = () => {
            const { set } = useSelection();
            return <>
                <button onClick={() => set({ state: 'TX', region: 'West' })}>first</button>
                <button onClick={() => set({ state: 'OK', region: 'West' })}>second</button>
            </>;
        };
        themed(<><Pick /><FlintChart chartType="Bar Chart" sql="SELECT state, sum(damage) AS damage FROM storms GROUP BY 1"
            encodings={{ x: 'state', y: 'damage' }} /></>);
        await waitFor(() => expect(sql).toHaveBeenCalled());
        fireEvent.click(screen.getByText('first'));
        // Once the chart knows `state` is filterable, only `region` goes with its query.
        await waitFor(() => expect(sql.mock.calls.at(-1)?.[2]?.selection?.map((clause: any) => clause.field)).toEqual(['region']));
        const calls = sql.mock.calls.length;
        fireEvent.click(screen.getByText('second'));
        await new Promise(resolve => setTimeout(resolve, 50));
        expect(sql).toHaveBeenCalledTimes(calls);
    });

    it('lists the selection as chips that remove a field or clear it all, and drops a control\'s clause when it goes', async () => {
        installBridge();
        const Set = () => <button onClick={useSelection().set.bind(null, { region: 'West', year: 2020 })}>pick</button>;
        const { rerender } = themed(<><Set /><FocusChips /></>);
        fireEvent.click(screen.getByText('pick'));
        expect(await screen.findByText(/region: West/)).toBeInTheDocument();
        fireEvent.click(screen.getByText('Clear all'));
        expect(screen.queryByText(/region: West/)).toBeNull();

        rerender(<ThemeProvider theme={createDfTheme('fluent')}><ValueSelect table="sales" column="region" label="Region" /><FocusChips /></ThemeProvider>);
        await choose('Region', 'East');
        expect(await screen.findByText(/region: East/)).toBeInTheDocument();
        rerender(<ThemeProvider theme={createDfTheme('fluent')}><FocusChips /></ThemeProvider>);
        await waitFor(() => expect(screen.queryByText(/region: East/)).toBeNull());
    });
});
