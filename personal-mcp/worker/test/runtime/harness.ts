/**
 * The workerd harness of Personal MCP's runtime tests: the whole Worker with synthetic neighbours (`startWorker`, for
 * gate, ops-gate and restore), and the real store with its Alarm switched off, stepped at fixed clocks (`startStore`,
 * test-store.ts, for backup and ops). Each script is bundled once a test file. Synthetic data only.
 */
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { build, type BuildOptions } from 'esbuild';
import { Miniflare, convertV4MiniflareOptions } from 'miniflare';
import { expect } from 'vitest';
import type { BackupState } from '@ziyixi/backup-kit';
import type { ReadHomeResponse } from '@ziyixi/proto/dashboard/mcp/v1/home_service_wire';
import { COMPATIBILITY_DATE, readAtOnce, workerBundler } from '../../../../tools/worker-test/worker-test.mts';

const script = workerBundler(
  async (options) => {
    const { outputFiles = [] } = await build({
      ...(options as BuildOptions),
      // Under Bazel the bundle takes this test's own proto package; resolved from the sources' real paths it could be an older one.
      ...(process.env.TEST_SRCDIR ? { alias: { '@ziyixi/proto': `${process.cwd()}/node_modules/@ziyixi/proto` } } : {}),
    });
    return { outputFiles };
  },
  process.cwd(),
  {
    platform: 'browser',
    mainFields: [],
    conditions: ['workerd', 'worker', 'browser'],
    external: ['cloudflare:workers', 'node:*'],
  },
);

const runtimes = new Set<Miniflare>();
const directories: string[] = [];

/** A new directory, removed by `cleanUp`. */
export async function temporary(): Promise<string> {
  const directory = await mkdtemp(join(tmpdir(), 'personal-mcp-test-'));
  directories.push(directory);
  return directory;
}

export async function stop(runtime: Miniflare): Promise<void> {
  runtimes.delete(runtime);
  await runtime.dispose();
}

/** Stops every runtime a test started and removes its directories: each test file's afterEach. */
export async function cleanUp(): Promise<void> {
  await Promise.all([...runtimes].map(stop));
  await Promise.all(directories.splice(0).map((directory) => rm(directory, { recursive: true, force: true })));
}

type Service = (request: Request) => Response | Promise<Response>;
const unavailable: Service = () => new Response(null, { status: 503 });
const BINDINGS = {
  PUBLIC_HOST: 'mcp.example.org',
  ACCESS_ISSUER: 'https://test.cloudflareaccess.com',
  ACCESS_AUDIENCE: 'test',
  ACCESS_OWNER: 'owner@example.org',
  CALLBACK_HOSTS: 'receiver.example.org',
};

/** What Home answers when nothing needs attention. */
export function emptyHome(): ReadHomeResponse {
  const at = '2026-10-20T12:00:00Z';
  return {
    generated_at: at,
    build: 'synthetic',
    rev: 1,
    refresh: { last_tick_at: at, next_tick_at: at, last_refresh_at: null, next_refresh_at: at, refreshed: false },
    entries: [],
    attention: [],
    head_seq: 0,
    control_unavailable_count: 0,
  };
}

/** Home's side of the Ops binding: the method and its arguments in, the answer or the rejection's message out. */
const OPS_PROBE = {
  name: 'ops-probe',
  modules: true,
  compatibilityDate: COMPATIBILITY_DATE,
  script: `export default { async fetch(request, env) {
    const { method, args } = await request.json();
    try { return Response.json({ ok: await env.OPS[method](...args) }); }
    catch (error) { return Response.json({ error: error instanceof Error ? error.message : String(error) }); }
  } };`,
  serviceBindings: { OPS: { name: 'personal-mcp', entrypoint: 'Ops' } },
};

export type OpsAnswer = { ok: unknown } | { error: string };

/** One call of the Ops entrypoint. */
export async function ops(runtime: Miniflare, method: string, ...args: unknown[]): Promise<OpsAnswer> {
  const probe = await runtime.getWorker('ops-probe');
  const response = await probe.fetch('https://ops.internal/', {
    method: 'POST',
    body: JSON.stringify({ method, args }),
  });
  return (await response.json()) as OpsAnswer;
}

/** The answer of the Ops method `status`; a test fails when it rejects. */
export async function opsStatus<T>(runtime: Miniflare): Promise<T> {
  const answer = await ops(runtime, 'status');
  if (!('ok' in answer)) throw new Error(`status rejected: ${answer.error}`);
  return answer.ok as T;
}

