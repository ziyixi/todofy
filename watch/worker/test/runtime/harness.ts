/**
 * workerd harness (../../../docs/design.md §10): bundles src/index.ts with esbuild and runs it in Miniflare as the Worker
 * "watch" with a real SQLite WatchState, next to
 *   - "probe": calls WatchState.step(now), setClock(now), alarmAt() and sqlForTests() over the object binding (step,
 *     setClock and drillState of the restore drill's scratch object too), and the
 *     named entrypoint Ops of "watch" over a service binding (ops-v1 and ops.catalog.v1, as the dashboard does);
 *   - the outbound service "fake-net": every request the Worker makes goes to FakeSites (../fake-sites.ts), the
 *     synthetic websites, through ./fake-net.ts, which streams each body to the reader as it reads (never ahead of it);
 *     nothing leaves the process tree;
 *   - a fake ASSETS binding (the UI's page) and, when asked, a fake BROWSER binding (each render's page, through
 *     fake-net too, played by the production renderer on a synthetic launcher: ../stubs/browser-state.ts), and the
 *     TASKS binding to "tasks", a stub of Tasks' `TaskInbox` entrypoint (../stubs/tasks-stub.ts);
 *   - when asked, the private buckets EVIDENCE_STORE and BACKUPS, persisted in wrangler's own layout under `persistTo`, so
 *     `wrangler r2 object get --local --persist-to <persistTo>` reads them (tools/backup-restore.ts).
 * DEV_MANUAL_ALARMS=true: no alarm is ever armed and the tests drive the scheduler with explicit clocks; the owner is
 * signed in over loopback http by the dev bypass. All data is synthetic.
 */
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { build } from 'esbuild';
import { Miniflare, convertV4MiniflareOptions } from 'miniflare';
import { FAKE_BACKUP_OBJECTS_SCRIPT } from '@ziyixi/backup-copy/testing';
import { BackupService } from '@ziyixi/proto/common/backup/v1/backup_service_pb';
import { createHttpClient, type HttpCall, type HttpClient } from '@ziyixi/proto/http-client';
import type { ShapeOf } from '@ziyixi/proto/http-transcoder';
import { WatchUiService } from '@ziyixi/proto/watch/ui/v1/watch_ui_service_pb';
import { FakeSites } from '../fake-sites.ts';
import type { FakeParts } from '../stubs/fake-page.ts';
import { FakeNet } from './fake-net.ts';
import {
  COMPATIBILITY_DATE,
  logCapture,
  op,
  ownerMutationHeaders,
  probeCaller,
  readAtOnce,
  workerBundler,
} from '../../../../tools/worker-test/worker-test.mts';

export { op, reasonOf, rejection } from '../../../../tools/worker-test/worker-test.mts';

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '../..');

export const ORIGIN = 'http://127.0.0.1';
/** The Worker that runs WatchState when HarnessOptions.splitObject. */
export const OBJECT_WORKER = 'watch-object';
/** The proxy Workers of ./fake-net.ts: the outbound service, and the fake BROWSER binding. */
const FAKE_NET_WORKER = 'fake-net';
const FAKE_BROWSER_WORKER = 'fake-browser';
export const PUBLIC_HOST = 'watch.example.com';
/** 2026-10-01T00:00:00Z: the tests' first clock. */
export const T0 = Date.parse('2026-10-01T00:00:00Z');
export const MINUTE = 60_000;
export const HOUR = 60 * MINUTE;
export const DAY = 24 * HOUR;

export const SYNTHETIC_BINDINGS: Readonly<Record<string, string>> = {
  PUBLIC_HOST,
  ACCESS_ISSUER: 'https://synthetic.cloudflareaccess.com',
  ACCESS_AUDIENCE: 'b'.repeat(64),
  BUILD_SHA: 'test',
  ACCESS_OWNER: 'owner@example.com',
  ACCESS_OWNER_ALIASES: '',
  DEV_AUTH_BYPASS: 'true',
  DEV_MANUAL_ALARMS: 'true',
  // Far above any fake answer on a busy machine; the case of a slow answer sets its own.
  DEV_FETCH_TIMEOUT_MS: '10000',
};

/** The page the fake ASSETS serves for every path (the real one is web/dist/index.html). */
export const TEST_PAGE =
  '<!doctype html><html><head><script type="module" src="/assets/app.js"></script></head><body><div id="app"></div></body></html>';

