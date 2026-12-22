/** The bars of a system: its barlines and repeat signs, told from stems, time signatures and rests by their ink alone. */
import type { Ink } from './ink.ts';
import type { Box } from './marks.ts';
import { bottomOf, lineAt, topOf, type Staff } from './staves.ts';

/** Where a bar ends and the next begins. */
export interface Cut {
  readonly x: number;
  /** A repeat begins here, or ends here. */
  readonly opens: boolean;
  readonly closes: boolean;
}

interface Way {
  readonly x: number;
  readonly from: number;
  readonly to: number;
  /** How far right a line that is upright on the paper moves with every row (a page scanned a little askew). */
  readonly tilt: number;
}

/** How much of a line down the page is ink, a point of play either side, and its longest break. */
function down({ on, w }: Ink, { x, from, to, tilt }: Way): { readonly share: number; readonly gap: number } {
  let all = 0;
  let hit = 0;
  let gap = 0;
  let longest = 0;
  for (let y = Math.round(from); y <= to; y++) {
    const at = y * w + Math.round(x - tilt * (y - from));
    all++;
    if (on[at] === 1 || on[at - 1] === 1 || on[at + 1] === 1) {
      hit++;
      gap = 0;
    } else longest = Math.max(longest, ++gap);
  }
  return { share: all === 0 ? 0 : hit / all, gap: longest };
}

/** Whether a line at `x` joins two staves. */
export function joins(ink: Ink, upper: Staff, lower: Staff, x: number): boolean {
  const from = lineAt(upper, x, 4) + upper.gap * 0.15;
  const { share, gap } = down(ink, { x, from, to: lineAt(lower, x, 0) - lower.gap * 0.15, tilt: upper.slope });
  return share > 0.92 && gap <= Math.max(1, upper.gap * 0.3);
}

/** Whether a line at `x` leaves both staves towards each other and only stops for a word that is written across it. */
function broken(ink: Ink, upper: Staff, lower: Staff, x: number): boolean {
  const { gap, slope } = upper;
  const from = lineAt(upper, x, 4) + gap * 0.15;
  const to = lineAt(lower, x, 0) - gap * 0.15;
  const way = (start: number, end: number): Way => ({
    x: x - slope * (start - from),
    from: start,
    to: end,
    tilt: slope,
  });
  const solid = (start: number, end: number): boolean => down(ink, way(start, end)).share > 0.95;
  return to - from > 3 * gap && solid(from, from + gap) && solid(to - gap, to) && down(ink, way(from, to)).share > 0.45;
}

/** Whether a line at `x` crosses a staff from the first line to the last; a `worn` one may be thin or broken. */
function crosses(ink: Ink, staff: Staff, x: number, worn = false): boolean {
  const play = staff.gap * 0.15;
  const { share, gap } = down(ink, {
    x,
    from: lineAt(staff, x, 0) + play,
    to: lineAt(staff, x, 4) - play,
    tilt: staff.slope,
  });
  return share > (worn ? 0.8 : 0.93) && gap <= Math.max(1, staff.gap * (worn ? 0.4 : 0.25));
}

/** Whether a line at `x` ends on a staff's outer line, above it (-1) or under it (1), where a stem runs on. */
function endsAt(ink: Ink, staff: Staff, x: number, side: -1 | 1): boolean {
  const line = lineAt(staff, x, side < 0 ? 0 : 4);
  const near = line + side * staff.gap * 0.35;
  const far = line + side * staff.gap * 0.9;
  return down(ink, { x, from: Math.min(near, far), to: Math.max(near, far), tilt: 0 }).share < 0.4;
}

/** Whether nothing wide hangs on a line in a staff or at its ends: a note is far wider than any barline. */
function bare(ink: Ink, staff: Staff, x: number): boolean {
  const { gap } = staff;
  const inked = (away: number, line: number, half: number): boolean =>
    square(ink, x + away * gap, lineAt(staff, x, line), gap * half) > 0.75;
  // A head on an outer line shows on both sides of that line, where a thick line alone does not.
  const onLine = (away: number, line: number): boolean =>
    inked(away, line - 0.25, 0.08) && inked(away, line + 0.25, 0.08);
  return ![-0.45, 0.45].some(
    (away) =>
      [0.5, 1.5, 2.5, 3.5].some((space) => inked(away, space, 0.2)) || [0, 4].some((line) => onLine(away, line)),
  );
}

