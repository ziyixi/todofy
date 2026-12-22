import { describe, expect, it } from 'vitest';
import { barNear, barsOf, spotOf, systemNear } from './anchor.ts';
import { scoreOf } from './score.ts';
import { pageOf } from './test/pieces.ts';

const score = scoreOf([pageOf([0.2, 0.6]), pageOf([0.2])]);

describe('a bar and its place', () => {
  it('lead to each other for every bar', () => {
    expect(score.bars.map((_, bar) => barNear(score, spotOf(score, bar)))).toEqual([0, 1, 2, 3, 4, 5, 6, 7, 8]);
  });

  it('stay together when the page is read a little differently', () => {
    const later = scoreOf([pageOf([0.203, 0.597]), pageOf([0.198])]);
    expect(score.bars.map((_, bar) => barNear(later, spotOf(score, bar)))).toEqual([0, 1, 2, 3, 4, 5, 6, 7, 8]);
  });

  it('lead to each other where two pages lie side by side, their systems at the same height', () => {
    const { systems, ...page } = pageOf([0.2, 0.6]);
    const half = (from: number) =>
      systems.map((system) => ({
        ...system,
        left: from + system.left / 2,
        cuts: system.cuts.map((cut) => ({ ...cut, x: from + cut.x / 2 })),
      }));
    const two = scoreOf([{ ...page, gutter: 0.5, systems: [...half(0), ...half(0.5)] }]);
    expect(two.bars.map((_, bar) => barNear(two, spotOf(two, bar)))).toEqual(two.bars.map((_, bar) => bar));
    expect([1000, 6000].map((x) => systemNear(two, { page: 1, x, y: 6000 }))).toEqual([1, 3]);
  });

  it('find the nearest of what is there', () => {
    expect(systemNear(score, { page: 2, x: 0, y: 9000 })).toBe(2);
    expect(systemNear(score, { page: 7, x: 0, y: 0 })).toBe(2);
    expect(barNear(score, { page: 1, x: 0, y: 0 })).toBe(0);
    expect(barNear(score, { page: 1, x: 10_000, y: 14_000 })).toBe(5);
    expect(barNear(scoreOf([]), { page: 1, x: 0, y: 0 })).toBe(0);
  });

  it('begin a passage with the bar that is read first, whichever end it was kept with', () => {
    const [from, to] = [spotOf(score, 2), spotOf(score, 7)];
    expect(barsOf(score, { from, to })).toEqual([2, 7]);
    expect(barsOf(score, { from: to, to: from })).toEqual([2, 7]);
  });

  it('work for a page nobody could read, by its halves', () => {
    const blind = scoreOf([{ ...pageOf([]) }, { ...pageOf([]) }]);
    expect(blind.bars.map((_, bar) => barNear(blind, spotOf(blind, bar)))).toEqual([0, 1, 2, 3]);
  });
});
