/**
 * The owner API (proto/books/ui/v1) and the shared backup methods (proto/common/backup/v1): one handler per rpc, inside
 * BooksState (state.ts), after the Worker's checks (index.ts). Text the owner or a file wrote never reaches a log.
 */
import type { StoreHost } from '@ziyixi/backup-kit/store';
import { storeBackupHandlers } from '@ziyixi/backup-kit/store-api';
import type { BooksUiService } from '@ziyixi/proto/books/ui/v1/books_ui_service_pb';
import {
  QueryReadingDaysResponseSchema,
  RecordReadingResponseSchema,
  SearchPassagesResponseSchema,
} from '@ziyixi/proto/books/ui/v1/books_ui_service_pb';
import {
  Book_Failure as Failure,
  Book_State as State,
  type Book,
  type Place,
  type Shelf,
} from '@ziyixi/proto/books/ui/v1/library_pb';
import { Mark_Color as Color, type Mark } from '@ziyixi/proto/books/ui/v1/reading_pb';
import type { ServiceHandlers, ShapeOf } from '@ziyixi/proto/http-transcoder';
import { create } from '@ziyixi/proto/protobuf';
import { EmptySchema } from '@ziyixi/proto/protobuf/wkt';
import type { OwnerCall } from '@ziyixi/worker-kit/owner-service';
import { dayStart, namedFields } from '@ziyixi/worker-kit/request';
import { addressOf, bookAt, titleIn } from './address.ts';
import { arranged, rearranged, type Item } from './arrangement.ts';
import { fileless, order } from './fetch.ts';
import { originalsPrefix } from './files.ts';
import {
  AGE_SECONDS_MAX,
  BLOCK_MAX,
  BOOKS_MAX,
  DAILY_REVISIONS,
  DAY_MS,
  DAYS_MAX,
  DEVICE_MAX,
  FILE_MAX_BYTES,
  FOLDER_TITLE_MAX,
  MARKS_MAX,
  NOTE_MAX,
  PART_BYTES,
  QUERY_MAX,
  QUOTE_MAX,
  READ_SECONDS_MAX,
  STRETCHES_MAX,
  TITLE_MAX,
} from './limits.ts';
import { listHandlers } from './lists.ts';
import {
  bookName,
  markMessage,
  matchesMessage,
  oneBook,
  placeMessage,
  readingMessage,
  shelfMessage,
} from './messages.ts';
import { bad, booksError } from './reasons.ts';
import { bookOf, counts, ID, idsOf, text } from './requests.ts';
import type { BookRow, MarkRow, Store } from './store.ts';
import { lettersIn, merged, type Span } from './stretches.ts';

/** What BooksState gives every handler. */
export interface ApiState {
  readonly store: Store;
  readonly transact: <T>(fn: () => T) => T;
  readonly backup: StoreHost;
  /** The converted books' bucket. */
  readonly files: R2Bucket;
  /** Sets the Alarm for work a call left. */
  readonly arm: () => Promise<void>;
}

type Call = OwnerCall<ApiState>;

// ---- reading a request ---------------------------------------------------------------------------------------------

const FOLDER_ID = /^[a-z0-9-]{1,40}$/;

function shelfName(name: string): void {
  if (name !== 'shelf') throw booksError('NOT_FOUND');
}

/** The order a page sent, checked. */
function sentItems(shelf: Shelf | undefined): Item[] {
  if (shelf === undefined) bad('shelf is missing');
  const folders = new Set<string>();
  const id = (name: string) => idsOf(name, 'books/*')[0] ?? '';
  if (shelf.items.length > BOOKS_MAX) bad('the shelf holds too many items');
  return shelf.items.map(({ book, folder }) => {
    if (folder === undefined) return id(book);
    if (book !== '' || !FOLDER_ID.test(folder.folderId) || folders.has(folder.folderId)) bad('an item is not valid');
    folders.add(folder.folderId);
    return {
      id: folder.folderId,
      title: text(folder.title, FOLDER_TITLE_MAX, 'title', true),
      books: folder.books.map(id),
    };
  });
}

// ---- the shelf -----------------------------------------------------------------------------------------------------

function newBook(id: string, title: string, author: string, sizeBytes: number, now: number): BookRow {
  return {
    id,
    title,
    author,
    named: 0,
    language: '',
    state: State.UPLOADING,
    failure: Failure.UNSPECIFIED,
    size_bytes: sizeBytes,
    pages: 0,
    letters: 0,
    revision: 0,
    // The same file may have been here before and purged, and a browser may still keep its files for a year: no
    // conversion of this book writes where one of that book did.
    revisions: Math.floor(now / DAY_MS) * DAILY_REVISIONS,
    indexed: 0,
    converted_bytes: 0,
    cover_width: 0,
    cover_height: 0,
    created_at: now,
    updated_at: now,
    deleted_at: null,
  };
}

