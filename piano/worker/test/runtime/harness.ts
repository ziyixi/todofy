/**
 * The Worker "piano" in workerd: its real SQLite PianoState and bucket, stand-ins of the page's files (as the assets
 * answer them, with the page itself for a path they do not have) and of Storage's BackupObjects, and a caller of its Ops
 * entrypoint and of test-worker.ts. The owner is signed in by the dev bypass. Every piece is invented; no network.
 */
import { createHash } from 'node:crypto';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { FAKE_BACKUP_OBJECTS_SCRIPT, type FakeState } from '@ziyixi/backup-copy/testing';
import { BackupService } from '@ziyixi/proto/common/backup/v1/backup_service_pb';
import { createHttpClient, type HttpClient } from '@ziyixi/proto/http-client';
import type { ShapeOf } from '@ziyixi/proto/http-transcoder';
import { PianoUiService } from '@ziyixi/proto/piano/ui/v1/piano_ui_service_pb';
import { Piece_Kind as Kind, type Piece } from '@ziyixi/proto/piano/ui/v1/score_pb';
import { build } from 'esbuild';
import { convertV4MiniflareOptions, Miniflare, type V4WorkerOptions } from 'miniflare';
import * as shared from '../../../../tools/worker-test/worker-test.mts';

export const { reasonOf } = shared;
const { COMPATIBILITY_DATE } = shared;
const HERE = 'http://127.0.0.1';
const bundled = shared.workerBundler(build, path.resolve(import.meta.dirname, '../..'));

/** The page's files by path; what the assets answer for any other path is the first. */
export const PAGE = '<!doctype html><title>An invented page</title>';
const ASSETS: Record<string, readonly [type: string, body: string]> = {
  '/': ['text/html; charset=utf-8', PAGE],
  '/sw.js': ['text/javascript', 'self.skipWaiting()'],
  '/manifest.webmanifest': ['application/manifest+json', '{"name":"piano"}'],
  '/icons/180.png': ['image/png', 'a picture'],
  '/assets/index-abc123.js': ['text/javascript', 'export {}'],
};

const CALLER = `export default { async fetch(request, env) {
  const { op, args } = await request.json()
  const state = env.PIANO.get(env.PIANO.idFromName('piano-v1'))
  try { return Response.json({ ok: (op === 'status' ? await env.OPS.status() : await state[op](...args)) ?? null }) }
  catch (error) { return Response.json({ error: String(error) }) }
} }`;

const asset = `const files = ${JSON.stringify(ASSETS)}
  export default { fetch(request) {
    const [type, body] = files[new URL(request.url).pathname] ?? files['/']
    return new Response(body, { headers: { 'content-type': type } })
  } }`;

async function workers(): Promise<V4WorkerOptions[]> {
  const helper = (name: string, script: string, more: Partial<V4WorkerOptions> = {}) =>
    ({ name, script, modules: true, compatibilityDate: COMPATIBILITY_DATE, ...more }) as V4WorkerOptions;
  const copies = { name: 'storage', entrypoint: 'BackupObjects', props: { app: 'piano', namespace: 'piano-copies' } };
  return [
    helper('piano', await bundled('test/runtime/test-worker.ts'), {
      durableObjects: { PIANO: { className: 'PianoState', useSQLite: true } },
      r2Buckets: { BACKUPS: 'piano-backups' },
      serviceBindings: { ASSETS: 'assets', BACKUP_COPIES: copies },
      bindings: { BUILD_SHA: 'test', DEV_AUTH_BYPASS: 'true', PUBLIC_HOST: 'piano.example.com' },
      outboundService: () => new Response(null, { status: 599 }),
    }),
    helper('assets', asset),
    helper('storage', FAKE_BACKUP_OBJECTS_SCRIPT),
    helper('caller', CALLER, {
      serviceBindings: { OPS: { name: 'piano', entrypoint: 'Ops' } },
      durableObjects: { PIANO: { className: 'PianoState', scriptName: 'piano', useSQLite: true } },
    }),
  ];
}

export interface OpsStatus {
  readonly signals: readonly { readonly code: string }[];
  readonly counters: Readonly<Record<string, number>>;
}

export class Piano {
  readonly logs: readonly string[];
  readonly api: HttpClient<ShapeOf<typeof PianoUiService>>;
  readonly backups: HttpClient<ShapeOf<typeof BackupService>>;
  private readonly mf: Miniflare;
  private readonly call: (op: string, args: unknown[]) => Promise<unknown>;