/** Whether it is a barline of this staff alone: it ends on the outer lines, where a stem runs on or ends in a note. */
const standsAlone = (ink: Ink, staff: Staff, x: number): boolean =>
  crosses(ink, staff, x) && endsAt(ink, staff, x, -1) && endsAt(ink, staff, x, 1) && bare(ink, staff, x);

/** How much of a small square is ink. */
function square({ on, w }: Ink, x: number, y: number, half: number): number {
  let hit = 0;
  let all = 0;
  for (let row = Math.round(y - half); row <= Math.round(y + half); row++)
    for (let col = Math.round(x - half); col <= Math.round(x + half); col++) {
      all++;
      if (on[row * w + col] === 1) hit++;
    }
  return hit / Math.max(1, all);
}

/** From where to where the ink goes, left and right, that a point lies in. */
function spanAt({ on, w }: Ink, x: number, y: number): readonly [number, number] {
  const row = Math.round(y) * w;
  let left = Math.round(x);
  let right = left;
  while (on[row + left - 1] === 1) left--;
  while (on[row + right + 1] === 1) right++;
  return [left, right];
}

/** How many points of a staff's space (or of a line, at a whole number) are ink, `reach` spaces either side of `x`. */
function across({ on, w }: Ink, staff: Staff, x: number, line: number, reach: number): number {
  const at = Math.round(lineAt(staff, x, line)) * w + Math.round(x);
  const half = Math.round(staff.gap * reach);
  return on.subarray(at - half, at + half + 1).reduce((sum, point) => sum + point, 0);
}

/**
 * How far the ink of two spaces hangs together over the line between them: a dot tapers off towards it, a rest, a clef
 * or the C of a time signature goes on as wide as it is. 0 for two dots with paper between them, 2 and more for a
 * stroke. A dot printed too near the line touches it, but then the other one keeps clear of it.
 */
function hanging(ink: Ink, staff: Staff, x: number, [upper, lower]: readonly [number, number]): number {
  const neck = (dot: number, line: number): number => {
    let least = Infinity;
    for (let k = 0; k <= 4; k++) least = Math.min(least, across(ink, staff, x, dot + ((line - dot) * k) / 4, 0.35));
    return least / Math.max(1, across(ink, staff, x, dot, 0.35));
  };
  return neck(upper, upper + 0.36) + neck(lower, lower - 0.36);
}

/**
 * Whether two dots stand in the middle spaces of a staff at `x`, or in old prints one in each space. The middle of a
 * dot is ink, at `least` that much of it.
 */
function dotted(ink: Ink, staff: Staff, x: number, side: 1 | -1, least: number): boolean {
  const { gap } = staff;
  const at = (line: number): boolean => square(ink, x, lineAt(staff, x, line), gap * 0.1) > least;
  if (!at(1.5) || !at(2.5)) return false;
  const four = at(0.5) && at(3.5);
  // The outer spaces are clear beside two dots, where a natural's strokes reach into them.
  if (!four && [0.5, 3.5].some((line) => across(ink, staff, x, line, 0.3) > 1)) return false;
  const spans = (four ? [0.5, 1.5, 2.5, 3.5] : [1.5, 2.5]).map((line) => spanAt(ink, x, lineAt(staff, x, line)));
  // A dot is a third of a space wide or more, the stroke of a rest thinner.
  const wide = spans.map(([left, right]) => (right - left + 1) / gap);
  if (!wide.every((share) => share > 0.27 && share < 0.95)) return false;
  // What is wider than most dots may be a natural between its strokes; the far one leads into an outer space.
  const far = side > 0 ? Math.max(...spans.map(([, right]) => right)) : Math.min(...spans.map(([left]) => left));
  if (Math.max(...wide) > 0.6 && [0.75, 3.25].some((line) => across(ink, staff, far, line, 0.2) > 0)) return false;
  return hanging(ink, staff, x, [1.5, 2.5]) < 1.2 && (!four || hanging(ink, staff, x, [0.5, 3.5]) < 1.2);
}

