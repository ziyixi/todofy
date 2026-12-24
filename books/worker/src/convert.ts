/**
 * The converter's calls (proto/books/convert/v1), inside BooksState: it takes the book that waits longest, says how far
 * it is, and brings the result or the reason there is none. A book is the caller's while its lease lasts; one whose
 * converter fell silent goes to the next call, CONVERT_TRIES times in all. Each try writes under a revision of its own,
 * so a slow converter that lost its book cannot spoil another's files.
 */
import {
  ClaimBookResponseSchema,
  FailBookRequest_Cause as Cause,
  FailBookResponseSchema,
  FinishBookResponseSchema,
  ReportProgressResponseSchema,
  type BooksConvertService,
  type FinishBookRequest,
} from '@ziyixi/proto/books/convert/v1/books_convert_service_pb';
import { Book_Failure as Failure, Book_State as State } from '@ziyixi/proto/books/ui/v1/library_pb';
import type { ServiceHandlers, ShapeOf } from '@ziyixi/proto/http-transcoder';
import { create } from '@ziyixi/proto/protobuf';
import type { OwnerCall } from '@ziyixi/worker-kit/owner-service';
import { readPage } from '../ai/read-page.ts';
import type { ApiState } from './api.ts';
import { measure, revisionPrefix } from './files.ts';
import {
  CONVERT_TRIES,
  CONVERTED_FILES_MAX,
  FREE_STOPS,
  LEASE_MS,
  OLD_FILES_MS,
  PART_BYTES,
  READER_WAIT_MS,
  TITLE_MAX,
} from './limits.ts';
import { bad, booksError } from './reasons.ts';
import type { BookRow, JobRow, Store } from './store.ts';

const FAILURES: Readonly<Record<Cause, Failure>> = {
  [Cause.UNSPECIFIED]: Failure.UNSPECIFIED,
  [Cause.NOT_A_PDF]: Failure.NOT_A_PDF,
  [Cause.LOCKED]: Failure.LOCKED,
  [Cause.PICTURES_ONLY]: Failure.PICTURES_ONLY,
  [Cause.TOO_LARGE]: Failure.TOO_LARGE,
  [Cause.CONVERTER]: Failure.CONVERTER,
  // No failures of the book: it only waits (failBook).
  [Cause.READER_AWAY]: Failure.CONVERTER,
  [Cause.STOPPED]: Failure.CONVERTER,
  [Cause.READING_LIMIT]: Failure.READING_LIMIT,
};
/** The files no converted book is whole without. */
const NEEDED = ['book.json', 'find.json', 'cover.webp'];

/** The files a try leaves behind go once nobody can be writing or reading them. */
function leaveFiles(store: Store, book: string, revision: number, now: number): void {
  if (revision > 0) store.leave({ prefix: revisionPrefix(book, revision), kind: 'files', due_at: now + OLD_FILES_MS });
}

function fail(store: Store, book: BookRow, failure: Failure, now: number): void {
  store.seeConverter(now);
  store.dropJob(book.id);
  store.putBook({ ...book, state: State.FAILED, failure, updated_at: now });
}

/** The book `lease` holds, its lease renewed; null when it does not hold one any more. */
export function leasedBook(store: Store, lease: string, now: number): { job: JobRow; book: BookRow } | null {
  const job = lease === '' ? undefined : store.jobs().find((other) => other.lease === lease);
  if (job === undefined || job.lease_until < now) return null;
  const book = store.book(job.book);
  if (book === undefined || book.deleted_at !== null) return null;
  const renewed = { ...job, lease_until: now + LEASE_MS };
  store.putJob(renewed);
  return { job: renewed, book };
}

function holding(store: Store, lease: string, now: number): { job: JobRow; book: BookRow } {
  const held = leasedBook(store, lease, now);
  if (held === null) throw booksError('LEASE_LOST');
  return held;
}

/**
 * A converter that makes better books than any before it makes those on the shelf anew. Their text stays readable
 * meanwhile, and places, marks and notes find their words again. A scanned book is left as it is: a model may have to
 * read its pages again, for money.
 */
function renew(store: Store, edition: number, now: number): void {
  if (edition <= store.converterEdition()) return;
  store.seeEdition(edition);
  const scanned = store.readings();
  for (const book of store.books())
    if (book.state === State.READY && book.deleted_at === null && !scanned.has(book.id)) store.enqueue(book, now);
}

/** Gives the caller the first book that waits and still has a try left. */
function claim(store: Store, now: number): JobRow | null {
  for (const job of store.jobs()) {
    const book = store.book(job.book);
    if (book === undefined || book.deleted_at !== null || job.lease_until >= now) continue;
    leaveFiles(store, job.book, job.revision, now);
    if (job.tries >= CONVERT_TRIES) {
      fail(store, book, Failure.CONVERTER, now);
      continue;
    }
    const revision = book.revisions + 1;
    const lease = crypto.randomUUID();
    const taken = { ...job, tries: job.tries + 1, revision, lease, lease_until: now + LEASE_MS, progress: 0 };
    store.putJob(taken);
    store.putBook({ ...book, revisions: revision, state: State.CONVERTING });
    return taken;
  }
  return null;
}

