import { SAMPLE_BOOK as book } from '../test/sample.ts';
import {
  EQUITY_INCOME_NAME,
  EXACT_RETIREMENT_INCOME_NAME,
  income,
  inRange,
  makeBook,
  spending,
  type Row,
} from './book.ts';
import { brief, flowGraph, OTHER_ACCOUNTS, REST, shownGroup, shownGroups, type Graph } from './flow.ts';
import { monthOf } from './months.ts';
import { INCOME, SPENDING, TRANSFER, type BalancePoint, type RawEntry } from './rules/index.ts';
import { moves } from './savings.ts';

const year = { from: monthOf('2026-01-01'), to: monthOf('2026-12-01') };
const august = { from: monthOf('2026-08-01'), to: monthOf('2026-08-01') };
const all = moves(book.rows);

const sum = ({ links }: Graph, side: 'from' | 'to', id: string) =>
  links.filter((link) => link[side] === id).reduce((cents, link) => cents + link.value, 0);

/** The stops between the first and the last column that do not give out what they take in. */
function unbalanced(graph: Graph): string[] {
  const [into, out] = [(id: string) => sum(graph, 'to', id), (id: string) => sum(graph, 'from', id)];
  // An account only passes money on; what a category or the savings are made of may be left out.
  const between = (id: string) => id.startsWith('account:') || (into(id) > 0 && out(id) > 0);
  return graph.stops.map(({ id }) => id).filter((id) => between(id) && into(id) !== out(id));
}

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

describe('a refund on another card than the purchase', () => {
  const pay = row({ kind: 'income', group: '工资', category: '工资', cents: -900_000 });
  const food = row({ group: '吃', category: '外食', cents: 173_900, account: '甲卡' });
  const trip = (cents: number, account: string) => row({ group: '旅行', category: '机票', cents, account });
  const graph = (by: 'category' | 'account', rows: readonly Row[]) =>
    flowGraph(
      { ...book, rows, groups: ['吃', '旅行'].map((name) => ({ name, colour: 1 as const })) },
      { range: august, moves: [], by },
    );
  const columns = ['category', 'account'] as const;

  it.each(columns)('is taken off the purchase: by %s', (by) => {
    const all = graph(by, [pay, food, trip(50_000, '乙卡'), trip(-20_000, '甲卡')]);
    expect(unbalanced(all)).toEqual([]);
    expect(sum(all, 'to', 'group:旅行')).toBe(30_000);
    expect(sum(all, 'from', 'in')).toBe(all.income);
  });

  it.each(columns)('comes in on the left when it is larger than what was bought since: by %s', (by) => {
    const all = graph(by, [pay, food, trip(32_000, '乙卡'), trip(-126_000, '甲卡')]);
    expect(unbalanced(all)).toEqual([]);
    expect(sum(all, 'from', 'group:旅行')).toBe(94_000);
    expect(sum(all, 'from', 'in')).toBe(all.income + 94_000);
    const accounts = all.stops.filter(({ id }) => id.startsWith('account:')).map(({ name }) => name);
    expect(accounts).toEqual(by === 'account' ? ['甲卡'] : []);
  });
});

