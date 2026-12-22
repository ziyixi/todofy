/**
 * Lays a page flat that was photographed: an open book bends towards its fold, a sheet curls, and a phone held aslant
 * makes one end of a page smaller than the other. Everything that is read from the staves takes them for straight lines
 * and barlines for upright ones. So such a page is drawn anew as if a scanner had taken it, and what is found there is
 * carried back to the picture. A page that is straight already stays what it is, to the point.
 */
import { bowOf, type Bow } from './bow.ts';
import type { Ink } from './ink.ts';
import { around, type Box } from './marks.ts';
import { measureOf, STRIPS, trailsOf, type Measure, type Trail } from './staves.ts';
import { tiltOf, type Tilt } from './upright.ts';

/** Where a point of the flat page lies on the picture. */
export type Way = (x: number, y: number) => readonly [number, number];

export interface Sheet {
  readonly ink: Ink;
  readonly measure: Measure;
  readonly trails: readonly Trail[];
  readonly way: Way;
}

export const same: Way = (x, y) => [x, y];

/** What a trail needs to say how the page bends: a quarter of its width. */
const LONG = STRIPS / 4;
/**
 * From where on a page is laid flat. Its staves stray from straight lines by that much of a space; its first and its last
 * staff fall by so much more or less than each other; its left and right edge lean towards each other by so much. Of 750
 * scanned pages of old books hardly one comes near.
 */
const [STRAY, FAN, SLANT] = [0.17, 0.025, 0.035];

const middle = (values: readonly number[]): number => [...values].sort((a, b) => a - b)[values.length >> 1] ?? 0;

const PARTS = [0, 1, 2, 3, 4, 5, 6, 7];

/** How much a trail falls with each point to the right, and how far a part of it lies off a straight line. */
function lineOf({ spots, gap }: Trail): { readonly y: number; readonly slope: number; readonly stray: number } {
  const n = spots.length;
  const mean = (of: readonly number[]): number => of.reduce((sum, each) => sum + each, 0) / Math.max(1, of.length);
  const [x, y] = [mean(spots.map((spot) => spot.x)), mean(spots.map((spot) => spot.y))];
  const across = spots.reduce((sum, spot) => sum + (spot.x - x) ** 2, 0);
  const slope = spots.reduce((sum, spot) => sum + (spot.x - x) * (spot.y - y), 0) / across;
  const parts = PARTS.map((k) => spots.slice(Math.round((k * n) / 8), Math.round(((k + 1) * n) / 8)));
  const off = parts.map((part) => Math.abs(mean(part.map((spot) => spot.y - y - slope * (spot.x - x)))));
  return { y, slope, stray: Math.max(...off) / gap };
}

function bends(trails: readonly Trail[], h: number): boolean {
  // Those that go nearly all the way: the others are often a staff's lines beside the notes that hide its first one.
  const most = Math.max(...trails.map(({ spots }) => spots.length));
  const lines = trails.filter(({ spots }) => spots.length > 0.7 * most).map(lineOf);
  const fans = lines.flatMap((a) =>
    lines.filter((b) => b.y - a.y > h / 5).map((b) => ((b.slope - a.slope) / (b.y - a.y)) * h),
  );
  return middle(lines.map(({ stray }) => stray)) > STRAY || Math.abs(middle(fans)) > FAN;
}

/** For each column, what lies between the middles of two strips; beyond the outer ones it goes on as it did. */
function columnsOf(strips: readonly number[], w: number): Float32Array {
  return Float32Array.from({ length: w }, (_, x) => {
    const place = ((x + 0.5) * strips.length) / w - 0.5;
    const at = Math.min(Math.max(0, Math.floor(place)), strips.length - 2);
    const [from, to] = [strips[at] ?? 0, strips[at + 1] ?? 0];
    return from + (place - at) * (to - from);
  });
}

const NONE: Bow = { middle: [0, 0], more: [0, 0] };

