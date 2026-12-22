/** What every part of the page reads: the ledger's rows, the months on the strip and the chosen ones among them. */
import type { Book, Row } from './model/book.ts';
import type { Against, Pair, Reasons } from './model/compare.ts';
import { monthOf, rangeName, type MonthRange } from './model/months.ts';
import type { Move } from './model/savings.ts';
import type { WorthMonth } from './model/worth.ts';

export interface Page {
  readonly book: Book;
  readonly moves: readonly Move[];
  /** The twelve months on the strip. */
  readonly window: MonthRange;
  /** The months every number is about. */
  readonly chosen: MonthRange;
  readonly pair: Pair;
  readonly reasons: Reasons;
  readonly against: Against;
  /** Whether there is a stretch to compare the chosen months with at all. */
  readonly comparable: boolean;
  /** The net worth's change in each month of the window. */
  readonly worth: readonly WorthMonth[];
}

/** The chosen months the ledger has: before its first one there is nothing to name or to share a sum among. */
function covered({ chosen, book }: Pick<Page, 'chosen' | 'book'>): MonthRange {
  const first = monthOf(book.start);
  return chosen.from < first && first <= chosen.to ? { from: first, to: chosen.to } : chosen;
}

export function chosenName(page: Pick<Page, 'chosen' | 'book'>): string {
  return rangeName(covered(page), page.book.end);
}

/** How many months the page's sums are about. */
export function monthsOf(page: Pick<Page, 'chosen' | 'book'>): number {
  const { from, to } = covered(page);
  return to - from + 1;
}

/** A sum for each month of the window. */
export function perMonth({ window }: Pick<Page, 'window'>, rows: readonly Row[], of: (rows: readonly Row[]) => number) {
  return Array.from({ length: window.to - window.from + 1 }, (_, index) =>
    of(rows.filter((row) => row.month === window.from + index)),
  );
}
