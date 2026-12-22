/**
 * The owner API (dashboard.ui.v1, docs/design-v2.md §5) end to end in workerd: the registry from the Worker, the four
 * views from the real SQLite HomeState (ETag/304, refresh scopes and their rate limits, rows read, body budgets, every
 * body checked against the IDL byte for byte by the harness), Worker discovery from the GraphQL answer with 0, 5 and
 * 20 scripts, the website probe, the canary on the mail flow and the mutations. All data is synthetic.
 */
import { afterEach, describe, expect, it } from 'vitest';
import { BREAKDOWN_UNCLASSIFIED } from '../../src/api-types.ts';
import {
  type AttentionItem,
  type CloudflareView,
  type FlowsView,
  type HomeView,
  type OpsView,
  type Registry,
  type ViewId,
} from '../../src/api-types.ts';
import { REGISTRY, entryProbe, outboundPerTick, viewBodyBudget, viewRowsRead } from '../../src/registry.ts';
import { REALISTIC_USAGE, SYNTHETIC_D1, SYNTHETIC_NS, usageWithScripts } from '../graphql-fixture.ts';
import {
  GRAPHQL,
  NOW,
  PATHS,
  PROBES,
  WEBSITE_PROBE,
  answerProbes,
  reportingApps,
  reportingStatus,
  startFlows,
  status,
  type FlowHarness,
} from './flows.ts';

let h: FlowHarness | undefined;
afterEach(async () => {
  await h?.dispose();
  h = undefined;
});

const MIN = 60_000;
/** Preserve strict fact assertions while separately validating optional owner-control metadata. */
function attentionFacts(items: readonly AttentionItem[]) {
  return items.map((item) => {
    if (item.name !== undefined) expect(item.name).toMatch(/^attentionItems\/[A-Za-z0-9_-]+$/);
    if (item.etag !== undefined) expect(item.etag).toMatch(/^a1-[0-9a-f-]{36}$/);
    const facts = { ...item };
    delete facts.name;
    delete facts.etag;
    delete facts.dismissed_at;
    return facts;
  });
}

/**
 * A harness on the mockup's account (REALISTIC_USAGE) whose probed apps answer as healthy. Its canary hour, 23, is
 * later than every tick of these tests (around NOW, noon): no scheduled canary starts unless a test sets
 * the hour of its own ticks.
 */
async function mockupDay(bindings: Record<string, string> = {}): Promise<FlowHarness> {
  const harness = await startFlows({ usage: REALISTIC_USAGE, bindings: { CANARY_UTC_HOUR: '23', ...bindings } });
  answerProbes(harness);
  return harness;
}

async function view<T>(harness: FlowHarness, name: ViewId): Promise<T> {
  const answer = await harness.view<T>(name);
  expect(answer.status).toBe(200);
  if (answer.body === null) throw new Error(`no body for ${name}`);
  return answer.body;
}

async function refreshedView<T>(harness: FlowHarness, name: 'home' | 'cloudflare'): Promise<T> {
  const answer = await harness.refresh<T>(name);
  expect(answer.status).toBe(200);
  if (answer.body === null) throw new Error(`no body for ${name}`);
  return answer.body;
}

/**
 * A registry resource's recorded identifier, else `fallback`, and the resource the page names for it. A new account
 * records no Durable Object namespace before bootstrap's `finalize` (config/resources.toml): its namespaces then read
 * as unregistered, like any other unknown ID.
 */
function recordedOr(id: string, fallback: string): { id: string; resource: string | null } {
  const match = REGISTRY.resources.find((r) => r.id === id)?.match;
  return match == null ? { id: fallback, resource: null } : { id: match, resource: id };
}

