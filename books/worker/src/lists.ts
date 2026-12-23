/**
 * What others read of the shelf by the owner API (proto/books/ui/v1): one book, and the lists a page at a time, of the
 * books, the marks, a book's headings and its text. The owner's assistant reads them (../../assistant/tools.toml); the
 * page opens with the whole shelf instead.
 */
import type { BooksUiService } from '@ziyixi/proto/books/ui/v1/books_ui_service_pb';
import {
  ListBooksResponseSchema,
  ListMarksResponseSchema,
  ListPassagesResponseSchema,
  ListSectionsResponseSchema,
} from '@ziyixi/proto/books/ui/v1/books_ui_service_pb';
import { SectionSchema, type Section } from '@ziyixi/proto/books/ui/v1/reading_pb';
import { FilterError, parseLiteralFilter } from '@ziyixi/proto/filter';
import type { ServiceHandlers, ShapeOf } from '@ziyixi/proto/http-transcoder';
import { encodePageToken, type PageParameters } from '@ziyixi/proto/page-token';
import { create } from '@ziyixi/proto/protobuf';
import { timestampMs } from '@ziyixi/proto/protobuf/wkt';
import type { OwnerCall } from '@ziyixi/worker-kit/owner-service';
import { cursorOf } from '@ziyixi/worker-kit/status';
import type { ApiState } from './api.ts';
import { revisionPrefix } from './files.ts';
import {
  FILTER_MAX,
  FILTER_WORDS_MAX,
  PAGE_BOOKS,
  PAGE_LETTERS,
  PAGE_MARKS,
  PAGE_PASSAGES,
  PAGE_SECTIONS,
  QUERY_MAX,
} from './limits.ts';
import { bookName, markMessage, oneBook, passageMessage, shelfMessage } from './messages.ts';
import { bad, booksError } from './reasons.ts';
import { bookOf } from './requests.ts';
import type { BookRow, Store } from './store.ts';

/** The words a filter asks for. */
function wordsOf(filter: string): string[] {
  if (filter.length > FILTER_MAX) bad('filter is too long');
  try {
    const words = parseLiteralFilter(filter, FILTER_WORDS_MAX);
    if (words.some((word) => word.length > QUERY_MAX)) bad('a word of the filter is too long');
    return words;
  } catch (error) {
    if (error instanceof FilterError) bad(`filter is not valid: ${error.message}`);
    throw error;
  }
}

function sizeOf(asked: number, { usual, most }: { readonly usual: number; readonly most: number }): number {
  if (asked < 0) bad('page_size is negative');
  return asked === 0 ? usual : Math.min(asked, most);
}

/** The place in a list its page token names: a text and a number, whatever they mean to the list. */
type At = readonly [string, number];

function placeOf(token: string, parameters: PageParameters): At | null {
  return cursorOf(bad, token, parameters, (cursor) => {
    const [text, number] = Array.isArray(cursor) ? cursor : [];
    return typeof text === 'string' && typeof number === 'number' ? [text, number] : null;
  });
}

/** The first of `rows` that fill a page of PAGE_LETTERS: one at least. */
function pageOf<T>(rows: readonly T[], lettersOf: (row: T) => number): readonly T[] {
  let letters = 0;
  const end = rows.findIndex((row, i) => {
    letters += lettersOf(row);
    return i > 0 && letters > PAGE_LETTERS;
  });
  return end < 0 ? rows : rows.slice(0, end);
}

/** The book of a parent; null for `books/-`, every one. */
const parentOf = (store: Store, parent: string): BookRow | null =>
  parent === 'books/-' ? null : bookOf(store, parent);

// ---- a book's text -------------------------------------------------------------------------------------------------

/** A heading as a converted book's `book.json` has it. */
type Heading = readonly [level: number, title: string, chapter: number, block: string, page: number, letter: number];

const WHOLE = [0, 2, 4, 5] as const;
const isHeading = (row: unknown): row is Heading =>
  Array.isArray(row) && WHOLE.every((i) => Number.isInteger(row[i])) && [1, 3].every((i) => typeof row[i] === 'string');

/** The headings of a converted book, checked: a stranger's file made them. Its chapters where it has none. */
export function headingsOf(book: unknown): readonly Heading[] {
  const { toc, chapters } = (book ?? {}) as { readonly toc?: unknown; readonly chapters?: unknown };
  const found = Array.isArray(toc) ? toc.filter(isHeading) : [];
  if (found.length > 0 || !Array.isArray(chapters)) return found;
  return (chapters as { t?: unknown; b?: unknown; p?: unknown; s?: unknown }[])
    .map(({ t, b, p, s }, i): unknown => [1, t, i, `b${String(b)}`, p, s])
    .filter(isHeading);
}

const sectionMessage = (book: string, [level, title, chapter, block, page, letter]: Heading): Section =>
  create(SectionSchema, { name: `${bookName(book)}/sections/${block}`, title, level, chapter, page, letter });

