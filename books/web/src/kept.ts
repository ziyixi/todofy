/**
 * The books kept on this device: their text and figures, in one browser cache a book. The service worker answers
 * `/files/` from these caches (../vite.config.ts), so a kept book opens without a network, and without waiting for one.
 *
 * A book is kept when it is opened, or when the owner says so. The pictures of its printed pages stay on the server: they
 * are most of its bytes, and the text does not need them. When the room is used up, the book opened longest ago goes.
 */
import type { Book } from '@ziyixi/proto/books/ui/v1/library_pb';
import { keep, kept } from './device.ts';
import { bookId, fileUrl, type Manifest } from './text.ts';

const PREFIX = 'books-text-';
/** What the kept books may take together. */
export const ROOM = 1_000_000_000;
const LANES = 4;
const FIGURES = /\bf\/[a-z0-9-]{1,60}\.webp\b/g;

export interface KeptBook {
  readonly id: string;
  readonly revision: number;
  readonly bytes: number;
  /** When it was opened last, in ms. */
  readonly used: number;
}

/** What it takes to know of a book on the shelf. */
type Kind = Pick<Book, 'name' | 'revision' | 'coverWidth'>;

const nameOf = (id: string, revision: number): string => `${PREFIX}${id}-${String(revision)}`;
/** Whether this browser keeps files for a page: not over plain http, nor in some private windows. */
export const possible = (): boolean => 'caches' in globalThis;
const known = (): readonly KeptBook[] => (possible() ? (kept<KeptBook[]>('files') ?? []) : []);

/** A file of the book, from its cache or else into it; null for one the converter did not write. */
async function take(cache: Cache, url: string): Promise<Response | null> {
  const before = await cache.match(url);
  if (before !== undefined) return before;
  const response = await fetch(url, { credentials: 'same-origin', redirect: 'error', priority: 'low' });
  if (response.status === 404) return null;
  if (!response.ok) throw new Error(`HTTP ${String(response.status)}`);
  await cache.put(url, response.clone());
  return response;
}

/** Runs `work` for every path, a few at a time. */
async function each(paths: readonly string[], work: (path: string) => Promise<void>): Promise<void> {
  const waiting = [...paths];
  const lane = async (): Promise<void> => {
    for (let path = waiting.shift(); path !== undefined; path = waiting.shift()) await work(path);
  };
  await Promise.all(Array.from({ length: LANES }, lane));
}

/** Fills a book's cache; how many bytes it holds. */
async function fill(cache: Cache, { name, revision, coverWidth }: Kind): Promise<number> {
  const url = (path: string): string => fileUrl(bookId(name), revision, path);
  const manifest = await take(cache, url('book.json'));
  if (manifest === null) throw new Error('the book is gone');
  const { chapters } = (await manifest.clone().json()) as Manifest;
  let bytes = (await manifest.arrayBuffer()).byteLength;
  const count = async (path: string): Promise<Response | null> => {
    const file = await take(cache, url(path));
    const size = (await file?.clone().arrayBuffer())?.byteLength ?? 0;
    // Apart from the wait: another file is counted meanwhile.
    bytes += size;
    return file;
  };
  const figures = new Set(coverWidth > 0 ? ['cover.webp', 'find.json'] : ['find.json']);
  await each(
    chapters.map(({ f }) => f),
    async (path) => {
      const rows = (await (await count(path))?.text()) ?? '';
      for (const [figure] of rows.matchAll(FIGURES)) figures.add(figure);
    },
  );
  await each([...figures], async (path) => void (await count(path)));
  return bytes;
}

export class KeptBooks {
  private books: readonly KeptBook[] = known();
  private work: Promise<unknown> = Promise.resolve();
  /** Told after a book came or went. */
  onChange: () => void = () => undefined;

  /** The kept books, the one opened last first. */
  get all(): readonly KeptBook[] {
    return this.books;
  }

  get bytes(): number {
    return this.books.reduce((sum, { bytes }) => sum + bytes, 0);
  }

  find(id: string): KeptBook | undefined {
    return this.books.find((book) => book.id === id);
  }

  private set(books: readonly KeptBook[]): void {
    this.books = [...books].sort((a, b) => b.used - a.used);
    keep('files', this.books.length === 0 ? null : this.books);
    this.onChange();
  }

  /** One change after the other: two at once would each count the room without the other's book. */
  private next<T>(run: () => Promise<T>): Promise<T> {
    const turn = this.work.then(() => {
      // Another window of the page may have kept one meanwhile.
      this.books = known();
      return run();
    });
    this.work = turn.catch(() => undefined);
    return turn;
  }

  /** Forgets what the browser cleared and the books that left the shelf; `shelved` has each book's newest revision. */
  tidy(shelved: ReadonlyMap<string, number>): Promise<void> {
    return this.next(async () => {
      if (!possible()) return;
      const caching = (await caches.keys()).filter((name) => name.startsWith(PREFIX));
      const staying = this.books.filter(
        ({ id, revision }) => shelved.has(id) && caching.includes(nameOf(id, revision)),
      );
      if (staying.length < this.books.length) this.set(staying);
      // A book that is not all here yet goes on where it stopped.
      const names = new Set([
        ...staying.map(({ id, revision }) => nameOf(id, revision)),
        ...[...shelved].map(([id, revision]) => nameOf(id, revision)),
      ]);
      await Promise.all(caching.filter((name) => !names.has(name)).map((name) => caches.delete(name)));
    });
  }

  /** Keeps a book, or the newer revision of one; whether it is all here. */
  keep(book: Kind): Promise<boolean> {
    const { revision } = book;
    const id = bookId(book.name);
    return this.next(async () => {
      if (!possible()) return false;
      const before = this.find(id);
      if (before?.revision === revision) {
        this.set([{ ...before, used: Date.now() }, ...this.books.filter((each) => each !== before)]);
        return true;
      }
      const bytes = await this.filled(book);
      if (bytes === null) return false;
      if (before !== undefined) await caches.delete(nameOf(id, before.revision));
      this.set([{ id, revision, bytes, used: Date.now() }, ...this.books.filter((each) => each.id !== id)]);
      while (this.bytes > ROOM && this.books.length > 1) await this.dropOldest(id);
      return true;
    });
  }

  /** The bytes of a book whose cache is full now; null when it could not be filled. */
  private async filled(book: Kind): Promise<number | null> {
    const id = bookId(book.name);
    const name = nameOf(id, book.revision);
    for (;;) {
      try {
        return await fill(await caches.open(name), book);
      } catch (error) {
        const full = error instanceof DOMException && error.name === 'QuotaExceededError';
        // The browser gives less room than ROOM: an older book makes some.
        if (full && (await this.dropOldest(id))) continue;
        // What came until a network broke off stays for the next time; a full disk gets its room back.
        if (full) await caches.delete(name);
        return null;
      }
    }
  }

  private async dropOldest(but: string): Promise<boolean> {
    const oldest = this.books.findLast(({ id }) => id !== but);
    if (oldest === undefined) return false;
    await this.remove(oldest);
    return true;
  }

  private async remove(book: KeptBook): Promise<void> {
    this.set(this.books.filter((each) => each !== book));
    await caches.delete(nameOf(book.id, book.revision));
  }

  drop(id: string): Promise<void> {
    return this.next(async () => {
      const book = this.find(id);
      if (book !== undefined) await this.remove(book);
    });
  }
}
