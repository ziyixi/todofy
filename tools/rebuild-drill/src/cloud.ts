/**
 * A Cloudflare account on this machine: every app's production bundle in one workerd (Miniflare), bound to one another
 * as their wrangler.toml files say, each with its own D1, R2 and Durable Objects in one folder. Nothing leaves it: a
 * request to a host outside that no fake answers is refused and noted. The clocks of all apps are one, and the drill
 * moves it. Built on the service tests' library (tools/service-kit/testing), without its mocks.
 */
import { readFileSync } from 'node:fs';
import { mkdir, readFile, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { setTimeout } from 'node:timers/promises';
import { createHttpClient, type HttpClient } from '@ziyixi/proto/http-client';
import type { ShapeOf } from '@ziyixi/proto/http-transcoder';
import type { DescService } from '@ziyixi/proto/protobuf';
import { convertV4MiniflareOptions, Miniflare, type V4WorkerOptions } from 'miniflare';
import { AHEAD_MS } from '../../service-kit/testing/src/time-of-day.ts';
import {
  entrypointsOf,
  launchesOf,
  modulesOf,
  PAGE,
  readWranglerOptions,
  SHIM,
  shimSetup,
  type WorkerLaunch,
} from '../../service-kit/testing/src/worker.ts';
import { applyMigrations } from '../../worker-test/worker-test.mts';
import { BACKUP_FILES, PLATFORM, rowText, type Tables } from './state.ts';

const DRIVER = 'rebuild-driver';
const OUTBOUND = 'rebuild-outbound';
const COMPATIBILITY_DATE = '2026-12-16';
/** What the Workers' own development mode takes for the owner's own machine. */
export const ORIGIN = 'http://127.0.0.1';
/** The clock moves this far at a time, so what runs once a second gets its turn. */
const PACE_MS = 1000;
/**
 * What is waited for gets this much of the machine's time once the account's is over: a step moves the clock a second and
 * may be over in a fiftieth of one, while an app that is at a step of its backup needs as long as the machine takes for it.
 */
const MACHINE_MS = 10_000;
const POLL_MS = 50;
/** How much of the log an error shows. */
const LAST_LINES = 20;
/** While nothing is waited for, it jumps this far and then gives the apps so many of their steps. */
const STRIDE_MS = 20 * 60_000;
const STEPS = 5;

/** When a trigger that runs every hour, or every so many minutes, was last due; the apps have no other kind. */
export function lastDue(cron: string, now: number): number {
  const [, step, minute] = /^(?:\*\/(\d+)|(\d+)) \* \* \* \*$/u.exec(cron) ?? [];
  if (step === undefined && minute === undefined) throw new Error(`a cron trigger the drill does not know: ${cron}`);
  const every = Number(step ?? 60) * 60_000;
  const offset = Number(minute ?? 0) * 60_000;
  return Math.floor((now - offset) / every) * every + offset;
}

export interface CloudOptions {
  /** Where the account's storage is; a folder that holds one already is that account, started again. */
  readonly folder: string;
  readonly launches: readonly WorkerLaunch[];
  /** The fake behind each origin the apps may ask. */
  readonly hosts: ReadonlyMap<string, string>;
  /** The account's time when it starts, when that is not now. */
  readonly startsAt?: number;
  /** Variables and secrets of one Worker over its launch's own. */
  readonly vars?: Readonly<Record<string, Readonly<Record<string, string>>>>;
}

/** An object of a Durable Object binding, or a named entrypoint, of one Worker. */
export type Target =
  { readonly worker: string; readonly entrypoint: string } | { readonly worker: string; readonly object: string };

export class Cloud {
  readonly folder: string;
  readonly #options: CloudOptions;
  readonly #launches: readonly WorkerLaunch[];
  readonly #logs: string[] = [];
  readonly #objects = new Map<string, readonly string[]>();
  #mf: Miniflare | undefined;
  /** How far the account is ahead of this process, whose own clock SERVICE_TEST_TIME may have moved (AHEAD_MS). */
  #clockMs = 0;
  /** The account's time up to which its cron triggers have fired. */
  #firedTo = 0;
  #origin = '';

  constructor(options: CloudOptions) {
    this.#options = options;
    this.folder = options.folder;
    this.#clockMs = options.startsAt === undefined ? 0 : options.startsAt - Date.now();
    const all = options.launches.flatMap((launch) => launchesOf(launch));
    this.#launches = [...new Map(all.map((launch) => [launch.name, launch])).values()];
  }

  get workers(): string[] {
    return this.#launches.map(({ name }) => name);
  }

  /** The address of the first Worker (Storage's), for a program on the VPS. */
  get origin(): string {
    return this.#origin;
  }

  /** What the Workers logged, one entry per `console` call. */
  get logs(): readonly string[] {
    return this.#logs;
  }

  /** The account's time. */
  get now(): number {
    return Date.now() + this.#clockMs;
  }

  async start(): Promise<void> {
    await mkdir(this.folder, { recursive: true });
    const mf = new Miniflare(
      convertV4MiniflareOptions({
        host: '127.0.0.1',
        port: 0,
        resourcePersistencePath: this.folder,
        handleStructuredLogs: ({ message }) => {
          this.#logs.push(message);
        },
        workers: [
          ...(await Promise.all(this.#launches.map((launch) => this.#worker(launch)))),
          await this.#driver(),
          await this.#outbound(),
        ],
      }),
    );
    this.#origin = (await mf.ready).origin;
    this.#mf = mf;
    await this.#migrate(mf);
    this.#firedTo = this.now;
  }

  /** Ends the account's machines; its storage stays in `folder`. */
  async stop(): Promise<void> {
    const mf = this.#mf;
    this.#mf = undefined;
    await mf?.dispose();
  }

  /** A request to a Worker, as the owner on this machine sends it. */
  async fetch(worker: string, path: string, init: RequestInit = {}): Promise<Response> {
    const target = await this.#running().getWorker(worker);
    const url = new URL(path, ORIGIN).href;
    return (await target.fetch(url, { redirect: 'manual', ...init } as never)) as unknown as Response;
  }

  /** A typed client of one of the Worker's own proto services, as its page has it. */
  client<D extends DescService>(
    worker: string,
    service: D,
    headers: Readonly<Record<string, string>> = {},
  ): HttpClient<ShapeOf<D>> {
    return createHttpClient(
      service as never,
      (call) =>
        this.fetch(worker, call.url, {
          method: call.httpMethod,
          headers: {
            'x-csrf-token': '1',
            origin: ORIGIN,
            'content-type': 'application/json',
            ...headers,
          },
          ...(call.body === undefined ? {} : { body: call.body }),
        }) as never,
    ) as unknown as HttpClient<ShapeOf<D>>;
  }

  /** Calls a method of a Worker's entrypoint, or of the object `object` of its first Durable Object class. */
  async call(target: Target, method: string, ...args: unknown[]): Promise<unknown> {
    const { worker } = target;
    const [binding] = this.#objectsOf(worker);
    const where =
      'entrypoint' in target
        ? { binding: `${worker}/${target.entrypoint}` }
        : { binding: `${worker}/${String(binding)}`, object: target.object };
    const driver = await this.#running().getWorker(DRIVER);
    const response = await driver.fetch('http://driver/', {
      method: 'POST',
      body: JSON.stringify({ ...where, method, args }),
    });
    const answer = (await response.json()) as { ok?: unknown; error?: string };
    if (answer.error !== undefined) throw new Error(`${worker} ${method}: ${answer.error}`);
    return answer.ok;
  }

  /** Runs one statement on a Worker's D1 database. */
  async sql(worker: string, query: string, ...params: unknown[]): Promise<Record<string, unknown>[]> {
    const [binding] = Object.keys(readWranglerOptions(this.#launch(worker)).d1Databases);
    const database = await this.#running().getD1Database(binding ?? '', worker);
    return (
      await database
        .prepare(query)
        .bind(...params)
        .all<Record<string, unknown>>()
    ).results;
  }

  /** Every object of a Worker's R2 bucket. */
  async files(worker: string, binding: string): Promise<{ key: string; size: number; etag: string }[]> {
    const bucket = await this.bucket(worker, binding);
    const found = [];
    for (let cursor: string | undefined, more = true; more;) {
      const page = await bucket.list(cursor === undefined ? {} : { cursor });
      found.push(...page.objects.map(({ key, size, etag }) => ({ key, size, etag })));
      more = page.truncated;
      cursor = page.truncated ? page.cursor : undefined;
    }
    return found;
  }

  /** A Worker's R2 bucket by its binding. */
  async bucket(worker: string, binding: string) {
    return this.#running().getR2Bucket(binding, worker);
  }

  /** What each Worker's D1 databases and buckets hold; its Durable Objects are read once the account has stopped. */
  async tables(worker: string): Promise<Tables> {
    const { d1Databases, r2Buckets } = readWranglerOptions(this.#launch(worker));
    const tables: Tables = new Map();
    for (const binding of Object.keys(d1Databases)) {
      const database = await this.#running().getD1Database(binding, worker);
      const names = await database
        .prepare("SELECT name FROM sqlite_schema WHERE type = 'table'")
        .all<{ name: string }>();
      for (const { name } of names.results.filter((table) => !PLATFORM.test(table.name))) {
        const { results } = await database.prepare(`SELECT * FROM "${name}"`).all<Record<string, unknown>>();
        tables.set(`${binding} ${name}`, results.map(rowText));
      }
    }
    for (const binding of Object.keys(r2Buckets)) {
      const objects = (await this.files(worker, binding)).filter(({ key }) => !BACKUP_FILES.test(key));
      tables.set(
        binding,
        objects.map(({ key, size, etag }) => rowText({ key, size, etag })),
      );
    }
    return tables;
  }

  /**
   * Fires the cron triggers that came due since the last time, each once: among them Home's round of every app's status.
   * The machine's own time counts too, or one that comes due between two steps would never fire.
   */
  async #crons(): Promise<void> {
    const from = this.#firedTo;
    const now = this.now;
    this.#firedTo = now;
    const due = this.#launches.flatMap(({ name, options }) =>
      (JSON.parse(readFileSync(options, 'utf8')) as { crons: string[] }).crons.flatMap((cron) => {
        const at = lastDue(cron, now);
        return at > from ? [{ name, cron, at }] : [];
      }),
    );
    for (const { name, cron, at } of due) {
      const { outcome } = await (
        await this.#running().getWorker(name)
      ).scheduled({ cron, scheduledTime: new Date(at) });
      if (outcome !== 'ok') this.#logs.push(JSON.stringify({ cron: name, at: new Date(at).toISOString(), outcome }));
    }
  }

  /** Moves every Worker's clock forward; an Alarm that comes due fires at once. */
  async advance(ms: number): Promise<void> {
    this.#clockMs += ms;
    await Promise.all(
      this.#launches.map(async ({ name }) => {
        const known = this.#objects.get(name) ?? [];
        const moved = await this.call(
          { worker: name, entrypoint: 'ServiceTestControl' },
          'moveClock',
          AHEAD_MS + this.#clockMs,
          known,
        );
        this.#objects.set(name, moved as string[]);
      }),
    );
    await this.#crons();
  }

  /** Lets `ms` of the account's time pass as it does: every few minutes each app gets a few seconds for its steps. */
  async pass(ms: number, beforeJump?: () => Promise<void>): Promise<void> {
    for (const end = this.now + ms; this.now < end;) {
      await beforeJump?.();
      if (this.now >= end) break;
      await this.advance(Math.min(STRIDE_MS, end - this.now));
      for (let step = 0; step < STEPS; step++) await this.advance(PACE_MS);
    }
  }

  /**
   * Lets the account's time run until `done` answers true, at most `limitMs` of it. Then only the machine's own time goes
   * on, for work a slow machine has not finished: more steps would let an app's later retry pass for its first try.
   */
  async until(what: string, done: () => boolean | Promise<boolean>, limitMs: number): Promise<void> {
    const end = this.#clockMs + limitMs;
    let patience: number | undefined;
    while (!(await done())) {
      if (this.#clockMs < end) {
        await this.advance(PACE_MS);
        continue;
      }
      patience ??= performance.now() + MACHINE_MS;
      if (performance.now() > patience)
        throw new Error(
          `${what}: not within ${String(limitMs / 60_000)} minutes of the account's time; the end of its log:\n` +
            this.#logs
              .slice(-LAST_LINES)
              .map((line) => line.slice(0, 300))
              .join('\n'),
        );
      await setTimeout(POLL_MS);
    }
  }

  #running(): Miniflare {
    if (this.#mf === undefined) throw new Error('the account is not running');
    return this.#mf;
  }

  #launch(worker: string): WorkerLaunch {
    const found = this.#launches.find(({ name }) => name === worker);
    if (found === undefined) throw new Error(`no Worker ${worker} in this account`);
    return found;
  }

  #objectsOf(worker: string): string[] {
    return Object.entries(readWranglerOptions(this.#launch(worker)).durableObjects)
      .filter(([, { scriptName }]) => scriptName === undefined)
      .map(([binding]) => binding);
  }

  /** What a release does to a new account's databases, once. */
  async #migrate(mf: Miniflare): Promise<void> {
    const done = join(this.folder, 'migrated');
    if (await readFile(done).catch(() => undefined)) return;
    for (const { name, migrations } of this.#launches)
      for (const [binding, directory] of Object.entries(migrations))
        await applyMigrations(await mf.getD1Database(binding, name), directory);
    await writeFile(done, 'yes');
  }

  async #worker(launch: WorkerLaunch): Promise<V4WorkerOptions> {
    const { assets, bindings, crons: _, serviceBindings, ...options } = readWranglerOptions(launch);
    const setup = shimSetup(launch, {}, this.#clockMs);
    const here = new Set(this.workers);
    return {
      ...options,
      name: launch.name,
      modulesRoot: '/',
      modules: (await modulesOf(launch.bundle)).map((module) => ({ ...module, path: `/${module.path}` })),
      bindings: {
        ...bindings,
        ...launch.vars,
        ...this.#options.vars?.[launch.name],
        __SERVICE_TEST: { ...setup, kinds: {} },
      },
      serviceBindings: {
        ...Object.fromEntries(
          Object.entries(serviceBindings).map(([name, target]) => [
            name,
            here.has(target.name) ? target : () => new Response('no such Worker', { status: 503 }) as never,
          ]),
        ),
        // The owner's pages are not part of the drill; their own tests open them.
        ...(assets?.binding === undefined
          ? {}
          : { [assets.binding]: () => new Response(PAGE, { headers: { 'content-type': 'text/html' } }) as never }),
      },
      outboundService: OUTBOUND,
    } as unknown as V4WorkerOptions;
  }

  async #driver(): Promise<V4WorkerOptions> {
    const services = await Promise.all(
      this.#launches.map(async (launch) =>
        [...(await entrypointsOf(launch)), 'ServiceTestControl'].map((entrypoint) => [
          `${launch.name}/${entrypoint}`,
          { name: launch.name, entrypoint },
        ]),
      ),
    );
    const objects = this.#launches.flatMap((launch) =>
      Object.entries(readWranglerOptions(launch).durableObjects)
        .filter(([, { scriptName }]) => scriptName === undefined)
        .map(([binding, object]) => [`${launch.name}/${binding}`, { ...object, scriptName: launch.name }]),
    );
    return {
      name: DRIVER,
      modules: true,
      script: await readFile(new URL('driver.js', SHIM), 'utf8'),
      compatibilityDate: COMPATIBILITY_DATE,
      serviceBindings: Object.fromEntries(services.flat()) as never,
      durableObjects: Object.fromEntries(objects) as never,
    } as unknown as V4WorkerOptions;
  }

  async #outbound(): Promise<V4WorkerOptions> {
    return {
      name: OUTBOUND,
      modules: true,
      script: await readFile(new URL('outbound.js', SHIM), 'utf8'),
      compatibilityDate: COMPATIBILITY_DATE,
      bindings: { FAKES: Object.fromEntries(this.#options.hosts) },
    } as unknown as V4WorkerOptions;
  }
}
