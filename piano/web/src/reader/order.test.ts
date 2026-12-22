import { describe, expect, it } from 'vitest';
import type { SheetPage } from '../paper/read.ts';
import { scoreOf, type Score } from '../score.ts';
import { pageOf } from '../test/pieces.ts';
import { hasUpbeat, repeating, walkOrder } from './order.ts';

/** One line of bars, closed where told, with brackets over some, the next line beginning with a number: then the first bar is short. */
function lineOf(count: number, closed: readonly number[], under: readonly number[] = [], number?: number): Score {
  const page = pageOf([0.2, 0.6]);
  const [system, last] = page.systems;
  if (system === undefined || last === undefined) throw new Error('a page of two systems was made');
  const at = (k: number): number => 0.2 + k * 0.08;
  const cuts = Array.from({ length: count + 1 }, (_, k) => ({
    x: k === 0 && number !== undefined ? 0.23 : at(k),
    opens: false,
    closes: closed.includes(k - 1),
  }));
  const brackets = under.map((bar) => ({ from: at(bar) + 0.002, to: at(bar) + 0.075 }));
  const systems: SheetPage['systems'] = [{ ...system, cuts, ...(under.length > 0 ? { brackets } : {}) }, last];
  return scoreOf([{ ...page, systems, numbers: number === undefined ? [] : [[], [number]] }]);
}
const all = { first: 1, repeats: true };
const once = { first: 1, repeats: false };

describe('the bars of a walk', () => {
  it('are played twice where a sign says so, or not when the owner leaves the repeats out', () => {
    const score = lineOf(4, [1]);
    expect(repeating(score)).toBe(true);
    expect(walkOrder(score, all, 0)).toEqual([0, 1, 0, 1, 2, 3, 4, 5, 6]);
    expect(walkOrder(score, once, 1)).toEqual([1, 2, 3, 4, 5, 6]);
    expect(repeating(lineOf(4, []))).toBe(false);
  });

  it('are those under the last ending only, without the repeats', () => {
    const score = lineOf(5, [2], [2, 3]);
    expect(walkOrder(score, all, 0)).toEqual([0, 1, 2, 0, 1, 3, 4, 5, 6, 7]);
    expect(walkOrder(score, once, 0)).toEqual([0, 1, 3, 4, 5, 6, 7]);
  });

  it('do not count the upbeat, neither at the beginning nor where a repeat goes back to it', () => {
    const score = lineOf(4, [2], [], 4);
    expect(hasUpbeat(score, all, 3)).toBe(true);
    expect(walkOrder(score, all, 0)).toEqual([1, 2, 1, 2, 3, 4, 5, 6]);
    expect(walkOrder(score, once, 2)).toEqual([2, 3, 4, 5, 6]);
  });

  it('begin with an upbeat when the owner calls the first bar 0, and with a whole bar when it is called anything else', () => {
    const counted = lineOf(4, []);
    expect([1, 0, 41].map((first) => hasUpbeat(counted, { first }, 0))).toEqual([false, true, false]);
    expect(walkOrder(counted, { ...all, first: 41 }, 0)).toEqual([0, 1, 2, 3, 4, 5, 6]);
    // The print seems to say 0, and the owner says 1.
    expect(hasUpbeat(lineOf(4, [], [], 4), { first: 2 }, 0)).toBe(false);
  });

  it('end with the movement they are in, and go back no further than to its beginning', () => {
    const score: Score = { ...lineOf(4, [3]), counted: [-1, 0, -1, 0, 1, 2, 3], begins: [0, 2] };
    expect(walkOrder(score, all, 0)).toEqual([1]);
    expect(walkOrder(score, all, 2)).toEqual([3, 3, 4, 5, 6]);
    expect(walkOrder(score, once, 5)).toEqual([5, 6]);
    // What the owner calls the first bar of the file says nothing about the second movement.
    expect(walkOrder(score, { ...once, first: 2 }, 0)).toEqual([0, 1]);
    expect(walkOrder(score, { ...once, first: 2 }, 2)).toEqual([3, 4, 5, 6]);
  });
});
