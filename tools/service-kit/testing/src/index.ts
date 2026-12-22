/**
 * Fault tests of a running service, written like a Google Test: mock the dependencies, expect the calls, start the real
 * service, call it and look at what it answers.
 *
 *   serviceTest('answers UNAVAILABLE while Storage is silent', async ({ mock, start }) => {
 *     const storage = mock('storage', ObjectStoreService);
 *     expectCall(storage.listObjects).willRepeatedly(blackhole());
 *     const service = await start();
 *     ...
 *   });
 *
 * A Bazel `service_test` (../../defs.bzl) gives the file its service. docs/service-kit.md has the whole vocabulary.
 */
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { setTimeout as sleep } from 'node:timers/promises';
import { create, type DescService } from '@ziyixi/proto/protobuf';
import { createHttpClient, type HttpClient } from '@ziyixi/proto/http-client';
import type { ShapeOf } from '@ziyixi/proto/http-transcoder';
import { fromWire, toWireArguments } from '@ziyixi/proto/wire-json';
import { test, vi } from 'vitest';
import { callReal, type HeaderMap } from './actions.ts';
import { BindingMocks, type BindingMock } from './binding-mock.ts';
import { HttpFake, type FakeHost, type MockService, type RawReply, type RawRequest } from './http-fake.ts';
import { Mocks, type MockMethod } from './mock.ts';
import { ProcessService, type Finished, type ProcessLaunch, type StartOptions } from './process.ts';
import { SelfHostedWorker } from './self-hosted.ts';
import {
  bindingKinds,
  launchesOf,
  readWranglerOptions,
  WorkerService,
  type ServiceBinding,
  type Target,
  type WorkerLaunch,
  type WorkerProgram,
} from './worker.ts';

export * from './actions.ts';
export { atLeast, atMost, between, expectCall, onCall, type Call, type MockMethod, type Times } from './mock.ts';
export type { BindingCall, BindingMock } from './binding-mock.ts';
export type { MockService, RawReply, RawRequest } from './http-fake.ts';
export { succeeded, type Finished, type StartOptions } from './process.ts';
export { untilUtc } from './time-of-day.ts';
export { streamed, type ServiceBinding, type Target } from './worker.ts';
export { expect } from 'vitest';

/** Repeats an assertion until it holds. `expect.poll` fails here: the tests of a file run side by side. */
export const { waitFor } = vi;

/** A `[[dependencies]]` entry of app.toml. */
export interface Dependency {
  readonly id: string;
  readonly service: string | null;
  readonly via: 'http' | 'binding';
  readonly name: string;
  readonly attempt_ms: number;
  readonly deadline_ms: number;
  readonly attempts: number;
}

type Launch = {
  readonly app: string;
  readonly dependencies: readonly Dependency[];
} & (
  | { readonly kind: 'process'; readonly process: ProcessLaunch }
  | { readonly kind: 'worker'; readonly worker: WorkerLaunch }
);

/** The service under test, running. The same for a Worker and a VPS program, but for the last two groups. */
export interface RunningService {
  /**
   * A request to it, any status. `listener` picks another port than a program's main one; `binding` sends it over another
   * Worker's service binding. A Worker also takes a full address, as if that name of its own had been asked
   * (`start({ host })` for every request).
   */
  fetch(path: string, init?: RequestInit & Way): Promise<Response>;
  /** A typed client of one of its proto services: over HTTP, or as another Worker calls its `entrypoint`. */
  client<D extends DescService>(service: D, options?: ClientOptions): HttpClient<ShapeOf<D>>;
  /** What it logged. */
  readonly output: string;
  /** Resolves once it has logged `count` entries that match. */
  logged(pattern: RegExp, count?: number): Promise<void>;
  /** Dies at once, its one-shot commands too. */
  kill(): Promise<void>;
  /** Resolves once a `crash` has ended it. */
  crashed(): Promise<void>;
  /** Starts again on the same data. */
  restart(options?: StartOptions): Promise<void>;