const workerBundle = workerBundler(build, ROOT, {
  platform: 'browser',
  mainFields: ['browser', 'module', 'main'],
  loader: { '.txt': 'text' },
  external: ['cloudflare:workers', 'node:buffer', 'node:fs', 'node:path'],
});

/** What the fake browser answers: the HTML of a URL, the milliseconds it reports, where it ended up, or a 429. */
export interface FakeBrowser {
  /** The page as its site sends it (a block is read from `parts`). */
  pages: Map<string, string>;
  /** What the program inside the page (../../page) answers about it. */
  parts: Map<string, FakeParts>;
  /** The URL the render ended on (`x-final-url`), when it is not the one asked for. */
  finalUrls: Map<string, string>;
  msUsed: number;
  quota: boolean;
  calls: string[];
}

export interface HarnessOptions {
  /** Bind a local private R2 bucket for captured evidence. */
  readonly evidence?: boolean;
  /** Bind a local private R2 bucket for the daily backups (BACKUPS). */
  readonly backups?: boolean;
  /** Leaves a store with BACKUPS as it starts, empty and yet to look for its backup; otherwise it looked and found none. */
  readonly unsettled?: boolean;
  /** Bind BACKUP_COPIES to a fake BackupObjects (the worker `storage`, @ziyixi/backup-copy/testing). */
  readonly copies?: boolean;
  /** Persist into this directory (made by the caller, deleted by dispose) instead of a new one: buckets prepared there. */
  readonly persistTo?: string;
  readonly bindings?: Record<string, string>;
  /** Bind a fake BROWSER, rendered through puppeteerRenderer on a synthetic launcher (../stubs/browser-state.ts). */
  readonly browser?: boolean;
  /** Bind TASKS to the stub of Tasks' TaskInbox entrypoint (the notification sink is then on). */
  readonly tasks?: boolean;
  /** Extra outbound routes by URL (the Access certs endpoint), before FakeSites. */
  readonly routes?: Map<string, () => Response>;
  /** Opens workerd's DevTools inspector on this port (./cpu.test.ts). */
  readonly inspectorPort?: number;
  /**
   * Runs WatchState in a Worker of its own ("watch-object", the same bundle), as Cloudflare runs a Durable Object apart
   * from the Worker that calls it: the CPU test then measures the fetch handler and the object in separate isolates.
   */
  readonly splitObject?: boolean;
}