/** The web address a new book's file comes from, or null for one the page sends, whose size is then checked. */
function sentAddress({ sourceUri, sizeBytes }: Book): string | null {
  if (sourceUri === '') {
    if (sizeBytes < 1 || sizeBytes > FILE_MAX_BYTES) throw booksError('FILE_TOO_LARGE');
    return null;
  }
  const address = addressOf(sourceUri);
  if (address === null) throw booksError('ADDRESS_REFUSED');
  if (sizeBytes !== 0) bad('the size of a file from an address is not known yet');
  return address;
}

/** A part of a file still on its way: how long it must be, and the SHA-256 of the one that is here. */
export function expectedPart(store: Store, id: string, part: number): { bytes: number; sha256: string } | null {
  const book = store.book(id);
  if (book === undefined || book.deleted_at !== null || book.state !== State.UPLOADING) return null;
  // The shelf fetches this one itself.
  if (store.source(id) !== undefined) return null;
  const bytes = Math.min(PART_BYTES, book.size_bytes - part * PART_BYTES);
  return bytes > 0 ? { bytes, sha256: store.parts(id).find((kept) => kept.part === part)?.sha256 ?? '' } : null;
}

type Handlers = ServiceHandlers<ShapeOf<typeof BooksUiService>, Call>;

const shelfHandlers: Pick<
  Handlers,
  | 'getShelf'
  | 'updateShelf'
  | 'createBook'
  | 'finishUpload'
  | 'updateBook'
  | 'deleteBook'
  | 'undeleteBook'
  | 'convertBook'
> = {
  getShelf(request, { env }) {
    shelfName(request.name);
    return Promise.resolve(shelfMessage(env.store));
  },

  updateShelf({ shelf, updateMask }, { env }) {
    shelfName(shelf?.name ?? '');
    namedFields(updateMask, ['items', 'etag']);
    const sent = sentItems(shelf);
    const { store } = env;
    return Promise.resolve(
      env.transact(() => {
        const kept = store.arrangement();
        if (shelf?.etag !== `v${String(kept.version)}`) throw booksError('SHELF_CHANGED');
        const books = store.books();
        const ids = books.map(({ id }) => id);
        const hidden = new Set(books.filter((book) => book.deleted_at !== null).map(({ id }) => id));
        store.putArrangement(arranged(rearranged(sent, kept.items, hidden), ids));
        return shelfMessage(store);
      }),
    );
  },

  async createBook(request, { env, now }) {
    const { book } = request;
    if (book === undefined) bad('book is missing');
    const address = sentAddress(book);
    const bookId = request.bookId === '' && address !== null ? await bookAt(address) : request.bookId;
    if (!ID.test(bookId)) bad('book_id is not valid');
    const named = book.title.trim();
    const title = named === '' && address !== null ? titleIn(address) : text(named, TITLE_MAX, 'title', true);
    const author = text(book.author.trim(), TITLE_MAX, 'author');
    const { store } = env;
    const answer = env.transact(() => {
      const known = store.book(bookId);
      const from = store.source(bookId)?.uri ?? null;
      if (known !== undefined && (from !== address || (from === null && known.size_bytes !== book.sizeBytes)))
        bad('the book_id is another file’s');
      if (known === undefined && store.books().length >= BOOKS_MAX) throw booksError('SHELF_FULL');
      // The same file again: the book as it is, and back on the shelf if it was deleted.
      const row =
        known === undefined ? newBook(bookId, title, author, book.sizeBytes, now) : { ...known, deleted_at: null };
      store.putBook(row);
      // The parts of a book that was here once wait to be deleted: they are this one's now.
      if (known === undefined) store.dropLeftover(originalsPrefix(bookId));
      if (address !== null && (known === undefined || fileless(known))) order(store, row, address, now);
      return oneBook(store, store.book(bookId) ?? row);
    });
    await env.arm();
    return answer;
  },

  async finishUpload(request, { env, now }) {
    const { store } = env;
    const answer = env.transact(() => {
      const book = bookOf(store, request.name);
      if (book.state === State.UPLOADING) {
        const here = store.parts(book.id).reduce((sum, { bytes }) => sum + bytes, 0);
        if (here !== book.size_bytes || store.source(book.id) !== undefined) throw booksError('PARTS_MISSING');
        store.enqueue(book, now);
      }
      return oneBook(store, store.book(book.id) ?? book);
    });
    await env.arm();
    return answer;
  },

  updateBook({ book, updateMask }, { env, now }) {
    if (book === undefined) bad('book is missing');
    const fields = namedFields(updateMask, ['title', 'author']);
    const { store } = env;
    return Promise.resolve(
      env.transact(() => {
        const row = { ...bookOf(store, book.name), named: 1, updated_at: now };
        if (fields.has('title')) row.title = text(book.title.trim(), TITLE_MAX, 'title', true);
        if (fields.has('author')) row.author = text(book.author.trim(), TITLE_MAX, 'author');
        store.putBook(row);
        return oneBook(store, row);
      }),
    );
  },

  async deleteBook(request, { env, now }) {
    const { store } = env;
    const answer = env.transact(() => {
      const row = { ...bookOf(store, request.name), deleted_at: now, updated_at: now };
      store.putBook(row);
      return oneBook(store, row);
    });
    await env.arm();
    return answer;
  },

  async undeleteBook(request, { env, now }) {
    const { store } = env;
    const answer = env.transact(() => {
      const row = { ...bookOf(store, request.name, { live: false }), deleted_at: null, updated_at: now };
      store.putBook(row);
      return oneBook(store, row);
    });
    await env.arm();
    return answer;
  },

  async convertBook(request, { env, now }) {
    const { store } = env;
    const answer = env.transact(() => {
      const book = bookOf(store, request.name);
      if (book.state === State.UPLOADING) throw booksError('WRONG_STATE');
      const from = store.source(book.id);
      if (fileless(book) && from !== undefined) order(store, book, from.uri, now);
      else if (book.state === State.READY || book.state === State.FAILED) store.enqueue(book, now);
      return oneBook(store, store.book(book.id) ?? book);
    });
    await env.arm();
    return answer;
  },
};

