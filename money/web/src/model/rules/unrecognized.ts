/**
 * Rule 8: Flag large unrecognized transactions and unexplained single-day balance jumps as `待查` (review_needed).
 * Flagged items are excluded from BOTH income and spending totals — never guessed.
 */
import { monthOf } from '../months.ts';
import {
  accountKey,
  deltaId,
  deltasOf,
  groupBalances,
  INCOME,
  LIABILITY_KINDS,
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
const MARKET_PRICED_KINDS = new Set<BalanceKind>(['stock_plan', 'investment', 'hsa', 'retirement_401k', 'roth_ira']);
const KNOWN_INCOME_WORDS =
  /\b(?:payroll|salary|paycheck|direct\s*dep(?:osit)?|bonus|tax\s*ref(?:und)?|irs|dividend|interest|reimburs|employer)\b|工资|薪资|奖金|退税|分红|利息|报销/i;
const SUSPICIOUS_DEPOSIT_WORDS =
  /\b(?:unknown|unidentified|mystery|wire|ach\s+credit|misc\s+credit|credit\s+memo|cd\s+matur|rollover|check\s*#?\d*)\b|不明|未知|待查|汇款|定存到期/i;

function recurringIncomeMerchants(entries: readonly ClassifiedEntry[]): Set<string> {
  const monthsByMerchant = new Map<string, Set<number>>();
  for (const entry of entries) {
    if (entry.excluded || entry.kind !== INCOME) continue;
    const key = normalizeMerchant(entry.merchant);
    if (key === '') continue;
    const months = monthsByMerchant.get(key) ?? new Set<number>();
    months.add(monthOf(entry.day));
    monthsByMerchant.set(key, months);
  }
  return new Set([...monthsByMerchant].filter(([, months]) => months.size >= 2).map(([key]) => key));
}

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

function isExplainedByTransactions(delta: BalanceDelta, entries: readonly ClassifiedEntry[]): boolean {
  const netFlow = entries
    .filter(
      (entry) =>
        !entry.excluded &&
        accountKey(entry.account, entry.accountEnding) === delta.key &&
        entry.day > delta.fromDay &&
        entry.day <= delta.toDay,
    )
    .reduce((sum, entry) => sum - entry.amountCents, 0);
  if (netFlow === 0) return false;
  const residual = Math.abs(delta.deltaCents - netFlow);
  return residual < LARGE_BALANCE_JUMP_CENTS || residual <= Math.abs(delta.deltaCents) * 0.25;
}

function isAnomalousJump(delta: BalanceDelta): boolean {
  const magnitude = Math.abs(delta.deltaCents);
  if (magnitude < LARGE_BALANCE_JUMP_CENTS) return false;
  if (MARKET_PRICED_KINDS.has(delta.kind) && delta.deltaCents <= 0) return false;
  if (delta.kind === 'retirement_401k' || delta.kind === 'roth_ira') {
    return delta.prevCents <= 0 || delta.deltaCents / delta.prevCents >= 0.05 || magnitude >= 800_000;
  }
  return delta.prevCents <= 0 || magnitude / Math.abs(delta.prevCents) >= 0.1;
}

export interface UnrecognizedResult {
  readonly entries: readonly ClassifiedEntry[];
  readonly review: readonly ReviewItem[];
}

/** Separates large unrecognized transactions and unexplained single-day balance jumps into `待查`. */
export function flagUnrecognized(
  entries: readonly ClassifiedEntry[],
  balances: readonly BalancePoint[],
  displayName: (account: string, ending: string) => string,
  explainedDeltas: ReadonlySet<string>,
): UnrecognizedResult {
  const recurringIncome = recurringIncomeMerchants(entries);
  const kept: ClassifiedEntry[] = [];
  const review: ReviewItem[] = [];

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

  const grouped = groupBalances(balances);
  for (const points of grouped.values()) {
    const latest = points.at(-1);
    if (latest === undefined || LIABILITY_KINDS.has(latest.kind)) continue;
    const name = displayName(latest.account, latest.accountEnding);
    for (const delta of deltasOf(points, name, MAX_JUMP_GAP_DAYS)) {
      if (explainedDeltas.has(deltaId(delta))) continue;
      if (!isAnomalousJump(delta) || isExplainedByTransactions(delta, entries)) continue;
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
