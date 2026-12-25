/** Short forms of the ledger's parts for the tests of the rules: invented names, round numbers. */
import { addDays } from '../model/months.ts';
import type { BalanceKind, BalancePoint, ClassifiedEntry, HoldingPoint } from '../model/rules/types.ts';

export type RowOf = Partial<ClassifiedEntry> & Pick<ClassifiedEntry, 'day' | 'merchant' | 'amountCents' | 'kind'>;

/** One row, in the everyday account unless it says otherwise. */
export function entry(row: RowOf): ClassifiedEntry {
  return { category: '', parentCategory: '', account: 'Example Checking', accountEnding: '', excluded: false, ...row };
}

/** An account's balance on each of the given days. */
export function balancesOf(
  account: string,
  kind: BalanceKind,
  days: Readonly<Record<string, number>>,
  accountEnding = '',
): BalancePoint[] {
  return Object.entries(days).map(([day, balanceCents]) => ({ day, account, accountEnding, kind, balanceCents }));
}

/** So many days in a row, the first one `from`. */
export function daysFrom(from: string, count: number): string[] {
  return Array.from({ length: count }, (_, index) => addDays(from, index));
}

/** A value for each of the days. */
export function eachDay(days: readonly string[], valueOn: (day: string, index: number) => number) {
  return Object.fromEntries(days.map((day, index) => [day, valueOn(day, index)]));
}

export function holding(day: string, account: string, security: string, units: number, price: number): HoldingPoint {
  return {
    day,
    account,
    accountEnding: '',
    security,
    unitsMicros: Math.round(units * 1_000_000),
    priceMicros: Math.round(price * 1_000_000),
  };
}
