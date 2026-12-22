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
import type { DescService } from '@ziyixi/proto/protobuf';
import { createHttpClient, type HttpClient } from '@ziyixi/proto/http-client';
import type { ShapeOf } from '@ziyixi/proto/http-transcoder';
import { test } from 'vitest';
import type { HeaderMap } from './actions.ts';
import { HttpFake, type MockService, type RawReply, type RawRequest } from './http-fake.ts';
import { Mocks, type MockMethod } from './mock.ts';
import { ProcessService, type ProcessLaunch, type StartOptions } from './process.ts';

export * from './actions.ts';
export { atLeast, atMost, between, expectCall, onCall, type Call, type MockMethod, type Times } from './mock.ts';
export type { MockService, RawReply, RawRequest } from './http-fake.ts';
export { succeeded, type Finished, type StartOptions } from './process.ts';
export { fakeStorage, type FakeStorage } from './storage-fake.ts';
export { expect } from 'vitest';

interface Dependency {
  readonly id: string;
  readonly service: string | null;
  readonly via: 'http' | 'binding';
  readonly name: string;
  readonly attempt_ms: number;
  readonly deadline_ms: number;
  readonly attempts: number;
}

interface Launch {
  readonly app: string;
  readonly kind: 'process' | 'worker';
  readonly process: ProcessLaunch;
  readonly dependencies: readonly Dependency[];
}

/** The service under test, running. */
export interface RunningService {
  /** A request to it, any status. `listener` picks another port than its main one. */
  fetch(path: string, init?: RequestInit & { readonly listener?: string }): Promise<Response>;
  /** A typed client of one of its proto services, made from the proto's HTTP bindings. */
  client<D extends DescService>(service: D, options?: ClientOptions): HttpClient<ShapeOf<D>>;
  /** Dies at once (SIGKILL). */
  kill(): Promise<void>;
  /** Starts again on the same data. */
  restart(options?: StartOptions): Promise<void>;
}

export interface ClientOptions {
  readonly headers?: HeaderMap;
  readonly listener?: string;
  /** Ends each call after this long, as an impatient caller does. */
  readonly signal?: AbortSignal;
}

/** What a test body gets. */
export interface ServiceTestContext {
  /** The declared dependency `id` as this proto service, every rpc mocked. */
  mock<D extends DescService>(id: string, service: D): MockService<D>;
  /** A route of the declared dependency `id` that no proto describes (binary bodies, third parties). */
  mockRoute(id: string, method: string, path: string): MockMethod<RawRequest, RawReply>;
  /** The declared dependency's limits, for assertions on time. */
  limits(id: string): Pick<Dependency, 'attempt_ms' | 'deadline_ms' | 'attempts'>;
  /** Refuses connections to the dependency from now on: its machine is off. */
  takeDown(id: string): Promise<void>;
  /** Starts the service; the mocks are up already. */
  start(options?: StartOptions): Promise<ProcessService & RunningService>;
}

function loadLaunch(): Launch {
  const path = process.env['SERVICE_TEST_LAUNCH'];
  if (path === undefined) throw new Error('run this file as a Bazel service_test');
  const launch = JSON.parse(readFileSync(path, 'utf8')) as Launch;
  return { ...launch, process: { ...launch.process, binary: resolve(launch.process.binary) } };
}

class Running extends ProcessService implements RunningService {
  fetch(path: string, { listener, ...init }: RequestInit & { readonly listener?: string } = {}): Promise<Response> {
    return fetch(this.url(path, listener), { redirect: 'manual', ...init });
  }

  client<D extends DescService>(service: D, options: ClientOptions = {}): HttpClient<ShapeOf<D>> {
    const { headers, listener, signal } = options;
    return createHttpClient(
      service as never,
      (call) =>
        this.fetch(call.url, {
          method: call.httpMethod,
          headers: { ...headers, ...(call.body === undefined ? {} : { 'content-type': 'application/json' }) },
          ...(call.body === undefined ? {} : { body: call.body }),
          ...(listener === undefined ? {} : { listener }),
          ...(signal === undefined ? {} : { signal }),
        }) as never,
    ) as unknown as HttpClient<ShapeOf<D>>;
  }
}

/** One test's mocks and service, taken down together. */
class Bench {
  readonly #launch: Launch;
  readonly #mocks = new Mocks();
  readonly #fakes = new Map<string, HttpFake>();
  #service: Running | undefined;

  constructor(launch: Launch) {
    this.#launch = launch;
  }

  async open(): Promise<void> {
    const host = { mocks: this.#mocks, crash: async () => this.#service?.crash() };
    for (const { id, via } of this.#launch.dependencies) {
      if (via !== 'http') continue;
      const fake = new HttpFake(id, host);
      await fake.listen();
      this.#fakes.set(id, fake);
    }
  }

  context(): ServiceTestContext {
    return {
      mock: (id, service) => {
        const declared = this.#dependency(id).service;
        if (declared !== service.typeName)
          throw new Error(`app.toml declares ${id} as ${String(declared)}, not ${service.typeName}`);
        return this.#fake(id).service(service);
      },
      mockRoute: (id, method, path) => this.#fake(id).route(method, path),
      limits: (id) => this.#dependency(id),
      takeDown: (id) => this.#fake(id).close(),
      start: async (options) => {
        const env = Object.fromEntries(
          this.#launch.dependencies.flatMap(({ id, name }) => {
            const fake = this.#fakes.get(id);
            return fake === undefined ? [] : [[name, fake.origin]];
          }),
        );
        this.#service = new Running(this.#launch.process, env);
        await this.#service.start(options);
        return this.#service;
      },
    };
  }

  verify(): void {
    this.#mocks.verify();
  }

  async close(): Promise<void> {
    await this.#service?.dispose();
    await Promise.all([...this.#fakes.values()].map((fake) => fake.close()));
  }

  #dependency(id: string): Dependency {
    const found = this.#launch.dependencies.find((item) => item.id === id);
    if (found === undefined) throw new Error(`app.toml of ${this.#launch.app} declares no dependency ${id}`);
    return found;
  }

  #fake(id: string): HttpFake {
    this.#dependency(id);
    const fake = this.#fakes.get(id);
    if (fake === undefined) throw new Error(`${id} is not reached over HTTP`);
    return fake;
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
