// Copyright (c) Microsoft Corporation.
// Licensed under the MIT License.

/**
 * Packing a map's legends into the room they have, in one of two arrangements: in order, wrapping like words in a
 * line (flex-wrap), or stacked in columns side by side (any grouping of them, each column in their order), so short
 * legends stack beside a tall one. Each list of categories may run in one column (a tall list) up to one row (a line
 * across), column by column. Of the arrangements that show every entry within the room, the most compact wins (the
 * least area, which favours columns of even height; a tall narrow block counts for more than a flat one). When none
 * does, a list shows its first entries and a toggle for the rest (`truncate`), the arrangement hiding the fewest
 * winning; it never scrolls inside the panel.
 */

export interface Extent { width: number; height: number }

export type PackLegend =
    /** A legend of its own shape (a ramp, sizes, a grid). */
    | ({ kind: 'fixed' } & Extent)
    /** A list of entries: its title, each entry's width, the height of a row (with the gap below it), and the width of
     *  the toggle that stands in a cut list's last place. */
    | { kind: 'list'; title: Extent; entries: number[]; rowHeight: number; columnGap: number; toggle: number };

export interface PackRoom extends Extent {
    /** Between legends side by side, and between lines of legends. */
    columnGap: number;
    rowGap: number;
}

export interface LegendPack extends Extent {
    /** Per legend: a list's columns (1 for the rest). */
    columns: number[];
    /** Per legend: how many of a cut list's entries show before its toggle (else none: all show). */
    shown: (number | undefined)[];
    /** Stacked in columns: each column's legends, in order (else none: they wrap in order). */
    stacks?: number[][];
}

/** A cut list keeps at least this many rows (fewer when it has fewer). */
const MIN_ROWS = 3;

/**
 * A list in some number of columns, filled column by column: as wide as its columns (or its title), as tall as its
 * rows. Given fewer rows than it needs, it is cut: its first entries, then its toggle in the last place.
 */
export function listExtent(list: Extract<PackLegend, { kind: 'list' }>, columns: number, rows?: number): Extent & { rows: number; shown?: number } {
    const count = list.entries.length;
    const full = Math.max(1, Math.ceil(count / Math.max(1, columns)));
    const height = Math.min(full, rows ?? full);
    const cut = height * columns < count;
    const shown = cut ? Math.max(0, height * columns - 1) : undefined;
    const slots = cut ? [...list.entries.slice(0, shown), list.toggle] : list.entries;
    let width = 0;
    for (let start = 0; start < slots.length; start += height) {
        width += Math.max(...slots.slice(start, start + height)) + (start ? list.columnGap : 0);
    }
    return { width: Math.max(width, list.title.width), height: list.title.height + (count ? height * list.rowHeight : 0), rows: height, shown };
}

/** Legends wrapped in order at a width: how wide the widest line is, and how tall the lines are together. */
export function shelve(boxes: Extent[], width: number, room: Pick<PackRoom, 'columnGap' | 'rowGap'>): Extent {
    let used = 0;
    let height = 0;
    let line = { width: 0, height: 0, count: 0 };
    const close = () => {
        if (!line.count) return;
        used = Math.max(used, line.width);
        height += line.height + (height ? room.rowGap : 0);
    };
    for (const box of boxes) {
        const next = line.width + (line.count ? room.columnGap : 0) + box.width;
        if (line.count && next > width) { close(); line = { width: box.width, height: box.height, count: 1 }; }
        else line = { width: next, height: Math.max(line.height, box.height), count: line.count + 1 };
    }
    close();
    return { width: used, height };
}

/** Legends stacked in columns side by side: each column as wide as its widest, the panel as tall as its tallest. */
export function stack(boxes: Extent[], stacks: number[][], room: Pick<PackRoom, 'columnGap' | 'rowGap'>): Extent {
    let width = 0;
    let height = 0;
    stacks.forEach((members, index) => {
        width += Math.max(...members.map(member => boxes[member].width)) + (index ? room.columnGap : 0);
        height = Math.max(height, sum(members.map(member => boxes[member].height)) + room.rowGap * (members.length - 1));
    });
    return { width, height };
}

/** Every grouping of legends into columns, each column in their order, the columns by their first legend. */
function groupings(count: number): number[][][] {
    const all: number[][][] = [];
    const place = (index: number, groups: number[][]) => {
        if (index === count) { all.push(groups.map(group => [...group])); return; }
        for (const group of groups) { group.push(index); place(index + 1, groups); group.pop(); }
        groups.push([index]); place(index + 1, groups); groups.pop();
    };
    if (count) place(0, []);
    return all;
}

/** Past this many legends, the groupings (203 of six) are too many to try: they only wrap in order. */
const MAX_STACKED = 6;

/** Taller than wide reads as a column down the map: it counts for up to half as much again as its area. */
const cost = ({ width, height }: Extent) => width * height * (1 + 0.5 * Math.max(0, Math.min(1, height / Math.max(1, width) - 1)));

