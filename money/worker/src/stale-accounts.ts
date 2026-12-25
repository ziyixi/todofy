/**
 * Per-account staleness detector for daily account balances: flags historically active, non-zero accounts whose
 * stored balance has stayed strictly unchanged to the cent for at least STALE_ACCOUNT_MIN_DAYS calendar days.
 * Pure TypeScript (no cloudflare:workers or storage dependencies). Never logs account names or amounts.
 */
import type { AccountKind } from '@ziyixi/proto/money/feed/v1/ledger_feed_pb';
import { addDays, dayDiff } from './days.ts';
import {
  STALE_ACCOUNT_LOOKBACK_DAYS,
  STALE_ACCOUNT_MAX_AVG_GAP_DAYS,
  STALE_ACCOUNT_MAX_MEDIAN_GAP_DAYS,
  STALE_ACCOUNT_MIN_CHANGES,
  STALE_ACCOUNT_MIN_DAYS,
  STALE_ACCOUNT_MIN_PRIOR_DAYS,
} from './limits.ts';
import type { AccountBalanceRow } from './store.ts';

/** One stale account surfaced only on the owner's Money page (never in Ops status or logs). */
export interface StaleAccountSummary {
  readonly account: string;
  readonly accountEnding: string;
  readonly kind: AccountKind;
  readonly unchangedDays: number;
  readonly lastChangedDay: string;
}

/** Privacy-safe aggregate metrics for Home's ops-v1 status: counts and days only. */
export interface StaleAccountsMetrics {
  readonly stale_accounts: number;
  readonly oldest_stale_days: number;
}

function accountKey(row: Pick<AccountBalanceRow, 'account' | 'account_ending' | 'kind'>): string {
  return `${row.account}\0${row.account_ending}\0${String(row.kind)}`;
}

function compareAccounts(a: StaleAccountSummary, b: StaleAccountSummary): number {
  if (b.unchangedDays !== a.unchangedDays) return b.unchangedDays - a.unchangedDays;
  if (a.account !== b.account) return a.account < b.account ? -1 : 1;
  if (a.accountEnding !== b.accountEnding) return a.accountEnding < b.accountEnding ? -1 : 1;
  return a.kind - b.kind;
}

function median(values: readonly number[]): number {
  const sorted = [...values].sort((a, b) => a - b);
  return sorted[Math.floor(sorted.length / 2)] ?? Infinity;
}

function priorChangeDays(rows: readonly AccountBalanceRow[], tailStart: number): string[] {
  const days: string[] = [];
  for (let index = 1; index <= tailStart; index += 1) {
    const prev = rows[index - 1];
    const curr = rows[index];
    if (prev !== undefined && curr !== undefined && curr.balance_cents !== prev.balance_cents) {
      days.push(curr.day);
    }
  }
  return days;
}

function isHistoricallyActive(rows: readonly AccountBalanceRow[], tailStart: number, lastChangedDay: string): boolean {
  const firstDay = rows[0]?.day;
  if (firstDay === undefined) return false;
  const changeDays = priorChangeDays(rows, tailStart);
  if (changeDays.length < STALE_ACCOUNT_MIN_CHANGES) return false;
  const priorSpanDays = dayDiff(firstDay, lastChangedDay);
  if (priorSpanDays < STALE_ACCOUNT_MIN_PRIOR_DAYS) return false;
  if (priorSpanDays / changeDays.length > STALE_ACCOUNT_MAX_AVG_GAP_DAYS) return false;
  const gaps: number[] = [];
  for (let index = 1; index < changeDays.length; index += 1) {
    const prevDay = changeDays[index - 1];
    const currDay = changeDays[index];
    if (prevDay !== undefined && currDay !== undefined) gaps.push(dayDiff(prevDay, currDay));
  }
  return gaps.length > 0 && median(gaps) <= STALE_ACCOUNT_MAX_MEDIAN_GAP_DAYS;
}

/** Evaluates one account's chronologically sorted balance history within the lookback window. */
function evaluateAccount(rows: readonly AccountBalanceRow[], referenceDay: string): StaleAccountSummary | null {
  const last = rows.at(-1);
  if (last === undefined || last.balance_cents === 0) return null;

  let tailStart = rows.length - 1;
  while (tailStart > 0 && rows[tailStart - 1]?.balance_cents === last.balance_cents) {
    tailStart -= 1;
  }
  if (tailStart === 0) return null;

  const lastChangedDay = rows[tailStart]?.day;
  if (lastChangedDay === undefined) return null;

  const unchangedDays = dayDiff(lastChangedDay, referenceDay);
  if (unchangedDays < STALE_ACCOUNT_MIN_DAYS) return null;
  if (!isHistoricallyActive(rows, tailStart, lastChangedDay)) return null;

  return {
    account: last.account,
    accountEnding: last.account_ending,
    kind: last.kind as AccountKind,
    unchangedDays,
    lastChangedDay,
  };
}

/**
 * Finds all historically active non-zero accounts whose daily balance has stayed strictly unchanged for at least
 * STALE_ACCOUNT_MIN_DAYS up to `referenceDay` (defaults to the latest day present in `rows`), longest unchanged first.
 */
export function detectStaleAccounts(rows: readonly AccountBalanceRow[], referenceDay?: string): StaleAccountSummary[] {
  if (rows.length === 0) return [];
  let refDay = referenceDay ?? '';
  if (refDay === '') {
    for (const row of rows) {
      if (row.day > refDay) refDay = row.day;
    }
  }
  if (refDay === '') return [];
  const earliestDay = addDays(refDay, -STALE_ACCOUNT_LOOKBACK_DAYS);

  const byAccount = new Map<string, AccountBalanceRow[]>();
  for (const row of rows) {
    if (row.day < earliestDay || row.day > refDay) continue;
    const key = accountKey(row);
    const list = byAccount.get(key);
    if (list === undefined) byAccount.set(key, [row]);
    else list.push(row);
  }

  const stale: StaleAccountSummary[] = [];
  for (const list of byAccount.values()) {
    list.sort((a, b) => (a.day < b.day ? -1 : a.day > b.day ? 1 : 0));
    const result = evaluateAccount(list, refDay);
    if (result !== null) stale.push(result);
  }
  return stale.sort(compareAccounts);
}

/** Privacy-safe Ops metrics for `account_balance_stale`, or null when no account is stale. */
export function staleAccountsMetrics(stale: readonly StaleAccountSummary[]): StaleAccountsMetrics | null {
  const oldest = stale[0];
  if (stale.length === 0 || oldest === undefined) return null;
  return { stale_accounts: stale.length, oldest_stale_days: oldest.unchangedDays };
}
