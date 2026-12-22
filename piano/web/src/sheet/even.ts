/** A page in uneven light, as beside the fold of an open book, made as light everywhere as where the light falls. */
import type { Grey } from './ink.ts';

/** The light is looked at in squares of so many points. */
const CELL = 4;
/** No ink is dark over so many squares to all sides. */
const REACH = 5;
/** Nothing but a fold is dark over so much of the page's height: a barline or a brace is, but no wider than THIN squares. */
const TALL = 0.1;
const THIN = 1;
/** In a fold it gets dark from one square to the next: there the paper counts as a little darker than it looks. */
const FOLD = 0.92;
const GRAIN = 0.8;
/**
 * What has less than DARK of the light over a WIDE part of a row is not the page but a table, and so is what begins at
 * the picture's side, or near it: one that was turned has white corners.
 */
const DARK = 0.3;
const WIDE = 0.08;
const SIDE = 0.04;
/** So little light tells nothing of what is printed there. */
const BLACK = 0.08;
/** A page is evened when more than MUCH of it is darker than DIM: old paper with its stains stays as it is. */
const DIM = 0.6;
const MUCH = 0.01;

/** One value for each square of a picture. */
interface Squares {
  readonly level: Float32Array;
  readonly cols: number;
  readonly rows: number;
}

/** Each value becomes the largest, or with -1 the smallest, of those up to `reach` before and behind it in its line. */
function widened({ level, cols, rows }: Squares, reach: number, sign: 1 | -1, down: boolean): Squares {
  const [lines, length, next, step] = down ? [cols, rows, 1, cols] : [rows, cols, cols, 1];
  const out = new Float32Array(level.length);
  // Where the values stand that may still be the largest, from the largest on.
  const queue = new Int32Array(length);
  for (let line = 0; line < lines; line++) {
    const at = (k: number): number => sign * (level[line * next + k * step] ?? 0);
    let [head, tail] = [0, 0];
    for (let k = 0; k < length + reach; k++) {
      if (k < length) {
        while (tail > head && at(queue[tail - 1] ?? 0) <= at(k)) tail--;
        queue[tail++] = k;
      }
      if (k < reach) continue;
      while ((queue[head] ?? 0) < k - 2 * reach) head++;
      out[line * next + (k - reach) * step] = sign * at(queue[head] ?? 0);
    }
  }
  return { level: out, cols, rows };
}

/** Without what is dark over no more squares than twice that and one: it gets the light of what lies around it. */
function filled(light: Squares, across: number, down: number): Squares {
  const larger = widened(widened(light, across, 1, false), down, 1, true);
  return widened(widened(larger, across, -1, false), down, -1, true);
}

/** The light of each square: of its lightest four points, so that thin ink in it counts for nothing. */
function lightOf({ data, w, h }: Grey): Squares {
  const [cols, rows] = [Math.ceil(w / CELL), Math.ceil(h / CELL)];
  const level = new Float32Array(cols * rows);
  for (let y = 0; y < h - 1; y += 2)
    for (let x = 0; x < w - 1; x += 2) {
      const at = y * w + x;
      const four = (data[at] ?? 0) + (data[at + 1] ?? 0) + (data[at + w] ?? 0) + (data[at + w + 1] ?? 0);
      const square = Math.floor(y / CELL) * cols + Math.floor(x / CELL);
      level[square] = Math.max(level[square] ?? 0, four / 4);
    }
  return { level, cols, rows };
}

/** How light the paper is under the ink. */
function paperOf(light: Squares): Squares {
  const around = filled(light, REACH, REACH).level;
  const along = filled(filled(light, THIN, THIN), 0, Math.round(TALL * light.rows)).level;
  const level = around.map((value, at) => {
    const own = along[at] ?? value;
    if (own > FOLD * value) return Math.min(value, own);
    return GRAIN * Math.min(own, along[at - 1] ?? own, along[at + 1] ?? own);
  });
  return { ...light, level };
}

/** The squares that show no paper: the table around it, and what is black in a fold. */
function besideOf({ level, cols, rows }: Squares, top: number): Uint8Array {
  const beside = level.map((value) => Number(value < BLACK * top));
  for (let row = 0; row < rows; row++)
    for (let col = 0; col < cols; col++) {
      const from = col;
      while (col < cols && (level[row * cols + col] ?? 0) < DARK * top) col++;
      const side = from < SIDE * cols || col > (1 - SIDE) * cols;
      if (side || col - from > WIDE * cols) beside.fill(1, row * cols + from, row * cols + col);
    }
  return Uint8Array.from(beside);
}

/** The value at a place between the middles of four squares. */
function between({ level, cols, rows }: Squares, x: number, y: number): number {
  const u = Math.max(0, Math.min(cols - 1.001, (x + 0.5) / CELL - 0.5));
  const v = Math.max(0, Math.min(rows - 1.001, (y + 0.5) / CELL - 0.5));
  const [col, row] = [Math.floor(u), Math.floor(v)];
  const at = row * cols + col;
  const over = (level[at] ?? 0) * (1 - u + col) + (level[at + 1] ?? 0) * (u - col);
  const under = (level[at + cols] ?? 0) * (1 - u + col) + (level[at + cols + 1] ?? 0) * (u - col);
  return over * (1 - v + row) + under * (v - row);
}

export function even(grey: Grey): Grey {
  const { data, w, h } = grey;
  const paper = paperOf(lightOf(grey));
  const { level, cols } = paper;
  const top = level.toSorted()[Math.floor(level.length * 0.9)] ?? 255;
  const dim = level.reduce((sum, value) => sum + Number(value > DARK * top && value < DIM * top), 0);
  if (dim < MUCH * level.length) return grey;
  const beside = besideOf(paper, top);
  const out = data.slice();
  for (let y = 0; y < h; y++)
    for (let x = 0; x < w; x++) {
      if (beside[Math.floor(y / CELL) * cols + Math.floor(x / CELL)] === 1) continue;
      out[y * w + x] = Math.min(255, ((data[y * w + x] ?? 255) * top) / Math.max(1, between(paper, x, y)));
    }
  return { data: out, w, h };
}
