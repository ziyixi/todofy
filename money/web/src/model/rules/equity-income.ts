/**
 * Rule 6: Employer stock vesting income estimation.
 * Stock-plan accounts have daily balances and zero raw transaction rows. Positive step jumps far above normal daily
 * price volatility (and not already explained by an incoming transfer) are estimated as employer equity income,
 * flagged `estimated: true` and drawn as their own left-side branch (`股票收入（估算）`).
 * Only original raw transactions determine whether an account already reports transactions — synthetic rows injected
 * earlier by `balance-transfers` never hide an account's vesting jumps.
 */
import type { HoldingSpan } from './holdings.ts';
import {
  accountKey,
  deltaId,
  deltasOf,
  EQUITY_INCOME_NAME,
  groupBalances,
  INCOME,
  median,
  type BalanceDelta,
  type BalancePoint,
  type ClassifiedEntry,
  type RawEntry,
} from './types.ts';

const MAX_VEST_GAP_DAYS = 7;
const MIN_VEST_CENTS = 100_000;
const MIN_VEST_RATIO = 0.05;
const LARGE_VEST_CENTS = 500_000;
const LARGE_VEST_RATIO = 0.04;
const DEFAULT_DAILY_PCT = 0.015;

function typicalDailyMovePct(deltas: readonly BalanceDelta[]): number {
  const daily = deltas
    .filter((delta) => delta.prevCents > 0 && delta.gapDays <= 3)
    .map((delta) => Math.abs(delta.deltaCents) / (delta.prevCents * Math.sqrt(delta.gapDays)));
  if (daily.length < 4) return DEFAULT_DAILY_PCT;
  return Math.min(0.04, Math.max(0.005, median(daily)));
}

function isVestingJump(delta: BalanceDelta, dailyPct: number): boolean {
  if (delta.deltaCents < MIN_VEST_CENTS) return false;
  if (delta.prevCents <= 0) return true;
  const pct = delta.deltaCents / delta.prevCents;
  const threshold = Math.max(MIN_VEST_RATIO, dailyPct * 3 * Math.sqrt(delta.gapDays));
  if (pct >= threshold) return true;
  return delta.gapDays <= 2 && delta.deltaCents >= LARGE_VEST_CENTS && pct >= LARGE_VEST_RATIO;
}

function accountsWithOriginalTransactions(
  entries: readonly ClassifiedEntry[],
  originalRawEntries?: readonly RawEntry[],
): Set<string> {
  const source: readonly RawEntry[] =
    originalRawEntries ?? entries.filter((entry) => entry.synthetic !== true && entry.estimated !== true);
  return new Set(
    source.filter((entry) => !entry.excluded).map((entry) => accountKey(entry.account, entry.accountEnding)),
  );
}

export interface EquityIncomeResult {
  readonly entries: readonly ClassifiedEntry[];
  readonly explainedDeltas: ReadonlySet<string>;
}

export interface EquityIncomeOptions {
  readonly originalRawEntries?: readonly RawEntry[];
  readonly coveredByHoldings?: ReadonlyMap<string, HoldingSpan>;
}

/** Estimates employer stock vesting income from stock-plan accounts with zero original raw transaction rows. */
export function estimateEquityIncome(
  entries: readonly ClassifiedEntry[],
  balances: readonly BalancePoint[],
  displayName: (account: string, ending: string) => string,
  alreadyExplained: ReadonlySet<string>,
  options: EquityIncomeOptions = {},
): EquityIncomeResult {
  const accountsWithTx = accountsWithOriginalTransactions(entries, options.originalRawEntries);
  const grouped = groupBalances(balances);
  const estimated: ClassifiedEntry[] = [];
  const explainedDeltas = new Set<string>(alreadyExplained);

  for (const points of grouped.values()) {
    const latest = points.at(-1);
    if (latest === undefined || latest.kind !== 'stock_plan') continue;
    const acctKey = accountKey(latest.account, latest.accountEnding);
    if (accountsWithTx.has(acctKey)) continue;
    const covered = options.coveredByHoldings?.get(acctKey);
    const name = displayName(latest.account, latest.accountEnding);
    const deltas = deltasOf(points, name, MAX_VEST_GAP_DAYS);
    const dailyPct = typicalDailyMovePct(deltas);
    for (const delta of deltas) {
      if (covered !== undefined && delta.toDay >= covered.start && delta.toDay <= covered.end) continue;
      const id = deltaId(delta);
      if (explainedDeltas.has(id) || !isVestingJump(delta, dailyPct)) continue;
      explainedDeltas.add(id);
      estimated.push({
        day: delta.toDay,
        merchant: EQUITY_INCOME_NAME,
        amountCents: -delta.deltaCents,
        kind: INCOME,
        category: EQUITY_INCOME_NAME,
        parentCategory: EQUITY_INCOME_NAME,
        account: delta.account,
        accountEnding: delta.accountEnding,
        excluded: false,
        estimated: true,
        synthetic: true,
        sourceKind: 'equity',
        savingsKind: 'investment',
        place: name,
        rule: 'equity-income',
      });
    }
  }

  return { entries: [...entries, ...estimated], explainedDeltas };
}
