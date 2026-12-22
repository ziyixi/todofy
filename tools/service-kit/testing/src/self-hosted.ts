/**
 * The same Worker without Cloudflare: workerd, the open runtime Cloudflare runs itself, serves the same production bundle
 * by itself, with D1, R2, KV and Durable Objects on its own disk. It is a program like any other, so a test starts it,
 * kills it and starts it again on the same data. A service that passes the same tests here can move to the VPS.
 *
 * What is not the same: only mocks stand for other Workers, since there is no service binding outside Cloudflare; the test
 * calls the cron handler itself; and every call that leaves the Worker goes to the test over one WebSocket (../shim/door.js),
 * because workerd lets a Worker it reads from a wrangler.json reach public addresses only.
 */
import { spawn, type ChildProcess } from 'node:child_process';
import { once } from 'node:events';
import { existsSync, realpathSync } from 'node:fs';
import { cp, mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { createRequire } from 'node:module';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import type { Readable } from 'node:stream';
import { applyMigrations } from '../../../worker-test/worker-test.mts';
import type { StartOptions } from './process.ts';
import {
  addresses,
  modulesOf,
  PAGE,
  readWranglerOptions,
  shimSetup,
  type ServiceBinding,
  type Target,
  type WorkerParts,
  type WorkerProgram,
} from './worker.ts';

const DOOR = 'service-test-door';
const RELAY = '__SERVICE_TEST_RELAY';
/** Headers of one connection, which fetch writes itself. */
const HOP_BY_HOP = new Set(['connection', 'content-length', 'host', 'transfer-encoding']);
/** From this date on a Worker can call its own entrypoints without the flag. */
const EXPORTS_SINCE = '2025-11-17';

/** workerd's binary, the version Miniflare uses: the packages beside Miniflare's own files are its dependencies. */
function workerd(): string {
  const miniflare = new URL('../../../bazel/js-deps/node_modules/miniflare/package.json', import.meta.url);
  return (createRequire(realpathSync(miniflare))('workerd') as { default: string }).default;
}

/** A call that leaves the Worker, and what it is told; bodies are base64. */
interface Outgoing {
  readonly id: string;
  readonly method: string;
  readonly url: string;
  readonly headers: readonly [string, string][];
  readonly body: string;
}

interface Incoming {
  readonly status: number;
  readonly headers?: readonly [string, string][];
  readonly body: string;
  /** The line dropped before the answer, or in the middle of it. */
  readonly lost?: boolean;
  readonly cut?: boolean;
}

export class SelfHostedWorker implements WorkerProgram {
  readonly #parts: WorkerParts;
  readonly #fakes: Map<string, string>;
  readonly #output: string[] = [];
  #options: StartOptions = {};
  #child: ChildProcess | undefined;
  #socket: WebSocket | undefined;
  /** The calls to the internet under way, which the Worker may give up on. */
  readonly #under = new Map<string, AbortController>();
  #home = '';
  #url = '';
  #clockOffsetMs = 0;
  /** The Durable Objects the clock has moved, which a restart does not load by itself. */
  #objects: readonly string[] = [];

  constructor(parts: WorkerParts) {
    if (parts.standIns.size > 0) throw new Error('a stand-in runs only behind a service binding of Cloudflare');
    this.#parts = parts;
    this.#fakes = new Map(parts.hosts);
  }

  async start(options: StartOptions = {}): Promise<void> {
    this.#options = options;
    const fresh = this.#home === '';
    if (fresh) this.#home = await mkdtemp(join(tmpdir(), 'service-'));
    await this.#writeApp();
    await this.#spawn();
    this.#socket = await this.#connect();
    if (fresh)
      for (const [binding, directory] of Object.entries(this.#parts.launch.migrations))
        await applyMigrations(this.#database(binding), directory);
  }

  get alive(): boolean {
    return this.#child !== undefined;
  }

  get output(): string {
    return this.#output.join('');
  }

  url(path: string): string {
    return URL.canParse(path) ? path : `${this.#options.host ?? this.#url}${path}`;
  }

  fetch(path: string, init: RequestInit): Promise<Response> {
    const url = new URL(this.url(path));
    return url.origin === this.#url ? fetch(url, init) : this.#arrive({ url: url.href }, url, init);
  }

  fetchBound({ entrypoint, props = {} }: ServiceBinding, path: string, init: RequestInit): Promise<Response> {
    const url = new URL(path, 'http://service');
    return this.#arrive({ url: url.href, entrypoint, props }, url, init);
  }

  async kill(): Promise<void> {
    const child = this.#child;
    this.#child = undefined;
    // It dies first: a Worker that still ran would hear its open calls end, and note that down.
    if (child !== undefined && child.exitCode === null) {
      const ended = once(child, 'exit');
      child.kill('SIGKILL');
      await ended;
    }
    this.#socket?.close();
    for (const call of this.#under.values()) call.abort();
  }

  async restart(options: StartOptions = this.#options): Promise<void> {
    await this.kill();
    await this.start(options);
  }

  call(target: Target, method: string, ...args: unknown[]): Promise<unknown> {
    return this.#ask('call', { ...target, method, args });
  }

  async cron(expression = '* * * * *', at = new Date(Date.now() + this.#clockOffsetMs)): Promise<string> {
    return (await this.#ask('cron', { cron: expression, scheduledTime: at.getTime() })) as string;
  }

  async advanceClock(ms: number): Promise<void> {
    this.#clockOffsetMs += ms;
    const control = { entrypoint: 'ServiceTestControl' };
    this.#objects = (await this.call(control, 'moveClock', this.#clockOffsetMs, this.#objects)) as string[];
  }

  async sql(binding: string, query: string, ...params: unknown[]): Promise<Record<string, unknown>[]> {
    return (await this.#ask('sql', { binding, query, params })) as Record<string, unknown>[];
  }

  async dispose(): Promise<void> {
    await this.kill();
    if (this.#home !== '') await rm(this.#home, { recursive: true, force: true });
  }

  /** The way out of the Worker: the shim's questions about its bindings, and its calls to the internet. */
  async #connect(): Promise<WebSocket> {
    const headers = { [DOOR]: JSON.stringify({ task: 'connect' }) };
    const socket = new WebSocket(this.#url.replace('http', 'ws'), { headers } as never);
    socket.addEventListener('message', ({ data }) => {
      const call = JSON.parse(String(data)) as Outgoing;
      void this.#answer(call).then((answer) => {
        if (socket.readyState === WebSocket.OPEN) socket.send(JSON.stringify({ id: call.id, ...answer }));
      });
    });
    await once(socket, 'open');
    return socket;
  }

  async #answer(call: Outgoing): Promise<Incoming> {
    const body = Buffer.from(call.body, 'base64');
    if (call.url === 'http://test/call') {
      const decision = await this.#parts.mocks.decide(JSON.parse(body.toString()) as never);
      return { status: 200, body: Buffer.from(JSON.stringify(decision)).toString('base64') };
    }
    if (call.url === 'http://test/gone') {
      this.#under.get(body.toString())?.abort();
      return { status: 200, body: '' };
    }
    const { origin, pathname, search } = new URL(call.url);
    const fake = this.#fakes.get(origin);
    if (fake !== undefined) return this.#pass(`${fake}${pathname}${search}`, call, body);
    this.#output.push(`service test: an undeclared request to ${origin} was refused\n`);
    return { status: 599, body: Buffer.from('undeclared dependency').toString('base64') };
  }

  /** One call to a fake; a line it drops and an answer it cuts reach the Worker as that. */
  async #pass(url: string, call: Outgoing, body: Buffer<ArrayBuffer>): Promise<Incoming> {
    const headers = new Headers(call.headers.filter(([name]) => !HOP_BY_HOP.has(name)));
    const id = headers.get(DOOR) ?? call.id;
    headers.delete(DOOR);
    const { signal } = this.#begin(id);
    const init = { method: call.method, headers, redirect: 'manual', signal } as const;
    const received: Uint8Array[] = [];
    let head: Pick<Incoming, 'status' | 'headers'> | undefined;
    try {
      const response = await fetch(url, ['GET', 'HEAD'].includes(call.method) ? init : { ...init, body });
      head = { status: response.status, headers: [...response.headers] };
      for await (const chunk of response.body ?? []) received.push(chunk);
      return { ...head, body: Buffer.concat(received).toString('base64') };
    } catch {
      if (head === undefined) return { status: 599, body: '', lost: true };
      return { ...head, body: Buffer.concat(received).toString('base64'), cut: true };
    } finally {
      this.#under.delete(id);
    }
  }

  #begin(id: string): AbortController {
    const call = new AbortController();
    this.#under.set(id, call);
    return call;
  }

  /** The Worker as a directory workerd serves: its modules, its files and a wrangler.json. */
  async #writeApp(): Promise<void> {
    const { launch, origins } = this.#parts;
    const app = join(this.#home, 'app');
    await rm(app, { recursive: true, force: true });
    await mkdir(app);
    for (const { path, contents } of await modulesOf(launch.bundle, true)) await writeFile(join(app, path), contents);
    const {
      assets,
      compatibility_flags: flags = [],
      durable_objects: objects,
      migrations = [],
      ...config
    } = readWranglerOptions(launch).selfHosted;
    const web = launch.web !== undefined && existsSync(launch.web) ? launch.web : undefined;
    if (web !== undefined) await cp(resolve(web), join(app, 'web'), { recursive: true, dereference: true });
    const vars = addresses({ ...config.vars, ...launch.vars }, origins, this.#fakes);
    const setup = {
      ...shimSetup(launch, this.#options, this.#clockOffsetMs),
      ...(assets?.binding === undefined || web !== undefined ? {} : { page: { binding: assets.binding, html: PAGE } }),
    };
    const served = {
      ...config,
      main: 'service-test-entry.js',
      no_bundle: true,
      compatibility_flags:
        config.compatibility_date < EXPORTS_SINCE ? [...new Set([...flags, 'enable_ctx_exports'])] : flags,
      durable_objects: { bindings: [...(objects?.bindings ?? []), { name: RELAY, class_name: 'ServiceTestRelay' }] },
      migrations: [...migrations, { tag: 'service-test', new_sqlite_classes: ['ServiceTestRelay'] }],
      vars: { ...vars, ...this.#options.env, __SERVICE_TEST: setup },
      ...(web === undefined ? {} : { assets: { ...assets, directory: 'web' } }),
    };
    await writeFile(join(app, 'wrangler.json'), JSON.stringify(served));
  }

  async #spawn(): Promise<void> {
    const args = ['serve', '--experimental', '--control-fd', '3', '--socket-addr', 'http=127.0.0.1:0'];
    const child = spawn(workerd(), [...args, '--data-dir', join(this.#home, 'data'), 'app/wrangler.json'], {
      cwd: this.#home,
      env: { HOME: this.#home, PATH: dirname(process.execPath) },
      stdio: ['ignore', 'pipe', 'pipe', 'pipe'],
    });
    this.#child = child;
    child.once('exit', () => {
      if (this.#child === child) this.#child = undefined;
    });
    for (const stream of [child.stdout, child.stderr])
      stream?.setEncoding('utf8').on('data', (text: string) => this.#output.push(text));
    this.#url = `http://127.0.0.1:${String(await this.#port(child))}`;
  }

  /** The port workerd took, which it says on its control pipe once it serves. */
  async #port(child: ChildProcess): Promise<number> {
    let said = '';
    for await (const chunk of child.stdio[3] as Readable) {
      said += String(chunk);
      const listening = said
        .split('\n')
        .slice(0, -1)
        .map((line) => JSON.parse(line) as { event: string; port?: number })
        .find(({ event }) => event === 'listen');
      if (listening?.port !== undefined) return listening.port;
    }
    throw new Error(`workerd ended before it served: ${this.output}`);
  }

  /** A D1 database as the migrations need it. */
  #database(binding: string): Parameters<typeof applyMigrations>[0] {
    const bind =
      (query: string) =>
      (...params: unknown[]) => ({ run: () => this.sql(binding, query, ...params) });
    return { prepare: (query: string) => ({ bind: bind(query), run: bind(query)().run }) } as never;
  }

  async #ask(task: string, input: unknown): Promise<unknown> {
    const response = await fetch(this.#url, {
      method: 'POST',
      headers: { [DOOR]: JSON.stringify({ task }) },
      body: JSON.stringify(input),
    });
    const answer = (await response.json()) as { ok?: unknown; error?: string };
    if (answer.error !== undefined) throw new Error(answer.error);
    return answer.ok;
  }

  /** A request that comes in at another address than the loopback's. */
  #arrive(door: Readonly<Record<string, unknown>>, url: URL, init: RequestInit): Promise<Response> {
    const headers = new Headers(init.headers);
    headers.set(DOOR, JSON.stringify(door));
    return fetch(`${this.#url}${url.pathname}${url.search}`, { ...init, headers });
  }
}
