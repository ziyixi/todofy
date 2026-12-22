/**
 * What the Alarm does for the shelf besides the backup, one step at a time (../../docs/design.md "Chores"): it reads a
 * new conversion's paragraphs into the search, fetches a book's file from its web address (fetch.ts), takes books away
 * for good once their 30 days are over, and deletes files nothing names any more.
 */
import { deleteUnder } from '@ziyixi/worker-kit/file-parts';
import { fetchBook } from './fetch.ts';
import { originalsPrefix, revisionPrefix } from './files.ts';
import { ORIGINAL_MS, PURGE_MS } from './limits.ts';
import type { BookRow, Leftover, Passage, SourceRow, Store } from './store.ts';

/** A row of a conversion's `find.json`: chapter, paragraph, page, words. */
type FoundRow = readonly [chapter: number, block: string, page: number, text: string];

type Chore =
  | { readonly kind: 'index'; readonly at: number; readonly book: BookRow }
  | { readonly kind: 'purge'; readonly at: number; readonly book: BookRow }
  | { readonly kind: 'fetch'; readonly at: number; readonly source: SourceRow }
  | { readonly kind: 'delete'; readonly at: number; readonly leftover: Leftover };

function isFoundRow(row: unknown): row is FoundRow {
  if (!Array.isArray(row)) return false;
  const [chapter, block, page, text] = row as unknown[];
  return Number.isInteger(chapter) && typeof block === 'string' && Number.isInteger(page) && typeof text === 'string';
}

/** The paragraphs with the letters of the book before each, on the scale the converter counts letters in. */
export function passagesOf(rows: readonly unknown[], letters: number): Passage[] {
  const found = rows.filter(isFoundRow);
  const scale =
    letters /
    Math.max(
      1,
      found.reduce((sum, row) => sum + row[3].length, 0),
    );
  let before = 0;
  return found.map(([chapter, block, page, text]) => {
    const letter = Math.round(before * scale);
    before += text.length;
    return { chapter, block, page, letter, text };
  });
}

export class Chores {
  readonly store: Store;
  private readonly files: R2Bucket;
  readonly originals: R2Bucket;
  readonly transact: (fn: () => void) => void;

  constructor(store: Store, files: R2Bucket, originals: R2Bucket, transact: (fn: () => void) => void) {
    this.store = store;
    this.files = files;
    this.originals = originals;
    this.transact = transact;
  }

  /** The chore due first. */
  private next(): Chore | null {
    const chores: Chore[] = this.store
      .leftovers()
      .map((leftover) => ({ kind: 'delete', at: leftover.due_at, leftover }));
    for (const source of this.store.wanted()) chores.push({ kind: 'fetch', at: source.due_at ?? 0, source });
    for (const book of this.store.books()) {
      if (book.deleted_at !== null) chores.push({ kind: 'purge', at: book.deleted_at + PURGE_MS, book });
      else if (book.revision !== book.indexed) chores.push({ kind: 'index', at: 0, book });
    }
    return chores.reduce<Chore | null>((first, chore) => (first === null || chore.at < first.at ? chore : first), null);
  }

  /** When the next step is due (ms); Infinity when none is. */
  due(): number {
    return this.next()?.at ?? Infinity;
  }

  async step(now: number): Promise<void> {
    const chore = this.next();
    if (chore === null || chore.at > now) return;
    if (chore.kind === 'index') await this.index(chore.book);
    else if (chore.kind === 'purge') this.purge(chore.book, now);
    else if (chore.kind === 'fetch') await fetchBook(this, chore.source);
    else if (await deleteUnder(chore.leftover.kind === 'files' ? this.files : this.originals, chore.leftover.prefix))
      this.store.dropLeftover(chore.leftover.prefix);
  }

  private async index({ id, revision, letters }: BookRow): Promise<void> {
    const object = revision === 0 ? null : await this.files.get(`${revisionPrefix(id, revision)}find.json`);
    const rows: unknown = object === null ? [] : await object.json();
    this.transact(() => {
      const book = this.store.book(id);
      // Another conversion may have ended meanwhile: the next step reads that one.
      if (book?.revision !== revision) return;
      this.store.replacePassages(id, passagesOf(Array.isArray(rows) ? rows : [], letters));
      this.store.putBook({ ...book, indexed: revision });
    });
  }

  private purge({ id }: BookRow, now: number): void {
    this.transact(() => {
      this.store.purge(id);
      this.store.leave({ prefix: `${id}/`, kind: 'files', due_at: now });
      this.store.leave({ prefix: originalsPrefix(id), kind: 'originals', due_at: now + ORIGINAL_MS });
    });
  }
}
