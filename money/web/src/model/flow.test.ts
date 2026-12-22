import { SAMPLE_BOOK as book } from '../test/sample.ts';
import { income, inRange, spending, type Row } from './book.ts';
import { brief, flowGraph, OTHER_ACCOUNTS, REST, shownGroup, shownGroups, type Graph } from './flow.ts';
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

  /** What runs into a stop from the owner's own accounts, or from everything else. */
  const into = (graph: Graph, to: string, own: boolean) =>
    graph.links
      .filter((link) => link.to === to && /^(?:back:|drawn)/.test(link.from) === own)
      .reduce((cents, link) => cents + link.value, 0);
  const savedName = ({ stops }: Graph) => stops.find(({ id }) => id === 'saved')?.name;

  it('sends what only changed its account past the income, straight to the savings', () => {
    const row = book.rows.find(({ month }) => month === year.from) as Row;
    const changed = [
      { row, place: '甲', cents: -100_000 },
      { row, place: '乙', cents: 100_000 },
    ];
    const graph = flowGraph(book, { range: year, moves: [...all, ...changed], by: 'category' });
    expect([into(graph, 'in', false), into(graph, 'in', true)]).toEqual([graph.income, 0]);
    // What came in and was not spent: the number the page's first line has.
    expect(into(graph, 'saved', false)).toBe(graph.income - graph.spending);
    expect(into(graph, 'saved', true)).toBe(100_000);
    expect(savedName(graph)).toBe('存进账户');
    expect(savedName(flowGraph(book, { range: year, moves: all, by: 'category' }))).toBe('存下来');
  });

  it('lets money of the owner in only for what was spent beyond the income', () => {
    const graph = flowGraph(book, { range: august, moves: all, by: 'category' });
    expect(into(graph, 'in', true)).toBe(graph.spending - graph.income);
    expect(into(graph, 'saved', false)).toBe(0);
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

describe('a crowded ledger', () => {
  /** Six categories of eight parts each, paid from ten accounts, and savings sent to nine places and taken from seven. */
  const row = (more: Partial<Row>): Row => ({
    day: '2026-08-05',
    month: august.from,
    merchant: '店',
    cents: 0,
    kind: 'spending',
    group: '甲',
    category: '甲',
    account: '一',
    bank: { name: '一', ending: '' },
    ...more,
  });
  const groups = ['甲', '乙', '丙', '丁', '戊', '己'];
  const rows = [
    ...groups.flatMap((group, at) =>
      Array.from({ length: 8 }, (_, part) =>
        row({ group, category: `${group}${part}`, cents: 10_000 + at * 700 + part * 90, account: `账户${part + at}` }),
      ),
    ),
    row({ kind: 'income', group: '工资', category: '工资', cents: -2_000_000 }),
  ];
  const crowded = { ...book, rows, groups: groups.map((name) => ({ name, colour: 1 as const })) };
  const sent = [...Array(9).keys()].map((at) => ({ row: row({}), place: `去处${at}`, cents: 5_000 + at }));
  const taken = [...Array(7).keys()].map((at) => ({ row: row({}), place: `来处${at}`, cents: -3_000 - at }));
  const graph = (by: 'category' | 'account') => flowGraph(crowded, { range: august, moves: [...sent, ...taken], by });
  const column = (from: Graph, at: number) => from.stops.filter((stop) => stop.column === at);

  it('names the largest parts and places only, and still loses no cent', () => {
    const all = graph('category');
    expect(unbalanced(all)).toEqual([]);
    // Fourteen parts by name, a remainder for each category that has one, five places, the others and what stayed.
    expect(column(all, 3).length).toBeLessThanOrEqual(14 + 6 + 7);
    expect(column(all, 3).filter(({ id }) => /^part:.*\/./.test(id))).toHaveLength(14);
    expect(all.stops.map(({ name }) => name)).toEqual(expect.arrayContaining(['别的去处', '从别处取回', '去处8']));
    expect(all.stops.map(({ name }) => name)).not.toContain('去处0');
  });

  it('puts the accounts that paid least under one name', () => {
    const all = graph('account');
    expect(unbalanced(all)).toEqual([]);
    const accounts = all.stops.filter(({ id }) => id.startsWith('account:')).map(({ name }) => name);
    expect(accounts).toHaveLength(7);
    expect(accounts).toContain(OTHER_ACCOUNTS);
  });
});

describe('brief', () => {
  it.each([
    ['公司工资', '公司工资'],
    ['Example Llc Payroll', 'Example…'],
    ['Paymentservices', 'Paymentse…'],
    ['某某有限公司的工资', '某某有限…'],
  ])('writes %s as %s', (name, short) => {
    expect(brief(name)).toBe(short);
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
