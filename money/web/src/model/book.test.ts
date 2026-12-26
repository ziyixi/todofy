import { LedgerTransaction_Kind as Kind } from '@ziyixi/proto/money/feed/v1/ledger_feed_pb';
import { colourOf, income, makeBook, PLAIN, spending, UNSORTED, type Entry } from './book.ts';
import { monthsOf } from '../page.ts';
import { firstDay, lastDay, monthOf, rangeName } from './months.ts';

const entry = (day: string, amountCents: number, more: Partial<Entry> = {}): Entry => ({
  day,
  merchant: '街角超市',
  amountCents,
  kind: Kind.SPENDING,
  category: '买菜',
  parentCategory: '吃',
  account: '日常信用卡',
  accountEnding: '',
  excluded: false,
  ...more,
});
const days = { start: '2026-01-01', end: '2026-02-10', missing: [] };

describe('makeBook', () => {
  it('takes refunds off the spending and counts what the finance app leaves out', () => {
    const book = makeBook(
      [entry('2026-01-02', 5_000), entry('2026-01-03', -1_000), entry('2026-01-04', 9_900, { excluded: true })],
      days,
    );
    expect(spending(book.rows)).toBe(4_000);
    expect(book.excluded).toBe(1);
  });

  it('counts money earned as positive, whatever its sign in the ledger', () => {
    const book = makeBook([entry('2026-01-15', -300_000, { kind: Kind.INCOME, merchant: '公司工资' })], days);
    expect(income(book.rows)).toBe(300_000);
    expect(book.rows[0]).toMatchObject({ kind: 'income', month: monthOf('2026-01-15') });
  });

  it('names a spending without a category and says which ones they are', () => {
    const none = { category: '', parentCategory: '' };
    const book = makeBook([entry('2026-01-02', 100, none), entry('2026-01-02', 200)], days);
    expect(book.rows[0]?.group).toBe(UNSORTED);
    expect(book.unsorted).toEqual([book.rows[0]]);
  });

  it('calls an account by its last digits too when another one has its name, and only then', () => {
    const book = makeBook(
      [
        entry('2026-01-02', 100, { accountEnding: '1111' }),
        ...['0011', '0022'].map((accountEnding) => entry('2026-01-03', 100, { account: '投资账户', accountEnding })),
        entry('2026-01-04', 100, { account: '投资账户' }),
        entry('2026-01-05', 100, { account: '储蓄', accountEnding: '0033' }),
        entry('2026-01-05', 100, { account: '储蓄' }),
      ],
      days,
    );
    expect(book.rows.map((row) => row.account)).toEqual([
      '日常信用卡',
      '投资账户 ··0011',
      '投资账户 ··0022',
      '投资账户',
      '储蓄 ··0033',
      '储蓄',
    ]);
  });

  it('gives the largest categories a colour of their own, and keeps the ones another year began with', () => {
    const rows = [
      entry('2026-01-02', 100, { parentCategory: '小' }),
      entry('2026-01-02', 900, { parentCategory: '大' }),
      ...['三', '四', '五', '六', '七'].map((name, index) => entry('2026-01-02', 90 - index, { parentCategory: name })),
    ];
    const book = makeBook(rows, days);
    expect(book.groups.map((group) => group.name)).toEqual(['大', '小', '三', '四', '五', '六', '七']);
    expect(colourOf(book, '七')).toBe(PLAIN);
    const older = makeBook(rows, { ...days, first: ['小', '大'] });
    expect(colourOf(older, '小')).toBe(colourOf(book, '大'));
  });
});

describe('months', () => {
  it('knows the ends of a month, leap years included', () => {
    expect(lastDay(monthOf('2028-02-10'))).toBe('2028-02-29');
    expect(firstDay(monthOf('2026-12-10') + 1)).toBe('2027-01-01');
  });

  it('names a range the way a sentence needs it', () => {
    const at = (day: string) => monthOf(day);
    const end = '2026-12-21';
    expect(rangeName({ from: at('2026-01-01'), to: at(end) }, end)).toBe('今年到现在');
    expect(rangeName({ from: at(end), to: at(end) }, end)).toBe('12 月（到 21 日）');
    expect(rangeName({ from: at('2026-03-01'), to: at('2026-05-01') }, end)).toBe('3 月到 5 月');
    expect(rangeName({ from: at('2025-11-01'), to: at('2026-02-01') }, end)).toBe('2025 年 11 月到 2026 年 2 月');
    expect(rangeName({ from: at('2025-06-01'), to: at('2026-05-01') }, '2026-05-31')).toBe('最近 12 个月');
  });
});

it('divides by the months covered by the ledger, including its first month', () => {
  const book = makeBook([], days);
  expect(monthsOf({ book, chosen: { from: monthOf('2025-03-01'), to: monthOf('2026-02-01') } })).toBe(2);
});