// ---- reading -------------------------------------------------------------------------------------------------------

const READING = 'books/*/reading';

/** The place a device sent, checked. */
function sentPlace(place: Place | undefined): Place {
  if (place === undefined) bad('place is missing');
  text(place.block, BLOCK_MAX, 'block', true);
  text(place.device, DEVICE_MAX, 'device', true);
  counts(place.offset, place.chapter, place.page, place.letter);
  return place;
}

/** Whether a device already said this of `book`, and only its answer was lost. What is new is noted. */
function heard(store: Store, requestId: string, book: string, now: number): boolean {
  if (requestId === '') return false;
  const before = store.request(requestId, now);
  if (before === undefined) {
    store.pruneRequests(now);
    // Its answer is where the devices are by then, so there is none to keep.
    store.putRequest(requestId, 'recordReading', book, '', now);
    return false;
  }
  if (before.resource !== book) bad('the request_id was used for another book');
  return true;
}

/** A mark as it is made, checked. */
function newMark(mark: Mark, now: number): MarkRow {
  const [book = '', id = ''] = idsOf(mark.name, 'books/*/marks/*');
  counts(mark.startOffset, mark.endOffset, mark.chapter, mark.page, mark.letter);
  return {
    book,
    id,
    start_block: text(mark.startBlock, BLOCK_MAX, 'start_block', true),
    start_offset: mark.startOffset,
    end_block: text(mark.endBlock, BLOCK_MAX, 'end_block', true),
    end_offset: mark.endOffset,
    chapter: mark.chapter,
    page: mark.page,
    letter: mark.letter,
    quote: text(mark.quote, QUOTE_MAX, 'quote', true),
    note: text(mark.note, NOTE_MAX, 'note'),
    color: colorOf(mark.color),
    created_at: now,
    updated_at: now,
  };
}

const COLORS: ReadonlySet<Color> = new Set([Color.AMBER, Color.GREEN, Color.BLUE, Color.ROSE]);

function colorOf(color: Color): Color {
  if (!COLORS.has(color)) bad('color is no colour');
  return color;
}

const readingHandlers: Pick<
  Handlers,
  'getReading' | 'recordReading' | 'updateMark' | 'deleteMark' | 'searchPassages' | 'queryReadingDays'
