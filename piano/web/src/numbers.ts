/**
 * Bar numbers as the print has them. A score set by a program carries the number at the head of a system as text, so
 * bars are called what the page calls them, also after an upbeat or a bar that a repeat parts in two. Fingerings and
 * page numbers are digits as well: only numbers that grow from system to system as its bars do are believed.
 */
import type { SystemPlace } from './sheet/analyse.ts';

/** A piece of the page's text: its left end and its baseline, in shares of the page's width. */
export interface Word {
  readonly text: string;
  readonly x: number;
  readonly y: number;
}

/** The numbers standing at the head of a system, over its first staff. */
export function numbersAt({ left, head, staves }: SystemPlace, words: readonly Word[]): number[] {
  const [first] = staves;
  if (first === undefined) return [];
  const { y, gap } = first;
  return words
    .filter((word) => word.x > left - 5 * gap && word.x < head && word.y < y && word.y > y - 9 * gap)
    .map(({ text }) => /^[[(]?(\d{1,4})[\])]?$/.exec(text)?.[1])
    .filter((digits) => digits !== undefined)
    .map(Number);
}

/** Whether one number can follow another with so many bars between them, some of which were not found or are halves. */
const follows = (grown: number, bars: number): boolean =>
  grown > 0 && grown >= bars * 0.6 - 2 && grown <= bars * 1.4 + 2;

/** A number that is believed, and the way to it: the one before it, or the system that its count begins with. */
interface Seen {
  readonly system: number;
  readonly number: number;
  readonly before: Seen | undefined;
  readonly begins?: number;
  /** How many numbers the way has, less what its counts cost. */
  readonly worth: number;
}

/**
 * What it costs to begin a count, in numbers. A single one can begin it when it fits to the bar and hardly a system
 * before it is without its number, as in a book of pieces of two lines each; the worse the first one fits, the more
 * others have to speak for it. A fingering or the number of a page begins none: the numbers after it would be lost.
 */
const costOf = (number: number, bars: number, without: number): number =>
  0.8 + 0.1 * without + 0.6 * Math.max(0, number - bars - 1, bars - number);

/**
 * The most numbers that grow as the bars do. A file may hold several pieces or movements that each count from 1: such a
 * count begins with any system from which its first number is as far as it says. Over the first system of the file a
 * number is the page's, if any.
 */
function believed(seen: readonly (readonly number[])[], firsts: readonly number[]): Seen | undefined {
  const between = (from: number, to: number): number => (firsts[to] ?? 0) - (firsts[from] ?? 0);
  const all: Seen[] = [];
  /** The best way that ends before each system. */
  const best: (Seen | undefined)[] = [undefined];
  seen.forEach((numbers, system) => {
    const here = system === 0 ? [] : numbers;
    for (const number of here) {
      const bars = between(0, system);
      const fits = number > bars || follows(number - 1, bars);
      let way: Seen = { system, number, before: undefined, begins: 0, worth: fits ? 1 : -0.2 };
      for (const before of all)
        if (before.system < system && before.worth + 1 > way.worth)
          if (follows(number - before.number, between(before.system, system)))
            way = { system, number, before, worth: before.worth + 1 };
      for (let begins = system - 1; begins > 0; begins--) {
        const own = between(begins, system);
        const before = best[begins];
        const worth = (before?.worth ?? 0) + 1 - costOf(number, own, system - begins - 1);
        if (follows(number, own) && worth > way.worth) way = { system, number, before, begins, worth };
      }
      all.push(way);
    }
    best.push(all.reduce<Seen | undefined>((most, one) => (one.worth > (most?.worth ?? 0) ? one : most), undefined));
  });
  return best.at(-1);
}

/**
 * The number before the first one seen: a piece begins with 1, or with 0 for an upbeat; an excerpt with any other. A
 * first bar as wide as the others is no upbeat: then a bar too many was found, as where a stem runs through both staves.
 */
function beginning({ number, begins }: Seen, bars: number, short: boolean): number {
  const counted = number - bars;
  return begins === 0 && counted > 1 + bars * 0.4 ? counted : Math.min(1, Math.max(short ? 0 : 1, counted));
}

/**
 * What the print calls every bar, less one; without numbers to go by, simply how many bars come before it. `seen` has
 * the numbers at the head of each system, `firsts` each system's first bar, `count` is how many bars there are, and
 * `short` tells whether the first bar of a system is short enough for an upbeat.
 */
export function counted(
  seen: readonly (readonly number[])[],
  firsts: readonly number[],
  count: number,
  short: (system: number) => boolean = () => true,
): number[] {
  const plain = Array.from({ length: count }, (_, bar) => bar);
  const first = (system: number): number => firsts[system] ?? 0;
  /** Where a number is known, and the first one that the bars after it cannot have. */
  const known: { bar: number; number: number; end: number }[] = [];
  let numbers = 0;
  let counts = 0;
  let end = Infinity;
  for (let one = believed(seen, firsts); one !== undefined; one = one.before) {
    const { system, number, begins } = one;
    known.unshift({ bar: first(system), number, end });
    numbers++;
    end = number;
    if (begins === undefined) continue;
    const bars = first(system) - first(begins);
    if (one.before === undefined && begins === 0 && numbers === 1 && !follows(number - 1, bars)) return plain;
    known.unshift({ bar: first(begins), number: beginning(one, bars, short(begins)), end });
    counts++;
    end = Infinity;
  }
  const least = Math.max(Math.min(2, seen.length - 1), (seen.length - Math.max(1, counts)) * 0.4);
  if (known.length === 0 || numbers < least) return plain;
  if (known[0]?.bar !== 0) known.unshift({ bar: 0, number: 1, end: Infinity });
  let at = 0;
  return plain.map((bar) => {
    while ((known[at + 1]?.bar ?? Infinity) <= bar) at++;
    const from = known[at] ?? { bar: 0, number: 1, end: Infinity };
    return Math.min(from.number + bar - from.bar, from.end - 1) - 1;
  });
}
