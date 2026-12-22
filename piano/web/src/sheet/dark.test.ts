import { describe, expect, it } from 'vitest';
import { Page } from '../test/page.ts';
import { analyse } from './analyse.ts';
import { litOf } from './dark.ts';
import { inkOf } from './ink.ts';

/** Two systems for the piano; in the first one a repeat ends where the next one begins. */
const page = new Page(1500);
for (const [top, bars] of [
  [230, [380, 560, 800]],
  [700, [600]],
] as const) {
  const lines = page.grand(top);
  [lines.left + 5 * page.gap, ...bars].forEach((x, k) => page.notes(lines, x, bars[k] ?? lines.right - 40));
  for (const x of bars) page.bar(x, lines);
  if (top === 230) page.repeat(560, lines, -1).repeat(562, lines, 1);
  page.bar(lines.right - 2, lines);
}

/** The page with 300 points beside it on both sides, dark or not from so near its staves on. */
const lying = (dark: boolean): Page => {
  const wide = new Page(1500, 300).beside(page).beside(new Page(1500, 300));
  return dark ? wide.fill(0, 0, 372, 1500).fill(1348, 0, 1700, 1500) : wide;
};

describe('a table beside the page', () => {
  it('is taken out, and nothing of the music is', () => {
    const [bare, dark] = [inkOf(lying(false).grey), inkOf(lying(true).grey)];
    const lit = litOf(dark, page.gap);
    const lost = bare.on.reduce((sum, ink, at) => sum + (ink === 1 && lit.on[at] === 0 ? 1 : 0), 0);
    const left = lit.on.reduce((sum, ink, at) => sum + (ink === 1 && bare.on[at] === 0 ? 1 : 0), 0);
    expect(lost + left).toBeLessThan(0.002 * bare.on.reduce((sum, ink) => sum + ink, 0));
  });

  it('is no part of the staves that end near it', () => {
    for (const slope of [0.01, -0.01]) {
      const [bare, dark] = [false, true].map((table) => analyse(lying(table).leaning(slope).grey).systems);
      expect(dark?.map(({ cuts }) => cuts.length)).toEqual(bare?.map(({ cuts }) => cuts.length));
      dark?.forEach((system, k) => {
        expect(Math.abs(system.left - (bare?.[k]?.left ?? 0)) * 1700).toBeLessThan(page.gap);
        expect(Math.abs(system.right - (bare?.[k]?.right ?? 0)) * 1700).toBeLessThan(2 * page.gap);
      });
    }
  });

  it('is not looked for in vain: a page without one stays what it is', () => {
    for (const plain of [page, page.leaning(0.012), page.shaded()]) {
      const ink = inkOf(plain.grey);
      expect(litOf(ink, page.gap)).toBe(ink);
    }
  });
});