describe('GetRegistry', () => {
  it('is served by the Worker per build, 304 on its ETag, and carries no probe URL or binding', async () => {
    h = await mockupDay();
    const first = await h.view<Registry>('registry');
    expect(first).toMatchObject({ status: 200, etag: '"test"' });
    expect(first.bytes).toBeLessThanOrEqual(viewBodyBudget('registry'));
    // The design's entries in their order; an app added since (tools/new_app.py) may join anywhere.
    const design = [
      'mail-hero',
      'todofy',
      'links',
      'watch',
      'website',
      'notion-publish',
      'newsletter',
      'home',
      'fleet',
      'platform-runtime',
      'mailsort',
      'recall',
      'tasks',
      'personal-mcp',
      'codex-gateway',
      'model-router',
      'newsletter-console',
      'storage',
      'self-hosted',
    ];
    const ids = first.body?.entries.map((e) => e.id) ?? [];
    expect(ids.filter((id) => design.includes(id))).toEqual(design);
    expect(ids).toEqual(REGISTRY.entries.map((e) => e.id));
    expect(first.body?.entries.find((entry) => entry.id === 'personal-mcp')).toMatchObject({
      group: 'services',
      access: true,
      status_type: 'ops_v1',
      scripts: ['personal-mcp'],
    });
    expect(first.body?.entries.find((entry) => entry.id === 'storage')).toMatchObject({
      group: 'apps',
      access: true,
      status_type: 'ops_v1',
      scripts: ['storage'],
    });
    const text = JSON.stringify(first.body);
    for (const url of Object.values(PROBES)) expect(text).not.toContain(new URL(url).pathname);
    expect(text).not.toContain('MAIL_HERO');
    expect((await h.view('registry', '"test"')).status).toBe(304);
    // No tick, no DO view: nothing went out.
    expect(h.outboundLog).toEqual([]);
  });
});