  constructor(mf: Miniflare, logs: readonly string[]) {
    this.mf = mf;
    this.logs = logs;
    this.call = shared.probeCaller(mf, 'caller');
    const send = (request: { url: string; httpMethod: string; body?: string | undefined }) =>
      this.fetch(request.url, { method: request.httpMethod, body: request.body ?? null });
    this.api = createHttpClient(PianoUiService, send);
    this.backups = createHttpClient(BackupService, send);
  }

  /** A request as the owner's page sends it. */
  fetch(url: string, { headers = {}, ...init }: Omit<RequestInit, 'headers'> & { headers?: object } = {}) {
    const own = (init.method ?? 'GET') === 'GET' ? {} : shared.ownerMutationHeaders(HERE);
    const request = { ...init, headers: { ...own, ...headers } };
    return shared.readAtOnce(this.mf.dispatchFetch(HERE + url, request as never));
  }

  async backUp(): Promise<void> {
    await this.call('startBackup', []);
    await until('the copy', async () => {
      const { lastBackup } = await this.backups.getBackupStatus({ name: 'backupStatus' });
      return lastBackup !== '' && (await this.copied()).includes(`${lastBackup}manifest.json`);
    });
  }

  retryDelay = () => this.call('retryDelay', []);
  loseEverything = () => this.call('loseEverything', []);
  pass = (days: number) => this.call('pass', [days]);
  status = async () => (await this.call('status', [])) as OpsStatus;

  /** What the second copy holds. */
  async copied(): Promise<string[]> {
    const answer = await (await this.mf.getWorker('storage')).fetch('http://storage/state');
    return ((await answer.json()) as FakeState).objects.map(({ key }) => key);
  }

  async bucket(prefix = ''): Promise<string[]> {
    const { objects } = await (await this.mf.getR2Bucket('BACKUPS', 'piano')).list({ prefix });
    return objects.map(({ key }) => key);
  }

  async emptyBucket(): Promise<void> {
    await (await this.mf.getR2Bucket('BACKUPS', 'piano')).delete(await this.bucket());
  }

  /** The reason a call is refused with. */
  refusal = async (call: Promise<unknown>) => shared.reasonOf(await shared.rejection(call));
}

export async function until(what: string, done: () => Promise<boolean>): Promise<void> {
  for (const end = Date.now() + 40_000; !(await done()); await new Promise((next) => setTimeout(next, 100)))
    if (Date.now() > end) throw new Error(`${what}: not in time`);
}

/** Runs `test` against a new Worker, whose shelf answers: it has looked for a backup of itself and found none. */
export async function withPiano(test: (piano: Piano) => Promise<void>): Promise<void> {
  const place = await mkdtemp(path.join(tmpdir(), 'piano-'));
  const { logs, handleStructuredLogs } = shared.logCapture();
  const options = { handleStructuredLogs, resourcePersistencePath: place, port: 0, workers: await workers() };
  const mf = new Miniflare(convertV4MiniflareOptions(options));
  try {
    const piano = new Piano(mf, logs);
    await until('the shelf', async () => (await piano.fetch('/api/v1/shelf')).ok);
    await test(piano);
  } finally {
    await mf.dispose();
    await rm(place, { recursive: true, force: true });
  }
}

export const digest = (bytes: Uint8Array | string): string => createHash('sha256').update(bytes).digest('hex');

/** Sends one part as the page does, or with other headers. */
export function put(piano: Piano, id: string, part: number, body: Uint8Array | string, headers: object = {}) {
  const own = { 'content-type': 'application/octet-stream', 'x-part-sha256': digest(body) };
  return piano.fetch(`/upload/${id}/${String(part)}`, {
    method: 'PUT',
    headers: { ...own, ...headers },
    body: body as never,
  });
}

/** Puts an invented score of small pictures on the shelf, as the page does. */
export async function addPiece(piano: Piano, id: string, pictures: readonly string[] = ['one', 'two']): Promise<Piece> {
  const piece = { title: 'An Invented Minuet', kind: Kind.PICTURES, fileSizes: pictures.map(({ length }) => length) };
  await piano.api.createPiece({ pieceId: id, piece });
  const sent = await put(piano, id, 0, pictures.join(''));
  if (!sent.ok) throw new Error(`upload: ${String(sent.status)}`);
  return piano.api.finishUpload({ name: `pieces/${id}` });
}
