/** Finds a sign on a staff by laying its picture over the staff's squares: 1 is the same picture, 0 has nothing of it. */
import { OVER, type Strip } from './cells.ts';
import type { Picture } from './glyphs.ts';

/** A picture at one size, cut into the staff's squares. */
export interface Mask {
  readonly size: number;
  readonly cols: number;
  readonly rows: number;
  /** The strip's row under which its first row lies. */
  readonly row: number;
  /** The ink of each square, less the mean of all. */
  readonly rest: Float32Array;
  readonly sum: number;
  readonly norm: number;
}

/** How finely a square is looked at when a picture is cut anew. */
const FINE = 4;

/**
 * `line` is the height that stays where it is when the picture gets smaller, in squares under the staff's first line:
 * the line a clef names. The picture is moved right and down by parts of a square.
 */
export function maskOf(picture: Picture, line: number, size: number, [right, down]: readonly [number, number]): Mask {
  const { rows: drawn, from } = picture;
  const top = line + (from - line) * size + down;
  const row = Math.floor(top);
  const rows = Math.ceil(top + drawn.length * size) - row;
  const wide = drawn[0]?.length ?? 0;
  const cols = Math.ceil(right + wide * size);
  const rest = new Float32Array(rows * cols);
  let sum = 0;
  for (let y = 0; y < rows * FINE; y++) {
    const cells = drawn[Math.floor((row + (y + 0.5) / FINE - top) / size)] ?? '';
    for (let x = 0; x < cols * FINE; x++) {
      const ink = (Number(cells[Math.floor(((x + 0.5) / FINE - right) / size)]) || 0) / (9 * FINE * FINE);
      const at = Math.floor(y / FINE) * cols + Math.floor(x / FINE);
      rest[at] = (rest[at] ?? 0) + ink;
      sum += ink;
    }
  }
  const mean = sum / rest.length;
  let square = 0;
  for (let at = 0; at < rest.length; at++) {
    const value = (rest[at] ?? 0) - mean;
    rest[at] = value;
    square += value * value;
  }
  return { size, cols, rows, row: OVER + row, rest, sum, norm: Math.sqrt(square) };
}

/** What the first half of the rows must bring of the whole. */
const NOTHING = 0.1;

/** How like the picture the ink is that begins at column `c`, `lower` rows under where the picture belongs. */
export function likeOf({ data, cols, rows, sums, squares }: Strip, mask: Mask, c: number, lower = 0): number {
  const top = mask.row + lower;
  if (top < 0 || c < 0 || top + mask.rows > rows || c + mask.cols > cols) return 0;
  const wide = cols + 1;
  const [first, last] = [top * wide + c, (top + mask.rows) * wide + c];
  const within = (table: Float64Array): number =>
    (table[last + mask.cols] ?? 0) - (table[last] ?? 0) - (table[first + mask.cols] ?? 0) + (table[first] ?? 0);
  const sum = within(sums);
  if (sum < mask.sum * 0.6 || sum > mask.sum * 1.8) return 0;
  const spread = within(squares) - (sum * sum) / mask.rest.length;
  const full = mask.norm * Math.sqrt(Math.max(spread, 1));
  let both = 0;
  // Every other row first: they are enough to see that most places have nothing of the sign.
  for (const start of [0, 1]) {
    for (let row = start; row < mask.rows; row += 2) {
      const from = (top + row) * cols + c;
      const at = row * mask.cols;
      for (let col = 0; col < mask.cols; col++) both += (data[from + col] ?? 0) * (mask.rest[at + col] ?? 0);
    }
    if (start === 0 && both < full * NOTHING) return 0;
  }
  return both / full;
}

/** Where a sign was found: its columns on the strip, and how like its picture it is. */
export interface Hit {
  readonly from: number;
  readonly to: number;
  readonly like: number;
  /** How much ink the lower half of the picture found of its own: none where a note only looks like the upper one. */
  readonly foot: number;
}

/** A sign's picture at every size and place it is asked for, each made once. */
export type Look = (size: number, right: number, down: number) => Mask;

export function lookOf(picture: Picture, line: number): Look {
  const made = new Map<string, Mask>();
  return (size, right, down) => {
    const key = [size, right, down].join();
    const mask = made.get(key) ?? maskOf(picture, line, size, [right, down]);
    made.set(key, mask);
    return mask;
  };
}

/** How much of the ink in a picture's lower half is on the strip, where the picture lies at column `c`. */
function footOf({ data, cols }: Strip, { rows, row, cols: wide, rest, sum }: Mask, c: number, lower: number): number {
  const mean = sum / rest.length;
  let [both, all] = [0, 0];
  for (let y = rows >> 1; y < rows; y++)
    for (let x = 0; x < wide; x++) {
      const ink = (rest[y * wide + x] ?? 0) + mean;
      both += ink * (data[(row + lower + y) * cols + c + x] ?? 0);
      all += ink * ink;
    }
  return both / Math.max(all, 1e-6);
}

const HALF = 0.5;
const STEP = 0.05;
const LARGEST = 1.05;

/** Moves a picture laid at column `c` by halves of a square, and makes it a little larger or smaller, till it fits best. */
function fitted(strip: Strip, look: Look, start: { readonly c: number; readonly size: number }): Hit {
  let best = { ...start, down: 0, like: 0, to: 0, foot: 0 };
  const lay = (c: number, down: number, size: number): void => {
    if (size > LARGEST + STEP / 2) return;
    const [col, row] = [Math.floor(c), Math.floor(down)];
    const mask = look(size, c - col, down - row);
    const like = likeOf(strip, mask, col, row);
    if (like > best.like) best = { c, down, size, like, to: col + mask.cols, foot: footOf(strip, mask, col, row) };
  };
  lay(best.c, 0, best.size);
  for (let round = 0; round < 2; round++) {
    const { c } = best;
    for (const by of [-2, -1, 1, 2]) lay(c + by * HALF, best.down, best.size);
    const { down } = best;
    for (const by of [-1, 1]) lay(best.c, down + by * HALF, best.size);
    const { size } = best;
    for (const by of [-1, 1]) lay(best.c, best.down, Math.round((size + by * STEP) * 100) / 100);
  }
  return { from: best.c, to: best.to, like: best.like, foot: best.foot };
}

/** Where to look for a sign: the columns it may begin in, its sizes, and how like its picture it must be to be tried. */
export interface Search {
  readonly from: number;
  readonly to: number;
  readonly sizes: readonly number[];
  readonly least: number;
}

/** All places where a sign may stand, the likest first, none closer than half a clef to a better one. */
export function hitsOf(strip: Strip, look: Look, { from, to, sizes, least }: Search): Hit[] {
  const seen: { readonly c: number; readonly size: number; readonly like: number; readonly middle: number }[] = [];
  for (const size of sizes) {
    const mask = look(size, 0, 0);
    const end = Math.min(to, strip.cols - mask.cols);
    for (let c = from; c <= end; c++) {
      const like = likeOf(strip, mask, c);
      if (like > least) seen.push({ c, size, like, middle: c + mask.cols / 2 });
    }
  }
  const hits: Hit[] = [];
  const tried: number[] = [];
  for (const { c, size, middle } of seen.sort((a, b) => b.like - a.like)) {
    if (tried.some((other) => Math.abs(other - middle) < 4)) continue;
    tried.push(middle);
    hits.push(fitted(strip, look, { c, size }));
  }
  return hits.sort((a, b) => b.like - a.like);
}
