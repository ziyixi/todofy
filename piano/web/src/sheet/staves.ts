/**
 * The staves of a printed page: five even lines, found from the ink alone. It reads no note, so it is as good on a scan
 * of an old edition as on a page a program engraved.
 */
import type { Ink } from './ink.ts';

/** Five lines: the first is at `y0 + slope * x`, the next ones `gap` below each other. In points of the page's picture. */
export interface Staff {
  readonly y0: number;
  readonly slope: number;
  readonly gap: number;
  readonly left: number;
  readonly right: number;
  /** Where its lines end when they are allowed to bend a little: farther out, or the same. */
  readonly ends: readonly [number, number];
  /** How much of the five lines is ink, 0 to 1. */
  readonly sure: number;
}

/** A page's own measure: the distance between staff lines (a second, smaller one for a voice over the piano). */
export interface Measure {
  readonly gaps: readonly number[];
  readonly line: number;
}

/** A page is looked through in strips from top to bottom, side by side. */
export const STRIPS = 40;

export const lineAt = (staff: Staff, x: number, line: number): number => staff.y0 + staff.slope * x + line * staff.gap;
export const topOf = (staff: Staff): number => lineAt(staff, (staff.left + staff.right) / 2, 0);
export const bottomOf = (staff: Staff): number => lineAt(staff, (staff.left + staff.right) / 2, 4);

const bump = (counts: Map<number, number>, key: number): void => {
  counts.set(key, (counts.get(key) ?? 0) + 1);
};

/** Counts line-and-space steps down one column: two alike under each other are most likely staff lines. */
function steps({ on, w, h }: Ink, x: number, gaps: Map<number, number>, lines: Map<number, number>): void {
  let y = 0;
  let before = 0;
  while (y < h) {
    while (y < h && on[y * w + x] === 0) y++;
    const from = y;
    while (y < h && on[y * w + x] === 1) y++;
    const black = y - from;
    let next = y;
    while (next < h && on[next * w + x] === 0) next++;
    const white = next - y;
    if (next >= h || black > 9 || white < 3 || white > 60) {
      before = 0;
      continue;
    }
    if (before > 0 && Math.abs(before - black - white) <= 1) {
      bump(gaps, black + white);
      bump(lines, black);
    }
    before = black + white;
  }
}

/** The staff size of a page, or null when no lines repeat evenly on it. */
export function measureOf(ink: Ink): Measure | null {
  const gaps = new Map<number, number>();
  const lines = new Map<number, number>();
  for (let x = Math.round(ink.w * 0.08); x < ink.w * 0.92; x += 3) steps(ink, x, gaps, lines);
  if (gaps.size === 0) return null;
  const count = (gap: number): number => gaps.get(gap) ?? 0;
  const smooth = Array.from({ length: 72 }, (_, gap) => count(gap) + 0.6 * (count(gap - 1) + count(gap + 1)));
  const value = (gap: number): number => smooth[gap] ?? 0;
  const peak = smooth.indexOf(Math.max(...smooth));
  const near = [peak - 1, peak, peak + 1];
  const weight = near.reduce((sum, gap) => sum + count(gap), 0);
  const main = near.reduce((sum, gap) => sum + gap * count(gap), 0) / weight;
  const other = smooth
    .map((n, gap) => ({ n, gap }))
    .filter(({ n, gap }) => {
      const apart = Math.abs(gap - peak) > Math.max(2, peak * 0.12) && Math.abs(gap - 2 * peak) > 2;
      const likely = gap > peak * 0.55 && gap < peak * 1.7 && n > value(peak) * 0.12;
      return apart && likely && n >= value(gap - 1) && n >= value(gap + 1);
    })
    .sort((a, b) => b.n - a.n)[0];
  const line = [...lines].sort((a, b) => b[1] - a[1])[0]?.[0] ?? 1;
  return { gaps: other === undefined ? [main] : [main, other.gap], line };
}

interface Strip {
  /** The share of a row that is thin ink (a line), and any ink (a line, or a note upon it, which counts less). */
  readonly thin: Float32Array;
  readonly any: Float32Array;
}

