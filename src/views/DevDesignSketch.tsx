// Copyright (c) Microsoft Corporation.
// Licensed under the MIT License.

/**
 * Small hand-drawn sketches for the /dev/design layer titles, in Flint's design-page style (flint-chart
 * site/src/talk/sketch.ts): tapered brush strokes with a gentle wobble and watercolour washes, drawn on a
 * 240 x 180 board and scaled to the box. The brush outline is a small stand-in for perfect-freehand.
 */

import React, { useEffect, useRef } from 'react';

type Ctx = CanvasRenderingContext2D;
type Pt = [number, number];
export type LayerSketchKind = 'connector' | 'discovery' | 'harness' | 'interaction' | 'spec' | 'workflow' | 'memory'
    | 'scatteredData' | 'missingData' | 'lostThread';

const C = {
    card: '#ffffff',
    ink: '#1f2a33',
    ink2: '#52606b',
    soft: '#9aa3a8',
    amber: '#f4b41a',
    red: '#e4572e',
    blue: '#2f6db5',
    teal: '#2a9d8f',
};

const BW = 240;
const BH = 180;
/** Strokes a little heavier than the video's, so they read at icon size. */
const T = 1.45;

const lerp = (a: number, b: number, k: number) => a + (b - a) * k;

function hash(...xs: number[]): number {
    let h = 2166136261;
    for (const x of xs) {
        h ^= Math.floor(x * 1000); h = Math.imul(h, 16777619);
        h ^= h >>> 13; h = Math.imul(h, 0x5bd1e995);
    }
    return ((h >>> 0) % 1000003) / 1000003;
}

function rng(seed: number): () => number {
    let a = Math.floor(seed * 4294967296) >>> 0;
    return () => {
        a |= 0; a = (a + 0x6d2b79f5) | 0;
        let t = Math.imul(a ^ (a >>> 15), 1 | a);
        t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
        return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
    };
}

function resample(pts: Pt[], step: number): Pt[] {
    const out: Pt[] = [pts[0]];
    for (let i = 1; i < pts.length; i++) {
        const [x0, y0] = pts[i - 1], [x1, y1] = pts[i];
        const n = Math.max(1, Math.ceil(Math.hypot(x1 - x0, y1 - y0) / step));
        for (let k = 1; k <= n; k++) out.push([x0 + (x1 - x0) * k / n, y0 + (y1 - y0) * k / n]);
    }
    return out;
}

function wobbleOffsets(seed: number, n: number, amp: number): Pt[] {
    const r = rng(hash(seed));
    const f1 = 0.05 + r() * 0.08, f2 = 0.17 + r() * 0.15, p1 = r() * 6.28, p2 = r() * 6.28;
    return Array.from({ length: n }, (_, i) => [
        amp * (Math.sin(i * f1 + p1) * 0.7 + Math.sin(i * f2 + p2) * 0.3),
        amp * (Math.cos(i * f1 * 1.3 + p2) * 0.7 + Math.cos(i * f2 * 0.8 + p1) * 0.3),
    ] as Pt);
}

interface StrokeOptions { w?: number; color?: string; seed?: number; alpha?: number; wobble?: number; bend?: number; head?: number }

/** A brush stroke along `pts`: tapered at both ends, a little thicker in the middle, slightly wobbly. */
function stroke(ctx: Ctx, pts: Pt[], o: StrokeOptions = {}): void {
    const { w = 4, color = C.ink, seed = 0, alpha = 1, wobble = 1.1 } = o;
    if (pts.length < 2) return;
    const dense = resample(pts, 4);
    const off = wobbleOffsets(seed, dense.length, wobble);
    const path = dense.map(([x, y], i) => [x + off[i][0], y + off[i][1]] as Pt);
    const lengths = [0];
    for (let i = 1; i < path.length; i++) lengths.push(lengths[i - 1] + Math.hypot(path[i][0] - path[i - 1][0], path[i][1] - path[i - 1][1]));
    const total = lengths[lengths.length - 1] || 1;
    const startTaper = Math.min(w * 2.5, total * 0.4), endTaper = Math.min(w * 2, total * 0.4);
    const pressure = rng(hash(seed, 7));
    let p = 0.85;
    const left: Pt[] = [], right: Pt[] = [];
    path.forEach(([x, y], i) => {
        const [ax, ay] = path[Math.max(0, i - 1)], [bx, by] = path[Math.min(path.length - 1, i + 1)];
        const len = Math.hypot(bx - ax, by - ay) || 1;
        const nx = -(by - ay) / len, ny = (bx - ax) / len;
        p = lerp(p, 0.75 + pressure() * 0.35, 0.15);
        const s = lengths[i];
        const taper = Math.min(1, s / startTaper, (total - s) / endTaper);
        const half = (w / 2) * p * (0.25 + 0.75 * Math.sqrt(Math.max(0, taper)));
        left.push([x + nx * half, y + ny * half]);
        right.push([x - nx * half, y - ny * half]);
    });
    const outline = [...left, ...right.reverse()];
    ctx.save(); ctx.globalAlpha *= alpha; ctx.fillStyle = color; ctx.beginPath();
    ctx.moveTo(outline[0][0], outline[0][1]);
    for (let i = 1; i < outline.length; i++) {
        const [x0, y0] = outline[i - 1], [x1, y1] = outline[i];
        ctx.quadraticCurveTo(x0, y0, (x0 + x1) / 2, (y0 + y1) / 2);
    }
    ctx.closePath(); ctx.fill(); ctx.restore();
}