export interface Harness {
  readonly mf: Miniflare;
  /** wrangler's `--persist-to` for this instance's local buckets. */
  readonly persistTo: string;
  readonly sites: FakeSites;
  readonly browser: FakeBrowser;
  /** The Worker's log lines (console output). */
  readonly logs: string[];
  /** What the TaskInbox stub answers next (`tasks: true`; ../stubs/tasks-stub.ts Scenario). */
  tasks(scenario: { create?: 'create' | 'throw' | 'lose' | 'daily_limit'; day?: string }): Promise<void>;
  /** The request IDs sent since the last call, every task created (its request) and the inputs refused (`tasks: true`). */
  tasksState(): Promise<{
    invalid: number;
    calls: string[];
    tasks: {
      request_id: string;
      title: string;
      description?: string;
      subtasks?: { title: string; description?: string }[];
    }[];
  }>;
  /**
   * A WatchState addressed by another name than the Worker's: its armed alarm, after an owner API call when `call` (which
   * arms one when none is set).
   */
  named(name: string, call: boolean): Promise<{ status: number; alarm: number | null }>;
  /** ops-v1 over the Ops entrypoint, as the dashboard calls it (a rejection's message is its error code). */
  opsStatus(): Promise<unknown>;
  opsSetGuard(input: unknown): Promise<unknown>;
  /** ops.catalog.v1 over the same entrypoint (a rejection's message is its error code). */
  opsRunOp(input: unknown): Promise<unknown>;
  opsGetOpRun(runId: unknown): Promise<unknown>;
  /** A request to "watch" over loopback http. */
  fetch(path: string, init?: RequestInit): Promise<Response>;
  /** WatchUiService through the shared typed client, exactly as the UI calls it (CSRF and Origin on mutations). */
  readonly api: HttpClient<ShapeOf<typeof WatchUiService>>;
  /** The app's own backup, common.backup.v1's BackupService, through the same client and gates. */
  readonly backup: HttpClient<ShapeOf<typeof BackupService>>;
  serviceFetch(path: string, init?: RequestInit, access?: string): Promise<Response>;
  /** A raw request with the CSRF token and the loopback Origin. */
  mutate(method: 'POST' | 'PATCH' | 'DELETE', path: string, body?: unknown): Promise<Response>;
  /** Sets the clock the owner API reads. */
  clock(now: number): Promise<void>;
  /** One scheduler pass at `now`. */
  step(now: number): Promise<{
    next: number;
    outcomes?: Record<string, number>;
    requests?: number;
    left?: number;
    error?: string;
    job?: string;
  }>;
  /**
   * The restore drill's scratch object (src/restore.ts DRILL_OBJECT, a WatchState the Worker never addresses): one of its
   * steps (`next` null once its drill ended: no alarm), its drill's state (drillState) and its clock.
   */
  drillStep(now: number): Promise<{ next: number | null; job?: string }>;
  drillState(): Promise<unknown>;
  drillClock(now: number): Promise<void>;
  /** Steps from `now` while the next pass is due within `horizon` (a minute: what a budget left); returns the last clock. */
  run(now: number, horizon?: number, max?: number): Promise<number>;
  alarmAt(): Promise<number | null>;
  sql<T = Record<string, unknown>>(query: string, ...params: (string | number | null)[]): Promise<T[]>;
  /** One value of WatchState's KV storage, or null: the backup's state and its restore's (@ziyixi/backup-kit). */
  kv(key: string): Promise<unknown>;
  /** The SQLite rows WatchState read and wrote since the last call (`sql` itself not counted). */
  rows(): Promise<{ read: number; written: number }>;
  /** The fake BackupObjects' view (`copies: true`): GET /state, /object?key=. */
  storage(path: string, init?: RequestInit): Promise<Response>;
  dispose(): Promise<void>;
}