describe('more sources than there is room for', () => {
  it('opens the ones without a name of their own, and no others', () => {
    const rows = ['一', '二', '三', '四', '五', '六', '七'].map((name, at) =>
      row({ kind: 'income', group: name, category: name, cents: -1_000 * (9 - at) }),
    );
    const graph = flowGraph({ ...book, rows }, { range: august, moves: [], by: 'category' });
    const other = graph.stops.find(({ name }) => name === '其他收入');
    expect(sum(graph, 'from', other?.id ?? '')).toBe(1_000 * (4 + 3));
    expect(graph.targets.get(other?.id ?? '')).toEqual({ view: 'source', name: '其他收入', of: ['六', '七'] });
  });

  it('always keeps stock income as its own left-side branch and marks estimated stops', () => {
    const rows = [
      ...['一', '二', '三', '四', '五', '六'].map((name, at) =>
        row({ kind: 'income', group: name, category: name, cents: -10_000 * (8 - at) }),
      ),
      row({
        kind: 'income',
        group: EQUITY_INCOME_NAME,
        category: EQUITY_INCOME_NAME,
        cents: -5_000,
        estimated: true,
        sourceKind: 'equity',
      }),
    ];
    const estimatedMove = { row: rows[6] as Row, place: '养老401k', cents: 5_000, estimated: true };
    const graph = flowGraph({ ...book, rows }, { range: august, moves: [estimatedMove], by: 'category' });
    expect(graph.stops.some((stop) => stop.name === EQUITY_INCOME_NAME)).toBe(true);
    expect(graph.stops.some((stop) => stop.name === '养老401k（估算）')).toBe(true);
    expect(graph.estimatedStops.has(`source:${EQUITY_INCOME_NAME}`)).toBe(true);
    expect(graph.estimatedStops.has('place:养老401k')).toBe(true);
  });
  it('keeps multi-month classified equity, rent, CD interest and 401k deposits balanced in flowGraph', () => {
    const raw: RawEntry[] = [
      {
        day: '2026-01-01',
        merchant: 'Example Employer Payroll',
        amountCents: -400_000,
        kind: INCOME,
        category: '工资',
        parentCategory: '工资',
        account: 'Example Checking',
        accountEnding: '0001',
        excluded: false,
      },
      {
        day: '2026-01-02',
        merchant: 'Example Housing',
        amountCents: 220_000,
        kind: SPENDING,
        category: '房租',
        parentCategory: '住',
        account: 'Example Rent Card',
        accountEnding: '0033',
        excluded: false,
      },
      {
        day: '2026-01-03',
        merchant: 'Rent Credit',
        amountCents: -220_000,
        kind: SPENDING,
        category: '其他',
        parentCategory: '其他',
        account: 'Example Rent Card',
        accountEnding: '0033',
        excluded: false,
      },
      {
        day: '2026-01-04',
        merchant: 'Housing ACH',
        amountCents: 220_000,
        kind: SPENDING,
        category: '',
        parentCategory: '',
        account: 'Example Checking',
        accountEnding: '0001',
        excluded: false,
      },
      {
        day: '2026-01-18',
        merchant: 'Example CD Maturity',
        amountCents: -1_035_000,
        kind: INCOME,
        category: '',
        parentCategory: '',
        account: 'Example Checking',
        accountEnding: '0001',
        excluded: false,
      },
      {
        day: '2026-01-03',
        merchant: 'Employee Contribution',
        amountCents: -150_000,
        kind: TRANSFER,
        category: '',
        parentCategory: '',
        account: 'Example 401k',
        accountEnding: '',
        excluded: false,
      },
    ];
    const balances: BalancePoint[] = [
      {
        day: '2026-01-01',
        account: 'Example Stock Plan',
        accountEnding: '',
        kind: 'stock_plan',
        balanceCents: 3_000_000,
      },
      {
        day: '2026-01-14',
        account: 'Example Stock Plan',
        accountEnding: '',
        kind: 'stock_plan',
        balanceCents: 3_000_000,
      },
      {
        day: '2026-01-15',
        account: 'Example Stock Plan',
        accountEnding: '',
        kind: 'stock_plan',
        balanceCents: 3_600_000,
      },
      {
        day: '2026-01-01',
        account: 'Example Brokerage',
        accountEnding: '',
        kind: 'investment',
        balanceCents: 10_000_000,
      },
      {
        day: '2026-01-02',
        account: 'Example Brokerage',
        accountEnding: '',
        kind: 'investment',
        balanceCents: 10_100_000,
      },
      {
        day: '2026-01-03',
        account: 'Example Brokerage',
        accountEnding: '',
        kind: 'investment',
        balanceCents: 10_201_000,
      },
      {
        day: '2026-01-04',
        account: 'Example Brokerage',
        accountEnding: '',
        kind: 'investment',
        balanceCents: 10_100_000,
      },
      {
        day: '2026-01-05',
        account: 'Example Brokerage',
        accountEnding: '',
        kind: 'investment',
        balanceCents: 10_200_000,
      },
      {
        day: '2026-01-01',
        account: 'Example 401k',
        accountEnding: '',
        kind: 'retirement_401k',
        balanceCents: 5_000_000,
      },
      {
        day: '2026-01-02',
        account: 'Example 401k',
        accountEnding: '',
        kind: 'retirement_401k',
        balanceCents: 5_050_000,
      },
      // The price rises by 1%, and payroll puts in $1,500.
      {
        day: '2026-01-03',
        account: 'Example 401k',
        accountEnding: '',
        kind: 'retirement_401k',
        balanceCents: 5_250_500,
      },
      {
        day: '2026-01-04',
        account: 'Example 401k',
        accountEnding: '',
        kind: 'retirement_401k',
        balanceCents: 5_200_000,
      },
      {
        day: '2026-01-05',
        account: 'Example 401k',
        accountEnding: '',
        kind: 'retirement_401k',
        balanceCents: 5_250_000,
      },
      // CD stays positive until 30 days after 01-18 proceeds arrival
      { day: '2026-01-18', account: 'Example CD', accountEnding: '0099', kind: 'cd', balanceCents: 1_000_000 },
      { day: '2026-02-17', account: 'Example CD', accountEnding: '0099', kind: 'cd', balanceCents: 1_000_000 },
      { day: '2026-02-18', account: 'Example CD', accountEnding: '0099', kind: 'cd', balanceCents: 0 },
    ];
    const led = makeBook(raw, { start: '2026-01-01', end: '2026-02-28', missing: [], balances });
    const jan = { from: monthOf('2026-01-01'), to: monthOf('2026-01-01') };
    const graph = flowGraph(led, { range: jan, moves: moves(led.rows, led.accountKinds), by: 'category' });
    expect(unbalanced(graph)).toEqual([]);
    // Income = $4,000 payroll + $350 CD interest + $6,000 vest + $1,500 401k = $11,850
    expect(graph.income).toBe(1_185_000);
    expect(graph.spending).toBe(220_000);
    expect(graph.stops.some((stop) => stop.name === EQUITY_INCOME_NAME)).toBe(true);
    expect(graph.stops.some((stop) => stop.name === EXACT_RETIREMENT_INCOME_NAME)).toBe(true);
    expect(graph.stops.some((stop) => stop.name === '利息')).toBe(true);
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
