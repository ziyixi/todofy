/** Two pages of a book side by side on one picture, as many scans have them: where the one ends and the other begins. */
import type { Ink } from './ink.ts';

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

/** The widest band in the middle half of a picture that hardly a staff line crosses. */
function bandOf(ink: Ink, gap: number): Columns {
  const [from, to] = [Math.round(ink.w / 4), Math.round((3 * ink.w) / 4)];
  const reach = Math.round(gap);
  const sums = [0];
  for (let x = from; x < to; x++) sums.push((sums.at(-1) ?? 0) + Number(linesUnder(ink, x, 0, gap) !== undefined));
  const before = (x: number): number => sums[Math.min(Math.max(x - from, 0), to - from)] ?? 0;
  return longest({ from, to }, (x) => before(x + reach + 1) - before(x - reach) <= 0.4 * reach);
}

/**
 * A picture without the shadow of the fold: ink that runs down the band farther than any brace, with its edges as far as
 * two spaces out of the band. Staves that begin beside it would go on into it, and hang together by it.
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
  return { on: rest, w, h };
}

/** Whether a column is paper, but for dirt and what lies near the upper and lower edge: a photograph shows a table. */
function blank({ on, w, h }: Ink, x: number): boolean {
  let points = 0;
  for (let y = Math.round(h * 0.15); y < h * 0.85; y++) points += on[y * w + x] ?? 0;
  return points < h * 0.01;
}

function sideOf({ on, w, h }: Ink, from: number, to: number): Leaf {
  const side = new Uint8Array((to - from) * h);
  for (let y = 0; y < h; y++) side.set(on.subarray(y * w + from, y * w + to), y * (to - from));
  return { from, ink: { on: side, w: to - from, h } };
}

/**
 * The left and the right page of a picture, or null where it is a single one. Between two pages no staff goes on, and a
 * strip of paper from top to bottom is empty; between examples that stand beside each other on a page there are words,
 * over or under them another staff. `gap` is from one staff line to the next.
 */
export function sidesOf(ink: Ink, gap: number): readonly [Leaf, Leaf] | null {
  const { w, h } = ink;
  if (w < 1.05 * h) return null;
  const band = bandOf(ink, gap);
  if (band.to - band.from < 3 * gap) return null;
  const clear = lit(ink, band, gap);
  const paper = longest(band, (x) => blank(clear, x));
  if (paper.to - paper.from < 2 * gap) return null;
  const cut = Math.round(Math.min(Math.max(w / 2, paper.from + 0.7 * gap), paper.to - 0.7 * gap));
  return cut < w / 3 || cut > (2 * w) / 3 ? null : [sideOf(clear, 0, cut), sideOf(clear, cut, w)];
}