> = {
  getReading(request, { env }) {
    const book = bookOf(env.store, request.name, { pattern: READING });
    return Promise.resolve(readingMessage(env.store, book.id));
  },

  // This and the marks also for a book in the bin: a device that was offline when another one deleted it still hands in
  // what the owner wrote, and it is there when the book comes back.
  recordReading(request, { env, now }) {
    const place = sentPlace(request.place);
    const { stretches, readSeconds, ageSeconds, day } = request;
    counts(readSeconds, ageSeconds);
    if (stretches.length > STRETCHES_MAX || readSeconds > READ_SECONDS_MAX || ageSeconds > AGE_SECONDS_MAX)
      bad('more was read than one call may say');
    const readAt = now - ageSeconds * 1000;
    // The reader's calendar is at most a day ahead of or behind UTC's.
    if (Math.abs(dayStart(day) + DAY_MS / 2 - readAt) > 1.5 * DAY_MS) bad('the day is not when it was read');
    const { store } = env;
    return Promise.resolve(
      env.transact(() => {
        const { id: book, letters } = bookOf(store, request.name, { live: false, pattern: READING });
        const answer = () => create(RecordReadingResponseSchema, { places: store.places(book).map(placeMessage) });
        const spans = stretches.map(({ startLetter, endLetter }): Span => {
          if (startLetter < 0 || endLetter <= startLetter) bad('a stretch is not one');
          return [Math.min(startLetter, letters), Math.min(endLetter, letters)];
        });
        if (heard(store, request.requestId, book, now)) return answer();
        const read = lettersIn(merged(spans, 0));
        store.putPlace({
          book,
          device: place.device,
          block: place.block,
          offset: place.offset,
          chapter: place.chapter,
          page: place.page,
          letter: place.letter,
          finished: place.finished ? 1 : 0,
          read_at: readAt,
        });
        if (read > 0) store.putSpans(book, merged([...store.spans(book), ...spans]));
        if (read > 0 || readSeconds > 0) store.addDay({ day, book, seconds: readSeconds, letters: read });
        return answer();
      }),
    );
  },

  updateMark({ mark, updateMask, allowMissing }, { env, now }) {
    if (mark === undefined) bad('mark is missing');
    const fields = namedFields(updateMask, ['color', 'note']);
    const [book = '', id = ''] = idsOf(mark.name, 'books/*/marks/*');
    const { store } = env;
    return Promise.resolve(
      env.transact(() => {
        bookOf(store, bookName(book), { live: false });
        const kept = store.mark(book, id);
        if (kept === undefined && !allowMissing) throw booksError('NOT_FOUND');
        if (kept === undefined && store.marks(book).length >= MARKS_MAX) throw booksError('TOO_MANY_MARKS');
        const row = kept === undefined ? newMark(mark, now) : { ...kept, updated_at: now };
        if (fields.has('color')) row.color = colorOf(mark.color);
        if (fields.has('note')) row.note = text(mark.note, NOTE_MAX, 'note');
        store.putMark(row);
        return markMessage(row);
      }),
    );
  },

  deleteMark(request, { env }) {
    const [book = '', id = ''] = idsOf(request.name, 'books/*/marks/*');
    if (!env.store.deleteMark(book, id) && !request.allowMissing) throw booksError('NOT_FOUND');
    return Promise.resolve(create(EmptySchema));
  },

  searchPassages(request, { env: { store } }) {
    const words = text(request.query.trim(), QUERY_MAX, 'query', true);
    const last = new Map(store.places().map((place) => [place.book, place.read_at]));
    const books = store
      .books()
      .filter((book) => book.deleted_at === null)
      .sort((a, b) => (last.get(b.id) ?? 0) - (last.get(a.id) ?? 0))
      .map((book) => matchesMessage(book.id, words, store.search(book.id, words)))
      .filter(({ matchCount }) => matchCount > 0);
    return Promise.resolve(create(SearchPassagesResponseSchema, { books }));
  },

  queryReadingDays(request, { env }) {
    shelfName(request.name);
    const length = (dayStart(request.endDay) - dayStart(request.startDay)) / DAY_MS;
    if (length < 0 || length >= DAYS_MAX) bad('the days are no range, or too many');
    const rows = env.store.days(request.startDay, request.endDay);
    return Promise.resolve(
      create(QueryReadingDaysResponseSchema, {
        readingDays: rows.map(({ day, book, seconds, letters }) => ({
          day,
          book: bookName(book),
          readSeconds: seconds,
          letterCount: letters,
        })),
      }),
    );
  },
};

export const handlers: Handlers = { ...shelfHandlers, ...readingHandlers, ...listHandlers };

// ---- the backup ----------------------------------------------------------------------------------------------------

export const backupHandlers = storeBackupHandlers(booksError);