export interface WorkerOptions {
  /** The Worker's entry: src/index.ts unless a test wraps it. */
  entry?: string;
  /** Where Durable Objects and buckets are kept, for a restart. */
  persist: string;
  /** Private services by binding, over ones that answer 503. */
  services?: Record<string, Service | { name: string; entrypoint?: string; props?: object }>;
  home?: (input: { after_occurrence_seq: number }) => ReadHomeResponse | Promise<ReadHomeResponse>;
  /** Everything the Worker fetches. */
  outbound: Service;
  bindings?: Record<string, string>;
  backups?: boolean;
  /** More Workers beside it. */
  workers?: Record<string, unknown>[];
}

/** The whole Worker as deployed, with an Ops probe and a synthetic HomeApi. */
export async function startWorker(options: WorkerOptions): Promise<Miniflare> {
  const runtime = new Miniflare(
    convertV4MiniflareOptions({
      resourcePersistencePath: options.persist,
      workers: [
        {
          name: 'personal-mcp',
          script: await script(options.entry),
          modules: true,
          compatibilityDate: COMPATIBILITY_DATE,
          compatibilityFlags: ['nodejs_compat'],
          durableObjects: { SUBSCRIPTIONS: { className: 'SubscriptionStore', useSQLite: true } },
          ...(options.backups === true ? { r2Buckets: { BACKUPS: 'personal-mcp-backups' } } : {}),
          serviceBindings: {
            TASKS: unavailable,
            TODOFY_MAIL: unavailable,
            RECALL: unavailable,
            WATCH: unavailable,
            ASSISTANT_WATCH: unavailable,
            HOME: { name: 'home-fixture', entrypoint: 'HomeApi' },
            ...options.services,
          },
          bindings: { ...BINDINGS, BUILD_SHA: 'a'.repeat(40), ...options.bindings },
          outboundService: options.outbound,
        },
        OPS_PROBE,
        {
          name: 'home-fixture',
          modules: true,
          compatibilityDate: COMPATIBILITY_DATE,
          script: `import { WorkerEntrypoint } from 'cloudflare:workers';
        export class HomeApi extends WorkerEntrypoint {
          async readHome(input) {
            const response = await this.env.FIXTURE.fetch(new Request('https://home.fixture/read', {
              method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(input)
            }));
            return response.json();
          }
          async readUsage() { throw new Error('unexpected'); }
        }
        export default { fetch() { return new Response(null, { status: 404 }); } };`,
          serviceBindings: {
            FIXTURE: async (request: Request) =>
              Response.json(await (options.home ?? emptyHome)(await request.json<{ after_occurrence_seq: number }>())),
          },
        },
        ...(options.workers ?? []),
      ] as never,
    }),
  );
  runtimes.add(runtime);
  await runtime.ready;
  return runtime;
}

export const OLDER_PROTOCOL = '2025-06-18';

/** One MCP request, as a client of the 2026-07-28 protocol sends it. */
export function mcp(
  runtime: Miniflare,
  method: string,
  params: Record<string, unknown> = {},
  { url = 'http://127.0.0.1/mcp', headers = {} }: { url?: string; headers?: Record<string, string> } = {},
) {
  const request = {
    method: 'POST',
    headers: {
      'Content-Type': 'application/json',
      Accept: 'application/json, text/event-stream',
      'MCP-Protocol-Version': '2026-07-28',
      'Mcp-Method': method,
      ...(typeof params.name === 'string' ? { 'Mcp-Name': params.name } : {}),
      ...headers,
    },
    body: JSON.stringify({
      jsonrpc: '2.0',
      id: 1,
      method,
      params: {
        ...params,
        _meta: {
          'io.modelcontextprotocol/protocolVersion': '2026-07-28',
          'io.modelcontextprotocol/clientCapabilities': {},
          'io.modelcontextprotocol/clientInfo': { name: 'synthetic-test', version: '1.0.0' },
        },
      },
    }),
  };
  return readAtOnce(runtime.dispatchFetch(url, request));
}

type OlderMessage = { id?: number; method: string; params?: Record<string, unknown> };

/**
 * One MCP message as a client of a 2025 protocol sends it: no `_meta`, no method header, and the version in a header only
 * after `initialize`. A message without an id is a notification.
 */
