/**
 * What a mocked dependency does when the service calls it: the `Return(...)` half of gMock, plus the ways a real
 * dependency fails. An action is plain data; http-fake.ts and worker-shim.js carry it out on the wire.
 */
import type { CodeName } from '@ziyixi/proto/rpc-status';

/** A function of a call's input. As a method's type, it lets an action that ignores the input stand for any call's. */
type OfInput<I, R> = { of(input: I): R }['of'];

/** Answers, computed from the call's input when `value` is a function. */
export type Reply<I, O> = O | OfInput<I, O | Promise<O>>;

export type Action<I = never, O = never> =
  | { readonly do: 'reply'; readonly value: Reply<I, O> }
  | { readonly do: 'error'; readonly code: CodeName; readonly reason: string; readonly message: string }
  | { readonly do: 'http'; readonly status: number; readonly body: string | Uint8Array; readonly headers: HeaderMap }
  | { readonly do: 'fail'; readonly message: string; readonly then?: Action<I, O> }
  | { readonly do: 'act'; readonly decide: OfInput<I, Action<I, O>> }
  | { readonly do: 'blackhole'; readonly then?: Action<I, O> }
  | { readonly do: 'reset' }
  | { readonly do: 'real' }
  | { readonly do: 'delay'; readonly ms: number; readonly then: Action<I, O> }
  | { readonly do: 'cut'; readonly bytes: number; readonly then: Action<I, O> }
  | { readonly do: 'trickle'; readonly then: Action<I, O> }
  | { readonly do: 'crash'; readonly then: Action<I, O> | undefined };

export type HeaderMap = Readonly<Record<string, string>>;

/** Answers with this message (its fields are checked against the proto before they are sent). */
export function reply<I, O>(value: Reply<I, O>): Action<I, O> {
  return { do: 'reply', value };
}

/** Picks the action from the call's input when it arrives: a fake that remembers what it was told. */
export function act<I, O>(decide: (input: I) => Action<I, O>): Action<I, O> {
  return { do: 'act', decide };
}

/** Answers a google.rpc.Status error, as our own services do. */
export function replyError(code: CodeName, reason = code as string, message = 'synthetic failure'): Action {
  return { do: 'error', code, reason, message };
}

/** Answers this HTTP status and body as they are: a proxy's page, a wrong content type, a third party's API. */
export function replyHttp(status: number, body: string | Uint8Array = '', headers: HeaderMap = {}): Action {
  return { do: 'http', status, body, headers };
}

/**
 * Takes the request and never answers: the connection stays open until the caller gives up. With `after`, the dependency
 * does what that reply does and only its answer is missing: a write that was stored although the service gave up on it.
 */
export function blackhole(): Action;
export function blackhole<I, O>(options: { readonly after: Action<I, O> }): Action<I, O>;
export function blackhole(options?: { readonly after: Action }): Action {
  return options === undefined ? { do: 'blackhole' } : { do: 'blackhole', then: options.after };
}

/** Closes the connection without an answer (over HTTP: a TCP reset). */
export function resetConnection(): Action {
  return { do: 'reset' };
}

const JSON_TYPE: HeaderMap = { 'content-type': 'application/json' };

/** Answers 200 with bytes that are not the documented message. */
export function garbage(body: string | Uint8Array = '<html>not the answer</html>'): Action {
  return { do: 'http', status: 200, body, headers: JSON_TYPE };
}

/** Does `then` after `ms` real milliseconds. */
export function delay<I, O>(ms: number, then: Action<I, O>): Action<I, O> {
  return { do: 'delay', ms, then };
}

/** Announces the whole answer, sends its first `bytes` bytes and drops the connection. */
export function cutAfter<I, O>(bytes: number, then: Action<I, O>): Action<I, O> {
  return { do: 'cut', bytes, then };
}

/**
 * Answers at once and never gets to the end: the body comes a byte at a time, and after its last one line breaks follow
 * for good. No wait between two bytes is long, so only a limit on the whole answer ends it.
 */
export function trickle<I, O>(then?: Action<I, O>): Action<I, O> {
  return { do: 'trickle', then: then ?? { do: 'http', status: 200, body: '', headers: JSON_TYPE } };
}

/**
 * The call of a platform binding (D1, R2, KV, another Worker) rejects with this error. With `after`, the dependency did
 * what that reply does all the same: a write that was stored before the connection was lost.
 */
export function fail(message?: string): Action;
export function fail<I, O>(message: string, options: { readonly after: Action<I, O> }): Action<I, O>;
export function fail(message = 'synthetic failure', options?: { readonly after: Action }): Action {
  return options === undefined ? { do: 'fail', message } : { do: 'fail', message, then: options.after };
}

/** Hands the call to the real thing behind the mock: the local D1 or R2, or the fake Worker the test registered. */
export function callReal(): Action {
  return { do: 'real' };
}

/**
 * The service dies at this call: before it is carried out, or, with `after`, once the dependency did what that reply
 * does and before the service hears of it. A process gets SIGKILL; a Durable Object is aborted and starts again from its storage.
 */
export function crash<I, O>(options: { readonly after?: Action<I, O> } = {}): Action<I, O> {
  return { do: 'crash', then: options.after };
}
