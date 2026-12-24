/**
 * workerd harness: bundles test-worker.ts with esbuild and runs it in Miniflare as the Worker "books" with a real SQLite
 * BooksState, its two buckets and a fake of Storage's BackupObjects, next to "probe", which calls the Ops entrypoint as
 * Home does, BooksApi as the assistant's tools do, and test-worker.ts's calls. The owner is signed in over loopback http by the dev bypass; the converter has
 * its token. Every book is invented, and so is what answers for the web.
 */
import { createHash } from 'node:crypto';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { FAKE_BACKUP_OBJECTS_SCRIPT, type FakeState } from '@ziyixi/backup-copy/testing';
import { BooksConvertService } from '@ziyixi/proto/books/convert/v1/books_convert_service_pb';
import { BooksUiService } from '@ziyixi/proto/books/ui/v1/books_ui_service_pb';
import type { Book } from '@ziyixi/proto/books/ui/v1/library_pb';
import { BackupService } from '@ziyixi/proto/common/backup/v1/backup_service_pb';
import { createHttpClient, type HttpCall, type HttpClient } from '@ziyixi/proto/http-client';
import type { ShapeOf } from '@ziyixi/proto/http-transcoder';
import { build } from 'esbuild';
import { convertV4MiniflareOptions, Miniflare } from 'miniflare';
import {
  COMPATIBILITY_DATE,
  logCapture,
  ownerMutationHeaders,
  probeCaller,
  readAtOnce,
  workerBundler,
} from '../../../../tools/worker-test/worker-test.mts';

export { reasonOf, rejection } from '../../../../tools/worker-test/worker-test.mts';

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '../..');
const ORIGIN = 'http://127.0.0.1';
const TOKEN = 'a-synthetic-token-of-the-converter';
const workerBundle = workerBundler(build, ROOT);
export const sha256 = (bytes: Uint8Array | string): string => createHash('sha256').update(bytes).digest('hex');

export interface Harness {
  readonly logs: string[];
  readonly api: HttpClient<ShapeOf<typeof BooksUiService>>;
  readonly backupApi: HttpClient<ShapeOf<typeof BackupService>>;
  readonly converter: HttpClient<ShapeOf<typeof BooksConvertService>>;
  /** The owner API as the assistant's tools reach it. */
  readonly assistant: HttpClient<ShapeOf<typeof BooksUiService>>;
  /** A request as the owner's page sends one. */
  fetch(path: string, init?: RequestInit): Promise<Response>;
  /** A request as the converter sends one; `token` for another's. */
  machine(path: string, init?: RequestInit, token?: string): Promise<Response>;
  /** Let the local probe finish receiving a picture before the converter route can answer. */
  completePicture(path: string, lease: string, body: Uint8Array): Promise<Response>;
  opsStatus(): Promise<{ readonly signals: readonly { readonly code: string }[]; counters: Record<string, number> }>;
  /** test-worker.ts's calls. */
  state(call: 'startBackup' | 'loseEverything' | 'shift', ...args: unknown[]): Promise<void>;
  copies(): Promise<FakeState>;
  keys(bucket: 'FILES' | 'BACKUPS', prefix?: string): Promise<string[]>;
  empty(bucket: 'FILES' | 'BACKUPS'): Promise<void>;
  dispose(): Promise<void>;
}