/** The picture drawn anew so that this tilt and this bow are gone, with the way back. */
function drawn({ on, w, h }: Ink, tilt: Tilt, bow: Bow): { readonly ink: Ink; readonly way: Way } {
  const [lower, deeper] = [columnsOf(bow.middle, w), columnsOf(bow.more, w)];
  // Rows to spare at both ends for what bends or widens over them.
  const reach = lower.reduce((most, each, x) => Math.max(most, Math.abs(each) + Math.abs(deeper[x] ?? 0)), 0);
  const spare = Math.ceil(Math.abs((tilt.more * h * h) / 4) * 1.3 + reach);
  /** Of a row its height on the picture halfway across, and there `x = first + wide * column`. */
  const rowOf = (row: number): { readonly y: number; readonly first: number; readonly wide: number } => {
    const down = row - spare - h / 2;
    // Seen aslant a page is smaller at one end in both directions: its rows are nearer to each other there as well.
    const size = 1 / Math.max(0.2, 1 - tilt.more * down);
    const wide = 1 + tilt.more * down * size;
    return { y: h / 2 + down * size, first: (tilt.middle - (tilt.more * w) / 2) * down * size, wide };
  };
  const all = h + 2 * spare;
  const flat = new Uint8Array(w * all);
  for (let row = 0; row < all; row++) {
    const { y, first, wide } = rowOf(row);
    const deep = (2 * y) / h - 1;
    for (let col = 0; col < w; col++) {
      const x = Math.round(first + wide * col);
      if (x < 0 || x >= w) continue;
      const from = Math.round(y + (lower[x] ?? 0) + deep * (deeper[x] ?? 0));
      if (from >= 0 && from < h) flat[row * w + col] = on[from * w + x] ?? 0;
    }
  }
  const way: Way = (col, row) => {
    const { y, first, wide } = rowOf(row);
    const x = first + wide * col;
    const at = Math.min(Math.max(0, Math.round(x)), w - 1);
    return [x, y + (lower[at] ?? 0) + ((2 * y) / h - 1) * (deeper[at] ?? 0)];
  };
  return { ink: { on: flat, w, h: all }, way };
}

/** A page as it is, or laid flat. */
export function flatOf(ink: Ink, measure: Measure): Sheet {
  const { w, h } = ink;
  const long = (trails: readonly Trail[]): Trail[] => trails.filter(({ spots }) => spots.length >= LONG);
  const tilt = tiltOf(ink, measure.gaps[0] ?? 1);
  const slanted = Math.abs(tilt.more) * w > SLANT;
  let sheet: Sheet = { ink, measure, trails: trailsOf(ink, measure), way: same };
  const first = long(sheet.trails);
  if (first.length < 2 || !(slanted || bends(first, h))) return sheet;
  // Laid flat once more staves are found, and longer ones: they say better how it bends.
  for (let round = 0; round < 3; round++) {
    const { way } = sheet;
    const known = slanted && round === 0 ? [] : long(sheet.trails);
    const found = known.map(({ spots }) => spots.map((spot) => way(spot.x, spot.y)));
    const points = found.map((spots) => spots.map(([x, y]) => ({ x, y })));
    const flat = drawn(ink, tilt, points.length === 0 ? NONE : bowOf(points, STRIPS, ink));
    const next = measureOf(flat.ink);
    if (next === null) break;
    sheet = { ...flat, measure: next, trails: trailsOf(flat.ink, next) };
  }
  return sheet;
}

/** The box on the picture around a box of the flat page, whose edges are bent there. */
export function carried(way: Way, box: Box): Box {
  const { left, right, top, bottom } = box;
  const steps = way === same ? 1 : Math.ceil((right - left) / 40) + 1;
  return Array.from({ length: steps + 1 }, (_, k) => left + ((right - left) * k) / steps)
    .flatMap((x) => [way(x, top), way(x, bottom)])
    .map(([x, y]): Box => ({ left: x, right: x, top: y, bottom: y }))
    .reduce(around);
}