describe('GetHomeView and RefreshHomeView', () => {
  it('is honest before the first tick: unknown, never checked and 未接入', async () => {
    h = await mockupDay();
    const home = await view<HomeView>(h, 'home');
    expect(home).toMatchObject({
      name: 'homeView',
      build: 'test',
      rev: 0,
      attention: { level: 'unknown', items: [], held: [] },
    });
    const levels = Object.fromEntries(home.entries.map((e) => [e.id, [e.level, e.reason]]));
    // Every tile, a new app's too; the design's ones by name.
    expect(Object.keys(levels).sort()).toEqual(
      REGISTRY.entries
        .filter((e) => e.group !== 'hidden')
        .map((e) => e.id)
        .sort(),
    );
    for (const level of Object.values(levels)) expect(level).toEqual(['unknown', 'never_checked']);
    expect(levels).toMatchObject({
      'mail-hero': ['unknown', 'never_checked'],
      todofy: ['unknown', 'never_checked'],
      links: ['unknown', 'never_checked'],
      watch: ['unknown', 'never_checked'],
      website: ['unknown', 'never_checked'],
      'notion-publish': ['unknown', 'never_checked'],
      newsletter: ['unknown', 'never_checked'],
      'codex-gateway': ['unknown', 'never_checked'],
      fleet: ['unknown', 'never_checked'],
      mailsort: ['unknown', 'never_checked'],
      recall: ['unknown', 'never_checked'],
      tasks: ['unknown', 'never_checked'],
      'personal-mcp': ['unknown', 'never_checked'],
      'model-router': ['unknown', 'never_checked'],
      'newsletter-console': ['unknown', 'never_checked'],
      storage: ['unknown', 'never_checked'],
    });
    expect(home.cloudflare).toMatchObject({ usage_status: 'unavailable', quota: [], workers: 0, errors_today: 0 });
    expect(h.outboundLog).toEqual([]);
  });

  it('shows the mockup day after a tick, and answers 304 until something changes', async () => {
    h = await mockupDay();
    await h.tick(NOW - MIN);
    const first = await h.view<HomeView>('home');
    const home = first.body;
    if (home === null) throw new Error('no body');
    expect(first.etag).toMatch(/^"1-[0-9a-f]{8}"$/);
    expect(first.bytes).toBeLessThanOrEqual(viewBodyBudget('home'));
    expect(await h.lastRowsRead()).toBeLessThanOrEqual(viewRowsRead('home'));
    expect(home.attention).toEqual({ level: 'ok', items: [], info: [], held: [] });
    expect(home.badges).toEqual({ home: 0, flows: 0, cloudflare: 0, ops: 0 });
    const tiles = Object.fromEntries(home.entries.map((e) => [e.id, e]));
    expect(tiles['mail-hero']).toMatchObject({
      level: 'ok',
      metric: { kind: 'counter', name: 'ingest_today_messages', value: 41 },
    });
    expect(tiles.todofy).toMatchObject({ level: 'ok', metric: { kind: 'counter', name: 'received_24h', value: 63 } });
    expect(tiles.website?.level).toBe('ok');
    expect(tiles.website?.metric?.kind).toBe('latency');
    // The links app: a recent backup through its Ops entrypoint, and its robots.txt answered by its own Worker.
    expect(tiles.links).toMatchObject({ level: 'ok', reason: null, metric: { kind: 'latency' } });
    // Content sync is evaluated from its check evidence, with no activity metric.
    expect(tiles['notion-publish']).toMatchObject({ level: 'ok', metric: null });
    expect(home.flows.map((f) => [f.id, f.level, f.partial])).toEqual([
      ['mail-to-task', 'ok', false],
      ['gtd', 'ok', false],
      ['site-publish', 'ok', false],
      ['daily-newsletter', 'ok', false],
      ['web-watch', 'ok', false],
    ]);
    expect(home.cloudflare).toMatchObject({
      usage_status: 'ok',
      workers: REGISTRY.workers.length,
      errors_today: 3,
      guard_level: 'normal',
    });
    expect(home.cloudflare.quota.map((q) => q.id)).toEqual([
      'workers_requests',
      'd1_rows_read',
      'ai_neurons',
      'r2_storage',
    ]);
    // Home creates no daily task in Tasks: the retired summary stays neutral.
    expect(home.digest).toEqual({ last_sent_at: null, accepted: null });

    const again = await h.view('home', first.etag);
    expect(again).toMatchObject({ status: 304, body: null });
    await h.tick(NOW + 29 * MIN);
    const after = await h.view<HomeView>('home', first.etag);
    expect(after.status).toBe(200);
    expect(after.etag).toMatch(/^"2-/);
  });

  it('refreshes due statuses and the probes at most once a minute, statuses every 10 minutes', async () => {
    h = await mockupDay();
    const refreshed = await refreshedView<HomeView>(h, 'home');
    expect(refreshed.refresh.refreshed).toBe(true);
    expect((await h.called()).sort()).toEqual(['mail-hero.status', 'todofy.status']);
    expect([...h.outboundLog].sort()).toEqual(Object.values(PROBES).sort());
    expect(h.analytics.requests).toEqual([]);
    for (const id of ['website', 'links']) expect(refreshed.entries.find((e) => e.id === id)?.level).toBe('ok');
    // Within the minute: nothing is fetched again.
    const second = await refreshedView<HomeView>(h, 'home');
    expect(second.refresh.refreshed).toBe(false);
    expect(await h.called()).toEqual([]);
    expect(h.outboundLog).toHaveLength(Object.keys(PROBES).length);
    // The next status poll is 10 minutes after the last one.
    expect(
      Date.parse(second.refresh.next_refresh_at) - Date.parse(refreshed.refresh.last_refresh_at ?? ''),
    ).toBeGreaterThanOrEqual(10 * MIN - MIN);
  });

  it('shows a failing website on its tile, its flow and (as one observed item) the strip; the digest is unchanged', async () => {
    h = await mockupDay();
    h.routes.set(WEBSITE_PROBE, () => new Response('bad gateway', { status: 502 }));
    await h.tick(NOW - 31 * MIN);
    await h.tick(NOW - MIN);
    const home = await view<HomeView>(h, 'home');
    expect(home.entries.find((e) => e.id === 'website')).toMatchObject({
      level: 'critical',
      reason: 'http_status',
      consecutive_failures: 2,
      metric: null,
    });
    expect(home.flows.find((f) => f.id === 'site-publish')).toMatchObject({
      level: 'critical',
      first_issue: { stage: 'serve', code: 'http_status' },
    });
    // The strip says what the tile says (F1): one observed item, not one per stage; the badge counts it.
    expect(home.attention.level).toBe('critical');
    expect(attentionFacts(home.attention.items)).toEqual([
      {
        source: 'website',
        code: 'http_status',
        severity: 'critical',
        since: null,
        metrics: { http_status: 502 },
        target: { view: 'home', entry: 'website' },
        observed: 'critical',
      },
    ]);
    expect(home.badges).toEqual({ home: 1, flows: 0, cloudflare: 0, ops: 0 });
    // The digest to Todofy keeps v1's item set.
    const ops = await view<OpsView>(h, 'ops');
    expect(ops.digest.items).toEqual([]);
    expect(h.outboundLog.filter((url) => url === WEBSITE_PROBE)).toHaveLength(2);
  });
});

describe('the probes and the links tile', () => {
  it('probes exactly the probe URLs of the registry', () => {
    const urls = REGISTRY.entries.flatMap((e) => {
      const probe = entryProbe(e);
      return probe === null ? [] : [[e.id, probe.url]];
    });
    expect(Object.fromEntries(urls)).toEqual(PROBES);
  });

  it('shows a broken links host on its tile while its Ops entrypoint still answers, and as one observed item', async () => {
    h = await mockupDay();
    // Something other than the links Worker answers 200 with HTML (a Custom Domain or a route gone astray).
    h.routes.set(
      PROBES.links,
      () => new Response('<html></html>', { headers: { 'content-type': 'text/html; charset=utf-8' } }),
    );
    await h.tick(NOW - 31 * MIN);
    await h.tick(NOW - MIN);
    const home = await view<HomeView>(h, 'home');
    expect(home.entries.find((e) => e.id === 'links')).toMatchObject({
      level: 'critical',
      reason: 'content_type',
      consecutive_failures: 2,
      metric: null,
      top_signals: [],
    });
    expect(attentionFacts(home.attention.items)).toEqual([
      {
        source: 'links',
        code: 'content_type',
        severity: 'critical',
        since: null,
        metrics: { http_status: 200 },
        target: { view: 'home', entry: 'links' },
        observed: 'critical',
      },
    ]);
    expect(home.badges).toEqual({ home: 1, flows: 0, cloudflare: 0, ops: 0 });
    // No flow names the app, and the digest to Todofy keeps v1's item set.
    expect(home.flows.every((f) => f.level === 'ok')).toBe(true);
    expect((await view<OpsView>(h, 'ops')).digest.items).toEqual([]);
  });

  it('shows a stale, failed links backup on its tile and in the strip, and no flow repeats it', async () => {
    h = await mockupDay();
    const failed = await status('links', {
      health: 'degraded',
      signals: [
        { code: 'backup_stale', severity: 'critical', metrics: { age_seconds: 345_600, has_backup: 1 } },
        { code: 'backup_failed', severity: 'warning', metrics: {} },
      ],
    });
    await h.answer('links', 'status', { value: failed });
    await h.tick(NOW - MIN);
    const home = await view<HomeView>(h, 'home');
    expect(home.entries.find((e) => e.id === 'links')).toMatchObject({
      level: 'critical',
      reason: 'backup_stale',
      metric: null,
    });
    expect(
      home.attention.items.filter((item) => item.source === 'links').map((item) => [item.code, item.severity]),
    ).toEqual([
      ['backup_stale', 'critical'],
      ['backup_failed', 'warning'],
    ]);
    expect(home.flows.every((f) => f.level === 'ok')).toBe(true);
  });
});

describe('GetCloudflareView and RefreshCloudflareView', () => {
  it.each([0, 5, 20])('lists %i discovered Workers, their resources and the 14 quota rows', async (count) => {
    h = await startFlows({ usage: usageWithScripts(count), bindings: { CANARY_UTC_HOUR: '23' } });
    await h.tick(NOW - MIN);
    const answer = await h.view<CloudflareView>('cloudflare');
    const cf = answer.body;
    if (cf === null) throw new Error('no body');
    expect(answer.bytes).toBeLessThanOrEqual(viewBodyBudget('cloudflare'));
    expect(await h.lastRowsRead()).toBeLessThanOrEqual(viewRowsRead('cloudflare'));
    expect(cf.usage.rows).toHaveLength(14);
    expect(cf.workers).toHaveLength(REGISTRY.workers.length);
    expect(cf.workers.find((worker) => worker.script === 'storage')).toMatchObject({
      entry: 'storage',
      requests: 0,
      errors: 0,
    });
    expect(cf.workers.filter((w) => w.entry === null)).toHaveLength(0);
    expect(cf.historical_workers?.length ?? 0).toBe(Math.max(0, count - 5));
    expect(cf.workers_truncated).toBe(false);
    expect(cf.resources.map((r) => r.kind)).toEqual(['d1', 'd1', 'do', 'do', 'do', 'r2', 'r2']);
    expect(cf.resources.find((r) => r.id === 'mail-hero-store')).toMatchObject({
      resource: 'mail-hero-store',
      entry: 'mail-hero',
    });
    expect(Object.keys(cf.guard.apps).sort()).toEqual(['mail-hero', 'todofy', 'watch']);
    if (count >= 5) {
      expect(cf.workers.find((w) => w.script === 'todofy-core')).toMatchObject({
        entry: 'todofy',
        requests: 96,
        do_requests: 632,
        cpu_p99_us: 6207,
      });
      // Errors first, then requests.
      const errors = cf.workers.map((w) => w.errors);
      expect(errors).toEqual([...errors].sort((a, b) => b - a));
    }
  });

  it('names the D1, DO and R2 contributors by the registry, known and unknown IDs alike', async () => {
    const match = (id: string): string => {
      const found = REGISTRY.resources.find((r) => r.id === id)?.match;
      if (found == null) throw new Error(id);
      return found;
    };
    const [db0, db1] = REALISTIC_USAGE.d1Databases ?? [];
    const [ns0, ns1, ns2] = REALISTIC_USAGE.doNamespaces ?? [];
    if (db0 === undefined || db1 === undefined || ns0 === undefined || ns1 === undefined || ns2 === undefined)
      throw new Error('fixture');
    const coordinator = recordedOr('mail-coordinator', ns0.id);
    const core = recordedOr('todofy-core-do', ns1.id);
    h = await startFlows({
      usage: {
        ...REALISTIC_USAGE,
        // The registry's own identifiers for one database and two namespaces; the others stay synthetic.
        d1Databases: [{ ...db0, id: match('mail-hero-db') }, db1],
        doNamespaces: [{ ...ns0, id: coordinator.id }, { ...ns1, id: core.id }, ns2],
        // One R2 operation without a bucket: marked r2 with no resource (the page reads 未归类操作).
        r2Ops: [...(REALISTIC_USAGE.r2Ops ?? []), { actionType: 'PutObject', bucketName: '', requests: 5 }],
      },
      bindings: { CANARY_UTC_HOUR: '23' },
    });
    await h.tick(NOW - MIN);
    const cf = await view<CloudflareView>(h, 'cloudflare');
    // An unregistered item has its kind and no resource (the page reads 未登记).
    const items = (id: string) =>
      (cf.usage.rows.find((r) => r.id === id)?.breakdown ?? []).map((item) => [item.kind, item.resource ?? null]);
    expect(items('d1_rows_read')).toEqual([
      ['d1', 'mail-hero-db'],
      ['d1', null],
    ]);
    expect(items('do_rows_written')).toEqual([
      ['do', coordinator.resource],
      ['do', core.resource],
      ['do', null],
    ]);
    expect(items('r2_storage')).toEqual([
      ['r2', 'mail-hero-store'],
      ['r2', null],
    ]);
    expect(cf.usage.rows.find((r) => r.id === 'r2_class_a')?.breakdown.at(-1)).toEqual({
      name: BREAKDOWN_UNCLASSIFIED,
      value: 5,
      kind: 'r2',
    });
    expect(cf.usage.rows.find((r) => r.id === 'd1_rows_read')?.breakdown[1]?.name).toBe(SYNTHETIC_D1[1]);
    expect(cf.usage.rows.find((r) => r.id === 'do_rows_written')?.breakdown[2]?.name).toBe(SYNTHETIC_NS[2]);
    // Script items keep only their name and value.
    expect(
      cf.usage.rows
        .find((r) => r.id === 'do_requests')
        ?.breakdown.every((item) => !('kind' in item) && !('resource' in item)),
    ).toBe(true);
    // The same join as the resource table.
    expect(cf.resources.filter((r) => r.kind === 'do').map((r) => r.resource)).toEqual([
      coordinator.resource,
      core.resource,
      null,
    ]);
    // 首页's mini bars still carry no contributors.
    const home = await view<HomeView>(h, 'home');
    expect(home.cloudflare.quota.every((q) => q.breakdown.length === 0)).toBe(true);
  });

  it('remembers a Worker that had no request today, and re-queries GraphQL at most once a minute', async () => {
    h = await startFlows({ usage: REALISTIC_USAGE, bindings: { CANARY_UTC_HOUR: '23' } });
    await h.tick(NOW - 31 * MIN);
    // The next answer lacks notion-publish (as after 00:00 UTC for an idle cron Worker).
    h.analytics.answer = {
      ...REALISTIC_USAGE,
      scripts: (REALISTIC_USAGE.scripts ?? []).filter((s) => s.script !== 'ziyixi-notion-publish'),
    };
    const refreshed = await refreshedView<CloudflareView>(h, 'cloudflare');
    expect(refreshed.refresh.refreshed).toBe(true);
    expect(h.analytics.requests).toHaveLength(2);
    expect(refreshed.workers.map((w) => w.script)).toContain('ziyixi-notion-publish');
    const again = await refreshedView<CloudflareView>(h, 'cloudflare');
    expect(again.refresh.refreshed).toBe(false);
    expect(h.analytics.requests).toHaveLength(2);
    // A cloudflare refresh never polls the apps.
    const calls = await h.called();
    expect(calls.filter((call) => call.endsWith('.status'))).toEqual(['mail-hero.status', 'todofy.status']);
  });
});

describe('GetFlowsView, GetOpsView and the mutations', () => {
  it('verifies delivery and the digest with the canary, and shows a hold on its stage', async () => {
    const start = NOW - 70 * MIN;
    h = await mockupDay({ CANARY_UTC_HOUR: String(new Date(start).getUTCHours()) });
    await h.tick(start);
    await h.tick(start + 35 * MIN);
    const answer = await h.view<FlowsView>('flows');
    const flows = answer.body;
    if (flows === null) throw new Error('no body');
    expect(answer.bytes).toBeLessThanOrEqual(viewBodyBudget('flows'));
    expect(await h.lastRowsRead()).toBeLessThanOrEqual(viewRowsRead('flows'));
    const mail = flows.flows.find((f) => f.id === 'mail-to-task');
    expect(mail?.canary).toMatchObject({ id: 'mail-todofy', today: { outcome: 'ok' } });
    expect(mail?.freshness).toMatchObject({ kind: 'canary', ok_runs: 1, runs: 1 });
    expect(mail?.stages.map((s) => [s.id, s.level, s.canary])).toEqual([
      ['forward', 'unmonitored', null],
      ['ingest', 'ok', null],
      ['parse', 'ok', null],
      ['deliver', 'ok', 'verified'],
      ['consume', 'ok', 'verified'],
      ['tasks', 'ok', null],
    ]);

    // Mail Hero's delivery force-paused: 已暂停 on 投递, a held tag, no alarm.
    await h.answer('mail-hero', 'status', {
      value: await status('mail-hero', {
        health: 'degraded',
        signals: [{ code: 'force_send_paused', severity: 'warning', metrics: {} }],
      }),
    });
    await h.tick(NOW - 2 * MIN);
    const held = await view<FlowsView>(h, 'flows');
    expect(held.flows[0]?.stages.find((s) => s.id === 'deliver')).toMatchObject({
      level: 'held',
      held: true,
      reason: 'force_send_paused',
    });
    expect(held.attention.held).toEqual([
      {
        entry: 'mail-hero',
        code: 'force_send_paused',
        target: { view: 'flows', flow: 'mail-to-task', stage: 'deliver', entry: 'mail-hero' },
      },
    ]);
    expect(held.badges.flows).toBe(0);
  });

  it('marks the delivery stage failed when the canary fails there, and targets the item at it', async () => {
    const start = NOW - 40 * MIN;
    h = await mockupDay({ CANARY_UTC_HOUR: String(new Date(start).getUTCHours()) });
    await h.answer('mail-hero', 'canaryDelivery', {
      value: { state: 'failed', attempts: 3, last_http_status: 400, error_code: 'http_400' },
    });
    await h.tick(start);
    await h.tick(NOW - 5 * MIN);
    const flows = await view<FlowsView>(h, 'flows');
    const deliver = flows.flows[0]?.stages.find((s) => s.id === 'deliver');
    expect(deliver).toMatchObject({ level: 'critical', reason: 'canary_failed', canary: 'failed' });
    expect(flows.flows[0]?.stages.find((s) => s.id === 'consume')?.canary).toBe('unverified');
    expect(flows.attention.items).toContainEqual(
      expect.objectContaining({
        code: 'canary_not_delivered',
        target: { view: 'flows', flow: 'mail-to-task', stage: 'deliver' },
      }),
    );
    expect(flows.badges.flows).toBe(1);
  });

  it('serves the ops view and keeps the v1 mutation flows under v2', async () => {
    h = await mockupDay();
    await h.tick(NOW - MIN);
    const before = await h.view<OpsView>('ops');
    const ops = before.body;
    if (ops === null) throw new Error('no body');
    expect(before.bytes).toBeLessThanOrEqual(viewBodyBudget('ops'));
    expect(await h.lastRowsRead()).toBeLessThanOrEqual(viewRowsRead('ops'));
    // Every ops-v1 app in registry order, reachable and answering as itself; the design's apps by name.
    const rows = ops.apps.map((a) => [a.entry, a.reachable, a.status?.app]);
    expect(rows).toEqual(REGISTRY.entries.filter((e) => e.status.type === 'ops_v1').map((e) => [e.id, true, e.id]));
    expect(rows.map(([entry]) => entry)).toEqual(
      expect.arrayContaining([
        'mail-hero',
        'todofy',
        'links',
        'watch',
        'notion-publish',
        'newsletter',
        'fleet',
        'mailsort',
        'recall',
        'tasks',
        'personal-mcp',
        'codex-gateway',
        'model-router',
        'newsletter-console',
        'storage',
      ]),
    );
    expect(ops.canary).toMatchObject({ id: 'mail-todofy', enabled: true, manual_limit: 3 });
    expect(ops.digest).toMatchObject({ enabled: false, last_sent_at: null, next_due_at: null });
    await h.called();

    // Force shed through v2: both apps get setGuard, the view changes, the strip shows a hold.
    const shed = await h.post(PATHS.guard, { level: 'shed', app: 'mail-hero' });
    expect(shed.status).toBe(200);
    expect(((await shed.json()) as { guard: OpsView['guard'] }).guard.apps['mail-hero']?.desired?.level).toBe('shed');
    expect((await h.called()).sort()).toEqual(['mail-hero.setGuard']);
    const after = await h.view<OpsView>('ops', before.etag);
    expect(after.status).toBe(200);
    expect(after.body?.guard.apps['mail-hero']?.override?.level).toBe('shed');

    // A manual canary run with an AIP-155 request_id: its repeat answers the same run and starts nothing.
    const requestId = '6b1c2d3e-4f5a-4b6c-8d7e-9f0a1b2c3d4e';
    const canary = await h.post(PATHS.canary, { request_id: requestId });
    expect(canary.status).toBe(200);
    const first = (await canary.json()) as { run: { run_id: string } };
    const repeat = await h.post(PATHS.canary, { request_id: requestId });
    expect(repeat.status).toBe(200);
    expect(await repeat.json()).toEqual(first);
    // The same request_id for another method is refused; another canary does not exist.
    expect((await h.post(PATHS.guard, { level: 'normal', app: 'mail-hero', request_id: requestId })).status).toBe(400);
    expect((await h.post('/api/v1/canaries/other:run', {})).status).toBe(404);
    const active = await view<OpsView>(h, 'ops');
    expect(active.canary.manual_today).toBe(1);
  });

  it('switches between Free and Paid quota plans, clears Free alerts and shed, and preserves idempotency', async () => {
    h = await startFlows({
      usage: {
        ...REALISTIC_USAGE,
        doNamespaces: [{ id: SYNTHETIC_NS[0], activeTimeUs: 90_000_000_000, rowsRead: 12_100, rowsWritten: 1040 }],
        workersCpuUs: 6_000_000_000,
        monthFactor: 2,
      },
      bindings: { CANARY_UTC_HOUR: '23' },
    });
    answerProbes(h);
    await h.tick(NOW - 31 * MIN);

    const freeCf = await view<CloudflareView>(h, 'cloudflare');
    expect(freeCf.usage.plan).toBe('free');
    expect(freeCf.usage.rows).toHaveLength(14);
    expect(freeCf.usage.rows.find((r) => r.id === 'do_duration')?.limit).toBe(13_000);
    expect(freeCf.usage.alternate_rows?.find((r) => r.id === 'do_duration')?.limit).toBe(400_000);
    expect(freeCf.usage.alternate_rows?.find((r) => r.id === 'workers_cpu_ms')?.limit).toBe(30_000_000);
    expect(freeCf.guard.desired.level).toBe('shed');
    expect(freeCf.attention.items.some((item) => item.code === 'do_namespace_duration_high')).toBe(true);

    const requestId = '7c1d2e3f-4a5b-4c6d-8e7f-0a1b2c3d4e5f';
    // Either plan changes what the guard sheds: the owner's passkey proves exactly the plan.
    const proof = await h.prove({ kind: 'quota_plan', value: 'paid' });
    const switched = await h.post('/api/v1/cloudflareView:switchQuotaPlan', {
      plan: 'paid',
      request_id: requestId,
      proof,
    });
    expect(switched.status).toBe(200);
    const paidView = (await switched.json()) as CloudflareView;
    expect(paidView.usage.plan).toBe('paid');
    expect(paidView.usage.rows).toHaveLength(15);
    expect(paidView.usage.billing_period_start).toBe('2026-09-24');
    expect(paidView.usage.billing_period_end).toBe('2026-10-23');
    expect(paidView.usage.rows.every((r) => !r.guard_trigger)).toBe(true);
    expect(paidView.usage.rows.find((r) => r.id === 'workers_cpu_ms')).toMatchObject({
      period: 'monthly',
      unit: 'milliseconds',
      used: 6_000_000,
      limit: 30_000_000,
    });
    expect(paidView.usage.rows.find((r) => r.id === 'do_duration')).toMatchObject({
      period: 'monthly',
      limit: 400_000,
    });
    expect(paidView.usage.alternate_rows?.find((r) => r.id === 'do_duration')).toMatchObject({
      period: 'daily',
      limit: 13_000,
    });
    expect(paidView.guard.desired.level).toBe('normal');
    expect(paidView.attention.items.some((item) => item.code === 'do_namespace_duration_high')).toBe(false);

    // Same request_id replays cleanly; different plan or reused ID is rejected; HomeView follows active plan.
    const replay = await h.post('/api/v1/cloudflareView:switchQuotaPlan', { plan: 'paid', request_id: requestId });
    expect(replay.status).toBe(200);
    expect(
      (await h.post('/api/v1/cloudflareView:switchQuotaPlan', { plan: 'free', request_id: requestId })).status,
    ).toBe(400);
    const home = await view<HomeView>(h, 'home');
    expect(home.cloudflare.plan).toBe('paid');
    expect(home.cloudflare.billing_period_start).toBe('2026-09-24');
    expect(home.cloudflare.billing_period_end).toBe('2026-10-23');
    expect(home.cloudflare.guard_level).toBe('normal');
    expect(home.cloudflare.quota.map((r) => r.id)).toEqual([
      'workers_requests',
      'workers_cpu_ms',
      'do_duration',
      'd1_rows_read',
    ]);
    expect(home.cloudflare.quota.find((r) => r.id === 'workers_requests')).toMatchObject({
      period: 'monthly',
      limit: 10_000_000,
    });

    // Switching back and forth the same day keeps answering: the request log holds no view.
    let last = requestId;
    for (const plan of ['free', 'paid', 'free'] as const) {
      last = crypto.randomUUID();
      const again = await h.post('/api/v1/cloudflareView:switchQuotaPlan', {
        plan,
        request_id: last,
        proof: await h.prove({ kind: 'quota_plan', value: plan }),
      });
      expect(again.status, plan).toBe(200);
      expect(((await again.json()) as CloudflareView).usage.plan).toBe(plan);
    }
    const repeated = await h.post('/api/v1/cloudflareView:switchQuotaPlan', { plan: 'free', request_id: last });
    expect(((await repeated.json()) as CloudflareView).usage.plan).toBe('free');
  });
});

describe('budgets of a view', () => {
  it('reads a bounded number of rows with a full canary history and 20 Workers', async () => {
    h = await startFlows({ usage: usageWithScripts(20) });
    // A normal day: every declared capability reports its evidence, so its clocks raise nothing over the 16 days.
    for (const app of reportingApps()) await h.answer(app, 'status', { value: await reportingStatus(app) });
    const day = (offset: number): string => new Date(NOW - (16 - offset) * 86_400_000).toISOString().slice(0, 10);
    for (let i = 0; i < 16; i++) {
      await h.tick(`${day(i)}T16:00:00Z`);
      await h.tick(`${day(i)}T16:30:00Z`);
    }
    await h.tick(NOW - MIN);
    const rows: Record<string, number> = {};
    for (const name of ['home', 'flows', 'cloudflare', 'ops'] as const) {
      const answer = await h.view(name);
      expect(answer.status).toBe(200);
      expect(answer.bytes, name).toBeLessThanOrEqual(viewBodyBudget(name));
      rows[name] = await h.lastRowsRead();
    }
    expect(Object.entries(rows).map(([name, n]) => [name, Math.min(n, viewRowsRead(name as ViewId))])).toEqual(
      Object.entries(rows),
    );
  });
});

describe('budgets of a tick', () => {
  it(`makes at most outboundPerTick() = ${String(outboundPerTick())} outbound calls`, async () => {
    const start = NOW - 40 * MIN;
    h = await mockupDay({ CANARY_UTC_HOUR: String(new Date(start).getUTCHours()) });
    await h.tick(start);
    const first = [...(await h.called()), ...h.outboundLog.splice(0)];
    // 4 status (this log keeps Mail Hero's and Todofy's) + 3 probes + 1 GraphQL + startCanary + canaryDelivery
    // (+ canaryResult when delivered at once) + the drift check's calls.
    expect(first.length).toBeLessThanOrEqual(outboundPerTick());
    for (const probe of Object.values(PROBES)) expect(first).toContain(probe);
    expect(first).toContain(GRAPHQL);
    await h.tick(NOW - 5 * MIN);
    const second = [...(await h.called()), ...h.outboundLog.splice(0)];
    expect(second.length).toBeLessThanOrEqual(outboundPerTick());
    for (const probe of Object.values(PROBES)) expect(second.filter((call) => call === probe)).toHaveLength(1);
  });
});
