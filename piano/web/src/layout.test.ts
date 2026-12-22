import { describe, expect, it } from 'vitest';
import { arrange, barAt, barIn, magnify, paneOf, type Placed } from './layout.ts';
import { scoreOf } from './score.ts';
import { pageOf } from './test/pieces.ts';

/** Nine systems of three bars on three pages. */
const score = scoreOf([pageOf([0.2, 0.5, 0.8]), pageOf([0.2, 0.5, 0.8]), pageOf([0.2, 0.5, 0.8])]);
const ALL = score.bars.map((_, bar) => bar);
const upright = { width: 814, height: 1174 };
const lying = { width: 1174, height: 814 };

const barsOf = (rows: readonly Placed[]): number[] =>
  rows.flatMap(({ first, last }) => Array.from({ length: last - first + 1 }, (_, k) => first + k));
const widthOf = ({ start, from, to, scale }: Placed): number => start + (to - from) * scale;

describe.each([
  ['upright', upright],
  ['lying', lying],
])('a piece on an iPad held %s', (_, view) => {
  it.each([1, 2, 3])('shows every bar once and in order with systems in %i rows', (parts) => {
    const { panes, paneHeight } = arrange(score, view, parts);
    expect(barsOf(panes.flat())).toEqual(ALL);
    expect(paneHeight).toBe(view.height / 2);
    for (const pane of panes) {
      pane.forEach((row, k) => {
        expect(widthOf(row)).toBeLessThanOrEqual(view.width + 0.01);
        expect(row.top).toBeGreaterThanOrEqual(k === 0 ? 0 : (pane[k - 1]?.top ?? 0) + (pane[k - 1]?.height ?? 0));
        expect(row.top + row.height).toBeLessThanOrEqual(paneHeight + 0.01);
      });
    }
  });

  it('shows a passage alone, whole, and larger than the piece', () => {
    const [pane = []] = magnify(score, view, [4, 6]).panes;
    expect(barsOf(pane)).toEqual([4, 5, 6]);
    const whole = arrange(score, view, 1).panes[0]?.[0]?.scale ?? 0;
    for (const row of pane) {
      expect(row.scale).toBeGreaterThanOrEqual(whole);
      expect(widthOf(row)).toBeLessThanOrEqual(view.width + 0.01);
      expect(row.top + row.height).toBeLessThanOrEqual(view.height + 0.01);
    }
  });
});

it('draws clefs and key again only before a row that does not begin its system', () => {
  const rows = arrange(score, upright, 2).panes.flat();
  for (const row of rows) {
    expect(row.headed).toBe(row.first % 3 !== 0);
    expect(row.start > 0).toBe(row.headed);
  }
});

/** The rows of a line of bars as wide as told, in `parts`. */
function parted(widths: readonly number[], parts: number, opens: readonly number[] = []): Placed[] {
  const page = pageOf([0.2]);
  const [system] = page.systems;
  if (system === undefined) throw new Error('a page of one system was made');
  let x = 0.2;
  const cuts = [0, ...widths].map((width, k) => ({ x: (x += width), opens: opens.includes(k), closes: false }));
  const made = scoreOf([{ ...page, systems: [{ ...system, cuts, box: { ...system.box, right: x + 0.01 } }] }]);
  return arrange(made, upright, parts).panes.flat();
}

it('parts a system at its barlines into rows as even as they allow', () => {
  const ends = (widths: readonly number[], parts: number): number[] => parted(widths, parts).map(({ last }) => last);
  expect(ends([0.1, 0.1, 0.1, 0.1], 2)).toEqual([1, 3]);
  expect(ends([0.3, 0.1, 0.1, 0.1], 2)).toEqual([0, 3]);
  expect(ends([0.1, 0.1, 0.1, 0.1, 0.1, 0.1], 3)).toEqual([1, 3, 5]);
  // More rows than bars: every bar has its own.
  expect(ends([0.3, 0.3], 3)).toEqual([0, 1]);
});

it('parts a system no further than makes the notes larger', () => {
  // A half of a screen this low is full in height with one row, however the system is parted.
  const low = { width: 1174, height: 420 };
  expect(arrange(score, low, 3)).toEqual(arrange(score, low, 1));
  const size = (parts: number): number => arrange(score, upright, parts).panes[0]?.[0]?.scale ?? 0;
  expect(size(2)).toBeGreaterThan(size(1) * 1.1);
});

it('begins a row before the repeat sign that opens its first bar, and behind a plain barline', () => {
  const second = (opens: readonly number[]): number => parted([0.2, 0.2, 0.2, 0.2], 2, opens)[1]?.from ?? 0;
  expect(second([])).toBeGreaterThan(0.6);
  expect(second([2])).toBeLessThan(0.6);
});

it('never enlarges a passage beyond what is good to read', () => {
  const far = { width: 3000, height: 3000 };
  const [pane = []] = magnify(score, far, [4, 4]).panes;
  expect(pane).toHaveLength(1);
  // The staves of the made-up pages have 0.008 of the page's width from line to line.
  expect((pane[0]?.scale ?? 0) * 0.008).toBeCloseTo(21, 5);
});

it('shows a passage over the end of a page in rows of one size', () => {
  const [pane = []] = magnify(score, upright, [8, 9]).panes;
  expect(barsOf(pane)).toEqual([8, 9]);
  expect(new Set(pane.map(({ scale }) => scale.toFixed(6))).size).toBe(1);
  for (const row of pane) expect(widthOf(row)).toBeLessThanOrEqual(upright.width + 0.01);
});

it('parts no line of a passage further than its longest needs', () => {
  // Three bars and two of the next line: with the first line in two rows the two stand in one that is as wide.
  const [pane = []] = magnify(score, upright, [0, 4]).panes;
  expect(pane.map(({ first, last }) => [first, last])).toEqual([
    [0, 1],
    [2, 2],
    [3, 4],
  ]);
});

it('finds the bar under a point, and the half it stands on', () => {
  const layout = arrange(score, upright, 2);
  layout.panes.forEach((pane, index) => {
    for (const row of pane)
      for (const bar of barsOf([row])) {
        const { left, width } = barIn(score, row, bar);
        expect(barAt(score, row, left + width / 2)).toBe(bar);
        expect(paneOf(layout, bar)).toBe(index);
      }
  });
});

it('shows a page nobody can read in halves', () => {
  const blind = scoreOf([{ ...pageOf([]), ratio: 1.4 }]);
  expect(blind.read).toBe(false);
  expect(arrange(blind, upright, 1).panes.flat()).toHaveLength(2);
});