/**
 * How long (ms) the first of these books has waited for nothing: for a model to read its pages, or for a converter that
 * shows no sign of itself. Waiting behind a book that is being converted, or being it, is how it should be.
 */
export function waited(jobs: readonly JobRow[], seen: number, now: number): number {
  const held = jobs.filter(({ lease }) => lease !== '');
  const works = held.some(({ lease_until }) => lease_until >= now);
  // One that fell silent showed itself last when it renewed its lease.
  const sign = works ? now : Math.max(seen, ...held.map(({ lease_until }) => lease_until - LEASE_MS));
  const since = jobs.map((job) => (job.away_since > 0 ? job.away_since : Math.max(job.queued_at, sign)));
  return Math.max(0, now - Math.min(now, ...since));
}

/** What the converter says of the book, checked: the words come from a file somebody else wrote. */
function facts(request: FinishBookRequest) {
  const words = (text: string) => text.replace(/\s+/g, ' ').trim().slice(0, TITLE_MAX);
  const counts = [request.pageCount, request.letterCount, request.coverWidth, request.coverHeight, request.fileCount];
  if (counts.some((count) => count < 0) || request.fileCount > CONVERTED_FILES_MAX) bad('a count is out of range');
  if (!/^[A-Za-z-]{0,20}$/.test(request.languageCode)) bad('language_code is no language');
  return {
    title: words(request.title),
    author: words(request.author),
    language: request.languageCode,
    pages: request.pageCount,
    letters: request.letterCount,
    cover_width: request.coverWidth,
    cover_height: request.coverHeight,
  };
}

type Call = OwnerCall<ApiState>;

export const convertHandlers: ServiceHandlers<ShapeOf<typeof BooksConvertService>, Call> = {
  async claimBook({ edition }, { env, now }) {
    const job = env.transact(() => {
      renew(env.store, edition, now);
      return claim(env.store, now);
    });
    const book = job === null ? undefined : env.store.book(job.book);
    if (job === null || book === undefined) return create(ClaimBookResponseSchema, {});
    await env.arm();
    return create(ClaimBookResponseSchema, {
      bookId: job.book,
      lease: job.lease,
      partCount: Math.ceil(book.size_bytes / PART_BYTES),
      sizeBytes: book.size_bytes,
      pageAttempts: Math.max(readPage.attempts.content, readPage.attempts.timeout),
    });
  },

  reportProgress(request, { env, now }) {
    env.transact(() => {
      const { job } = holding(env.store, request.lease, now);
      env.store.putJob({ ...job, progress: Math.min(100, Math.max(0, request.progressPercent)) });
    });
    return Promise.resolve(create(ReportProgressResponseSchema, {}));
  },

  async finishBook(request, { env, now }) {
    const said = facts(request);
    const { job } = env.transact(() => holding(env.store, request.lease, now));
    const { names, bytes } = await measure(env.files, revisionPrefix(job.book, job.revision));
    if (names.size < request.fileCount || NEEDED.some((name) => !names.has(name))) throw booksError('FILES_MISSING');
    env.transact(() => {
      // The bucket was asked meanwhile: the book must still be the caller's.
      const { book } = holding(env.store, request.lease, now);
      leaveFiles(env.store, book.id, book.revision, now);
      env.store.seeConverter(now);
      env.store.dropJob(book.id);
      env.store.putBook({
        ...book,
        ...said,
        title: book.named === 1 || said.title === '' ? book.title : said.title,
        author: book.named === 1 ? book.author : said.author,
        state: State.READY,
        failure: Failure.UNSPECIFIED,
        revision: job.revision,
        converted_bytes: bytes,
        updated_at: now,
      });
    });
    await env.arm();
    return create(FinishBookResponseSchema, {});
  },

  async failBook(request, { env, now }) {
    const failure = FAILURES[request.cause];
    if (failure === undefined || failure === Failure.UNSPECIFIED) bad('cause says nothing');
    env.transact(() => {
      const { job, book } = holding(env.store, request.lease, now);
      leaveFiles(env.store, book.id, job.revision, now);
      const waiting = { ...job, lease: '', progress: 0, revision: 0 };
      if (request.cause === Cause.READER_AWAY) {
        // Nothing is wrong with the book: it loses no try, and it says how long this has gone on.
        const away_since = job.away_since > 0 ? job.away_since : now;
        env.store.putJob({ ...waiting, tries: job.tries - 1, lease_until: now + READER_WAIT_MS, away_since });
      } else if (request.cause === Cause.STOPPED && env.store.countStop(job) <= FREE_STOPS) {
        // It loses neither a try nor its place, and the converter that comes next is only just starting.
        env.store.seeConverter(now);
        env.store.putJob({ ...waiting, tries: job.tries - 1, lease_until: 0 });
      } else if (failure !== Failure.CONVERTER || job.tries >= CONVERT_TRIES) {
        fail(env.store, book, failure, now);
        return;
      } else env.store.putJob({ ...waiting, queued_at: now, lease_until: 0, away_since: 0 });
      env.store.putBook({ ...book, state: State.WAITING });
    });
    await env.arm();
    return create(FailBookResponseSchema, {});
  },
};
