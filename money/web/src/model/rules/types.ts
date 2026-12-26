/**
 * Shared types and small helpers for the pure-function ledger classification rules.
 * Raw stored transactions and daily account balances go in; classified entries and items needing review come out.
 */
import { AccountKind, LedgerTransaction_Kind as Kind } from '@ziyixi/proto/money/feed/v1/ledger_feed_pb';
import type { AccountBalanceDay, AccountHoldingDay, Transaction } from '@ziyixi/proto/money/ui/v1/ledger_pb';

export type RawEntry = Pick<
  Transaction,
  'day' | 'merchant' | 'amountCents' | 'kind' | 'category' | 'parentCategory' | 'account' | 'accountEnding' | 'excluded'
>;

export type BalanceKind =
  | 'checking'
  | 'savings'
  | 'credit'
  | 'cd'
  | 'investment'
  | 'hsa'
  | 'stock_plan'
  | 'retirement_401k'
  | 'roth_ira'
  | 'loan'
  | 'other';

/** Liability kinds whose positive balances represent debt rather than assets or savings. */
export const LIABILITY_KINDS: ReadonlySet<BalanceKind> = new Set(['credit', 'loan']);

/** Market-priced asset kinds whose balances fluctuate daily with security prices. */
export const MARKET_PRICED_KINDS: ReadonlySet<BalanceKind> = new Set([
  'stock_plan',
  'investment',
  'hsa',
  'retirement_401k',
  'roth_ira',
]);

export interface BalancePoint {
  readonly day: string;
  readonly account: string;
  readonly accountEnding: string;
  readonly kind: BalanceKind;
  readonly balanceCents: number;
}

/** One daily security holding in exact fixed-point micros (10^-6 scale). */
export interface HoldingPoint {
  readonly day: string;
  readonly account: string;
  readonly accountEnding: string;
  readonly security: string;
  readonly unitsMicros: number;
  readonly priceMicros: number;
}

export type RuleId =
  | 'card-replacement'
  | 'rent-bundle'
  | 'investments'
  | 'cd-maturity'
  | 'balance-transfers'
  | 'holdings'
  | 'equity-income'
  | 'retirement'
  | 'treasury-interest'
  | 'unrecognized';

export interface ClassifiedEntry extends RawEntry {
  /** Derived from account balance changes rather than an exact transaction row. */
  readonly estimated?: boolean;
  /** Synthesized by a classification rule rather than present in the original raw transactions. */
  readonly synthetic?: boolean;
  /** Which rule produced or reclassified this row. */
  readonly rule?: RuleId;
  /** Known savings/investment destination account display name. */
  readonly place?: string;
  /** Broad savings placement category. */
  readonly savingsKind?: 'investment' | 'retirement' | 'savings';
  /** Structured income-source classification for flow chart and 3-part income summary. */
  readonly sourceKind?: 'equity' | 'retirement' | 'interest';
  /** Internal security purchase inside an HSA or investment account: neither spending nor a withdrawal. */
  readonly skipMove?: boolean;
}

export interface ReviewItem {
  readonly id: string;
  readonly day: string;
  readonly month: number;
  readonly title: string;
  readonly account: string;
  /** Signed cents: positive for outflows or upward balance jumps, negative for inflows or drops. */
  readonly cents: number;
  readonly reason: string;
  readonly source: 'transaction' | 'balance_jump';
}

export interface BalanceDelta {
  readonly key: string;
  readonly account: string;
  readonly accountEnding: string;
  readonly displayName: string;
  readonly kind: BalanceKind;
  readonly fromDay: string;
  readonly toDay: string;
  readonly gapDays: number;
  readonly prevCents: number;
  readonly currCents: number;
  readonly deltaCents: number;
}

export interface ClassifiedLedger {
  readonly entries: readonly ClassifiedEntry[];
  readonly review: readonly ReviewItem[];
  readonly accountKinds: ReadonlyMap<string, BalanceKind>;
}

export const EQUITY_INCOME_NAME = '股票收入（估算）';
export const EXACT_EQUITY_INCOME_NAME = '股票归属';
export const RETIREMENT_INCOME_NAME = '退休金存入（估算）';
export const EXACT_RETIREMENT_INCOME_NAME = '退休存入';
export const HEALTH_INCOME_NAME = '健康账户存入';
export const TREASURY_INTEREST_NAME = '国债利息（估算）';