/**
 * Whether the dots of a repeat sign stand beside a barline, in every staff. Dots are small enough to be missed where the
 * paper lay bent under the scanner, or where a line is a point thicker on one side: so they are looked for a little
 * higher and lower too. Where one staff shows them well, those of the others may be worn, unless told to be `strict`.
 */
function dots(ink: Ink, staves: readonly Staff[], edge: number, side: 1 | -1, strict: boolean): boolean {
  const shown = (least: number) => (staff: Staff) =>
    [0, -0.12, 0.12].some((bend) => {
      const moved = { ...staff, y0: staff.y0 + bend * staff.gap };
      for (let away = 0.3; away <= 1.5; away += 0.1)
        if (dotted(ink, moved, edge + side * away * staff.gap, side, least)) return true;
      return false;
    });
  return staves.some(shown(0.8)) && staves.every(shown(strict ? 0.8 : 0.5));
}

/** Where the barlines of one staff stand, a wide one once. */
export function barsOf(ink: Ink, staff: Staff): number[] {
  const bars: number[] = [];
  let last = -Infinity;
  for (let x = Math.round(staff.left + 3 * staff.gap); x < staff.right - staff.gap; x++) {
    if (!standsAlone(ink, staff, x)) continue;
    if (x - last > 2 * staff.gap) bars.push(x);
    last = x;
  }
  return bars;
}

/**
 * Whether a barline stands at `x`: it crosses every staff and joins them, or ends on the outer lines of each. The second
 * only counts where notes can stand: the figures of a time signature fill a staff from the first line to the last too.
 */
function barAt(ink: Ink, staves: readonly Staff[], x: number, notes: number): boolean {
  const [first] = staves;
  if (first === undefined) return false;
  const at = (staff: Staff): number => Math.round(x - first.slope * (topOf(staff) - topOf(first)));
  if (!staves.every((staff) => crosses(ink, staff, at(staff)))) return false;
  const joined = (link: typeof joins): number =>
    staves.filter((staff, index) => {
      const above = staves[index - 1];
      return above !== undefined && link(ink, above, staff, at(above));
    }).length;
  const enough = Math.max(1, staves.length - 2);
  if (staves.length > 1 && joined(joins) >= enough) return true;
  const last = staves.at(-1) ?? first;
  const upright =
    x > notes &&
    endsAt(ink, first, x, -1) &&
    endsAt(ink, last, at(last), 1) &&
    staves.every((staff) => bare(ink, staff, at(staff)));
  if (upright && staves.length > 1 && joined(broken) >= enough) return true;
  return x > notes && staves.every((staff) => standsAlone(ink, staff, at(staff)));
}

/**
 * Whether an unbroken line joins all staves at `x` and crosses one of them well, but the others only as a worn one does,
 * or a point or two to the side: many an old barline leans, or is thin somewhere.
 */
function leansAt(ink: Ink, staves: readonly Staff[], x: number): boolean {
  const [first] = staves;
  if (first === undefined || staves.length === 1) return false;
  const at = (staff: Staff): number => Math.round(x - first.slope * (topOf(staff) - topOf(first)));
  if (!staves.some((staff) => crosses(ink, staff, at(staff)))) return false;
  const near = (staff: Staff, is: (line: number) => boolean): boolean =>
    [0, -1, 1, -2, 2].some((by) => is(at(staff) + by));
  return staves.every((staff, index) => {
    const above = staves[index - 1];
    if (above !== undefined && !near(above, (line) => joins(ink, above, staff, line))) return false;
    return near(staff, (line) => crosses(ink, staff, line, true) && bare(ink, staff, line));
  });
}

/** A barline from its first to its last point: the two lines of a double bar and those of a repeat sign are one. */
interface Bar {
  readonly from: number;
  readonly to: number;
}

