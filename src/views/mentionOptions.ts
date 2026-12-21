// Ranks the tables offered by the chat box's @ menu: what the user is looking at
// first, then where it came from, then the rest of its thread, then everything else.

import type { DictTable } from '../components/ComponentType';

export type MentionGroup = 'view' | 'lineage' | 'thread' | 'source' | 'derived';

export interface MentionCandidate {
    id: string;
    name: string;
    group: MentionGroup;
    /** Already in the agent's context (in view or mentioned); shown, but not offered again. */
    inContext: boolean;
}

const GROUP_RANK: Record<MentionGroup, number> = { view: 0, lineage: 1, thread: 2, source: 3, derived: 4 };

const sourcesOf = (table: DictTable | undefined): string[] =>
    (table?.derive?.source as string[] | undefined) ?? [];

/** Every table `id` was derived from, nearest first. */
const ancestorsOf = (id: string, byId: Map<string, DictTable>): string[] => {
    const seen: string[] = [];
    const queue = [...sourcesOf(byId.get(id))];
    while (queue.length) {
        const next = queue.shift()!;
        if (seen.includes(next) || next === id) continue;
        seen.push(next);
        queue.push(...sourcesOf(byId.get(next)));
    }
    return seen;
};

export function rankMentionTables(
    tables: DictTable[],
    focusedTableId: string | undefined,
    contextIds: string[],
    query: string,
): MentionCandidate[] {
    const byId = new Map(tables.map(table => [table.id, table]));
    const lineage = focusedTableId ? ancestorsOf(focusedTableId, byId) : [];
    const roots = new Set([focusedTableId, ...lineage].filter((id): id is string =>
        Boolean(id) && sourcesOf(byId.get(id!)).length === 0));
    const order = new Map(tables.map((table, index) => [table.id, index]));

    const groupOf = (table: DictTable): MentionGroup => {
        if (table.id === focusedTableId) return 'view';
        if (lineage.includes(table.id)) return 'lineage';
        if (table.derive && roots.size > 0 && ancestorsOf(table.id, byId).some(id => roots.has(id))) return 'thread';
        return table.derive ? 'derived' : 'source';
    };
    // Lineage nearest first; the thread's newest work first; others in the order they were added.
    const withinGroup = (table: DictTable, group: MentionGroup): number => {
        if (group === 'lineage') return lineage.indexOf(table.id);
        if (group === 'thread') return -(order.get(table.id) ?? 0);
        return order.get(table.id) ?? 0;
    };

    const needle = query.trim().toLowerCase();
    return tables
        .map(table => ({ table, name: table.displayId || table.id }))
        .filter(({ name, table }) => !needle || name.toLowerCase().includes(needle) || table.id.toLowerCase().includes(needle))
        .map(({ table, name }) => {
            const group = groupOf(table);
            return {
                candidate: { id: table.id, name, group, inContext: contextIds.includes(table.id) },
                // A name that starts with what was typed beats one that only contains it.
                key: [needle && !name.toLowerCase().startsWith(needle) ? 1 : 0, GROUP_RANK[group], withinGroup(table, group)],
            };
        })
        .sort((a, b) => a.key[0] - b.key[0] || a.key[1] - b.key[1] || a.key[2] - b.key[2])
        .map(({ candidate }) => candidate);
}