function line(ctx: Ctx, x1: number, y1: number, x2: number, y2: number, o: StrokeOptions = {}): Pt[] {
    const bend = o.bend ?? 0;
    const nx = -(y2 - y1), ny = x2 - x1, nl = Math.hypot(nx, ny) || 1;
    const pts: Pt[] = [];
    for (let i = 0; i <= 12; i++) {
        const k = i / 12, b = Math.sin(k * Math.PI) * bend;
        pts.push([lerp(x1, x2, k) + nx / nl * b, lerp(y1, y2, k) + ny / nl * b]);
    }
    stroke(ctx, pts, o);
    return pts;
}

function arrow(ctx: Ctx, x1: number, y1: number, x2: number, y2: number, o: StrokeOptions = {}): void {
    const pts = line(ctx, x1, y1, x2, y2, o);
    const [ax, ay] = pts[pts.length - 1], [bx, by] = pts[pts.length - 3];
    const angle = Math.atan2(ay - by, ax - bx), size = o.head ?? 16;
    for (const s of [-1, 1]) {
        const a = angle + Math.PI + s * 0.5;
        line(ctx, ax, ay, ax + Math.cos(a) * size, ay + Math.sin(a) * size, { ...o, seed: (o.seed || 0) + s * 7, bend: 0 });
    }
}

/** Sketchy rectangle: four slightly overshooting strokes. */
function rect(ctx: Ctx, x: number, y: number, w: number, h: number, o: StrokeOptions & { overshoot?: number } = {}): void {
    const os = o.overshoot ?? 6, seed = o.seed || 0;
    const sides: [number, number, number, number][] = [
        [x - os, y, x + w + os * 0.5, y], [x + w, y - os, x + w, y + h + os * 0.6],
        [x + w + os, y + h, x - os * 0.5, y + h], [x, y + h + os * 0.6, x, y - os],
    ];
    sides.forEach((side, i) => line(ctx, ...side, { ...o, seed: seed + i * 13, bend: (hash(seed, i) - 0.5) * 3 }));
}

function ellipse(ctx: Ctx, cx: number, cy: number, rx: number, ry: number, o: StrokeOptions & { from?: number; sweep?: number } = {}): void {
    const seed = o.seed || 0, from = o.from ?? -2.2, sweep = o.sweep ?? Math.PI * 2 * 1.06;
    const pts: Pt[] = [];
    for (let i = 0; i <= 48; i++) {
        const a = from + (i / 48) * sweep, k = 1 + (hash(seed, i % 48) - 0.5) * 0.04;
        pts.push([cx + Math.cos(a) * rx * k, cy + Math.sin(a) * ry * k]);
    }
    stroke(ctx, pts, o);
}

/** Watercolour wash: two layered, jittered fills. */
function wash(ctx: Ctx, pts: Pt[], color: string, o: { alpha?: number; seed?: number; amp?: number } = {}): void {
    const { alpha = 0.5, seed = 0, amp = 2.2 } = o;
    ctx.save();
    for (let k = 0; k < 2; k++) {
        const dense = resample([...pts, pts[0]], 14);
        const off = wobbleOffsets(seed + k * 31, dense.length, amp);
        ctx.globalAlpha = alpha * 0.62; ctx.fillStyle = color; ctx.beginPath();
        dense.forEach(([x, y], i) => (i ? ctx.lineTo(x + off[i][0], y + off[i][1]) : ctx.moveTo(x + off[i][0], y + off[i][1])));
        ctx.closePath(); ctx.fill();
    }
    ctx.restore();
}

function washRect(ctx: Ctx, x: number, y: number, w: number, h: number, color: string, o: { alpha?: number; seed?: number; amp?: number } = {}): void {
    wash(ctx, [[x, y], [x + w, y], [x + w, y + h], [x, y + h]], color, o);
}

function dot(ctx: Ctx, x: number, y: number, r: number, color: string, o: { alpha?: number; seed?: number } = {}): void {
    const pts: Pt[] = Array.from({ length: 10 }, (_, i) => [x + Math.cos(i / 10 * Math.PI * 2) * r, y + Math.sin(i / 10 * Math.PI * 2) * r]);
    wash(ctx, pts, color, { amp: Math.min(1.2, r * 0.15), alpha: o.alpha ?? 0.9, seed: o.seed || 0 });
}

