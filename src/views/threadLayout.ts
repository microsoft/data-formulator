// DataThread column geometry, at the reference density.
//
// The numbers now live in `src/app/layout.ts` (the reference layout) so the
// thread, the shell budget, and the density scale can't drift apart. This
// module stays as the module-scope, reference-density view that DataThread and
// DataFormulator already import; density-aware call sites should use
// `threadPaneWidthFor` / `fittableThreadColumnsFor` with live tokens instead.
//
// Both the DataThread panel (which renders the thread columns) and
// DataFormulator (which snaps the resizable Allotment pane to whole-column
// widths) must agree on these values, otherwise the pane snap points won't
// line up with the actual rendered columns.

import {
    COLUMN_FIT_TOLERANCE as LAYOUT_COLUMN_FIT_TOLERANCE,
    REFERENCE,
    fittableThreadColumnsFor,
    threadPaneWidthFor,
} from '../app/layout';

/** Visual width of a single thread card / column (px). */
export const CARD_WIDTH = REFERENCE.thread.cardWidth;

/** Horizontal gap between adjacent columns (px). */
export const CARD_GAP = REFERENCE.thread.cardGap;

/** Total horizontal padding inside the thread panel (left + right, px). */
export const PANEL_PADDING = REFERENCE.thread.panelPadding;

/** Max number of columns the thread panel will ever lay out. */
export const MAX_THREAD_COLUMNS = REFERENCE.thread.maxColumns;

/**
 * Sub-pixel slack when counting columns — fractional browser zoom reports
 * widths like 535.6 instead of 536.
 *
 * Fit *headroom* is separate and comes from the pane/strip difference in
 * `src/app/layout.ts`: the pane reserves `PANEL_PADDING` on both sides, but the
 * rendered strip only draws half of it on the left, so a pane resting a few
 * pixels under its snap point still shows all its columns.
 */
export const COLUMN_FIT_TOLERANCE = LAYOUT_COLUMN_FIT_TOLERANCE;

/**
 * Pixel width required to display exactly `n` columns:
 *   n cards + (n-1) gaps + panel padding.
 */
export const threadPaneWidth = (n: number): number => threadPaneWidthFor(n);

/**
 * How many whole columns fit within `containerWidth`, clamped to
 * [1, MAX_THREAD_COLUMNS].  Inverse of `threadPaneWidth`.
 */
export const fittableThreadColumns = (containerWidth: number): number =>
    fittableThreadColumnsFor(containerWidth);

/** About how tall one artifact runs in a thread (its card, chart and the chat around them), in px. */
export const ARTIFACT_LAYOUT_HEIGHT = 300;

/**
 * About how tall a sub-thread runs (px) before the next request starts a new one: some four or five turns. It is
 * fixed, not the column height: breaking a thread into parts is separate from packing parts into columns.
 */
export const THREAD_PART_HEIGHT = 5 * ARTIFACT_LAYOUT_HEIGHT;

/** How many chat entries in a row (between results) make a stretch long: as many as fold into a stack. */
export const CHAT_RUN_MIN_ENTRIES = 6;

/**
 * Where a long thread breaks into sub-threads: the block indices each part starts at.
 *
 * A block is one request and everything it produced (answers, plan, workflow output); its weight is how much
 * room it takes: its height as drawn, or an estimate for one not drawn yet. Blocks wrap like words on a line: a
 * part takes blocks until the next would pass `budget`, a block over the budget gets a part to itself, and none
 * is ever cut. A thread up to a quarter over the budget stays whole. A part starts only where `cuttable` allows
 * (all blocks by default), so a back-and-forth runs on past the budget rather than split mid-conversation.
 * `sealed` are breaks already made: they stay where they are (if still cuttable), and only the blocks after the
 * last of them wrap, so new turns move nothing above.
 */
export const wrapThreadBlocks = (weights: number[], budget: number, sealed: number[] = [],
    cuttable: boolean[] = weights.map(() => true)): number[] => {
    const kept = [...new Set(sealed)].filter(index => index > 0 && index < weights.length && cuttable[index])
        .sort((a, b) => a - b);
    const total = weights.reduce((sum, weight) => sum + weight, 0);
    if (!kept.length && total <= budget * 1.25) return [0];
    const starts = [0, ...kept];
    let current = 0;
    for (let index = starts[starts.length - 1]; index < weights.length; index++) {
        if (current > 0 && current + weights[index] > budget && cuttable[index]) {
            starts.push(index);
            current = 0;
        }
        current += weights[index];
    }
    return starts;
};
