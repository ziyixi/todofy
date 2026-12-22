import { describe, expect, it } from 'vitest';
import { numberOf, playingOrder, scoreOf, type Bar } from './score.ts';
import type { SheetPage } from './paper/read.ts';
import { pageOf } from './test/pieces.ts';

describe('a score', () => {
  it('is one row of bars over all its pages', () => {
    const { systems, bars, read } = scoreOf([pageOf([0.2, 0.6]), pageOf([0.2])]);
    expect(read).toBe(true);
    expect(systems.map(({ page, first, count }) => [page, first, count])).toEqual([
      [0, 0, 3],
      [0, 3, 3],
      [1, 6, 3],
    ]);
    expect(bars.map(({ system }) => system)).toEqual([0, 0, 0, 1, 1, 1, 2, 2, 2]);
  });

  it('calls its bars what the print does, moved by what the owner said', () => {
    const score = scoreOf([
      { ...pageOf([0.2, 0.6]), numbers: [[], [3]] },
      { ...pageOf([0.2]), numbers: [[6]] },
    ]);
    const names = (first: number): number[] => score.bars.map((_, bar) => numberOf(score, { first }, bar));
    expect(names(1)).toEqual([0, 1, 2, 3, 4, 5, 6, 7, 8]);
    expect(names(41)).toEqual([40, 41, 42, 43, 44, 45, 46, 47, 48]);
  });

  it('calls an upbeat 0 that the owner had called 0 before the print was believed', () => {
    const score = scoreOf([
      { ...pageOf([0.2, 0.6]), numbers: [[], [3]] },
      { ...pageOf([0.2]), numbers: [[6]] },
    ]);
    expect([0, 1, 2].map((bar) => numberOf(score, { first: 0 }, bar))).toEqual([0, 1, 2]);
  });

  it('takes no first bar for an upbeat that is as wide as the others: a bar too many was found', () => {
    const page = { ...lineOf(4, [], []), numbers: [[]] };
    const next = { ...lineOf(4, [], []), numbers: [[4]] };
    const names = (pages: readonly SheetPage[]): number[] => {
      const score = scoreOf(pages);
      return score.bars.map((_, bar) => numberOf(score, { first: 1 }, bar));
    };
    expect(names([page, next])).toEqual([1, 2, 3, 3, 4, 5, 6, 7]);
    const [system] = page.systems;
    if (system === undefined) throw new Error('a page of one system was made');
    const cuts = system.cuts.map((cut, k) => (k === 1 ? { ...cut, x: 0.25 } : cut));
    expect(names([{ ...page, systems: [{ ...system, cuts }] }, next])).toEqual([0, 1, 2, 3, 4, 5, 6, 7]);
  });
});

/** Bars by their repeat signs: `(` opens one, `)` closes one. */
const row = (signs: string): Bar[] =>
  [...signs].map((sign, k) => ({ system: 0, from: k, to: k + 1, opens: sign === '(', closes: sign === ')' }));

/** One system of bars from 0.2 on, 0.1 each, closed where told, with brackets over some of them. */
function lineOf(count: number, closed: readonly number[], brackets: readonly (readonly [number, number])[]): SheetPage {
  const page = pageOf([0.2]);
  const [system] = page.systems;
  if (system === undefined) throw new Error('a page of one system was made');
  const cuts = Array.from({ length: count + 1 }, (_, k) => ({
    x: 0.2 + k * 0.1,
    opens: false,
    closes: closed.includes(k - 1),
  }));
  const spans = brackets.map(([first, last]) => ({ from: 0.202 + first * 0.1, to: 0.295 + last * 0.1 }));
  return { ...page, systems: [{ ...system, cuts, ...(spans.length > 0 ? { brackets: spans } : {}) }] };
}
const playedOf = (...pages: readonly SheetPage[]): number[] => playingOrder(scoreOf(pages).bars);

