/**
 * A dependency the service reaches over HTTP, faked on the loopback. The routes come from the dependency's proto service
 * (google.api.http bindings); requests are read and answers written by the same strict transcoder our Workers serve
 * with, so a request the contract refuses fails the test and a mocked answer cannot be one the real server never sends.
 * Routes a proto does not describe (binary bodies, third parties) are mocked with `route`.
 */
import { createServer, type IncomingMessage, type Server, type ServerResponse } from 'node:http';
import type { AddressInfo } from 'node:net';
import { setTimeout as sleep } from 'node:timers/promises';
import {
  create,
  type DescMessage,
  type DescMethod,
  type DescService,
  type MessageInitShape,
  type MessageShape,
} from '@ziyixi/proto/protobuf';
import { httpBindings } from '@ziyixi/proto/http-rule';
import { HttpTranscoder, type ShapeOf } from '@ziyixi/proto/http-transcoder';
import { Code, RpcError } from '@ziyixi/proto/rpc-status';
import { fromWireArguments, toWire } from '@ziyixi/proto/wire-json';
import type { Action, HeaderMap } from './actions.ts';
import { MockMethod, type Call, type Mocks } from './mock.ts';

/** One mocked method per rpc of a generated service, named and typed as its client's methods are. */
export type MockService<D extends DescService> = {
  readonly [K in keyof ShapeOf<D>]: ShapeOf<D>[K] extends {
    input: infer I extends DescMessage;
    output: infer O extends DescMessage;
  }
    ? MockMethod<MessageShape<I>, MessageInitShape<O>>
    : never;
};

/** A request on a route without a proto. */
export interface RawRequest {
  readonly method: string;
  readonly path: string;
  readonly query: HeaderMap;
  readonly headers: HeaderMap;
  readonly body: Uint8Array;
}

/** The answer of a route without a proto: 200 and binary unless it says otherwise. */
export interface RawReply {
  readonly status?: number;
  readonly headers?: HeaderMap;
  readonly body?: string | Uint8Array;
}

/** The running test, as a fake sees it. */
export interface FakeHost {
  readonly mocks: Mocks;
  /** Kills the service under test at once (the `crash` action). */
  crash(): Promise<void>;
}

export interface Answer {
  readonly status: number;
  readonly headers: HeaderMap;
  readonly body: Uint8Array;
}

/** What one request gets: the mock's action, and the encoded answer when that action ends in a reply. */
interface Decision {
  readonly action: AnyAction;
  readonly answer: Answer | undefined;
  readonly call: Call<unknown> | undefined;
}

interface Incoming {
  readonly method: string;
  readonly url: URL;
  readonly headers: Headers;
  readonly body: Uint8Array;
  readonly at: number;
}

export type AnyAction = Action<unknown, unknown>;
type AnyMock = MockMethod<unknown, unknown>;

const BODY_LIMIT = 64 * 1024 * 1024;
/** The header with the id a Worker's shim gave the call (../shim/shim.js); a VPS program's call has none. */
const CALL_ID = 'service-test-call';
/** Between two bytes of a `trickle`: far below any limit of a service, whose first second no test shortens. */
export const TRICKLE_MS = 100;
const utf8 = new TextEncoder();
export const bytesOf = (body: string | Uint8Array): Uint8Array => (typeof body === 'string' ? utf8.encode(body) : body);

/** The action at the end of delay, cut, trickle, blackhole and crash. */
export function last(action: AnyAction): AnyAction {
  return 'then' in action && action.then !== undefined ? last(action.then) : action;
}

export async function valueOf(action: AnyAction, input: unknown): Promise<unknown> {
  const end = last(action);
  if (end.do !== 'reply') return undefined;
  return typeof end.value === 'function' ? await (end.value as (input: unknown) => unknown)(input) : end.value;
}

