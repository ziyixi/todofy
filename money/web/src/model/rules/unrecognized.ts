/**
 * Rule 8: Flag large unrecognized transactions and unexplained single-day balance jumps as `待查` (review_needed).
 * Flagged items are excluded from BOTH income and spending totals — never guessed. A jump that rows explain (the bank
 * dates a row up to a week earlier), one that is taken back within a week, and one on a day whose complete holdings
 * say what was added are none.
 */
import { monthOf } from '../months.ts';
import { isHoldingCoveredDay, type HoldingSpan } from './holdings.ts';
import { explainsStep, recurringIncomeMerchants, type Flow } from './row-match.ts';
import {
  accountKey,
  daysBetween,
  deltaId,
  deltasOf,
  groupBalances,
  INCOME,
  LIABILITY_KINDS,
  MARKET_PRICED_KINDS,
  normalizeMerchant,
  SPENDING,
  type BalanceDelta,
  type BalanceKind,
  type BalancePoint,
  type ClassifiedEntry,
  type ReviewItem,
} from './types.ts';

/** Minimum amount for an uncategorized debit or suspicious deposit to be flagged as 待查 ($3,000). */
export const LARGE_UNRECOGNIZED_TX_CENTS = 300_000;
/** Minimum amount for any one-off uncategorized non-recurring income to be flagged as 待查 ($10,000). */
export const HUGE_UNRECOGNIZED_INCOME_CENTS = 1_000_000;
/** Minimum unexplained single-day balance jump to be flagged as 待查 ($5,000). */
export const LARGE_BALANCE_JUMP_CENTS = 500_000;

const MAX_JUMP_GAP_DAYS = 3;
/** Where no price moves the balance, a change over a longer gap is one too. */
const MAX_CASH_GAP_DAYS = 8;
const SETTLED_DAYS = 7;
const LEAST_TOLERANCE_CENTS = 500;
const AMOUNT_TOLERANCE = 0.02;
/** What the market may add to a transfer into a brokerage account on the day it arrives. */
const MARKET_SHARE = 0.025;
/** Accounts whose complete daily holdings say what was added: every other change is a price move. */
const KNOWN_BY_HOLDINGS = new Set<BalanceKind>(['stock_plan', 'retirement_401k', 'roth_ira']);
const KNOWN_INCOME_WORDS =
  /\b(?:payroll|salary|paycheck|direct\s*dep(?:osit)?|bonus|tax\s*ref(?:und)?|irs|dividend|interest|reimburs|employer)\b|工资|薪资|奖金|退税|分红|利息|报销/i;
