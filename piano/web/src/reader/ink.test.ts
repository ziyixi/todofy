import { describe, expect, it } from 'vitest';
import { liesIn, passes, pathOf, thinned } from './ink.ts';

describe('thinned', () => {
  it('leaves out what nobody would see', () => {
    const straight = Array.from({ length: 50 }, (_, k) => [k * 10, 100 + (k % 2)]).flat();
    expect(thinned(straight)).toEqual([0, 100, 490, 101]);
  });

  it('keeps every turn', () => {
    expect(thinned([0, 0, 50, 0.4, 100, 0, 100, 50, 100, 100])).toEqual([0, 0, 100, 0, 100, 100]);
  });

  it('keeps a dot, and closes a circle', () => {
    expect(thinned([12.4, 7.6])).toEqual([12, 8]);
    const circle = Array.from({ length: 101 }, (_, k) => [
      100 * Math.cos((k * Math.PI) / 50),
      100 * Math.sin((k * Math.PI) / 50),
    ]).flat();
    const kept = thinned(circle);
    expect(kept.length).toBeGreaterThan(20);
    expect(kept.length).toBeLessThan(80);
    expect(kept.slice(0, 2)).toEqual([100, 0]);
  });

  it('never makes a line the server would refuse', () => {
    const wild = Array.from({ length: 9000 }, (_, k) => [k, (k * 7919) % 400]).flat();
    expect(thinned(wild).length).toBeLessThanOrEqual(4000);
  });
});

it('draws a path through the points, and a dot for one', () => {
  expect(pathOf([])).toBe('');
  expect(pathOf([1, 2])).toBe('M1 2l1 0');
  expect(pathOf([0, 0, 10, 0, 20, 10])).toBe('M0 0Q10 0 15 5L20 10');
});

it('finds a line between its points too', () => {
  expect(passes([0, 0, 1000, 0], 500, 30, 80)).toBe(true);
  expect(passes([0, 0, 1000, 0], 500, 90, 80)).toBe(false);
  expect(passes([5, 5], 5, 6, 80)).toBe(true);
});

it('shows a line in the row it was written in, and a long one in both that it runs through', () => {
  const [before, after] = [
    [-Infinity, 5000],
    [4900, Infinity],
  ] as const;
  const seen = (points: readonly number[]): boolean[] => [before, after].map(([from, to]) => liesIn(points, from, to));
  expect(seen([4600, 10])).toEqual([true, false]);
  expect(seen([6000, 10, 6000, 90])).toEqual([false, true]);
  expect(seen([4200, 10, 4950, 20])).toEqual([true, false]);
  expect(seen([3000, 10, 7000, 20])).toEqual([true, true]);
});
