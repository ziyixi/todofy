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

interface Seen {
  readonly system: number;
  readonly number: number;
}

/** Whether one number can follow another with so many bars between them, some of which were not found or are halves. */
const follows = (grown: number, bars: number): boolean =>
  grown > 0 && grown >= bars * 0.6 - 2 && grown <= bars * 1.4 + 2;

/** The longest run of numbers that grow as the bars do. Over the first system a number is the page's, if any. */
function believed(seen: readonly (readonly number[])[], firsts: readonly number[]): Seen[] {
  const all = seen.flatMap((numbers, system) => (system === 0 ? [] : numbers.map((number) => ({ system, number }))));
  const runs: Seen[][] = [];
  for (const one of all) {
    let best: Seen[] = [];
    runs.forEach((run) => {
      const last = run.at(-1);
      if (last === undefined || last.system >= one.system || run.length <= best.length) return;
      const bars = (firsts[one.system] ?? 0) - (firsts[last.system] ?? 0);
      if (follows(one.number - last.number, bars)) best = run;
    });
    runs.push([...best, one]);
  }
  return runs.reduce((longest, run) => (run.length > longest.length ? run : longest), []);
}

/** The number before the first one seen: a piece begins with 1, or with 0 for an upbeat; an excerpt with any other. */
function beginning(first: Seen, bars: number): number {
  const counted = first.number - bars;
  return counted > 1 + bars * 0.4 ? counted : Math.min(1, Math.max(0, counted));
}

/**
 * What the print calls every bar, less one; without numbers to go by, simply how many bars come before it. `seen` has
 * the numbers at the head of each system, `firsts` each system's first bar, `count` is how many bars there are.
 */
export function counted(seen: readonly (readonly number[])[], firsts: readonly number[], count: number): number[] {
  const plain = Array.from({ length: count }, (_, bar) => bar);
  const run = believed(seen, firsts);
  const [first] = run;
  const others = firsts.length - 1;
  if (first === undefined || run.length < Math.max(Math.min(2, others), others * 0.4)) return plain;
  const before = firsts[first.system] ?? 0;
  if (run.length === 1 && !follows(first.number - 1, before)) return plain;
  const starts = [
    { bar: 0, number: beginning(first, before) },
    ...run.map(({ system, number }) => ({ bar: firsts[system] ?? 0, number })),
  ];
  let at = 0;
  return plain.map((bar) => {
    while (starts[at + 1] !== undefined && (starts[at + 1]?.bar ?? 0) <= bar) at++;
    const from = starts[at] ?? { bar: 0, number: 1 };
    const next = starts[at + 1]?.number ?? Infinity;
    return Math.min(from.number + bar - from.bar, next - 1) - 1;
  });
}
