/** What the handlers check of a request: names, texts, counts, days and update masks. */
import { FieldMaskError, updatePaths } from '@ziyixi/proto/field-mask';
import { bad, booksError } from './reasons.ts';
import type { BookRow, Store } from './store.ts';

export const ID = /^[a-z0-9-]{8,40}$/;
const DAY = /^\d{4}-\d{2}-\d{2}$/;

/** The IDs of a resource name, where its pattern (`books/*`) has a star. */
export function idsOf(name: string, pattern: string): string[] {
  const parts = name.split('/');
  const shape = pattern.split('/');
  if (parts.length !== shape.length) throw booksError('NOT_FOUND');
  return parts.filter((part, i) => {
    if (shape[i] === '*' ? !ID.test(part) : part !== shape[i]) throw booksError('NOT_FOUND');
    return shape[i] === '*';
  });
}

export function text(value: string, most: number, what: string, needed = false): string {
  if (value.length > most || (needed && value.trim() === '')) bad(`${what} is empty or too long`);
  return value;
}

export function counts(...values: readonly number[]): void {
  if (values.some((value) => value < 0)) bad('a count is negative');
}

/** The first moment of a day (ms), refused when it is none. */
export function dayStart(day: string): number {
  const at = DAY.test(day) ? Date.parse(`${day}T00:00:00Z`) : Number.NaN;
  if (Number.isNaN(at) || new Date(at).toISOString().slice(0, 10) !== day) bad('a day is not YYYY-MM-DD');
  return at;
}

/** The fields an update names, each one of `known`. */
export function masked<F extends string>(
  mask: { readonly paths: readonly string[] } | undefined,
  known: readonly F[],
): Set<F> {
  let paths: '*' | readonly string[];
  try {
    paths = updatePaths(mask);
  } catch (error) {
    if (error instanceof FieldMaskError) bad(error.message);
    throw error;
  }
  if (paths === '*') return new Set(known);
  if (paths.some((path) => !(known as readonly string[]).includes(path))) bad('update_mask names an unknown field');
  return new Set(paths as readonly F[]);
}

/** A book that is there; `live` for one that is not deleted. */
export function bookOf(store: Store, name: string, { live = true, pattern = 'books/*' } = {}): BookRow {
  const row = store.book(idsOf(name, pattern)[0] ?? '');
  if (row === undefined || (live && row.deleted_at !== null)) throw booksError('NOT_FOUND');
  return row;
}
