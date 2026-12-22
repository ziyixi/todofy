/** A piece as one row of systems and one row of bars, wherever its pages break. */
import { counted } from './numbers.ts';
import type { SheetPage } from './paper/read.ts';
import type { Span, SystemPlace } from './sheet/analyse.ts';

export interface ScoreSystem {
  readonly page: number;
  readonly place: SystemPlace;
  /** Its first bar, and how many it has. */
  readonly first: number;
  readonly count: number;
}

export interface Bar {
  readonly system: number;
  /** Its left and right end, in shares of the page's width. */
  readonly from: number;
  readonly to: number;
  readonly opens: boolean;
  readonly closes: boolean;
  /** Under a first or second ending: the time through the repeat it is played. Every time when it is missing. */
  readonly ending?: number;
}

export interface Score {
  readonly pages: readonly SheetPage[];
  readonly systems: readonly ScoreSystem[];
  readonly bars: readonly Bar[];
  /** What the print calls each bar, less one: `Piece.first` is added to it. */
  readonly counted: readonly number[];
  /** The first bar of each piece or movement in the file: where the numbers of the print begin again. */
  readonly begins: readonly number[];
  /** Whether staves were found; without any the pages are shown in halves. */
  readonly read: boolean;
}

/** The two halves of a page nobody could read, so that it still turns half by half. */
function halves({ ratio }: SheetPage): SystemPlace[] {
  return [0, 1].map((half) => ({
    left: 0,
    right: 1,
    head: 0,
    cuts: [0, 1].map((x) => ({ x, opens: false, closes: false })),
    box: { left: 0, right: 1, top: (half * ratio) / 2, bottom: ((half + 1) * ratio) / 2 },
    strange: [],
    staves: [],
  }));
}

/** A bracket by the first and the last bar under it, and whether it goes on to the end of that one. */
interface Ending {
  readonly from: number;
  readonly to: number;
  readonly whole: boolean;
}

function under({ from, to }: Span, { place, first, count }: ScoreSystem, bars: readonly Bar[]): Ending {
  const gap = place.staves[0]?.gap ?? 0;
  const own = bars.slice(first, first + count);
  const begins = own.findLastIndex((bar) => bar.from < from + 1.3 * gap);
  const ends = own.findLastIndex((bar) => bar.from < to - 2 * gap);
  const whole = (own[ends]?.to ?? Infinity) - to < 2 * gap;
  return { from: first + Math.max(0, begins), to: first + Math.max(0, ends), whole };
}

/**
 * The brackets of a piece. One that the end of a line breaks off goes on in the next line: under a new hook, or without
 * one as far as the sign that the next bracket stands behind. A second ending may end with its line, and does not.
 */
function endingsOf(systems: readonly ScoreSystem[], bars: readonly Bar[]): Ending[] {
  const all: Ending[] = [];
  for (const system of systems)
    for (const span of system.place.brackets ?? []) {
      const next = under(span, system, bars);
      const last = all.at(-1);
      const broken = last?.whole === true && last.to === system.first - 1 && bars[last.to]?.closes === false;
      const closing = bars.findIndex(({ closes }, bar) => closes && bar >= system.first);
      if (broken && next.from === system.first) all[all.length - 1] = { ...next, from: last.from };
      else if (broken && next.from === closing + 1 && bars[last.from - 1]?.closes !== true)
        all.splice(-1, 1, { ...last, to: closing }, next);
      else all.push(next);
    }
  return all;
}

/**
 * Finds the first and second endings: a bracket that goes on to where a repeat closes, and the next one right behind
 * that sign, in the same system or at the start of the next one. A bracket without its fellow is left alone, as the one
 * of a triplet is: played wrongly, a repeat is worse than one that is played as if there were no endings.
 */
function withEndings(systems: readonly ScoreSystem[], bars: readonly Bar[]): Bar[] {
  const all = [...bars];
  const endings = endingsOf(systems, bars);
  bars.forEach((bar, index) => {
    if (all[index]?.ending !== undefined) return;
    const ends: Ending[] = [];
    let next = endings.find(({ to }) => to === index);
    while (next !== undefined) {
      ends.push(next);
      const { to, whole } = next;
      next = whole && bars[to]?.closes === true ? endings.find(({ from }) => from === to + 1) : undefined;
    }
    if (ends.length < 2) return;
    ends.forEach(({ from, to }, time) => {
      for (let at = from; at <= to; at++) all[at] = { ...(all[at] ?? bar), ending: time + 1 };
    });
  });
  return all;
}

