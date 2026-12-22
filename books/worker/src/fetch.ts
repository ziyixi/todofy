/**
 * A book's file from a web address the owner gave (../../docs/design.md "The way of a book"): the Alarm reads it as it
 * comes and keeps it in the parts an upload has. Every address on the way passes the same rule
 * (@ziyixi/worker-kit/public-url), and no log line names one.
 */
import { sha256Hex } from '@ziyixi/backup-kit';
import { Book_Failure as Failure, Book_State as State } from '@ziyixi/proto/books/ui/v1/library_pb';
import { within } from '@ziyixi/worker-kit/dependency';
import { publicRedirect, publicUrl, type UrlPolicy } from '@ziyixi/worker-kit/public-url';
import { OWN_SUFFIXES } from './deployment.ts';
import { originalsPrefix, partKey } from './files.ts';
import {
  ADDRESS_MAX,
  ANSWER_WAIT_MS,
  FETCH_AGAIN_MS,
  FETCH_MS,
  FETCH_TRIES,
  FILE_MAX_BYTES,
  PART_BYTES,
  REDIRECTS_MAX,
  USER_AGENT,
} from './limits.ts';
import type { BookRow, PartRow, SourceRow, Store } from './store.ts';

const RULE: UrlPolicy = { allowHttp: true, own: OWN_SUFFIXES, max: ADDRESS_MAX };
const REDIRECTS: ReadonlySet<number> = new Set([301, 302, 303, 307, 308]);
/** A PDF says what it is within its first letters. */
const HEAD_BYTES = 1024;
const SIGN = '%PDF-';

/** The address as the shelf keeps it, or null for one it does not ask. */
export const addressOf = (text: string): string | null => publicUrl(text, RULE)?.href ?? null;

/** There is no file to be had: for good, or worth another try. */
export class NotFetched extends Error {
  override readonly name = 'NotFetched';
  readonly failure: Failure;
  readonly again: boolean;

  constructor(failure: Failure, again = false) {
    super('not fetched');
    this.failure = failure;
    this.again = again;
  }
}

/** Follows an address to the answer that is no redirect. */
async function answerOf(address: string): Promise<Response> {
  const headers = { accept: 'application/pdf,*/*;q=0.5', 'user-agent': USER_AGENT };
  let url = publicUrl(address, RULE);
  for (let hop = 0; url !== null && hop <= REDIRECTS_MAX; hop += 1) {
    const response = await within('the site', ANSWER_WAIT_MS, fetch(url.href, { headers, redirect: 'manual' }));
    if (!REDIRECTS.has(response.status)) return response;
    await response.body?.cancel();
    url = publicRedirect(response.headers.get('location') ?? '', url, RULE);
  }
  throw new NotFetched(Failure.NOT_FETCHED);
}

/** The bytes of an answer that may be a file, and the size it states (0 when it does not). */
async function fileOf(address: string): Promise<{ body: ReadableStream<Uint8Array>; stated: number }> {
  const answer = await answerOf(address);
  const { headers, ok, status } = answer;
  const body: ReadableStream<Uint8Array> | null = answer.body;
  // The length of a packed answer is not the file's.
  const stated = headers.has('content-encoding') ? 0 : Number(headers.get('content-length') ?? 0);
  if (ok && body !== null && stated <= FILE_MAX_BYTES) return { body, stated };
  await body?.cancel();
  if (ok && body !== null) throw new NotFetched(Failure.TOO_LARGE);
  throw new NotFetched(Failure.NOT_FETCHED, status === 429 || status >= 500);
}

/** What the shelf does with the file while it comes. */
export interface Keeper {
  /** The size the site states, before the first part. */
  readonly sized: (bytes: number) => void;
  /** Keeps a part; false once nobody waits for the file any more. `body` is written over afterwards. */
  readonly keep: (part: PartRow, body: Uint8Array) => Promise<boolean>;
}

/** Cuts what comes into parts and keeps them. */
class Cutter {
  private readonly buffer = new Uint8Array(PART_BYTES);
  private readonly keep: Keeper['keep'];
  private filled = 0;
  private part = 0;

  constructor(keep: Keeper['keep']) {
    this.keep = keep;
  }

  get size(): number {
    return this.part * PART_BYTES + this.filled;
  }

  /** Whether somebody still waits for the file. */
  async take(chunk: Uint8Array): Promise<boolean> {
    for (let from = 0; from < chunk.length;) {
      const some = chunk.subarray(from, from + PART_BYTES - this.filled);
      this.buffer.set(some, this.filled);
      this.filled += some.length;
      from += some.length;
      if (this.filled === PART_BYTES && !(await this.cut())) return false;
    }
    return true;
  }

  /** Keeps what is left; an empty file is no PDF. */
  end(): Promise<boolean> {
    return this.filled > 0 || this.part === 0 ? this.cut() : Promise.resolve(true);
  }