/** `site` answers for the web: undefined for an address it does not have. `router` answers for the Model Router. */
export async function startHarness(
  site: (url: string) => Response | undefined = () => undefined,
  router: (request: Request) => Promise<Response> = () => Promise.resolve(new Response(null, { status: 503 })),
): Promise<Harness> {
  const temp = await mkdtemp(join(tmpdir(), 'books-runtime-'));
  const { logs, handleStructuredLogs } = logCapture();
  const mf = new Miniflare(
    convertV4MiniflareOptions({
      handleStructuredLogs,
      host: '127.0.0.1',
      port: 0,
      resourcePersistencePath: temp,
      workers: [
        {
          name: 'books',
          modules: true,
          script: await workerBundle('test/runtime/test-worker.ts'),
          compatibilityDate: COMPATIBILITY_DATE,
          durableObjects: { BOOKS: { className: 'BooksState', useSQLite: true } },
          r2Buckets: { FILES: 'books-files', BACKUPS: 'books-backups' },
          serviceBindings: {
            BACKUP_COPIES: {
              name: 'storage',
              entrypoint: 'BackupObjects',
              props: { app: 'books', namespace: 'books-copies' },
            },
            MODEL_ROUTER: router,
          },
          bindings: {
            PUBLIC_HOST: 'books.example.com',
            ACCESS_ISSUER: 'https://synthetic.cloudflareaccess.com',
            ACCESS_AUDIENCE: 'b'.repeat(64),
            ACCESS_OWNER: 'owner@example.com',
            BUILD_SHA: 'test',
            DEV_AUTH_BYPASS: 'true',
            CONVERT_TOKEN_SHA256: sha256(TOKEN),
          },
          outboundService: ({ url }: { readonly url: string }) =>
            (site(url) ?? new Response('no network in tests', { status: 599 })) as never,
        },
        {
          name: 'probe',
          modules: true,
          compatibilityDate: COMPATIBILITY_DATE,
          serviceBindings: {
            SITE: 'books',
            OPS: { name: 'books', entrypoint: 'Ops' },
            API: { name: 'books', entrypoint: 'BooksApi', props: { access: 'read' } },
          },
          durableObjects: { BOOKS: { className: 'BooksState', scriptName: 'books', useSQLite: true } },
          script: `export default { async fetch(request, env) {
            if (new URL(request.url).pathname.startsWith('/api/convert/v1/')) {
              const body = await request.arrayBuffer()
              const headers = new Headers(request.headers)
              headers.delete('transfer-encoding')
              headers.set('content-length', String(body.byteLength))
              return env.SITE.fetch(request.url, { method: request.method, headers, body })
            }
            const { op, args } = await request.json()
            if (op === 'api') {
              const answer = await env.API.fetch(new Request('https://books.internal' + args[0], args[1]))
              return Response.json({ ok: { status: answer.status, body: await answer.text() } })
            }
            const target = op === 'status' ? env.OPS : env.BOOKS.get(env.BOOKS.idFromName('books-v1'))
            try { return Response.json({ ok: (await target[op](...args)) ?? null }) }
            catch (error) { return Response.json({ error: error instanceof Error ? error.message : 'not_an_error' }) }
          } }`,
        },
        { name: 'storage', modules: true, compatibilityDate: COMPATIBILITY_DATE, script: FAKE_BACKUP_OBJECTS_SCRIPT },
      ],
    }),
  );
  await mf.ready;
  const probe = probeCaller(mf, 'probe');
  const dispatch = (path: string, init: RequestInit, headers: Record<string, string>) =>
    readAtOnce(
      mf.dispatchFetch(`${ORIGIN}${path}`, {
        ...init,
        headers: { ...headers, ...(init.headers as Record<string, string> | undefined) },
      } as never),
    );
  const fetch: Harness['fetch'] = (path, init = {}) =>
    dispatch(path, init, (init.method ?? 'GET') === 'GET' ? {} : ownerMutationHeaders(ORIGIN));
  const machine: Harness['machine'] = (path, init = {}, token = TOKEN) =>
    dispatch(path, init, { authorization: `Bearer ${token}` });
  const sender = (send: Harness['fetch']) => (call: HttpCall) =>
    send(call.url, {
      method: call.httpMethod,
      ...(call.body === undefined ? {} : { headers: { 'content-type': 'application/json' }, body: call.body }),
    });
  const keys: Harness['keys'] = async (name, prefix = '') =>
    (await (await mf.getR2Bucket(name, 'books')).list({ prefix })).objects.map(({ key }) => key);
  return {
    logs,
    api: createHttpClient(BooksUiService, sender(fetch)),
    backupApi: createHttpClient(BackupService, sender(fetch)),
    converter: createHttpClient(
      BooksConvertService,
      sender((path, init) => machine(path, init)),
    ),
    assistant: createHttpClient(BooksUiService, async ({ url, httpMethod, body }) => {
      const answer = await probe('api', [url, { method: httpMethod, ...(body === undefined ? {} : { body }) }]);
      const { status, body: text } = answer as { status: number; body: string };
      return new Response(text, { status, headers: { 'content-type': 'application/json' } });
    }),
    fetch,
    machine,
    async completePicture(path, lease, body) {
      const caller = await mf.getWorker('probe');
      return readAtOnce(
        caller.fetch(`${ORIGIN}${path}`, {
          method: 'POST',
          headers: { authorization: `Bearer ${TOKEN}`, 'x-lease': lease, 'content-type': 'image/jpeg' },
          body,
        }),
      );
    },
    opsStatus: async () => (await probe('status', [])) as Awaited<ReturnType<Harness['opsStatus']>>,
    state: async (call, ...args) => {
      await probe(call, args);
    },
    copies: async () =>
      (await (await (await mf.getWorker('storage')).fetch('http://storage/state')).json()) as FakeState,
    keys,
    empty: async (name) => {
      await (await mf.getR2Bucket(name, 'books')).delete(await keys(name));
    },
    async dispose() {
      await mf.dispose();
      await rm(temp, { recursive: true, force: true });
    },
  };
}

