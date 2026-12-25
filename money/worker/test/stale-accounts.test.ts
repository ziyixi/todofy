/**
 * Pure unit tests for per-account staleness detection (src/stale-accounts.ts) and privacy-safe aggregation in ops-v1.
 * Every account name, mask and balance is invented.
 */
import { AccountKind } from '@ziyixi/proto/money/feed/v1/ledger_feed_pb';
import { OpsStatusSchema } from '@ziyixi/proto/ops/v1/ops_pb';
import { fromWire } from '@ziyixi/proto/wire-json';
import { describe, expect, it } from 'vitest';
import { addDays } from '../src/days.ts';
import { appStatus, type AppFacts } from '../src/ops-status.ts';
import { detectStaleAccounts, staleAccountsMetrics } from '../src/stale-accounts.ts';
import type { AccountBalanceRow } from '../src/store.ts';

const START = '2026-10-01';

interface SeriesOptions {
  readonly account: string;
  readonly ending?: string;
  readonly kind?: AccountKind;
  readonly activeDays: number;
  readonly stepDays?: number;
  readonly flatDays: number;
  readonly startCents?: number;
  readonly deltaCents?: number;
  readonly finalCents?: number;
  readonly origin?: string;
}

/** Builds synthetic daily balance rows: fluctuates every `stepDays` over `activeDays`, then holds flat for `flatDays`. */
function makeSeries({
  account,
  ending = '0001',
  kind = AccountKind.INVESTMENT,
  activeDays,
  stepDays = 2,
  flatDays,
  startCents = 1_000_000,
  deltaCents = 1234,
  finalCents,
  origin = START,
}: SeriesOptions): AccountBalanceRow[] {
  const rows: AccountBalanceRow[] = [];
  let cents = startCents;
  for (let offset = 0; offset <= activeDays; offset += 1) {
    if (offset > 0 && offset % stepDays === 0) cents += deltaCents;
    rows.push({
      day: addDays(origin, offset),
      account,
      account_ending: ending,
      kind,
      balance_cents: cents,
    });
  }
  const heldCents = finalCents ?? cents;
  if (finalCents !== undefined) {
    const last = rows.at(-1);
    if (last !== undefined) last.balance_cents = heldCents;
  }
  for (let flat = 1; flat <= flatDays; flat += 1) {
    rows.push({
      day: addDays(origin, activeDays + flat),
      account,
      account_ending: ending,
      kind,
      balance_cents: heldCents,
    });
  }
  return rows;
}

