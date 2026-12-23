/** What the handlers check of a request, besides what worker-kit's `request` does: texts, counts and the book it names. */
import { namedIds } from '@ziyixi/worker-kit/request';
import { bad, booksError } from './reasons.ts';
import type { BookRow, Store } from './store.ts';

export const ID = /^[a-z0-9-]{8,40}$/;

/** The IDs of a resource name, where its pattern (`books/*`) has a star. */
export const idsOf = (name: string, pattern: string): string[] => namedIds(name, pattern, ID);

export function text(value: string, most: number, what: string, needed = false): string {
  if (value.length > most || (needed && value.trim() === '')) bad(`${what} is empty or too long`);
  return value;
}

export function counts(...values: readonly number[]): void {
  if (values.some((value) => value < 0)) bad('a count is negative');
}

/** A book that is there; `live` for one that is not deleted, which most calls are about. */
export function bookOf(store: Store, name: string, { live = true, pattern = 'books/*' } = {}): BookRow {
  const row = store.book(idsOf(name, pattern)[0] ?? '');
  if (row === undefined || (live && row.deleted_at !== null)) throw booksError('NOT_FOUND');
  return row;
}
