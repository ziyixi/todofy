/** The shelf as the page knows it: every book and the order they stand in, changed here first and then on the server. */
import { create } from '@ziyixi/proto/protobuf';
import { timestampFromMs, timestampMs, type Timestamp } from '@ziyixi/proto/protobuf/wkt';
import {
  Book_State,
  FolderSchema,
  PlaceSchema,
  ShelfItemSchema,
  ShelfSchema,
  type Book,
  type Shelf,
} from '@ziyixi/proto/books/ui/v1/library_pb';
import type { ReadingDay } from '@ziyixi/proto/books/ui/v1/reading_pb';
import { api, ApiError } from '../api.ts';
import { KeptBooks } from '../kept.ts';
import { network } from '../network.ts';
import { dayOf, type Outbox } from '../outbox.ts';
import { placeOf, type Place } from '../reading.ts';
import { bookId, share } from '../text.ts';
import { isFolder, type Item } from './arrange.ts';

/** While a book is on its way to a text, the shelf looks this often; an upload tells its own page how far it is. */
const WATCH_MS = 4000;
/** And while the service does not answer, whether it does again. */
const AWAY_MS = 30_000;
/** An upload of which no part arrived for so long has broken off, on whatever device it was. */
const BROKEN_MS = 5 * 60_000;
const WORKING: readonly Book_State[] = [Book_State.WAITING, Book_State.CONVERTING];
const working = ({ state, sourceUri }: Book): boolean =>
  WORKING.includes(state) || (state === Book_State.UPLOADING && sourceUri !== '');
/** The days the shelf's chart shows, oldest first. A day may have 23 or 25 hours, so the calendar's days are counted. */
export function lastDays(now: number): string[] {
  const today = new Date(now);
  const back = (days: number) => new Date(today.getFullYear(), today.getMonth(), today.getDate() - days, 12);
  return Array.from({ length: 30 }, (_, k) => dayOf(back(29 - k).getTime()));
}

export const at = (time: Timestamp | undefined): number => (time === undefined ? 0 : timestampMs(time));
export const idOf = (book: Book): string => bookId(book.name);
/** Whether there is a text to read, also while the book is converted again. */
export const readable = (book: Book): boolean => book.revision > 0;
export const lastPlace = (book: Book): Place | null => (book.place === undefined ? null : placeOf(book.place));

/** How much of a book lies behind the reader, 0 to 1. */
export function progress(book: Book): number {
  if (book.place === undefined) return 0;
  return book.place.finished ? 1 : share(book.place.letter, book.letterCount);
}

const itemsOf = (shelf: Shelf): Item[] =>
  shelf.items.map(({ book, folder }) =>
    folder === undefined ? bookId(book) : { id: folder.folderId, title: folder.title, books: folder.books.map(bookId) },
  );

const messageOf = (items: readonly Item[], etag: string): Shelf =>
  create(ShelfSchema, {
    name: 'shelf',
    etag,
    items: items.map((item) =>
      create(
        ShelfItemSchema,
        isFolder(item)
          ? {
              folder: create(FolderSchema, {
                folderId: item.id,
                title: item.title,
                books: item.books.map((book) => `books/${book}`),
              }),
            }
          : { book: `books/${item}` },
      ),
    ),
  });

export class Library {
  items: readonly Item[] = [];
  books: ReadonlyMap<string, Book> = new Map();
  days: readonly ReadingDay[] = [];
  /** The books whose text is on this device. */
  readonly kept = new KeptBooks();
  /** The files this page takes to the shelf: true on their way, false once one did not get there whole. */
  readonly bringing = new Map<string, boolean>();
  private readonly unsent: Pick<Outbox, 'place'> | undefined;
  private etag = '';
  /** The order that waits to be sent, and whether one is on its way: two at once would refuse each other. */
  private waiting: readonly Item[] | null = null;
  private sending = false;
  private watching: ReturnType<typeof setTimeout> | undefined;
  /** Told after every change, wherever it came from. */
  onChange: () => void = () => undefined;
  /** Told why a change did not hold. */
  onError: (error: unknown) => void = () => undefined;

  /** `unsent` knows the places this device could not send yet. */
  constructor(unsent?: Pick<Outbox, 'place'>) {
    this.unsent = unsent;
  }