  /** A VPS program: its data directory, a one-shot command on the same data, and SIGTERM as a release sends it. */
  readonly dataDir: string;
  run(args: readonly string[]): Promise<Finished>;
  stop(): Promise<Finished & { readonly tookMs: number }>;

  /** A Worker: a method of an entrypoint or of one Durable Object, the cron trigger, its clock and its D1 databases. */
  call(target: Target, method: string, ...args: unknown[]): Promise<unknown>;
  cron(expression?: string, at?: Date): Promise<string>;
  /**
   * One mail to an address routed to the Worker. Answers null once the Worker took it, or why it refused it for good; a
   * handler that throws rejects, which tells the sending server to try again later.
   */
  receiveMail(mail: Mail): Promise<string | null>;
  advanceClock(ms: number): Promise<void>;
  sql(binding: string, query: string, ...params: unknown[]): Promise<Record<string, unknown>[]>;
}

/** A mail as its server hands it over: the envelope's addresses and the whole message. */
export interface Mail {
  readonly from: string;
  readonly to: string;
  readonly raw: string | Uint8Array;
}

/** Which door a request comes in by, when it is not the public address. */
export interface Way {
  readonly listener?: string;
  readonly binding?: ServiceBinding;
}

export interface ClientOptions extends Way {
  readonly headers?: HeaderMap;
  /** A Worker's named entrypoint whose methods are the service's own, called through a service binding. */
  readonly entrypoint?: string;
  /** Ends each call after this long, as an impatient caller does. */
  readonly signal?: AbortSignal;
}

/** What a test body gets. */
export interface ServiceTestContext {
  /** Everything app.toml declares, for a test that holds for each of them. */
  readonly dependencies: readonly Dependency[];
  /** The declared dependency `id` as this proto service, every rpc mocked. */
  mock<D extends DescService>(id: string, service: D): MockService<D>;
  /** A route of the declared dependency `id` that no proto describes (binary bodies, third parties). */
  mockRoute(id: string, method: string, path: string): MockMethod<RawRequest, RawReply>;
  /**
   * A route of a host the service reaches by an address of its own (`https://…`, the login keys), before `start`. A
   * Worker's requests to it come here by themselves; a VPS program is told where with SERVICE_HOSTS, a JSON object of
   * the host's address to the mock's.
   */
  mockHost(origin: string, method: string, path: string): MockMethod<RawRequest, RawReply>;
  /** A Worker's binding by its name in wrangler.toml: D1, R2 and KV do the real thing until a test says otherwise. */
  binding(name: string): BindingMock;
  /** Runs `module` as the Worker behind a service binding; its calls reach it unless a test says otherwise. */
  standIn(binding: string, module: string): void;
  /** The declared dependency's limits, for assertions on time. */
  limits(id: string): Pick<Dependency, 'attempt_ms' | 'deadline_ms' | 'attempts'>;
  /** Refuses connections to the dependency from now on: its machine is off. */
  takeDown(id: string): Promise<void>;
  /** Starts the service; the mocks are up already. */
  start(options?: StartOptions): Promise<RunningService>;
}

function loadLaunch(): Launch {
  const path = process.env['SERVICE_TEST_LAUNCH'];
  if (path === undefined) throw new Error('run this file as a Bazel service_test');
  return JSON.parse(readFileSync(path, 'utf8')) as Launch;
}

type Program = ProcessService | WorkerProgram;

/** Repeats an assertion until it holds, 20 s at most: for a state the service reaches a moment after it answered. */
export const eventually = <T>(assertion: () => T | Promise<T>): Promise<T> =>
  vi.waitFor(assertion, { timeout: 20_000, interval: 20 });

/** Waits for something in the service's own time, 10 s at most. */
async function until(done: () => boolean, problem: () => string): Promise<void> {
  for (let waited = 0; !done(); waited += 10) {
    if (waited >= 10_000) throw new Error(`after 10 s: ${problem()}`);
    await sleep(10);
  }
}

