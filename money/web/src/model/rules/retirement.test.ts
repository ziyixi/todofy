/** Rule 7: 401(k) payroll deposits read from balances. Invented accounts and round numbers. */
import { balancesOf, daysFrom, eachDay, entry, holding } from '../../test/ledger.ts';
import { addDays } from '../months.ts';
import { estimateRetirementContributions, findPaydays, type RetirementContext } from './retirement.ts';
import {
  accountKey,
  EXACT_RETIREMENT_INCOME_NAME,
  INCOME,
  SPENDING,
  TRANSFER,
  type BalancePoint,
  type ClassifiedEntry,
  type HoldingPoint,
} from './types.ts';

const PLAN = 'Example 401k';
const FUND = 'EXFUND';
const START = '2026-01-01';
const DAYS = daysFrom(START, 120);
/** Every second Friday. */
const PAYDAYS = [9, 23, 37, 51, 65, 79, 93, 107].map((offset) => addDays(START, offset - 1));

/** A price that wanders by up to 1.5% a day and rises by a tenth over the days. */
const priceOn = (index: number): number => 100 + index / 12 + [0, 1.5, -1, 0.5, -1.5, 1, 0][index % 7]!;

function payroll(days: readonly string[] = PAYDAYS): ClassifiedEntry[] {
  return days.map((day) => entry({ day, merchant: 'Example Employer Payroll', amountCents: -400_000, kind: INCOME }));
}

/** The plan's balance when it holds one fund and `deposits` buy units of it two days after their day. */
function planBalances(deposits: Readonly<Record<string, number>>, opening = 100_000): BalancePoint[] {
  let units = opening / priceOn(0);
  return balancesOf(
    PLAN,
    'retirement_401k',
    eachDay(DAYS, (day, index) => {
      units += (deposits[addDays(day, -2)] ?? 0) / priceOn(index);
      return Math.round(units * priceOn(index) * 100);
    }),
  );
}

const PRICES: HoldingPoint[] = DAYS.map((day, index) => holding(day, 'Elsewhere', FUND, 0, priceOn(index)));

function estimate(
  entries: readonly ClassifiedEntry[],
  balances: readonly BalancePoint[],
  { holdings = PRICES, ...rest }: Partial<RetirementContext> = {},
) {
  const result = estimateRetirementContributions(entries, {
    balances,
    holdings,
    accountKinds: new Map(balances.map((point) => [accountKey(point.account, ''), point.kind])),
    displayName: (account) => account,
    alreadyExplained: new Set(),
    ...rest,
  });
  return { ...result, deposits: result.entries.filter((row) => row.estimated === true) };
}

describe('findPaydays', () => {
  it('goes by the name payroll, and without one by an income that comes month after month', () => {
    expect(findPaydays(payroll())).toEqual(PAYDAYS);
    const unnamed = ['2026-01-15', '2026-02-15', '2026-03-15'].map((day) =>
      entry({ day, merchant: 'Example Company', amountCents: -300_000, kind: INCOME }),
    );
    const once = entry({ day: '2026-02-20', merchant: 'Example Sale', amountCents: -300_000, kind: INCOME });
    const interest = entry({ day: '2026-02-20', merchant: 'Interest', amountCents: -60_000, kind: INCOME });
    expect(findPaydays([...unnamed, once, interest])).toEqual(['2026-01-15', '2026-02-15', '2026-03-15']);
  });
});

