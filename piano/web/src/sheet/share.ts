/** Which system every piece of ink around the staves belongs to: slurs, fingerings, words, pedal marks. */
import { linesOf, printOf, toPrint, type Line } from './footer.ts';
import type { Ink } from './ink.ts';
import { around, between, marksOf, meet, tall, wide, within, type Box, type Mark } from './marks.ts';
import { missedOf, nearestTo } from './missed.ts';

export interface Core {
  readonly gap: number;
  /** From the first staff's first line to the last staff's last one. Here a staff that was missed is added to it. */
  staff: Box;
  readonly brackets: readonly Box[];
  /** Filled here: its ink outside of the staves. */
  readonly own: Mark[];
}

/** The staves with their outer lines, which the ink around them is cut off from. */
const bandOf = ({ staff, gap }: Core): Box => ({
  left: staff.left - 1,
  right: staff.right + 1,
  top: Math.round(staff.top - 0.3 * gap),
  bottom: Math.round(staff.bottom + 0.3 * gap),
});

/** The ink around the systems without their staves, so that each note or slur that leaves one stands on its own. */
function outside({ on, w, h }: Ink, bands: readonly Box[]): Ink {
  const rest = on.slice();
  for (const { left, right, top, bottom } of bands)
    for (let y = Math.max(0, top); y < Math.min(h, bottom); y++)
      rest.fill(0, y * w + Math.max(0, Math.floor(left)), y * w + Math.min(w, Math.ceil(right)));
  return { on: rest, w, h };
}

const beside = (a: Box, b: Box, gap: number): boolean => a.left < b.right + gap && b.left < a.right + gap;
const near = (a: Box, b: Box): boolean => beside(a, b, 2) && between(a, b) < 2;

/** Whether ink that touches a system is its music, and no frame or shadow of the page. A great slur reaches far up. */
function reaches(mark: Mark, { staff, gap }: Core): boolean {
  return staff.top - mark.top < 15 * gap && mark.bottom - staff.bottom < 14 * gap;
}

/** How far a mark lies from a system's staves; infinite when it cannot belong to it. */
function farOf(mark: Mark, { staff, gap }: Core): number {
  if (mark.right < staff.left - 3 * gap || mark.left > staff.right + 2 * gap) return Infinity;
  const far = between(mark, staff);
  const slur = far < 3 * gap && wide(mark) > 2 * tall(mark);
  return far > 10 * gap || tall(mark) > (slur ? 16 : 9) * gap ? Infinity : far;
}

/**
 * What of a mark others may hang on. The box around a slur is mostly empty, and what lies in it or by its ends may be
 * its neighbour's: so a wide mark counts in pieces, each as high as its ink there and too short to pass for a ledger
 * line.
 */
function piecesOf({ on, w }: Ink, mark: Mark, gap: number): readonly Box[] {
  const { left, top, right, bottom, points } = mark;
  if (wide(mark) < Math.max(2 * gap, tall(mark)) || tall(mark) < gap) return [mark];
  // A copy of its box with clear edges, from which each piece of ink is taken away as it is walked through.
  const cols = wide(mark) + 2;
  const ink = new Uint8Array(cols * (tall(mark) + 2));
  for (let y = top; y < bottom; y++) ink.set(on.subarray(y * w + left, y * w + right), (y - top + 1) * cols + 1);
  const steps = [-cols - 1, -cols, 1 - cols, -1, 1, cols - 1, cols, cols + 1];
  for (let start = cols + 1; start < 2 * cols; start++) {
    if (ink[start] !== 1) continue;
    const found = [start];
    ink[start] = 0;
    // The list grows while it is walked through.
    for (const at of found)
      for (const step of steps) {
        if (ink[at + step] !== 1) continue;
        ink[at + step] = 0;
        found.push(at + step);
      }
    // What else lies in the box is not the mark's own, which goes from its one side to the other.
    const own = found.length === points && [1, cols - 2].every((x) => found.some((at) => at % cols === x));
    if (own) return cutUp(found, cols, 1.2 * gap).map((piece) => moved(piece, left - 1, top - 1));
  }
  return [mark];
}

const moved = ({ left, top, right, bottom }: Box, x: number, y: number): Box => ({
  left: left + x,
  top: top + y,
  right: right + x,
  bottom: bottom + y,
});

