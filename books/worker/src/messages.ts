/** The rows of the store as the messages of the owner API (proto/books/ui/v1). */
import {
  Book_State as State,
  BookSchema,
  PlaceSchema,
  ShelfItemSchema,
  ShelfSchema,
  type Book,
  type Place,
  type Shelf,
  type ShelfItem,
} from '@ziyixi/proto/books/ui/v1/library_pb';
import {
  BookMatchesSchema,
  MarkSchema,
  PassageMatchSchema,
  PassageSchema,
  ReadingSchema,
  type BookMatches,
  type Mark,
  type Passage as PassageMessage,
  type Reading,
} from '@ziyixi/proto/books/ui/v1/reading_pb';
import { create } from '@ziyixi/proto/protobuf';
import { timestampFromMs } from '@ziyixi/proto/protobuf/wkt';
import { arranged, type Item } from './arrangement.ts';
import { MATCH_AROUND, MATCHES_SHOWN, PART_BYTES, PURGE_MS } from './limits.ts';
import type { BookRow, JobRow, MarkRow, Passage, PlaceRow, ReadingRow, Store } from './store.ts';

export const bookName = (id: string): string => `books/${id}`;

export function placeMessage(row: PlaceRow): Place {
  return create(PlaceSchema, {
    block: row.block,
    offset: row.offset,
    chapter: row.chapter,
    page: row.page,
    letter: row.letter,
    finished: row.finished === 1,
    device: row.device,
    readTime: timestampFromMs(row.read_at),
  });
}

/** What a book's message says besides its own row. */
interface Around {
  readonly place?: PlaceRow | undefined;
  readonly marks: number;
  readonly parts: readonly number[];
  readonly address?: string | undefined;
  readonly job?: JobRow | undefined;
  readonly reading?: ReadingRow | undefined;
}

function progress(row: BookRow, { parts, job }: Around): number {
  if (row.state === State.READY) return 100;
  if (row.state === State.CONVERTING) return job?.progress ?? 0;
  // The size of a file from a web address is not known before the site says it.
  if (row.state !== State.UPLOADING || row.size_bytes === 0) return 0;
  return Math.floor((parts.length * PART_BYTES * 100) / row.size_bytes);
}

function bookMessage(row: BookRow, around: Around): Book {
  const uploading = row.state === State.UPLOADING;
  return create(BookSchema, {
    name: bookName(row.id),
    title: row.title,
    author: row.author,
    languageCode: row.language,
    state: row.state,
    progressPercent: Math.min(100, progress(row, around)),
    failure: row.failure,
    sizeBytes: row.size_bytes,
    partSizeBytes: PART_BYTES,
    uploadedParts: uploading ? [...around.parts] : [],
    pageCount: row.pages,
    letterCount: row.letters,
    revision: row.revision,
    convertedBytes: row.converted_bytes,
    coverWidth: row.cover_width,
    coverHeight: row.cover_height,
    ...(around.place === undefined ? {} : { place: placeMessage(around.place) }),
    markCount: around.marks,
    sourceUri: around.address ?? '',
    readPageCount: around.reading?.pages ?? 0,
    readCostMicrousd: around.reading?.cost_microusd ?? 0,
    createTime: timestampFromMs(row.created_at),
    updateTime: timestampFromMs(row.updated_at),
    ...(row.deleted_at === null
      ? {}
      : { deleteTime: timestampFromMs(row.deleted_at), purgeTime: timestampFromMs(row.deleted_at + PURGE_MS) }),
  });
}

/** One book as the shelf shows it. */
export function oneBook(store: Store, row: BookRow): Book {
  return bookMessage(row, {
    place: store.places(row.id)[0],
    marks: store.marks(row.id).length,
    address: store.source(row.id)?.uri,
    reading: store.readings().get(row.id),
    parts: row.state === State.UPLOADING ? store.parts(row.id).map(({ part }) => part) : [],
    job: store.jobs().find(({ book }) => book === row.id),
  });
}

const itemMessage = (item: Item): ShelfItem =>
  typeof item === 'string'
    ? create(ShelfItemSchema, { book: bookName(item) })
    : create(ShelfItemSchema, { folder: { folderId: item.id, title: item.title, books: item.books.map(bookName) } });

export function shelfMessage(store: Store): Shelf {
  const rows = store.books();
  const live = rows.filter((row) => row.deleted_at === null);
  const { items, version } = store.arrangement();
  const order = arranged(
    items,
    live.map(({ id }) => id),
  );
  const newest = new Map(
    store
      .places()
      .reverse()
      .map((place) => [place.book, place]),
  );
  const parts = Map.groupBy(store.partsOnTheWay(), ({ book }) => book);
  const jobs = new Map(store.jobs().map((job) => [job.book, job]));
  const marks = store.markCounts();
  const addresses = store.addresses();
  const readings = store.readings();
  const message = (row: BookRow): Book =>
    bookMessage(row, {
      place: newest.get(row.id),
      marks: marks.get(row.id) ?? 0,
      address: addresses.get(row.id),
      reading: readings.get(row.id),
      parts: parts.get(row.id)?.map(({ part }) => part) ?? [],
      job: jobs.get(row.id),
    });
  return create(ShelfSchema, {
    name: 'shelf',
    items: order.map(itemMessage),
    books: [...live, ...rows.filter((row) => row.deleted_at !== null)].map(message),
    etag: `v${String(version)}`,
  });
}

export function markMessage(row: MarkRow): Mark {
  return create(MarkSchema, {
    name: `${bookName(row.book)}/marks/${row.id}`,
    startBlock: row.start_block,
    startOffset: row.start_offset,
    endBlock: row.end_block,
    endOffset: row.end_offset,
    chapter: row.chapter,
    page: row.page,
    letter: row.letter,
    quote: row.quote,
    note: row.note,
    color: row.color,
    createTime: timestampFromMs(row.created_at),
    updateTime: timestampFromMs(row.updated_at),
  });
}

export function readingMessage(store: Store, book: string): Reading {
  return create(ReadingSchema, {
    name: `${bookName(book)}/reading`,
    places: store.places(book).map(placeMessage),
    marks: store.marks(book).map(markMessage),
    stretches: store.spans(book).map(([startLetter, endLetter]) => ({ startLetter, endLetter })),
  });
}

export const passageMessage = (book: string, { block, chapter, page, letter, text }: Passage): PassageMessage =>
  create(PassageSchema, { name: `${bookName(book)}/passages/${block}`, chapter, page, letter, text });

/** Where the words start in a paragraph the search found: SQLite folds ASCII only, so either spelling may match. */
function foundAt(text: string, words: string): number {
  const folded = text.toLowerCase().indexOf(words.toLowerCase());
  return Math.max(0, folded >= 0 ? folded : text.indexOf(words));
}

export function matchesMessage(book: string, words: string, found: readonly Passage[]): BookMatches {
  const at = found.map(({ text }) => foundAt(text, words));
  return create(BookMatchesSchema, {
    book: bookName(book),
    matchCount: found.length,
    letters: found.map(({ letter }, i) => letter + (at[i] ?? 0)),
    matches: found.slice(0, MATCHES_SHOWN).map((row, i) => {
      const offset = at[i] ?? 0;
      const end = offset + words.length;
      return create(PassageMatchSchema, {
        block: row.block,
        offset,
        chapter: row.chapter,
        page: row.page,
        letter: row.letter + offset,
        textBefore: row.text.slice(Math.max(0, offset - MATCH_AROUND), offset),
        text: row.text.slice(offset, end),
        textAfter: row.text.slice(end, end + 2 * MATCH_AROUND),
      });
    }),
  });
}
