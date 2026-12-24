/**
 * BooksState's tables (../../docs/design.md "Storage"), over worker-kit's metered store. The books, their parts and what
 * the owner did in them are the owner's data and in every backup; `jobs` (what the converter works on) and `passages`
 * (every paragraph of every book, for the search) are made again after a restore. Rows hold the owner's data: nothing
 * here logs.
 */
import { Book_State as State, type Book_Failure as Failure } from '@ziyixi/proto/books/ui/v1/library_pb';
import type { Mark_Color as Color } from '@ziyixi/proto/books/ui/v1/reading_pb';
import { step } from '@ziyixi/tracing';
import { MeteredStore } from '@ziyixi/worker-kit/store';
import type { Item } from './arrangement.ts';
import { DEVICES_MAX, MATCHES_COUNTED, REQUEST_TTL_MS } from './limits.ts';
import type { Span } from './stretches.ts';

const SCHEMA_V1: readonly string[] = [
  `CREATE TABLE IF NOT EXISTS books (
    id TEXT PRIMARY KEY,
    title TEXT NOT NULL,
    author TEXT NOT NULL,
    named INTEGER NOT NULL,
    language TEXT NOT NULL,
    state INTEGER NOT NULL,
    failure INTEGER NOT NULL,
    size_bytes INTEGER NOT NULL,
    pages INTEGER NOT NULL,
    letters INTEGER NOT NULL,
    revision INTEGER NOT NULL,
    revisions INTEGER NOT NULL,
    indexed INTEGER NOT NULL,
    converted_bytes INTEGER NOT NULL,
    cover_width INTEGER NOT NULL,
    cover_height INTEGER NOT NULL,
    created_at INTEGER NOT NULL,
    updated_at INTEGER NOT NULL,
    deleted_at INTEGER
  ) WITHOUT ROWID`,
  `CREATE TABLE IF NOT EXISTS parts (
    book TEXT NOT NULL,
    part INTEGER NOT NULL,
    bytes INTEGER NOT NULL,
    sha256 TEXT NOT NULL,
    PRIMARY KEY (book, part)
  ) WITHOUT ROWID`,
  `CREATE TABLE IF NOT EXISTS places (
    book TEXT NOT NULL,
    device TEXT NOT NULL,
    block TEXT NOT NULL,
    offset INTEGER NOT NULL,
    chapter INTEGER NOT NULL,
    page INTEGER NOT NULL,
    letter INTEGER NOT NULL,
    finished INTEGER NOT NULL,
    read_at INTEGER NOT NULL,
    PRIMARY KEY (book, device)
  ) WITHOUT ROWID`,
  `CREATE TABLE IF NOT EXISTS stretches (book TEXT PRIMARY KEY, spans TEXT NOT NULL) WITHOUT ROWID`,
  `CREATE TABLE IF NOT EXISTS marks (
    book TEXT NOT NULL,
    id TEXT NOT NULL,
    start_block TEXT NOT NULL,
    start_offset INTEGER NOT NULL,
    end_block TEXT NOT NULL,
    end_offset INTEGER NOT NULL,
    chapter INTEGER NOT NULL,
    page INTEGER NOT NULL,
    letter INTEGER NOT NULL,
    quote TEXT NOT NULL,
    note TEXT NOT NULL,
    color INTEGER NOT NULL,
    created_at INTEGER NOT NULL,
    updated_at INTEGER NOT NULL,
    PRIMARY KEY (book, id)
  ) WITHOUT ROWID`,
  `CREATE TABLE IF NOT EXISTS reading_days (
    day TEXT NOT NULL,
    book TEXT NOT NULL,
    seconds INTEGER NOT NULL,
    letters INTEGER NOT NULL,
    PRIMARY KEY (day, book)
  ) WITHOUT ROWID`,
  // Files to delete from a bucket once `due_at` passed: `files` is the converted books', `originals` the owner's.
  `CREATE TABLE IF NOT EXISTS leftovers (
    prefix TEXT PRIMARY KEY,
    kind TEXT NOT NULL,
    due_at INTEGER NOT NULL
  ) WITHOUT ROWID`,
  `CREATE TABLE IF NOT EXISTS jobs (
    book TEXT PRIMARY KEY,
    queued_at INTEGER NOT NULL,
    tries INTEGER NOT NULL,
    revision INTEGER NOT NULL,
    lease TEXT NOT NULL,
    lease_until INTEGER NOT NULL,
    progress INTEGER NOT NULL
  ) WITHOUT ROWID`,
  `CREATE TABLE IF NOT EXISTS passages (
    book TEXT NOT NULL,
    seq INTEGER NOT NULL,
    chapter INTEGER NOT NULL,
    block TEXT NOT NULL,
    page INTEGER NOT NULL,
    letter INTEGER NOT NULL,
    text TEXT NOT NULL,
    PRIMARY KEY (book, seq)
  ) WITHOUT ROWID`,
];
const SCHEMA_V2: readonly string[] = [
  // The marks of every book by when they were made.
  `CREATE INDEX IF NOT EXISTS marks_made ON marks (created_at, book, id)`,
  // The books whose file comes from a web address, and when the shelf asks there next; null once it needs not.
  `CREATE TABLE IF NOT EXISTS sources (
    book TEXT PRIMARY KEY,
    uri TEXT NOT NULL,
    tries INTEGER NOT NULL,
    due_at INTEGER
  ) WITHOUT ROWID`,
  // What reading a scanned book's pages took so far (pages.ts), over all its conversions.
  `CREATE TABLE IF NOT EXISTS readings (
    book TEXT PRIMARY KEY,
    pages INTEGER NOT NULL,
    cost_microusd INTEGER NOT NULL
  ) WITHOUT ROWID`,
];
const SCHEMA_V3: readonly string[] = [
  // What a device already said of its reading (RecordReading's request_id): said again, it counts nothing.
  `CREATE TABLE IF NOT EXISTS requests (
    request_id TEXT PRIMARY KEY,
    rpc TEXT NOT NULL,
    resource TEXT NOT NULL,
    response TEXT NOT NULL,
    at INTEGER NOT NULL
  ) WITHOUT ROWID`,
  `CREATE INDEX IF NOT EXISTS requests_at ON requests (at)`,
  // Since when nobody could read the book's scanned pages; 0 while somebody can.
  `ALTER TABLE jobs ADD COLUMN away_since INTEGER NOT NULL DEFAULT 0`,
];
const SCHEMA = [SCHEMA_V1, SCHEMA_V2, SCHEMA_V3];
export const SCHEMA_VERSION = SCHEMA.length;

