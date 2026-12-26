/**
 * The Worker "api" in workerd: its real SQLite ApiState and bucket, stand-ins of the page's files and of Storage's
 * BackupObjects, and in the place of Watch, Links and Piano one invented app that says which request it got, or answers as the
 * test wants. The owner is signed in by the dev bypass; a program has a key as in production. No network.
 */
import { mkdtemp, rm } from 'node:fs/promises';
import { request as httpRequest } from 'node:http';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { FAKE_BACKUP_OBJECTS_SCRIPT } from '@ziyixi/backup-copy/testing';
import { ApiUiService } from '@ziyixi/proto/api/ui/v1/api_ui_service_pb';
import type { Program } from '@ziyixi/proto/api/ui/v1/program_pb';
import { BackupService } from '@ziyixi/proto/common/backup/v1/backup_service_pb';
import { createHttpClient, type HttpClient } from '@ziyixi/proto/http-client';
import type { ShapeOf } from '@ziyixi/proto/http-transcoder';
import { build } from 'esbuild';
import { convertV4MiniflareOptions, Miniflare, type V4WorkerOptions } from 'miniflare';
import * as shared from '../../../../tools/worker-test/worker-test.mts';

export const { reasonOf } = shared;
const { COMPATIBILITY_DATE } = shared;
const HERE = 'http://127.0.0.1';
const bundled = shared.workerBundler(build, path.resolve(import.meta.dirname, '../..'));

const CALLER = `export default { async fetch(request, env) {
  const { op, args } = await request.json()
  const state = env.API_STATE.get(env.API_STATE.idFromName('api-v1'))
  try { return Response.json({ ok: (op === 'status' ? await env.OPS.status() : await state[op](...args)) ?? null }) }
  catch (error) { return Response.json({ error: String(error) }) }
} }`;

/** The app: what it is asked, it says; \`?answer=\` in the address picks another answer. */
const APP = `import { WorkerEntrypoint } from 'cloudflare:workers'
let calls = 0
export class App extends WorkerEntrypoint {
  async fetch(request) {
    calls += 1
    const { pathname, searchParams } = new URL(request.url)
    const wanted = searchParams.get('filter') ?? ''
    if (wanted === 'large') return Response.json({ value: 'x'.repeat(256 * 1024) })
    if (wanted === 'broken') return new Response('oh no', { status: 500 })
    if (wanted === 'busy') return Response.json({ code: 8 }, { status: 429, headers: { 'retry-after': '7' } })
    if (wanted === 'breaks') return new Response(new ReadableStream({ pull: () => { throw new Error('an invented end') } }))
    if (wanted === 'throws') throw new Error('an invented failure')
    if (pathname.startsWith('/files/')) return new Response('an invented file', { headers: {
      'content-type': pathname.endsWith('text') ? 'text/plain' : 'application/pdf',
      'content-disposition': 'attachment; filename="a.pdf"',
    } })
    return Response.json({
      calls, access: this.ctx.props.access, verb: request.method, path: pathname, query: Object.fromEntries(searchParams),
      body: await request.text(), headers: Object.fromEntries(request.headers),
    }, { status: wanted === 'refused' ? 409 : 200, headers: { etag: '"one"', 'set-cookie': 'a=b' } })
  }
}
export default { fetch: () => new Response() }`;

async function workers(): Promise<V4WorkerOptions[]> {
  const helper = (name: string, script: string, more: Partial<V4WorkerOptions> = {}) =>
    ({ name, script, modules: true, compatibilityDate: COMPATIBILITY_DATE, ...more }) as V4WorkerOptions;
  const copies = { name: 'storage', entrypoint: 'BackupObjects', props: { app: 'api', namespace: 'api-copies' } };
  const app = { name: 'app', entrypoint: 'App', props: { access: 'read-write' } };
  return [
    helper('api', await bundled('test/runtime/test-worker.ts'), {
      durableObjects: { API_STATE: { className: 'ApiState', useSQLite: true } },
      r2Buckets: { BACKUPS: 'api-backups' },
      serviceBindings: {
        ASSETS: 'assets',
        BACKUP_COPIES: copies,
        PROGRAMS_LINKS: app,
        PROGRAMS_PIANO: app,
        PROGRAMS_WATCH: app,
      },
      bindings: { BUILD_SHA: 'test', DEV_AUTH_BYPASS: 'true', PUBLIC_HOST: 'api.example.com' },
      outboundService: () => new Response(null, { status: 599 }),
    }),
    helper('assets', `export default { fetch: () => new Response('<!doctype html><title>An invented page</title>') }`),
    helper('app', APP),
    helper('storage', FAKE_BACKUP_OBJECTS_SCRIPT),
    helper('caller', CALLER, {
      serviceBindings: { OPS: { name: 'api', entrypoint: 'Ops' } },
      durableObjects: { API_STATE: { className: 'ApiState', scriptName: 'api', useSQLite: true } },
    }),
  ];
}

/** What the invented app says it was asked. */
export interface Asked {
  readonly calls: number;
  readonly access: string;
  readonly verb: string;
  readonly path: string;
  readonly query: Readonly<Record<string, string>>;
  readonly body: string;
  readonly headers: Readonly<Record<string, string>>;
}

