/**
 * workerd harness (../../../docs/design.md §11): bundles src/index.ts with esbuild and runs it in Miniflare as the Worker
 * "mailsort" with a real SQLite MailsortState, next to
 *   - "probe": calls MailsortState.step(now), tick(now), setClock(now), alarmAt(), sqlForTests() and kvForTests() over the
 *     object binding, and the named entrypoint Ops of "mailsort" over a service binding (ops-v1 and ops.catalog.v1, as
 *     the dashboard does);
 *   - the outbound service: every request the Worker makes goes to FakeUpstream (../fakes/upstream.ts), the fake Gmail
 *     and Google token endpoint, in this Node process; nothing leaves it. MODEL_ROUTER is bound to the same fake.
 * DEV_MANUAL_ALARMS=true: no alarm is ever armed and the tests drive the passes with explicit clocks; the owner is
 * signed in over loopback http by the dev bypass. All data is synthetic.
 *
 * Starting workerd costs half a second, so a harness whose options are only bindings leaves its runtime to the file's
 * next one with the same bindings: with a new, empty object, a new fake upstream and no log lines.
 */
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { build } from 'esbuild';
import { Miniflare, convertV4MiniflareOptions } from 'miniflare';
import { afterAll } from 'vitest';
import { FAKE_BACKUP_OBJECTS_SCRIPT } from '@ziyixi/backup-copy/testing';
import { BackupService } from '@ziyixi/proto/common/backup/v1/backup_service_pb';
import { createHttpClient, type HttpCall, type HttpClient } from '@ziyixi/proto/http-client';
import type { ShapeOf } from '@ziyixi/proto/http-transcoder';
import { MailsortUiService } from '@ziyixi/proto/mailsort/ui/v2/mailsort_ui_service_pb';
import { MAILSORT_OBJECT } from '../../src/env.ts';
import { FakeUpstream } from '../fakes/upstream.ts';
import {
  COMPATIBILITY_DATE,
  logCapture,
  ownerMutationHeaders,
  probeCaller,
  readAtOnce,
  workerBundler,
} from '../../../../tools/worker-test/worker-test.mts';

export { op, reasonOf, rejection } from '../../../../tools/worker-test/worker-test.mts';

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '../..');

export const ORIGIN = 'http://127.0.0.1';
export const OBJECT_WORKER = 'mailsort-object';
export const PUBLIC_HOST = 'sort.example.com';
/** 2026-10-01T00:00:00Z: the tests' first clock. */
export const T0 = Date.parse('2026-10-01T00:00:00Z');
export const MINUTE = 60_000;
export const HOUR = 60 * MINUTE;
export const DAY = 24 * HOUR;
export const REFRESH_TOKEN = 'synthetic-refresh-token';
export const SCOPE_MODIFY = 'https://www.googleapis.com/auth/gmail.modify';

export const SYNTHETIC_BINDINGS: Readonly<Record<string, string>> = {
  PUBLIC_HOST,
  ACCESS_ISSUER: 'https://synthetic.cloudflareaccess.com',
  ACCESS_AUDIENCE: 'b'.repeat(64),
  BUILD_SHA: 'test',
  MODE: 'live',
  ACCESS_OWNER: 'owner@example.com',
  ACCESS_OWNER_ALIASES: '',
  DEV_AUTH_BYPASS: 'true',
  DEV_MANUAL_ALARMS: 'true',
  // Any loopback origin: the outbound service answers every request, whatever its address.
  DEV_FAKE_UPSTREAM: 'http://127.0.0.1:9',
  GMAIL_CLIENT_ID: 'synthetic-client.apps.example.com',
  GMAIL_CLIENT_SECRET: 'synthetic-secret',
  GMAIL_REFRESH_TOKEN: REFRESH_TOKEN,
};

export const TEST_PAGE =
  '<!doctype html><html><head><script type="module" src="/assets/app.js"></script></head><body><div id="app"></div></body></html>';

export const workerBundle = workerBundler(build, ROOT);