/** A card: a soft wash with a sketched outline. */
function card(ctx: Ctx, x: number, y: number, w: number, h: number, seed: number): void {
    washRect(ctx, x, y, w, h, C.card, { alpha: 0.95, seed: seed + 5, amp: 1.5 });
    rect(ctx, x, y, w, h, { w: 2.6 * T, seed, overshoot: 3 });
}

// ---------------------------------------------------------------- the four layers

/** Three databases wired into one protocol bar, which hands data on to the agent. */
function connector(ctx: Ctx) {
    const cylinder = (cx: number, top: number, color: string, seed: number) => {
        const rw = 24, rh = 7, h = 26;
        washRect(ctx, cx - rw, top, rw * 2, h, color, { alpha: 0.6, seed });
        line(ctx, cx - rw, top, cx - rw, top + h, { w: 2.6 * T, seed: seed + 1 });
        line(ctx, cx + rw, top, cx + rw, top + h, { w: 2.6 * T, seed: seed + 2 });
        ellipse(ctx, cx, top, rw, rh, { w: 2.4 * T, seed: seed + 3 });
        ellipse(ctx, cx, top + h, rw, rh, { w: 2.4 * T, seed: seed + 4, from: 0, sweep: Math.PI });
    };
    [[22, C.blue], [74, C.teal], [126, C.amber]].forEach(([top, color], i) => {
        cylinder(46, top as number, color as string, 10 + i * 10);
        line(ctx, 74, (top as number) + 14, 136, 90, { w: 2.2 * T, color: C.ink2, seed: 50 + i, bend: (i - 1) * -6 });
    });
    washRect(ctx, 138, 36, 22, 108, C.blue, { alpha: 0.25, seed: 60 });
    rect(ctx, 138, 36, 22, 108, { w: 3 * T, seed: 61, overshoot: 3 });
    arrow(ctx, 172, 90, 222, 90, { w: 3 * T, seed: 70, head: 12, color: C.ink2 });
}

/** A browser and a terminal, with a magnifier finding something new; a spark for tools still to come. */
function discovery(ctx: Ctx) {
    card(ctx, 14, 30, 120, 96, 100);
    line(ctx, 14, 52, 134, 52, { w: 2 * T, seed: 110 });
    [0, 1, 2].forEach(i => dot(ctx, 26 + i * 11, 41, 3.2, C.soft, { seed: 120 + i }));
    [[28, 70, 60], [28, 88, 84], [28, 106, 44]].forEach(([x, y, w], i) => line(ctx, x, y, x + w, y, { w: 2.2 * T, color: C.soft, seed: 130 + i }));
    washRect(ctx, 70, 112, 82, 52, C.ink, { alpha: 0.82, seed: 140 });
    rect(ctx, 70, 112, 82, 52, { w: 2.4 * T, seed: 141, overshoot: 2 });
    line(ctx, 82, 128, 92, 136, { w: 2.4 * T, color: '#ffffff', seed: 142 });
    line(ctx, 92, 136, 82, 144, { w: 2.4 * T, color: '#ffffff', seed: 143 });
    line(ctx, 98, 146, 116, 146, { w: 2.4 * T, color: '#ffffff', seed: 144 });
    dot(ctx, 176, 74, 26, C.amber, { alpha: 0.45, seed: 150 });
    ellipse(ctx, 176, 74, 30, 30, { w: 3.6 * T, seed: 151 });
    line(ctx, 198, 96, 226, 126, { w: 6 * T, seed: 152 });
    line(ctx, 216, 18, 216, 42, { w: 2.8 * T, color: C.amber, seed: 160 });
    line(ctx, 204, 30, 228, 30, { w: 2.8 * T, color: C.amber, seed: 161 });
}

/** Notebook cells run step by step, ending in a chart. */
function harness(ctx: Ctx) {
    [[28, [44, 24]], [72, [30, 50]], [116, [52, 20]]].forEach(([y, widths], i) => {
        card(ctx, 14, y as number, 108, 34, 200 + i * 10);
        dot(ctx, 28, (y as number) + 17, 4, i === 2 ? C.blue : C.soft, { seed: 230 + i });
        let x = 40;
        (widths as number[]).forEach((w, k) => {
            line(ctx, x, (y as number) + 17, x + w, (y as number) + 17, { w: 2.2 * T, color: k === 1 ? C.blue : C.soft, seed: 240 + i * 3 + k });
            x += w + 8;
        });
    });
    arrow(ctx, 130, 90, 156, 90, { w: 3 * T, seed: 260, head: 11, color: C.ink2 });
    card(ctx, 164, 36, 64, 108, 270);
    [[0, 36, C.blue], [18, 62, C.teal], [36, 48, C.amber]].forEach(([dx, h, color], i) => {
        washRect(ctx, 174 + (dx as number), 132 - (h as number), 13, h as number, color as string, { alpha: 0.8, seed: 280 + i });
    });
    line(ctx, 170, 132, 222, 132, { w: 2.4 * T, seed: 290 });
}

