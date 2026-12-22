/** What stands at the head of each system of a page, and which clefs its staves have further on. */
import { stripOf, type Strip } from './cells.ts';
import { changesOf, firstsOf } from './clefs.ts';
import type { Sign } from './glyphs.ts';
import type { Ink } from './ink.ts';
import { keysOf } from './keys.ts';
import type { Staff } from './staves.ts';

/** From `x` on, a staff of a system has this clef; `sign` is null where it cannot be told which. */
export interface Clef {
  readonly staff: number;
  readonly x: number;
  readonly sign: Sign | null;
}

export interface Head {
  /** Where the clefs end, and where the last sign of the key does. */
  readonly signs: number;
  readonly last: number;
  /** A clear place behind both; what follows is a time, a repeat sign or the first note. */
  readonly end: number;
  /** How many sharps the key has, or flats below zero. */
  readonly key: number;
  /** For each staff the clef at its head, then those that change it, from left to right. */
  readonly clefs: readonly Clef[];
}

/** The staves of a system and its two ends. */
export interface Lines {
  readonly staves: readonly Staff[];
  readonly left: number;
  readonly right: number;
}

/** The clearest column behind the head, so that a cut there goes through no sign. */
function clearOf(strips: readonly Strip[], from: number): number {
  let best = { col: from, ink: Infinity };
  for (let col = from; col < from + 4; col++) {
    const ink = strips.reduce((sum, { sums, cols, rows }) => {
      const last = rows * (cols + 1) + Math.min(col, cols - 1);
      return sum + (sums[last + 1] ?? 0) - (sums[last] ?? 0);
    }, 0);
    if (ink < best.ink - 0.1) best = { col, ink };
  }
  return best.col;
}

export function headsOf(ink: Ink, systems: readonly Lines[]): Head[] {
  const all = systems.map(({ staves, left, right }) => staves.map((staff) => stripOf(ink, staff, left, right)));
  const { firsts, old } = firstsOf(all.flat());
  let count = 0;
  const headed = all.map((strips) =>
    strips.map((strip) => ({ strip, first: firsts[count++] ?? { sign: null, from: 0, to: 0 } })),
  );
  const keys = keysOf(headed, old);
  const heads = headed.map((staves, index) => {
    const key = keys[index] ?? { count: 0, end: 0 };
    const strips = staves.map(({ strip }) => strip);
    const clefsEnd = Math.max(...staves.map(({ first }) => first.to));
    const behind = Math.ceil(Math.max(key.end, clefsEnd));
    const [first] = strips;
    const left = systems[index]?.left ?? 0;
    const known = behind > 0;
    const gap = 4 * (first?.size ?? 1);
    const place = (col: number): number => (known && first !== undefined ? first.left + col * first.size : left);
    const end = place(clearOf(strips, behind) + 0.5);
    const clefs = staves.flatMap(({ strip, first: { sign, from } }, staff): Clef[] => {
      const xOf = (col: number): number => strip.left + col * strip.size;
      const changes = changesOf(strip, sign, behind + 4, old).map((change) => ({
        staff,
        x: xOf(change.at),
        sign: change.sign,
      }));
      return [{ staff, x: xOf(from), sign }, ...changes];
    });
    const own: Head = { signs: place(clefsEnd), last: place(behind), end, key: key.count, clefs };
    return { known, gap, wide: (end - left) / gap, own };
  });
  // Where no clef could be told the head is as wide as those of the page's other systems.
  const wide = heads
    .filter(({ known }) => known)
    .map((head) => head.wide)
    .sort((a, b) => a - b);
  const usual = wide[wide.length >> 1] ?? 0;
  return heads.map(({ known, gap, own }) => {
    const end = own.end + usual * gap;
    return known ? own : { ...own, signs: end, last: end, end };
  });
}
