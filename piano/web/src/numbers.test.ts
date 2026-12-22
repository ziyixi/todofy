import { describe, expect, it } from 'vitest';
import { counted, numbersAt } from './numbers.ts';
import type { SystemPlace } from './sheet/analyse.ts';

const system: SystemPlace = {
  left: 0.05,
  right: 0.95,
  head: 0.12,
  cuts: [],
  box: { left: 0.04, right: 0.96, top: 0.1, bottom: 0.3 },
  strange: [],
  staves: [
    { y: 0.15, gap: 0.006 },
    { y: 0.22, gap: 0.006 },
  ],
};

describe('numbers at the head of a system', () => {
  it('are digits over its first staff, also in brackets', () => {
    const words = [
      { text: '31', x: 0.04, y: 0.14 },
      { text: '[31]', x: 0.05, y: 0.12 },
      { text: 'Allegro', x: 0.05, y: 0.13 },
      { text: '3', x: 0.4, y: 0.14 },
      { text: '2', x: 0.05, y: 0.05 },
      { text: '5', x: 0.05, y: 0.2 },
    ];
    expect(numbersAt(system, words)).toEqual([31, 31]);
  });
});

/** Systems of `bars` bars each. */
const firsts = (systems: number, bars: number): number[] => Array.from({ length: systems }, (_, k) => k * bars);
const names = (seen: number[][], bars: number): number[] =>
  counted(seen, firsts(seen.length, bars), seen.length * bars).map((n) => n + 1);

describe('what a bar is called', () => {
  it('is its place in the piece when the print says nothing', () => {
    expect(names([[], [], []], 2)).toEqual([1, 2, 3, 4, 5, 6]);
    expect(names([[], [7], []], 2)).toEqual([1, 2, 3, 4, 5, 6]);
  });
  it('is 0 for an upbeat', () => {
    expect(names([[], [4], [8]], 4)).toEqual([0, 1, 2, 3, 4, 5, 6, 7, 8, 9, 10, 11]);
  });
  it('never runs into the next number seen, where a repeat parts a bar in two', () => {
    expect(names([[], [4], [7], [11]], 4).slice(4, 9)).toEqual([4, 5, 6, 6, 7]);
  });
  it('is not misled by fingerings and page numbers', () => {
    expect(names([[2], [5, 1], [3, 9], [13, 4]], 4)).toEqual(Array.from({ length: 16 }, (_, k) => k + 1));
  });
  it('believes a single number in a piece of two systems when it fits', () => {
    expect(names([[], [4]], 4)[0]).toBe(0);
    expect(names([[], [31]], 4)[0]).toBe(1);
  });
  it('goes on from a system whose number is missing', () => {
    expect(names([[], [5], [], [13]], 4).slice(8, 13)).toEqual([9, 10, 11, 12, 13]);
  });
  it('begins where an excerpt does', () => {
    expect(names([[57], [61], [65]], 4).slice(0, 5)).toEqual([57, 58, 59, 60, 61]);
    expect(names([[], [61], [65]], 4).slice(0, 5)).toEqual([57, 58, 59, 60, 61]);
  });
});

/** What the first bar of each system is called. */
const heads = (seen: number[][], bars: number): number[] => names(seen, bars).filter((_, bar) => bar % bars === 0);

describe('several pieces or movements in one file', () => {
  it('are each counted from 1, the longest wherever it stands', () => {
    const [short, long] = [
      [[], [5], [9]],
      [[], [5], [9], [13], [17]],
    ];
    expect(heads([...short, ...long, ...short], 4)).toEqual([1, 5, 9, 1, 5, 9, 13, 17, 1, 5, 9]);
    expect(names([...short, ...long], 4).slice(8, 14)).toEqual([9, 10, 11, 12, 1, 2]);
  });
  it('may each begin with an upbeat', () => {
    expect(heads([[], [4], [8], [], [4], [8]], 4)).toEqual([0, 4, 8, 0, 4, 8]);
  });
  it('may be of two lines each, with a single number', () => {
    expect(heads([[], [5], [], [5], [], [5]], 4)).toEqual([1, 5, 1, 5, 1, 5]);
  });
  it('may print the 1 as well, or miss a number', () => {
    expect(heads([[], [5], [9], [1], [5], [9]], 4)).toEqual([1, 5, 9, 1, 5, 9]);
    expect(heads([[], [5], [9], [13], [], [], [9]], 4)).toEqual([1, 5, 9, 13, 1, 5, 9]);
  });
  it('may begin with one that has no numbers', () => {
    expect(heads([[], [], [], [], [5], [9], [13], [17]], 4)).toEqual([1, 5, 9, 1, 5, 9, 13, 17]);
  });
  it('are not made up from a number that was misread, or missed where a fingering stands', () => {
    const print = [[], [5], [9], [13], [17], [21], [25], [29]];
    for (let system = 1; system < print.length; system++)
      for (const wrong of [[], [1], [2], [3], [4], [5], [6], [system], [system * 4 + 71]]) {
        const called = heads(print.with(system, wrong), 4);
        expect(called.toSorted((a, b) => a - b)).toEqual(called);
        expect(called.slice(system + 1)).toEqual([5, 9, 13, 17, 21, 25, 29].slice(system));
      }
  });
});