/** A data thread branching into a chart the user can reach in and change. */
function interaction(ctx: Ctx) {
    line(ctx, 34, 20, 34, 162, { w: 2.4 * T, color: C.ink2, seed: 300 });
    [[34, C.blue], [74, C.amber], [116, C.teal], [152, C.soft]].forEach(([y, color], i) => dot(ctx, 34, y as number, 7, color as string, { seed: 310 + i }));
    stroke(ctx, [[40, 74], [58, 74], [72, 70], [86, 66]], { w: 2.2 * T, color: C.ink2, seed: 320 });
    card(ctx, 90, 30, 132, 104, 330);
    stroke(ctx, [[102, 112], [126, 88], [148, 98], [172, 62], [204, 74]], { w: 3.2 * T, color: C.red, seed: 340 });
    line(ctx, 100, 122, 214, 122, { w: 2.2 * T, seed: 341 });
    const pointer: Pt[] = [[176, 108], [176, 150], [186, 140], [194, 158], [202, 154], [194, 137], [208, 136]];
    wash(ctx, pointer, C.card, { alpha: 1, seed: 350, amp: 0.6 });
    stroke(ctx, [...pointer, pointer[0]], { w: 2.4 * T, seed: 351, wobble: 0.5 });
}

// ---------------------------------------------------------------- the research behind Data Formulator

/** A short spec in braces becomes a chart: Flint's language. */
function spec(ctx: Ctx) {
    card(ctx, 14, 34, 92, 112, 600);
    stroke(ctx, [[34, 48], [26, 52], [28, 86], [21, 90], [28, 94], [26, 128], [34, 132]], { w: 2.4 * T, color: C.ink2, seed: 601, wobble: 0.6 });
    [[42, 64, 44], [42, 82, 32], [42, 100, 48], [42, 118, 26]].forEach(([x, y, w], i) =>
        line(ctx, x, y, x + w, y, { w: 2.2 * T, color: i === 1 ? C.red : C.soft, seed: 610 + i }));
    arrow(ctx, 114, 90, 142, 90, { w: 3 * T, seed: 620, head: 11, color: C.ink2 });
    card(ctx, 150, 34, 78, 112, 630);
    const points: Pt[] = [[162, 122], [178, 98], [194, 106], [208, 70], [218, 58]];
    stroke(ctx, points, { w: 3 * T, color: C.red, seed: 640 });
    points.slice(0, 4).forEach(([x, y], i) => dot(ctx, x, y, 3.6, C.red, { seed: 650 + i }));
    line(ctx, 158, 134, 222, 134, { w: 2.2 * T, seed: 660 });
}

/** Steps, each checked, and a loop back for the next run: a reusable workflow. */
function workflow(ctx: Ctx) {
    [14, 90, 166].forEach((x, i) => {
        card(ctx, x, 62, 60, 44, 700 + i * 10);
        line(ctx, x + 12, 78, x + 46, 78, { w: 2.2 * T, color: C.soft, seed: 703 + i * 10 });
        line(ctx, x + 12, 92, x + 34, 92, { w: 2.2 * T, color: C.soft, seed: 704 + i * 10 });
        stroke(ctx, [[x + 18, 38], [x + 27, 48], [x + 44, 26]], { w: 3.2 * T, color: C.teal, seed: 706 + i * 10, wobble: 0.6 });
        if (i < 2) line(ctx, x + 62, 84, x + 76, 84, { w: 2.6 * T, color: C.ink2, seed: 708 + i * 10 });
    });
    arrow(ctx, 196, 116, 44, 116, { w: 2.8 * T, seed: 740, head: 11, color: C.teal, bend: -34 });
}

/** Facts and skills as a small graph, one of them recalled: an agent's memory. */
function memory(ctx: Ctx) {
    const nodes: Pt[] = [[44, 52], [112, 30], [190, 52], [74, 116], [146, 104], [208, 138], [30, 150]];
    [[0, 1], [1, 2], [0, 3], [1, 4], [3, 4], [2, 4], [4, 5], [3, 6]].forEach(([a, b], i) =>
        line(ctx, nodes[a][0], nodes[a][1], nodes[b][0], nodes[b][1], { w: 2 * T, color: C.soft, seed: 800 + i }));
    nodes.forEach(([x, y], i) => {
        const recalled = i === 4, r = recalled ? 15 : 10;
        dot(ctx, x, y, r, recalled ? C.amber : C.card, { seed: 820 + i, alpha: recalled ? 0.75 : 1 });
        ellipse(ctx, x, y, r, r, { w: 2.4 * T, seed: 830 + i });
    });
    line(ctx, 172, 76, 172, 94, { w: 2.6 * T, color: C.amber, seed: 850 });
    line(ctx, 163, 85, 181, 85, { w: 2.6 * T, color: C.amber, seed: 851 });
}

