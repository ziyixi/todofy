/**
 * workerd harness (docs/design.md §9): bundles src/index.ts with esbuild and runs it in Miniflare as
 * the Worker "home" with a real SQLite HomeState, next to stub "mail-hero", "todofy", "watch", "fleet", "newsletter",
 * "notion-publish" (and the other ops-v1 apps') Workers whose `Ops` entrypoints answer with contracts/ops-v1 fixtures,
 * and an outbound fetch handler that plays the Cloudflare GraphQL API and the Access certs endpoint. All data is
 * synthetic.
 */
import { createHash } from 'node:crypto';
import { mkdtemp, readFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { build } from 'esbuild';
import { Miniflare, convertV4MiniflareOptions } from 'miniflare';
import type { OpsApp } from '../../src/api-types.ts';
import { declaredMethods } from '../contract.ts';

const ROOT = resolve(fileURLToPath(new URL('../..', import.meta.url)));
const CONTRACT = resolve(ROOT, '../../contracts/ops-v1');

export type StubApp = OpsApp;

/** What the "notion-publish" stub's WebsiteSync answers by default: one unchanged daily check. */
export const SYNTHETIC_SYNC = {
  observed_at: '2026-10-01T14:00:00Z',
  next_check_at: '2026-10-02T14:00:00Z',
  last_check: { checked_at: '2026-10-01T14:00:00Z', decision: 'unchanged', run_id: '12001', run_url: 'https://github.com/example/cloud/actions/runs/12001' },
} as const;

/** The methods of `app`'s Ops entrypoint (the generated services it implements): the stubs expose exactly these. */
export function declaredMethodsOf(app: StubApp): string[] {
  return declaredMethods(app);
}

export async function fixture(path: string): Promise<unknown> {
  return JSON.parse(await readFile(join(CONTRACT, 'fixtures', path), 'utf8')) as unknown;
}

/** src/ops-policy.ts's text form of the compiled policy. */
interface PolicyText {
  readonly canonicalJson: (value: unknown) => string;
  readonly splitOpsPolicy: (raw: string) => Record<string, string>;
}

/**
 * src/ops-policy.ts, imported when the suite runs: its own imports name workerd's SQL types, which this suite's Node
 * types (runtime/tsconfig.json) do not have, so it is not part of this suite's type check.
 */
async function policyText(): Promise<PolicyText> {
  return await import(pathToFileURL(join(ROOT, 'src/ops-policy.ts')).href) as PolicyText;
}

/**
 * OPS_POLICY's secrets for a synthetic policy the agent may act under once the owner raised its mode on Home
 * (storeAgentMode): test/fixtures/ops-policy.json (none of its values is the private policy's), approved, listing Home's
 * own operations too, compiled as the generator writes it (test/ops-policy-fixture.ts). The operation queue sends the
 * agent's runs only while the agent may act.
 */
export async function agentPolicyBindings(): Promise<Record<string, string>> {
  const { canonicalJson, splitOpsPolicy } = await policyText();
  const value = JSON.parse(await readFile(join(ROOT, 'test/fixtures/ops-policy.json'), 'utf8')) as Record<string, unknown> & { ops: unknown[] };
  delete value.sha256;
  value.status = 'approved';
  for (const op of ['refresh', 'canary_run', 'website_sync']) value.ops.push({ agent_per_day: 7, app: 'home', effects: [], op, tier: 'T1', undo: 'idempotent' });
  // Home's window of expected usage, with its declared bound (dashboard/app.toml).
  value.ops.push({ agent_per_day: 7, app: 'home', effects: [], op: 'usage_window', tier: 'T1', undo: 'expires', until_max_hours: 72 });
  const sha256 = createHash('sha256').update(canonicalJson(value)).digest('hex');
  return splitOpsPolicy(canonicalJson({ ...value, sha256 }));
}

/**
 * OPS_POLICY's secrets for OpsAgentApi's suite (runtime/ops-agent.test.ts): the fixture's synthetic policy as `status`,
 * its ops rounds and fix runs open all day (two slots of twelve hours: the entrypoints take the wall clock), both
 * switches read-only by default.
 */
export async function opsAgentPolicyBindings(status: 'draft' | 'approved'): Promise<Record<string, string>> {
  const { canonicalJson, splitOpsPolicy } = await policyText();
  const value = JSON.parse(await readFile(join(ROOT, 'test/fixtures/ops-policy.json'), 'utf8')) as Record<string, unknown> & {
    policy: { windows: Record<string, unknown>; defaults: Record<string, unknown> };
  };
  delete value.sha256;
  value.status = status;
  const allDay = { at: ['01:10', '13:10'], open_before_minutes: 0, close_after_minutes: 720 };
  value.policy.windows = { ...value.policy.windows, ops_round: allDay, fix_run: allDay };
  value.policy.defaults = { agent_mode: 'read_only', mcp_command: 'read_only' };
  const sha256 = createHash('sha256').update(canonicalJson(value)).digest('hex');
  return splitOpsPolicy(canonicalJson({ ...value, sha256 }));
}

/**
 * Stores the agent mode `value` in HomeState's `state` as of `at` (src/guardrails/switches.ts): allow_t1 as the owner
 * raises it on Home (a policy's default is never above read-only), a lower one as the owner's command leaves it.
 */
export async function storeAgentMode(home: QueueProbe, value: 'off' | 'read_only' | 'allow_t1', at: number): Promise<void> {
  const via = value === 'allow_t1' ? 'home' : 'ops_owner';
  await home.probeSelect('INSERT INTO state (key, doc, updated_at) VALUES (?, ?, ?) ON CONFLICT (key) DO UPDATE SET doc = excluded.doc, updated_at = excluded.updated_at',
    'ops_switches', JSON.stringify({ agent_mode: { value, at, via, reason: value === 'allow_t1' ? 'synthetic' : 'command' } }), at);
}

/** Default answers of each stub: healthy apps and a queued/delivered/ok canary. */
async function defaults(app: StubApp): Promise<Record<string, unknown>> {
  if (app === 'mail-hero') {
    return {
      status: await fixture('OpsStatus/mail-hero-ok.json'),
      setGuard: await fixture('GuardState/normal.json'),
      startCanary: await fixture('StartCanaryResult/queued.json'),
      canaryDelivery: await fixture('CanaryDelivery/delivered.json'),
    };
  }
  if (app === 'notion-publish') return { status: await fixture('OpsStatus/notion-publish-ok.json'), getSyncStatus: SYNTHETIC_SYNC };
  // recall has no guard: its setGuard always refuses, and Home never calls it.
  if (app === 'tasks') return { status: await fixture('OpsStatus/tasks-ok.json') };
  if (app === 'model-router') return { status: JSON.parse(await readFile(join(ROOT, 'test/fixtures/model-router-ok.json'), 'utf8')) as unknown };
  if (app === 'personal-mcp') return { status: JSON.parse(await readFile(join(ROOT, 'test/fixtures/personal-mcp-ok.json'), 'utf8')) as unknown };
  if (app === 'recall') return { status: await fixture('OpsStatus/recall-ok.json') };
  // The links app has no guard either: its setGuard always refuses.
  if (app === 'links') return { status: await fixture('OpsStatus/links-ok.json') };
  // Neither do Storage and the Newsletter console (Home's own synthetic fixtures of their answers).
  if (app === 'storage' || app === 'newsletter-console') return { status: JSON.parse(await readFile(join(ROOT, `test/fixtures/${app}-ok.json`), 'utf8')) as unknown };
  if (app === 'fleet' || app === 'newsletter' || app === 'codex-gateway') {
    return { status: await fixture(`OpsStatus/${app}-ok.json`), setGuard: await fixture('GuardState/normal.json') };
  }
  if (app === 'watch' || app === 'mailsort') {
    return { status: await fixture(`OpsStatus/${app}-ok.json`), setGuard: await fixture('GuardState/normal.json') };
  }
  return {
    status: await fixture('OpsStatus/todofy-ok.json'),
    setGuard: await fixture('GuardState/normal.json'),
    canaryResult: await fixture('CanaryResult/ok.json'),
  };
}

async function stubScript(app: StubApp): Promise<string> {
  const template = await readFile(join(ROOT, 'test/stubs/ops-stub.js'), 'utf8');
  return template
    .replace('const APP = __APP__', `const APP = ${JSON.stringify(app)}`)
    .replace('const METHODS = __METHODS__', `const METHODS = ${JSON.stringify(declaredMethodsOf(app))}`)
    .replace('const DEFAULTS = __DEFAULTS__', `const DEFAULTS = ${JSON.stringify(await defaults(app))}`);
}

/**
 * One module of this package bundled as a Worker script, as the release bundles src/index.ts. Under Bazel, imports
 * resolve from the test's runfiles (preserveSymlinks): following a source's link into the output tree would find the
 * typecheck target's @ziyixi/proto package there, which a reused output base may hold from another revision.
 */
function bundleEntry(entry: string): Promise<string> {
  return build({
    ...(process.env.TEST_SRCDIR ? { nodePaths: [`${process.cwd()}/node_modules`], preserveSymlinks: true } : {}),
    entryPoints: [join(ROOT, entry)],
    bundle: true,
    format: 'esm',
    platform: 'neutral',
    target: 'es2024',
    external: ['cloudflare:workers'],
    write: false,
    logLevel: 'silent',
  }).then((result) => {
    const output = result.outputFiles[0];
    if (!output) throw new Error('esbuild produced no output');
    return output.text;
  });
}

let bundled: Promise<string> | undefined;
/** The real Worker, bundled once per test file. */
export function bundle(): Promise<string> {
  bundled ??= bundleEntry('src/index.ts');
  return bundled;
}

/**
 * The fake BackupObjects Worker module of @ziyixi/backup-copy/testing (option `copies`), loaded by name: that module
 * names Workers types (R2Bucket), which this Node suite does not type-check against (runtime/tsconfig.json).
 */
async function fakeBackupObjectsScript(): Promise<string> {
  const testing: string = '@ziyixi/backup-copy/testing';
  return ((await import(testing)) as { FAKE_BACKUP_OBJECTS_SCRIPT: string }).FAKE_BACKUP_OBJECTS_SCRIPT;
}

let queueProbe: Promise<string> | undefined;
/** test/stubs/home-queue-probe.js: the real Worker, with HomeState's probe as its object, bundled once per test file. */
function bundleQueueProbe(): Promise<string> {
  queueProbe ??= bundleEntry('test/stubs/home-queue-probe.js');
  return queueProbe;
}

let catalogProbe: Promise<string> | undefined;
/** test/stubs/op-catalog-probe.js with the client it calls (src/op-catalog-client.ts), bundled once per test file. */
function bundleCatalogProbe(): Promise<string> {
  catalogProbe ??= bundleEntry('test/stubs/op-catalog-probe.js');
  return catalogProbe;
}

export type Outbound = (request: Request) => Response | Promise<Response>;

export interface HarnessOptions {
  /** Vars and secrets of "home" on top of the synthetic defaults. */
  readonly bindings?: Record<string, string>;
  /** Every outbound fetch of "home" (GraphQL, Access certs); default: 599 so nothing leaves the test. */
  readonly outbound?: Outbound;
  /** Directory of the Durable Object storage, kept after dispose (a later harness reopens it); default: a temp dir removed on dispose. */
  readonly persist?: string;
  /** workerd's DevTools inspector on this port (the CPU test, tools/workerd-cpu); default: none. */
  readonly inspectorPort?: number;
  /**
   * Binds HomeState's backup bucket (HOME_BACKUPS, local R2 under the persistence directory): its Alarm then backs it up
   * in real time (test/runtime/backup.test.ts). Default: no bucket, no backup and no Alarm, as before it was bound.
   */
  readonly backups?: boolean;
  /**
   * Adds the worker "storage-copies", a fake BackupObjects (@ziyixi/backup-copy/testing: create-only, its length and
   * content hash checked, every call recorded) beside the Ops stub "storage", and binds it to "home" as BACKUP_COPIES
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
   * Worker and object, whose wall-clock Alarm stays off, with methods to record ledger rows and to run one Alarm at a
   * pinned instant (test/runtime/op-queue.test.ts, harness.queue()). Default: the release's Worker.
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
  probeAlarm(now: number): Promise<void>;
  probeArmed(): Promise<number | null>;
  probeSelect<T = Record<string, unknown>>(query: string, ...bindings: unknown[]): Promise<T[]>;
  probeDoc<T = unknown>(key: string): Promise<T | null>;
  probeObserved(source: string, code: string, at: number): Promise<boolean>;
  probeKv(key: string, value: unknown): Promise<void>;
}

/** One call of Home's ops.catalog.v1 client (src/op-catalog-client.ts) through "op-catalog-probe". */
export type CatalogClientCall =
  | { readonly method: 'runOp'; readonly app: StubApp; readonly input: unknown; readonly status: unknown; readonly now: number }
  | { readonly method: 'getOpRun'; readonly app: StubApp; readonly runId: string; readonly status: unknown };

export type OpsBinding = 'AGENT' | 'OWNER' | 'NO_ROLE' | 'FORGED_ROLE' | 'LISTED_ROLE' | 'REPORT' | 'REPORT_PUBLIC' | 'REPORT_NO_APP';

/** The bindings of "ops-agent-probe" (option `opsAgent`). */
export const OPS_BINDINGS: Readonly<Record<OpsBinding, { name: string; entrypoint: string; props?: Record<string, unknown> }>> = {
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
  /** Sets a stub's scenario (see test/stubs/ops-stub.js). */
  scenario(app: StubApp, value: Record<string, unknown>): Promise<void>;
  /** Calls `method` on a stub's Ops entrypoint through a service binding: the value or the rejection message. */
  rpc(app: StubApp, method: string, ...args: unknown[]): Promise<{ ok?: unknown; error?: string }>;
  /** Drains the stub's call log. */
  calls(app: StubApp): Promise<{ app: StubApp; method: string; args: unknown[] }[]>;
  /** Home's ops.catalog.v1 client's result (needs `catalogClient`). */
  catalog(call: CatalogClientCall): Promise<unknown>;
  /** HomeState's probe (needs `queueProbe`). */
  queue(): Promise<QueueProbe>;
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
  const scripts = { home: options.queueProbe === true ? await bundleQueueProbe() : await bundle(), 'mail-hero': await stubScript('mail-hero'), todofy: await stubScript('todofy'), watch: await stubScript('watch'), fleet: await stubScript('fleet'), newsletter: await stubScript('newsletter'), 'codex-gateway': await stubScript('codex-gateway'), 'notion-publish': await stubScript('notion-publish'), mailsort: await stubScript('mailsort'), recall: await stubScript('recall'), tasks: await stubScript('tasks'), 'personal-mcp': await stubScript('personal-mcp'), 'model-router': await stubScript('model-router'), links: await stubScript('links'), storage: await stubScript('storage'), 'newsletter-console': await stubScript('newsletter-console') };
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
          script: scripts.home,
          compatibilityDate: '2026-09-08',
          durableObjects: { HOME: { className: options.queueProbe === true ? 'HomeQueueProbe' : 'HomeState', useSQLite: true } },
          ...(options.backups === true ? { r2Buckets: { HOME_BACKUPS: 'home-backups' } } : {}),
          serviceBindings: {
            MAIL_HERO: { name: 'mail-hero', entrypoint: 'Ops' },
            TODOFY: { name: 'todofy', entrypoint: 'Ops' },
            WATCH: { name: 'watch', entrypoint: 'Ops' },
            FLEET: { name: 'fleet', entrypoint: 'Ops' },
            NEWSLETTER: { name: 'newsletter', entrypoint: 'Ops' },
            CODEX_GATEWAY: { name: 'codex-gateway', entrypoint: 'Ops' },
            NOTION_PUBLISH: { name: 'notion-publish', entrypoint: 'Ops' },
            WEBSITE_SYNC: { name: 'notion-publish', entrypoint: 'WebsiteSync' },
            MAILSORT: { name: 'mailsort', entrypoint: 'Ops' },
            RECALL: { name: 'recall', entrypoint: 'Ops' },
            TASKS: { name: 'tasks', entrypoint: 'Ops' },
            PERSONAL_MCP: { name: 'personal-mcp', entrypoint: 'Ops' },
            MODEL_ROUTER: { name: 'model-router', entrypoint: 'Ops' },
            LINKS: { name: 'links', entrypoint: 'Ops' },
            STORAGE: { name: 'storage', entrypoint: 'Ops' },
            NEWSLETTER_CONSOLE: { name: 'newsletter-console', entrypoint: 'Ops' },
            ...(fakeCopies === null ? {} : { BACKUP_COPIES: { name: 'storage-copies', entrypoint: 'BackupObjects', props: HOME_COPY_PROPS } }),
            ASSETS: () => new Response('<!doctype html><title>home</title>', { headers: { 'content-type': 'text/html' } }),
          },
          bindings,
          outboundService: (request: Request) => outbound(request),
        },
        { name: 'mail-hero', modules: true, script: scripts['mail-hero'], compatibilityDate: '2026-09-08' },
        { name: 'todofy', modules: true, script: scripts.todofy, compatibilityDate: '2026-09-08' },
        { name: 'watch', modules: true, script: scripts.watch, compatibilityDate: '2026-09-08' },
        { name: 'fleet', modules: true, script: scripts.fleet, compatibilityDate: '2026-09-08' },
        { name: 'newsletter', modules: true, script: scripts.newsletter, compatibilityDate: '2026-09-08' },
        { name: 'codex-gateway', modules: true, script: scripts['codex-gateway'], compatibilityDate: '2026-09-08' },
        { name: 'notion-publish', modules: true, script: scripts['notion-publish'], compatibilityDate: '2026-09-08' },
        { name: 'mailsort', modules: true, script: scripts.mailsort, compatibilityDate: '2026-09-08' },
        { name: 'recall', modules: true, script: scripts.recall, compatibilityDate: '2026-09-08' },
        { name: 'tasks', modules: true, script: scripts.tasks, compatibilityDate: '2026-09-08' },
        { name: 'personal-mcp', modules: true, script: scripts['personal-mcp'], compatibilityDate: '2026-09-08' },
        { name: 'model-router', modules: true, script: scripts['model-router'], compatibilityDate: '2026-09-08' },
        { name: 'links', modules: true, script: scripts.links, compatibilityDate: '2026-09-08' },
        { name: 'storage', modules: true, script: scripts.storage, compatibilityDate: '2026-09-08' },
        { name: 'newsletter-console', modules: true, script: scripts['newsletter-console'], compatibilityDate: '2026-09-08' },
        // Storage's BackupObjects, faked (option `copies`): a Worker of its own beside the Ops stub named storage.
        ...(fakeCopies === null ? [] : [{ name: 'storage-copies', modules: true, script: fakeCopies, compatibilityDate: '2026-09-08' }]),
        ...(probe === null ? [] : [{
          name: 'op-catalog-probe',
          modules: true,
          script: probe,
          compatibilityDate: '2026-09-08',
          serviceBindings: {
            MAIL_HERO: { name: 'mail-hero', entrypoint: 'Ops' },
            TODOFY: { name: 'todofy', entrypoint: 'Ops' },
            WATCH: { name: 'watch', entrypoint: 'Ops' },
          },
        }]),
        ...(options.opsAgent === true ? [{
          name: 'ops-agent-probe',
          modules: true,
          compatibilityDate: '2026-09-08',
          script: `export default { async fetch(request, env) {
            const { binding, method, input } = await request.json()
            try { return Response.json({ ok: await env[binding][method](input) }) }
            catch (error) { return Response.json({ error: error instanceof Error ? error.message : 'not_an_error' }) }
          } }`,
          serviceBindings: { ...OPS_BINDINGS },
        }] : []),
        // Calls a stub's Ops method over the same kind of binding "home" has (tests of the stubs).
        {
          name: 'ops-probe',
          modules: true,
          compatibilityDate: '2026-09-08',
          script: `export default { async fetch(request, env) {
            const { app, method, args } = await request.json()
            const target = app === 'mail-hero' ? env.MAIL_HERO : app === 'watch' ? env.WATCH : app === 'fleet' ? env.FLEET : app === 'newsletter' ? env.NEWSLETTER : app === 'codex-gateway' ? env.CODEX_GATEWAY : app === 'notion-publish' ? (['getSyncStatus', 'requestSync', 'getSyncRequest'].includes(method) ? env.WEBSITE_SYNC : env.NOTION_PUBLISH) : app === 'mailsort' ? env.MAILSORT : app === 'recall' ? env.RECALL : app === 'tasks' ? env.TASKS : app === 'personal-mcp' ? env.PERSONAL_MCP : app === 'model-router' ? env.MODEL_ROUTER : app === 'links' ? env.LINKS : app === 'storage' ? env.STORAGE : app === 'newsletter-console' ? env.NEWSLETTER_CONSOLE : env.TODOFY
            try { return Response.json({ ok: await target[method](...args) }) }
            catch (error) { return Response.json({ error: error instanceof Error ? error.message : 'not_an_error' }) }
          } }`,
          serviceBindings: {
            MAIL_HERO: { name: 'mail-hero', entrypoint: 'Ops' },
            TODOFY: { name: 'todofy', entrypoint: 'Ops' },
            WATCH: { name: 'watch', entrypoint: 'Ops' },
            FLEET: { name: 'fleet', entrypoint: 'Ops' },
            NEWSLETTER: { name: 'newsletter', entrypoint: 'Ops' },
            CODEX_GATEWAY: { name: 'codex-gateway', entrypoint: 'Ops' },
            NOTION_PUBLISH: { name: 'notion-publish', entrypoint: 'Ops' },
            WEBSITE_SYNC: { name: 'notion-publish', entrypoint: 'WebsiteSync' },
            MAILSORT: { name: 'mailsort', entrypoint: 'Ops' },
            RECALL: { name: 'recall', entrypoint: 'Ops' },
            TASKS: { name: 'tasks', entrypoint: 'Ops' },
            PERSONAL_MCP: { name: 'personal-mcp', entrypoint: 'Ops' },
            MODEL_ROUTER: { name: 'model-router', entrypoint: 'Ops' },
            LINKS: { name: 'links', entrypoint: 'Ops' },
            STORAGE: { name: 'storage', entrypoint: 'Ops' },
            NEWSLETTER_CONSOLE: { name: 'newsletter-console', entrypoint: 'Ops' },
          },
        },
      ],
    });
  const base = { ...SYNTHETIC_BINDINGS, ...options.bindings };
  const mf = new Miniflare(configure(base));
  await mf.ready;
  const stub = (app: StubApp) => mf.getWorker(app);
  return {
    mf,
    fetch: (path, init) => mf.dispatchFetch(`http://127.0.0.1${path}`, init as never) as unknown as Promise<Response>,
    async scheduled(at) {
      const home = await mf.getWorker('home');
      await home.scheduled({ scheduledTime: at, cron: '*/30 * * * *' });
    },
    async scenario(app, value) {
      const response = await (await stub(app)).fetch('http://stub/__scenario', { method: 'POST', body: JSON.stringify(value) });
      if (response.status !== 204) throw new Error(`scenario ${app}: ${String(response.status)}`);
    },
    async rpc(app, method, ...args) {
      const probe = await mf.getWorker('ops-probe');
      const response = await probe.fetch('http://probe/', { method: 'POST', body: JSON.stringify({ app, method, args }) });
      return (await response.json()) as { ok?: unknown; error?: string };
    },
    async calls(app) {
      const response = await (await stub(app)).fetch('http://stub/__calls');
      return (await response.json()) as { app: StubApp; method: string; args: unknown[] }[];
    },
    async catalog(call) {
      if (probe === null) throw new Error('startHarness({ catalogClient: true }) adds the catalog client');
      const worker = await mf.getWorker('op-catalog-probe');
      return (await worker.fetch('http://probe/', { method: 'POST', body: JSON.stringify(call) })).json();
    },
    async queue() {
      if (options.queueProbe !== true) throw new Error('startHarness({ queueProbe: true }) runs the probe');
      const namespace = await mf.getDurableObjectNamespace('HOME', 'home');
      return namespace.get(namespace.idFromName('home-v1')) as unknown as QueueProbe;
    },
    async storage(path, init) {
      if (options.copies !== true) throw new Error('startHarness({ copies: true }) adds the fake BackupObjects');
      return (await mf.getWorker('storage-copies')).fetch(`http://storage${path}`, init as never) as unknown as Promise<Response>;
    },
    async ops(binding, method, input) {
      if (options.opsAgent !== true) throw new Error('startHarness({ opsAgent: true }) adds the ops agent probe');
      const worker = await mf.getWorker('ops-agent-probe');
      return (await (await worker.fetch('http://probe/', { method: 'POST', body: JSON.stringify({ binding, method, input }) })).json()) as { ok?: unknown; error?: string };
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
