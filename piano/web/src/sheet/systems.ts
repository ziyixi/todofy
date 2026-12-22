/** What a page's staves make together: systems, their bars and repeat signs, and which ink belongs to which system. */
import { barsOf, cutsOf, joins, openingOf, type Cut } from './bars.ts';
import { bracketsOf } from './endings.ts';
import { headsOf, type Clef, type Head, type Lines } from './heads.ts';
import type { Ink } from './ink.ts';
import { around, meet, wide, type Box } from './marks.ts';
import { share, type Core } from './share.ts';
import { bottomOf, topOf, type Staff } from './staves.ts';

export type { Box, Clef, Cut };

export interface System {
  readonly staves: readonly Staff[];
  readonly left: number;
  readonly right: number;
  /** The left end, every barline and the right end. */
  readonly cuts: readonly Cut[];
  readonly head: Head;
  /** The brackets over its bars that may be a first or second ending: each begins at a barline, or behind the head. */
  readonly brackets: readonly Box[];
  /** All ink that belongs to it, slurs, fingerings and pedal marks included. */
  readonly box: Box;
  /** Pieces of its neighbours that lie inside its box. */
  readonly strange: readonly Box[];
}

/** From a box of the page as it is read to the one around the same place on the picture. */
export type Back = (box: Box) => Box;

const flat: Back = (box) => box;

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
  for (const end of new Set([left, Math.min(upper.ends[0], lower.ends[0])]))
    for (let x = Math.max(2, Math.round(end - 1.2 * upper.gap)); x < end + 1.4 * upper.gap; x++)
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

/**
 * The staves of a system as far as they go. Where all of them seem to end and only bend, the music behind that would be
 * gone from the screen; one alone that ends too early does no harm.
 */
function whole(staves: readonly Staff[]): readonly Staff[] {
  const play = 2 * (staves[0]?.gap ?? 1);
  const left = Math.min(...staves.map((staff) => staff.left));
  const right = Math.max(...staves.map((staff) => staff.right));
  const [early, late] = [
    Math.min(...staves.map(({ ends }) => ends[0])) < left - play,
    Math.max(...staves.map(({ ends }) => ends[1])) > right + play,
  ];
  return staves.map((staff) => ({
    ...staff,
    left: early ? staff.ends[0] : staff.left,
    right: late ? staff.ends[1] : staff.right,
  }));
}

interface Part extends Core {
  readonly staves: readonly Staff[];
  readonly cuts: readonly Cut[];
  readonly head: Head;
}

const sideOf = (line: Staff): Box => ({
  left: line.left,
  right: line.right,
  top: topOf(line),
  bottom: bottomOf(line),
});

/** The staves of other systems next over this one and next under it. */
function nextTo({ staff }: Core, cores: readonly Core[]): { readonly over?: Box; readonly under?: Box } {
  const facing = cores
    .map((core) => core.staff)
    .filter((other) => other.left < staff.right && other.right > staff.left);
  const over = facing.filter(({ bottom }) => bottom < staff.top).sort((a, b) => b.bottom - a.bottom)[0];
  const under = facing.filter(({ top }) => top > staff.bottom).sort((a, b) => a.top - b.top)[0];
  return { ...(over === undefined ? {} : { over }), ...(under === undefined ? {} : { under }) };
}

/**
 * The box around a system's ink, on the picture. It ends before the staves of its neighbours: a frame, or the dark edge
 * of a scan, can hang on a system and reach over them. `back` leads from boxes of the page as it is read to the picture.
 */
function boxOf({ own, gap, staff }: Part, { over, under }: ReturnType<typeof nextTo>, back: Back, { w, h }: Ink): Box {
  const clear = {
    left: staff.left - 2.2 * gap,
    right: staff.right + 1.5 * gap,
    top: (over?.bottom ?? -Infinity) + 0.6 * gap,
    bottom: (under?.top ?? Infinity) - 0.6 * gap,
  };
  const across = (x: number): number => Math.min(Math.max(x, clear.left), clear.right);
  const down = (y: number): number => Math.min(Math.max(y, clear.top), clear.bottom);
  const all = own
    .map(({ left, right, top, bottom }) =>
      back({ left: across(left), right: across(right), top: down(top), bottom: down(bottom) }),
    )
    .reduce(around, back(staff));
  return {
    left: Math.max(0, all.left - gap * 0.3),
    right: Math.min(w, all.right + gap * 0.3),
    top: Math.max(0, all.top - gap * 0.35),
    bottom: Math.min(h, all.bottom + gap * 0.35),
  };
}

