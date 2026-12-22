/**
 * A scanned page read by a model (../../docs/design.md "Scanned books"): the converter sends the page's picture under
 * its lease, the Model Router reads it, and what it read goes back as a message. The bucket keeps every reading, so that
 * the same picture is never paid for twice: not when a converter died over the book, nor when it is converted again.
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
import { PAGE_PICTURE_BYTES } from './limits.ts';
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

const messageOf = ({ blocks }: Reading): PageReading =>
  create(PageReadingSchema, {
    blocks: blocks.map(({ kind, box, ...block }) => ({ ...block, kind: KINDS[kind], box: [...box] })),
  });

/** Why there is no reading, for the converter: another try helps, everything waits, or the month's money is spent. */
function reasonOf({ kind, code }: AiError): Reason {
  if (kind === 'content' || kind === 'timeout') return 'PAGE_UNREADABLE';
  return code === 'spend_limit' ? 'READING_LIMIT' : 'READER_AWAY';
}

/** Where the reading of a picture is kept: by everything the answer depends on. */
async function keyOf(book: string, page: string, picture: Uint8Array<ArrayBuffer>): Promise<string> {
  const asked = new TextEncoder().encode(`${await sha256Hex(picture)} ${readPage.model} ${readPage.digest}`);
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
  const key = await keyOf(book, page, picture);
  const kept = await env.FILES.get(key);
  if (kept !== null) return { response: new Response(kept.body, { headers: { 'content-type': JSON_TYPE } }) };
  try {
    const { output, usage } = await ask(env.MODEL_ROUTER, readPage, {
      vars: {},
      pictures: [{ mimeType: 'image/jpeg', bytes: picture }],
      accept: usable,
    });
    const reading = JSON.stringify(toWire(PageReadingSchema, messageOf(output)));
    await env.FILES.put(key, reading, { httpMetadata: { contentType: JSON_TYPE } });
    await state.countReading(book, 1, usage?.costMicros ?? 0);
    return { response: new Response(reading, { headers: { 'content-type': JSON_TYPE } }) };
  } catch (error) {
    if (!(error instanceof AiError)) throw error;
    // An answer that is of no use is paid for all the same.
    if (error.usage?.costMicros) await state.countReading(book, 0, error.usage.costMicros);
    return fail(booksError(reasonOf(error)));
  }
}