// ---------------------------------------------------------------- the challenges (messy on purpose)

/** A hand-drawn question mark centred at (x, y), `s` tall. */
function qmark(ctx: Ctx, x: number, y: number, s: number, color = C.red, seed = 0) {
    stroke(ctx, [[x - s * 0.32, y - s * 0.28], [x - s * 0.22, y - s * 0.46], [x, y - s * 0.52], [x + s * 0.24, y - s * 0.44],
        [x + s * 0.28, y - s * 0.24], [x + s * 0.08, y - s * 0.06], [x, y + s * 0.1]], { w: 3.2 * T, color, seed, wobble: 0.5 });
    dot(ctx, x, y + s * 0.34, 3.4, color, { seed: seed + 1 });
}

function cylinder(ctx: Ctx, cx: number, top: number, rw: number, h: number, color: string, seed: number) {
    const rh = rw * 0.3;
    washRect(ctx, cx - rw, top, rw * 2, h, color, { alpha: 0.6, seed });
    line(ctx, cx - rw, top, cx - rw, top + h, { w: 2.4 * T, seed: seed + 1 });
    line(ctx, cx + rw, top, cx + rw, top + h, { w: 2.4 * T, seed: seed + 2 });
    ellipse(ctx, cx, top, rw, rh, { w: 2.2 * T, seed: seed + 3 });
    ellipse(ctx, cx, top + h, rw, rh, { w: 2.2 * T, seed: seed + 4, from: 0, sweep: Math.PI });
}

/** A dashed box: something that should be there and is not. */
function dashedRect(ctx: Ctx, x: number, y: number, w: number, h: number, seed: number) {
    const sides: [number, number, number, number][] = [[x, y, x + w, y], [x + w, y, x + w, y + h], [x + w, y + h, x, y + h], [x, y + h, x, y]];
    sides.forEach(([x1, y1, x2, y2], k) => {
        const n = Math.max(2, Math.round(Math.hypot(x2 - x1, y2 - y1) / 14));
        for (let i = 0; i < n; i += 1) {
            const a = i / n, b = (i + 0.55) / n;
            line(ctx, lerp(x1, x2, a), lerp(y1, y2, a), lerp(x1, x2, b), lerp(y1, y2, b), { w: 2 * T, color: C.soft, seed: seed + k * 20 + i });
        }
    });
}

function lock(ctx: Ctx, x: number, y: number, seed: number) {
    washRect(ctx, x - 9, y, 18, 14, C.ink2, { alpha: 0.85, seed });
    ellipse(ctx, x, y, 6, 8, { w: 2.4 * T, seed: seed + 1, from: Math.PI, sweep: Math.PI });
}

/** Sources of every kind and size, wired to the agent in a tangle: data lives everywhere. */
function scatteredData(ctx: Ctx) {
    const agent: Pt = [128, 96];
    // tangled wires first, so the sources sit on top
    ([[[40, 46], 40], [[46, 146], -50], [[112, 26], 30], [[196, 70], -36], [[196, 150], 44], [[30, 100], -30]] as [Pt, number][])
        .forEach(([[x, y], bend], i) => line(ctx, x, y, agent[0], agent[1], { w: 1.8 * T, color: C.soft, seed: 900 + i, bend }));
    cylinder(ctx, 40, 32, 14, 22, C.blue, 910);
    cylinder(ctx, 46, 138, 11, 14, C.teal, 920);
    cylinder(ctx, 200, 58, 30, 96, C.amber, 930); // one far too large to load
    // a file, a spreadsheet, a cloud
    card(ctx, 98, 12, 26, 32, 940);
    [20, 27, 34].forEach((y, i) => line(ctx, 104, y, 118, y, { w: 1.6 * T, color: C.soft, seed: 945 + i }));
    card(ctx, 12, 86, 38, 30, 950);
    [96, 106].forEach((y, i) => line(ctx, 12, y, 50, y, { w: 1.4 * T, color: C.soft, seed: 955 + i }));
    line(ctx, 30, 86, 30, 116, { w: 1.4 * T, color: C.soft, seed: 958 });
    ellipse(ctx, 132, 160, 18, 10, { w: 2.2 * T, seed: 960 });
    ellipse(ctx, 148, 154, 12, 9, { w: 2.2 * T, seed: 961 });
    line(ctx, 132, 159, 132, 140, { w: 1.6 * T, color: C.soft, seed: 962 });
    dot(ctx, agent[0], agent[1], 11, C.card, { seed: 970 });
    ellipse(ctx, agent[0], agent[1], 11, 11, { w: 2.6 * T, seed: 971 });
    qmark(ctx, agent[0] + 2, agent[1] - 30, 26, C.red, 980);
}