/** One interface over both kinds; what only the other kind has says so. */
function running(program: Program): RunningService {
  const only = <K extends 'process' | 'worker'>(kind: K) => {
    if ((kind === 'process') !== program instanceof ProcessService)
      throw new Error(`only a ${kind === 'process' ? 'VPS program' : 'Worker'} has this`);
    return program as K extends 'process' ? ProcessService : WorkerProgram;
  };
  const fetchService: RunningService['fetch'] = (path, { listener, binding, ...options } = {}) => {
    const init: RequestInit = { redirect: 'manual', ...options };
    if (program instanceof ProcessService) return fetch(program.url(path, listener), init);
    return binding === undefined ? program.fetch(path, init) : program.fetchBound(binding, path, init);
  };
  return {
    fetch: fetchService,
    client: (service, options = {}) =>
      options.entrypoint === undefined
        ? httpClient(fetchService, new URL(program.url('/')).origin, service, options)
        : bindingClient(only('worker'), service, options.entrypoint),
    get output() {
      return program.output;
    },
    logged: (pattern, count = 1) => {
      const all = new RegExp(pattern, 'g');
      return until(
        () => (program.output.match(all)?.length ?? 0) >= count,
        () => `not logged ${String(count)} time(s): ${String(pattern)}; the log is:\n${program.output}`,
      );
    },
    crashed: () =>
      until(
        () => !program.alive,
        () => 'the service did not crash',
      ),
    kill: () => program.kill(),
    restart: (options) => program.restart(options),
    get dataDir() {
      return only('process').dataDir;
    },
    run: (args) => only('process').run(args),
    stop: () => only('process').stop(),
    call: (target, method, ...args) => only('worker').call(target, method, ...args),
    cron: (expression, at) => only('worker').cron(expression, at),
    receiveMail: async ({ from, to, raw }) => {
      const mail = { from, to, raw: Buffer.from(raw as string).toString('base64') };
      return (await only('worker').call({ entrypoint: 'ServiceTestControl' }, 'receiveMail', mail)) as string | null;
    },
    advanceClock: (ms) => only('worker').advanceClock(ms),
    sql: (binding, query, ...params) => only('worker').sql(binding, query, ...params),
  };
}

function httpClient<D extends DescService>(
  fetchService: RunningService['fetch'],
  origin: string,
  service: D,
  { headers, listener, binding, signal }: ClientOptions,
): HttpClient<ShapeOf<D>> {
  return createHttpClient(
    service as never,
    (call) =>
      fetchService(call.url, {
        method: call.httpMethod,
        // The CSRF header our own pages send; every service that asks for it takes its own origin.
        headers: {
          'x-csrf-token': '1',
          origin,
          ...headers,
          ...(call.body === undefined ? {} : { 'content-type': 'application/json' }),
        },
        ...(call.body === undefined ? {} : { body: call.body }),
        ...(listener === undefined ? {} : { listener }),
        ...(binding === undefined ? {} : { binding }),
        ...(signal === undefined ? {} : { signal }),
      }) as never,
  ) as unknown as HttpClient<ShapeOf<D>>;
}

function bindingClient<D extends DescService>(program: WorkerProgram, service: D, entrypoint: string) {
  const methods = service.methods.map((method) => [
    method.localName,
    async (request: Record<string, unknown>) => {
      const args = toWireArguments(method, create(method.input, request));
      return fromWire(method.output, await program.call({ entrypoint }, method.localName, ...args)).message;
    },
  ]);
  return Object.fromEntries(methods) as unknown as HttpClient<ShapeOf<D>>;
}

/** One test's mocks and service, taken down together. */
class Bench {
  readonly #launch: Launch;
  readonly #mocks = new Mocks();
  readonly #fakes = new Map<string, HttpFake>();
  readonly #standIns = new Map<string, string>();
  readonly #hosts = new Map<string, HttpFake>();
  readonly #host: FakeHost;
  readonly #bindings: BindingMocks | undefined;
  #service: Program | undefined;