  private async cut(): Promise<boolean> {
    const bytes = this.buffer.subarray(0, this.filled);
    if (this.part === 0 && !new TextDecoder('latin1').decode(bytes.subarray(0, HEAD_BYTES)).includes(SIGN))
      throw new NotFetched(Failure.NOT_A_PDF);
    const kept = await this.keep({ part: this.part, bytes: bytes.length, sha256: await sha256Hex(bytes) }, bytes);
    this.part += 1;
    this.filled = 0;
    return kept;
  }
}

/** Fetches the file; its size, or null when nobody waited for it any more. Throws NotFetched, or what failed. */
export async function fetchFile(address: string, { sized, keep }: Keeper): Promise<number | null> {
  const ends = Date.now() + FETCH_MS;
  const { body, stated } = await fileOf(address);
  if (stated > 0) sized(stated);
  const cutter = new Cutter(keep);
  const reader = body.getReader();
  try {
    for (;;) {
      const { done, value } = await within('the site', ANSWER_WAIT_MS, reader.read());
      if (done) break;
      if (cutter.size + value.length > FILE_MAX_BYTES) throw new NotFetched(Failure.TOO_LARGE);
      if (Date.now() > ends) throw new NotFetched(Failure.NOT_FETCHED, true);
      if (!(await cutter.take(value))) return null;
    }
    // A file that broke off is shorter than the site said.
    if (cutter.size < stated) throw new NotFetched(Failure.NOT_FETCHED, true);
    const { size } = cutter;
    return (await cutter.end()) ? size : null;
  } finally {
    void reader.cancel().catch(() => undefined);
  }
}

/** Has the Alarm fetch a book's file, from its start. */
export function order(store: Store, book: BookRow, uri: string, now: number): void {
  store.dropParts(book.id);
  store.putBook({ ...book, state: State.UPLOADING, failure: Failure.UNSPECIFIED, size_bytes: 0, updated_at: now });
  store.putSource({ book: book.id, uri, tries: 0, due_at: now });
}

/** Whether a book has no file: its address led to none. */
export const fileless = (book: BookRow): boolean => book.state === State.FAILED && book.size_bytes === 0;

function giveUp(store: Store, source: SourceRow, failure: Failure, now: number): void {
  const book = store.book(source.book);
  if (book === undefined) return;
  store.dropParts(book.id);
  store.leave({ prefix: originalsPrefix(book.id), kind: 'originals', due_at: now });
  store.putSource({ ...source, due_at: null });
  store.putBook({ ...book, state: State.FAILED, failure, size_bytes: 0, updated_at: now });
}

/** What a fetch works on. */
export interface FetchState {
  readonly store: Store;
  readonly originals: R2Bucket;
  readonly transact: (fn: () => void) => void;
}

/** The Alarm's step for one book: fetches its file and hands it to the converter, or says when to try again. */
export async function fetchBook({ store, originals, transact }: FetchState, last: SourceRow): Promise<void> {
  const id = last.book;
  if (last.tries >= FETCH_TRIES) {
    // The machine died over it each time.
    transact(() => {
      giveUp(store, last, Failure.NOT_FETCHED, Date.now());
    });
    return;
  }
  const source = { ...last, tries: last.tries + 1 };
  const again = (): void => {
    store.putSource({ ...source, due_at: Date.now() + FETCH_AGAIN_MS });
  };
  /** The book while it is on the shelf and waits for the file. */
  const waiting = (): BookRow | null => {
    const book = store.book(id);
    return book === undefined || book.deleted_at !== null || book.state !== State.UPLOADING ? null : book;
  };
  const change = (fn: (book: BookRow) => void): boolean => {
    let there = false;
    transact(() => {
      const book = waiting();
      there = book !== null;
      if (book !== null) fn(book);
    });
    return there;
  };
  change(() => {
    store.dropParts(id);
    again();
  });
  try {
    const size = await fetchFile(source.uri, {
      sized: (bytes) => {
        change((book) => {
          store.putBook({ ...book, size_bytes: bytes });
        });
      },
      keep: async (part, body) => {
        if (waiting() === null) return false;
        await originals.put(partKey(id, part.part), body, { sha256: part.sha256 });
        return change(() => {
          store.putPart(id, part);
        });
      },
    });
    if (size === null) return;
    change((book) => {
      store.putSource({ ...source, due_at: null });
      store.enqueue({ ...book, size_bytes: size }, Date.now());
    });
  } catch (error) {
    const known = error instanceof NotFetched ? error : null;
    const name = error instanceof Error ? error.name : 'unknown';
    console.log(JSON.stringify({ fetch: { error: name, failure: known?.failure ?? 0, tries: source.tries } }));
    if ((known === null || known.again) && source.tries < FETCH_TRIES) transact(again);
    else
      transact(() => {
        giveUp(store, source, known?.failure ?? Failure.NOT_FETCHED, Date.now());
      });
  }
}
