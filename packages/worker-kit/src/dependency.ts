/**
 * A limit on how long a Worker waits for something it calls (docs/service-kit.md): D1, R2, KV and another Worker's
 * entrypoint take no AbortSignal, so without one a call that never answers holds the request until the platform ends it.
 */

/** The dependency did not answer within its limit. Its work may still have been done. */
export class DependencyTimeout extends Error {
  override readonly name = 'DependencyTimeout';

  constructor(dependency: string, limitMs: number) {
    super(`${dependency} did not answer within ${limitMs} ms`);
  }
}

/** What `call` answers, or DependencyTimeout after `limitMs`. The call itself goes on: only the waiting ends. */
export async function within<T>(dependency: string, limitMs: number, call: PromiseLike<T>): Promise<T> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  const late = new Promise<never>((_, reject) => {
    timer = setTimeout(() => {
      reject(new DependencyTimeout(dependency, limitMs));
    }, limitMs);
  });
  try {
    return await Promise.race([call, late]);
  } finally {
    if (timer !== undefined) clearTimeout(timer);
  }
}

/**
 * What `send` answers to the request, whose body must have come by then too: a `fetch` answers with the first byte, and
 * the rest may drip in for ever. Reading a body that is not there in time throws a TimeoutError.
 */
async function answered(
  dependency: string,
  limitMs: number,
  request: Request,
  send: (request: Request) => Promise<Response>,
): Promise<Response> {
  const late = AbortSignal.timeout(limitMs);
  const limited = new Request(request, { signal: AbortSignal.any([request.signal, late]) });
  try {
    return await within(dependency, limitMs, send(limited));
  } catch (error) {
    throw late.aborted ? new DependencyTimeout(dependency, limitMs) : error;
  }
}

/**
 * A binding whose every call answers a promise (an R2 bucket, a KV namespace, another Worker) with each call within
 * `limitMs`, the body of a `fetch` included. A Durable Object gives its bindings to its code this way: an alarm that
 * waits for a silent one does nothing else until the platform ends it 15 minutes later.
 */
export function limited<T extends object>(dependency: string, binding: T, limitMs: number): T {
  return new Proxy(binding, {
    get(target, name) {
      const member: unknown = Reflect.get(target, name);
      if (typeof member !== 'function') return member;
      // A method of another Worker has no `apply` of its own: it would name a method called apply.
      const call = (...args: unknown[]) => Reflect.apply(member, target, args) as Promise<unknown>;
      if (name !== 'fetch') return (...args: unknown[]) => within(dependency, limitMs, call(...args));
      return (input: RequestInfo | URL, init?: RequestInit) =>
        answered(dependency, limitMs, new Request(input, init), (request) => call(request) as Promise<Response>);
    },
  });
}

const BUCKET_MS = 30_000;

/** An R2 bucket whose every call answers within half a minute, as the backup of every app asks its bucket. */
export const limitedBucket = <T extends object>(bucket: T): T => limited('R2', bucket, BUCKET_MS);

/** The limits app.toml's `[[dependencies]]` declares: of one attempt, of all of them with the waits between, how many. */
export interface CallLimits {
  readonly attemptMs: number;
  readonly deadlineMs: number;
  readonly attempts: number;
}

/** What answers a request: a service binding, or the global fetch for an app on another platform. */
export interface Upstream {
  fetch(request: Request): Promise<Response>;
}

/** Sends one attempt: `call` with the request, or with another one made from it. */
export type Send = (request: Request, call: Upstream['fetch']) => Promise<Response>;

export interface OutboundOptions {
  /** Whether a request may run twice; a GET or HEAD may, anything else only when its caller says so. */
  readonly repeatable?: (request: Request) => boolean;
  /** Around every attempt, for tracing: it may add a header and time the call. */
  readonly send?: Send;
}

const unchanged: Send = (request, call) => call(request);
const REPEATABLE_STATUS = new Set([429, 500, 502, 503, 504]);
const pause = (ms: number): Promise<void> => new Promise((resolve) => setTimeout(resolve, ms));

/** The wait before the next attempt: what Retry-After asks for, else 100, 200, 400 ms…, since a caller is waiting. */
function backoffMs(answer: Response | undefined, attempt: number): number {
  const after = answer?.headers.get('retry-after') ?? '';
  return /^\d+$/.test(after) ? Number(after) * 1000 : 100 << (attempt - 1);
}

/**
 * Another service, called within its limits; the Go services' `Dependency.Do` (packages/go-service) does the same. An
 * attempt's limit also covers reading its answer. It answers the last attempt's answer, whatever its status, or throws
 * DependencyTimeout (no answer in time) or the call's own error.
 */
export function outbound(dependency: string, upstream: Upstream, limits: CallLimits, options: OutboundOptions = {}) {
  const repeatable = options.repeatable ?? (({ method }) => method === 'GET' || method === 'HEAD');
  const send = options.send ?? unchanged;

  const attempt = (request: Request, limitMs: number): Promise<Response> =>
    answered(dependency, limitMs, request, (limited) => send(limited, (sent) => upstream.fetch(sent)));

  return {
    async fetch(request: Request): Promise<Response> {
      const deadline = Date.now() + limits.deadlineMs;
      const attempts = repeatable(request) ? limits.attempts : 1;
      for (let number = 1; ; number += 1) {
        const last = number >= attempts;
        const limitMs = Math.min(limits.attemptMs, deadline - Date.now());
        const result = await attempt(last ? request : request.clone(), limitMs).then(
          (answer) => ({ answer }),
          (error: unknown) => ({ error }),
        );
        const answer = 'answer' in result ? result.answer : undefined;
        const wait = backoffMs(answer, number);
        const done = answer !== undefined && !REPEATABLE_STATUS.has(answer.status);
        if (done || last || request.signal.aborted || Date.now() + wait >= deadline) {
          if ('error' in result) throw result.error;
          return result.answer;
        }
        await answer?.body?.cancel();
        await pause(wait);
      }
    },
  };
}
