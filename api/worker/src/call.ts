/**
 * One call of a program to an app (../../docs/design.md "One call"): ApiState admits it, the app's own entrypoint answers
 * it with the checks its page meets, ApiState notes how it ended. Whatever way a program comes in, its call goes through
 * `perform`. Nothing here looks into a request further than its request_id, or logs one.
 */
import { sha256Hex } from '@ziyixi/backup-kit';
import { Effect } from '@ziyixi/proto/common/effect/v1/effect_pb';
import { HTTP_STATUS } from '@ziyixi/proto/rpc-status';
import { within } from '@ziyixi/worker-kit/dependency';
import { waitUntil } from 'cloudflare:workers';
import type { Found } from './catalog.ts';
import { apiState, appOf, type Env } from './env.ts';
import { requestIdFor, type Caller } from './keys.ts';
import type { KeptAnswer, Refused, Settlement } from './ledger.ts';
import { ANSWER_BYTES, CALL_MS } from './limits.ts';
import { apiError } from './reasons.ts';

/** The numbers a program may give its calls. */
const NUMBER = /^[!-~]{8,128}$/;
/** What a program hears of the app's own headers. */
const PASSED_ON = ['content-type', 'etag', 'retry-after', 'allow'] as const;

export interface ProgramCall extends Found {
  readonly caller: Caller;
  /** The path and query of the app's own address. */
  readonly address: string;
  readonly body: Uint8Array<ArrayBuffer> | null;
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
  return sha256Hex(new Uint8Array(await new Blob([head, body ?? new Uint8Array()]).arrayBuffer()));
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

/** The request the app gets: the program's, with the request_id its number stands for where the method takes one. */
async function requestTo({ app, method, address, body, contentType, caller, number }: ProgramCall): Promise<Request> {
  const url = new URL(address, `https://${app.app}.internal`);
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

/** Asks the app; null when it did not answer in time or at all. */
async function ask(env: Env, call: ProgramCall): Promise<Response | null> {
  const app = appOf(env, call.app.app);
  if (app === undefined) return null;
  try {
    return await within(call.app.app, CALL_MS, app.fetch(await requestTo(call)));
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
  const body = response === null ? null : await response.arrayBuffer().catch(() => null);
  const type = response?.headers.get('content-type') ?? 'application/json';
  const kept =
    body === null || body.byteLength > ANSWER_BYTES ? null : { status, type, body: new TextDecoder().decode(body) };
  await settle(env, { ...ended, durationMs: Date.now() - started, answer: toKeep(call, status, kept) });
  return response === null || body === null ? unavailable() : answerOf(status, body, response.headers);
}

function unavailable(): never {
  throw apiError('UNAVAILABLE');
}