describe('Rule 7: payroll deposits into a 401(k)', () => {
  it('finds each deposit beside a payday, and nothing of what the price did', () => {
    const { deposits } = estimate(payroll(), planBalances(Object.fromEntries(PAYDAYS.map((day) => [day, 1_500]))));
    expect(deposits.map(({ day }) => day)).toEqual(PAYDAYS);
    for (const { amountCents } of deposits) expect(Math.abs(amountCents + 150_000)).toBeLessThan(6_000);
    expect(deposits[0]).toMatchObject({
      kind: INCOME,
      sourceKind: 'retirement',
      savingsKind: 'retirement',
      place: PLAN,
      estimated: true,
    });
  });

  it('never calls a rising price a deposit, however long it rises', () => {
    expect(estimate(payroll(), planBalances({})).deposits).toEqual([]);
    // Without a price to go by either: a tenth up in four months, all of it the market's.
    expect(estimate(payroll(), planBalances({}), { holdings: [] }).deposits).toEqual([]);
  });

  it('counts a bonus put in whole, in its full amount and once', () => {
    const paydays = Object.fromEntries(PAYDAYS.map((day) => [day, 1_500]));
    const { deposits, explainedDeltas } = estimate(payroll(), planBalances({ ...paydays, '2026-03-11': 20_000 }));
    const large = deposits.filter(({ amountCents }) => amountCents < -1_000_000);
    expect(large).toHaveLength(1);
    expect(Math.abs((large[0]?.amountCents ?? 0) + 2_000_000)).toBeLessThan(60_000);
    expect(deposits).toHaveLength(PAYDAYS.length + 1);
    // Rule 8 must not ask about it a second time.
    expect([...explainedDeltas].some((id) => id.includes('2026-03-13'))).toBe(true);
  });

  it('counts no deposit where a matched transfer moved the balance', () => {
    const moved = planBalances({ '2026-03-16': 20_000 });
    const explained = new Set<string>();
    const first = estimate(payroll(), moved);
    for (const id of first.explainedDeltas) explained.add(id);
    expect(first.deposits).toHaveLength(1);
    expect(estimate(payroll(), moved, { alreadyExplained: explained }).deposits).toEqual([]);
  });

  it('still finds the older deposits once the plan’s own fund has a price of a few weeks', () => {
    const balances = planBalances(Object.fromEntries(PAYDAYS.map((day) => [day, 1_500])));
    // The other price misses a little; the plan's own fund does not, but nobody has it for the days before.
    const near = DAYS.map((day, index) =>
      holding(day, 'Elsewhere', 'NEAR', 0, priceOn(index) * (1 + (index % 3) / 2_000)),
    );
    const own = DAYS.slice(-40).map((day, index) => holding(day, PLAN, FUND, 900, priceOn(DAYS.length - 40 + index)));
    const { deposits } = estimate(payroll(), balances, { holdings: [...near, ...own] });
    expect(deposits.map(({ day }) => day)).toEqual(PAYDAYS);
  });

  it('counts the plan’s own rows of what was paid in, and estimates nothing beside them', () => {
    const balances = planBalances(Object.fromEntries(PAYDAYS.map((day) => [day, 1_500])));
    const rows = PAYDAYS.map((day) =>
      entry({
        ...{ day, merchant: 'Employee Contribution', amountCents: -150_000, kind: INCOME, account: PLAN },
        ...{ category: EXACT_RETIREMENT_INCOME_NAME, sourceKind: 'retirement', rule: 'investments' },
      }),
    );
    expect(estimate([...payroll(), ...rows], balances).deposits).toEqual([]);
  });

  it('takes a lump that left another account of the owner’s for a rollover', () => {
    const balances = planBalances({ '2026-03-11': 20_000 });
    const old = balancesOf(
      'Old 401k',
      'retirement_401k',
      eachDay(DAYS, (day) => (day < '2026-02-20' ? 2_000_000 : 0)),
    );
    expect(estimate(payroll(), balances).deposits).toHaveLength(1);
    expect(estimate(payroll(), [...balances, ...old]).deposits).toEqual([]);
  });

  it('stops at what law allows in a year', () => {
    const { deposits } = estimate(payroll(), planBalances({ '2026-02-10': 50_000, '2026-04-10': 50_000 }));
    expect(deposits.map(({ day }) => day.slice(0, 7))).toEqual(['2026-02']);
  });

  it('estimates nothing for a Roth IRA: the bank has the row of what went there', () => {
    const roth = balancesOf('Example Roth', 'roth_ira', { '2026-02-01': 1_000_000, '2026-02-02': 1_700_000 });
    expect(estimate(payroll(), roth).deposits).toEqual([]);
  });

  it('takes what is bought inside a retirement account out of the spending', () => {
    const row = entry({
      day: '2026-02-10',
      merchant: 'Contribution',
      amountCents: 50_000,
      kind: SPENDING,
      account: PLAN,
    });
    const { entries } = estimate([row], planBalances({}));
    expect(entries[0]).toMatchObject({ kind: TRANSFER, savingsKind: 'retirement', place: PLAN });
  });
});