/** The staves next to a system in short pieces. */
const pieces = (near: ReturnType<typeof nextTo>, gap: number): Box[] =>
  Object.values(near).flatMap(({ left, right, top, bottom }) =>
    Array.from({ length: Math.ceil((right - left) / (2 * gap)) }, (_, k) => ({
      left: left + 2 * gap * k,
      right: left + 2 * gap * (k + 1),
      top: top - 0.3 * gap,
      bottom: bottom + 0.3 * gap,
    })),
  );

/** The staves of a system from end to end. */
function linesOf(staves: readonly Staff[]): Lines & { readonly staff: Box } {
  const [first, ...others] = staves.map(sideOf);
  const staff = others.reduce(around, first ?? { left: 0, top: 0, right: 0, bottom: 0 });
  return { staves, staff, left: staff.left, right: staff.right };
}

/** A head without the repeat sign that begins at `opening` behind it: a line with two dots is easily taken for a flat. */
function before(head: Head, opening: number, gap: number): Head {
  const { signs, last, end, key } = head;
  const taken = key !== 0 && opening < last - 0.5 * gap;
  const clear = Math.max(taken ? signs : last, opening - 0.4 * gap);
  return { ...head, end: Math.min(end, clear), key: taken ? key - Math.sign(key) : key };
}

/** A system's staves with what is read from them alone. `ceiling` is where the system above it ends. */
function coreOf(ink: Ink, { staves, staff }: ReturnType<typeof linesOf>, read: Head, ceiling: number): Part {
  const [upper] = staves;
  const gap = upper?.gap ?? 1;
  const opening = openingOf(ink, staves, staff, read);
  const head = opening === undefined ? read : before(read, opening, gap);
  const cuts = cutsOf(ink, staves, staff, head.end, opening !== undefined);
  const begins = ({ left }: Box): boolean =>
    cuts.some(
      ({ x }, index) => Math.abs(left - x) < 1.3 * gap || (index === 0 && left > x && left < head.end + 2 * gap),
    );
  const brackets = upper === undefined ? [] : bracketsOf(ink, upper, ceiling).filter(begins);
  return { staves, gap, staff, own: [], cuts, head, brackets };
}

export function systemsOf(ink: Ink, staves: readonly Staff[], back = flat): System[] {
  const lines = groups(ink, staves).map(whole).map(linesOf);
  const heads = headsOf(ink, lines);
  const cores: Part[] = [];
  lines.forEach((system, index) => {
    const above = cores.at(-1);
    const head = heads[index] ?? { signs: 0, last: 0, end: system.left, key: 0, clefs: [] };
    cores.push(coreOf(ink, system, head, above === undefined ? 0 : above.staff.bottom + above.gap));
  });
  const all = cores.flatMap((core) => core.staves.map(sideOf));
  const loose = share(ink, cores, all, cores.at(-1)?.staves.length === 1);
  const inks = cores.map(({ own }) => own.map(back));
  return cores.map((core, index) => {
    const { left, right } = lines[index] ?? core.staff;
    const near = nextTo(core, cores);
    const box = boxOf(core, near, back, ink);
    const others = [...(inks[index - 1] ?? []), ...(inks[index + 1] ?? []), ...loose.print.map(back)];
    if (back !== flat) {
      // Where the page bends, what lies over or under a system can come into the corners of its box.
      const lies = boxOf(core, near, flat, ink);
      others.push(...[...loose.rest.filter((mark) => !meet(mark, lies)), ...pieces(near, core.gap)].map(back));
    }
    const small = (mark: Box): boolean => wide(mark) < core.gap * 60;
    const own = (inks[index] ?? []).filter(small);
    const strange = others
      .filter((mark) => meet(mark, box) && small(mark))
      .filter((mark) => !own.some((other) => meet(other, mark)));
    const { cuts, head, brackets } = core;
    return { staves: core.staves, left, right, cuts, head, brackets, box, strange };
  });
}
