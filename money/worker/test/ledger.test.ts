/** The checks of a range of transactions (src/ledger.ts). Synthetic amounts only. */
import { AccountKind, LedgerTransaction_Kind as Kind } from '@ziyixi/proto/money/feed/v1/ledger_feed_pb';
import { describe, expect, it } from 'vitest';
import {
  balanceKey,
  balanceProblem,
  entryProblem,
  feedStale,
  holdingAnomalyProblem,
  holdingKey,
  holdingProblem,
  holdingValueCents,
  normalizeBalance,
  normalizeHolding,
  parseMicros,
  totalsProblem,
  validRange,
  withAccount,
  type AccountBalance,
  type AccountHolding,
  type Entry,
} from '../src/ledger.ts';

const NOW = Date.parse('2026-12-22T03:00:00Z');
const RANGE = { start: '2026-12-01', end: '2026-12-22' };
const entry = (change: Partial<Entry> = {}): Entry => ({
  day: '2026-12-05',
  merchant: 'Example Grocer',
  amountCents: 1250,
  kind: Kind.SPENDING,
  category: 'Groceries',
  parentCategory: '',
  account: 'Example Checking',
  accountEnding: '',
  pending: false,
  excluded: false,
  ...change,
});

describe('a range', () => {
  it('holds real days in order, at most its limit, up to tomorrow in UTC', () => {
    expect(validRange(RANGE, 93, NOW)).toBe(true);
    expect(validRange({ start: '2026-12-23', end: '2026-12-23' }, 93, NOW)).toBe(true);
    expect(validRange({ start: '2026-12-01', end: '2026-12-24' }, 93, NOW)).toBe(false);
    expect(validRange({ start: '2026-12-02', end: '2026-12-01' }, 93, NOW)).toBe(false);
    expect(validRange({ start: '2026-02-30', end: '2026-03-01' }, 93, NOW)).toBe(false);
    expect(validRange({ start: '2026-09-21', end: '2026-12-22' }, 93, NOW)).toBe(true);
    expect(validRange({ start: '2026-09-20', end: '2026-12-22' }, 93, NOW)).toBe(false);
  });
});

describe('a transaction', () => {
  it('has a day of the range, a merchant, an account and a kind', () => {
    expect(entryProblem(entry(), RANGE)).toBeNull();
    expect(entryProblem(entry({ amountCents: 0, category: '' }), RANGE)).toBeNull();
    expect(entryProblem(entry({ day: '2026-11-30' }), RANGE)).toBe('outside');
    expect(entryProblem(entry({ day: '2026-12-32' }), RANGE)).toBe('invalid');
    expect(entryProblem(entry({ merchant: ' ' }), RANGE)).toBe('invalid');
    expect(entryProblem(entry({ merchant: 'x'.repeat(201) }), RANGE)).toBe('invalid');
    expect(entryProblem(entry({ account: '' }), RANGE)).toBe('invalid');
    expect(entryProblem(entry({ category: 'x'.repeat(81) }), RANGE)).toBe('invalid');
    expect(entryProblem(entry({ kind: Kind.UNSPECIFIED }), RANGE)).toBe('invalid');
    expect(entryProblem(entry({ accountEnding: '0011' }), RANGE)).toBeNull();
    expect(entryProblem(entry({ accountEnding: '000000001' }), RANGE)).toBe('invalid');
  });

  it.each([
    ['Example Card (…0011)', '', 'Example Card', '0011'],
    ['Example Card - 0011', '0011', 'Example Card', '0011'],
    ['Example Card xx0011', '', 'Example Card', '0011'],
    ['Example Card', '0011', 'Example Card', '0011'],
    ['Retirement 2060', '0011', 'Retirement 2060', '0011'],
    ['Fund500', '', 'Fund500', ''],
    ['0011', '', '0011', ''],
  ])('of the account %s (%s) is one of %s, %s', (account, accountEnding, name, ending) => {
    expect(withAccount(entry({ account, accountEnding }))).toMatchObject({ account: name, accountEnding: ending });
  });
});

