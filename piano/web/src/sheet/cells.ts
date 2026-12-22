/** The ink on a staff in squares a quarter of a space wide, so that a sign has one size on every page. */
import type { Ink } from './ink.ts';
import { lineAt, type Staff } from './staves.ts';

/** Squares over a staff's first line, and in all: a treble clef reaches two spaces over the staff and under it. */
export const OVER = 8;
const ROWS = 34;

/** Squares left of a system's left end. */
export const BEFORE = 4;

export interface Strip {
  /** How much of each square is ink, 0 to 1, row by row. */
  readonly data: Float32Array;
  readonly cols: number;
  readonly rows: number;
  /** Where the first column begins, and how wide each is, in points of the page. */
  readonly left: number;
  readonly size: number;
  /** Sums over rectangles from the first square, one row and column larger: of the ink, and of its squares. */
  readonly sums: Float64Array;
  readonly squares: Float64Array;
}

/** A staff's lines as they were printed: they bend with the paper. */
interface Lines {
  readonly staff: Staff;
  /** How far they lie from the straight line, a space at a time. */
  readonly bends: Int8Array;
  /** Ink no higher than this is a line with nothing on it. */
  readonly thick: number;
}

/** Adds, for each height from `reach` points over the lines to as many under them, how much of the ink has its edge there. */
function edges({ on, w, h }: Ink, staff: Staff, from: number, into: Float32Array): void {
  const reach = (into.length - 1) / 2;
  for (let x = Math.max(0, Math.round(from)); x < Math.min(w, from + staff.gap); x += 3)
    for (let line = 0; line < 5; line++) {
      const top = Math.round(lineAt(staff, x, line)) - reach;
      if (top < 1 || top + 2 * reach > h - 2) continue;
      for (let e = 0; e < into.length; e++) {
        const point = (top + e) * w + x;
        if (on[point] === 1 && (on[point - w] === 0 || on[point + w] === 0)) into[e] = (into[e] ?? 0) + 1;
      }
    }
}

/** Follows the five lines from one end of the system to the other, by at most a point from space to space. */
function bendsOf(ink: Ink, staff: Staff): Int8Array {
  const reach = Math.max(2, Math.round(staff.gap * 0.45));
  const all = 2 * reach + 1;
  const steps: Int8Array[] = [];
  let most = new Float32Array(all);
  for (let from = staff.left - staff.gap / 2; from < staff.right + staff.gap; from += staff.gap) {
    const next = new Float32Array(all);
    const step = new Int8Array(all);
    for (let e = 0; e < all; e++) {
      const [up, same, down] = [(most[e - 1] ?? -Infinity) - 2, most[e] ?? 0, (most[e + 1] ?? -Infinity) - 2];
      step[e] = same >= up && same >= down ? 0 : up > down ? -1 : 1;
      next[e] = Math.max(up, same, down) - 0.1 * Math.abs(e - reach);
    }
    edges(ink, staff, from, next);
    steps.push(step);
    most = next;
  }
  const bends = new Int8Array(steps.length);
  let e = most.indexOf(Math.max(...most));
  for (let k = steps.length - 1; k >= 0; k--) {
    bends[k] = e - reach;
    e += steps[k]?.[e] ?? 0;
  }
  return bends;
}

/** The height of the first line at `x`. */
const firstAt = ({ staff, bends }: Omit<Lines, 'thick'>, x: number): number => {
  const step = Math.round((x - staff.left) / staff.gap);
  return lineAt(staff, x, 0) + (bends[Math.max(0, Math.min(bends.length - 1, step))] ?? 0);
};

function linesOf(ink: Ink, staff: Staff): Lines {
  const { on, w } = ink;
  const bends = bendsOf(ink, staff);
  const runs = new Uint32Array(Math.max(4, Math.round(staff.gap * 0.5)));
  for (let x = Math.max(0, Math.round(staff.left)) + 2; x < staff.right; x += 7)
    for (let line = 0; line < 5; line++) {
      const at = Math.round(firstAt({ staff, bends }, x) + line * staff.gap);
      if (on[at * w + x] !== 1) continue;
      let top = at;
      while (on[(top - 1) * w + x] === 1 && at - top < runs.length) top--;
      let end = at + 1;
      while (on[end * w + x] === 1 && end - top < runs.length) end++;
      if (end - top < runs.length) runs[end - top] = (runs[end - top] ?? 0) + 1;
    }
  const usual = runs.indexOf(Math.max(...runs));
  return { staff, bends, thick: Math.max(usual + 2, Math.round(usual * 1.6)) };
}

/** Whether a stroke that crosses a line goes on beside it: from the point next to the line, a row further by `row`. */
function goesOn(on: Uint8Array, point: number, row: number): boolean {
  const inked = (middle: number, reach: number): boolean => {
    for (let at = middle - reach; at <= middle + reach; at++) if (on[at] === 1) return true;
    return false;
  };
  return inked(point, 2) && inked(point + row, 3);
}

/** Adds the ink of one column of the page to a column of squares, without the staff's own lines. */
function pour(ink: Ink, lines: Lines, x: number, into: Float32Array, [col, cols]: readonly [number, number]): void {
  const { on, w, h } = ink;
  const { gap } = lines.staff;
  const size = gap / 4;
  const first = firstAt(lines, x);
  const start = first - (OVER / 4) * gap;
  const end = Math.min(h - 3, Math.floor(start + (ROWS / 4) * gap));
  let y = Math.max(3, Math.ceil(start));
  for (let point = y * w + x; y < end;) {
    if (on[point] === 0) {
      point += w;
      y++;
      continue;
    }
    const top = y;
    for (; y < end && on[point] === 1; y++) point += w;
    if (y - top <= lines.thick) {
      const line = Math.round(((top + y - 1) / 2 - first) / gap);
      const at = first + line * gap;
      const lies = line >= 0 && line < 5 && top <= at + 2 && y - 1 >= at - 2;
      if (lies && !(goesOn(on, top * w + x - w, -w) && goesOn(on, point, w))) continue;
    }
    for (let row = Math.floor((top - start) / size); row <= (y - 1 - start) / size; row++) {
      const share = Math.min(y, start + (row + 1) * size) - Math.max(top, start + row * size);
      into[row * cols + col] = (into[row * cols + col] ?? 0) + share;
    }
  }
}

/** A staff of a system that goes from `left` to `right`. */
export function stripOf(ink: Ink, staff: Staff, left: number, right: number): Strip {
  const size = staff.gap / 4;
  const from = left - BEFORE * size;
  const cols = Math.ceil((right - left) / size) + 2 * BEFORE;
  const lines = linesOf(ink, { ...staff, left, right });
  const data = new Float32Array(cols * ROWS);
  const sums = new Float64Array((cols + 1) * (ROWS + 1));
  const squares = new Float64Array(sums.length);
  for (let col = 0; col < cols; col++) {
    const x = Math.max(3, Math.round(from + col * size));
    const end = Math.min(ink.w - 3, Math.round(from + (col + 1) * size));
    for (let at = x; at < end; at++) pour(ink, lines, at, data, [col, cols]);
    let sum = 0;
    let square = 0;
    for (let row = 0; row < ROWS; row++) {
      const share = Math.min(1, (data[row * cols + col] ?? 0) / (Math.max(1, end - x) * size));
      data[row * cols + col] = share;
      sum += share;
      square += share * share;
      const corner = (row + 1) * (cols + 1) + col;
      sums[corner + 1] = (sums[corner] ?? 0) + sum;
      squares[corner + 1] = (squares[corner] ?? 0) + square;
    }
  }
  return { data, cols, rows: ROWS, left: from, size, sums, squares };
}
