/** What every part of the page reads: the ledger's rows, the months on the strip and the chosen ones among them. */
import type { Book, Row } from './model/book.ts';
import type { Against, Pair, Reasons } from './model/compare.ts';
import { rangeName, type MonthRange } from './model/months.ts';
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
  /** The net worth's change in each month of the window. */
  readonly worth: readonly WorthMonth[];
}

export function chosenName({ chosen, book }: Pick<Page, 'chosen' | 'book'>): string {
  return rangeName(chosen, book.end);
}

/** A sum for each month of the window. */
export function perMonth({ window }: Pick<Page, 'window'>, rows: readonly Row[], of: (rows: readonly Row[]) => number) {
  return Array.from({ length: window.to - window.from + 1 }, (_, index) =>
    of(rows.filter((row) => row.month === window.from + index)),
  );
}