export interface HarnessOptions {
  readonly bindings?: Record<string, string | undefined>;
  /** Extra outbound routes by URL (the Access certs endpoint), before the fakes. */
  readonly routes?: Map<string, () => Response>;
  readonly inspectorPort?: number;
  /** Runs MailsortState in a Worker of its own, as Cloudflare runs a Durable Object apart from its caller. */
  readonly splitObject?: boolean;
  /** `none` leaves the settings row unwritten (the Codex default); otherwise the owner chose Claude. */
  readonly provider?: 'claude' | 'none';
  /** Binds the daily backup's bucket (BACKUPS); unbound, so no backup runs, by default. */
  readonly backups?: boolean;
  /** Leaves a store with BACKUPS as it starts, empty and yet to look for its backup; otherwise it looked and found none. */
  readonly unsettled?: boolean;
  /** Binds BACKUP_COPIES to a fake BackupObjects (the worker `storage`); unbound, so nothing is copied, by default. */
  readonly copies?: boolean;
  /**
   * The directory the object's SQLite and the buckets persist in, kept by dispose(): a harness opened on it again is the
   * same object after a release (with or without BACKUPS). A new temporary one, removed by dispose(), by default.
   */
  readonly persistTo?: string;
}

export type StepResult = {
  next: number;
  mode?: string;
  synced?: number;
  decided?: number;
  applied?: number;
  deferred?: number;
  code: string;
};

export interface Harness {
  readonly mf: Miniflare;
  readonly up: FakeUpstream;
  readonly logs: string[];
  opsStatus(): Promise<Record<string, unknown>>;
  opsSetGuard(input: unknown): Promise<unknown>;
  /** ops.catalog.v1 over the same entrypoint (a rejection's message ends with its error code). */
  opsRunOp(input: unknown): Promise<Record<string, unknown>>;
  opsGetOpRun(runId: unknown): Promise<Record<string, unknown>>;
  fetch(path: string, init?: RequestInit): Promise<Response>;
  readonly api: HttpClient<ShapeOf<typeof MailsortUiService>>;
  /** common.backup.v1's BackupService on /api/v1/backupStatus. */
  readonly backup: HttpClient<ShapeOf<typeof BackupService>>;
  mutate(method: 'POST' | 'PATCH' | 'DELETE', path: string, body?: unknown): Promise<Response>;
  clock(now: number): Promise<void>;
  step(now: number): Promise<StepResult>;
  /** What an alarm at `now` does: a restore or backup step, or a pass when one is due. */
  tick(now: number): Promise<StepResult>;
  kv(key: string): Promise<unknown>;
  /** What an alarm at `now` does in the object named `name`; and whether a pass ran there. */
  tickOf(name: string, now: number): Promise<{ result: StepResult; passed: boolean }>;
  /** The restore drill's scratch (src/restore.ts DRILL_OBJECT): what an alarm at `now` does there, and its drill's state. */
  drillTick(now: number): Promise<StepResult>;
  drillState(): Promise<Record<string, unknown> | null>;
  /** wrangler's `--persist-to` for this Miniflare's local R2 (tools/backup-restore.ts). */
  readonly persistTo: string;
  sql<T = Record<string, unknown>>(query: string, ...params: (string | number | null)[]): Promise<T[]>;
  rows(): Promise<{ read: number; written: number }>;
  /** The fake BackupObjects' view (@ziyixi/backup-copy/testing): GET /state, /object?key=, POST /fault. */
  storage(path: string, init?: RequestInit): Promise<Response>;
  dispose(): Promise<void>;
}

interface Runtime {
  readonly mf: Miniflare;
  readonly temp: string;
  readonly logs: string[];
  /** Who answers the Worker's requests: each harness puts its own fake here. */
  up: FakeUpstream;
}

const open = new Set<Runtime>();
const idle = new Map<string, Runtime[]>();

async function close(runtime: Runtime): Promise<void> {
  open.delete(runtime);
  await runtime.mf.dispose();
  await rm(runtime.temp, { recursive: true, force: true });
}

afterAll(async () => {
  for (const runtime of [...open]) await close(runtime);
});

/**
 * The Worker's own bundle, with one more method on its object, for the probe only: `forget` drops all it stores and ends
 * it without an answer, so the next call constructs a new, empty object.
 */
const ENTRY = `
  import worker, { MailsortState as Real, Ops } from './worker.js';
  export class MailsortState extends Real {
    async forget() {
      await this.ctx.storage.deleteAll();
      await this.ctx.storage.sync();
      this.ctx.abort('forgotten');
    }
  }
  export { Ops };
  export default worker;
`;