/** The books a list of passages goes through, each with the number of its last paragraph an earlier page had. */
function booksFrom(store: Store, one: BookRow | null, at: At | null): (readonly [BookRow, after: number])[] {
  const books = one === null ? store.books() : [one];
  const [id = '', indexed] = at?.[0].split('@') ?? [];
  const first = at === null ? 0 : books.findIndex((book) => book.id === id);
  // Another conversion numbers its paragraphs anew.
  if (at !== null && books[first]?.indexed !== Number(indexed)) bad('page_token is not valid: the text changed');
  return books
    .slice(first)
    .filter((book) => book.deleted_at === null)
    .map((book) => [book, book.id === id ? (at?.[1] ?? -1) : -1]);
}

type Call = OwnerCall<ApiState>;
type Lists = 'getBook' | 'listBooks' | 'listMarks' | 'listSections' | 'listPassages';

export const listHandlers: Pick<ServiceHandlers<ShapeOf<typeof BooksUiService>, Call>, Lists> = {
  getBook({ name }, { env: { store } }) {
    return Promise.resolve(oneBook(store, bookOf(store, name)));
  },

  listBooks({ filter, pageSize, pageToken }, { env: { store } }) {
    const parameters = { list: 'books', filter };
    const words = wordsOf(filter).map((word) => word.toLowerCase());
    const size = sizeOf(pageSize, PAGE_BOOKS);
    const at = placeOf(pageToken, parameters);
    const rows = shelfMessage(store)
      .books.filter(({ deleteTime }) => deleteTime === undefined)
      .filter(({ title, author }) => words.every((word) => `${title}\n${author}`.toLowerCase().includes(word)))
      .map((book) => {
        const last = book.place?.readTime ?? book.createTime;
        return { book, last: last === undefined ? 0 : timestampMs(last) };
      })
      .sort((a, b) => b.last - a.last || (a.book.name < b.book.name ? -1 : 1))
      .filter(({ book, last }) => at === null || last < at[1] || (last === at[1] && book.name > at[0]));
    const end = rows[size - 1];
    return Promise.resolve(
      create(ListBooksResponseSchema, {
        books: rows.slice(0, size).map(({ book }) => book),
        nextPageToken:
          end === undefined || rows.length === size ? '' : encodePageToken([end.book.name, end.last], parameters),
      }),
    );
  },

  listMarks({ parent, filter, pageSize, pageToken }, { env: { store } }) {
    const parameters = { list: 'marks', parent, filter };
    const size = sizeOf(pageSize, PAGE_MARKS);
    const at = placeOf(pageToken, parameters);
    const [book = '', id = ''] = at?.[0].split('/') ?? [];
    const after = at === null ? null : { created_at: at[1], book, id };
    const found = store.marksMade(parentOf(store, parent)?.id ?? null, wordsOf(filter), after, size + 1);
    const rows = pageOf(found.slice(0, size), ({ quote, note }) => quote.length + note.length);
    const end = rows.at(-1);
    return Promise.resolve(
      create(ListMarksResponseSchema, {
        marks: rows.map(markMessage),
        nextPageToken:
          end === undefined || rows.length === found.length
            ? ''
            : encodePageToken([`${end.book}/${end.id}`, end.created_at], parameters),
      }),
    );
  },

  async listSections({ parent, pageSize, pageToken }, { env: { store, files } }) {
    const { id, revision } = bookOf(store, parent);
    const parameters = { list: 'sections', parent, revision };
    const size = sizeOf(pageSize, PAGE_SECTIONS);
    const from = placeOf(pageToken, parameters)?.[1] ?? 0;
    const object = revision === 0 ? null : await files.get(`${revisionPrefix(id, revision)}book.json`);
    const headings = object === null ? [] : headingsOf(await object.json());
    return create(ListSectionsResponseSchema, {
      sections: headings.slice(from, from + size).map((heading) => sectionMessage(id, heading)),
      nextPageToken: headings.length > from + size ? encodePageToken(['', from + size], parameters) : '',
    });
  },

  listPassages({ parent, filter, startLetter, endLetter, pageSize, pageToken }, { env: { store } }) {
    if (startLetter < 0 || endLetter < 0) bad('a letter is negative');
    const parameters = { list: 'passages', parent, filter, startLetter, endLetter };
    const words = wordsOf(filter);
    const size = sizeOf(pageSize, PAGE_PASSAGES);
    const at = placeOf(pageToken, parameters);
    const one = parentOf(store, parent);
    // An empty answer would say that the book has no words.
    if (one !== null && one.revision > 0 && one.indexed === 0)
      throw booksError('UNAVAILABLE', 'the paragraphs are still being read in');
    const found: { readonly book: BookRow; readonly row: ReturnType<Store['passages']>[number] }[] = [];
    for (const [book, after] of booksFrom(store, one, at)) {
      const where = { words, after, from: startLetter, to: endLetter };
      found.push(...store.passages(book.id, where, size + 1 - found.length).map((row) => ({ book, row })));
      if (found.length > size) break;
    }
    const rows = pageOf(found.slice(0, size), ({ row }) => row.text.length);
    const end = rows.at(-1);
    return Promise.resolve(
      create(ListPassagesResponseSchema, {
        passages: rows.map(({ book, row }) => passageMessage(book.id, row)),
        nextPageToken:
          end === undefined || rows.length === found.length
            ? ''
            : encodePageToken([`${end.book.id}@${String(end.book.indexed)}`, end.row.seq], parameters),
      }),
    );
  },
};