describe('per-account staleness detector', () => {
  it('flags an active fluctuating non-zero account flat for >= 20 consecutive calendar days', () => {
    // 20 active days changing every 2 days (10 changes, median gap 2d), then flat for 20 days.
    const rows = makeSeries({
      account: 'Example Brokerage',
      ending: '0042',
      activeDays: 20,
      stepDays: 2,
      flatDays: 20,
    });
    expect(detectStaleAccounts(rows)).toEqual([
      {
        account: 'Example Brokerage',
        accountEnding: '0042',
        kind: AccountKind.INVESTMENT,
        unchangedDays: 20,
        lastChangedDay: addDays(START, 20),
      },
    ]);
  });

  it('does not fire when an active account has only been flat for 18 or 19 days', () => {
    const flat18 = makeSeries({ account: 'Example Brokerage', activeDays: 24, stepDays: 2, flatDays: 18 });
    const flat19 = makeSeries({ account: 'Example Brokerage', activeDays: 24, stepDays: 2, flatDays: 19 });
    expect(detectStaleAccounts(flat18)).toEqual([]);
    expect(detectStaleAccounts(flat19)).toEqual([]);
  });

  it('does not fire for static cash, CD, monthly-interest savings, loans, or infrequently used cards', () => {
    const refDay = addDays(START, 170);
    // Static CD sitting at one balance for 170 days.
    const staticCd = Array.from({ length: 171 }, (_, offset) => ({
      day: addDays(START, offset),
      account: 'Example CD',
      account_ending: '0010',
      kind: AccountKind.CD,
      balance_cents: 5_000_000,
    }));
    // HYSA posting monthly interest every 30 days.
    const monthlySavings = makeSeries({
      account: 'Example Savings',
      ending: '0020',
      kind: AccountKind.SAVINGS,
      activeDays: 150,
      stepDays: 30,
      flatDays: 20,
    });
    // Mortgage loan changing once a month.
    const monthlyLoan = makeSeries({
      account: 'Example Loan',
      ending: '0030',
      kind: AccountKind.LOAN,
      activeDays: 150,
      stepDays: 30,
      flatDays: 20,
      deltaCents: -150_000,
    });
    // Secondary card swiped every ~12 days, then quiet for 25 days.
    const rareCard = makeSeries({
      account: 'Example Backup Card',
      ending: '0040',
      kind: AccountKind.CREDIT,
      activeDays: 145,
      stepDays: 12,
      flatDays: 25,
    });
    expect(detectStaleAccounts([...staticCd, ...monthlySavings, ...monthlyLoan, ...rareCard], refDay)).toEqual([]);
  });

  it('never fires for zero-balance or closed accounts even if previously active daily', () => {
    const closedZero = makeSeries({
      account: 'Example Closed Checking',
      ending: '0099',
      kind: AccountKind.CHECKING,
      activeDays: 30,
      stepDays: 1,
      flatDays: 25,
      finalCents: 0,
    });
    expect(detectStaleAccounts(closedZero)).toEqual([]);
  });

  it('fires for an active account with a negative non-zero balance flat >= 20 days', () => {
    const overdrawn = makeSeries({
      account: 'Example Credit',
      ending: '0077',
      kind: AccountKind.CREDIT,
      activeDays: 20,
      stepDays: 2,
      flatDays: 21,
      startCents: -50_000,
      deltaCents: -500,
    });
    expect(detectStaleAccounts(overdrawn)).toEqual([
      {
        account: 'Example Credit',
        accountEnding: '0077',
        kind: AccountKind.CREDIT,
        unchangedDays: 21,
        lastChangedDay: addDays(START, 20),
      },
    ]);
  });

  it('aggregates 3 stale accounts into 1 ops-v1 signal with count=3 and zero account names, masks, or amounts', () => {
    const refDay = addDays(START, 60);
    const rows: AccountBalanceRow[] = [
      // 3 stale active accounts (flat 26d, 22d, 20d)
      ...makeSeries({
        account: 'Alpha Brokerage',
        ending: '1111',
        kind: AccountKind.INVESTMENT,
        activeDays: 34,
        stepDays: 2,
        flatDays: 26,
        startCents: 8_765_432,
      }),
      ...makeSeries({
        account: 'Beta 401k',
        ending: '2222',
        kind: AccountKind.RETIREMENT_401K,
        activeDays: 38,
        stepDays: 2,
        flatDays: 22,
        startCents: 4_321_098,
      }),
      ...makeSeries({
        account: 'Gamma Checking',
        ending: '3333',
        kind: AccountKind.CHECKING,
        activeDays: 40,
        stepDays: 2,
        flatDays: 20,
        startCents: 987_654,
      }),
      // Healthy moving account
      ...makeSeries({
        account: 'Delta Active Card',
        ending: '4444',
        kind: AccountKind.CREDIT,
        activeDays: 60,
        stepDays: 2,
        flatDays: 0,
      }),
    ];

    const stale = detectStaleAccounts(rows, refDay);
    expect(stale).toEqual([
      {
        account: 'Alpha Brokerage',
        accountEnding: '1111',
        kind: AccountKind.INVESTMENT,
        unchangedDays: 26,
        lastChangedDay: addDays(START, 34),
      },
      {
        account: 'Beta 401k',
        accountEnding: '2222',
        kind: AccountKind.RETIREMENT_401K,
        unchangedDays: 22,
        lastChangedDay: addDays(START, 38),
      },
      {
        account: 'Gamma Checking',
        accountEnding: '3333',
        kind: AccountKind.CHECKING,
        unchangedDays: 20,
        lastChangedDay: addDays(START, 40),
      },
    ]);

    const metrics = staleAccountsMetrics(stale);
    expect(metrics).toEqual({ stale_accounts: 3, oldest_stale_days: 26 });

    const facts: AppFacts = {
      accessProblems: [],
      feedTime: null,
      refusal: null,
      staleAccounts: stale.length,
      oldestStaleDays: stale[0]?.unchangedDays ?? 0,
      host: 'money.example.test',
      restoring: false,
      backup: null,
      copy: null,
      verify: null,
      unrestored: null,
    };
    const ops = appStatus(facts, Date.parse('2026-12-01T12:00:00Z'));
    fromWire(OpsStatusSchema, ops as never, { strict: true });
    expect(ops.health).toBe('degraded');
    expect(ops.signals).toEqual([
      { code: 'account_balance_stale', metrics: { stale_accounts: 3, oldest_stale_days: 26 } },
    ]);
    const serialized = JSON.stringify(ops);
    expect(serialized).not.toMatch(/Alpha|Beta|Gamma|Delta|1111|2222|3333|4444|8765432|4321098|987654/);
  });

  it('clears cleanly once the balance resumes changing by even 1 cent', () => {
    const rows = makeSeries({ account: 'Example Brokerage', activeDays: 24, stepDays: 2, flatDays: 22 });
    expect(detectStaleAccounts(rows)).toHaveLength(1);
    const resumed: AccountBalanceRow = {
      day: addDays(START, 47),
      account: 'Example Brokerage',
      account_ending: '0001',
      kind: AccountKind.INVESTMENT,
      balance_cents: (rows.at(-1)?.balance_cents ?? 0) + 1,
    };
    expect(detectStaleAccounts([...rows, resumed])).toEqual([]);
    expect(staleAccountsMetrics([])).toBeNull();
  });

  it('ignores brand-new accounts with insufficient prior history and tolerates an earlier 15-day flat spell', () => {
    // Only 10 days of prior history before going flat for 20 days -> not enough baseline.
    const tooShort = makeSeries({ account: 'New Account', activeDays: 10, stepDays: 1, flatDays: 20 });
    expect(detectStaleAccounts(tooShort)).toEqual([]);

    // Active for 20d, had a normal 15-day flat stretch, resumed daily changes for 20d, then stalled 20d -> fires!
    const part1 = makeSeries({
      account: 'Example HSA',
      kind: AccountKind.HSA,
      activeDays: 20,
      stepDays: 2,
      flatDays: 15,
    });
    const part2Origin = addDays(START, 36);
    const part2 = makeSeries({
      account: 'Example HSA',
      kind: AccountKind.HSA,
      origin: part2Origin,
      activeDays: 20,
      stepDays: 2,
      flatDays: 20,
      startCents: 2_000_000,
    });
    expect(detectStaleAccounts([...part1, ...part2])).toEqual([
      {
        account: 'Example HSA',
        accountEnding: '0001',
        kind: AccountKind.HSA,
        unchangedDays: 20,
        lastChangedDay: addDays(part2Origin, 20),
      },
    ]);
  });

  it('tracks same account name with different endings or kinds independently', () => {
    const refDay = addDays(START, 50);
    const staleChecking = makeSeries({
      account: 'Example Bank',
      ending: '0011',
      kind: AccountKind.CHECKING,
      activeDays: 30,
      stepDays: 2,
      flatDays: 20,
    });
    const healthyChecking = makeSeries({
      account: 'Example Bank',
      ending: '0022',
      kind: AccountKind.CHECKING,
      activeDays: 50,
      stepDays: 2,
      flatDays: 0,
    });
    const staleSavingsSameEnding = makeSeries({
      account: 'Example Bank',
      ending: '0011',
      kind: AccountKind.SAVINGS,
      activeDays: 30,
      stepDays: 30,
      flatDays: 20,
    });
    expect(detectStaleAccounts([...staleChecking, ...healthyChecking, ...staleSavingsSameEnding], refDay)).toEqual([
      {
        account: 'Example Bank',
        accountEnding: '0011',
        kind: AccountKind.CHECKING,
        unchangedDays: 20,
        lastChangedDay: addDays(START, 30),
      },
    ]);
  });
});