/** Locked sources, a table that is not there, and a search that comes back empty: data is not ready. */
function missingData(ctx: Ctx) {
    card(ctx, 14, 22, 58, 40, 1000);
    lock(ctx, 43, 38, 1005);
    card(ctx, 14, 112, 58, 40, 1010);
    lock(ctx, 43, 128, 1015);
    dashedRect(ctx, 92, 22, 62, 46, 1020);
    dashedRect(ctx, 92, 104, 62, 46, 1030);
    qmark(ctx, 123, 133, 26, C.soft, 1040);
    // a magnifier that found nothing
    ellipse(ctx, 192, 70, 24, 24, { w: 3.4 * T, seed: 1050 });
    line(ctx, 209, 87, 230, 110, { w: 5.4 * T, seed: 1051 });
    qmark(ctx, 192, 74, 26, C.red, 1060);
}

/** A long chat drifting off the page beside a path that crosses itself and dead-ends: lost in a long exploration. */
function lostThread(ctx: Ctx) {
    for (let i = 0; i < 7; i += 1) {
        const y = 8 + i * 24, x = i % 2 ? 26 : 12, w = i % 2 ? 46 : 52;
        ctx.save(); ctx.globalAlpha = Math.max(0.15, 1 - i * 0.14);
        card(ctx, x, y, w, 16, 1100 + i * 5);
        line(ctx, x + 6, y + 8, x + w - 10, y + 8, { w: 1.6 * T, color: C.soft, seed: 1102 + i * 5 });
        ctx.restore();
    }
    const path: Pt[] = [[96, 156], [110, 120], [150, 132], [138, 92], [104, 84], [120, 52], [170, 62], [182, 104], [150, 112], [160, 34], [206, 40]];
    stroke(ctx, path, { w: 2.6 * T, color: C.ink2, seed: 1150, wobble: 1.4 });
    // branches that went nowhere
    ([[[150, 132], [196, 150]], [[104, 84], [86, 52]], [[182, 104], [222, 120]]] as [Pt, Pt][]).forEach(([from, to], i) => {
        line(ctx, from[0], from[1], to[0], to[1], { w: 2 * T, color: C.soft, seed: 1160 + i * 3, bend: 6 });
        line(ctx, to[0] - 5, to[1] - 5, to[0] + 5, to[1] + 5, { w: 2.2 * T, color: C.red, seed: 1161 + i * 3 });
        line(ctx, to[0] + 5, to[1] - 5, to[0] - 5, to[1] + 5, { w: 2.2 * T, color: C.red, seed: 1162 + i * 3 });
    });
    dot(ctx, 96, 156, 6, C.blue, { seed: 1170 });
    qmark(ctx, 216, 26, 24, C.red, 1180);
}

const DRAW: Record<LayerSketchKind, (ctx: Ctx) => void> = {
    connector, discovery, harness, interaction, spec, workflow, memory, scatteredData, missingData, lostThread,
};

export const LayerSketch: React.FC<{ kind: LayerSketchKind; label: string }> = ({ kind, label }) => {
    const ref = useRef<HTMLCanvasElement>(null);
    useEffect(() => {
        const canvas = ref.current;
        if (!canvas) return undefined;
        const draw = () => {
            const w = canvas.clientWidth, h = canvas.clientHeight;
            if (!w || !h) return;
            const dpr = Math.max(2, window.devicePixelRatio || 1);
            canvas.width = Math.round(w * dpr); canvas.height = Math.round(h * dpr);
            const ctx = canvas.getContext('2d')!;
            const k = Math.min(w / BW, h / BH);
            ctx.setTransform(dpr * k, 0, 0, dpr * k, dpr * (w - BW * k) / 2, dpr * (h - BH * k) / 2);
            ctx.clearRect(0, 0, BW, BH);
            DRAW[kind](ctx);
        };
        draw();
        const observer = new ResizeObserver(draw);
        observer.observe(canvas);
        return () => observer.disconnect();
    }, [kind]);
    return <canvas ref={ref} role="img" aria-label={label} style={{ width: '100%', height: '100%', display: 'block' }} />;
};

/** A hand-drawn arrow from `from` to `to`, optionally circling (`ring`: cx, cy, rx, ry) or framing (`frame`: x, y, w, h)
 *  what it points at. */
export interface SketchPointer {
    from: Pt; to: Pt; bend?: number; ring?: [number, number, number, number]; frame?: [number, number, number, number];
    /** This pointer's ink, instead of the set's. */
    color?: string;
}

