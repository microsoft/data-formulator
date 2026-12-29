// Copyright (c) Microsoft Corporation.
// Licensed under the MIT License.

/**
 * The app's linked selection (design-docs/81): what the reader has chosen, as clauses on fields, each from
 * one source (a filter control, a chart the reader picks on, the app's own code). Views follow every clause
 * but their own: data hooks send the clauses with their queries (the server applies them to the columns each
 * table has), and charts take them in place where that gives the same result (chart.tsx). One app runs per
 * frame, so the selection is module state.
 */

import { useSyncExternalStore } from 'react';

/** A clause's condition: one of a list of values, or within a range (either end may be open). */
export type ClausePart = { in: unknown[] } | { range: [unknown, unknown] };
export interface Clause { source: string; field: string; part: ClausePart }

/** Field → a value, a list, `{in: [...]}`, or `{range: [from, to]}`: what controls and focuses hold. */
export type Where = Record<string, unknown>;

/** The code's own clauses, set through `useSelection`. */
const APP_SOURCE = 'app';

let clauses: readonly Clause[] = [];
const listeners = new Set<() => void>();

const isEmpty = (value: unknown) => value === null || value === undefined || value === ''
    || (Array.isArray(value) && value.length === 0);

/** A field's condition, or null when it narrows nothing (`''`, `null`, `[]`, an open range: "all"). */
export function clausePart(value: unknown): ClausePart | null {
    if (isEmpty(value)) return null;
    if (Array.isArray(value)) return { in: value };
    if (value && typeof value === 'object' && !(value instanceof Date)) {
        const { in: listed, range } = value as { in?: unknown; range?: unknown };
        if (Array.isArray(listed)) return listed.length ? { in: listed } : null;
        if (Array.isArray(range)) {
            const [from, to] = range;
            return isEmpty(from) && isEmpty(to) ? null : { range: [isEmpty(from) ? null : from, isEmpty(to) ? null : to] };
        }
        return null;
    }
    return { in: [value] };
}

const emit = () => listeners.forEach(listener => listener());

/** Replace one source's clauses with what `where` holds (null or empty values remove them). */
export function setSourceClauses(source: string, where: Where | null | undefined) {
    const own: Clause[] = [];
    for (const [field, value] of Object.entries(where ?? {})) {
        const part = clausePart(value);
        if (part) own.push({ source, field, part });
    }
    const before = clauses.filter(clause => clause.source === source);
    if (JSON.stringify(before) === JSON.stringify(own)) return;
    clauses = [...clauses.filter(clause => clause.source !== source), ...own];
    emit();
}

/** Remove the clauses on a field (from every source, or one). */
export function removeField(field: string, source?: string) {
    const next = clauses.filter(clause => clause.field !== field || (source !== undefined && clause.source !== source));
    if (next.length === clauses.length) return;
    clauses = next;
    emit();
}

/** Clear the whole selection. */
export function clearSelection() {
    if (!clauses.length) return;
    clauses = [];
    emit();
}

const subscribe = (listener: () => void) => {
    listeners.add(listener);
    return () => { listeners.delete(listener); };
};
const snapshot = () => clauses;

/** Every clause, re-rendering the caller when the selection changes. */
export function useClauses(): readonly Clause[] {
    return useSyncExternalStore(subscribe, snapshot, snapshot);
}

/** The clauses a view follows: all but those from its own source. */
export const othersThan = (list: readonly Clause[], source?: string) =>
    (source === undefined ? list : list.filter(clause => clause.source !== source));

/** Clauses as query filters (the `filters` vocabulary of `useQuery` and the server). */
export function clauseFilters(list: readonly Clause[]): Record<string, unknown>[] {
    return list.map(({ field, part }) => ('in' in part
        ? { field, op: 'in', values: part.in }
        : { field, op: 'range', ...(part.range[0] !== null ? { min: part.range[0] } : {}), ...(part.range[1] !== null ? { max: part.range[1] } : {}) }));
}

/** Clauses as a `Where` (one condition per field; a field two sources narrow keeps the first). */
export function clausesWhere(list: readonly Clause[]): Where {
    const where: Where = {};
    for (const { field, part } of list) if (!(field in where)) where[field] = part;
    return where;
}

/** One source's value on a field, as it holds it: a list (`in`) or `[from, to]` (`range`); undefined when unset. */
export function sourceValue(list: readonly Clause[], source: string, field: string): unknown[] | [unknown, unknown] | undefined {
    const clause = list.find(item => item.source === source && item.field === field);
    if (!clause) return undefined;
    return 'in' in clause.part ? clause.part.in : clause.part.range;
}

/**
 * The selection in the app's code: `where` (field → condition, as controls hold them), `set(where)` to set
 * the code's own clauses (`set({ region: 'West' })`, `set(null)` to drop them), and `clear()` for all.
 */
export function useSelection(): { where: Where; set: (where: Where | null) => void; clear: () => void } {
    const list = useClauses();
    return {
        where: clausesWhere(list),
        set: where => setSourceClauses(APP_SOURCE, where),
        clear: clearSelection,
    };
}

/** Test hook: start from an empty selection. */
export const resetSelection = () => { clauses = []; emit(); };
