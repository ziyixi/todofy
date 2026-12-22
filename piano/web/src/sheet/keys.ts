/** The key at a system's head: how many sharps or flats stand behind the clefs, and where they end. */
import type { Strip } from './cells.ts';
import type { First } from './clefs.ts';
import { FLAT, SHARP, type Picture } from './glyphs.ts';
import { likeOf, maskOf, type Mask } from './match.ts';

/** Where the sharps and the flats of a key stand in the treble clef, in squares under the first line. */
const PLACES = {
  sharp: [0, 6, -2, 4, 10, 2, 8],
  flat: [8, 2, 10, 4, 12, 6, 14],
} as const;
/** The bass clef has them a line lower. */
const LOWER = { G: 0, F: 4 } as const;
/** From one accidental to the next, in squares. */
const [NEAR, FAR] = [3, 5];
/** How many columns the first one may begin in. */
const BEGIN = 11;

interface Kind {
  readonly places: readonly number[];
  readonly mask: Mask;
  /** Sharps are counted up, flats down. */
  readonly side: 1 | -1;
  /** What every accidental must be like its picture, or it counts against the key. */
  readonly least: number;
}

const kinds = (size: number, least: number): Kind[] => {
  const mask = (picture: Picture): Mask => maskOf(picture, 0, size, [0, 0]);
  return [
    { places: PLACES.sharp, mask: mask(SHARP), side: 1, least },
    { places: PLACES.flat, mask: mask(FLAT), side: -1, least },
  ];
};
const TODAY = kinds(1, 0.35);
/** Old plates have smaller ones, less like the pictures. */
const OLD = kinds(0.9, 0.3);
/** All of a key together must be this much more than that. One flat alone is soon found in a note or a time. */
const MORE = { flat: 0.35, any: 0.29 } as const;
/** Less is enough where the system above or below has the same key. */
const SAME = { one: 0.17, more: 0.1 } as const;

/** One staff of a system, and the clef it begins with. */
export interface Headed {
  readonly strip: Strip;
  readonly first: First;
}

/** How well every number of accidentals stands on all staves, one under the other, and the column behind the last one. */
function chained(staves: readonly Headed[], { places, mask, least }: Kind): { score: number; end: number }[] {
  const from = Math.round(Math.max(...staves.map(({ first }) => first.to))) - 3;
  const all: { score: number; end: number }[] = [];
  let before: number[] = Array.from({ length: BEGIN }, () => 0);
  for (const [index, place] of places.entries()) {
    const likes = staves.map(({ strip, first }) => {
      const row = place + LOWER[first.sign ?? 'G'];
      return Array.from({ length: BEGIN + index * FAR + 1 }, (_, col) =>
        col < index * NEAR ? 0 : Math.max(...[-1, 0, 1].map((by) => likeOf(strip, mask, from + col, row + by))),
      );
    });
    const best = Array.from({ length: BEGIN + index * FAR }, (_, col) => {
      const start =
        index === 0 ? 0 : Math.max(-Infinity, ...before.slice(Math.max(0, col - FAR), Math.max(0, col - NEAR + 1)));
      const sum = likes.reduce((total, like) => total + Math.max(like[col] ?? 0, like[col + 1] ?? 0), 0);
      return start + sum / staves.length - least;
    });
    before = best;
    const score = Math.max(...best);
    all.push({ score, end: from + best.indexOf(score) + mask.cols });
    if (score < -least) break;
  }
  return all;
}

export interface Key {
  /** Sharps, or flats below zero. */
  readonly count: number;
  /** The column behind the last one; 0 without a key. */
  readonly end: number;
}

interface Likely extends Key {
  readonly score: number;
}

/** Every key that may stand on all staves of a system at once: in one alone a note may look like a flat. */
function likelyOf(staves: readonly Headed[], old: boolean): Likely[] {
  const known = staves.filter(({ first }) => first.sign !== null);
  if (known.length === 0) return [];
  return (old ? OLD : TODAY).flatMap((kind) =>
    chained(known, kind).map(({ score, end }, index) => ({ count: (index + 1) * kind.side, end, score })),
  );
}

const NONE: Key = { count: 0, end: 0 };
const likest = (all: readonly Likely[]): Likely | undefined => [...all].sort((a, b) => b.score - a.score)[0];

/** The key that is seen well in a system by itself. */
function seenIn(all: readonly Likely[]): Key {
  const best = likest(all);
  return best !== undefined && best.score > (best.count === -1 ? MORE.flat : MORE.any) ? best : NONE;
}

/** The key that a system has like the one above or below it. */
function sameIn(all: readonly Likely[], beside: readonly (Key | undefined)[]): Key {
  const enough = ({ count, score }: Likely): boolean => score > (Math.abs(count) === 1 ? SAME.one : SAME.more);
  return likest(all.filter((key) => enough(key) && beside.some((other) => other?.count === key.count))) ?? NONE;
}

/** The keys of a page's systems. */
export function keysOf(systems: readonly (readonly Headed[])[], old: boolean): Key[] {
  const all = systems.map((staves) => likelyOf(staves, old));
  const keys = all.map(seenIn);
  // One that is seen well helps to see the same one in the next system, and so on down the page and up again.
  const down = [...all.keys()];
  for (const index of [...down, ...down.toReversed()])
    if (keys[index]?.count === 0) keys[index] = sameIn(all[index] ?? [], [keys[index - 1], keys[index + 1]]);
  return keys;
}