/** Tables no backup holds: what is under way, and what the converted files say again. */
export const DERIVED_TABLES: readonly string[] = ['jobs', 'passages'];

type Row = Record<string, SqlStorageValue>;

export interface BookRow extends Row {
  id: string;
  title: string;
  author: string;
  /** 1 once the owner wrote the title or the author: a conversion leaves them then. */
  named: number;
  language: string;
  state: State;
  failure: Failure;
  size_bytes: number;
  pages: number;
  letters: number;
  /** The conversion that can be read; 0 without one. */
  revision: number;
  /** The conversions started so far: no two ever write under one prefix. */
  revisions: number;
  /** The conversion `passages` holds. */
  indexed: number;
  converted_bytes: number;
  cover_width: number;
  cover_height: number;
  created_at: number;
  updated_at: number;
  deleted_at: number | null;
}
/** What a conversion says of a book. */
export type Converted = Pick<
  BookRow,
  'title' | 'author' | 'language' | 'pages' | 'letters' | 'converted_bytes' | 'cover_width' | 'cover_height'
>;
export interface PartRow extends Row {
  part: number;
  bytes: number;
  sha256: string;
}
export interface SourceRow extends Row {
  book: string;
  uri: string;
  tries: number;
  due_at: number | null;
}
export interface ReadingRow extends Row {
  book: string;
  pages: number;
  cost_microusd: number;
}
export interface PlaceRow extends Row {
  book: string;
  device: string;
  block: string;
  offset: number;
  chapter: number;
  page: number;
  letter: number;
  finished: number;
  read_at: number;
}
export interface MarkRow extends Row {
  book: string;
  id: string;
  start_block: string;
  start_offset: number;
  end_block: string;
  end_offset: number;
  chapter: number;
  page: number;
  letter: number;
  quote: string;
  note: string;
  color: Color;
  created_at: number;
  updated_at: number;
}
export interface DayRow extends Row {
  day: string;
  book: string;
  seconds: number;
  letters: number;
}
export interface JobRow extends Row {
  book: string;
  queued_at: number;
  tries: number;
  revision: number;
  lease: string;
  lease_until: number;
  progress: number;
  away_since: number;
}
export interface Leftover extends Row {
  prefix: string;
  kind: 'files' | 'originals';
  due_at: number;
}
/** A paragraph, as the search shows it. */
export interface Passage extends Row {
  chapter: number;
  block: string;
  page: number;
  letter: number;
  text: string;
}