/** The boxes of points in a picture with so many columns, cut up from left to right; the first column is clear. */
function cutUp(found: readonly number[], cols: number, size: number): Box[] {
  const pieces: { left: number; top: number; right: number; bottom: number }[] = [];
  for (const at of found) {
    const x = at % cols;
    const y = (at - x) / cols;
    const place = Math.floor((x - 1) / size);
    const piece = (pieces[place] ??= { left: x, top: y, right: x + 1, bottom: y + 1 });
    if (x < piece.left) piece.left = x;
    if (x >= piece.right) piece.right = x + 1;
    if (y < piece.top) piece.top = y;
    if (y >= piece.bottom) piece.bottom = y + 1;
  }
  return pieces;
}

/** Whether a slur's ends point down (1), to notes that it goes over, or up (-1), to those it goes under. */
function bends(ink: Ink, mark: Mark, gap: number, way: 1 | -1): boolean {
  if (wide(mark) < 2 * tall(mark)) return false;
  const pieces = piecesOf(ink, mark, gap);
  const [first = mark, middle = mark, last = mark] = [pieces[0], pieces[pieces.length >> 1], pieces.at(-1)];
  const bow = (edge: 'top' | 'bottom'): number => way * ((first[edge] + last[edge]) / 2 - middle[edge]);
  return Math.min(bow('top'), bow('bottom')) > 0.3 * tall(mark);
}

/** Whether a dot stands at the foot of a letter or a note, right after it. It goes wherever that goes. */
const follows = (dot: Mark, mark: Mark, gap: number): boolean =>
  Math.max(wide(dot), tall(dot)) < 0.5 * gap &&
  tall(mark) > 0.6 * gap &&
  tall(mark) < 5 * gap &&
  Math.abs(dot.left - mark.right) < 0.5 * gap &&
  Math.abs(dot.bottom - mark.bottom) < 0.3 * gap;

/** Whether a dot follows one of these marks. A speckled page has thousands: only those that end near the dot are tried. */
function followed(marks: readonly Mark[], gap: number): (dot: Mark) => boolean {
  const ends = new Map<number, Mark[]>();
  for (const mark of marks) {
    const place = Math.floor(mark.right / gap);
    const same = ends.get(place);
    if (same === undefined) ends.set(place, [mark]);
    else same.push(mark);
  }
  return (dot) =>
    [-1, 0, 1].some((by) => ends.get(Math.floor(dot.left / gap) + by)?.some((mark) => follows(dot, mark, gap)));
}

/** The ink outside of the staves: what touches those of each system, or stands under its brackets, and what is free. */
interface Parted {
  readonly rest: Ink;
  readonly met: readonly (readonly Mark[])[];
  readonly free: readonly Mark[];
}

function part(ink: Ink, cores: readonly Core[]): Parted {
  const free: Mark[] = [];
  const met: Mark[][] = cores.map(() => []);
  const bands = cores.map(bandOf);
  const rest = outside(ink, bands);
  for (const mark of marksOf(rest)) {
    const touched = cores.filter((core, index) => near(mark, bands[index] ?? core.staff) && reaches(mark, core));
    const over = cores.filter(({ brackets, gap }) => brackets.some((bracket) => within(mark, bracket, gap * 0.4)));
    const inside = touched.length > 0 ? touched : over.slice(0, 1);
    for (const core of inside) met[cores.indexOf(core)]?.push(mark);
    if (inside.length === 0 && mark.points > 2) free.push(mark);
  }
  return { rest, met, free };
}

/** The ink that belongs to no system. */
export interface Loose {
  /** The rows of print that the lower edge of the last system cuts through. Those whole above it cost nothing there. */
  readonly print: readonly Mark[];
  readonly rest: readonly Mark[];
}

/** Gives every piece of ink to the system it stands nearest to; titles, page numbers and footers go to none. */
export function share(ink: Ink, cores: readonly Core[], staves: readonly Box[], alone: boolean): Loose {
  let parted = part(ink, cores);
  const missed = missedOf(parted.rest, cores);
  for (const box of missed) {
    const core = nearestTo(box, cores);
    if (core !== undefined) core.staff = around(core.staff, box);
  }
  if (missed.length > 0) parted = part(ink, cores);
  const { rest, free, met } = parted;
  cores.forEach(({ own }, index) => own.push(...(met[index] ?? [])));
  const last = cores.at(-1);
  if (last === undefined) return { print: [], rest: [] };
  const print = printOf(free, last.own, staves, { gap: last.gap, alone });
  const dots = new Set(free.filter(followed(free, last.gap)));
  const others = free.filter((mark) => !dots.has(mark));
  const footer = link(rest, others, cores, print);
  for (const marks of [...cores.map(({ own }) => own), footer])
    marks.push(...[...dots].filter(followed(marks, last.gap)));
  const { bottom } = last.own.reduce<Box>(around, last.staff);
  const cut = print.filter((row) => row.bottom > bottom);
  const under = footer.filter((mark) => mark.bottom > bottom || cut.some((row) => within(mark, row, 0.3 * last.gap)));
  const known = new Set([...under, ...cores.flatMap(({ own }) => own)]);
  return { print: [...new Set(under)], rest: free.filter((mark) => !known.has(mark)) };
}