describe('the totals', () => {
  const rows = [
    entry(),
    entry({ amountCents: -250 }),
    entry({ kind: Kind.INCOME, amountCents: -300_000 }),
    entry({ kind: Kind.TRANSFER, amountCents: 50_000 }),
    entry({ amountCents: 9_900, excluded: true }),
    entry({ kind: Kind.INCOME, amountCents: -700, excluded: true }),
  ];
  const problem = (incomeCents: number, spendingCents: number, transactionCount = rows.length) =>
    totalsProblem(rows, { transactionCount, incomeCents, spendingCents });

  it('subtracts reversals of income when checking the source total', () => {
    const pay = (amountCents: number) => entry({ kind: Kind.INCOME, amountCents });
    expect(
      totalsProblem([pay(-1200), pay(200)], { transactionCount: 2, incomeCents: 1000, spendingCents: 0 }),
    ).toBeNull();
  });

  it('agree with the rows with or without the excluded ones, and never with half of each', () => {
    expect(problem(300_700, 10_900)).toBeNull();
    expect(problem(300_000, 1_000)).toBeNull();
    expect(problem(300_700, 1_000)).toBe('spending_differs');
    expect(problem(300_000, 10_900)).toBe('spending_differs');
  });

  it('agree with spending that has no category counted or left out, and never with a part of it', () => {
    const unsorted = [...rows, entry({ category: '', amountCents: 4_000 }), entry({ category: '', amountCents: -500 })];
    const read = (incomeCents: number, spendingCents: number) =>
      totalsProblem(unsorted, { transactionCount: unsorted.length, incomeCents, spendingCents });
    expect(read(300_700, 10_900)).toBeNull();
    expect(read(300_700, 14_400)).toBeNull();
    expect(read(300_000, 1_000)).toBeNull();
    expect(read(300_700, 14_900)).toBe('spending_differs');
    expect(read(300_700, 10_400)).toBe('spending_differs');
  });

  it('count income without a category, which the source never gives one', () => {
    const paid = [entry({ kind: Kind.INCOME, category: '', amountCents: -300_000 })];
    expect(totalsProblem(paid, { transactionCount: 1, incomeCents: 300_000, spendingCents: 0 })).toBeNull();
    expect(totalsProblem(paid, { transactionCount: 1, incomeCents: 0, spendingCents: 0 })).toBe('income_differs');
  });

  it('name what differs first', () => {
    expect(problem(300_700, 10_900, 5)).toBe('count_differs');
    expect(problem(300_701, 10_900)).toBe('income_differs');
    expect(problem(300_700, 10_901)).toBe('spending_differs');
  });

  it('of an empty range are zero', () => {
    expect(totalsProblem([], { transactionCount: 0, incomeCents: 0, spendingCents: 0 })).toBeNull();
    expect(totalsProblem([], { transactionCount: 0, incomeCents: 1, spendingCents: 0 })).toBe('income_differs');
  });
});

describe('a late hand-over', () => {
  it('is one that worked before and missed two daily runs', () => {
    expect(feedStale(null, NOW)).toBe(false);
    expect(feedStale(NOW - 49 * 3_600_000, NOW)).toBe(false);
    expect(feedStale(NOW - 51 * 3_600_000, NOW)).toBe(true);
  });
});