/** Hand-drawn pointers over a `width` x `height` board, scaled to the canvas; it ignores the pointer. */
export const SketchPointers: React.FC<{ width: number; height: number; pointers: SketchPointer[]; color?: string }> = ({
    width, height, pointers, color: ink = C.red,
}) => {
    const ref = useRef<HTMLCanvasElement>(null);
    const key = JSON.stringify(pointers);
    useEffect(() => {
        const canvas = ref.current;
        if (!canvas) return undefined;
        const draw = () => {
            const w = canvas.clientWidth, h = canvas.clientHeight;
            if (!w || !h) return;
            const dpr = Math.max(2, window.devicePixelRatio || 1);
            canvas.width = Math.round(w * dpr); canvas.height = Math.round(h * dpr);
            const ctx = canvas.getContext('2d')!;
            const k = Math.min(w / width, h / height);
            ctx.setTransform(dpr * k, 0, 0, dpr * k, 0, 0);
            ctx.clearRect(0, 0, width, height);
            pointers.forEach(({ from, to, bend = 0, ring, frame, color: own }, i) => {
                const color = own ?? ink;
                // Frames group quietly; the arrows carry the eye a little more.
                if (ring) ellipse(ctx, ring[0], ring[1], ring[2], ring[3], { w: 2.6, color, alpha: 0.7, seed: 500 + i * 20 });
                if (frame) rect(ctx, frame[0], frame[1], frame[2], frame[3], { w: 2.2, color, alpha: 0.35, seed: 505 + i * 20, overshoot: 6 });
                arrow(ctx, from[0], from[1], to[0], to[1], { w: 2.8, color, alpha: 0.75, seed: 510 + i * 20, bend, head: 16, wobble: 1.4 });
            });
        };
        draw();
        const observer = new ResizeObserver(draw);
        observer.observe(canvas);
        return () => observer.disconnect();
    }, [width, height, key, ink]);
    return <canvas ref={ref} aria-hidden="true" style={{ width: '100%', height: '100%', display: 'block', pointerEvents: 'none' }} />;
};

/** A hand-drawn curly brace across a `width` x `height` board, opening upward with its point at the bottom (`flip`: opening
 *  downward, its point at the top), the point `at` that share of the width. */
export const SketchBrace: React.FC<{ width: number; height: number; color?: string; flip?: boolean; at?: number }> = ({
    width, height, color = C.ink2, flip = false, at = 0.5,
}) => {
    const ref = useRef<HTMLCanvasElement>(null);
    useEffect(() => {
        const canvas = ref.current;
        if (!canvas) return undefined;
        const draw = () => {
            const w = canvas.clientWidth, h = canvas.clientHeight;
            if (!w || !h) return;
            const dpr = Math.max(2, window.devicePixelRatio || 1);
            canvas.width = Math.round(w * dpr); canvas.height = Math.round(h * dpr);
            const ctx = canvas.getContext('2d')!;
            ctx.setTransform(dpr * w / width, 0, 0, (flip ? -1 : 1) * dpr * h / height, 0, flip ? dpr * h : 0);
            ctx.clearRect(0, 0, width, height);
            // Each half hooks round from its end into the bar, then turns down into the point: quarter ellipses, so the
            // turns stay round however wide the brace.
            const mid = width * at, bar = height * 0.5;
            const curl = Math.min(height * 1.1, Math.min(mid, width - mid) / 3);
            const quarter = (f: (t: number) => Pt): Pt[] => Array.from({ length: 9 }, (_, k) => f((k / 8) * Math.PI / 2));
            const half = (end: number, toward: number): Pt[] => [
                ...quarter(t => [end + toward * curl * (1 - Math.cos(t)), 1 + (bar - 1) * Math.sin(t)]),
                ...quarter(t => [mid - toward * curl * (1 - Math.sin(t)), bar + (height - 1 - bar) * (1 - Math.cos(t))]),
            ];
            stroke(ctx, half(0, 1), { w: 2.2, color, alpha: 0.45, seed: 900, wobble: 0.8 });
            stroke(ctx, half(width, -1), { w: 2.2, color, alpha: 0.45, seed: 910, wobble: 0.8 });
        };
        draw();
        const observer = new ResizeObserver(draw);
        observer.observe(canvas);
        return () => observer.disconnect();
    }, [width, height, color, flip, at]);
    return <canvas ref={ref} aria-hidden="true" style={{ width: '100%', height: '100%', display: 'block', overflow: 'visible' }} />;
};