/** Which paragraphs of a book are asked for. */
export interface Stretch {
  readonly words: readonly string[];
  /** Only paragraphs after this one's number; -1 for the first. */
  readonly after: number;
  /** Only those that end after this letter of the book, and start before that one (0 for the book's end). */
  readonly from: number;
  readonly to: number;
}

/** Where a mark stands among all, by when it was made. */
export type MarkAt = Pick<MarkRow, 'created_at' | 'book' | 'id'>;

/** The condition that `text` holds each of `words`: in lower case, or as it was typed, for SQLite folds ASCII only. */
function holding(text: string, words: readonly string[]): { readonly sql: string; readonly values: string[] } {
  return {
    sql: words.map(() => `AND (instr(lower(${text}), ?) > 0 OR instr(${text}, ?) > 0)`).join(' '),
    values: words.flatMap((word) => [word.toLowerCase(), word]),
  };
}

export class Store extends MeteredStore {
  constructor(sql: SqlStorage) {
    super(sql, { requestTtlMs: REQUEST_TTL_MS });
  }

  /** Creates or upgrades the schema. */
  migrate(): void {
    this.upgradeSchema(SCHEMA);
  }

  /** Writes a whole row of `table`, over the one with its key. */
  private put(table: string, row: Row): void {
    const columns = Object.keys(row);
    this.run(
      `INSERT OR REPLACE INTO ${table} (${columns.join(', ')}) VALUES (${columns.map(() => '?').join(', ')})`,
      ...(Object.values(row) as (string | number | null)[]),
    );
  }

  // ---- the shelf -----------------------------------------------------------------------------------------------------

  /** Every book, the newest first. */
  books(): BookRow[] {
    return this.all<BookRow>(`SELECT * FROM books ORDER BY created_at DESC, id`);
  }

  book(id: string): BookRow | undefined {
    return this.one<BookRow>(`SELECT * FROM books WHERE id = ?`, id);
  }

  putBook(row: BookRow): void {
    this.put('books', row);
  }

  /** The order as it was last sent, and how often it was. */
  arrangement(): { readonly items: readonly Item[]; readonly version: number } {
    const kept = this.getMeta('arrangement');
    return kept === null ? { items: [], version: 0 } : (JSON.parse(kept) as { items: Item[]; version: number });
  }

  putArrangement(items: readonly Item[]): void {
    this.setMeta('arrangement', JSON.stringify({ items, version: this.arrangement().version + 1 }));
  }

  parts(book: string): PartRow[] {
    return this.all<PartRow>(`SELECT part, bytes, sha256 FROM parts WHERE book = ? ORDER BY part`, book);
  }

  putPart(book: string, part: PartRow): void {
    this.put('parts', { book, ...part });
  }

  dropParts(book: string): void {
    this.run(`DELETE FROM parts WHERE book = ?`, book);
  }

  source(book: string): SourceRow | undefined {
    return this.one<SourceRow>(`SELECT * FROM sources WHERE book = ?`, book);
  }

  putSource(source: SourceRow): void {
    this.put('sources', source);
  }

  /** The web addresses the books' files come from. */
  addresses(): ReadonlyMap<string, string> {
    const rows = this.all<{ book: string; uri: string }>(`SELECT book, uri FROM sources`);
    return new Map(rows.map(({ book, uri }) => [book, uri]));
  }

  /** What a model read of each book's pages, and what it cost. */
  readings(): ReadonlyMap<string, ReadingRow> {
    return new Map(this.all<ReadingRow>(`SELECT * FROM readings`).map((row) => [row.book, row]));
  }

  addReading({ book, pages, cost_microusd }: ReadingRow): void {
    this.run(
      `INSERT INTO readings (book, pages, cost_microusd) VALUES (?, ?, ?)
        ON CONFLICT (book) DO UPDATE SET pages = pages + excluded.pages,
          cost_microusd = cost_microusd + excluded.cost_microusd`,
      book,
      pages,
      cost_microusd,
    );
  }