describe('an account balance', () => {
  const balance = (change: Partial<AccountBalance> = {}): AccountBalance => ({
    day: '2026-12-05',
    account: 'Example Brokerage',
    accountEnding: '0042',
    kind: AccountKind.INVESTMENT,
    balanceCents: 250_000,
    ...change,
  });

  it('has a day in the range, optional account name, known kind (including loan) and int32 cents', () => {
    expect(balanceProblem(balance(), RANGE)).toBeNull();
    expect(balanceProblem(balance({ account: '', accountEnding: '', balanceCents: -5_000 }), RANGE)).toBeNull();
    expect(balanceProblem(balance({ kind: AccountKind.LOAN, balanceCents: 1_500_000 }), RANGE)).toBeNull();
    expect(balanceProblem(balance({ day: '2026-11-30' }), RANGE)).toBe('outside');
    expect(balanceProblem(balance({ day: '2026-12-32' }), RANGE)).toBe('invalid');
    expect(balanceProblem(balance({ account: 'x'.repeat(81) }), RANGE)).toBe('invalid');
    expect(balanceProblem(balance({ accountEnding: '000000001' }), RANGE)).toBe('invalid');
    expect(balanceProblem(balance({ kind: AccountKind.UNSPECIFIED }), RANGE)).toBe('invalid');
    expect(balanceProblem(balance({ balanceCents: 12.5 }), RANGE)).toBe('invalid');
    expect(balanceProblem(balance({ balanceCents: 0x80000000 }), RANGE)).toBe('invalid');
  });

  it('normalizes whitespace/U+FFFD, empty account names, trailing endings, and 4-tuple balance keys', () => {
    expect(normalizeBalance(balance({ account: 'Example\u00A0Card\uFFFD (0042)', accountEnding: '' }))).toMatchObject({
      account: 'Example Card',
      accountEnding: '0042',
    });
    expect(normalizeBalance(balance({ account: '  \uFFFD ', accountEnding: '' }))).toMatchObject({
      account: '',
      accountEnding: '',
    });
    expect(balanceKey('2026-12-05', 'Example Bank', '0001', AccountKind.CHECKING)).not.toBe(
      balanceKey('2026-12-05', 'Example Bank', '0001', AccountKind.LOAN),
    );
  });

  it('validates daily holdings, parses exact micros, computes BigInt cents, and detects 100x quantity anomalies', () => {
    const holding = (more: Partial<AccountHolding> = {}): AccountHolding => ({
      day: '2026-12-05',
      account: 'Example Brokerage',
      accountEnding: '0042',
      security: 'EXMP',
      unitsMicros: 12_345_678,
      priceMicros: 185_420_000,
      ...more,
    });
    expect(parseMicros('0')).toBe(0);
    expect(parseMicros('123456789')).toBe(123_456_789);
    expect(parseMicros('-1')).toBeNull();
    expect(parseMicros('12.34')).toBeNull();
    expect(parseMicros('1'.repeat(16))).toBeNull();
    expect(holdingValueCents(10_000_000, 185_420_000)).toBe(185_420);
    expect(holdingValueCents(12_345_678, 100_000_000)).toBe(123_457);
    expect(holdingProblem(holding(), RANGE)).toBeNull();
    expect(
      holdingProblem(holding({ account: '', accountEnding: '', unitsMicros: 0, priceMicros: 0 }), RANGE),
    ).toBeNull();
    expect(holdingProblem(holding({ security: 'S'.repeat(120) }), RANGE)).toBeNull();
    expect(holdingProblem(holding({ security: 'S'.repeat(121) }), RANGE)).toBe('invalid');
    expect(holdingProblem(holding({ unitsMicros: 1_000_000, priceMicros: 0 }), RANGE)).toBe('unpriced');
    expect(holdingProblem(holding({ day: '2026-11-30' }), RANGE)).toBe('outside');
    expect(holdingProblem(holding({ security: '   ' }), RANGE)).toBe('invalid');
    expect(holdingProblem(holding({ unitsMicros: -1 }), RANGE)).toBe('invalid');
    expect(
      normalizeHolding(holding({ account: 'Example\u00A0Plan (0042)', accountEnding: '', security: ' exmp ' })),
    ).toMatchObject({
      account: 'Example Plan',
      accountEnding: '0042',
      security: 'EXMP',
    });
    expect(holdingKey('2026-12-05', 'Example', '0042', 'EXMP')).not.toBe(
      holdingKey('2026-12-05', 'Example', '0042', 'EXIDX'),
    );

    // Guard #1: 100x face-value Treasury anomaly vs same-day positive balance ($10,000 balance, $995,000 implied value)
    const tbillRow = {
      day: '2026-12-05',
      account: 'Example Treasury',
      account_ending: '0077',
      security: 'EXBILL',
      units_micros: 10_000_000_000, // 10,000 units
      price_micros: 99_500_000, // $99.50
    };
    expect(
      holdingAnomalyProblem([tbillRow], new Map([['2026-12-05\x00Example Treasury\x000077', 1_000_000]]), new Map()),
    ).toBe('quantity_anomaly');

    // Guard #1: 100x day-over-day jump with 100x value explosion
    const day1 = { ...tbillRow, day: '2026-12-04', units_micros: 100_000_000 }; // 100 units -> $9,950
    const day2 = { ...tbillRow, day: '2026-12-05', units_micros: 10_000_000_000 }; // 10,000 units -> $995,000
    expect(holdingAnomalyProblem([day1, day2], new Map(), new Map())).toBe('quantity_anomaly');

    // Legitimate 100x split/rescale where price divides by 100 (value unchanged) is NOT rejected
    const rescaleDay2 = { ...day2, price_micros: 995_000 }; // $0.995 -> still $9,950
    expect(holdingAnomalyProblem([day1, rescaleDay2], new Map(), new Map())).toBeNull();
  });
});