const SUSPICIOUS_DEPOSIT_WORDS =
  /\b(?:unknown|unidentified|mystery|wire|ach\s+credit|misc\s+credit|credit\s+memo|cd\s+matur|rollover|check\s*#?\d*)\b|不明|未知|待查|汇款|定存到期/i;

function isUnrecognizedTransaction(entry: ClassifiedEntry, recurringIncome: ReadonlySet<string>): boolean {
  if (entry.excluded || entry.estimated === true || entry.rule !== undefined) return false;
  const amount = Math.abs(entry.amountCents);
  if (amount < LARGE_UNRECOGNIZED_TX_CENTS) return false;
  if (entry.kind === SPENDING) return entry.category === '';
  if (entry.kind === INCOME) {
    if (entry.category !== '' || KNOWN_INCOME_WORDS.test(entry.merchant)) return false;
    if (recurringIncome.has(normalizeMerchant(entry.merchant))) return false;
    return amount >= HUGE_UNRECOGNIZED_INCOME_CENTS || SUSPICIOUS_DEPOSIT_WORDS.test(entry.merchant);
  }
  return false;
}

/**
 * Whether half of a jump, or more, was gone again some days later without a row that says where to: the source had an
 * account wrong for a while.
 */
function isTakenBack(delta: BalanceDelta, flows: readonly Flow[], points: readonly BalancePoint[]): boolean {
  const later = points.findLast(({ day }) => day > delta.toDay && daysBetween(delta.toDay, day) <= SETTLED_DAYS);
  if (later === undefined) return false;
  const since = flows
    .filter(({ day }) => day > delta.toDay && day <= later.day)
    .reduce((sum, { cents }) => sum + cents, 0);
  const left = later.balanceCents - since - delta.prevCents;
  return (left * Math.sign(delta.deltaCents)) / Math.abs(delta.deltaCents) < 0.5;
}

/**
 * Whether the account's own rows, or the transfers that another rule sent there, say where a jump comes from: the jump
 * alone, or all that happened in the week up to it (a refused payment leaves the balance and comes back without a row).
 */
function isExplainedByRows(delta: BalanceDelta, flows: readonly Flow[], points: readonly BalancePoint[]): boolean {
  const market = MARKET_PRICED_KINDS.has(delta.kind) ? Math.abs(delta.prevCents) * MARKET_SHARE : 0;
  const tolerance = Math.max(LEAST_TOLERANCE_CENTS, Math.abs(delta.deltaCents) * AMOUNT_TOLERANCE, market);
  if (explainsStep(flows, delta, delta.deltaCents, tolerance)) return true;
  const after = delta.prevCents + delta.deltaCents;
  return points.some(({ day, balanceCents }) => {
    if (day >= delta.toDay || daysBetween(day, delta.toDay) > SETTLED_DAYS) return false;
    const known = flows.filter((flow) => flow.day > day && flow.day <= delta.toDay);
    const sum = known.reduce((all, { cents }) => all + cents, 0);
    return known.length > 0 && Math.abs(after - balanceCents - sum) <= tolerance;
  });
}

function isAnomalousJump(delta: BalanceDelta): boolean {
  const magnitude = Math.abs(delta.deltaCents);
  if (magnitude < LARGE_BALANCE_JUMP_CENTS) return false;
  if (MARKET_PRICED_KINDS.has(delta.kind) && delta.deltaCents <= 0) return false;
  if (delta.kind === 'retirement_401k' || delta.kind === 'roth_ira') {
    return delta.prevCents <= 0 || delta.deltaCents / delta.prevCents >= 0.05 || magnitude >= 800_000;
  }
  // Only a price makes a large account move by a large amount.
  if (!MARKET_PRICED_KINDS.has(delta.kind)) return true;
  return delta.prevCents <= 0 || magnitude / Math.abs(delta.prevCents) >= 0.1;
}

/** What the ledger's rows put into one account: its own rows, and the ones whose other side was found to be there. */
function flowsInto(entries: readonly ClassifiedEntry[], key: string, name: string): Flow[] {
  return entries.flatMap((entry): Flow[] => {
    if (entry.excluded || entry.synthetic === true || entry.amountCents === 0) return [];
    if (accountKey(entry.account, entry.accountEnding) === key) return [{ day: entry.day, cents: -entry.amountCents }];
    return entry.place === name ? [{ day: entry.day, cents: entry.amountCents }] : [];
  });
}

export interface UnrecognizedContext {
  readonly holdingReview?: readonly ReviewItem[];
  readonly balances: readonly BalancePoint[];
  readonly displayName: (account: string, ending: string) => string;
  readonly explainedDeltas: ReadonlySet<string>;
  readonly coveredByHoldings?: ReadonlyMap<string, readonly HoldingSpan[]>;
}

/** The jumps of one account that nothing explains. */
function unexplainedJumps(
  points: readonly BalancePoint[],
  name: string,
  entries: readonly ClassifiedEntry[],
  ctx: UnrecognizedContext,
): BalanceDelta[] {
  const latest = points.at(-1);
  if (latest === undefined || LIABILITY_KINDS.has(latest.kind)) return [];
  const key = accountKey(latest.account, latest.accountEnding);
  const covered = KNOWN_BY_HOLDINGS.has(latest.kind) ? ctx.coveredByHoldings?.get(key) : undefined;
  const longest = MARKET_PRICED_KINDS.has(latest.kind) ? MAX_JUMP_GAP_DAYS : MAX_CASH_GAP_DAYS;
  const jumps = deltasOf(points, name, longest).filter(
    (delta) =>
      isAnomalousJump(delta) && !ctx.explainedDeltas.has(deltaId(delta)) && !isHoldingCoveredDay(covered, delta.toDay),
  );
  if (jumps.length === 0) return [];
  const flows = flowsInto(entries, key, name);
  return jumps.filter((delta) => !isTakenBack(delta, flows, points) && !isExplainedByRows(delta, flows, points));
}

export interface UnrecognizedResult {
  readonly entries: readonly ClassifiedEntry[];
  readonly review: readonly ReviewItem[];
}

/** Separates large unrecognized transactions and unexplained single-day balance jumps into `待查`. */
export function flagUnrecognized(entries: readonly ClassifiedEntry[], ctx: UnrecognizedContext): UnrecognizedResult {
  const { displayName } = ctx;
  const recurringIncome = recurringIncomeMerchants(entries);
  const kept: ClassifiedEntry[] = [];
  const review = [...(ctx.holdingReview ?? [])];

  entries.forEach((entry, index) => {
    if (!isUnrecognizedTransaction(entry, recurringIncome)) {
      kept.push(entry);
      return;
    }
    const account = displayName(entry.account, entry.accountEnding);
    const isIncome = entry.kind === INCOME;
    review.push({
      id: `tx:${entry.day}:${account}:${entry.amountCents}:${index}`,
      day: entry.day,
      month: monthOf(entry.day),
      title: entry.merchant,
      account,
      cents: isIncome ? -entry.amountCents : entry.amountCents,
      reason: isIncome ? '大额未识别入账，暂不计入收入' : '大额未分类支出，暂不计入花销',
      source: 'transaction',
    });
  });

  for (const points of groupBalances(ctx.balances).values()) {
    const latest = points.at(-1);
    if (latest === undefined) continue;
    const name = displayName(latest.account, latest.accountEnding);
    for (const delta of unexplainedJumps(points, name, entries, ctx)) {
      const direction = delta.deltaCents < 0 ? '大幅下降' : '大幅跳升';
      review.push({
        id: `bal:${delta.toDay}:${delta.key}:${delta.deltaCents}`,
        day: delta.toDay,
        month: monthOf(delta.toDay),
        title: `${name}单日余额跳动`,
        account: name,
        cents: delta.deltaCents,
        reason: `单日余额${direction}且无匹配转账或流水，暂不计入收支`,
        source: 'balance_jump',
      });
    }
  }

  review.sort((a, b) => (a.day < b.day ? 1 : a.day > b.day ? -1 : Math.abs(b.cents) - Math.abs(a.cents)));
  return { entries: kept, review };
}
