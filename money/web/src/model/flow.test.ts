import { SAMPLE_BOOK as book } from '../test/sample.ts';
import { income, inRange, spending } from './book.ts';
import { flowGraph, REST, shownGroup, shownGroups, type Graph } from './flow.ts';
import { monthOf } from './months.ts';
import { moves } from './savings.ts';

const year = { from: monthOf('2026-01-01'), to: monthOf('2026-12-01') };
const august = { from: monthOf('2026-08-01'), to: monthOf('2026-08-01') };
const all = moves(book.rows);

/** What runs into and out of every stop between the first and the last column. */
function unbalanced({ stops, links }: Graph): string[] {
  const sum = (side: 'from' | 'to', id: string) =>
    links.filter((link) => link[side] === id).reduce((cents, link) => cents + link.value, 0);
  return stops
    .map(({ id }) => id)
    .filter((id) => sum('from', id) > 0 && sum('to', id) > 0 && sum('from', id) !== sum('to', id));
}

describe('flowGraph', () => {
  it.each([
    ['a year by category', { range: year, by: 'category' as const }],
    ['a year by account', { range: year, by: 'account' as const }],
    ['a month that cost more than it earned', { range: august, by: 'category' as const }],
    ['a month in a narrow place', { range: august, by: 'category' as const, short: true }],
  ])('loses no cent between its columns: %s', (_name, options) => {
    const graph = flowGraph(book, { ...options, moves: all });
    expect(unbalanced(graph)).toEqual([]);
    expect(graph.links.every((link) => link.value > 0)).toBe(true);
    const rows = inRange(book.rows, options.range);
    expect(graph.income).toBe(income(rows));
    expect(graph.spending).toBe(spending(rows));
  });

  it('shows what was taken back from a savings account as money coming in', () => {
    const names = flowGraph(book, { range: august, moves: all, by: 'category' }).stops.map((stop) => stop.name);
    expect(names).toContain('从券商账户取回');
  });

  it('opens something from every stop', () => {
    const { stops, targets } = flowGraph(book, { range: year, moves: all, by: 'category' });
    expect(stops.filter((stop) => !targets.has(stop.id))).toEqual([]);
  });

  it('answers an empty graph for months without rows', () => {
    const never = { from: monthOf('2020-01-01'), to: monthOf('2020-02-01') };
    expect(flowGraph(book, { range: never, moves: all, by: 'category' }).links).toEqual([]);
  });
});

describe('shownGroup', () => {
  it('hides categories behind a remainder only when that saves more than one', () => {
    const group = (name: string) => ({ name, colour: 1 as const });
    const seven = { ...book, groups: ['一', '二', '三', '四', '五', '六', '七'].map(group) };
    const eight = { ...book, groups: [...seven.groups, group('八')] };
    expect(shownGroups(seven)).toHaveLength(7);
    expect(shownGroups(eight)).toEqual(['一', '二', '三', '四', '五', '六', REST]);
    expect(shownGroup(eight, '七')).toBe(REST);
  });
});