/** Too many arrangements to try them all: each list keeps fewer column counts (its narrowest and widest kept), the
 *  more so the more groupings there are to try. */
const MAX_TRIALS = 400;

export function packLegends(legends: PackLegend[], room: PackRoom, options: { truncate?: boolean } = {}): LegendPack {
    // Each list's distinct column counts that fit the width (one always).
    const choices = legends.map(legend => {
        if (legend.kind !== 'list' || legend.entries.length < 2) return [1];
        const counts: number[] = [];
        for (let columns = 1; columns <= legend.entries.length; columns++) {
            const rows = Math.ceil(legend.entries.length / columns);
            // Columns that leave the same rows lay out the same: keep the fewest.
            if (Math.ceil(legend.entries.length / rows) !== columns) continue;
            if (columns > 1 && listExtent(legend, columns).width > room.width) break;
            counts.push(columns);
        }
        return counts;
    });
    const stackings = legends.length > 1 && legends.length <= MAX_STACKED ? groupings(legends.length) : [];
    const lists = choices.filter(counts => counts.length > 1).length;
    const budget = Math.max(20, Math.floor(MAX_TRIALS * 20 / Math.max(20, stackings.length)));
    const keep = lists ? Math.max(2, Math.floor(budget ** (1 / lists))) : 1;
    const trimmed = choices.map(counts => counts.length <= keep ? counts
        : Array.from(new Set(Array.from({ length: keep }, (_, index) => counts[Math.round(index * (counts.length - 1) / (keep - 1))]))));

    type Box = Extent & { rows?: number; shown?: number };
    type Trial = { columns: number[]; boxes: Box[]; extent: Extent; overflow: number; hidden: number; cost: number; stacks?: number[][] };
    let best: Trial | null = null;
    const better = (trial: Trial, than: Trial | null) => !than
        || trial.overflow < than.overflow - 0.5
        || (Math.abs(trial.overflow - than.overflow) <= 0.5 && (trial.hidden < than.hidden
            || (trial.hidden === than.hidden && (trial.cost < than.cost - 1
                || (Math.abs(trial.cost - than.cost) <= 1 && sum(trial.columns) < sum(than.columns))))));
    const tryColumns = (columns: number[]) => {
        const full: Box[] = legends.map((legend, index) => legend.kind === 'list' ? listExtent(legend, columns[index]) : legend);
        // Where the lines may break: every run of consecutive legends that fits the width (and the widest legend alone).
        const widths = new Set<number>([Math.min(room.width, Math.max(0, ...full.map(box => box.width)))]);
        for (let start = 0; start < full.length; start++) {
            let run = 0;
            for (let end = start; end < full.length; end++) {
                run += full[end].width + (end > start ? room.columnGap : 0);
                if (run > room.width) break;
                widths.add(run);
            }
        }
        const arrangements: { arrange: (boxes: Box[]) => Extent; stacks?: number[][] }[] = [
            ...[...widths].map(width => ({ arrange: (boxes: Box[]) => shelve(boxes, width, room) })),
            ...stackings.filter(stacks => stack(full, stacks, room).width <= room.width)
                .map(stacks => ({ arrange: (boxes: Box[]) => stack(boxes, stacks, room), stacks })),
        ];
        for (const { arrange, stacks } of arrangements) {
            let boxes = full;
            let extent = arrange(boxes);
            // Too tall: cut the tallest list that can still give rows, by as many as the overflow takes, until it fits.
            while (options.truncate && extent.height > room.height) {
                const index = boxes.reduce((found, box, at) => legends[at].kind === 'list' && (box.rows ?? 0) > MIN_ROWS
                    && (found < 0 || box.height > boxes[found].height) ? at : found, -1);
                const list = legends[index];
                if (list?.kind !== 'list') break;
                const rows = Math.max(MIN_ROWS, boxes[index].rows! - Math.max(1, Math.ceil((extent.height - room.height) / list.rowHeight)));
                boxes = boxes.map((box, at) => at === index ? listExtent(list, columns[at], rows) : box);
                extent = arrange(boxes);
            }
            const hidden = sum(legends.map((legend, at) => legend.kind === 'list' && boxes[at].shown !== undefined ? legend.entries.length - boxes[at].shown! : 0));
            const trial = { columns, boxes, extent, overflow: Math.max(0, extent.height - room.height), hidden, cost: cost(extent), stacks };
            if (better(trial, best)) best = trial;
        }
    };
    const walk = (index: number, columns: number[]) => {
        if (index === legends.length) { tryColumns(columns); return; }
        for (const count of trimmed[index]) walk(index + 1, [...columns, count]);
    };
    walk(0, []);
    const chosen = best as Trial | null;
    if (!chosen) return { width: 0, height: 0, columns: legends.map(() => 1), shown: legends.map(() => undefined) };
    return { ...chosen.extent, columns: chosen.columns, shown: chosen.boxes.map(box => box.shown), ...(chosen.stacks ? { stacks: chosen.stacks } : {}) };
}

const sum = (values: number[]) => values.reduce((total, value) => total + value, 0);
