/**
 * workerd harness: bundles test-worker.ts with esbuild and runs it in Miniflare as the Worker "traces" with a real
 * SQLite TracesState, its bucket and a fake of Storage's BackupObjects, next to "probe", which calls the named
 * entrypoints over service bindings as Home does. Every span is invented, and there is no network.
 */
import { createHash } from 'node:crypto';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { gzipSync } from 'node:zlib';
import { FAKE_BACKUP_OBJECTS_SCRIPT, type FakeState } from '@ziyixi/backup-copy/testing';
import type * as wire from '@ziyixi/proto/traces/query/v1/traces_query_service_wire';
import { build } from 'esbuild';
import { convertV4MiniflareOptions, Miniflare } from 'miniflare';
import {
  COMPATIBILITY_DATE,
  logCapture,
  probeCaller,
  workerBundler,
} from '../../../../tools/worker-test/worker-test.mts';

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '../..');
const workerBundle = workerBundler(build, ROOT);
const TOKEN = 'a-synthetic-token-of-the-exporters';
/** The token of the key being replaced, which an exporter may still hold. */
export const PREVIOUS_TOKEN = 'a-synthetic-token-before-that-one';
const digest = (token: string) => createHash('sha256').update(token).digest('hex');

export interface SendOptions {
  readonly token?: string;
  readonly type?: string;
  readonly gzip?: boolean;
}

export interface Harness {
  readonly logs: string[];
  /** Sends an export as an exporter does; answers the HTTP status. */
  send(body: unknown, options?: SendOptions): Promise<number>;
  get(path: string): Promise<number>;
  listDays(): Promise<wire.ListDaysResponse>;
  listRequests(input: wire.ListRequestsRequest): Promise<wire.ListRequestsResponse>;
  summarizeRequests(input: wire.SummarizeRequestsRequest): Promise<wire.SummarizeRequestsResponse>;
  getWork(input: wire.GetWorkRequest): Promise<wire.GetWorkResponse>;
  opsStatus(): Promise<{ readonly signals: readonly { readonly code: string }[]; counters: Record<string, number> }>;
  /** test-worker.ts's calls. */
  at(time: string): Promise<void>;
  settle(): Promise<number>;
  loseEverything(): Promise<void>;
  /** The bucket's keys, and what deletes or empties it. */
  keys(prefix?: string): Promise<string[]>;
  remove(prefix: string): Promise<void>;
  copies(): Promise<FakeState>;
  dispose(): Promise<void>;
}

export async function startHarness(): Promise<Harness> {
  const temp = await mkdtemp(join(tmpdir(), 'traces-runtime-'));
  const { logs, handleStructuredLogs } = logCapture();
  const mf = new Miniflare(
    convertV4MiniflareOptions({
      handleStructuredLogs,
      host: '127.0.0.1',
      port: 0,
      resourcePersistencePath: temp,
      workers: [
        {
          name: 'traces',
          modules: true,
          script: await workerBundle('test/runtime/test-worker.ts'),
          compatibilityDate: COMPATIBILITY_DATE,
          durableObjects: { TRACES: { className: 'TracesState', useSQLite: true } },
          r2Buckets: { BACKUPS: 'traces-backups' },
          serviceBindings: {
            BACKUP_COPIES: {
              name: 'storage',
              entrypoint: 'BackupObjects',
              props: { app: 'traces', namespace: 'traces-copies' },
            },
          },
          bindings: {
            PUBLIC_HOST: 'traces.example.com',
            BUILD_SHA: 'test',
            INGEST_TOKEN_SHA256: digest(TOKEN),
            INGEST_TOKEN_SHA256_PREVIOUS: digest(PREVIOUS_TOKEN),
          },
          outboundService: () => new Response('no network in tests', { status: 599 }),
        },
        {
          name: 'probe',
          modules: true,
          compatibilityDate: COMPATIBILITY_DATE,
          serviceBindings: {
            API: { name: 'traces', entrypoint: 'TracesApi' },
            OPS: { name: 'traces', entrypoint: 'Ops' },
          },
          durableObjects: { TRACES: { className: 'TracesState', scriptName: 'traces', useSQLite: true } },
          script: `export default { async fetch(request, env) {
            const { op, args } = await request.json()
            const target = op === 'status' ? env.OPS : op.startsWith('state.') ? env.TRACES.get(env.TRACES.idFromName('traces-v1')) : env.API
            try { return Response.json({ ok: (await target[op.replace('state.', '')](...args)) ?? null }) }
            catch (error) { return Response.json({ error: error instanceof Error ? error.message : 'not_an_error' }) }
          } }`,
        },
        { name: 'storage', modules: true, compatibilityDate: COMPATIBILITY_DATE, script: FAKE_BACKUP_OBJECTS_SCRIPT },
      ],
    }),
  );
  await mf.ready;
  const probe = probeCaller(mf, 'probe');
  const bucket = () => mf.getR2Bucket('BACKUPS', 'traces');
  const keys = async (prefix = '') => (await (await bucket()).list({ prefix })).objects.map(({ key }) => key);
  return {
    logs,
    async send(body, { token = TOKEN, type = 'application/json', gzip = false } = {}) {
      const text = typeof body === 'string' ? body : JSON.stringify(body);
      const response = await mf.dispatchFetch('http://127.0.0.1/v1/traces', {
        method: 'POST',
        headers: {
          authorization: `Bearer ${token}`,
          'content-type': type,
          ...(gzip ? { 'content-encoding': 'gzip' } : {}),
        },
        body: gzip ? gzipSync(text) : text,
      });
      await response.arrayBuffer();
      return response.status;
    },
    get: async (path) => (await mf.dispatchFetch(`http://127.0.0.1${path}`)).status,
    listDays: async () => (await probe('listDays', [{}])) as wire.ListDaysResponse,
    listRequests: async (input) => (await probe('listRequests', [input])) as wire.ListRequestsResponse,
    summarizeRequests: async (input) => (await probe('summarizeRequests', [input])) as wire.SummarizeRequestsResponse,
    getWork: async (input) => (await probe('getWork', [input])) as wire.GetWorkResponse,
    opsStatus: async () => (await probe('status', [])) as Awaited<ReturnType<Harness['opsStatus']>>,
    at: async (time) => {
      await probe('state.at', [time]);
    },
    settle: async () => (await probe('state.settle', [])) as number,
    loseEverything: async () => {
      await probe('state.loseEverything', []);
    },
    keys,
    remove: async (prefix) => {
      await (await bucket()).delete(await keys(prefix));
    },
    copies: async () =>
      (await (await (await mf.getWorker('storage')).fetch('http://storage/state')).json()) as FakeState,
    async dispose() {
      await mf.dispose();
      await rm(temp, { recursive: true, force: true });
    },
  };
}