/** A security that is cash: a settlement or money market fund, always worth 1. */
export const CASH_FUND =
  /^(?:SPAXX|FDRXX|FZFXX|FDLXX|SPRXX|VMFXX|SWVXX|SNSXX|USD|CUR:USD|CASH)$|\bcash\b|money\s*market/i;

const DAY_MS = 86_400_000;

const PROTO_ACCOUNT_KINDS: Readonly<Partial<Record<AccountKind, BalanceKind>>> = {
  [AccountKind.CHECKING]: 'checking',
  [AccountKind.SAVINGS]: 'savings',
  [AccountKind.CREDIT]: 'credit',
  [AccountKind.CD]: 'cd',
  [AccountKind.INVESTMENT]: 'investment',
  [AccountKind.HSA]: 'hsa',
  [AccountKind.STOCK_PLAN]: 'stock_plan',
  [AccountKind.RETIREMENT_401K]: 'retirement_401k',
  [AccountKind.ROTH_IRA]: 'roth_ira',
  [AccountKind.LOAN]: 'loan',
  [AccountKind.OTHER]: 'other',
};

export function toBalancePoint(
  row: Pick<AccountBalanceDay, 'day' | 'account' | 'accountEnding' | 'kind' | 'balanceCents'>,
): BalancePoint {
  return {
    day: row.day,
    account: row.account,
    accountEnding: row.accountEnding,
    kind: PROTO_ACCOUNT_KINDS[row.kind] ?? 'other',
    balanceCents: row.balanceCents,
  };
}

export function toHoldingPoint(
  row: Pick<AccountHoldingDay, 'day' | 'account' | 'accountEnding' | 'security' | 'unitsMicros' | 'priceMicros'>,
): HoldingPoint {
  return {
    day: row.day,
    account: row.account,
    accountEnding: row.accountEnding,
    security: row.security,
    unitsMicros: Number(row.unitsMicros),
    priceMicros: Number(row.priceMicros),
  };
}

/** Exact USD cents = round(unitsMicros * priceMicros / 10^10) using BigInt to avoid float drift. */
export function holdingValueCents(unitsMicros: number, priceMicros: number): number {
  const product = BigInt(unitsMicros) * BigInt(priceMicros);
  const scale = 10_000_000_000n;
  const half = 5_000_000_000n;
  return Number(product >= 0n ? (product + half) / scale : (product - half) / scale);
}

export function accountKey(account: string, ending: string): string {
  return `${account}\0${ending}`;
}

/** Unique identity of one daily balance series: (account, account_ending, kind). */
export function balanceSeriesKey(account: string, ending: string, kind: BalanceKind): string {
  return `${account}\0${ending}\0${kind}`;
}

export function daysBetween(fromDay: string, toDay: string): number {
  return Math.round((Date.parse(`${toDay}T00:00:00Z`) - Date.parse(`${fromDay}T00:00:00Z`)) / DAY_MS);
}