function stripOf({ on, w, h }: Ink, from: number, to: number, longest: number): Strip {
  const thin = new Float32Array(h + 2);
  const any = new Float32Array(h + 2);
  const add = (rows: Float32Array, y: number, n: number): void => {
    rows[y] = (rows[y] ?? 0) + n / (to - from);
  };
  for (let x = from; x < to; x++) {
    let y = 0;
    while (y < h) {
      if (on[y * w + x] === 0) {
        y++;
        continue;
      }
      const top = y;
      while (y < h && on[y * w + x] === 1) y++;
      if (y - top > longest) {
        for (let row = top; row < y; row++) add(any, row, 0.4);
        continue;
      }
      const middle = (top + y - 1) / 2;
      const row = Math.floor(middle);
      for (const rows of [thin, any]) {
        add(rows, row, 1 - (middle - row));
        add(rows, row + 1, middle - row);
      }
    }
  }
  return { thin, any };
}

/** Every row with the one above and the one below it. */
function threes(rows: Float32Array): Float64Array {
  const sums = new Float64Array(rows.length);
  for (let y = 0; y < rows.length; y++) sums[y] = Math.min(1, (rows[y - 1] ?? 0) + (rows[y] ?? 0) + (rows[y + 1] ?? 0));
  return sums;
}

/** How much five lines from every row down look like a staff within one strip. */
function likenessOf(strip: Strip, h: number, gap: number): Float32Array {
  const [thin, any] = [threes(strip.thin), threes(strip.any)];
  const like = new Float32Array(h);
  const at = (rows: Float64Array, y: number): number => rows[Math.round(y)] ?? 0;
  for (let y = 2; y < h - 4 * gap - 2; y++) {
    let lines = 0;
    for (let k = 0; k < 5; k++) lines += at(thin, y + k * gap);
    if (lines < 1.1) continue;
    let marks = 0;
    let between = 0;
    let least = 1;
    for (let k = 0; k < 5; k++) {
      const all = at(any, y + k * gap);
      marks += all;
      least = Math.min(least, all);
      if (k < 4) between += at(thin, y + (k + 0.5) * gap);
    }
    const five = Math.max(0, (0.6 * marks + 0.4 * lines) / 5 - 0.15 * between) * (least > 0.3 ? 1 : 0.55);
    like[y] = five - 0.2 * Math.max(at(thin, y - gap), at(thin, y + 5 * gap));
  }
  return like;
}

interface Spot {
  readonly strip: number;
  /** The middle of the strip. */
  readonly x: number;
  readonly y: number;
  readonly like: number;
}

function spotsOf(strip: Strip, place: Pick<Spot, 'strip' | 'x'>, h: number, gap: number): Spot[] {
  const like = likenessOf(strip, h, gap);
  const reach = Math.round(gap * 0.6);
  const spots: Spot[] = [];
  for (let y = 2; y < h - 4 * gap - 2; y++) {
    const here = like[y] ?? 0;
    if (here <= 0.33) continue;
    let top = true;
    for (let k = -reach; k <= reach && top; k++) {
      const there = like[y + k] ?? 0;
      top = there < here || k === 0 || (k > 0 && there === here);
    }
    if (top) spots.push({ ...place, y, like: here });
  }
  return spots.sort((a, b) => b.like - a.like);
}

/** How far a spot lies from where a row of spots leads to; infinite when it cannot belong to it. */
function offset(row: readonly Spot[], spot: Spot, gap: number): number {
  const last = row.at(-1);
  const early = row.at(-6) ?? row[0];
  if (last === undefined || early === undefined) return Infinity;
  const ahead = spot.strip - last.strip;
  if (ahead < 1 || ahead > 6) return Infinity;
  const slope = row.length > 2 ? (last.y - early.y) / Math.max(1, last.strip - early.strip) : 0;
  const off = Math.abs(spot.y - last.y - slope * ahead);
  return off < gap * 0.4 + ahead * 0.25 ? off : Infinity;
}

/** Joins what looks like a staff in one strip with what continues it in the next ones. */
function rowsOf(spots: readonly (readonly Spot[])[], gap: number): Spot[][] {
  const rows: Spot[][] = [];
  for (const spot of spots.flat()) {
    let best: Spot[] | null = null;
    let least = Infinity;
    for (const row of rows) {
      const off = offset(row, spot, gap);
      if (off < least) {
        least = off;
        best = row;
      }
    }
    if (best === null) rows.push([spot]);
    else best.push(spot);
  }
  return rows.filter(
    (row) => row.length >= 5 && row.length / ((row.at(-1)?.strip ?? 0) - (row[0]?.strip ?? 0) + 1) >= 0.4,
  );
}