function linesOf(ink: Ink, staves: readonly Staff[], { left, right }: Box, notes: number): Bar[] {
  const gap = staves[0]?.gap ?? 1;
  const where = (is: (x: number) => boolean): Bar[] => {
    const lines: Bar[] = [];
    for (let x = Math.max(2, Math.round(left - gap * 0.3)); x <= Math.min(ink.w - 3, right + gap * 0.3); x++) {
      if (!is(x)) continue;
      const last = lines.at(-1);
      if (last !== undefined && x - last.to <= Math.max(3, gap * 1.15)) lines[lines.length - 1] = { ...last, to: x };
      else lines.push({ from: x, to: x });
    }
    return lines;
  };
  const lines = where((x) => barAt(ink, staves, x, notes));
  // Nearer to a plain barline than any bar is wide it is a stem, or part of that one.
  const clear = (x: number): boolean => lines.every(({ from, to }) => x < from - 4 * gap || x > to + 4 * gap);
  const leaning = where((x) => x > notes && clear(x) && leansAt(ink, staves, x));
  return [...lines, ...leaning].sort((a, b) => a.from - b.from);
}

/** Whether a system's right end is drawn, be the line ever so faint: more ink than its staves' own lines make. */
function ended(ink: Ink, staves: readonly Staff[], right: number): boolean {
  const [first] = staves;
  const last = staves.at(-1);
  if (first === undefined || last === undefined) return false;
  const [from, to] = [topOf(first), bottomOf(last)];
  for (let x = Math.round(right - first.gap); x <= right + first.gap * 0.4; x++)
    if (down(ink, { x, from, to, tilt: first.slope }).share > 0.6) return true;
  return false;
}

export function cutsOf(ink: Ink, staves: readonly Staff[], box: Box, head: number | null): Cut[] {
  const { left, right } = box;
  const gap = staves[0]?.gap ?? 1;
  const lines = linesOf(ink, staves, box, head === null ? left + 9 * gap : head + 4 * gap);
  // A repeat sign right behind the key signature opens the line's first bar; it does not end one. Clefs have dots too.
  const early = (x: number): boolean => x < (head ?? left) + 2.5 * gap;
  const cuts = lines
    .filter(({ from }) => from > left + gap * 2.2)
    .map(({ from, to }) => ({
      x: (from + to) / 2,
      opens: to < right - gap && dots(ink, staves, to, 1, early(to)),
      closes: dots(ink, staves, from, -1, early(from)),
    }));
  const [first] = cuts;
  const opened = first !== undefined && early(first.x);
  if (opened) cuts.shift();
  const behind = right - (cuts.at(-1)?.x ?? right);
  // What stands behind the last barline without one of its own is the next line's key or time, not a bar.
  const next = cuts.length > 1 && behind > gap * 3 && behind < gap * 12 && !ended(ink, staves, right);
  const closes = next && cuts.pop()?.closes === true;
  const all: Cut[] = [{ x: left, opens: opened && first.opens, closes: false }, ...cuts];
  if (right - (all.at(-1)?.x ?? left) > gap * 3) all.push({ x: right, opens: false, closes });
  return all;
}

/**
 * Where the clefs and the key signature end: the first clear space after a clef's width, seen across all staves with
 * their lines left out. Null when notes follow so closely that there is none.
 */
export function headOf({ on, w }: Ink, staves: readonly Staff[], left: number, right: number): number | null {
  const gap = staves[0]?.gap ?? 1;
  const inked = (x: number): boolean =>
    staves.some((staff) => {
      let hit = 0;
      for (let space = -2; space < 6; space++) {
        const from = Math.round(lineAt(staff, x, space) + gap * 0.22);
        const to = Math.round(lineAt(staff, x, space + 1) - gap * 0.22);
        for (let y = from; y <= to; y++) if (on[y * w + x] === 1) hit++;
      }
      return hit > gap * 0.12;
    });
  let quiet = 0;
  for (let x = Math.round(left + gap * 2.4); x < Math.min(right, left + gap * 16); x++) {
    quiet = inked(x) ? 0 : quiet + 1;
    if (quiet >= gap * 0.95) return x - quiet * 0.35;
  }
  return null;
}