/** The object as new. Only a call that ended without an answer did it. */
async function forget({ mf }: Runtime): Promise<void> {
  const answer = await probeCaller(mf, 'probe')('forget', []).catch((error: unknown) => String(error));
  if (answer !== 'Error: forget: forgotten') throw new Error(`not forgotten: ${String(answer)}`);
}

async function giveBack(key: string, runtime: Runtime): Promise<void> {
  try {
    await forget(runtime);
  } catch (error) {
    process.stderr.write(`a used runtime was closed, not reused: ${String(error)}\n`);
    await close(runtime);
    return;
  }
  runtime.logs.length = 0;
  idle.set(key, [...(idle.get(key) ?? []), runtime]);
}

async function startRuntime(options: HarnessOptions, bindings: Record<string, string>): Promise<Runtime> {
  const temp = options.persistTo ?? (await mkdtemp(join(tmpdir(), 'mailsort-runtime-')));
  const script = await workerBundle();
  const { logs, handleStructuredLogs } = logCapture();
  const outbound = async (request: Request) => options.routes?.get(request.url)?.() ?? runtime.up.handle(request);
  const mailsort = (name: string, split: boolean) => ({
    name,
    modules: [
      { type: 'ESModule' as const, path: 'entry.js', contents: ENTRY },
      { type: 'ESModule' as const, path: 'worker.js', contents: script },
    ],
    compatibilityDate: COMPATIBILITY_DATE,
    durableObjects: {
      MAILSORT: { className: 'MailsortState', useSQLite: true, ...(split ? { scriptName: OBJECT_WORKER } : {}) },
    },
    ...(options.backups === true ? { r2Buckets: { BACKUPS: 'mailsort-backups' } } : {}),
    serviceBindings: {
      ASSETS: () => new Response(TEST_PAGE, { headers: { 'content-type': 'text/html; charset=utf-8' } }),
      MODEL_ROUTER: (request: Request) => runtime.up.handle(request),
      ...(options.copies === true
        ? {
            BACKUP_COPIES: {
              name: 'storage',
              entrypoint: 'BackupObjects',
              props: { app: 'mailsort', namespace: 'mailsort-copies' },
            },
          }
        : {}),
    },
    bindings,
    outboundService: outbound,
  });
  const mf = new Miniflare(
    convertV4MiniflareOptions({
      handleStructuredLogs,
      host: '127.0.0.1',
      port: 0,
      // wrangler's own layout, so `--local --persist-to <temp>` reads the same R2 (tools/backup-restore.ts).
      resourcePersistencePath: join(temp, 'v3'),
      ...(options.inspectorPort === undefined ? {} : { inspectorPort: options.inspectorPort }),
      workers: [
        mailsort('mailsort', options.splitObject === true),
        ...(options.splitObject === true ? [{ ...mailsort(OBJECT_WORKER, false) }] : []),
        ...(options.copies === true
          ? [
              {
                name: 'storage',
                modules: true,
                compatibilityDate: COMPATIBILITY_DATE,
                script: FAKE_BACKUP_OBJECTS_SCRIPT,
              },
            ]
          : []),
        {
          name: 'probe',
          modules: true,
          compatibilityDate: COMPATIBILITY_DATE,
          durableObjects: {
            MAILSORT: {
              className: 'MailsortState',
              scriptName: options.splitObject === true ? OBJECT_WORKER : 'mailsort',
              useSQLite: true,
            },
          },
          // The dashboard's view: the named entrypoint Ops of "mailsort" (ops-v1), as dashboard/wrangler.toml binds it.
          serviceBindings: { OPS: { name: 'mailsort', entrypoint: 'Ops' } },
          script: `export default { async fetch(request, env) {
            const { op, args } = await request.json()
            const stub = env.MAILSORT.get(env.MAILSORT.idFromName(${JSON.stringify(MAILSORT_OBJECT)}))
            try {
              if (op === 'step') return Response.json({ ok: await stub.step(args[0]) })
              if (op === 'tick') return Response.json({ ok: await stub.tick(args[0]) })
              if (op === 'forget') return Response.json({ ok: await stub.forget() ?? null })
              if (op === 'kv') return Response.json({ ok: await stub.kvForTests(args[0]) })
              if (op === 'tick_of') {
                const other = env.MAILSORT.get(env.MAILSORT.idFromName(args[0]))
                const result = await other.tick(args[1])
                return Response.json({ ok: { result, rows: await other.sqlForTests("SELECT count(*) AS n FROM meta WHERE key = 'last_alarm_at'") } })
              }
              if (op === 'drill_tick') return Response.json({ ok: await env.MAILSORT.get(env.MAILSORT.idFromName('restore-drill-own')).tick(args[0]) })
              if (op === 'drill_state') return Response.json({ ok: await env.MAILSORT.get(env.MAILSORT.idFromName('restore-drill-own')).drillState() })
              if (op === 'clock') return Response.json({ ok: await stub.setClock(args[0]) ?? null })
              if (op === 'sql') return Response.json({ ok: await stub.sqlForTests(...args) })
              if (op === 'meter') return Response.json({ ok: await stub.takeRowMeter() })
              if (op === 'ops_status') return Response.json({ ok: await env.OPS.status() })
              if (op === 'ops_guard') return Response.json({ ok: await env.OPS.setGuard(args[0]) })
              if (op === 'ops_run') return Response.json({ ok: await env.OPS.runOp(args[0]) })
              if (op === 'ops_get') return Response.json({ ok: await env.OPS.getOpRun(args[0]) })
              return Response.json({ error: 'unknown op' })
            } catch (error) { return Response.json({ error: error instanceof Error ? error.message : 'not_an_error' }) }
          } }`,
        },
      ],
    }),
  );
  const runtime: Runtime = { mf, temp, logs, up: new FakeUpstream() };
  await mf.ready;
  if (options.persistTo === undefined) open.add(runtime);
  return runtime;
}