/** What may be a staff, strip by strip from left to right. */
export interface Trail {
  readonly gap: number;
  readonly spots: readonly Spot[];
}

/** Everything on a page that goes on like the five lines of a staff, of either size. */
export function trailsOf(ink: Ink, { gaps, line }: Measure): Trail[] {
  const { w, h } = ink;
  const width = w / STRIPS;
  const longest = Math.max(line + 2, Math.round(line * 1.9));
  return gaps.flatMap((gap) => {
    const spots = Array.from({ length: STRIPS }, (_, strip) => {
      const [from, to] = [Math.floor(strip * width), Math.floor((strip + 1) * width)];
      return spotsOf(stripOf(ink, from, to, longest), { strip, x: (strip + 0.5) * width }, h, gap);
    });
    return rowsOf(spots, gap).map((row): Trail => ({ gap, spots: row }));
  });
}

interface Lines {
  /** The middle of the staff, and the first line's height there. */
  readonly middle: number;
  readonly y: number;
  readonly gap: number;
  readonly slope: number;
}

/** Straight line through a row of spots. */
function through({ spots, gap }: Trail, middle: number): Lines {
  let sx = 0;
  let sy = 0;
  let sxx = 0;
  let sxy = 0;
  for (const spot of spots) {
    const [x, y] = [spot.x - middle, spot.y];
    sx += x;
    sy += y;
    sxx += x * x;
    sxy += x * y;
  }
  const n = spots.length;
  const across = n * sxx - sx * sx;
  const slope = across === 0 ? 0 : (n * sxy - sx * sy) / across;
  return { middle, y: (sy - slope * sx) / n, gap, slope };
}

/** Moves the five lines a little, and by a whole line, until they lie on the most ink. */
function settle({ on, w, h }: Ink, start: Lines, from: number, to: number): Lines & { readonly sure: number } {
  const middle = (from + to) / 2;
  const step = Math.max(2, Math.round((to - from) / 220));
  const share = (y: number, slope: number, thick: number): number => {
    let hit = 0;
    let all = 0;
    for (let x = Math.round(from); x < to; x += step) {
      const row = Math.round(y + slope * (x - middle));
      all++;
      if (row <= 0 || row >= h - 1) continue;
      if (on[row * w + x] === 1 || (thick > 0 && (on[(row - 1) * w + x] === 1 || on[(row + 1) * w + x] === 1))) hit++;
    }
    return all === 0 ? 0 : hit / all;
  };
  let best = start;
  let most = -Infinity;
  // Gives up, with -Infinity, once the lines that are left cannot make it the best: most tries end after one line.
  const score = ({ y, gap, slope }: Lines, thick: number): number => {
    let sum = 0;
    let least = 1;
    for (let k = 0; k < 5; k++) {
      const line = share(y + k * gap, slope, thick);
      sum += line;
      least = Math.min(least, line);
      if ((sum + 4 - k) * 0.12 + least * 0.4 <= most) return -Infinity;
    }
    const outside = Math.max(share(y - gap, slope, thick), share(y + 5 * gap, slope, thick));
    return sum * 0.12 + least * 0.4 - 0.15 * outside;
  };
  const weigh = (lines: Lines, thick = 0): void => {
    const value = score(lines, thick);
    if (value > most) {
      most = value;
      best = lines;
    }
  };
  // Which five lines first, with a point of play, then where exactly.
  for (const shift of [-1, 0, 1])
    for (let e = -2; e <= 2; e += 0.5) weigh({ ...start, y: start.y + shift * start.gap + e }, 1);
  const rough = best;
  most = -Infinity;
  for (let q = -4; q <= 4; q++) {
    const gap = rough.gap * (1 + q * 0.006);
    for (let e = -1.5; e <= 1.5; e += 0.5)
      for (const lift of [-1.5, 0, 1.5])
        weigh({ ...rough, y: rough.y + e, gap, slope: rough.slope + lift / (to - from) });
  }
  const sure = [0, 1, 2, 3, 4].reduce((sum, k) => sum + share(best.y + k * best.gap, best.slope, 1), 0) / 5;
  return { ...best, sure };
}