  /** Whether a book can be opened now: without the service, only one that is on this device. */
  opens(book: Book): boolean {
    return readable(book) && (network.state === 'here' || this.kept.find(idOf(book)) !== undefined);
  }

  /** Whether a book's file is still being uploaded, by this page or by another device that was heard of lately. */
  arrives(book: Book): boolean {
    return this.bringing.get(idOf(book)) ?? Date.now() - at(book.updateTime) < BROKEN_MS;
  }

  /** The books on the shelf, the one read last first. */
  get shelved(): readonly Book[] {
    return [...this.books.values()].filter(({ deleteTime }) => deleteTime === undefined);
  }

  get deleted(): readonly Book[] {
    return [...this.books.values()].filter(({ deleteTime }) => deleteTime !== undefined);
  }

  /** The book to go on with: the one read last and not finished, else the newest unread one, else the last finished. */
  get current(): Book | null {
    const rank = (book: Book): number => {
      const place = lastPlace(book);
      if (place === null) return 1;
      return place.finished ? 0 : 2;
    };
    const time = (book: Book): number => lastPlace(book)?.at ?? at(book.createTime);
    const open = this.shelved.filter((book) => this.opens(book));
    return open.sort((a, b) => rank(b) - rank(a) || time(b) - time(a))[0] ?? null;
  }

  private take(shelf: Shelf): void {
    this.etag = shelf.etag;
    // A newer order of this page's own is on its way: it stays on the screen.
    if (this.waiting === null) this.items = itemsOf(shelf);
    this.books = new Map(shelf.books.map((book) => [idOf(book), this.placed(book)]));
    this.onChange();
    this.watch();
  }

  /** The book at the place this device turned to last, when the service has not heard of it. */
  private placed(book: Book): Book {
    const mine = this.unsent?.place(idOf(book)) ?? null;
    if (mine === null || mine.at <= (lastPlace(book)?.at ?? 0)) return book;
    const { at: time, ...place } = mine;
    return { ...book, place: create(PlaceSchema, { ...place, readTime: timestampFromMs(time) }) };
  }

  async load(): Promise<void> {
    const shelf = await api.getShelf({ name: 'shelf' });
    // Read before a change that is still on its way, it knows nothing of it; the change's own answer follows.
    if (!this.sending) this.take(shelf);
  }

  async loadDays(): Promise<void> {
    const days = lastDays(Date.now());
    const answer = await api.queryReadingDays({ name: 'shelf', startDay: days[0], endDay: days.at(-1) });
    this.days = answer.readingDays;
    this.onChange();
  }

  /** Looks again while a book is on its way to a text, or the service away, and somebody is there to see it. */
  private watch(): void {
    clearTimeout(this.watching);
    const away = network.state !== 'here';
    if (!away && !this.shelved.some(working)) return;
    this.watching = setTimeout(
      () => {
        if (document.visibilityState === 'visible') void this.load().catch(() => this.watch());
        else this.watch();
      },
      away ? AWAY_MS : WATCH_MS,
    );
  }

  /** Puts one book's new state on the shelf. */
  put(book: Book): void {
    this.books = new Map([...this.books, [idOf(book), book]]);
    this.onChange();
    this.watch();
  }

  /** Changes the order at once and then on the server; another device's order wins, and shows. */
  async arrange(items: readonly Item[]): Promise<void> {
    this.items = this.waiting = items;
    this.onChange();
    if (this.sending) return;
    this.sending = true;
    try {
      for (let next: readonly Item[] | null = items; next !== null; next = this.waiting) {
        this.waiting = null;
        this.take(
          await api.updateShelf({ shelf: messageOf(next, this.etag), updateMask: { paths: ['items', 'etag'] } }),
        );
      }
    } catch (error) {
      this.waiting = null;
      this.sending = false;
      this.onError(error);
      if (error instanceof ApiError) await this.load().catch(() => undefined);
    } finally {
      this.sending = false;
    }
  }

  /** Runs a call that changes a book, then reads the shelf, whose order may have changed with it. */
  async change(call: () => Promise<unknown>): Promise<boolean> {
    try {
      await call();
      await this.load();
      return true;
    } catch (error) {
      this.onError(error);
      return false;
    }
  }
}