describe('first and second endings', () => {
  it('are played one after the other, each behind the repeat', () => {
    const page = lineOf(
      5,
      [2],
      [
        [2, 2],
        [3, 3],
      ],
    );
    expect(scoreOf([page]).bars.map(({ ending }) => ending)).toEqual([undefined, undefined, 1, 2, undefined]);
    expect(playedOf(page)).toEqual([0, 1, 2, 0, 1, 3, 4]);
  });

  it('may be longer than a bar, close both, and be three', () => {
    const both = [
      [1, 2],
      [3, 4],
    ] as const;
    expect(playedOf(lineOf(6, [2, 4], both))).toEqual([0, 1, 2, 0, 3, 4, 5]);
    const three = [
      [1, 1],
      [2, 2],
      [3, 3],
    ] as const;
    expect(playedOf(lineOf(5, [1, 2], three))).toEqual([0, 1, 0, 2, 0, 3, 4]);
  });

  it('may stand on two lines, or two pages', () => {
    expect(playedOf(lineOf(3, [2], [[2, 2]]), lineOf(3, [], [[0, 0]]))).toEqual([0, 1, 2, 0, 1, 3, 4, 5]);
  });

  it('may be broken by the end of a line, and go on with a hook or without', () => {
    const first = lineOf(3, [], [[2, 2]]);
    const hooked = [
      [0, 0],
      [1, 1],
    ] as const;
    expect(playedOf(first, lineOf(3, [0], hooked))).toEqual([0, 1, 2, 3, 0, 1, 4, 5]);
    expect(playedOf(first, lineOf(3, [0], [[1, 1]]))).toEqual([0, 1, 2, 3, 0, 1, 4, 5]);
    // A second ending that ends with its line does not run on into the next repeat.
    const both = [
      [1, 1],
      [2, 2],
    ] as const;
    expect(playedOf(lineOf(3, [1], both), lineOf(3, [1], [[2, 2]]))).toEqual([0, 1, 0, 2, 3, 4, 3, 4, 5]);
  });

  it('are not the brackets of triplets, which end inside of a bar', () => {
    const triplets = (page: SheetPage): SheetPage => ({
      ...page,
      systems: page.systems.map((system) => ({
        ...system,
        brackets: system.cuts.slice(0, -1).map(({ x }) => ({ from: x + 0.01, to: x + 0.055 })),
      })),
    });
    expect(playedOf(triplets(lineOf(3, [2], [])), triplets(lineOf(3, [], [])))).toEqual([0, 1, 2, 0, 1, 2, 3, 4, 5]);
  });

  it('belong to their own repeat: the next one is played as if there were none', () => {
    const page = lineOf(
      6,
      [1, 4],
      [
        [1, 1],
        [2, 2],
      ],
    );
    expect(playedOf(page)).toEqual([0, 1, 0, 2, 3, 4, 3, 4, 5]);
  });

  it('are not a bracket without its fellow, or one that ends where nothing closes', () => {
    expect(playedOf(lineOf(4, [2], [[2, 2]]))).toEqual([0, 1, 2, 0, 1, 2, 3]);
    const apart = [
      [1, 1],
      [2, 2],
    ] as const;
    expect(playedOf(lineOf(4, [3], apart))).toEqual([0, 1, 2, 3, 0, 1, 2, 3]);
  });

  it('do not lead out of a passage that ends with the first of them', () => {
    const { bars } = scoreOf([
      lineOf(
        5,
        [2],
        [
          [2, 2],
          [3, 3],
        ],
      ),
    ]);
    expect(playingOrder(bars, 1, 2)).toEqual([1, 2]);
    expect(playingOrder(bars, 1, 3)).toEqual([1, 2, 1, 3]);
    expect(playingOrder(bars, 3, 4)).toEqual([3, 4]);
  });

  it('are none in a piece that was kept before they were looked for', () => {
    expect(playedOf(lineOf(4, [2], []))).toEqual([0, 1, 2, 0, 1, 2, 3]);
  });
});

describe('the order bars are played in', () => {
  it('plays what a repeat sign closes twice, from where it opened', () => {
    expect(playingOrder(row('--)-'))).toEqual([0, 1, 2, 0, 1, 2, 3]);
    expect(playingOrder(row('-(-)-'))).toEqual([0, 1, 2, 3, 1, 2, 3, 4]);
    expect(playingOrder(row('-)-)'))).toEqual([0, 1, 0, 1, 2, 3, 2, 3]);
  });
  it('begins and ends where it is told', () => {
    expect(playingOrder(row('-----'), 1, 3)).toEqual([1, 2, 3]);
    expect(playingOrder(row('-(--)'), 2, 4)).toEqual([2, 3, 4, 2, 3, 4]);
  });
  it('goes back to the repeat sign, also when it began behind it', () => {
    expect(playingOrder(row('-(--)-'), 3)).toEqual([3, 4, 1, 2, 3, 4, 5]);
    expect(playingOrder(row('---)-'), 2)).toEqual([2, 3, 0, 1, 2, 3, 4]);
    expect(playingOrder(row('-)--)-'), 3)).toEqual([3, 4, 2, 3, 4, 5]);
    const page = lineOf(
      5,
      [2],
      [
        [2, 2],
        [3, 3],
      ],
    );
    expect(playingOrder(scoreOf([page]).bars, 1)).toEqual([1, 2, 0, 1, 3, 4]);
    expect(playingOrder(scoreOf([page]).bars, 3)).toEqual([3, 4]);
  });
  it('goes on with the endings as the whole piece does', () => {
    const later = lineOf(
      6,
      [1, 4],
      [
        [1, 1],
        [2, 2],
      ],
    );
    expect(playingOrder(scoreOf([later]).bars, 3)).toEqual([3, 4, 3, 4, 5]);
    const three = lineOf(
      6,
      [2, 3],
      [
        [2, 2],
        [3, 3],
        [4, 4],
      ],
    );
    expect(playingOrder(scoreOf([three]).bars, 3)).toEqual([3, 0, 1, 4, 5]);
  });
});
