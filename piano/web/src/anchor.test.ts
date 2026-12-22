import { describe, expect, it } from 'vitest';
import { barNear, spotOf, systemNear } from './anchor.ts';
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

  it('find the nearest of what is there', () => {
    expect(systemNear(score, 2, 9000)).toBe(2);
    expect(systemNear(score, 7, 0)).toBe(2);
    expect(barNear(score, { page: 1, x: 0, y: 0 })).toBe(0);
    expect(barNear(score, { page: 1, x: 10_000, y: 14_000 })).toBe(5);
    expect(barNear(scoreOf([]), { page: 1, x: 0, y: 0 })).toBe(0);
  });

  it('work for a page nobody could read, by its halves', () => {
    const blind = scoreOf([{ ...pageOf([]) }, { ...pageOf([]) }]);
    expect(blind.bars.map((_, bar) => barNear(blind, spotOf(blind, bar)))).toEqual([0, 1, 2, 3]);
  });
});
