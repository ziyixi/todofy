/** Two pages of a book side by side on one picture, as many scans have them: where the one ends and the other begins. */
import type { Ink } from './ink.ts';
import { tiltOf } from './upright.ts';

/** A part of a picture that is read as a page of its own; `from` is its first column. */
export interface Leaf {
  readonly from: number;
  readonly ink: Ink;
}

interface Columns {
  readonly from: number;
  readonly to: number;
}

/** Where staff lines cross a column, from a row on: the fourth of four thin ones, evenly under each other. */
export function linesUnder({ on, w, h }: Ink, x: number, row: number, gap: number): number | undefined {
  let y = row;
  let before = 0;
  let even = 0;
  while (y < h) {
    while (y < h && on[y * w + x] === 0) y++;
    const from = y;
    while (y < h && on[y * w + x] === 1) y++;
    const thick = y - from;
    let next = y;
    while (next < h && on[next * w + x] === 0) next++;
    const step = next - from;
    const likely = thick < 0.5 * gap && step > 0.6 * gap && step < 1.6 * gap;
    even = likely && Math.abs(step - before) <= 1 ? even + 1 : 0;
    if (even === 2) return next;
    before = step;
  }
  return undefined;
}

/** The most columns in a row for which something holds. */
function longest({ from, to }: Columns, holds: (x: number) => boolean): Columns {
  let best = { from, to: from };
  let start = from;
  for (let x = from; x < to; x++) {
    if (!holds(x)) start = x + 1;
    else if (x + 1 - start > best.to - best.from) best = { from: start, to: x + 1 };
  }
  return best;
}

/** The widest band between two columns of a picture that hardly a staff line crosses. */
function bandOf(ink: Ink, { from, to }: Columns, gap: number): Columns {
  const reach = Math.round(gap);
  const sums = [0];
  for (let x = from; x < to; x++) sums.push((sums.at(-1) ?? 0) + Number(linesUnder(ink, x, 0, gap) !== undefined));
  const before = (x: number): number => sums[Math.min(Math.max(x - from, 0), to - from)] ?? 0;
  return longest({ from, to }, (x) => before(x + reach + 1) - before(x - reach) <= 0.4 * reach);
}

/**
 * The columns inside a band that have specks along most of the picture: what evened light leaves of a fold. Barlines and
 * braces of systems under each other are like that as well, but stand at the band's ends.
 */
function traceOf({ on, w, h }: Ink, band: Columns, gap: number): number[] {
  const high = Math.round(1.5 * gap);
  const near = Math.round(0.3 * gap);
  const speck = (x: number, top: number): boolean => {
    for (let y = top; y < top + high; y++)
      if (on.subarray(y * w + x - near, y * w + x + near + 1).includes(1)) return true;
    return false;
  };
  const full = (x: number): boolean => {
    let [seen, all] = [0, 0];
    for (let y = Math.round(h * 0.15); y < h * 0.85 - high; y += high, all++) seen += Number(speck(x, y));
    return seen > 0.6 * all;
  };
  let { from, to } = band;
  while (from < to && full(from)) from++;
  while (from < to && full(to - 1)) to--;
  return Array.from({ length: to - from }, (_, k) => from + k).filter(full);
}

/**
 * A picture without the shadow of the fold: ink that runs down the band farther than any brace, with its edges as far as
 * two spaces out of the band, and its trace. Staves that begin beside it would go on into it, and hang together by it.
 */
function lit({ on, w, h }: Ink, band: Columns, gap: number): Ink {
  const rest = on.slice();
  const [first, last] = [Math.round(band.from - 2 * gap), Math.round(band.to + 2 * gap)];
  const clear = (row: number, x: number): void => {
    for (let left = x; left >= first && rest[row * w + left] === 1; left--) rest[row * w + left] = 0;
    for (let right = x + 1; right < last && rest[row * w + right] === 1; right++) rest[row * w + right] = 0;
  };
  for (let x = band.from; x < band.to; x++)
    for (let y = 0; y < h; y++) {
      const top = y;
      while (y < h && on[y * w + x] === 1) y++;
      if (y - top > 20 * gap) for (let row = top; row < y; row++) clear(row, x);
    }
  for (const x of traceOf({ on: rest, w, h }, band, gap)) for (let y = 0; y < h; y++) rest[y * w + x] = 0;
  return { on: rest, w, h };
}

