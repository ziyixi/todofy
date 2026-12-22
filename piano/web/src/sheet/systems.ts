/** What a page's staves make together: systems, their bars and repeat signs, and which ink belongs to which system. */
import { barsOf, cutsOf, headOf, joins, type Cut } from './bars.ts';
import { bracketsOf } from './endings.ts';
import type { Ink } from './ink.ts';
import { around, meet, wide, type Box } from './marks.ts';
import { share, type Core } from './share.ts';
import { bottomOf, topOf, type Staff } from './staves.ts';

export type { Box, Cut };

export interface System {
  readonly staves: readonly Staff[];
  readonly left: number;
  readonly right: number;
  /** The left end, every barline and the right end. */
  readonly cuts: readonly Cut[];
  /** Where the clefs and the key signature end. */
  readonly head: number;
  /** The brackets over its bars that may be a first or second ending: each begins at a barline, or behind the head. */
  readonly brackets: readonly Box[];
  /** All ink that belongs to it, slurs, fingerings and pedal marks included. */
  readonly box: Box;
  /** Pieces of its neighbours that lie inside its box. */
  readonly strange: readonly Box[];
}

/** Whether a brace, or a part of one, runs down between two staves where their lines begin. */
function braced({ on, w }: Ink, upper: Staff, lower: Staff): boolean {
  const left = Math.min(upper.left, lower.left);
  const [from, to] = [Math.max(0, Math.round(left - 3 * upper.gap)), Math.round(left + upper.gap)];
  let all = 0;
  let hit = 0;
  for (let y = Math.round(bottomOf(upper) + 0.2 * upper.gap); y < topOf(lower) - 0.2 * upper.gap; y++) {
    all++;
    if (on.subarray(y * w + from, y * w + to).includes(1)) hit++;
  }
  return hit > 0.6 * all;
}

/** Whether most barlines of two staves stand under each other. */
function aligned(ink: Ink, upper: Staff, lower: Staff): boolean {
  const above = barsOf(ink, upper);
  const below = barsOf(ink, lower);
  const lean = upper.slope * (topOf(lower) - topOf(upper));
  const same = above.filter((x) => below.some((other) => Math.abs(other + lean - x) < upper.gap * 0.8)).length;
  return same >= 3 && same >= 0.7 * Math.max(above.length, below.length);
}

/** Whether a line joins two staves: at their left end, or barlines that go through both. */
function lined(ink: Ink, upper: Staff, lower: Staff): boolean {
  const left = Math.min(upper.left, lower.left);
  for (let x = Math.max(2, Math.round(left - 1.2 * upper.gap)); x < left + 1.4 * upper.gap; x++)
    if (joins(ink, upper, lower, x)) return true;
  let through = 0;
  let last = -Infinity;
  for (let x = Math.round(left + 2 * upper.gap); x <= Math.min(upper.right, lower.right); x++) {
    if (!joins(ink, upper, lower, x)) continue;
    if (x - last > 3 * upper.gap) through++;
    last = x;
  }
  return through >= 2;
}

/**
 * Puts the staves that are played together into systems. Old engravings leave the space between them free and draw only
 * a brace. Barlines under each other are not enough: those of two exercises, or of two even systems, are that too.
 */
function groups(ink: Ink, staves: readonly Staff[]): Staff[][] {
  const all: Staff[][] = [];
  for (const staff of staves) {
    const open = all.at(-1);
    const above = open?.at(-1);
    const apart = above === undefined ? Infinity : topOf(staff) - bottomOf(above);
    if (open === undefined || above === undefined || apart <= 0 || apart > 14 * above.gap) all.push([staff]);
    else if (lined(ink, above, staff) || (braced(ink, above, staff) && aligned(ink, above, staff))) open.push(staff);
    else all.push([staff]);
  }
  return all;
}

interface Part extends Core {
  readonly staves: readonly Staff[];
  readonly cuts: readonly Cut[];
  readonly head: number;
}

const sideOf = (line: Staff): Box => ({
  left: line.left,
  right: line.right,
  top: topOf(line),
  bottom: bottomOf(line),
});

function boxOf({ staves, own, gap, staff }: Part, { w, h }: Ink): Box {
  const left = Math.min(...staves.map((line) => line.left));
  const right = Math.max(...staves.map((line) => line.right));
  const all = own.reduce<Box>(around, staff);
  return {
    left: Math.max(0, Math.max(all.left, left - 2.2 * gap) - gap * 0.3),
    right: Math.min(w, Math.min(all.right, right + 1.5 * gap) + gap * 0.3),
    top: Math.max(0, all.top - gap * 0.35),
    bottom: Math.min(h, all.bottom + gap * 0.35),
  };
}

/** A system's staves with what is read from them alone. `ceiling` is where the system above it ends. */
function coreOf(ink: Ink, staves: readonly Staff[], ceiling: number): Part {
  const [first, ...others] = staves.map(sideOf);
  const staff = others.reduce(around, first ?? { left: 0, top: 0, right: 0, bottom: 0 });
  const [upper] = staves;
  const gap = upper?.gap ?? 1;
  const found = headOf(ink, staves, staff.left, staff.right);
  const cuts = cutsOf(ink, staves, staff, found);
  const head = found ?? staff.left;
  const begins = ({ left }: Box): boolean =>
    cuts.some(({ x }, index) => Math.abs(left - x) < 1.3 * gap || (index === 0 && left > x && left < head + 2 * gap));
  const brackets = upper === undefined ? [] : bracketsOf(ink, upper, ceiling).filter(begins);
  return { staves, gap, staff, own: [], cuts, head, brackets };
}

export function systemsOf(ink: Ink, staves: readonly Staff[]): System[] {
  const cores: Part[] = [];
  for (const members of groups(ink, staves)) {
    const above = cores.at(-1);
    cores.push(coreOf(ink, members, above === undefined ? 0 : above.staff.bottom + above.gap));
  }
  const all = cores.flatMap((core) => core.staves.map(sideOf));
  const footer = share(ink, cores, all, cores.at(-1)?.staves.length === 1);
  return cores.map((core, index) => {
    const { left, right } = core.staff;
    const box = boxOf(core, ink);
    const strange = cores
      .filter((_, other) => Math.abs(other - index) === 1)
      .flatMap(({ own }) => own)
      .concat([...footer])
      .filter((mark) => meet(mark, box) && wide(mark) < core.gap * 60)
      .filter((mark) => !core.own.some((own) => wide(own) < core.gap * 60 && meet(own, mark)));
    const { cuts, head, brackets } = core;
    return { staves: core.staves, left, right, cuts, head, brackets, box, strange };
  });
}
