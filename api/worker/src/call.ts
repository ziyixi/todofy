/**
 * One call of a program to an app (../../docs/design.md "One call"): ApiState admits it, the app's own entrypoint answers
 * it with the checks its page meets, ApiState notes how it ended. Whatever way a program comes in, its call goes through
 * `perform`. Nothing here looks into a request further than its request_id, or logs one.
 */
import { sha256Hex } from '@ziyixi/backup-kit';
import { Effect } from '@ziyixi/proto/common/effect/v1/effect_pb';
import { HTTP_STATUS } from '@ziyixi/proto/rpc-status';
import { limited, within } from '@ziyixi/worker-kit/dependency';
import { PART_SHA256_HEADER } from '@ziyixi/worker-kit/file-parts';
import { waitUntil } from 'cloudflare:workers';
import type { Found } from './catalog.ts';
import { apiState, appOf, type Env } from './env.ts';
import { requestIdFor, type Caller } from './keys.ts';
import type { KeptAnswer, Refused, Settlement } from './ledger.ts';
import { ANSWER_BYTES, CALL_FILE_MS, CALL_MS } from './limits.ts';
import { apiError } from './reasons.ts';

/** The numbers a program may give its calls. */
const NUMBER = /^[!-~]{8,128}$/;
/** What a program hears of the app's own headers. */
const PASSED_ON = ['content-type', 'content-disposition', 'etag', 'retry-after', 'allow'] as const;

/** A file a call sends: its bytes as they arrive, how many there are, and the SHA-256 the app checks them against. */
export interface SentFile {
  readonly stream: ReadableStream;
  readonly bytes: number;
  readonly sha256: string;
}

export interface ProgramCall extends Found {
  readonly caller: Caller;
  /** The path and query of the app's own address. */
  readonly address: string;
  readonly body: Uint8Array<ArrayBuffer> | SentFile | null;
  readonly contentType: string | null;
  /** The program's own number of the call, for one that changes something. */
  readonly number: string | null;
}

/** No program: no key, one that is wrong or was changed, or a program that is stopped or gone. All sound the same. */
export function refuseCaller(): never {
  throw apiError('UNAUTHORIZED', { headers: { 'www-authenticate': 'Bearer' } });
}

/** The refusal an admission means, as an error. */
function refuse({ refused, retryAfterSeconds }: Refused): never {
  if (refused === 'UNAUTHORIZED') refuseCaller();
  throw apiError(
    refused,
    retryAfterSeconds === undefined ? {} : { headers: { 'retry-after': String(retryAfterSeconds) } },
  );
}

/** What the call is, so that its number cannot stand for another one. */
async function fingerprintOf({ method, address, body }: ProgramCall): Promise<string> {
  const head = new TextEncoder().encode(`${method.verb} ${address}\n`);
  const sent = body === null || body instanceof Uint8Array ? body : new TextEncoder().encode(body.sha256);
  return sha256Hex(new Uint8Array(await new Blob([head, sent ?? new Uint8Array()]).arrayBuffer()));
}

/** The body with a request_id, unless it has one or is none a method takes: the app then says what is wrong with it. */
function bodyWith(body: Uint8Array<ArrayBuffer> | null, requestId: string): Uint8Array<ArrayBuffer> | null {
  try {
    const value: unknown = body === null || body.byteLength === 0 ? {} : JSON.parse(new TextDecoder().decode(body));
    if (typeof value !== 'object' || value === null || Array.isArray(value) || 'request_id' in value) return body;
    return new TextEncoder().encode(JSON.stringify({ ...value, request_id: requestId }));
  } catch {
    return body;
  }
}

/** The request the app gets with a file: the bytes go through as they come, and the app hears how many there will be. */
function requestWith(url: URL, { method, contentType }: ProgramCall, { stream, bytes, sha256 }: SentFile): Request {
  const { readable, writable } = new FixedLengthStream(bytes);
  // An app that refuses the file reads no more of it; one that is cut off sees that it is too short.
  stream.pipeTo(writable).catch(() => undefined);
  return new Request(url, {
    method: method.verb,
    headers: { 'content-type': contentType ?? 'application/octet-stream', [PART_SHA256_HEADER]: sha256 },
    body: readable,
  });
}