/** Normalized merchant text for fuzzy equality across replacement cards and reversals. */
export function normalizeMerchant(merchant: string): string {
  return merchant
    .toLowerCase()
    .replace(/[#*]|\b[a-z]*\d[\w-]*\b/g, ' ')
    .replace(/[^a-z0-9\u4e00-\u9fff]+/g, ' ')
    .trim();
}

/** Display names matching book.ts: append last digits only when an account name has more than one ending. */
export function buildDisplayNames(
  entries: readonly RawEntry[],
  balances: readonly BalancePoint[],
): (account: string, ending: string) => string {
  const endings = new Map<string, Set<string>>();
  for (const { account, accountEnding } of entries)
    endings.set(account, (endings.get(account) ?? new Set<string>()).add(accountEnding));
  for (const { account, accountEnding } of balances)
    endings.set(account, (endings.get(account) ?? new Set<string>()).add(accountEnding));
  return (account, ending) => {
    const base = account === '' ? '（无名称）' : account;
    return ending !== '' && (endings.get(account)?.size ?? 0) > 1 ? `${base} ··${ending}` : base;
  };
}

/**
 * The BalanceKind of each (account, account_ending) key, as its newest day has it: a day handed over with another kind is
 * a slip or was corrected later. Two kinds on the same day are two accounts of one name: that key is left out, so that
 * transaction-side rules do not take one for the other.
 */
export function buildAccountKinds(balances: readonly BalancePoint[]): Map<string, BalanceKind> {
  const newest = new Map<string, { readonly day: string; readonly kinds: Set<BalanceKind> }>();
  for (const { account, accountEnding, day, kind } of balances) {
    const key = accountKey(account, accountEnding);
    const own = newest.get(key);
    if (own === undefined || day > own.day) newest.set(key, { day, kinds: new Set([kind]) });
    else if (day === own.day) own.kinds.add(kind);
  }
  const kinds = new Map<string, BalanceKind>();
  for (const [key, { kinds: values }] of newest) {
    if (values.size === 1) {
      const [only] = values;
      if (only !== undefined) kinds.set(key, only);
    }
  }
  return kinds;
}

/** Daily balance points grouped by unique (account, account_ending, kind) identity, sorted ascending by day. */
export function groupBalances(balances: readonly BalancePoint[]): Map<string, BalancePoint[]> {
  const byAccount = new Map<string, Map<string, BalancePoint>>();
  for (const point of balances) {
    const key = balanceSeriesKey(point.account, point.accountEnding, point.kind);
    const days = byAccount.get(key) ?? new Map<string, BalancePoint>();
    days.set(point.day, point);
    byAccount.set(key, days);
  }
  const result = new Map<string, BalancePoint[]>();
  for (const [key, days] of byAccount)
    result.set(
      key,
      [...days.values()].sort((a, b) => (a.day < b.day ? -1 : a.day > b.day ? 1 : 0)),
    );
  return result;
}

const BLIP_DAYS = 3;
const BLIP_REACH = 7;

/** Filters temporary 1-3 day feed blips that jump away from a level and immediately revert to it. */
export function steadyBalances(points: readonly BalancePoint[]): BalancePoint[] {
  const blips = new Set<number>();
  for (let before = 0; before < points.length; before++) {
    for (let after = before + 2; after <= Math.min(points.length - 1, before + BLIP_DAYS + 1); after++) {
      if (isBlipSpan(points, before, after)) {
        for (let at = before + 1; at < after; at++) blips.add(at);
      }
    }
  }
  return points.filter((_, index) => !blips.has(index));
}

function isBlipSpan(points: readonly BalancePoint[], before: number, after: number): boolean {
  const from = points[before];
  const to = points[after];
  if (from === undefined || to === undefined || daysBetween(from.day, to.day) > BLIP_REACH) return false;
  const away = points.slice(before + 1, after).map((point) => point.balanceCents - from.balanceCents);
  const least = Math.min(...away.map(Math.abs));
  const oneSide = away.every((diff) => diff > 0) || away.every((diff) => diff < 0);
  const threshold = Math.max(50_000, Math.round(Math.abs(from.balanceCents) * 0.05));
  return oneSide && least >= threshold && Math.abs(to.balanceCents - from.balanceCents) < least / 2;
}

/** Consecutive balance changes for one account's steady series. */
export function deltasOf(points: readonly BalancePoint[], displayName: string, maxGapDays: number): BalanceDelta[] {
  const clean = steadyBalances(points);
  const out: BalanceDelta[] = [];
  for (let index = 1; index < clean.length; index++) {
    const prev = clean[index - 1];
    const curr = clean[index];
    if (prev === undefined || curr === undefined) continue;
    const gapDays = daysBetween(prev.day, curr.day);
    if (gapDays <= 0 || gapDays > maxGapDays) continue;
    const deltaCents = curr.balanceCents - prev.balanceCents;
    if (deltaCents === 0) continue;
    out.push({
      key: accountKey(curr.account, curr.accountEnding),
      account: curr.account,
      accountEnding: curr.accountEnding,
      displayName,
      kind: curr.kind,
      fromDay: prev.day,
      toDay: curr.day,
      gapDays,
      prevCents: prev.balanceCents,
      currCents: curr.balanceCents,
      deltaCents,
    });
  }
  return out;
}

export function deltaId(delta: Pick<BalanceDelta, 'key' | 'kind' | 'fromDay' | 'toDay'>): string {
  return `${delta.key}\0${delta.kind}\0${delta.fromDay}\0${delta.toDay}`;
}

export function median(values: readonly number[]): number {
  if (values.length === 0) return 0;
  const sorted = [...values].sort((a, b) => a - b);
  const mid = Math.floor(sorted.length / 2);
  const hi = sorted[mid] ?? 0;
  const lo = sorted[mid - 1] ?? hi;
  return sorted.length % 2 === 1 ? hi : (lo + hi) / 2;
}

export function isNonExcluded(entry: RawEntry): boolean {
  return !entry.excluded;
}

export const SPENDING = Kind.SPENDING;
export const INCOME = Kind.INCOME;
export const TRANSFER = Kind.TRANSFER;