  constructor(launch: Launch) {
    this.#launch = launch;
    const host: FakeHost = { mocks: this.#mocks, crash: async () => this.#service?.kill() };
    this.#host = host;
    for (const { id } of launch.dependencies) this.#fakes.set(id, new HttpFake(id, host));
    if (launch.kind === 'worker') {
      const byBinding = launch.dependencies.flatMap(({ id, via, name }) =>
        via === 'binding' ? [[name, this.#fake(id)] as const] : [],
      );
      const kinds = launchesOf(launch.worker).flatMap((worker) =>
        Object.entries(bindingKinds(readWranglerOptions(worker))),
      );
      this.#bindings = new BindingMocks(Object.fromEntries(kinds), new Map(byBinding), host);
    }
  }

  async open(): Promise<void> {
    await Promise.all(this.#overHttp().map(({ id }) => this.#fake(id).listen()));
  }

  context(): ServiceTestContext {
    return {
      dependencies: this.#launch.dependencies,
      mock: (id, service) => {
        const declared = this.#dependency(id).service;
        if (declared !== service.typeName)
          throw new Error(`app.toml declares ${id} as ${String(declared)}, not ${service.typeName}`);
        return this.#fake(id).service(service);
      },
      mockRoute: (id, method, path) => this.#fake(id).route(method, path),
      mockHost: (origin, method, path) => {
        const fake = this.#hosts.get(origin) ?? new HttpFake(new URL(origin).host, this.#host);
        this.#hosts.set(origin, fake);
        return fake.route(method, path);
      },
      binding: (name) => this.#workerBindings().get(name),
      standIn: (name, module) => {
        this.#standIns.set(name, module);
        this.#workerBindings().get(name).fallback = callReal();
      },
      limits: (id) => this.#dependency(id),
      takeDown: (id) => this.#fake(id).close(),
      start: async (options) => {
        const origins = Object.fromEntries(this.#overHttp().map(({ id, name }) => [name, this.#fake(id).origin]));
        await Promise.all([...this.#hosts.values()].map((fake) => fake.listen()));
        this.#service = this.#program(origins);
        await this.#service.start(options);
        return running(this.#service);
      },
    };
  }

  verify(): void {
    this.#mocks.verify();
  }

  async close(): Promise<void> {
    this.#bindings?.close();
    await this.#service?.dispose();
    await Promise.all([...this.#fakes.values(), ...this.#hosts.values()].map((fake) => fake.close()));
  }

  #program(origins: Record<string, string>): Program {
    const launch = this.#launch;
    const hosts = new Map([...this.#hosts].map(([origin, fake]) => [origin, fake.origin]));
    if (launch.kind === 'process') {
      const { binary } = launch.process;
      const told = hosts.size > 0 ? { SERVICE_HOSTS: JSON.stringify(Object.fromEntries(hosts)) } : {};
      return new ProcessService({ ...launch.process, binary: resolve(binary) }, { ...origins, ...told });
    }
    const Runner = launch.worker.self_hosted === true ? SelfHostedWorker : WorkerService;
    return new Runner({
      launch: launch.worker,
      mocks: this.#workerBindings(),
      origins,
      standIns: this.#standIns,
      hosts,
    });
  }

  #overHttp(): Dependency[] {
    return this.#launch.dependencies.filter(({ via }) => via === 'http');
  }

  #workerBindings(): BindingMocks {
    if (this.#bindings === undefined) throw new Error('only a Worker has bindings');
    return this.#bindings;
  }

  #dependency(id: string): Dependency {
    const found = this.#launch.dependencies.find((item) => item.id === id);
    if (found === undefined) throw new Error(`app.toml of ${this.#launch.app} declares no dependency ${id}`);
    return found;
  }

  #fake(id: string): HttpFake {
    this.#dependency(id);
    return this.#fakes.get(id) as HttpFake;
  }
}

/** One test: a fresh set of mocks and a fresh service, the mocks' expectations verified when the body is done. */
export function serviceTest(name: string, body: (context: ServiceTestContext) => Promise<void>): void {
  test(name, async () => {
    const bench = new Bench(loadLaunch());
    await bench.open();
    try {
      await body(bench.context());
      bench.verify();
    } finally {
      await bench.close();
    }
  });
}