/** The request the app gets: the program's, with the request_id its number stands for where the method takes one. */
async function requestTo(call: ProgramCall): Promise<Request> {
  const { app, method, address, body, contentType, caller, number } = call;
  const url = new URL(address, `https://${app.app}.internal`);
  if (body !== null && !(body instanceof Uint8Array)) return requestWith(url, call, body);
  let sent = body;
  if (number !== null && method.takesRequestId) {
    const requestId = await requestIdFor(caller.id, number);
    if (method.body === '*') sent = bodyWith(body, requestId);
    else if (!url.searchParams.has('request_id')) url.searchParams.set('request_id', requestId);
  }
  const hasBody = method.verb !== 'GET' && sent !== null && sent.byteLength > 0;
  return new Request(url, {
    method: method.verb,
    headers: hasBody ? { 'content-type': contentType ?? 'application/json' } : {},
    ...(hasBody ? { body: sent } : {}),
  });
}

function answerOf(status: number, body: BodyInit | null, from: Headers): Response {
  const headers = new Headers();
  for (const name of PASSED_ON) {
    const value = from.get(name);
    if (value !== null) headers.set(name, value);
  }
  return new Response(body, { status, headers });
}

/** What to keep of the answer to a call that changes something, so that its number can be sent again. */
function toKeep({ method }: ProgramCall, status: number, answer: KeptAnswer | null): Settlement['answer'] {
  // The app did nothing, and will take the call later.
  if (status === HTTP_STATUS.RESOURCE_EXHAUSTED) return 'again';
  if (status < 500 && answer !== null) return answer;
  // Whether it was done nobody knows. An app that tells a repeated call from a new one may be asked again.
  return method.repeatable ? 'again' : undefined;
}

/** Notes how a call ended. The program's answer never waits for more than this, or fails with it. */
async function settle(env: Env, settlement: Settlement): Promise<void> {
  try {
    await apiState(env).settle(settlement);
  } catch (error) {
    console.log(JSON.stringify({ settle: { error: error instanceof Error ? error.name : 'unknown' } }));
  }
}

/**
 * Asks the app; null when it did not answer in time or at all. All of the answer must come in time: reading one that does
 * not fails. Only a file goes on to the program for as long as the program takes it.
 */
async function ask(env: Env, call: ProgramCall): Promise<Response | null> {
  const app = appOf(env, call.app.app);
  if (app === undefined) return null;
  try {
    const most = call.method.takesFile ? CALL_FILE_MS : CALL_MS;
    const request = await requestTo(call);
    if (call.method.answersFile) return await within(call.app.app, most, app.fetch(request));
    return await limited(call.app.app, app, most).fetch(request);
  } catch {
    return null;
  }
}

/** Makes a program's call and answers what the app said; throws an RpcError when this app refuses it. */
export async function perform(env: Env, call: ProgramCall): Promise<Response> {
  const { caller, method, number } = call;
  const changes = method.effect !== Effect.READ;
  const numbered =
    changes && number !== null && NUMBER.test(number) ? { key: number, fingerprint: await fingerprintOf(call) } : null;
  const admission = await apiState(env).admit({ caller, method: method.method, numbered });
  if ('refused' in admission) refuse(admission);
  if ('replay' in admission) {
    const { status, type, body } = admission.replay;
    return new Response(body, { status, headers: { 'content-type': type, 'idempotency-replayed': 'true' } });
  }
  const started = Date.now();
  const response = await ask(env, call);
  const status = response?.status ?? HTTP_STATUS.UNAVAILABLE;
  const ended = { call: admission.call, status };
  if (!changes) {
    waitUntil(settle(env, { ...ended, durationMs: Date.now() - started }));
    return response === null ? unavailable() : answerOf(status, response.body, response.headers);
  }
  // An answer that stops halfway is none: the program would wait for ever.
  const body = response === null ? null : await within(call.app.app, CALL_MS, response.arrayBuffer()).catch(() => null);
  const type = response?.headers.get('content-type') ?? 'application/json';
  const kept =
    body === null || body.byteLength > ANSWER_BYTES ? null : { status, type, body: new TextDecoder().decode(body) };
  await settle(env, { ...ended, durationMs: Date.now() - started, answer: toKeep(call, status, kept) });
  return response === null || body === null ? unavailable() : answerOf(status, body, response.headers);
}

function unavailable(): never {
  throw apiError('UNAVAILABLE');
}
