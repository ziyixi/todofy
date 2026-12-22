import { describe, expect, it } from 'vitest';
import { Page } from '../test/page.ts';
import { analyse } from './analyse.ts';
import { even } from './even.ts';
import { inkOf, type Grey } from './ink.ts';

/** Two systems for the piano with their clefs, and notes in their bars. */
function music(): Page {
  const page = new Page(1500);
  for (const [top, bars] of [
    [230, [380, 560, 800]],
    [700, [600]],
  ] as const) {
    const lines = page.staff(top);
    page.staff(top + 154);
    const both = { ...lines, tops: [top, top + 154] };
    page
      .bar(lines.left, both)
      .sign('G', lines.left + 12, top)
      .sign('F', lines.left + 12, top + 154);
    [lines.left + 5 * page.gap, ...bars].forEach((x, k) => page.notes(both, x, bars[k] ?? lines.right - 40));
    for (const x of bars) page.bar(x, both);
    page.bar(lines.right - 2, both);
  }
  return page;
}

const page = music();
const full = (): number => 1;
/** Light that falls off towards a fold at column `x`, where next to nothing of it is left. */
const fold =
  (at: number, left = 0.12, wide = 90) =>
  (x: number): number =>
    1 - (1 - left) * Math.exp(-Math.abs(x - at) / wide);

/** How much of the ink of one picture is none on the other, and the other way round. */
function apart(one: Grey, other: Grey): number {
  const [a, b] = [inkOf(one).on, inkOf(other).on];
  const all = a.reduce((sum, ink) => sum + ink, 0);
  return a.reduce((sum, ink, at) => sum + Number(ink !== b[at]), 0) / all;
}
/** The clefs that are known, system by system. */
const clefs = (grey: Grey): string[] =>
  analyse(grey).systems.map(({ clefs: signs = [] }) => signs.map(({ sign }) => sign ?? '').join(''));

describe('a page in uneven light', { timeout: 60_000 }, () => {
  it('gets the same light everywhere, and its ink stays what it was', () => {
    const dim = page.under(fold(0, 0.35)).grey;
    const { data } = even(dim);
    const paper = [20, 60, 200, 700, 1000].map((x) => data[1200 * page.w + x] ?? 0);
    expect(Math.max(...paper) - Math.min(...paper)).toBeLessThan(25);
    expect(apart(page.under(full).grey, even(dim))).toBeLessThan(0.03);
  });

  it('shows what stands beside the fold', () => {
    expect(clefs(page.under(full).grey)).toEqual(['GF', 'GF']);
    for (const left of [0.05, 0.12, 0.25]) expect(clefs(page.under(fold(50, left)).grey)).toEqual(['GF', 'GF']);
    const book = page.beside(page).under(fold(page.w, 0.1, 70)).grey;
    expect(analyse(book).gutter).toBeCloseTo(0.5, 1);
    expect(clefs(book)).toEqual(['GF', 'GF', 'GF', 'GF']);
  });

  it('may lie on a table, which stays dark', () => {
    const wide = new Page(1500, 300).beside(page).beside(new Page(1500, 300));
    const table = wide.under((x) => (x < 270 || x > 1430 ? 0.1 : fold(300)(x)));
    const { data } = even(table.grey);
    expect([20, 200, 1500, 1680].map((x) => (data[700 * wide.w + x] ?? 255) < 60)).toEqual([true, true, true, true]);
    expect(clefs(table.grey)).toEqual(['GF', 'GF']);
  });

  it('may lie half in a shadow, on a table that is not much darker', () => {
    const wide = new Page(1500, 300).beside(page).beside(new Page(1500, 300));
    const table = wide.under((x, y) => (x < 270 || x > 1430 ? 0.13 : x + y > 1500 ? 0.4 : 1));
    expect(clefs(table.grey)).toEqual(['GF', 'GF']);
  });
});

describe('a page in good light', () => {
  it('stays as it is, stains and grey paper included', () => {
    const stained = page.under((x, y) => (Math.hypot(x - 900, y - 1300) < 180 ? 0.7 : 1));
    for (const { grey } of [page, page.under(full), stained, page.under(() => 0.4)])
      expect(even(grey) === grey).toBe(true);
  });
});
