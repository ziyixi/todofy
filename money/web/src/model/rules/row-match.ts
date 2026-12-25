/**
 * Which rows of the ledger say why a balance changed. The bank dates a row up to a week before the balance shows it,
 * and a balance may take several rows in one step.
 */
import { monthOf } from '../months.ts';
import {
  accountKey,
  daysBetween,
  INCOME,
  normalizeMerchant,
  type BalanceDelta,
  type ClassifiedEntry,
} from './types.ts';

/** Money that a row puts into an account (positive) or takes out of it. */
export interface Flow {
  readonly day: string;
  readonly cents: number;
}

const MAX_DAYS_BEFORE = 8;
const MAX_DAYS_AFTER = 4;
/** A single row of just this amount may be older still. */
const MAX_DAYS_BEFORE_EXACT = 14;
const EXACT_CENTS = 100;
/** More rows than this add up to anything by chance. */
const MAX_ROWS_OF_SUM = 3;
const MAX_FLOWS = 24;

/** Whether one, two or three of `amounts` add up to `cents`, give or take `tolerance`. */
export function addsUp(amounts: readonly number[], cents: number, tolerance: number): boolean {
  const search = (from: number, left: number, rows: number): boolean => {
    if (rows > 0 && Math.abs(left) <= tolerance) return true;
    if (rows === MAX_ROWS_OF_SUM) return false;
    return amounts.some((amount, index) => index >= from && search(index + 1, left - amount, rows + 1));
  };
  return search(0, cents, 0);
}

/** The rows of each account, as what they put into it. */
export function flowsByAccount(entries: readonly ClassifiedEntry[]): Map<string, Flow[]> {
  const all = new Map<string, Flow[]>();
  for (const entry of entries) {
    if (entry.excluded || entry.synthetic === true || entry.amountCents === 0) continue;
    const key = accountKey(entry.account, entry.accountEnding);
    const flows = all.get(key) ?? [];
    flows.push({ day: entry.day, cents: -entry.amountCents });
    all.set(key, flows);
  }
  return all;
}

/** Whether rows near a balance change explain `cents` of it. */
export function explainsStep(
  flows: readonly Flow[],
  { fromDay, toDay }: Pick<BalanceDelta, 'fromDay' | 'toDay'>,
  cents: number,
  tolerance: number,
): boolean {
  const sameDays = flows.filter(({ day }) => day > fromDay && day <= toDay);
  const sum = sameDays.reduce((total, flow) => total + flow.cents, 0);
  if (sameDays.length > 0 && Math.abs(sum - cents) <= tolerance) return true;
  const near = flows.filter(({ day }) => {
    const before = daysBetween(day, toDay);
    return before <= MAX_DAYS_BEFORE && before >= -MAX_DAYS_AFTER;
  });
  const largest = near.map((flow) => flow.cents).sort((a, b) => Math.abs(b) - Math.abs(a));
  if (addsUp(largest.slice(0, MAX_FLOWS), cents, tolerance)) return true;
  return flows.some((flow) => {
    const before = daysBetween(flow.day, toDay);
    const near = before <= MAX_DAYS_BEFORE_EXACT && before >= -MAX_DAYS_AFTER;
    return near && Math.abs(flow.cents - cents) <= EXACT_CENTS;
  });
}

/** Who pays the owner in two months or more. */
export function recurringIncomeMerchants(entries: readonly ClassifiedEntry[]): Set<string> {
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
