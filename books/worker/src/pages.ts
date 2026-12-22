/**
 * A scanned page read by a model (../../docs/design.md "Scanned books"): the converter sends the page's picture under
 * its lease, the Model Router reads it, and what it read goes back as a message. A page is read twice, and once more by
 * a better model where the two do not say the same. The bucket keeps every reading, so that the same picture is never
 * paid for twice: not when a converter died over the book, nor when it is converted again.
 */
import { AiError, ask, type OutputOf } from '@ziyixi/ai-kit';
import { sha256Hex } from '@ziyixi/backup-kit';
import {
  PageBlock_Kind as Kind,
  PageReadingSchema,
  type PageReading,
} from '@ziyixi/proto/books/convert/v1/books_convert_service_pb';
import { create } from '@ziyixi/proto/protobuf';
import { toWire } from '@ziyixi/proto/wire-json';
import type { RouteContext, Routed } from '@ziyixi/worker-kit';
import { readPage } from '../ai/read-page.ts';
import { booksState, type Env } from './env.ts';
import { sizeOf, type Size } from './jpeg.ts';
import { APART, CHECKED_LETTERS, CLOSER_MODEL, LOOK_MS, PAGE_PICTURE_BYTES } from './limits.ts';
import { apart, lettersOf } from './readings.ts';
import { booksError, type Reason } from './reasons.ts';

type Reading = OutputOf<typeof readPage>;

const PAGE = /^books\/([a-z0-9-]{8,40})\/pages\/([1-9]\d{0,4}):read$/;
const JSON_TYPE = 'application/json; charset=utf-8';
const KINDS: Readonly<Record<Reading['blocks'][number]['kind'], Kind>> = {
  heading: Kind.HEADING,
  text: Kind.TEXT,
  item: Kind.ITEM,
  code: Kind.CODE,
  table: Kind.TABLE,
  formula: Kind.FORMULA,
  picture: Kind.PICTURE,
  caption: Kind.CAPTION,
  note: Kind.NOTE,
  running: Kind.RUNNING,
};

/** What the output format cannot say: a box has four sides, and a picture is nothing without one. */
export const usable = ({ blocks }: Reading): boolean =>
  blocks.every(({ kind, box }) => box.length === 4 || (box.length === 0 && kind !== 'picture'));

/** What the model says as the converter takes it: a box in thousandths of the page, not in pixels of the picture. */
function messageOf({ blocks }: Reading, { width, height }: Size): PageReading {
  const share = (pixels: number, side: number) => Math.round((1000 * Math.min(Math.max(pixels, 0), side)) / side);
  const placed = (box: readonly number[]) => box.map((pixels, at) => share(pixels, at % 2 === 0 ? width : height));
  return create(PageReadingSchema, {
    blocks: blocks.map(({ kind, box, ...block }) => ({ ...block, kind: KINDS[kind], box: placed(box) })),
  });
}

/** Why no reading came, for the converter: the month's money is spent, or everything waits until the reader is back. */
const reasonOf = ({ code }: AiError): Reason => (code === 'spend_limit' ? 'READING_LIMIT' : 'READER_AWAY');

/** What the looks at one page cost so far, in millionths of a dollar. */
interface Bill {
  micros: number;
}

/**
 * Reads a page; undefined when no model can. One that cannot make a page out says something that sounds right instead,
 * and something else the next time, or it says one line for ever. So it is asked twice, and a better one reads the page
 * where the two differ or one of them is of no use.
 */
async function read(env: Env, picture: Uint8Array, size: Size, bill: Bill): Promise<PageReading | undefined> {
  const ends = Date.now() + readPage.timeoutMs;
  /** One reading; undefined for an answer of no use, and for one that came too late or would. */
  const look = async (model: string, most: number): Promise<PageReading | undefined> => {
    const left = ends - Date.now();
    if (left < LOOK_MS.least) return undefined;
    try {
      const { output, usage } = await ask(env.MODEL_ROUTER, readPage, {
        vars: size,
        pictures: [{ mimeType: 'image/jpeg', bytes: picture }],
        accept: usable,
        model,
        timeoutMs: Math.min(left, most),
      });
      bill.micros += usage?.costMicros ?? 0;
      return messageOf(output, size);
    } catch (error) {
      if (!(error instanceof AiError)) throw error;
      // An answer that is of no use is paid for all the same.
      bill.micros += error.usage?.costMicros ?? 0;
      if (error.kind === 'content' || error.kind === 'timeout') return undefined;
      throw error;
    }
  };
  const first = await look(readPage.model, LOOK_MS.usual);
  if (first !== undefined) {
    const letters = lettersOf(first);
    if (letters.length < CHECKED_LETTERS) return first;
    const second = await look(readPage.model, LOOK_MS.usual);
    if (second !== undefined && apart(letters, lettersOf(second)) < APART) return first;
  }
  return (await look(CLOSER_MODEL, readPage.timeoutMs)) ?? first;
}

/** Where the reading of a picture is kept: by everything the answer depends on. */
async function keyOf(book: string, page: string, picture: Uint8Array<ArrayBuffer>): Promise<string> {
  const by = `${readPage.model} ${readPage.effort} ${CLOSER_MODEL} ${String(APART)} ${readPage.digest}`;
  const asked = new TextEncoder().encode(`${await sha256Hex(picture)} ${by}`);
  return `${book}/read/${page}-${await sha256Hex(asked)}.json`;
}

/** The converter's `POST books/{book}/pages/{page}:read`; undefined for any other path. The caller has its token. */
export async function converterPages(
  { request, env, fail }: RouteContext<Env>,
  path: string,
): Promise<Routed | undefined> {
  const [, book, page] = PAGE.exec(path) ?? [];
  if (book === undefined || page === undefined || request.method !== 'POST') return undefined;
  const state = booksState(env);
  if ((await state.leased(book, request.headers.get('x-lease') ?? '')) === null) return fail(booksError('LEASE_LOST'));
  const length = Number(request.headers.get('content-length') ?? Number.NaN);
  if (!(length > 0 && length <= PAGE_PICTURE_BYTES))
    return fail(booksError('BAD_REQUEST', 'the picture has no length, or is too large'));
  const picture = new Uint8Array(await request.arrayBuffer());
  const size = sizeOf(picture);
  if (size === undefined) return fail(booksError('BAD_REQUEST', 'the picture is no JPEG'));
  const key = await keyOf(book, page, picture);
  const kept = await env.FILES.get(key);
  if (kept !== null) return { response: new Response(kept.body, { headers: { 'content-type': JSON_TYPE } }) };
  const bill: Bill = { micros: 0 };
  let pages = 0;
  try {
    const reading = await read(env, picture, size, bill);
    if (reading === undefined) return fail(booksError('PAGE_UNREADABLE'));
    const body = JSON.stringify(toWire(PageReadingSchema, reading));
    await env.FILES.put(key, body, { httpMetadata: { contentType: JSON_TYPE } });
    pages = 1;
    return { response: new Response(body, { headers: { 'content-type': JSON_TYPE } }) };
  } catch (error) {
    if (!(error instanceof AiError)) throw error;
    return fail(booksError(reasonOf(error)));
  } finally {
    // A page without a reading is paid for as well.
    if (pages > 0 || bill.micros > 0) await state.countReading(book, pages, bill.micros);
  }
}