/** A hand-drawn box filling its parent (which it sits behind), with a light wash. */
export const SketchFrame: React.FC<{ color?: string; wash?: string; seed?: number }> = ({ color = C.ink2, wash, seed = 0 }) => {
    const ref = useRef<HTMLCanvasElement>(null);
    useEffect(() => {
        const canvas = ref.current;
        if (!canvas) return undefined;
        const draw = () => {
            const w = canvas.clientWidth, h = canvas.clientHeight;
            if (!w || !h) return;
            const dpr = Math.max(2, window.devicePixelRatio || 1);
            canvas.width = Math.round(w * dpr); canvas.height = Math.round(h * dpr);
            const ctx = canvas.getContext('2d')!;
            ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
            ctx.clearRect(0, 0, w, h);
            const inset = 6;
            if (wash) washRect(ctx, inset, inset, w - 2 * inset, h - 2 * inset, wash, { alpha: 0.35, seed: seed + 3, amp: 1.6 });
            rect(ctx, inset, inset, w - 2 * inset, h - 2 * inset, { w: 2.2, color, alpha: 0.8, seed: seed + 7, overshoot: 5, wobble: 0.9 });
        };
        draw();
        const observer = new ResizeObserver(draw);
        observer.observe(canvas);
        return () => observer.disconnect();
    }, [color, wash, seed]);
    return <canvas ref={ref} aria-hidden="true" style={{ position: 'absolute', inset: 0, width: '100%', height: '100%', pointerEvents: 'none' }} />;
};

/** A loose shape, about `width` x `height`, coloured in by hand: slanted pencil strokes, uneven where they end, over a faint
 *  wash. It has no outline, and fills its parent. `seed` varies the shape. */
export const SketchShade: React.FC<{ width: number; height: number; color: string; seed?: number }> = ({ width, height, color, seed = 0 }) => {
    const ref = useRef<HTMLCanvasElement>(null);
    useEffect(() => {
        const canvas = ref.current;
        if (!canvas) return undefined;
        const draw = () => {
            const w = canvas.clientWidth, h = canvas.clientHeight;
            if (!w || !h) return;
            const dpr = Math.max(2, window.devicePixelRatio || 1);
            canvas.width = Math.round(w * dpr); canvas.height = Math.round(h * dpr);
            const ctx = canvas.getContext('2d')!;
            const k = Math.min(w / width, h / height);
            ctx.setTransform(dpr * k, 0, 0, dpr * k, 0, 0);
            ctx.clearRect(0, 0, width, height);
            // A loose shape, no two alike: a rounded rectangle whose sides swell and dip a little. Its corners are round by a
            // fixed amount, however tall it is, so they don't cut into what is set near its top and bottom.
            const cx = width / 2, cy = height / 2, ragged = 6, rx = cx - 14, ry = cy - 14, radius = Math.min(rx, ry) * 0.5;
            const jitter = rng(hash(seed, 11));
            const waves = [2, 3, 5].map(n => ({ n, amp: 4 / Math.sqrt(n - 1), phase: jitter() * Math.PI * 2 }));
            const inside = (x: number, y: number) => {
                const qx = Math.abs(x - cx) - rx + radius, qy = Math.abs(y - cy) - ry + radius;
                const distance = Math.hypot(Math.max(qx, 0), Math.max(qy, 0)) + Math.min(Math.max(qx, qy), 0) - radius;
                const angle = Math.atan2((y - cy) / ry, (x - cx) / rx);
                return distance < waves.reduce((sum, { n, amp, phase }) => sum + amp * Math.sin(n * angle + phase), 0);
            };
            const outline = Array.from({ length: 72 }, (_, i): Pt => {
                const angle = i / 72 * Math.PI * 2, dx = Math.cos(angle) * rx, dy = Math.sin(angle) * ry;
                let near = 0, far = 2;
                for (let step = 0; step < 12; step++) {
                    const mid = (near + far) / 2;
                    if (inside(cx + dx * mid, cy + dy * mid)) near = mid; else far = mid;
                }
                return [cx + dx * near, cy + dy * near];
            });
            wash(ctx, outline, color, { alpha: 0.035, seed: seed + 1, amp: 1 });
            // Each stroke rises to the right across the shape and ends up to `ragged` inside or outside its edge.
            const slope = 0.75;
            for (let c = 0, i = 0; c < width + height / slope; c += 9 + jitter() * 3, i++) {
                const yAt = (x: number) => (c - x) * slope;
                let from = NaN, to = NaN;
                for (let x = 0; x <= width; x += 2) if (inside(x, yAt(x))) { if (Number.isNaN(from)) from = x; to = x; }
                const a = from + (jitter() - 0.5) * 2 * ragged, b = to + (jitter() - 0.5) * 2 * ragged;
                if (!(b - a >= 8)) continue;
                line(ctx, a, yAt(a), b, yAt(b), { w: 4.5, color, alpha: 0.045 + jitter() * 0.025, seed: seed + 20 + i, wobble: 1.6, bend: (jitter() - 0.5) * 5 });
            }
        };
        draw();
        const observer = new ResizeObserver(draw);
        observer.observe(canvas);
        return () => observer.disconnect();
    }, [width, height, color, seed]);
    return <canvas ref={ref} aria-hidden="true" style={{ position: 'absolute', inset: 0, width: '100%', height: '100%', pointerEvents: 'none' }} />;
};