async function readBody(request: IncomingMessage): Promise<Uint8Array> {
  const chunks: Buffer[] = [];
  let size = 0;
  for await (const chunk of request as AsyncIterable<Buffer>) {
    size += chunk.byteLength;
    if (size > BODY_LIMIT) throw new Error('a request body over 64 MiB');
    chunks.push(chunk);
  }
  return Buffer.concat(chunks);
}

function headersOf(request: IncomingMessage): Headers {
  const headers = new Headers();
  for (const [name, value] of Object.entries(request.headers))
    for (const item of Array.isArray(value) ? value : [value ?? '']) headers.append(name, item);
  return headers;
}

export function errorAnswer(action: AnyAction & { do: 'error' }): Answer {
  const error = new RpcError(Code[action.code], action.reason, action.message);
  const details = [
    { '@type': 'type.googleapis.com/google.rpc.ErrorInfo', reason: action.reason, domain: 'fake.example.com' },
  ];
  const body = { error: { code: error.httpStatus, message: action.message, status: action.code, details } };
  return {
    status: error.httpStatus,
    headers: { 'content-type': 'application/json' },
    body: bytesOf(JSON.stringify(body)),
  };
}

/** How an answer goes out other than whole: its first `cut` bytes, or byte by byte without an end. */
interface Manner {
  readonly cut?: number;
  readonly trickle?: boolean;
}

/** Writes an answer's body a byte at a time and line breaks after it, until the caller leaves. */
async function letTrickle(response: ServerResponse, { status, headers, body }: Answer): Promise<void> {
  // Without its length: there is more to come than the answer holds.
  const open = Object.entries(headers).filter(([name]) => name.toLowerCase() !== 'content-length');
  response.writeHead(status, Object.fromEntries(open));
  for (let at = 0; !response.destroyed; at += 1) {
    response.write(at < body.byteLength ? body.subarray(at, at + 1) : '\n');
    await sleep(TRICKLE_MS);
  }
}

/** Writes an answer; with `cut`, its headers and first bytes, then drops the connection. */
async function write(response: ServerResponse, answer: Answer, { cut, trickle }: Manner): Promise<void> {
  if (trickle === true) return letTrickle(response, answer);
  const { promise, resolve } = Promise.withResolvers<undefined>();
  const done = (): void => {
    resolve(undefined);
  };
  response.on('close', done);
  response.writeHead(answer.status, { ...answer.headers, 'content-length': String(answer.body.byteLength) });
  if (cut === undefined) response.end(answer.body);
  else
    response.write(answer.body.subarray(0, Math.max(cut, 1)), () => {
      response.destroy();
    });
  response.on('finish', done);
  await promise;
}

export class HttpFake {
  readonly id: string;
  readonly #host: FakeHost;
  readonly #server: Server;
  readonly #routes: { readonly method: string; readonly path: string; readonly mock: AnyMock }[] = [];
  readonly #services: ((request: Incoming) => Promise<Decision | null>)[] = [];
  readonly #rpcs = new Map<string, { readonly method: DescMethod; readonly mock: AnyMock }>();
  readonly #mocked = new Map<string, Record<string, AnyMock>>();
  #origin = '';

