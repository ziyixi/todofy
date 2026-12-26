/**
 * workerd harness (docs/design.md §9): bundles src/index.ts with esbuild and runs it in Miniflare as
 * the Worker "home" with a real SQLite HomeState, next to one stub Worker ("apps") with an entrypoint per bound ops-v1
 * app that answers with contracts/ops-v1 fixtures, and an outbound fetch handler that plays the Cloudflare GraphQL API
 * and the Access certs endpoint. All data is synthetic.
 */
import { createHash } from 'node:crypto';
import { mkdtemp, readdir, readFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { build } from 'esbuild';
import { Miniflare, convertV4MiniflareOptions } from 'miniflare';
import { COMPATIBILITY_DATE, readAtOnce, workerBundler } from '../../../../tools/worker-test/worker-test.mts';
import type { OpsApp } from '../../src/api-types.ts';
import { REGISTRY } from '../../src/registry.ts';
import { declaredMethods } from '../contract.ts';

const ROOT = resolve(fileURLToPath(new URL('../..', import.meta.url)));
const CONTRACT = resolve(ROOT, '../../contracts/ops-v1');

export type StubApp = OpsApp;

/** Every ops-v1 app Home binds, with its binding, in registry order: a stub entrypoint each, a new app's included. */
const STUBS: readonly { readonly app: StubApp; readonly binding: string }[] = REGISTRY.entries.flatMap((entry) =>
  entry.status.type === 'ops_v1' ? [{ app: entry.id as StubApp, binding: entry.status.binding }] : [],
);
/** The stub apps, in registry order. */
export const STUB_APPS: readonly StubApp[] = STUBS.map(({ app }) => app);

/** One value per stub app, made by `make` (a fresh one each). */
export function perStubApp<T>(make: (app: StubApp) => T): Record<StubApp, T> {
  return Object.fromEntries(STUB_APPS.map((app) => [app, make(app)])) as Record<StubApp, T>;
}

/** What the "notion-publish" stub's WebsiteSync answers by default: one unchanged daily check. */
export const SYNTHETIC_SYNC = {
  observed_at: '2026-10-01T14:00:00Z',
  next_check_at: '2026-10-02T14:00:00Z',
  last_check: {
    checked_at: '2026-10-01T14:00:00Z',
    decision: 'unchanged',
    run_id: '12001',
    run_url: 'https://github.com/example/cloud/actions/runs/12001',
  },
} as const;

export async function fixture(path: string): Promise<unknown> {
  return JSON.parse(await readFile(join(CONTRACT, 'fixtures', path), 'utf8')) as unknown;
}

/** src/ops-policy.ts's text form of the compiled policy. */
interface PolicyText {
  readonly canonicalJson: (value: unknown) => string;
}

/**
 * src/ops-policy.ts, imported when the suite runs: its own imports name workerd's SQL types, which this suite's Node
 * types (runtime/tsconfig.json) do not have, so it is not part of this suite's type check.
 */
async function policyText(): Promise<PolicyText> {
  return (await import(pathToFileURL(join(ROOT, 'src/ops-policy.ts')).href)) as PolicyText;
}

/**
 * A synthetic policy (option `policy`) the agent may act under once the owner raised its mode on Home
 * (storeAgentMode): test/fixtures/ops-policy.json (none of its values is the private policy's), approved, listing Home's
 * own operations too, compiled as the generator writes it (test/ops-policy-fixture.ts). The operation queue sends the
 * agent's runs only while the agent may act.
 */
export async function agentPolicy(): Promise<string> {
  const { canonicalJson } = await policyText();
  const value = JSON.parse(await readFile(join(ROOT, 'test/fixtures/ops-policy.json'), 'utf8')) as Record<
    string,
    unknown
  > & { ops: unknown[] };
  delete value.sha256;
  value.status = 'approved';
  for (const op of ['refresh', 'canary_run', 'website_sync'])
    value.ops.push({ agent_per_day: 7, app: 'home', effects: [], op, tier: 'T1', undo: 'idempotent' });
  // Home's window of expected usage, with its declared bound (dashboard/app.toml).
  value.ops.push({
    agent_per_day: 7,
    app: 'home',
    effects: [],
    op: 'usage_window',
    tier: 'T1',
    undo: 'expires',
    until_max_hours: 72,
  });
  const sha256 = createHash('sha256').update(canonicalJson(value)).digest('hex');
  return canonicalJson({ ...value, sha256 });
}

/** What opsAgentPolicy adds to the fixture's fix runs. */
export interface FixRunPolicy {
  /** The scheduled task Home starts for a repair (src/guardrails/wake.ts); default: none, so Home wakes nobody. */
  readonly wakeTask?: string;
  /** The day's merges (default: the fixture's one). */
  readonly mergesPerDay?: number;
}

/**
 * The policy (option `policy`) of the suites that call OpsAgentApi or decide on Home's pages: the fixture's synthetic
 * policy as `status`, both switches read-only by default, with `run`'s fix runs.
 */
export async function opsAgentPolicy(status: 'draft' | 'approved', run: FixRunPolicy = {}): Promise<string> {
  const { canonicalJson } = await policyText();
  const value = JSON.parse(await readFile(join(ROOT, 'test/fixtures/ops-policy.json'), 'utf8')) as Record<
    string,
    unknown
  > & { policy: { defaults: Record<string, unknown>; fix_run: Record<string, unknown> } };
  delete value.sha256;
  value.status = status;
  value.policy.defaults = { agent_mode: 'read_only', mcp_command: 'read_only' };
  if (run.wakeTask !== undefined) value.policy.fix_run.wake_task = run.wakeTask;
  if (run.mergesPerDay !== undefined) value.policy.fix_run.merges_per_day = run.mergesPerDay;
  const sha256 = createHash('sha256').update(canonicalJson(value)).digest('hex');
  return canonicalJson({ ...value, sha256 });
}

/** Home's D1 after its migrations, holding the row the Settings workflow writes (src/settings.ts). */
async function pushPolicy(db: Awaited<ReturnType<Miniflare['getD1Database']>>, policy: string): Promise<void> {
  await db
    .prepare(
      'CREATE TABLE settings (name TEXT PRIMARY KEY, body TEXT NOT NULL, revision TEXT NOT NULL, updated_ms INTEGER NOT NULL)',
    )
    .run();
  await db.prepare("INSERT INTO settings VALUES ('ops_policy', ?, 'synthetic', 0)").bind(policy).run();
}

/**
 * Stores the agent mode `value` in HomeState's `state` as of `at` (src/guardrails/switches.ts): allow_t1 as the owner
 * raises it on Home (a policy's default is never above read-only), a lower one as the owner's command leaves it.
 */
export async function storeAgentMode(
  home: QueueProbe,
  value: 'off' | 'read_only' | 'allow_t1',
  at: number,
): Promise<void> {
  const via = value === 'allow_t1' ? 'home' : 'ops_owner';
  await home.probeSelect(
    'INSERT INTO state (key, doc, updated_at) VALUES (?, ?, ?) ON CONFLICT (key) DO UPDATE SET doc = excluded.doc, updated_at = excluded.updated_at',
    'ops_switches',
    JSON.stringify({ agent_mode: { value, at, via, reason: value === 'allow_t1' ? 'synthetic' : 'command' } }),
    at,
  );
}

/** The SQLite file of HomeState's `state` table under a disposed harness's directory (option `persist`). */
export async function stateFile(dir: string): Promise<string> {
  for (const file of (await readdir(dir, { recursive: true })).filter((name) => name.endsWith('.sqlite'))) {
    const db = new DatabaseSync(join(dir, file));
    const found = db.prepare("SELECT 1 FROM sqlite_master WHERE name = 'state'").get() !== undefined;
    db.close();
    if (found) return join(dir, file);
  }
  throw new Error('no HomeState storage');
}

/**
 * Default answers of each stub: healthy apps and a queued/delivered/ok canary. `app` is a plain string so the branches
 * below never exhaust the registry's apps: a new app falls through to the last answer.
 */
export async function defaults(app: string): Promise<Record<string, unknown>> {
  if (app === 'mail-hero') {
    return {
      status: await fixture('OpsStatus/mail-hero-ok.json'),
      setGuard: await fixture('GuardState/normal.json'),
      startCanary: await fixture('StartCanaryResult/queued.json'),
      canaryDelivery: await fixture('CanaryDelivery/delivered.json'),
    };
  }
  if (app === 'notion-publish')
    return { status: await fixture('OpsStatus/notion-publish-ok.json'), getSyncStatus: SYNTHETIC_SYNC };
  // recall has no guard: its setGuard always refuses, and Home never calls it.
  if (app === 'tasks') return { status: await fixture('OpsStatus/tasks-ok.json') };
  if (app === 'model-router')
    return { status: JSON.parse(await readFile(join(ROOT, 'test/fixtures/model-router-ok.json'), 'utf8')) as unknown };
  if (app === 'personal-mcp')
    return { status: JSON.parse(await readFile(join(ROOT, 'test/fixtures/personal-mcp-ok.json'), 'utf8')) as unknown };
  if (app === 'recall') return { status: await fixture('OpsStatus/recall-ok.json') };
  // The links app has no guard either: its setGuard always refuses.
  if (app === 'links') return { status: await fixture('OpsStatus/links-ok.json') };
  // Neither do Storage and the Newsletter console (Home's own synthetic fixtures of their answers).
  if (app === 'storage' || app === 'newsletter-console')
    return { status: JSON.parse(await readFile(join(ROOT, `test/fixtures/${app}-ok.json`), 'utf8')) as unknown };
  if (app === 'fleet' || app === 'newsletter' || app === 'codex-gateway') {
    return { status: await fixture(`OpsStatus/${app}-ok.json`), setGuard: await fixture('GuardState/normal.json') };
  }
  if (app === 'watch' || app === 'mailsort') {
    return { status: await fixture(`OpsStatus/${app}-ok.json`), setGuard: await fixture('GuardState/normal.json') };
  }
  if (app === 'todofy') {
    return {
      status: await fixture('OpsStatus/todofy-ok.json'),
      setGuard: await fixture('GuardState/normal.json'),
      canaryResult: await fixture('CanaryResult/ok.json'),
    };
  }
  // Any other app (one tools/new_app.py made answers status() alone): healthy, with nothing to report.
  const healthy = JSON.parse(await readFile(join(ROOT, 'test/fixtures/newsletter-console-ok.json'), 'utf8')) as Record<
    string,
    unknown
  >;
  return { status: { ...healthy, app } };
}

/** The website relay's own sync contract (proto/website/sync/v1): its WebsiteSync entrypoint's methods, not its Ops's. */
const SYNC_METHODS: readonly string[] = ['getSyncStatus', 'requestSync', 'getSyncRequest'];
const SYNC_ENTRYPOINT = 'WebsiteSync';

/** The stub entrypoint of `app`'s Ops: its name in the one stub Worker. */
const opsEntrypoint = (app: StubApp): string => `Ops_${app.replaceAll('-', '_')}`;

/** test/stubs/ops-stub.js with every app's declared methods (exactly these exist), its default answers and its exports. */
async function stubScript(): Promise<string> {
  const template = await readFile(join(ROOT, 'test/stubs/ops-stub.js'), 'utf8');
  const apps = Object.fromEntries(
    await Promise.all(STUB_APPS.map(async (app) => [app, { defaults: await defaults(app) }] as const)),
  );
  const made = (name: string, app: StubApp, methods: string[]) =>
    `export const ${name} = entrypoint(${JSON.stringify(app)}, ${JSON.stringify(methods)});`;
  return [
    template.replace('const APPS = __APPS__', () => `const APPS = ${JSON.stringify(apps)}`),
    ...STUB_APPS.map((app) =>
      made(
        opsEntrypoint(app),
        app,
        declaredMethods(app).filter((method) => !SYNC_METHODS.includes(method)),
      ),
    ),
    made(SYNC_ENTRYPOINT, 'notion-publish', [...SYNC_METHODS]),
  ].join('\n');
}

/**
 * The modules of this package bundled as Worker scripts, as the release bundles src/index.ts, once per entry and test
 * file. Under Bazel, imports resolve from the test's runfiles (preserveSymlinks): following a source's link into the
 * output tree would find the typecheck target's @ziyixi/proto package there, which a reused output base may hold from
 * another revision.
 */
const bundleEntry = workerBundler(build, ROOT, { mainFields: [], conditions: [], preserveSymlinks: true });

/** The real Worker, bundled once per test file. */
export function bundle(): Promise<string> {
  return bundleEntry();
}

/**
 * The fake BackupObjects Worker module of @ziyixi/backup-copy/testing (option `copies`), loaded by name: that module
 * names Workers types (R2Bucket), which this Node suite does not type-check against (runtime/tsconfig.json).
 */
async function fakeBackupObjectsScript(): Promise<string> {
  const testing: string = '@ziyixi/backup-copy/testing';
  return ((await import(testing)) as { FAKE_BACKUP_OBJECTS_SCRIPT: string }).FAKE_BACKUP_OBJECTS_SCRIPT;
}

/** test/stubs/home-queue-probe.js: the real Worker, with HomeState's probe as its object, bundled once per test file. */
function bundleQueueProbe(): Promise<string> {
  return bundleEntry('test/stubs/home-queue-probe.js');
}

/** test/stubs/op-catalog-probe.js with the client it calls (src/op-catalog-client.ts), bundled once per test file. */
function bundleCatalogProbe(): Promise<string> {
  return bundleEntry('test/stubs/op-catalog-probe.js');
}

export type Outbound = (request: Request) => Response | Promise<Response>;

export interface HarnessOptions {
  /** Vars and secrets of "home" on top of the synthetic defaults. */
  readonly bindings?: Record<string, string>;
  /** The compiled ops policy in Home's D1, as the Settings workflow writes it; default: no D1. */
  readonly policy?: string;
  /** Every outbound fetch of "home" (GraphQL, Access certs); default: 599 so nothing leaves the test. */
  readonly outbound?: Outbound;
  /** Directory of the Durable Object storage, kept after dispose (a later harness reopens it); default: a temp dir removed on dispose. */
  readonly persist?: string;
  /** workerd's DevTools inspector on this port (the CPU test, tools/workerd-cpu); default: none. */
  readonly inspectorPort?: number;
  /**
   * Binds HomeState's backup bucket (BACKUPS, local R2 under the persistence directory): its Alarm then backs it up
   * in real time (test/runtime/backup.test.ts). Default: no bucket, no backup and no Alarm, as before it was bound.
   */
  readonly backups?: boolean;
  /**
   * Adds the worker "storage-copies", a fake BackupObjects (@ziyixi/backup-copy/testing: create-only, its length and
   * content hash checked, every call recorded), and binds it to "home" as BACKUP_COPIES
   * with Home's props: HomeState's Alarm then copies its newest backup into it (test/runtime/second-copy.test.ts,
   * harness.storage()). Default: no binding, no copy.
   */
  readonly copies?: boolean;
  /**
   * Adds the worker "op-catalog-probe" (test/stubs/op-catalog-probe.js): Home's ops.catalog.v1 client over the same
   * service bindings "home" has, which nothing in "home" calls yet (test/runtime/op-catalog.test.ts). Default: none.
   */
  readonly catalogClient?: boolean;
  /**
   * Runs "home" with HomeState's probe as its object (test/stubs/home-queue-probe.js, class HomeQueueProbe): the same
   * Worker and object, whose wall-clock Alarm stays off, with methods to record ledger rows, to run one Alarm at a
   * pinned instant and to pin the instant of the ops agent's calls (harness.queue()). Default: the release's Worker.
   */
  readonly queueProbe?: boolean;
  /**
   * Adds the worker "ops-agent-probe": Personal MCP's two bindings of Home's OpsAgentApi (props role agent and owner),
   * bindings without a role or with a forged one, and OpsReportApi's for a reserved app, a public one and none
   * (test/runtime/ops-agent.test.ts, harness.ops()). Default: none.
   */
  readonly opsAgent?: boolean;
}

/** HomeState's probe (test/stubs/home-queue-probe.js) over RPC. */
export interface QueueProbe {
  probeRecord(rows: readonly Record<string, unknown>[]): Promise<void>;
  probeItem(fields: Record<string, unknown>, now: number): Promise<{ number: number; id: string; etag: string }>;
  /** Pins the instant of the ops agent's calls and reports (null: the wall clock); a redeploy forgets it. */
  probeClock(at: number | null): Promise<void>;
  probeAlarm(now: number): Promise<void>;
  probeArmed(): Promise<number | null>;
  probeRefresh(at: number): Promise<boolean>;
  probeTick(at: number, fail?: boolean): Promise<{ ran: boolean; status: string | null }>;
  probeInterruptedDrift(at: number): Promise<void>;
  probeRetiredAlarm(at: number): Promise<number | null>;
  probeSelect<T = Record<string, unknown>>(query: string, ...bindings: unknown[]): Promise<T[]>;
  probeDoc<T = unknown>(key: string): Promise<T | null>;
  probeObserved(source: string, code: string, at: number): Promise<boolean>;
  probeKv(key: string, value: unknown): Promise<void>;
}

/** One call of Home's ops.catalog.v1 client (src/op-catalog-client.ts) through "op-catalog-probe". */
export type CatalogClientCall =
  | {
      readonly method: 'runOp';
      readonly app: StubApp;
      readonly input: unknown;
      readonly status: unknown;
      readonly now: number;
    }
  | { readonly method: 'getOpRun'; readonly app: StubApp; readonly runId: string; readonly status: unknown };

export type OpsBinding =
  'AGENT' | 'OWNER' | 'NO_ROLE' | 'FORGED_ROLE' | 'LISTED_ROLE' | 'REPORT' | 'REPORT_PUBLIC' | 'REPORT_NO_APP';

/** The bindings of "ops-agent-probe" (option `opsAgent`). */
export const OPS_BINDINGS: Readonly<
  Record<OpsBinding, { name: string; entrypoint: string; props?: Record<string, unknown> }>
> = {
  AGENT: { name: 'home', entrypoint: 'OpsAgentApi', props: { role: 'agent' } },
  OWNER: { name: 'home', entrypoint: 'OpsAgentApi', props: { role: 'owner' } },
  NO_ROLE: { name: 'home', entrypoint: 'OpsAgentApi' },
  FORGED_ROLE: { name: 'home', entrypoint: 'OpsAgentApi', props: { role: 'admin' } },
  LISTED_ROLE: { name: 'home', entrypoint: 'OpsAgentApi', props: { role: ['agent'] } },
  REPORT: { name: 'home', entrypoint: 'OpsReportApi', props: { app: 'synthetic-reserved' } },
  REPORT_PUBLIC: { name: 'home', entrypoint: 'OpsReportApi', props: { app: 'mail-hero' } },
  REPORT_NO_APP: { name: 'home', entrypoint: 'OpsReportApi' },
};

/** The props of Home's BACKUP_COPIES binding (../wrangler.toml), which the fake records with each call. */
export const HOME_COPY_PROPS = { app: 'home', namespace: 'home-copies' } as const;

export const SYNTHETIC_BINDINGS: Readonly<Record<string, string>> = {
  PUBLIC_HOST: 'home.example.com',
  ACCESS_ISSUER: 'https://synthetic.cloudflareaccess.com',
  ACCESS_AUDIENCE: 'a'.repeat(64),
  ACCOUNT_ID: '0'.repeat(32),
  CANARY_UTC_HOUR: '16',
  BUILD_SHA: 'test',
  ACCESS_OWNER: 'owner@example.com',
  ACCESS_OWNER_ALIASES: '',
  CF_ANALYTICS_TOKEN: 'synthetic-analytics-token-000000000000',
};

export interface Harness {
  readonly mf: Miniflare;
  /** A request to "home" (the first worker). */
  fetch(path: string, init?: RequestInit): Promise<Response>;
  /** Runs the cron handler of "home" with this scheduled time. */
  scheduled(at: Date): Promise<void>;
  /** Sets the scenario of each stub named (see test/stubs/ops-stub.js). */
  scenarios(values: Partial<Record<StubApp, Record<string, unknown>>>): Promise<void>;
  /** Drains the stub's call log. */
  calls(app: StubApp): Promise<{ app: StubApp; method: string; args: unknown[] }[]>;
  /** Home's ops.catalog.v1 client's result (needs `catalogClient`). */
  catalog(call: CatalogClientCall): Promise<unknown>;
  /** HomeState's probe (needs `queueProbe`). */
  queue(name?: string): Promise<QueueProbe>;
  /** A request to the fake BackupObjects' own view (needs `copies`): GET /state, /object?key=, POST /fault, /preload?key=. */
  storage(path: string, init?: RequestInit): Promise<Response>;
  /** Calls `method` of "ops-agent-probe"'s binding `binding` (needs `opsAgent`): the value or the rejection's message. */
  ops(binding: OpsBinding, method: string, input: unknown): Promise<{ ok?: unknown; error?: string }>;
  /**
   * Redeploys "home" with these vars on top of the synthetic defaults (and the harness's own), keeping
   * its Durable Object storage: a config change such as CANARY_ENABLED=false between ticks. Every worker
   * restarts, so the stubs lose their scenarios and call logs (drain and set them again).
   */
  rebind(bindings: Record<string, string>): Promise<void>;
  dispose(): Promise<void>;
}

export async function startHarness(options: HarnessOptions = {}): Promise<Harness> {
  const temp = options.persist ?? (await mkdtemp(join(tmpdir(), 'home-dashboard-')));
  const outbound: Outbound = options.outbound ?? (() => new Response('no outbound fetch expected', { status: 599 }));
  const probe = options.catalogClient === true ? await bundleCatalogProbe() : null;
  const fakeCopies = options.copies === true ? await fakeBackupObjectsScript() : null;
  const home = options.queueProbe === true ? await bundleQueueProbe() : await bundle();
  const stubs = { name: 'apps', modules: true, script: await stubScript(), compatibilityDate: COMPATIBILITY_DATE };
  // Each app's binding to its stub's entrypoint, and the relay's WebsiteSync beside notion-publish's.
  const appBindings = {
    ...Object.fromEntries(STUBS.map(({ app, binding }) => [binding, { name: 'apps', entrypoint: opsEntrypoint(app) }])),
    WEBSITE_SYNC: { name: 'apps', entrypoint: SYNC_ENTRYPOINT },
  };
  const configure = (bindings: Record<string, string>): ConstructorParameters<typeof Miniflare>[0] =>
    convertV4MiniflareOptions({
      host: '127.0.0.1',
      port: 0,
      ...(options.inspectorPort === undefined ? {} : { inspectorPort: options.inspectorPort }),
      // Durable Object storage (SQLite files) under temp/do/, kept across rebind() and, with `persist`, across harnesses.
      resourcePersistencePath: temp,
      workers: [
        {
          name: 'home',
          modules: true,
          script: home,
          compatibilityDate: COMPATIBILITY_DATE,
          durableObjects: {
            HOME: { className: options.queueProbe === true ? 'HomeQueueProbe' : 'HomeState', useSQLite: true },
          },
          ...(options.policy === undefined ? {} : { d1Databases: { DB: 'home' } }),
          ...(options.backups === true ? { r2Buckets: { BACKUPS: 'home-backups' } } : {}),
          serviceBindings: {
            ...appBindings,
            ...(fakeCopies === null
              ? {}
              : { BACKUP_COPIES: { name: 'storage-copies', entrypoint: 'BackupObjects', props: HOME_COPY_PROPS } }),
            ASSETS: () =>
              new Response('<!doctype html><title>home</title>', { headers: { 'content-type': 'text/html' } }),
          },
          bindings,
          outboundService: (request: Request) => outbound(request),
        },
        stubs,
        // Storage's BackupObjects, faked (option `copies`): a Worker of its own.
        ...(fakeCopies === null
          ? []
          : [{ name: 'storage-copies', modules: true, script: fakeCopies, compatibilityDate: COMPATIBILITY_DATE }]),
        ...(probe === null
          ? []
          : [
              {
                name: 'op-catalog-probe',
                modules: true,
                script: probe,
                compatibilityDate: COMPATIBILITY_DATE,
                serviceBindings: appBindings,
              },
            ]),
        ...(options.opsAgent === true
          ? [
              {
                name: 'ops-agent-probe',
                modules: true,
                compatibilityDate: COMPATIBILITY_DATE,
                script: `export default { async fetch(request, env) {
            const { binding, method, input } = await request.json()
            try { return Response.json({ ok: await env[binding][method](input) }) }
            catch (error) { return Response.json({ error: error instanceof Error ? error.message : 'not_an_error' }) }
          } }`,
                serviceBindings: { ...OPS_BINDINGS },
              },
            ]
          : []),
      ],
    });
  const base = { ...SYNTHETIC_BINDINGS, ...options.bindings };
  const mf = new Miniflare(configure(base));
  await mf.ready;
  // Home answers its own host only, and the loopback where the dev bypass signs requests in.
  const origin = base['DEV_AUTH_BYPASS'] === 'true' ? 'http://127.0.0.1' : `https://${base['PUBLIC_HOST'] ?? ''}`;
  if (options.policy !== undefined) await pushPolicy(await mf.getD1Database('DB', 'home'), options.policy);
  return {
    mf,
    fetch: (path, init) => readAtOnce(mf.dispatchFetch(`${origin}${path}`, init as never)),
    async scheduled(at) {
      const home = await mf.getWorker('home');
      await home.scheduled({ scheduledTime: at, cron: '*/30 * * * *' });
    },
    async scenarios(values) {
      const apps = await mf.getWorker('apps');
      const response = await apps.fetch('http://apps/__scenarios', { method: 'POST', body: JSON.stringify(values) });
      if (response.status !== 204) throw new Error(`scenarios: ${String(response.status)}`);
    },
    async calls(app) {
      const response = await (await mf.getWorker('apps')).fetch(`http://apps/__calls?app=${app}`);
      return (await response.json()) as { app: StubApp; method: string; args: unknown[] }[];
    },
    async catalog(call) {
      if (probe === null) throw new Error('startHarness({ catalogClient: true }) adds the catalog client');
      const worker = await mf.getWorker('op-catalog-probe');
      return (await worker.fetch('http://probe/', { method: 'POST', body: JSON.stringify(call) })).json();
    },
    async queue(name = 'home-v1') {
      if (options.queueProbe !== true) throw new Error('startHarness({ queueProbe: true }) runs the probe');
      const namespace = await mf.getDurableObjectNamespace('HOME', 'home');
      return namespace.get(namespace.idFromName(name)) as unknown as QueueProbe;
    },
    async storage(path, init) {
      if (options.copies !== true) throw new Error('startHarness({ copies: true }) adds the fake BackupObjects');
      return readAtOnce((await mf.getWorker('storage-copies')).fetch(`http://storage${path}`, init as never));
    },
    async ops(binding, method, input) {
      if (options.opsAgent !== true) throw new Error('startHarness({ opsAgent: true }) adds the ops agent probe');
      const worker = await mf.getWorker('ops-agent-probe');
      return (await (
        await worker.fetch('http://probe/', { method: 'POST', body: JSON.stringify({ binding, method, input }) })
      ).json()) as { ok?: unknown; error?: string };
    },
    async rebind(bindings) {
      await mf.setOptions(configure({ ...base, ...bindings }));
      await mf.ready;
    },
    async dispose() {
      await mf.dispose();
      if (options.persist === undefined) await rm(temp, { recursive: true, force: true });
    },
  };
}
