/**
 * A Worker's bindings, mocked: D1, R2, KV and the other Workers it calls. The shim in the Worker (../shim/shim.js) asks
 * for a decision about every call; one MockMethod per binding decides. Storage bindings do the real thing unless the
 * test expects otherwise; a call of another Worker must be expected, like a call over HTTP.
 */
import { setTimeout as sleep } from 'node:timers/promises';
import { callReal } from './actions.ts';
import {
  bytesOf,
  errorAnswer,
  valueOf,
  type Answer,
  type AnyAction,
  type FakeHost,
  type HttpFake,
} from './http-fake.ts';
import { MockMethod, type Call } from './mock.ts';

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

/** Why the service never hears of a call that was carried out. */
type Unheard = 'blackhole' | 'crash';

interface WireCall extends BindingCall {
  readonly binding: string;
  /** Names the call when the service gives up on it, which the shim tells with `abandoned`. */
  readonly id: string;
  readonly abandoned?: boolean;
  /** The call was carried out, as a `real` decision with this `then` asked for. */
  readonly then?: Unheard;
  readonly http?: {
    readonly method: string;
    readonly url: string;
    readonly headers: Record<string, string>;
    readonly body: string;
  };
}

/** What the shim does with a call. */
type Decision =
  | { readonly do: 'real'; readonly then?: Unheard }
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
  readonly #open = new Map<string, Call<unknown>>();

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
    if (call.then !== undefined) return this.#end(call.then);
    const { binding, http, id, abandoned, ...input } = call;
    if (abandoned === true) {
      const open = this.#open.get(id);
      if (open !== undefined) open.abandonedAfterMs = performance.now() - open.at;
      this.#host.mocks.arrived();
      return { do: 'reply', value: undefined };
    }
    const at = performance.now();
    const fake = http === undefined ? undefined : this.#http.get(binding);
    if (http !== undefined && fake !== undefined) {
      const {
        action,
        answer,
        call: received,
      } = await fake.decide({
        method: http.method,
        url: new URL(http.url),
        headers: new Headers(http.headers),
        body: Buffer.from(http.body, 'base64'),
        at,
      });
      if (received !== undefined) this.#open.set(id, received);
      return this.#carryOut(action, input, answer && httpDecision(answer));
    }
    const rpc = await this.#http.get(binding)?.decideRpc(input.method, call.args ?? []);
    if (rpc)
      return this.#carryOut(rpc.action, input, rpc.wire === undefined ? undefined : { do: 'reply', value: rpc.wire });
    const received = { input, at, headers: new Headers(), abandonedAfterMs: undefined };
    this.#open.set(id, received);
    return this.#carryOut(this.get(binding).receive(received), input);
  }

  /** No answer comes any more. */
  async #end(how: Unheard): Promise<Decision> {
    if (how === 'crash') await this.#host.crash();
    await this.#closed.promise;
    return { do: 'fail', message: 'the test is over' };
  }

  /** `ready` is the answer of a proto service, made already when its fake decided. */
  async #carryOut(action: AnyAction, input: BindingCall, ready?: Decision): Promise<Decision> {
    switch (action.do) {
      case 'real':
        return { do: 'real' };
      case 'reply':
        return ready ?? { do: 'reply', value: await valueOf(action, input) };
      case 'fail':
        return { do: 'fail', message: action.message };
      case 'reset':
        return { do: 'fail', message: 'Network connection lost.' };
      case 'delay':
        await Promise.race([sleep(action.ms, undefined, { ref: false }), this.#closed.promise]);
        return this.#carryOut(action.then, input, ready);
      case 'error':
        return httpDecision(errorAnswer(action));
      case 'http':
        return httpDecision({ ...action, body: bytesOf(action.body) });
      case 'blackhole':
      case 'crash':
        if (action.then?.do === 'real') return { do: 'real', then: action.do };
        if (action.then !== undefined && ready === undefined) await valueOf(action.then, input);
        return this.#end(action.do);
      case 'act':
      case 'cut':
        throw new Error('cutAfter is for HTTP, not for a binding');
    }
  }
}

function httpDecision({ status, headers, body }: Answer): Decision {
  return { do: 'http', status, headers, body: Buffer.from(body).toString('base64') };
}