  /** The files the shelf still has to fetch, for books that are there. */
  wanted(): SourceRow[] {
    return this.all<SourceRow>(
      `SELECT sources.* FROM sources JOIN books ON books.id = sources.book
        WHERE due_at IS NOT NULL AND deleted_at IS NULL ORDER BY due_at, book`,
    );
  }

  /** The parts of every book whose file is still on its way. */
  partsOnTheWay(): { book: string; part: number }[] {
    return this.all(
      `SELECT book, part FROM parts WHERE book IN (SELECT id FROM books WHERE state = ?) ORDER BY book, part`,
      State.UPLOADING,
    );
  }

  // ---- reading -------------------------------------------------------------------------------------------------------

  /** A book's places, or every book's, the newest first. */
  places(book?: string): PlaceRow[] {
    return book === undefined
      ? this.all<PlaceRow>(`SELECT * FROM places ORDER BY read_at DESC, device`)
      : this.all<PlaceRow>(`SELECT * FROM places WHERE book = ? ORDER BY read_at DESC, device`, book);
  }

  /** Keeps a device's place unless a newer one is kept, and forgets the devices beyond DEVICES_MAX. */
  putPlace(place: PlaceRow): void {
    const kept = this.places(place.book);
    if ((kept.find((other) => other.device === place.device)?.read_at ?? 0) > place.read_at) return;
    this.put('places', place);
    for (const old of kept.filter((other) => other.device !== place.device).slice(DEVICES_MAX - 1))
      this.run(`DELETE FROM places WHERE book = ? AND device = ?`, old.book, old.device);
  }

  spans(book: string): Span[] {
    const row = this.one<{ spans: string }>(`SELECT spans FROM stretches WHERE book = ?`, book);
    return row === undefined ? [] : (JSON.parse(row.spans) as Span[]);
  }

  putSpans(book: string, spans: readonly Span[]): void {
    this.put('stretches', { book, spans: JSON.stringify(spans) });
  }

  addDay({ day, book, seconds, letters }: DayRow): void {
    this.run(
      `INSERT INTO reading_days (day, book, seconds, letters) VALUES (?, ?, ?, ?)
        ON CONFLICT (day, book) DO UPDATE SET seconds = seconds + excluded.seconds, letters = letters + excluded.letters`,
      day,
      book,
      seconds,
      letters,
    );
  }

  days(start: string, end: string): DayRow[] {
    return this.all<DayRow>(`SELECT * FROM reading_days WHERE day BETWEEN ? AND ? ORDER BY day, book`, start, end);
  }

  /** A book's marks in its order. */
  marks(book: string): MarkRow[] {
    return this.all<MarkRow>(`SELECT * FROM marks WHERE book = ? ORDER BY letter, start_offset, id`, book);
  }

  mark(book: string, id: string): MarkRow | undefined {
    return this.one<MarkRow>(`SELECT * FROM marks WHERE book = ? AND id = ?`, book, id);
  }

  putMark(mark: MarkRow): void {
    this.put('marks', mark);
  }

  /** Forgets the requests too old to be said again. */
  pruneRequests(now: number): void {
    this.run(`DELETE FROM requests WHERE at <= ?`, now - REQUEST_TTL_MS);
  }

  deleteMark(book: string, id: string): boolean {
    return this.run(`DELETE FROM marks WHERE book = ? AND id = ?`, book, id) > 0;
  }

  /** Marks of `book`, or of every book on the shelf, that hold `words`, the one made last first: those after `after`. */
  marksMade(book: string | null, words: readonly string[], after: MarkAt | null, limit: number): MarkRow[] {
    const held = holding(`quote || char(10) || note`, words);
    return this.all<MarkRow>(
      `SELECT * FROM marks
        WHERE ${book === null ? 'book IN (SELECT id FROM books WHERE deleted_at IS NULL)' : 'book = ?'}
          ${after === null ? '' : 'AND (created_at, book, id) < (?, ?, ?)'} ${held.sql}
        ORDER BY created_at DESC, book DESC, id DESC LIMIT ?`,
      ...(book === null ? [] : [book]),
      ...(after === null ? [] : [after.created_at, after.book, after.id]),
      ...held.values,
      limit,
    );
  }

  /** How many marks each book has. */
  markCounts(): ReadonlyMap<string, number> {
    const rows = this.all<{ book: string; n: number }>(`SELECT book, COUNT(*) AS n FROM marks GROUP BY book`);
    return new Map(rows.map(({ book, n }) => [book, n]));
  }

