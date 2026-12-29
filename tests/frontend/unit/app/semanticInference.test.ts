import { configureStore } from '@reduxjs/toolkit';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { dataFormulatorReducer, dfActions } from '../../../../src/app/dfSlice';
import { inferFieldSemantics, isInferred, MAX_CONCURRENT_INFERENCES, resumeFieldSemantics } from '../../../../src/app/semanticInference';
// After the slice: the client's own imports reach it, and would give it the unmocked client.
import { ApiRequestError, apiRequest } from '../../../../src/app/apiClient';
import type { DictTable } from '../../../../src/components/ComponentType';

vi.mock('../../../../src/app/apiClient', async importOriginal => ({
    ...await importOriginal<typeof import('../../../../src/app/apiClient')>(),
    apiRequest: vi.fn(),
}));

const makeStore = () => configureStore({
    reducer: dataFormulatorReducer,
    middleware: getDefaultMiddleware => getDefaultMiddleware({ serializableCheck: false, immutableCheck: false }),
});

const table = (id: string, columns: string[] = [id]): DictTable => ({
    kind: 'table', id, displayId: id, names: columns, rows: [], description: '', contentHash: id,
    metadata: Object.fromEntries(columns.map(name => [name, { type: 'integer', semanticType: '', levels: [] }])),
    virtual: { tableId: id, rowCount: 1 },
} as any);

/** Model requests as they were sent, each answered by the test. */
interface Sent { id: string; signal: AbortSignal; answer: (fields?: Record<string, unknown>) => Promise<void>; fail: (retry: boolean) => Promise<void> }
let sent: Sent[];
let day = 0;
const settle = () => vi.advanceTimersByTimeAsync(0);
const ids = () => sent.map(request => request.id);