/** Whether the first bar of a system is shorter than the others in it, the clefs before it left out. */
function isShort(system: ScoreSystem | undefined, bars: readonly Bar[]): boolean {
  if (system === undefined) return true;
  const { first, count, place } = system;
  const [own, ...others] = bars.slice(first, first + count).map(({ from, to }) => to - Math.max(from, place.head));
  const middle = others.sort((a, b) => a - b)[others.length >> 1];
  return middle === undefined || (own ?? 0) < 0.9 * middle;
}

export function scoreOf(pages: readonly SheetPage[]): Score {
  const read = pages.some(({ systems }) => systems.length > 0);
  const systems: ScoreSystem[] = [];
  const bars: Bar[] = [];
  pages.forEach((page, index) => {
    for (const place of read ? page.systems : halves(page)) {
      const first = bars.length;
      place.cuts.slice(1).forEach((cut, k) => {
        const before = place.cuts[k];
        bars.push({
          system: systems.length,
          from: before?.x ?? place.left,
          to: cut.x,
          opens: before?.opens === true,
          closes: cut.closes,
        });
      });
      systems.push({ page: index, place, first, count: bars.length - first });
    }
  });
  const seen = systems.map(() => [] as readonly number[]);
  if (read) pages.flatMap((page) => page.numbers).forEach((numbers, index) => (seen[index] = numbers));
  const firsts = systems.map(({ first }) => first);
  const numbers = counted(seen, firsts, bars.length, (index) => isShort(systems[index], bars));
  const begins = numbers.flatMap((number, bar) => (number < (numbers[bar - 1] ?? Infinity) ? [bar] : []));
  return { pages, systems, bars: withEndings(systems, bars), read, counted: numbers, begins };
}

/**
 * The number of a bar as the owner reads it: the print's own, moved so that the piece begins with `first`. A second
 * piece or movement in the file keeps the print's: only the print tells that it begins there. None begins below 0: an
 * upbeat that the owner had called 0 may be one that a newer reading finds by itself.
 */
export const numberOf = ({ counted, begins }: Score, { first }: { readonly first: number }, bar: number): number =>
  (counted[bar] ?? bar) + (bar < (begins[1] ?? Infinity) ? Math.max(first, -(counted[0] ?? 0)) : 1);

/** The first and the last bar of the piece or movement that a bar belongs to. */
export function movementOf({ begins, bars }: Score, bar: number): readonly [from: number, to: number] {
  const next = begins.find((at) => at > bar) ?? bars.length;
  return [begins.findLast((at) => at <= bar) ?? 0, next - 1];
}

/** Which ending a bar stands under, 0 for none. */
const endingOf = (bar: Bar | undefined): number => bar?.ending ?? 0;

/**
 * The bars in the order they are played: what a repeat sign closes is played again from where the repeat opened, and
 * the second time the first ending is left out. With an end given it is a passage, and nothing before `from` is played.
 */
export function playingOrder(bars: readonly Bar[], from = 0, end?: number): number[] {
  if (end !== undefined) return orderOf(bars, from, end);
  // Begun in the middle it goes on as the whole piece does, back to a repeat sign before that too.
  const whole = orderOf(bars, 0, bars.length - 1);
  return whole.slice(Math.max(whole.indexOf(from), 0));
}

function orderOf(bars: readonly Bar[], from: number, to: number): number[] {
  const order: number[] = [];
  const again = new Set<number>();
  let opened = from;
  let time = 1;
  let at = from;
  while (at <= to) {
    const bar = bars[at];
    if (bar === undefined) break;
    const ending = endingOf(bar);
    if (bar.opens && at !== opened) [opened, time] = [at, 1];
    if (ending > 0 && ending < time) {
      at++;
      continue;
    }
    order.push(at);
    const next = at < to ? endingOf(bars[at + 1]) : 0;
    if (ending > 0 && next === ending + 1) [at, time] = [opened, next];
    else if (ending === 0 && bar.closes && !again.has(at)) {
      again.add(at);
      at = opened;
    } else {
      // Where a repeat is over the next part begins, whether or not a sign opens it.
      if (ending > 0 ? next !== ending : bar.closes) [opened, time] = [at + 1, 1];
      at++;
    }
  }
  return order;
}