  constructor(id: string, host: FakeHost) {
    this.id = id;
    this.#host = host;
    this.#server = createServer((request, response) => {
      this.#serve(request, response).catch((error: unknown) => {
        host.mocks.fail(`${id}: the fake could not answer: ${error instanceof Error ? error.message : String(error)}`);
        response.destroy();
      });
    });
  }

  get origin(): string {
    return this.#origin;
  }

  async listen(): Promise<void> {
    const { promise, resolve } = Promise.withResolvers<undefined>();
    this.#server.listen(0, '127.0.0.1', () => {
      resolve(undefined);
    });
    await promise;
    this.#origin = `http://127.0.0.1:${String((this.#server.address() as AddressInfo).port)}`;
  }

  /** Stops listening: from now on a connection is refused. */
  async close(): Promise<void> {
    if (!this.#server.listening) return;
    const { promise, resolve } = Promise.withResolvers<undefined>();
    this.#server.close(() => {
      resolve(undefined);
    });
    this.#server.closeAllConnections();
    await promise;
  }

  /** Mocks a route by method and path (`/v1/files/*` takes everything below it). */
  route(method: string, path: string): MockMethod<RawRequest, RawReply> {
    const known = this.#routes.find((item) => item.method === method && item.path === path);
    const mock = known?.mock ?? new MockMethod<unknown, unknown>(`${this.id} ${method} ${path}`, this.#host.mocks);
    if (known === undefined) this.#routes.push({ method, path, mock });
    return mock as unknown as MockMethod<RawRequest, RawReply>;
  }

  /** What a call of `method` through a service binding gets (wire-json.ts WireService); null for no such rpc. */
  async decideRpc(name: string, args: readonly unknown[]): Promise<{ action: AnyAction; wire: unknown } | null> {
    const rpc = this.#rpcs.get(name);
    if (rpc === undefined) return null;
    const { method, mock } = rpc;
    const input = fromWireArguments(method, args);
    const at = performance.now();
    const action = mock.receive({ input, at, headers: new Headers(), abandonedAfterMs: undefined });
    const value = await valueOf(action, input);
    const wire = value === undefined ? undefined : toWire(method.output, create(method.output, value as never));
    return { action, wire };
  }

  /**
   * Mocks every rpc of a proto service, whether it is called over HTTP or through a service binding. A service mocked
   * before keeps its mocks: a helper that gives the defaults and a test that expects calls speak of the same ones.
   */
  service<D extends DescService>(service: D): MockService<D> {
    const known = this.#mocked.get(service.typeName);
    if (known !== undefined) return known as unknown as MockService<D>;
    const methods: Record<string, AnyMock> = {};
    this.#mocked.set(service.typeName, methods);
    for (const method of service.methods) {
      const mock: AnyMock = new MockMethod(`${this.id}.${method.name}`, this.#host.mocks);
      methods[method.localName] = mock;
      this.#rpcs.set(method.localName, { method, mock });
    }
    if (httpBindings(service as never).length > 0) this.#services.push(this.#overHttp(service, methods));
    return methods as unknown as MockService<D>;
  }

  #overHttp(service: DescService, mocks: Readonly<Record<string, AnyMock>>) {
    const handlers: Record<
      string,
      (input: unknown, seen: { decision?: Decision; request: Incoming }) => Promise<unknown>
    > = {};
    for (const { method, primary } of httpBindings(service as never)) {
      const mock = mocks[method.localName];
      if (!primary || mock === undefined) continue;
      handlers[method.localName] = async (input, seen) => {
        const { at, headers } = seen.request;
        const call: Call<unknown> = { input, at, headers, abandonedAfterMs: undefined };
        const action = mock.receive(call);
        seen.decision = { action, answer: undefined, call };
        return create(method.output, (await valueOf(action, input)) as never);
      };
    }
    const transcoder = new HttpTranscoder(service as never, handlers as never, {
      domain: 'fake.example.com',
      maxBodyBytes: BODY_LIMIT,
      authorize: () => undefined,
    });
    return async (request: Incoming): Promise<Decision | null> => {
      const seen: { decision?: Decision; request: Incoming } = { request };
      const result = await transcoder.handle(fetchRequest(request) as never, seen as never);
      if (result === null) return null;
      const response = result.response as unknown as Response;
      const answer: Answer = {
        status: response.status,
        headers: Object.fromEntries(response.headers),
        body: new Uint8Array(await response.arrayBuffer()),
      };
      const { decision } = seen;
      if (decision === undefined) {
        this.#host.mocks.fail(
          `${this.id}: the contract refuses ${request.method} ${request.url.pathname} as it was sent`,
        );
        return { action: { do: 'reply', value: undefined }, answer, call: undefined };
      }
      if (last(decision.action).do === 'reply' && result.error !== undefined)
        throw new Error('the mocked reply is not a message the contract allows');
      return { ...decision, answer };
    };
  }

  async #serve(message: IncomingMessage, response: ServerResponse): Promise<void> {
    const at = performance.now();
    const headers = headersOf(message);
    const id = headers.get(CALL_ID) ?? '';
    headers.delete(CALL_ID);
    const incoming: Incoming = {
      method: message.method ?? 'GET',
      url: new URL(message.url ?? '/', this.#origin),
      headers,
      body: await readBody(message).catch(() => new Uint8Array(0)),
      at,
    };
    if (message.destroyed && !message.complete) return; // The caller left while it was sending.
    const { action, answer, call } = await this.decide(incoming);
    if (call !== undefined)
      response.on('close', () => {
        if (response.writableFinished) return;
        call.abandonedAfterMs = performance.now() - at;
        this.#host.mocks.arrived();
      });
    await this.#carryOut(action, answer, { response, id });
  }

  /** What a request over HTTP gets. */
  async decide(request: Incoming): Promise<Decision> {
    for (const service of this.#services) {
      const decision = await service(request);
      if (decision !== null) return decision;
    }
    const { method, url, headers, body, at } = request;
    const route = this.#routes.find(
      ({ method: verb, path }) =>
        verb === method &&
        (path === url.pathname || (path.endsWith('*') && url.pathname.startsWith(path.slice(0, -1)))),
    );
    const input: RawRequest = {
      method,
      path: url.pathname,
      query: Object.fromEntries(url.searchParams),
      headers: Object.fromEntries(headers),
      body,
    };
    const call: Call<unknown> = { input, at, headers, abandonedAfterMs: undefined };
    const action = (route?.mock ?? (this.route(method, url.pathname) as unknown as AnyMock)).receive(call);
    const value = ((await valueOf(action, input)) ?? {}) as RawReply;
    const answer: Answer = {
      status: value.status ?? 200,
      headers: { 'content-type': 'application/octet-stream', ...value.headers },
      body: bytesOf(value.body ?? ''),
    };
    return { action, answer, call };
  }

  async #carryOut(
    action: AnyAction,
    answer: Answer | undefined,
    caller: { readonly response: ServerResponse; readonly id: string },
    manner: Manner = {},
  ): Promise<void> {
    const { response, id } = caller;
    const { held } = this.#host.mocks;
    switch (action.do) {
      case 'blackhole': // Like a crash's: `decide` has already done what `after` asks for.
        held.add(id);
        return;
      case 'reset':
        response.socket?.resetAndDestroy();
        return;
      case 'delay':
        held.add(id);
        await sleep(action.ms);
        held.delete(id);
        return this.#carryOut(action.then, answer, caller, manner);
      case 'cut':
        return this.#carryOut(action.then, answer, caller, { cut: action.bytes });
      case 'trickle':
        // A Worker that workerd serves by itself gets an answer whole (./self-hosted.ts): this one is silence to it.
        held.add(id);
        return this.#carryOut(action.then, answer, caller, { trickle: true });
      case 'crash': // `decide` has already done what `after` asks for; the service never hears of it.
        return this.#host.crash();
      case 'http':
        return write(response, { ...action, body: bytesOf(action.body) }, manner);
      case 'error':
        return write(response, errorAnswer(action), manner);
      case 'reply':
        if (answer === undefined) throw new Error('nothing to reply with');
        return write(response, answer, manner);
      case 'act':
      case 'fail':
      case 'real':
        throw new Error(`the action ${action.do} is for platform bindings, not for HTTP`);
    }
  }
}

function fetchRequest({ method, url, headers, body }: Incoming): Request {
  const bare = method === 'GET' || method === 'HEAD';
  return new Request(url, { method, headers, ...(bare ? {} : { body: body as Uint8Array<ArrayBuffer> }) });
}
