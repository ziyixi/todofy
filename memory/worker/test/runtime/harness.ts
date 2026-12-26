/**
 * The Worker "memory" in workerd: its real SQLite MemoryState and bucket, and stand-ins of the page's files and of
 * Storage's BackupObjects. The owner is signed in by the dev bypass; an assistant calls over the service binding Personal
 * MCP has. Every memory is invented. No network.
 */
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { FAKE_BACKUP_OBJECTS_SCRIPT } from '@ziyixi/backup-copy/testing';
import { createHttpClient, type HttpCall, type HttpClient } from '@ziyixi/proto/http-client';
import type { ShapeOf } from '@ziyixi/proto/http-transcoder';
import { MemoryUiService } from '@ziyixi/proto/memory/ui/v1/memory_ui_service_pb';
import { build } from 'esbuild';
import { convertV4MiniflareOptions, Miniflare, type V4WorkerOptions } from 'miniflare';
import * as shared from '../../../../tools/worker-test/worker-test.mts';

const { COMPATIBILITY_DATE } = shared;
const HERE = 'http://127.0.0.1';
const bundled = shared.workerBundler(build, path.resolve(import.meta.dirname, '../..'));
export type Api = HttpClient<ShapeOf<typeof MemoryUiService>>;

const CALLER = `export default { async fetch(request, env) {
  const { op, args } = await request.json()
  const state = env.MEMORY.get(env.MEMORY.idFromName('memory-v1'))
  const asked = async ({ url, verb, body, assistant }) => {
    const headers = { 'content-type': 'application/json', ...(assistant ? { 'x-assistant': assistant } : {}) }
    const answer = await env.API.fetch(url, { method: verb, headers, ...(body ? { body } : {}) })
    return { status: answer.status, text: await answer.text() }
  }
  try {
    const ok = op === 'status' ? await env.OPS.status() : op === 'ask' ? await asked(...args) : await state[op](...args)
    return Response.json({ ok: ok ?? null })
  } catch (error) { return Response.json({ error: String(error) }) }
} }`;

async function workers(): Promise<V4WorkerOptions[]> {
  const helper = (name: string, script: string, more: Partial<V4WorkerOptions> = {}) =>
    ({ name, script, modules: true, compatibilityDate: COMPATIBILITY_DATE, ...more }) as V4WorkerOptions;
  const copies = { name: 'storage', entrypoint: 'BackupObjects', props: { app: 'memory', namespace: 'memory-copies' } };
  return [
    helper('memory', await bundled('test/runtime/test-worker.ts'), {
      durableObjects: { MEMORY: { className: 'MemoryState', useSQLite: true } },
      r2Buckets: { BACKUPS: 'memory-backups' },
      serviceBindings: { ASSETS: 'assets', BACKUP_COPIES: copies },
      bindings: { BUILD_SHA: 'test', DEV_AUTH_BYPASS: 'true', PUBLIC_HOST: 'memory.example.com' },
      outboundService: () => new Response(null, { status: 599 }),
    }),
    helper('assets', `export default { fetch: () => new Response('<!doctype html><title>An invented page</title>') }`),
    helper('storage', FAKE_BACKUP_OBJECTS_SCRIPT),
    helper('caller', CALLER, {
      serviceBindings: {
        OPS: { name: 'memory', entrypoint: 'Ops' },
        API: { name: 'memory', entrypoint: 'MemoryUiApi', props: { access: 'read-write' } },
      },
      durableObjects: { MEMORY: { className: 'MemoryState', scriptName: 'memory', useSQLite: true } },
    }),
  ];
}

export class Harness {
  readonly logs: readonly string[];
  /** The page's API: the owner's. */
  readonly owner: Api;
  private readonly mf: Miniflare;
  private readonly tell: (op: string, args: unknown[]) => Promise<unknown>;

  constructor(mf: Miniflare, logs: readonly string[]) {
    this.mf = mf;
    this.logs = logs;
    this.tell = shared.probeCaller(mf, 'caller');
    this.owner = createHttpClient(MemoryUiService, (call) =>
      this.fetch(call.url, {
        method: call.httpMethod,
        body: call.body ?? null,
        headers: call.httpMethod === 'GET' ? {} : shared.ownerMutationHeaders(HERE),
      }),
    );
  }

  /** The API as Personal MCP calls it for an assistant. */
  assistant(assistant?: string): Api {
    return createHttpClient(MemoryUiService, async ({ url, httpMethod: verb, body }: HttpCall) => {
      const asked = await this.tell('ask', [{ url: `https://memory.internal${url}`, verb, body, assistant }]);
      const { status, text } = asked as { readonly status: number; readonly text: string };
      return new Response(text, { status, headers: { 'content-type': 'application/json' } });
    });
  }

  fetch(url: string, init: Omit<RequestInit, 'headers'> & { headers?: object } = {}): Promise<Response> {
    return shared.readAtOnce(this.mf.dispatchFetch(HERE + url, init as never));
  }

  startBackup = () => this.tell('startBackup', []);
  loseEverything = () => this.tell('loseEverything', []);
  seedV1BackupAndLose = () => this.tell('seedV1BackupAndLose', []);
  seedV2BackupAndLose = () => this.tell('seedV2BackupAndLose', []);
  pass = (days: number) => this.tell('pass', [days]);
  dreamRows = (id: string) => this.tell('dreamRows', [id]);
  legacySnapshots = () => this.tell('legacySnapshots', []);
  signals = async () =>
    ((await this.tell('status', [])) as { readonly signals: { readonly code: string }[] }).signals.map(
      ({ code }) => code,
    );
}

/** The reason a call is refused with. */
export const refusal = async (call: Promise<unknown>) => shared.reasonOf(await shared.rejection(call));

export async function until(what: string, done: () => boolean | Promise<boolean>): Promise<void> {
  for (const end = Date.now() + 20_000; !(await done()); await new Promise((next) => setTimeout(next, 50)))
    if (Date.now() > end) throw new Error(`${what}: not in time`);
}

/** Runs `test` against a new Worker that answers: it has looked for a backup of itself and found none. */
export async function withMemory(test: (memory: Harness) => Promise<void>): Promise<void> {
  const place = await mkdtemp(path.join(tmpdir(), 'memory-'));
  const { logs, handleStructuredLogs } = shared.logCapture();
  const options = { handleStructuredLogs, resourcePersistencePath: place, port: 0, workers: await workers() };
  const mf = new Miniflare(convertV4MiniflareOptions(options));
  try {
    const memory = new Harness(mf, logs);
    await until('the memory', async () => (await memory.fetch('/api/v1/memories')).ok);
    await test(memory);
  } finally {
    await mf.dispose();
    await rm(place, { recursive: true, force: true });
  }
}