export async function until(what: string, done: () => Promise<boolean>): Promise<void> {
  const end = Date.now() + 40_000;
  while (!(await done())) {
    if (Date.now() > end) throw new Error(`not in time: ${what}`);
    await new Promise((resolve) => setTimeout(resolve, 100));
  }
}

/** The shelf answers: a new object first looks for a backup of itself. */
export async function ready(h: Harness): Promise<void> {
  await until('the shelf', async () => (await h.fetch('/api/v1/shelf')).status === 200);
}

const PDF = new TextEncoder().encode('%PDF-1.7 an invented file');

/** Sends a file to the shelf as the page does, all but the last call. */
export async function sendBook(h: Harness, id: string, title = 'An Invented Book'): Promise<void> {
  await h.api.createBook({ bookId: id, book: { title, sizeBytes: PDF.length } });
  const sent = await h.fetch(`/upload/${id}/0`, {
    method: 'PUT',
    headers: { 'content-type': 'application/octet-stream', 'x-part-sha256': sha256(PDF) },
    body: PDF,
  });
  if (sent.status !== 200) throw new Error(`upload: ${String(sent.status)} ${await sent.text()}`);
}

/** Puts a file on the shelf as the page does. */
export async function addBook(h: Harness, id: string, title?: string): Promise<Book> {
  await sendBook(h, id, title);
  return h.api.finishUpload({ name: `books/${id}` });
}

/** The paragraphs of an invented book, as the converter writes them for the search. */
export const FOUND = [
  [0, 'b1', 1, 'The first paragraph of an invented book.'],
  [0, 'b2', 1, 'A second one speaks of Threads and of warps.'],
  [1, 'b3', 2, '第三段说的是线程，和图里画的一样。'],
] as const;
export const LETTERS = FOUND.reduce((sum, row) => sum + row[3].length, 0);

/** Converts the book that waits longest as the converter does, some of its files being `others`; its ID. */
export async function convertNext(
  h: Harness,
  title = 'The Title in the File',
  others: Readonly<Record<string, string>> = {},
): Promise<string> {
  const { bookId, lease, partCount } = await h.converter.claimBook({});
  if (bookId === '') return '';
  const headers = { 'x-lease': lease };
  for (let part = 0; part < partCount; part += 1)
    await (await h.machine(`/api/convert/v1/books/${bookId}/parts/${String(part)}`, { headers })).arrayBuffer();
  const files: Record<string, string> = {
    'c000.json': '["<p id=\\"b1\\">…</p>"]',
    'find.json': JSON.stringify(FOUND),
    'cover.webp': 'a picture',
    'book.json': '{"v":1}',
    ...others,
  };
  for (const [path, body] of Object.entries(files)) {
    const sent = await h.machine(`/api/convert/v1/books/${bookId}/files/${path}`, {
      method: 'PUT',
      headers: { ...headers, 'x-part-sha256': sha256(body) },
      body,
    });
    if (sent.status !== 200) throw new Error(`file ${path}: ${String(sent.status)} ${await sent.text()}`);
  }
  await h.converter.finishBook({
    lease,
    title,
    author: 'Nobody',
    languageCode: 'en',
    pageCount: 2,
    letterCount: LETTERS,
    coverWidth: 480,
    coverHeight: 640,
    fileCount: Object.keys(files).length,
  });
  return bookId;
}