  // ---- the converter's work ------------------------------------------------------------------------------------------

  jobs(): JobRow[] {
    return this.all<JobRow>(`SELECT * FROM jobs ORDER BY queued_at, book`);
  }

  putJob(job: JobRow): void {
    this.put('jobs', job);
  }

  dropJob(book: string): void {
    this.run(`DELETE FROM jobs WHERE book = ?`, book);
  }

  /** Notes that somebody reads the book's scanned pages again. */
  readerBack(book: string): void {
    this.run(`UPDATE jobs SET away_since = 0 WHERE book = ? AND away_since > 0`, book);
  }

  /** When the converter last ended its work on a book, whatever came of it; 0 before the first. */
  converterSeen(): number {
    return Number(this.getMeta('converter_seen') ?? 0);
  }

  seeConverter(now: number): void {
    this.setMeta('converter_seen', String(now));
  }

  /** Counts a stop of the converter over a book, and answers how many there were since the book was put in the queue. */
  countStop({ book, queued_at }: JobRow): number {
    const place = `${book}/${String(queued_at)}`;
    const [last, times] = (this.getMeta('converter_stops') ?? '').split(' ');
    const stops = last === place ? Number(times) + 1 : 1;
    this.setMeta('converter_stops', `${place} ${String(stops)}`);
    return stops;
  }

  /** The newest edition of its books that a converter said it makes; 0 before the first. */
  converterEdition(): number {
    return Number(this.getMeta('converter_edition') ?? 0);
  }

  seeEdition(edition: number): void {
    this.setMeta('converter_edition', String(edition));
  }

  /** Puts a book in the converter's queue: its text, if it has one, stays readable. */
  enqueue(book: BookRow, now: number): void {
    // The converter's own steps name the book too, so its trace shows the wait and the work as one.
    step('book.queue', [book.id], () => {
      this.putBook({ ...book, state: State.WAITING, failure: 0, updated_at: now });
      const waiting = { tries: 0, revision: 0, lease: '', lease_until: 0, progress: 0, away_since: 0 };
      this.putJob({ book: book.id, queued_at: now, ...waiting });
    });
  }

  // ---- the search ----------------------------------------------------------------------------------------------------

  /** Makes the paragraphs of a book exactly `rows`. */
  replacePassages(book: string, rows: readonly Passage[]): void {
    this.run(`DELETE FROM passages WHERE book = ?`, book);
    rows.forEach((row, seq) => {
      this.put('passages', { book, seq, ...row });
    });
  }

  /** The first MATCHES_COUNTED paragraphs of a book that hold `words`. */
  search(book: string, words: string): Passage[] {
    return this.passages(book, { words: [words], after: -1, from: 0, to: 0 }, MATCHES_COUNTED);
  }

  /** The first `limit` paragraphs of a book within `where`, in its order. */
  passages(book: string, { words, after, from, to }: Stretch, limit: number): (Passage & { seq: number })[] {
    const held = holding('text', words);
    return this.all<Passage & { seq: number }>(
      `SELECT seq, chapter, block, page, letter, text FROM passages
        WHERE book = ? AND seq > ? AND letter + length(text) > ? ${to === 0 ? '' : 'AND letter < ?'} ${held.sql}
        ORDER BY seq LIMIT ?`,
      book,
      after,
      from,
      ...(to === 0 ? [] : [to]),
      ...held.values,
      limit,
    );
  }

  // ---- cleaning up ---------------------------------------------------------------------------------------------------

  leave(leftover: Leftover): void {
    this.put('leftovers', leftover);
  }

  leftovers(): Leftover[] {
    return this.all<Leftover>(`SELECT * FROM leftovers ORDER BY due_at, prefix`);
  }

  dropLeftover(prefix: string): void {
    this.run(`DELETE FROM leftovers WHERE prefix = ?`, prefix);
  }

  /** Removes a book for good; the days it was read on stay in the owner's history. */
  purge(book: string): void {
    this.run(`DELETE FROM books WHERE id = ?`, book);
    for (const table of ['parts', 'sources', 'readings', 'places', 'stretches', 'marks', 'jobs', 'passages'])
      this.run(`DELETE FROM ${table} WHERE book = ?`, book);
  }
}