export async function startHarness(options: HarnessOptions = {}): Promise<Harness> {
  const temp = options.persistTo ?? (await mkdtemp(join(tmpdir(), 'watch-runtime-')));
  const script = await workerBundle(options.browser === true ? 'test/stubs/browser-state.ts' : 'src/index.ts');
  const tasksScript = options.tasks === true ? await workerBundle('test/stubs/tasks-stub.ts') : '';
  const sites = new FakeSites();
  const browser: FakeBrowser = {
    pages: new Map(),
    parts: new Map(),
    finalUrls: new Map(),
    msUsed: 20_000,
    quota: false,
    calls: [],
  };
  const { logs, handleStructuredLogs } = logCapture();
  const outbound = new FakeNet(async (request) => options.routes?.get(request.url)?.() ?? sites.handle(request));
  const fakeBrowser = new FakeNet(async (request) => {
    const { url } = await request.json<{ url: string }>();
    browser.calls.push(url);
    if (browser.quota) return new Response('rate limited', { status: 429 });
    const html = browser.pages.get(url);
    if (html === undefined)
      return new Response('', {
        status: 200,
        headers: { 'x-page-status': '404', 'x-browser-ms-used': String(browser.msUsed) },
      });
    const finalUrl = browser.finalUrls.get(url);
    return new Response(html, {
      headers: {
        'content-type': 'text/html; charset=utf-8',
        // As text: a header holds ASCII only.
        'x-page-parts': encodeURIComponent(JSON.stringify(browser.parts.get(url) ?? {})),
        'x-page-status': '200',
        'x-browser-ms-used': String(browser.msUsed),
        ...(finalUrl === undefined ? {} : { 'x-final-url': finalUrl }),
      },
    });
  });
  const bindings = { ...SYNTHETIC_BINDINGS, ...options.bindings };
  // The production bucket names (watch/wrangler.toml), which wrangler's --local commands address.
  const r2Buckets = {
    ...(options.evidence === true ? { EVIDENCE_STORE: 'watch-evidence' } : {}),
    ...(options.backups === true ? { BACKUPS: 'watch-backups' } : {}),
  };
  // As watch/wrangler.toml binds it: Storage's BackupObjects with Watch's props, here the fake worker `storage`.
  const copies =
    options.copies === true
      ? {
          BACKUP_COPIES: {
            name: 'storage',
            entrypoint: 'BackupObjects',
            props: { app: 'watch', namespace: 'watch-copies' },
          },
        }
      : {};
  const mf = new Miniflare(
    convertV4MiniflareOptions({
      handleStructuredLogs,
      host: '127.0.0.1',
      port: 0,
      // wrangler's own layout, so `--local --persist-to <persistTo>` reads the same buckets (tools/backup-restore.ts).
      resourcePersistencePath: join(temp, 'v3'),
      ...(options.inspectorPort === undefined ? {} : { inspectorPort: options.inspectorPort }),
      workers: [
        {
          name: 'watch',
          modules: true,
          script,
          compatibilityDate: COMPATIBILITY_DATE,
          compatibilityFlags: ['nodejs_compat'],
          ...(Object.keys(r2Buckets).length > 0 ? { r2Buckets } : {}),
          durableObjects: {
            WATCH: {
              className: 'WatchState',
              useSQLite: true,
              // The test's clock lives in the object's memory, which workerd drops after ten idle seconds.
              unsafePreventEviction: true,
              ...(options.splitObject === true ? { scriptName: OBJECT_WORKER } : {}),
            },
          },
          serviceBindings: {
            ASSETS: () => new Response(TEST_PAGE, { headers: { 'content-type': 'text/html; charset=utf-8' } }),
            ...(options.browser === true ? { BROWSER: FAKE_BROWSER_WORKER } : {}),
            // As watch/wrangler.toml binds it: Tasks' TaskInbox entrypoint, for source watch only.
            ...(options.tasks === true
              ? { TASKS: { name: 'tasks', entrypoint: 'TaskInbox', props: { source: 'watch' } } }
              : {}),
            ...copies,
          },
          bindings,
          outboundService: FAKE_NET_WORKER,
        },
        ...(options.tasks === true
          ? [{ name: 'tasks', modules: true, script: tasksScript, compatibilityDate: COMPATIBILITY_DATE }]
          : []),
        ...(options.copies === true
          ? [
              {
                name: 'storage',
                modules: true,
                script: FAKE_BACKUP_OBJECTS_SCRIPT,
                compatibilityDate: COMPATIBILITY_DATE,
              },
            ]
          : []),
        ...(options.splitObject === true
          ? [
              {
                name: OBJECT_WORKER,
                modules: true,
                script,
                compatibilityDate: COMPATIBILITY_DATE,
                compatibilityFlags: ['nodejs_compat'],
                ...(Object.keys(r2Buckets).length > 0 ? { r2Buckets } : {}),
                durableObjects: { WATCH: { className: 'WatchState', useSQLite: true, unsafePreventEviction: true } },
                serviceBindings: { ASSETS: () => new Response('', { status: 404 }), ...copies },
                bindings,
                outboundService: FAKE_NET_WORKER,
              },
            ]
          : []),
        outbound.worker(FAKE_NET_WORKER),
        ...(options.browser === true ? [fakeBrowser.worker(FAKE_BROWSER_WORKER)] : []),
        {
          name: 'probe',
          modules: true,
          compatibilityDate: COMPATIBILITY_DATE,
          durableObjects: {
            WATCH: {
              className: 'WatchState',
              scriptName: options.splitObject === true ? OBJECT_WORKER : 'watch',
              useSQLite: true,
            },
          },
          // The dashboard's view: the named entrypoint Ops of "watch" (ops-v1), as dashboard/wrangler.toml binds it.
          serviceBindings: {
            OPS: { name: 'watch', entrypoint: 'Ops' },
            WATCH_READ: { name: 'watch', entrypoint: 'WatchApi', props: { access: 'read' } },
            WATCH_WRITE: { name: 'watch', entrypoint: 'WatchApi', props: { access: 'read-write' } },
            WATCH_DENIED: { name: 'watch', entrypoint: 'WatchApi', props: {} },
          },
          script: `export default { async fetch(request, env) {
            const { op, args } = await request.json()
            if (op === 'watch_api') {
              const binding = args[0] === 'read' ? env.WATCH_READ : args[0] === 'read-write' ? env.WATCH_WRITE : env.WATCH_DENIED
              return binding.fetch(args[1], args[2])
            }
            const stub = env.WATCH.get(env.WATCH.idFromName('watch-v1'))
            const drill = env.WATCH.get(env.WATCH.idFromName('restore-drill-own'))
            try {
              if (op === 'drill_step') return Response.json({ ok: await drill.step(args[0]) })
              if (op === 'drill_state') return Response.json({ ok: await drill.drillState() })
              if (op === 'drill_clock') return Response.json({ ok: await drill.setClock(args[0]) ?? null })
              if (op === 'step') return Response.json({ ok: await stub.step(args[0]) })
              if (op === 'clock') return Response.json({ ok: await stub.setClock(args[0]) ?? null })
              if (op === 'alarm') return Response.json({ ok: await stub.alarmAt() })
              if (op === 'sql') return Response.json({ ok: await stub.sqlForTests(...args) })
              if (op === 'kv') return Response.json({ ok: await stub.kvForTests(args[0]) })
              if (op === 'meter') return Response.json({ ok: await stub.takeRowMeter() })
              if (op === 'ops_status') return Response.json({ ok: await env.OPS.status() })
              if (op === 'ops_guard') return Response.json({ ok: await env.OPS.setGuard(args[0]) })
              if (op === 'ops_run') return Response.json({ ok: await env.OPS.runOp(args[0]) })
              if (op === 'ops_get') return Response.json({ ok: await env.OPS.getOpRun(args[0]) })
              if (op === 'named') {
                const other = env.WATCH.get(env.WATCH.idFromName(args[0]))
                let status = 0
                if (args[1]) {
                  const response = await other.fetch('https://watch.internal/api/v1/serviceStatus')
                  await response.body?.cancel()
                  status = response.status
                }
                return Response.json({ ok: { status, alarm: await other.alarmAt() } })
              }
              return Response.json({ error: 'unknown op' })
            } catch (error) { return Response.json({ error: error instanceof Error ? error.message : 'not_an_error' }) }
          } }`,
        },
      ],
    }),
  );
  await mf.ready;
  const probe = probeCaller(mf, 'probe');
  const fetchWatch = (path: string, init?: RequestInit) =>
    readAtOnce(mf.dispatchFetch(`${ORIGIN}${path}`, { redirect: 'manual', ...init } as never));
  const send = async (call: HttpCall) => {
    const headers: Record<string, string> = {};
    if (call.httpMethod !== 'GET') {
      Object.assign(headers, ownerMutationHeaders(ORIGIN));
    }
    if (call.body !== undefined) headers['content-type'] = 'application/json';
    return fetchWatch(call.url, {
      method: call.httpMethod,
      headers,
      ...(call.body === undefined ? {} : { body: call.body }),
    });
  };
  const harness: Harness = {
    mf,
    persistTo: temp,
    sites,
    browser,
    logs,
    fetch: fetchWatch,
    named: async (name, call) => (await probe('named', [name, call])) as { status: number; alarm: number | null },
    opsStatus: () => probe('ops_status', []),
    opsSetGuard: (input) => probe('ops_guard', [input]),
    opsRunOp: (input) => probe('ops_run', [input]),
    opsGetOpRun: (runId) => probe('ops_get', [runId]),
    async tasks(scenario) {
      const response = await (
        await mf.getWorker('tasks')
      ).fetch('http://stub/__scenario', { method: 'POST', body: JSON.stringify(scenario) });
      if (response.status !== 204) throw new Error('tasks scenario');
    },
    async tasksState() {
      const response = await (await mf.getWorker('tasks')).fetch('http://stub/__state');
      return (await response.json()) as Awaited<ReturnType<Harness['tasksState']>>;
    },
    api: createHttpClient(WatchUiService, send),
    backup: createHttpClient(BackupService, send),
    async serviceFetch(path, init = {}, access = 'read-write') {
      const worker = await mf.getWorker('probe');
      return worker.fetch('http://probe/', {
        method: 'POST',
        body: JSON.stringify({ op: 'watch_api', args: [access, `https://watch.internal${path}`, init] }),
      }) as unknown as Promise<Response>;
    },
    async mutate(method, path, body) {
      const headers: Record<string, string> = ownerMutationHeaders(ORIGIN);
      if (body !== undefined) headers['content-type'] = 'application/json';
      return fetchWatch(path, { method, headers, ...(body === undefined ? {} : { body: JSON.stringify(body) }) });
    },
    async clock(now) {
      await probe('clock', [now]);
    },
    async step(now) {
      return (await probe('step', [now])) as Awaited<ReturnType<Harness['step']>>;
    },
    async drillStep(now) {
      return (await probe('drill_step', [now])) as Awaited<ReturnType<Harness['drillStep']>>;
    },
    drillState: () => probe('drill_state', []),
    async drillClock(now) {
      await probe('drill_clock', [now]);
    },
    async run(now, horizon = MINUTE, max = 50) {
      let at = now;
      for (let steps = 0; steps < max; steps++) {
        const { next } = await harness.step(at);
        if (next - at > horizon) return at;
        at = Math.max(at, next);
      }
      throw new Error(`scheduler still busy after ${String(max)} passes`);
    },
    async alarmAt() {
      return (await probe('alarm', [])) as number | null;
    },
    async sql<T>(query: string, ...params: (string | number | null)[]) {
      return (await probe('sql', [query, ...params])) as T[];
    },
    kv: (key) => probe('kv', [key]),
    async rows() {
      return (await probe('meter', [])) as { read: number; written: number };
    },
    async storage(path, init) {
      return (await (
        await mf.getWorker('storage')
      ).fetch(`http://storage.internal${path}`, init as never)) as unknown as Response;
    },
    async dispose() {
      await mf.dispose();
      await rm(temp, { recursive: true, force: true });
    },
  };
  await settleEmpty(harness, options);
  await harness.clock(T0);
  return harness;
}