/**
 * Whether a column and those beside it are paper, but for dirt and what lies near the upper and lower edge: a photograph
 * shows a table.
 */
function blank({ on, w, h }: Ink, x: number): boolean {
  let points = 0;
  for (let y = Math.round(h * 0.15); y < h * 0.85; y++)
    for (const column of [x - 1, x, x + 1]) points += on[y * w + column] ?? 0;
  return points < h * 0.03;
}

function sideOf({ on, w, h }: Ink, from: number, to: number): Leaf {
  const side = new Uint8Array((to - from) * h);
  for (let y = 0; y < h; y++) side.set(on.subarray(y * w + from, y * w + to), y * (to - from));
  return { from, ink: { on: side, w: to - from, h } };
}

/**
 * The left and the right page of a picture, or null where it is a single one. Between two pages no staff goes on, and a
 * strip of paper from top to bottom is empty; between examples that stand beside each other on a page there are words,
 * over or under them another staff. `gap` is from one staff line to the next; `seen` is where an earlier look at the
 * picture, in another size or not yet straight, found the two parted: there they are when this one shows no such strip.
 */
export function sidesOf(ink: Ink, gap: number, seen?: number): readonly [Leaf, Leaf] | null {
  const { w, h } = ink;
  if (w < 1.05 * h) return null;
  const band = bandOf(ink, { from: Math.round(w / 4), to: Math.round((3 * w) / 4) }, gap);
  const clear = lit(ink, band, gap);
  const paper = longest(band, (x) => blank(clear, x));
  const found = band.to - band.from > 2.5 * gap && paper.to - paper.from > 1.7 * gap;
  if (!found && seen === undefined) return null;
  const inside = Math.min(Math.max(w / 2, paper.from + 0.7 * gap), paper.to - 0.7 * gap);
  const cut = Math.round(found ? inside : (seen ?? 0) * w);
  return cut < w / 3 || cut > (2 * w) / 3 ? null : [sideOf(clear, 0, cut), sideOf(clear, cut, w)];
}

/** A picture whose rows are moved so that what leans by `lean` stands upright. */
function upright({ on, w, h }: Ink, lean: number): Ink {
  const moved = new Uint8Array(w * h);
  for (let y = 0; y < h; y++) {
    const by = Math.round(lean * (y - h / 2));
    moved.set(on.subarray(y * w + Math.max(0, by), y * w + w + Math.min(0, by)), y * w + Math.max(0, -by));
  }
  return { on: moved, w, h };
}

/**
 * A picture without what a photograph of one page of an open book shows of the other: staves that the edge of the
 * picture cuts off, and between them and those of the page a strip of paper from top to bottom.
 */
export function aloneOf(ink: Ink, gap: number): Ink {
  const { w, h } = ink;
  const reach = Math.round(2 * gap);
  let rest = ink;
  for (const side of [-1, 1]) {
    const edge = [0.1, 0.3, 0.5, 0.7, 0.9].map((part) => Math.round(side < 0 ? part * reach : w - 1 - part * reach));
    if (edge.filter((x) => linesUnder(ink, x, 0, gap) !== undefined).length < 3) continue;
    // The fold leans as the stems beside it do.
    const { middle, more } = tiltOf(ink, gap);
    const lean = middle + (side * more * w) / 3;
    const straight = upright(ink, lean);
    const [from, to] = side < 0 ? [reach, 0.4 * w] : [0.6 * w, w - reach];
    const band = bandOf(straight, { from: Math.round(from), to: Math.round(to) }, gap);
    if (band.to - band.from < 2 * gap) continue;
    const clear = lit(straight, band, gap);
    const paper = longest(band, (x) => blank(clear, x));
    if (paper.to - paper.from < gap) continue;
    const on = rest.on.slice();
    for (let y = 0; y < h; y++) {
      const cut = Math.min(Math.max(0, Math.round((paper.from + paper.to) / 2 + lean * (y - h / 2))), w);
      on.fill(0, y * w + (side < 0 ? 0 : cut), y * w + (side < 0 ? cut : w));
    }
    rest = { on, w, h };
  }
  return rest;
}