export async function olderMcp(
  runtime: Miniflare,
  message: OlderMessage | OlderMessage[],
  { url = 'http://127.0.0.1/mcp', headers = {} }: { url?: string; headers?: Record<string, string> } = {},
): Promise<{ status: number; reply: unknown }> {
  const response = await readAtOnce(
    runtime.dispatchFetch(url, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        Accept: 'application/json, text/event-stream',
        ...('method' in message && message.method === 'initialize' ? {} : { 'MCP-Protocol-Version': OLDER_PROTOCOL }),
        ...headers,
      },
      body: JSON.stringify(
        Array.isArray(message) ? message.map((each) => ({ jsonrpc: '2.0', ...each })) : { jsonrpc: '2.0', ...message },
      ),
    }),
  );
  const text = await response.text();
  const json = response.headers.get('content-type')?.includes('application/json') === true;
  return { status: response.status, reply: json ? (JSON.parse(text) as unknown) : text || null };
}

/** The result of an MCP request that must succeed. */
export async function call<T>(runtime: Miniflare, method: string, params: Record<string, unknown> = {}): Promise<T> {
  const response = await mcp(runtime, method, params);
  const reply = await response.json<{ result: T; error?: unknown }>();
  expect(response.status, JSON.stringify(reply)).toBe(200);
  expect(reply.error, method).toBeUndefined();
  return reply.result;
}

/** The structured content of a tool call that must succeed. */
export async function tool<T>(runtime: Miniflare, name: string, args: Record<string, unknown> = {}): Promise<T> {
  const reply = await call<{ isError?: boolean; structuredContent: T }>(runtime, 'tools/call', {
    name,
    arguments: args,
  });
  expect(reply.isError, name).not.toBe(true);
  return reply.structuredContent;
}

/** One step of a backup job as test-store.ts answers it, and when it ran. */
export type Step = { state: BackupState | null; due: number; at: number };
/** Every table's rows (test-store.ts dump). */
export type Dump = Record<string, unknown[]>;

/** The real store with its Alarm switched off (test-store.ts), its bucket and its Ops entrypoint. */
export async function startStore() {
  const runtime = new Miniflare(
    convertV4MiniflareOptions({
      workers: [
        {
          name: 'personal-mcp',
          script: await script('test/runtime/test-store.ts'),
          modules: true,
          compatibilityDate: COMPATIBILITY_DATE,
          compatibilityFlags: ['nodejs_compat'],
          durableObjects: { SUBSCRIPTIONS: { className: 'TestStore', useSQLite: true } },
          r2Buckets: { BACKUPS: 'personal-mcp-backups' },
          serviceBindings: {
            TASKS: unavailable,
            TODOFY_MAIL: unavailable,
            RECALL: unavailable,
            WATCH: unavailable,
            ASSISTANT_WATCH: unavailable,
            HOME: unavailable,
          },
          bindings: BINDINGS,
        },
        OPS_PROBE,
      ] as never,
    }),
  );
  runtimes.add(runtime);
  await runtime.ready;
  const bucket = (await runtime.getR2Bucket('BACKUPS')) as unknown as R2Bucket;
  /** One method of test-store.ts, or of the store itself, on the object named `object`. */
  async function on<T>(object: string, method: string, ...args: unknown[]): Promise<T> {
    const response = await runtime.dispatchFetch(`https://store.internal/${object}`, {
      method: 'POST',
      body: JSON.stringify({ method, args }),
    });
    const reply = (await response.json()) as { result: T; error?: string };
    expect(reply.error, `${object}.${method}`).toBeUndefined();
    return reply.result;
  }
  /** Steps the current job from `at` to its end, each step when the previous one said. */
  async function job(object: string, at: number): Promise<Step[]> {
    const steps: Step[] = [];
    for (let index = 0; index < 30; index++) {
      const step = { ...(await on<Step>(object, 'backupStep', at)), at };
      steps.push(step);
      if (!step.state?.job) return steps;
      at = step.due;
    }
    throw new Error('The job did not end');
  }
  return { runtime, bucket, call: on, job };
}
export type Store = Awaited<ReturnType<typeof startStore>>;

/** A JSON object of the bucket. */
export async function json<T>(bucket: R2Bucket, key: string): Promise<T> {
  const object = await bucket.get(key);
  if (!object) throw new Error(`Missing ${key}`);
  return await object.json<T>();
}