/**
 * The first steps of a new object, whose bucket and second copy hold nothing to restore; a day before the tests' first
 * clock, so that the first daily backup is due at it.
 */
async function settleEmpty(harness: Harness, options: HarnessOptions): Promise<void> {
  if (options.backups !== true || options.unsettled === true) return;
  const settled = async () => ((await harness.kv('restore_checked')) as { done?: boolean } | null)?.done === true;
  for (let step = 0; !(await settled()); step++) {
    if (step > 10) throw new Error('the new object did not settle');
    await harness.step(T0 - DAY + step * 1000);
  }
}

/** Deletes every watch (between tests that share a harness) and forgets the fake sites' routes and requests. */
export async function resetWatches(h: Harness): Promise<void> {
  const { watches } = await h.api.listWatches({});
  for (const watch of watches) await h.api.deleteWatch({ name: watch.name, requestId: op() });
  h.sites.reset();
}

/** The watch's row in WatchState's SQLite (scheduler state the API does not show). */
export async function watchRow(h: Harness, id: string): Promise<Record<string, unknown>> {
  const [row] = await h.sql('SELECT * FROM watches WHERE id = ?', id);
  if (row === undefined) throw new Error(`no watch ${id}`);
  return row;
}

/** WatchUiService client over the private WatchApi service binding. */
export function privateClient(harness: Harness): HttpClient<ShapeOf<typeof WatchUiService>> {
  return createHttpClient(WatchUiService, (call) =>
    harness.serviceFetch(call.url, {
      method: call.httpMethod,
      ...(call.body === undefined ? {} : { headers: { 'content-type': 'application/json' }, body: call.body }),
    }),
  );
}

/** Every table a backup holds, as SQL literals per row (BLOBs and types exactly). */
export async function dump(h: Pick<Harness, 'sql'>): Promise<Record<string, string[]>> {
  const out: Record<string, string[]> = {};
  const names = await h.sql<{ name: string }>(
    `SELECT name FROM sqlite_master WHERE type = 'table' AND name NOT GLOB '_cf_*' AND name NOT GLOB '__cf_*' ORDER BY name`,
  );
  for (const { name } of names) {
    if (name === 'backup_evidence' || name === 'captures' || name === 'previews') continue;
    const columns = (await h.sql<{ name: string }>(`PRAGMA table_info("${name}")`)).map((row) => row.name);
    const rows = await h.sql(
      `SELECT ${columns.map((column) => `quote("${column}") AS "${column}"`).join(', ')} FROM "${name}"`,
    );
    out[name] = rows
      .map((row) => JSON.stringify(row))
      .filter((row) => !/"key":"'schema_version'"/.test(row))
      .sort();
  }
  return out;
}