describe('semantic inference queue', () => {
    let store: ReturnType<typeof makeStore>;

    beforeEach(() => {
        vi.useFakeTimers();
        // A pause outlives a session; each test starts a day later, after any the last one left.
        vi.setSystemTime(Date.UTC(2026, 0, ++day));
        sent = [];
        vi.mocked(apiRequest).mockImplementation((_url, options) => new Promise((resolve, reject) => {
            const { input_data: { name } } = JSON.parse(options!.body as string);
            sent.push({
                id: name, signal: options!.signal as AbortSignal,
                answer: async (fields = {}) => { resolve({ data: { result: [{ fields }] } } as any); await settle(); },
                fail: async retry => { reject(new ApiRequestError({ code: 'LLM_RATE_LIMIT', message: 'busy', retry }, 200)); await settle(); },
            });
        }));
        store = makeStore();
        store.dispatch(dfActions.setActiveWorkspace({ id: 'session', displayName: 'Session' }));
        store.dispatch(dfActions.addModel({ id: 'model', endpoint: 'openai', model: 'gpt-test' } as any));
        store.dispatch(dfActions.selectModel('model'));
    });

    afterEach(async () => {
        // Leaving the session empties the module's queue for the next test.
        store.dispatch(dfActions.resetState());
        store.dispatch(resumeFieldSemantics());
        await settle();
        await vi.advanceTimersByTimeAsync(600_000);
        vi.useRealTimers();
    });

    const add = (...tables: DictTable[]) => tables.forEach(item => store.dispatch(dfActions.addTableToStore(item)));

    it('sends a few requests at a time, the table on screen first', async () => {
        const tables = ['a', 'b', 'c', 'd'].map(id => table(id));
        add(...tables);
        tables.forEach(item => store.dispatch(inferFieldSemantics(item)));
        await settle();
        expect(ids()).toEqual(['a', 'b']);
        expect(MAX_CONCURRENT_INFERENCES).toBe(2);
        store.dispatch(dfActions.setFocused({ type: 'table', tableId: 'd' }));
        await sent[0].answer();
        expect(ids()).toEqual(['a', 'b', 'd']);
    });

    it('waits for the session to open, then asks once per table and once per set of columns', async () => {
        store.dispatch(dfActions.setSessionLoading({ loading: true }));
        const hours = ['h1', 'h2', 'h3'].map(id => table(id, ['customers', 'level']));
        add(...hours);
        store.dispatch(dfActions.applyAuthoredFieldSemantics({ tableId: 'h2', fields: { level: { semanticType: 'Rank' } } }));
        [...hours, hours[0]].forEach(item => store.dispatch(inferFieldSemantics(item, { reuse: true })));
        await settle();
        expect(ids()).toEqual([]);

        store.dispatch(dfActions.setSessionLoading({ loading: false }));
        store.dispatch(resumeFieldSemantics());
        await settle();
        expect(sent).toHaveLength(1);
        await sent[0].answer({ customers: { semantic_type: 'Count', unit: 'homes' }, level: { semantic_type: 'Category', sort_order: ['low', 'high'] } });

        expect(sent).toHaveLength(1);
        const fieldsOf = (id: string) => store.getState().tableSemantics.find(info => info.tableId === id)!;
        const asked = sent[0].id;
        const copied = ['h1', 'h3'].find(id => id !== asked)!;
        // Orders come from a table's values, so they are not copied; what the agent declared stands.
        expect(fieldsOf(copied)).toMatchObject({ inferred: true, fields: { customers: { semanticType: 'Count', unit: 'homes' } } });
        expect(fieldsOf(copied).fields.level.sortOrder).toBeUndefined();
        expect(fieldsOf('h2')).toMatchObject({ inferred: true, fields: { customers: { semanticType: 'Count' }, level: { semanticType: 'Rank' } } });
    });

    it('asks for each table a user loads, even with columns seen before', async () => {
        add(table('jan', ['level']), table('feb', ['level']));
        store.dispatch(inferFieldSemantics(table('jan', ['level'])));
        await settle();
        await sent[0].answer({ level: { semantic_type: 'Category' } });
        store.dispatch(inferFieldSemantics(table('feb', ['level'])));
        await settle();
        expect(ids()).toEqual(['jan', 'feb']);
    });

    it('pauses the queue on a rate limit, waiting longer each time, and warns once when it gives up', async () => {
        add(table('a'), table('b'), table('c'));
        ['a', 'b', 'c'].forEach(id => store.dispatch(inferFieldSemantics(table(id))));
        await settle();
        await sent[0].fail(true);
        await sent[1].fail(true);
        await vi.advanceTimersByTimeAsync(4_900);
        expect(sent).toHaveLength(2);
        await vi.advanceTimersByTimeAsync(200);
        expect(sent).toHaveLength(4);
        await sent[2].fail(true);
        await vi.advanceTimersByTimeAsync(9_900 - 100);
        // The other request is still out; the failed one waits for the longer pause.
        expect(sent).toHaveLength(4);
        await vi.advanceTimersByTimeAsync(300);
        expect(sent).toHaveLength(5);
        for (let index = 3; index < 5; index++) await sent[index].fail(false);
        expect(store.getState().messages.filter(message => message.component === 'semantic type')).toHaveLength(1);
    });

    it('stops when the session is left, and picks up uncovered tables when it is opened', async () => {
        add(table('a'), table('b'), table('c'));
        ['a', 'b', 'c'].forEach(id => store.dispatch(inferFieldSemantics(table(id))));
        await settle();
        await sent[0].answer({ a: { semantic_type: 'Count' } });
        const saved = store.getState();
        store.dispatch(dfActions.resetForNewWorkspace({ id: 'other', displayName: 'Other' }));
        store.dispatch(resumeFieldSemantics());
        await settle();
        expect(sent.slice(1).every(request => request.signal.aborted)).toBe(true);
        const before = sent.length;

        store.dispatch(dfActions.loadState({ ...saved, activeWorkspace: { id: 'session', displayName: 'Session' } }));
        store.dispatch(resumeFieldSemantics());
        await settle();
        // The one on screen (added last) first.
        expect(ids().slice(before)).toEqual(['c', 'b']);
    });

    it('asks again with the latest data when a table changes during its request', async () => {
        add(table('a'));
        store.dispatch(inferFieldSemantics(table('a')));
        await settle();
        store.dispatch(inferFieldSemantics(table('a')));
        await settle();
        expect(sent[0].signal.aborted).toBe(true);
        expect(ids()).toEqual(['a', 'a']);
        await sent[1].answer({ a: { semantic_type: 'Year' } });
        expect(store.getState().tableSemantics[0].fields.a.semanticType).toBe('Year');
        expect(store.getState().messages.some(message => message.component === 'semantic type')).toBe(false);
    });

    it('tells inferred from authored-only semantics in sessions saved before it was recorded', () => {
        const authored = { semanticType: 'Year' };
        expect(isInferred({ tableId: 'a', fields: { year: { ...authored, authored } } })).toBe(false);
        expect(isInferred({ tableId: 'a', fields: { year: { displayName: 'Year' } } })).toBe(false);
        expect(isInferred({ tableId: 'a', fields: { year: { ...authored, authored }, sales: { semanticType: 'Amount' } } })).toBe(true);
    });
});
