/**
 * A Worker's bindings, mocked: D1, R2, KV and the other Workers it calls. The shim in the Worker (../shim/shim.js) asks
 * for a decision about every call; one MockMethod per binding decides. Storage bindings do the real thing unless the
 * test expects otherwise; a call of another Worker must be expected, like a call over HTTP.
 */
import { setTimeout as sleep } from 'node:timers/promises';
import { callReal } from './actions.ts';
import { bytesOf, errorAnswer, last, valueOf, type AnyAction, type FakeHost, type HttpFake } from './http-fake.ts';
import { MockMethod } from './mock.ts';

export type BindingKind = 'd1' | 'r2' | 'kv' | 'service';

/** One call of a binding: what a matcher can name. */
export interface BindingCall {
  /** `first`, `all`, `run`, `batch`; `get`, `put`, `list`; the method of an entrypoint, or `fetch`. */
  readonly method: string;
  /** D1: the statement; a batch's joined by `;`. */
  readonly sql?: string;
  readonly params?: readonly unknown[];
  /** R2 and KV: the key, when the call names one. */
  readonly key?: string;
  /** Plain arguments as they are; a stream or bytes as `{class, size}`. */
  readonly args?: readonly unknown[];
}

interface WireCall extends BindingCall {
  readonly binding: string;
  readonly done?: boolean;
  readonly http?: {
    readonly method: string;
    readonly url: string;
    readonly headers: Record<string, string>;
    readonly body: string;
  };
}

/** What the shim does with a call. */
type Decision =
  | { readonly do: 'real'; readonly thenCrash: boolean }
  | { readonly do: 'reply'; readonly value: unknown }
  | { readonly do: 'fail'; readonly message: string }
  | {
      readonly do: 'http';
      readonly status: number;
      readonly headers: Readonly<Record<string, string>>;
      readonly body: string;
    };

export type BindingMock = MockMethod<BindingCall, unknown>;

export class BindingMocks {
  readonly #host: FakeHost;
  readonly #mocks = new Map<string, BindingMock>();
  /** Bindings whose service is a proto over fetch: their HTTP fake answers. */
  readonly #http: ReadonlyMap<string, HttpFake>;
  readonly #closed = Promise.withResolvers<undefined>();

  constructor(kinds: Readonly<Record<string, BindingKind>>, http: ReadonlyMap<string, HttpFake>, host: FakeHost) {
    this.#host = host;
    this.#http = http;
    for (const [name, kind] of Object.entries(kinds)) {
      const mock: BindingMock = new MockMethod(name, host.mocks);
      if (kind !== 'service') mock.fallback = callReal();
      this.#mocks.set(name, mock);
    }
  }

  get(name: string): BindingMock {
    const mock = this.#mocks.get(name);
    if (mock === undefined) throw new Error(`wrangler.toml has no binding ${name} that can be mocked`);
    return mock;
  }

  /** Lets go of every call still held. */
  close(): void {
    this.#closed.resolve(undefined);
  }

  /** Answers the shim's question about one call; a black hole's answer comes when the test is over. */
  async decide(call: WireCall): Promise<Decision> {
    if (call.done === true) {
      await this.#host.crash();
      return this.#hold();
    }
    const { binding, http, ...input } = call;
    const fake = http === undefined ? undefined : this.#http.get(binding);
    if (http !== undefined && fake !== undefined) {
      const { action, answer } = await fake.decide({
        method: http.method,
        url: new URL(http.url),
        headers: new Headers(http.headers),
        body: Buffer.from(http.body, 'base64'),
        at: performance.now(),
      });
      if (last(action).do === 'reply' && answer !== undefined)
        return { do: 'http', ...answer, body: Buffer.from(answer.body).toString('base64') };
      return this.#carryOut(action, input);
    }
    const rpc = await this.#http.get(binding)?.decideRpc(input.method, call.args ?? []);
    if (rpc) return last(rpc.action).do === 'reply' ? this.#replyWire(rpc) : this.#carryOut(rpc.action, input);
    const at = performance.now();
    return this.#carryOut(
      this.get(binding).receive({ input, at, headers: new Headers(), abandonedAfterMs: undefined }),
      input,
    );
  }

  /** An answer of a proto service: the delays and crashes before it still happen. */
  async #replyWire({ action, wire }: { readonly action: AnyAction; readonly wire: unknown }): Promise<Decision> {
    const decision = await this.#carryOut(action, { method: '' });
    return decision.do === 'reply' ? { do: 'reply', value: wire } : decision;
  }

  async #hold(): Promise<Decision> {
    await this.#closed.promise;
    return { do: 'fail', message: 'the test is over' };
  }

  async #carryOut(action: AnyAction, input: BindingCall): Promise<Decision> {
    switch (action.do) {
      case 'real':
        return { do: 'real', thenCrash: false };
      case 'reply':
        return { do: 'reply', value: await valueOf(action, input) };
      case 'fail':
        return { do: 'fail', message: action.message };
      case 'reset':
        return { do: 'fail', message: 'Network connection lost.' };
      case 'blackhole':
        return this.#hold();
      case 'delay':
        await Promise.race([sleep(action.ms, undefined, { ref: false }), this.#closed.promise]);
        return this.#carryOut(action.then, input);
      case 'error': {
        const answer = errorAnswer(action);
        return { do: 'http', ...answer, body: Buffer.from(answer.body).toString('base64') };
      }
      case 'http': {
        const { status, headers, body } = action;
        return { do: 'http', status, headers, body: Buffer.from(bytesOf(body)).toString('base64') };
      }
      case 'crash':
        if (action.then?.do === 'real') return { do: 'real', thenCrash: true };
        if (action.then !== undefined) await valueOf(action.then, input);
        await this.#host.crash();
        return this.#hold();
      case 'act':
      case 'cut':
        throw new Error('cutAfter is for HTTP, not for a binding');
    }
  }
}
