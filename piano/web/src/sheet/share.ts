/** Which system every piece of ink around the staves belongs to: slurs, fingerings, words, pedal marks. */
import { linesOf, printOf, toPrint, type Line } from './footer.ts';
import type { Ink } from './ink.ts';
import { around, between, marksOf, meet, tall, wide, within, type Box, type Mark } from './marks.ts';

export interface Core {
  readonly gap: number;
  /** From the first staff's first line to the last staff's last one. */
  readonly staff: Box;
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

/** The pieces of ink around the systems, each note or slur that leaves a staff on its own. */
function outside({ on, w, h }: Ink, bands: readonly Box[]): Mark[] {
  const rest = on.slice();
  for (const { left, right, top, bottom } of bands)
    for (let y = Math.max(0, top); y < Math.min(h, bottom); y++)
      rest.fill(0, y * w + Math.max(0, Math.floor(left)), y * w + Math.min(w, Math.ceil(right)));
  return marksOf({ on: rest, w, h });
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

/** What else may hang on a piece: a high slur's box is mostly empty, and what lies in it may be its neighbour's. */
function rimOf(mark: Mark, { staff, gap }: Core): Box {
  if (tall(mark) < 3 * gap || wide(mark) < 2 * tall(mark)) return mark;
  return mark.top < staff.top ? { ...mark, bottom: mark.top + 1.5 * gap } : { ...mark, top: mark.bottom - 1.5 * gap };
}

/**
 * Gives every piece of ink to the system it stands nearest to; titles, page numbers and footers go to none. Answers the
 * rows of print that the lower edge of the last system cuts through. Those that lie whole above it cost nothing there.
 */
export function share(ink: Ink, cores: readonly Core[], staves: readonly Box[], alone: boolean): ReadonlySet<Mark> {
  const free: Mark[] = [];
  const bands = cores.map(bandOf);
  for (const mark of outside(ink, bands)) {
    const met = cores.filter((core, index) => near(mark, bands[index] ?? core.staff) && reaches(mark, core));
    const over = cores.filter(({ brackets, gap }) => brackets.some((bracket) => within(mark, bracket, gap * 0.4)));
    const inside = met.length > 0 ? met : over.slice(0, 1);
    for (const { own } of inside) own.push(mark);
    if (inside.length === 0 && mark.points > 2) free.push(mark);
  }
  const last = cores.at(-1);
  if (last === undefined) return new Set();
  const print = printOf(free, last.own, staves, { gap: last.gap, alone });
  const footer = link(free, cores, print);
  const { bottom } = last.own.reduce<Box>(around, last.staff);
  const cut = print.filter((row) => row.bottom > bottom);
  return new Set(footer.filter((mark) => mark.bottom > bottom || cut.some((row) => within(mark, row, 0.3 * last.gap))));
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
 * What a piece has to be nearer still to be a system's by way of its ink. What lies very high or deep has to hang close
 * to it, and cannot stand beside the staves of another system.
 */
function moreOf(mark: Mark, core: Core, cores: readonly Core[]): number {
  const far = farOf(mark, core);
  if (far === Infinity) return far;
  if (far <= 7.5 * core.gap) return 0;
  return cores.some((other) => other !== core && between(mark, other.staff) === 0) ? Infinity : core.gap;
}

/**
 * Gives every piece to the system whose staves or known ink it is nearest to, the nearest pieces first, until none is
 * near: a low note hangs on its own ledger lines before an accent of the next system can reach it. What is nearer to a
 * row of print under the page goes with that, and is the answer.
 */
function link(free: readonly Mark[], cores: readonly Core[], print: readonly Line[]): Mark[] {
  const footer: Mark[] = [];
  const [{ gap } = { gap: 1 }] = cores;
  const more = new Map(free.map((mark) => [mark, cores.map((core) => moreOf(mark, core, cores))]));
  const ways = new Map(
    free.map((mark) => [mark, [...cores.map((core) => farOf(mark, core)), toPrint(mark, print, gap)]]),
  );
  let added = cores.map((core) => core.own.map((mark) => rimOf(mark, core)));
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
        added[best]?.push(rimOf(mark, core));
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