/**
 * Walks on from `x` while at least four of the five lines go on, and answers where they end. `bent` lets the lines
 * bend a little on the way.
 */
function endOf({ on, w }: Ink, lines: Lines, x: number, [step, bent]: readonly [1 | -1, number]): number {
  let end = x;
  let missed = 0;
  let off = 0;
  for (let at = x; at > 0 && at < w - 1 && missed < lines.gap * 0.8; at += step) {
    let hit = 0;
    let sum = 0;
    for (let k = 0; k < 5; k++) {
      const row = Math.round(lines.y + lines.slope * (at - lines.middle) + k * lines.gap + off);
      // The nearest ink: 0, then 1, -1, 2 and -2 points off.
      let by = 0;
      while (by < 3 && on[(row + by) * w + at] !== 1) by = by > 0 ? -by : 1 - by;
      if (by === 3) continue;
      hit++;
      sum += by;
    }
    if (hit >= 4) {
      end = at;
      missed = 0;
      off += (bent * sum) / hit;
    } else missed++;
  }
  return end;
}

/**
 * Whether the lines run on between the notes. Rows of text and the beams and ledger lines of high chords can lie as
 * evenly as five lines, but they are broken at every letter and every note.
 */
function runsOn({ on, w }: Ink, staff: Staff): boolean {
  const long = [0, 1, 2, 3, 4].filter((line) => {
    let run = 0;
    for (let x = Math.round(staff.left); x <= staff.right; x++) {
      const at = Math.round(lineAt(staff, x, line)) * w + x;
      run = on[at] === 1 || on[at - w] === 1 || on[at + w] === 1 ? run + 1 : 0;
      if (run > 7 * staff.gap) return true;
    }
    return false;
  });
  return long.length >= 3;
}

const share = (a: Staff, b: Staff): number => {
  const both = Math.min(bottomOf(a), bottomOf(b)) - Math.max(topOf(a), topOf(b));
  return both / Math.min(4 * a.gap, 4 * b.gap);
};
const beside = (a: Staff, b: Staff): boolean => Math.min(a.right, b.right) > Math.max(a.left, b.left);

function staffOf(ink: Ink, trail: Trail): Staff | null {
  const { w } = ink;
  const width = w / STRIPS;
  const from = (trail.spots[0]?.strip ?? 0) * width;
  const to = ((trail.spots.at(-1)?.strip ?? 0) + 1) * width;
  const middle = (from + to) / 2;
  const lines = settle(ink, through(trail, middle), from, to);
  if (lines.sure < 0.55) return null;
  const [first, last] = [Math.round(from + width / 2), Math.round(to - width / 2)];
  const [left, right] = [endOf(ink, lines, first, [-1, 0]), endOf(ink, lines, last, [1, 0])];
  if (right - left < w * 0.12) return null;
  const { slope, sure } = lines;
  const ends = [
    Math.min(left, endOf(ink, lines, first, [-1, 0.15])),
    Math.max(right, endOf(ink, lines, last, [1, 0.15])),
  ] as const;
  const staff: Staff = { y0: lines.y - slope * middle, slope, gap: lines.gap, left, right, ends, sure };
  return runsOn(ink, staff) ? staff : null;
}

/** Every staff of a page from the top down; where two answers lie on each other, the longer and surer one. */
export function stavesOf(ink: Ink, trails: readonly Trail[]): Staff[] {
  const found = trails
    .map((trail) => staffOf(ink, trail))
    .filter((staff) => staff !== null)
    .sort((a, b) => b.sure * (b.right - b.left) - a.sure * (a.right - a.left));
  const kept: Staff[] = [];
  for (const staff of found)
    if (!kept.some((other) => beside(other, staff) && share(other, staff) > 0.15)) kept.push(staff);
  const widths = kept.map(({ left, right }) => right - left).sort((a, b) => a - b);
  const usual = widths[widths.length >> 1] ?? 0;
  return kept.filter(({ left, right }) => right - left > usual * 0.14).sort((a, b) => topOf(a) - topOf(b));
}