interface Granted {
  readonly readApps?: string[];
  readonly changeApps?: string[];
  readonly methods?: string[];
}

export class Entry {
  readonly logs: readonly string[];
  readonly api: HttpClient<ShapeOf<typeof ApiUiService>>;
  readonly backups: HttpClient<ShapeOf<typeof BackupService>>;
  private readonly mf: Miniflare;
  private readonly tell: (op: string, args: unknown[]) => Promise<unknown>;

  constructor(mf: Miniflare, logs: readonly string[]) {
    this.mf = mf;
    this.logs = logs;
    this.tell = shared.probeCaller(mf, 'caller');
    const send = (request: { url: string; httpMethod: string; body?: string | undefined }) =>
      this.fetch(request.url, {
        method: request.httpMethod,
        body: request.body ?? null,
        headers: request.httpMethod === 'GET' ? {} : shared.ownerMutationHeaders(HERE),
      });
    this.api = createHttpClient(ApiUiService, send);
    this.backups = createHttpClient(BackupService, send);
  }

  fetch(url: string, init: Omit<RequestInit, 'headers'> & { headers?: object } = {}): Promise<Response> {
    return shared.readAtOnce(this.mf.dispatchFetch(HERE + url, init as never));
  }

  /** A program's call; `number` is its Idempotency-Key. */
  call(key: string, url: string, { verb = 'GET', number, body }: CallOptions = {}): Promise<Response> {
    return this.fetch(url, {
      method: verb,
      headers: {
        authorization: `Bearer ${key}`,
        ...(number === undefined ? {} : { 'idempotency-key': number }),
        ...(body === undefined ? {} : { 'content-type': 'application/json' }),
      },
      ...(body === undefined ? {} : { body: JSON.stringify(body) }),
    });
  }

  /** A program's call that sends a file, named by the SHA-256 it is told. */
  send(key: string, url: string, number: string, content: string, sha256?: string): Promise<Response> {
    const headers = {
      authorization: `Bearer ${key}`,
      'idempotency-key': number,
      ...(sha256 === undefined ? {} : { 'x-part-sha256': sha256 }),
    };
    return this.fetch(url, { method: 'PUT', headers, body: content });
  }

  /** The status of a call that says how long its file is and then sends none of it, as one refused unread gets it. */
  async announce(key: string, url: string, sha256: string, bytes: number): Promise<number | undefined> {
    const headers = { authorization: `Bearer ${key}`, 'x-part-sha256': sha256, 'content-length': bytes };
    const at = new URL(url, String(await this.mf.ready)).href;
    return new Promise((resolve, reject) => {
      const sent = httpRequest(at, { method: 'PUT', headers }, (answer) => {
        resolve(answer.statusCode);
        sent.destroy();
      });
      sent.on('error', reject).flushHeaders();
    });
  }

  /** A new program that may do this. */
  program = (grant: Granted, title = 'An invented program'): Promise<Program> =>
    this.api.createProgram({ program: { title, grant }, requestId: crypto.randomUUID() });

  probeAdmission = () => this.tell('probeAdmission', []);
  startBackup = () => this.tell('startBackup', []);
  loseEverything = () => this.tell('loseEverything', []);
  busy = (calls: number) => this.tell('busy', [calls]);
  pass = (hours: number) => this.tell('pass', [hours]);
  rows = async () => (await this.tell('rows', [])) as Record<string, number>;
  status = async () => (await this.tell('status', [])) as { readonly counters: Readonly<Record<string, number>> };

  /** The reason a call of the page is refused with. */
  refusal = async (call: Promise<unknown>) => shared.reasonOf(await shared.rejection(call));
}

interface CallOptions {
  readonly verb?: string;
  readonly number?: string;
  readonly body?: unknown;
}

/** The status and the reason of a refusal, or what the app was asked. */
export const reason = async (answer: Response) => [answer.status, reasonOf(await answer.json())];
export const asked = (answer: Response): Promise<Asked> => answer.json<Asked>();

export async function until(what: string, done: () => boolean | Promise<boolean>): Promise<void> {
  for (const end = Date.now() + 20_000; !(await done()); await new Promise((next) => setTimeout(next, 50)))
    if (Date.now() > end) throw new Error(`${what}: not in time`);
}

/** Runs `test` against a new Worker that answers: it has looked for a backup of itself and found none. */
export async function withEntry(test: (entry: Entry) => Promise<void>): Promise<void> {
  const place = await mkdtemp(path.join(tmpdir(), 'api-'));
  const { logs, handleStructuredLogs } = shared.logCapture();
  const options = { handleStructuredLogs, resourcePersistencePath: place, port: 0, workers: await workers() };
  const mf = new Miniflare(convertV4MiniflareOptions(options));
  try {
    const entry = new Entry(mf, logs);
    await until('the entry', async () => (await entry.fetch('/api/v1/programs')).ok);
    await test(entry);
  } finally {
    await mf.dispose();
    await rm(place, { recursive: true, force: true });
  }
}