/**
 * The first ticks of a new object, whose bucket and second copy hold nothing to restore; a day before the tests' first
 * clock, so that the first daily backup is due at it.
 */
async function settleEmpty(harness: Harness): Promise<void> {
  const settled = async () => ((await harness.kv('restore_checked')) as { done?: boolean } | null)?.done === true;
  for (let tick = 0; !(await settled()); tick++) {
    if (tick > 10) throw new Error('the new object did not settle');
    await harness.tick(T0 - DAY + tick * 1000);
  }
}

export async function startHarness(options: HarnessOptions = {}): Promise<Harness> {
  const bindings = Object.fromEntries(
    Object.entries({ ...SYNTHETIC_BINDINGS, ...options.bindings }).filter(
      (entry): entry is [string, string] => entry[1] !== undefined,
    ),
  );
  const reusable = Object.keys(options).every((name) => name === 'bindings' || name === 'provider');
  const key = JSON.stringify(bindings);
  const runtime = (reusable ? idle.get(key)?.pop() : undefined) ?? (await startRuntime(options, bindings));
  const up = new FakeUpstream();
  up.gmail.grants.set(REFRESH_TOKEN, SCOPE_MODIFY);
  up.gmail.clock = () => T0;
  runtime.up = up;
  const { mf, temp, logs } = runtime;
  const probe = probeCaller(mf, 'probe');
  up.plannedPaths = async () =>
    ((await probe('sql', ['SELECT display_name FROM labels'])) as { display_name: string }[]).map(
      (row) => row.display_name,
    );
  up.priorityDeletes = async () => {
    const rows = (await probe('sql', ["SELECT value FROM meta WHERE key = 'priority_setup'"])) as { value: string }[];
    const setup = JSON.parse(rows[0]?.value ?? 'null') as { remaining?: unknown } | null;
    return Array.isArray(setup?.remaining) ? setup.remaining.filter((id): id is string => typeof id === 'string') : [];
  };
  up.ledgerRows = async (messageId) => {
    const priorities = (await probe('sql', [
      "SELECT gmail_id FROM labels WHERE id IN ('p1', 'p2', 'p3', 'p4') AND gmail_id IS NOT NULL",
    ])) as { gmail_id: string }[];
    const ids = new Set(priorities.map((row) => row.gmail_id));
    const rows = (await probe('sql', [
      // A mail may have several rows of one label (an undone write, then the owner's): the one in flight first.
      `SELECT gmail_label_id, state, archived, base_labels, base_inbox FROM ledger WHERE message_id = ?
      ORDER BY state NOT IN ('intended', 'undo_intended'), create_time DESC, id DESC`,
      messageId,
    ])) as { gmail_label_id: string; state: string; archived: number; base_labels: string; base_inbox: number }[];
    return rows.map((row) => ({
      labelId: row.gmail_label_id,
      state: row.state,
      archived: row.archived === 1,
      baseInbox: row.base_inbox === 1,
      replaceLabels: (JSON.parse(row.base_labels) as string[]).filter((id) => id !== row.gmail_label_id && ids.has(id)),
      ...((JSON.parse(row.base_labels) as string[]).includes('SPAM') ? { baseSpam: true } : {}),
    }));
  };
  const fetchSort = (path: string, init?: RequestInit) =>
    readAtOnce(mf.dispatchFetch(`${ORIGIN}${path}`, { redirect: 'manual', ...init } as never));
  const send = async (call: HttpCall) => {
    const headers: Record<string, string> = {};
    if (call.httpMethod !== 'GET') {
      Object.assign(headers, ownerMutationHeaders(ORIGIN));
    }
    if (call.body !== undefined) headers['content-type'] = 'application/json';
    return fetchSort(call.url, {
      method: call.httpMethod,
      headers,
      ...(call.body === undefined ? {} : { body: call.body }),
    });
  };
  const harness: Harness = {
    mf,
    up,
    logs,
    fetch: fetchSort,
    opsStatus: async () => (await probe('ops_status', [])) as Record<string, unknown>,
    opsSetGuard: (input) => probe('ops_guard', [input]),
    opsRunOp: async (input) => (await probe('ops_run', [input])) as Record<string, unknown>,
    opsGetOpRun: async (runId) => (await probe('ops_get', [runId])) as Record<string, unknown>,
    api: createHttpClient(MailsortUiService, send),
    backup: createHttpClient(BackupService, send),
    async mutate(method, path, body) {
      const headers: Record<string, string> = ownerMutationHeaders(ORIGIN);
      if (body !== undefined) headers['content-type'] = 'application/json';
      return fetchSort(path, { method, headers, ...(body === undefined ? {} : { body: JSON.stringify(body) }) });
    },
    async clock(now) {
      up.gmail.clock = () => now;
      await probe('clock', [now]);
    },
    async step(now) {
      up.gmail.clock = () => now;
      return (await probe('step', [now])) as StepResult;
    },
    async tick(now) {
      up.gmail.clock = () => now;
      return (await probe('tick', [now])) as StepResult;
    },
    kv: (key) => probe('kv', [key]),
    drillTick: async (now) => (await probe('drill_tick', [now])) as StepResult,
    drillState: async () => (await probe('drill_state', [])) as Record<string, unknown> | null,
    async tickOf(name, now) {
      const answer = (await probe('tick_of', [name, now])) as { result: StepResult; rows: { n: number }[] };
      return { result: answer.result, passed: answer.rows[0]?.n === 1 };
    },
    persistTo: temp,
    async sql<T>(query: string, ...params: (string | number | null)[]) {
      return (await probe('sql', [query, ...params])) as T[];
    },
    async rows() {
      return (await probe('meter', [])) as { read: number; written: number };
    },
    async storage(path, init) {
      const worker = await mf.getWorker('storage');
      return (await worker.fetch(`http://storage.internal${path}`, init as never)) as unknown as Response;
    },
    async dispose() {
      if (reusable) await giveBack(key, runtime);
      else if (options.persistTo === undefined) await close(runtime);
      else await mf.dispose();
    },
  };
  if (options.backups === true && options.persistTo === undefined && options.unsettled !== true)
    await settleEmpty(harness);
  await harness.clock(T0);
  // Most suites exercise the owner's explicit Claude choice; Codex suites select it through the API.
  if (options.provider !== 'none')
    await harness.sql(
      `INSERT INTO meta (key, value) VALUES ('settings', ?)`,
      JSON.stringify({ classificationProvider: 'claude', classificationIntervalMinutes: 15 }),
    );
  return harness;
}