/** Whether it is a ledger line that carries a note, which hangs right under it or stands on it. */
const carries = (line: Box, mark: Box, gap: number): boolean =>
  tall(line) < 0.45 * gap && wide(line) > 1.3 * gap && wide(line) < 3.4 * gap && between(line, mark) < gap;

/** How near a piece is to a system by way of another one that is the system's own. */
function wayOf(mark: Mark, other: Box, gap: number): number {
  const apart = Math.max(0, mark.left - other.right, other.left - mark.right);
  if (apart >= gap) return Infinity;
  return between(mark, other) + 0.3 * apart + (carries(other, mark, gap) ? 0 : gap);
}

/**
 * What a piece has to be nearer still to be a system's. What lies very high or deep has to hang close to its ink, and
 * cannot stand beside the staves of another system. A slur between two systems goes with the notes its ends point to.
 */
function moreOf(ink: Ink, mark: Mark, core: Core, cores: readonly Core[]): number {
  const { gap, staff } = core;
  const far = farOf(mark, core);
  if (far === Infinity) return far;
  if (far > 7.5 * gap)
    return cores.some((other) => other !== core && between(mark, other.staff) === 0) ? Infinity : gap;
  const under = mark.top > staff.bottom && core !== cores.at(-1) && bends(ink, mark, gap, 1);
  const over = mark.bottom < staff.top && core !== cores[0] && bends(ink, mark, gap, -1);
  return under || over ? 1.5 * gap : 0;
}

/**
 * Gives every piece to the system whose staves or known ink it is nearest to, the nearest pieces first, until none is
 * near: a low note hangs on its own ledger lines before an accent of the next system can reach it. What is nearer to a
 * row of print under the page goes with that, and is the answer.
 */
function link(ink: Ink, free: readonly Mark[], cores: readonly Core[], print: readonly Line[]): Mark[] {
  const footer: Mark[] = [];
  const [{ gap } = { gap: 1 }] = cores;
  const more = new Map(free.map((mark) => [mark, cores.map((core) => moreOf(ink, mark, core, cores))]));
  const ways = new Map(
    free.map((mark) => [
      mark,
      [...cores.map((core, index) => farOf(mark, core) + (more.get(mark)?.[index] ?? 0)), toPrint(mark, print, gap)],
    ]),
  );
  let added = cores.map((core) => core.own.flatMap((mark) => piecesOf(ink, mark, core.gap)));
  for (;;) {
    let nearest = Infinity;
    for (const [mark, fars] of ways) {
      cores.forEach((core, index) => {
        const extra = more.get(mark)?.[index] ?? Infinity;
        if (extra === Infinity) return;
        for (const other of added[index] ?? [])
          fars[index] = Math.min(fars[index] ?? Infinity, extra + wayOf(mark, other, core.gap));
      });
      nearest = Math.min(nearest, ...fars);
    }
    if (nearest >= 3.6 * gap) break;
    added = cores.map(() => []);
    for (const [mark, fars] of ways) {
      const least = Math.min(...fars);
      if (least > nearest + 0.05 * gap) continue;
      const best = fars.indexOf(least);
      const core = cores[best];
      if (core === undefined) footer.push(mark);
      else {
        core.own.push(mark);
        added[best]?.push(...piecesOf(ink, mark, core.gap));
      }
      ways.delete(mark);
    }
  }
  const rest = [...ways.keys()];
  cores.slice(1).forEach((core) => core.own.push(...headed(core, rest)));
  for (const core of cores) whole(core, rest);
  return footer;
}

/** Words a little over a system, with nothing right under them: a tempo. Over the first one that may be the title. */
function headed({ own, staff, gap }: Core, rest: readonly Mark[]): Mark[] {
  const { left, right, top } = own.reduce<Box>(around, staff);
  return linesOf(rest, gap, 5)
    .filter((line) => line.left > left - gap && line.right < right + gap)
    .filter((line) => line.top < top && top - line.bottom < 2.7 * gap)
    .flatMap(({ letters }) => letters);
}

/** Takes in the small pieces that the edge of a system would cut through. */
function whole({ own, staff, gap }: Core, rest: readonly Mark[]): void {
  const box = own.reduce<Box>(around, staff);
  const cut = (mark: Mark): boolean =>
    meet(mark, box) && tall(mark) < 4 * gap && mark.left > staff.left && mark.right < staff.right;
  own.push(...rest.filter(cut));
}
