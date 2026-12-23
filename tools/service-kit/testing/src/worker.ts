/**
 * A Cloudflare Worker as the test sees it: its production bundle in workerd (Miniflare), started from its wrangler.toml
 * with local D1, R2, KV and Durable Objects, reached over the loopback, killed and started again on the same storage. An
 * app of two Workers runs both, the one its tests ask first.
 */
import { existsSync } from 'node:fs';
import { mkdtemp, readdir, readFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { extname, join } from 'node:path';
import { convertV4MiniflareOptions, Miniflare, type V4WorkerOptions } from 'miniflare';
import { applyMigrations } from '../../../worker-test/worker-test.mts';
import type { BindingKind, BindingMocks } from './binding-mock.ts';
import type { StartOptions } from './process.ts';
import { AHEAD_MS } from './time-of-day.ts';

/** How the Worker is started (`worker_service` in defs.bzl writes it). */
export interface WorkerLaunch {
  readonly name: string;
  /** What ../../worker-options.mjs read from wrangler.toml. */
  readonly options: string;
  /** The production bundle's directory. */
  readonly bundle: string;
  /** The built web interface; without it the assets binding answers one plain page. */
  readonly web?: string;
  /** D1 binding to its migrations' directory. */
  readonly migrations: Readonly<Record<string, string>>;
  /** Synthetic secrets and variables, over wrangler.toml's. */
  readonly vars: Readonly<Record<string, string>>;
  /** Whether workerd serves it by itself, as on the VPS, and not Miniflare in Cloudflare's place. */
  readonly self_hosted?: boolean;
  /** The app's other Workers, which this one binds: the launch file of each. */
  readonly beside?: readonly string[];
}

interface WranglerOptions {
  readonly compatibilityDate: string;
  readonly compatibilityFlags: readonly string[];
  readonly bindings: Readonly<Record<string, unknown>>;
  readonly d1Databases: Readonly<Record<string, { readonly id: string }>>;
  readonly r2Buckets: Readonly<Record<string, { readonly id: string }>>;
  readonly kvNamespaces: Readonly<Record<string, { readonly id: string }>>;
  readonly ratelimits: Readonly<Record<string, unknown>>;
  readonly durableObjects: Readonly<
    Record<string, { readonly className: string; readonly scriptName?: string; readonly useSQLite?: boolean }>
  >;
  readonly serviceBindings: Readonly<Record<string, { readonly name: string; readonly entrypoint?: string }>>;
  readonly assets?: { readonly binding?: string };
  readonly crons: readonly string[];
  /** The same configuration as a wrangler.json that workerd serves by itself (./self-hosted.ts). */
  readonly selfHosted: SelfHostedConfig;
}

export interface SelfHostedConfig {
  readonly name: string;
  readonly compatibility_date: string;
  readonly compatibility_flags?: readonly string[];
  readonly vars: Readonly<Record<string, unknown>>;
  readonly assets?: { readonly binding?: string; readonly directory?: string };
  readonly durable_objects?: { readonly bindings: readonly unknown[] };
  readonly migrations?: readonly unknown[];
}

/** What the rest of the library asks of a Worker, whoever runs it. */
export interface WorkerProgram {
  readonly alive: boolean;
  /** What the Worker logged, one entry per `console` call. */
  readonly output: string;
  start(options?: StartOptions): Promise<void>;
  url(path: string): string;
  /** A request: to the loopback, or as it comes in from the internet to one of the Worker's own names. */
  fetch(path: string, init: RequestInit): Promise<Response>;
  /** A request over another Worker's service binding. */
  fetchBound(binding: ServiceBinding, path: string, init: RequestInit): Promise<Response>;
  /** Ends the Worker at once: every request and object in memory is gone, storage stays. */
  kill(): Promise<void>;
  restart(options?: StartOptions): Promise<void>;
  /** Calls a method the way another Worker of the account does. */
  call(target: Target, method: string, ...args: unknown[]): Promise<unknown>;
  /** Runs the cron trigger as if it came due at `at` (now by default). */
  cron(expression?: string, at?: Date): Promise<string>;
  /** Moves the Worker's clock forward (or back); an Alarm that comes due fires at once. */
  advanceClock(ms: number): Promise<void>;
  /** Runs one statement on the Worker's D1 database, past every mock. */
  sql(binding: string, query: string, ...params: unknown[]): Promise<Record<string, unknown>[]>;
  dispose(): Promise<void>;
}

/** Something of the Worker another Worker can call: a named entrypoint, or one object of a Durable Object binding. */
export type Target = { readonly entrypoint: string } | { readonly binding: string; readonly object: string };

/** How another Worker is bound to one of the service's entrypoints, as its wrangler.toml says. */
export interface ServiceBinding {
  readonly entrypoint: string;
  readonly props?: Readonly<Record<string, unknown>>;
}

export const SHIM = new URL('../shim/', import.meta.url);
/** An argument of `service.call` that the method gets as a stream, as it gets a request's body. */
export const streamed = (text: string): { readonly serviceTestStream: string } => ({ serviceTestStream: text });

const DRIVER = 'service-test-driver';
const OUTBOUND = 'service-test-outbound';
const TYPES: Readonly<Record<string, 'ESModule' | 'CompiledWasm' | 'Data' | 'Text'>> = {
  '.js': 'ESModule',
  '.mjs': 'ESModule',
  '.wasm': 'CompiledWasm',
  '.bin': 'Data',
  '.txt': 'Text',
  '.html': 'Text',
  '.sql': 'Text',
};
export const PAGE = '<!doctype html><html><head></head><body>the built page</body></html>';

export function readWranglerOptions(launch: WorkerLaunch): WranglerOptions {
  return JSON.parse(readOnce(launch.options)) as WranglerOptions;
}

const read = new Map<string, string>();
function readOnce(path: string): string {
  const text = read.get(path) ?? process.getBuiltinModule('node:fs').readFileSync(path, 'utf8');
  read.set(path, text);
  return text;
}

/** The Worker under test and the app's others beside it. */
export function launchesOf(launch: WorkerLaunch): WorkerLaunch[] {
  const others = (launch.beside ?? []).map((path) => (JSON.parse(readOnce(path)) as { worker: WorkerLaunch }).worker);
  return [launch, ...others];
}

/** The bindings a test can mock, by what they are. */
export function bindingKinds(options: WranglerOptions): Record<string, BindingKind> {
  const all = (bindings: Readonly<Record<string, unknown>>, kind: BindingKind) =>
    Object.fromEntries(Object.keys(bindings).map((name) => [name, kind]));
  return {
    ...all(options.d1Databases, 'd1'),
    ...all(options.r2Buckets, 'r2'),
    ...all(options.kvNamespaces, 'kv'),
    ...all(options.serviceBindings, 'service'),
  };
}

/** The names the bundle exports: Wrangler's esbuild ends an ES module with one export list; only licenses follow it. */
function exportsOf(source: string): string[] {
  const list = [...source.matchAll(/^export \{([^{}]*)\};?$/gmu)].at(-1)?.[1];
  if (list === undefined) throw new Error('the bundle has no export list');
  return list
    .split(',')
    .map(
      (item) =>
        item
          .trim()
          .split(/\s+as\s+/u)
          .at(-1) ?? '',
    )
    .filter((name) => name !== '');
}

/** The entrypoints another Worker can bind: every export but the default one and the Durable Objects. */
export async function entrypointsOf(launch: WorkerLaunch): Promise<string[]> {
  const objects = Object.values(readWranglerOptions(launch).durableObjects).map(({ className }) => className);
  const names = exportsOf(await readFile(join(launch.bundle, 'index.js'), 'utf8'));
  return names.filter((name) => name !== 'default' && !objects.includes(name));
}

/** The Worker's modules: the shim, the bundle as it is, and an entry that wraps each export of the bundle. */
export async function modulesOf(bundle: string, door = false) {
  const files = (await readdir(bundle)).filter((name) => extname(name) in TYPES);
  const source = await readFile(join(bundle, 'index.js'), 'utf8');
  const entry = [
    "import { ServiceTestControl, wrap } from './service-test-shim.js';",
    ...(door ? ["import { door } from './door.js';", "export { ServiceTestRelay } from './door.js';"] : []),
    "import * as service from './index.js';",
    'export { ServiceTestControl };',
    ...exportsOf(source).map((name) =>
      name === 'default'
        ? `export default ${door ? 'door' : ''}(wrap(service.default));`
        : `export const ${name} = wrap(service.${name});`,
    ),
  ].join('\n');
  return [
    { type: 'ESModule' as const, path: 'service-test-entry.js', contents: entry },
    {
      type: 'ESModule' as const,
      path: 'service-test-shim.js',
      contents: await readFile(new URL('shim.js', SHIM), 'utf8'),
    },
    ...(door
      ? [{ type: 'ESModule' as const, path: 'door.js', contents: await readFile(new URL('door.js', SHIM), 'utf8') }]
      : []),
    ...(await Promise.all(
      files.map(async (path) => ({
        type: TYPES[extname(path)] as 'ESModule',
        path,
        contents: new Uint8Array(await readFile(join(bundle, path))),
      })),
    )),
  ];
}

export interface WorkerParts {
  readonly launch: WorkerLaunch;
  readonly mocks: BindingMocks;
  /** Origins of the dependencies reached over HTTP, by variable. */
  readonly origins: Readonly<Record<string, string>>;
  /** Workers the test runs behind service bindings, for `callReal()`: the binding to its module. */
  readonly standIns: ReadonlyMap<string, string>;
  /** Mocked hosts on the internet: the address the Worker asks to the fake's. */
  readonly hosts: ReadonlyMap<string, string>;
}

/** What the shim is told: the bindings by kind, the Durable Objects' bindings and the test's time. */
export function shimSetup(launch: WorkerLaunch, options: StartOptions, clockOffsetMs: number) {
  const { durableObjects } = readWranglerOptions(launch);
  return {
    kinds: bindingKinds(readWranglerOptions(launch)),
    objects: Object.fromEntries(Object.entries(durableObjects).map(([name, { className }]) => [className, name])),
    timeScale: options.timeScale ?? 1,
    clockOffsetMs: AHEAD_MS + clockOffsetMs,
  };
}

/**
 * The variables with the declared HTTP dependencies' addresses. The Worker keeps the address wrangler.toml gives and its
 * fake answers there, which `fakes` learns; only a variable without one (a secret) gets the fake's own.
 */
export function addresses(
  vars: Readonly<Record<string, unknown>>,
  origins: WorkerParts['origins'],
  fakes: Map<string, string>,
): Record<string, unknown> {
  const reached = Object.entries(origins).map(([name, fake]) => {
    const value = vars[name];
    const address = typeof value === 'string' && URL.canParse(value) ? value : fake;
    fakes.set(new URL(address).origin, fake);
    return [name, address] as const;
  });
  return { ...vars, ...Object.fromEntries(reached) };
}

export class WorkerService implements WorkerProgram {
  readonly #parts: WorkerParts;
  readonly #launches: readonly WorkerLaunch[];
  readonly #logs: string[] = [];
  /** The fake behind each address the Worker may ask. */
  readonly #fakes: Map<string, string>;
  #options: StartOptions = {};
  #mf: Miniflare | undefined;
  #url = '';
  #clockOffsetMs = 0;
  /** The Durable Objects of each Worker the clock has moved, which a restart does not load by itself. */
  readonly #objects = new Map<string, readonly string[]>();
  #storage = '';

  constructor(parts: WorkerParts) {
    this.#parts = parts;
    this.#launches = launchesOf(parts.launch);
    this.#fakes = new Map(parts.hosts);
  }

  async start(options: StartOptions = {}): Promise<void> {
    this.#options = options;
    const fresh = this.#storage === '';
    if (fresh) this.#storage = await mkdtemp(join(tmpdir(), 'service-'));
    const mf = new Miniflare(
      convertV4MiniflareOptions({
        host: '127.0.0.1',
        port: 0,
        resourcePersistencePath: this.#storage,
        handleStructuredLogs: ({ message }) => {
          this.#logs.push(message);
        },
        workers: await this.#workers(),
      }),
    );
    this.#mf = mf;
    this.#url = (await mf.ready).origin;
    if (!fresh) return;
    for (const { name, migrations } of this.#launches)
      for (const [binding, directory] of Object.entries(migrations))
        await applyMigrations(await mf.getD1Database(binding, name), directory);
  }

  url(path: string): string {
    return URL.canParse(path) ? path : `${this.#options.host ?? this.#url}${path}`;
  }

  /** A request: to the loopback, or as it comes in from the internet to one of the Worker's own names. */
  async fetch(path: string, init: RequestInit): Promise<Response> {
    const url = this.url(path);
    if (new URL(url).origin === this.#url) return fetch(url, init);
    return (await this.#running().dispatchFetch(url, init as never)) as unknown as Response;
  }

  get alive(): boolean {
    return this.#mf !== undefined;
  }

  /** What the Worker logged, one entry per `console` call. */
  get output(): string {
    return this.#logs.join('\n');
  }

  /** Ends workerd at once: every request and object in memory is gone, storage stays. */
  async kill(): Promise<void> {
    const mf = this.#mf;
    this.#mf = undefined;
    await mf?.dispose();
  }

  async restart(options: StartOptions = this.#options): Promise<void> {
    await this.kill();
    await this.start(options);
  }

  /** Calls a method the way another Worker of the account does. */
  async call(target: Target, method: string, ...args: unknown[]): Promise<unknown> {
    const where =
      'entrypoint' in target
        ? { binding: `ENTRYPOINT_${target.entrypoint}` }
        : { binding: target.binding, object: target.object };
    return this.#drive(where, method, args);
  }

  async #drive(where: object, method: string, args: readonly unknown[]): Promise<unknown> {
    const driver = await this.#running().getWorker(DRIVER);
    const response = await driver.fetch('http://driver/', {
      method: 'POST',
      body: JSON.stringify({ ...where, method, args }),
    });
    const answer = (await response.json()) as { ok?: unknown; error?: string };
    if (answer.error !== undefined) throw new Error(answer.error);
    return answer.ok;
  }

  /** A request over another Worker's service binding. */
  async fetchBound({ entrypoint, props = {} }: ServiceBinding, path: string, init: RequestInit): Promise<Response> {
    const driver = await this.#running().getWorker(DRIVER);
    const headers = new Headers(init.headers);
    headers.set('service-test-entrypoint', entrypoint);
    headers.set('service-test-props', JSON.stringify(props));
    return (await driver.fetch(`http://service${path}`, { ...init, headers: [...headers] } as never)) as never;
  }

  /** Runs the cron trigger, as Cloudflare does at `at` (now by default). */
  async cron(expression = '* * * * *', at = new Date(Date.now() + this.#clockOffsetMs)): Promise<string> {
    const worker = await this.#running().getWorker(this.#parts.launch.name);
    return (await worker.scheduled({ cron: expression, scheduledTime: at })).outcome;
  }

  /** Moves the Worker's clock forward (or back); an Alarm that comes due fires at once. */
  async advanceClock(ms: number): Promise<void> {
    this.#clockOffsetMs += ms;
    for (const { name } of this.#launches) {
      const known = this.#objects.get(name) ?? [];
      const moved = await this.#drive({ binding: `CONTROL_${name}` }, 'moveClock', [
        AHEAD_MS + this.#clockOffsetMs,
        known,
      ]);
      this.#objects.set(name, moved as string[]);
    }
  }

  /** Runs one statement on the D1 database of whichever Worker binds it, past every mock. */
  async sql(binding: string, query: string, ...params: unknown[]): Promise<Record<string, unknown>[]> {
    const holder = this.#launches.find((launch) => binding in readWranglerOptions(launch).d1Databases);
    const database = await this.#running().getD1Database(binding, holder?.name ?? '');
    return (
      await database
        .prepare(query)
        .bind(...params)
        .all<Record<string, unknown>>()
    ).results;
  }

  async dispose(): Promise<void> {
    await this.kill();
    if (this.#storage !== '') await rm(this.#storage, { recursive: true, force: true });
  }

  #running(): Miniflare {
    if (this.#mf === undefined) throw new Error('the service is not running');
    return this.#mf;
  }

  /** One of the app's Workers. */
  async #worker(launch: WorkerLaunch): Promise<V4WorkerOptions> {
    const { mocks, standIns } = this.#parts;
    const { assets, bindings, crons: _, durableObjects, serviceBindings, ...options } = readWranglerOptions(launch);
    const modules = await modulesOf(launch.bundle);
    const web = launch.web !== undefined && existsSync(launch.web) ? launch.web : undefined;
    return {
      ...options,
      name: launch.name,
      modulesRoot: '/',
      modules: modules.map((module) => ({ ...module, path: `/${module.path}` })),
      durableObjects,
      bindings: {
        ...addresses({ ...bindings, ...launch.vars }, this.#parts.origins, this.#fakes),
        ...this.#options.env,
        __SERVICE_TEST: shimSetup(launch, this.#options, this.#clockOffsetMs),
      },
      serviceBindings: {
        // A binding no stand-in is behind leads nowhere: the shim answers its calls before they leave.
        ...Object.fromEntries(
          Object.entries(serviceBindings).map(([name, target]) => [
            name,
            standIns.has(name)
              ? { ...target, name: `stand-in-${name}` }
              : () => new Response('no such Worker', { status: 599 }) as never,
          ]),
        ),
        ...(assets?.binding === undefined || web !== undefined
          ? {}
          : { [assets.binding]: () => new Response(PAGE, { headers: { 'content-type': 'text/html' } }) as never }),
        __SERVICE_TEST_CALLS: async (request: Request) =>
          Response.json(await mocks.decide((await request.json()) as never)) as never,
      },
      ...(web === undefined ? {} : { assets: { ...assets, directory: web } }),
      // Nothing leaves the machine: an outbound call is a dependency to declare.
      outboundService: OUTBOUND,
    } as unknown as V4WorkerOptions;
  }

  async #workers(): Promise<V4WorkerOptions[]> {
    const { launch, standIns } = this.#parts;
    const { compatibilityDate } = readWranglerOptions(launch);
    const entrypoints = await entrypointsOf(launch);
    const services = await Promise.all(this.#launches.map((each) => this.#worker(each)));
    const objects = this.#launches.flatMap((each) =>
      Object.entries(readWranglerOptions(each).durableObjects).map(
        ([binding, object]) => [binding, { scriptName: each.name, ...object }] as const,
      ),
    );
    const driver = {
      name: DRIVER,
      modules: true,
      script: await readFile(new URL('driver.js', SHIM), 'utf8'),
      compatibilityDate,
      serviceBindings: Object.fromEntries([
        ...[...entrypoints, 'ServiceTestControl'].map((entrypoint) => [
          `ENTRYPOINT_${entrypoint}`,
          { name: launch.name, entrypoint },
        ]),
        ...this.#launches.map(({ name }) => [`CONTROL_${name}`, { name, entrypoint: 'ServiceTestControl' }]),
      ]),
      durableObjects: Object.fromEntries(objects),
    } as unknown as V4WorkerOptions;
    const outbound = {
      name: OUTBOUND,
      modules: true,
      script: await readFile(new URL('outbound.js', SHIM), 'utf8'),
      compatibilityDate,
      bindings: { FAKES: Object.fromEntries(this.#fakes) },
    } as unknown as V4WorkerOptions;
    const others = [...standIns].map(
      ([name, script]) =>
        ({
          name: `stand-in-${name}`,
          modules: true,
          script,
          compatibilityDate,
        }) as unknown as V4WorkerOptions,
    );
    return [...services, driver, outbound, ...others];
  }
}
