import { describe, expect, it } from 'vitest';
import design from '../../docs/design.md?raw';
import apiTypesSource from '../src/api-types.ts?raw';
import type { OpsReportItem, OpsSignal } from '../src/api-types.ts';
import { CANARY_MANUAL_PER_DAY, type CanaryState, type Digest, type GuardView } from '../src/api-types.ts';
import {
  CF_SCRIPTS_MAX,
  HOME_QUOTA_IDS,
  VIEW_BODY_BUDGET,
  VIEW_BODY_MAX,
  VIEW_ROWS_READ,
  type ShellFields,
} from '../src/api-types.ts';
import { CF_VIEW_WORKERS_MAX, DRIFT_VIEW_FINDINGS_MAX } from '../src/idl.ts';
import { runView } from '../src/canary.ts';
import { NO_DRIFT, countFindings, driftView } from '../src/drift.ts';
import { attentionView, type EvalInput } from '../src/evaluate.ts';
import { etagMatches } from '../src/view-body.ts';
import { REGISTRY, viewBodyBudget } from '../src/registry.ts';
import {
  capWorkers,
  cloudflareResponse,
  flowsResponse,
  fnv1a,
  homeResponse,
  nextTickAt,
  opsResponse,
  serializeView,
  shell,
} from '../src/views.ts';
import { expectWire, VIEW_SCHEMAS } from './wire-conformance.ts';

// Every view these tests build is also checked against dashboard.ui.v1, byte for byte (wire-conformance.ts).
const homeView = (...args: Parameters<typeof homeResponse>) => expectWire(VIEW_SCHEMAS.home, homeResponse(...args));
const flowsView = (...args: Parameters<typeof flowsResponse>) => expectWire(VIEW_SCHEMAS.flows, flowsResponse(...args));
const cloudflareView = (...args: Parameters<typeof cloudflareResponse>) =>
  expectWire(VIEW_SCHEMAS.cloudflare, cloudflareResponse(...args));
const opsView = (...args: Parameters<typeof opsResponse>) => expectWire(VIEW_SCHEMAS.ops, opsResponse(...args));
import type { CfScriptsDoc, ScriptRecord } from '../src/discovery.ts';
import { REALISTIC_USAGE, usageWithScripts } from './graphql-fixture.ts';
import {
  DAY,
  LINK_ONLY_ENTRY,
  MIN,
  NOW,
  designed,
  fortnight,
  input,
  run,
  scripts,
  signal,
  status,
  usageDoc,
  usageView,
  withLinkOnly,
} from './v2-fixtures.ts';

const DESIRED = { level: 'normal', reason: 'quota_normal', until: null, source: 'auto' } as const;

function base(
  patch: Partial<Parameters<typeof shell>[0]> = {},
  attentionItems: readonly OpsReportItem[] = [],
): ShellFields {
  const { attention, badges } = attentionView({
    now: NOW,
    neverRan: false,
    items: attentionItems,
    canaryEnabled: true,
    desired: DESIRED,
    statuses: input().statuses,
  });
  return shell({
    now: NOW,
    rev: 42,
    build: 'abc123',
    attention,
    badges,
    lastTickAt: NOW,
    lastRefreshAt: null,
    nextRefreshAt: NOW,
    refreshed: false,
    ...patch,
  });
}

function canaryView(ev: EvalInput): CanaryState {
  return {
    enabled: true,
    hour_utc: 16,
    next_scheduled_at: new Date(NOW + 90 * MIN).toISOString(),
    today: ev.canaryRecent[0] === undefined ? null : runView(ev.canaryRecent[0]),
    active: null,
    recent: ev.canaryRecent.map(runView),
    manual_today: 0,
    manual_limit: CANARY_MANUAL_PER_DAY,
  };
}

const GUARD: GuardView = {
  desired: { level: 'normal', reason: 'quota_normal', until: null, source: 'auto' },
  override: null,
  thresholds: { shed_percent: 80, clear_percent: 70 },
  apps: {
    'mail-hero': {
      state: { level: 'normal', reason: null, until: null, set_at: null, deferred: [] },
      last_call_at: null,
      last_error: null,
    },
    todofy: {
      state: { level: 'normal', reason: null, until: null, set_at: null, deferred: [] },
      last_call_at: null,
      last_error: null,
    },
    watch: {
      state: { level: 'normal', reason: null, until: null, set_at: null, deferred: [] },
      last_call_at: null,
      last_error: null,
    },
  },
};

function digestView(items: readonly OpsReportItem[]): Digest {
  // HomeState's digest: the items, and the retired daily task's fields neutral.
  return {
    items,
    enabled: false,
    last_sent_at: null,
    last_generated_at: null,
    last_receipt: null,
    last_error: null,
    next_due_at: null,
  };
}

const bytes = (value: unknown): number => new TextEncoder().encode(JSON.stringify(value)).byteLength;

/** A completed check without findings (a normal day). */
const DRIFT_OK = driftView(
  { ...NO_DRIFT, checked_at: NOW - 8 * 60 * MIN, desired_workers: 7, last_run_day: '2026-09-29' },
  true,
  NOW,
);
/** A check at its finding bound with long synthetic names, and a failed attempt (a heavy day). */
const HEAVY_FINDINGS = Array.from({ length: 50 }, (_, i) => ({
  category: 'bindings' as const,
  script: `a-long-synthetic-worker-name-${String(i % 7)}`,
  name: `A_LONG_SYNTHETIC_BINDING_NAME_${String(i).padStart(3, '0')}`,
  kind: 'changed' as const,
  expected: 'secret_text',
  actual: 'plain_text',
}));
const DRIFT_HEAVY = driftView(
  {
    ...NO_DRIFT,
    checked_at: NOW - 30 * MIN,
    desired_workers: 7,
    counts: { ...countFindings(HEAVY_FINDINGS), scripts: 3, custom_domains: 9 },
    findings: HEAVY_FINDINGS,
    last_run_day: '2026-09-28',
    running_day: '2026-09-29',
    last_error: 'http_403',
    last_error_step: 'script',
    last_error_at: NOW - 30 * MIN,
    consecutive_failed_days: 2,
  },
  true,
  NOW,
);

// ---- a heavy day: everything the bounds allow that a real day could plausibly show ----------------

/** 20 digest items (the report maximum) with 3 metrics each. */
const HEAVY_ITEMS: OpsReportItem[] = Array.from({ length: 20 }, (_, i) => ({
  source: i % 2 === 0 ? 'mail-hero' : 'todofy',
  code: `synthetic_condition_${String(i).padStart(2, '0')}`,
  severity: i < 5 ? 'critical' : 'warning',
  since: '2026-09-29T11:20:00.000Z',
  metrics: { count: 12345, percent: 87.5, age_seconds: 86400 },
}));

/** 16 signals (the ops-v1 maximum) with 3 metrics each, on a degraded app. */
const HEAVY_SIGNALS: OpsSignal[] = Array.from({ length: 16 }, (_, i) =>
  signal(
    i < 4
      ? (['delivery_failed', 'parse_failed', 'capacity_85', 'pending_stale'][i] ?? 'x')
      : `future_signal_${String(i)}`,
    i < 8 ? 'critical' : 'warning',
    { count: 3, percent: 91.2, age_seconds: 7200 },
    '2026-09-29T11:20:00Z',
  ),
);

function heavyInput(): EvalInput {
  const failing = Array.from({ length: 14 }, (_, i) =>
    run(new Date(NOW - (i + 1) * DAY).toISOString().slice(0, 10), 'failed', 'delivery', 'retry_window_expired'),
  );
  return input({
    statuses: {
      'mail-hero': status('mail-hero', { health: 'degraded', signals: HEAVY_SIGNALS }),
      todofy: status('todofy', {
        health: 'degraded',
        signals: HEAVY_SIGNALS.map((s, i) => ({
          ...s,
          code: i < 3 ? (['gemini_budget_95', 'attention', 'due_backlog'][i] ?? 'x') : s.code,
        })),
      }),
    },
    scripts: scripts(usageWithScripts(20)),
    canaryRecent: failing,
  });
}

describe('serialization and the ETag', () => {
  it('keeps the ETag while only generated_at changes, and answers a match with no body', () => {
    const a = serializeView(base({ now: NOW }), null);
    const b = serializeView({ ...base({ now: NOW }), generated_at: new Date(NOW + 20_000).toISOString() }, null);
    expect(a.etag).toMatch(/^"42-[0-9a-f]{8}"$/);
    expect(b.etag).toBe(a.etag);
    expect(b.body).not.toBe(a.body);
    expect(serializeView(base(), a.etag)).toEqual({ etag: a.etag, body: null, bytes: 0 });
    expect(etagMatches(`W/${a.etag}, "other"`, a.etag)).toBe(true);
    // Anything else in the body changes it, the level of a stale check included.
    expect(serializeView(base({ rev: 43 }), a.etag).body).not.toBeNull();
    expect(
      serializeView(
        base({}, [
          { source: 'todofy', code: 'attention', severity: 'warning', since: '2026-09-29T11:20:00.000Z', metrics: {} },
        ]),
        a.etag,
      ).body,
    ).not.toBeNull();
    expect(fnv1a('')).toBe('811c9dc5');
  });

  it('rounds the time-derived refresh fields to the minute', () => {
    const shellAt = (now: number) => base({ now, nextRefreshAt: now - 5 * MIN });
    expect(shellAt(NOW + 10_000).refresh).toEqual({
      last_tick_at: new Date(NOW).toISOString(),
      next_tick_at: '2026-09-29T15:00:00.000Z',
      last_refresh_at: null,
      next_refresh_at: new Date(NOW).toISOString(),
      refreshed: false,
    });
    expect(serializeView(shellAt(NOW + 10_000), null).etag).toBe(serializeView(shellAt(NOW + 50_000), null).etag);
    // HomeState passes `now` itself for a view without a refresh (flows, ops) and for a refresh that is due: the
    // answer and its ETag still hold within the minute (a repeat GET is a 304), and a later one stays as it is.
    const dueAt = (now: number) => base({ now, nextRefreshAt: now });
    expect(dueAt(NOW + 10_000).refresh.next_refresh_at).toBe(new Date(NOW).toISOString());
    expect(serializeView(dueAt(NOW + 10_000), null).etag).toBe(serializeView(dueAt(NOW + 50_000), null).etag);
    expect(base({ now: NOW + 10_000, nextRefreshAt: NOW + 10_001 }).refresh.next_refresh_at).toBe(
      new Date(NOW + 10_001).toISOString(),
    );
    expect(nextTickAt(Date.parse('2026-09-29T14:59:59Z'))).toBe(Date.parse('2026-09-29T15:00:00Z'));
    expect(nextTickAt(Date.parse('2026-09-29T15:00:00Z'))).toBe(Date.parse('2026-09-29T15:30:00Z'));
  });
});

describe('the views', () => {
  it('home: every tile but the hidden one, one line per flow, four mini bars without contributors', () => {
    const ev = input();
    const home = homeView(base(), ev, usageView(), DESIRED);
    const tiles = [
      'mail-hero',
      'todofy',
      'links',
      'watch',
      'website',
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
    ];
    expect(
      designed(
        home.entries.map((e) => e.id),
        tiles,
      ),
    ).toEqual(tiles);
    expect(home.entries.map((e) => e.id).sort()).toEqual(
      REGISTRY.entries
        .filter((e) => e.group !== 'hidden')
        .map((e) => e.id)
        .sort(),
    );
    expect(home.entries.find((entry) => entry.id === 'storage')).toMatchObject({
      level: 'ok',
      reason: null,
      metric: null,
    });
    // A link-only entry (synthetic: the registry has none) is a tile at level link, never probed.
    const linked = homeView(base(), ev, usageView(), DESIRED, withLinkOnly()).entries.find(
      (e) => e.id === LINK_ONLY_ENTRY.id,
    );
    expect(linked).toMatchObject({ level: 'link', reason: null, metric: null, checked_at: null });
    expect(home.flows.map((f) => f.id)).toEqual([
      'mail-to-task',
      'gtd',
      'site-publish',
      'daily-newsletter',
      'web-watch',
    ]);
    expect(home.flows[0]).not.toHaveProperty('stages');
    expect(home.cloudflare.quota.map((q) => q.id)).toEqual(HOME_QUOTA_IDS);
    expect(home.cloudflare.quota.every((q) => q.breakdown.length === 0)).toBe(true);
    expect(home.cloudflare).toMatchObject({ usage_status: 'ok', workers: 5, errors_today: 3, guard_level: 'normal' });
    // Home creates no daily task in Tasks: the retired summary stays neutral.
    expect(home.digest).toEqual({ last_sent_at: null, accepted: null });
    // Application URLs come from the registry; the exact Actions run is status evidence. only.
    expect(JSON.stringify(home)).not.toMatch(
      /ziyixi\.science|https?:\/\/(?!developers\.cloudflare\.com|github\.com\/example\/cloud\/actions\/runs\/[1-9][0-9]*)/,
    );
  });

  it('flows: the canary only on the mail flow, with its last ok run', () => {
    const ev = input({ canaryRecent: fortnight(run('2026-09-29', 'ok', null, null, 9)) });
    const flows = flowsView(base(), ev, canaryView(ev));
    expect(flows.flows.map((f) => [f.id, f.canary?.id ?? null])).toEqual([
      ['mail-to-task', 'mail-todofy'],
      ['gtd', null],
      ['site-publish', null],
      ['daily-newsletter', null],
      ['web-watch', null],
    ]);
    expect(flows.flows[0]?.canary).toMatchObject({
      last_ok_at: '2026-09-29T09:06:00.000Z',
      manual_limit: CANARY_MANUAL_PER_DAY,
    });
    expect(flows.flows[0]?.canary?.recent).toHaveLength(14);
  });

  it.each([0, 5, 20])('cloudflare: %i scripts in the Worker table, resources and the quota rows', (count) => {
    const usage = usageWithScripts(count);
    const doc = usageDoc(usage);
    const view = cloudflareView(base(), NOW, {
      usage: usageView(usage),
      usageDoc: doc,
      scripts: count === 0 ? null : scripts(usage),
      guard: GUARD,
      drift: DRIFT_OK,
    });
    expect(view.workers).toHaveLength(count);
    expect(view.usage.rows).toHaveLength(14);
    expect(view.resources.map((r) => r.kind)).toEqual(['d1', 'd1', 'do', 'do', 'do', 'r2', 'r2']);
    // The stored rows carry raw keys; the view joins the D1/DO/R2 ones to the registry.
    expect(doc.rows.flatMap((r) => r.breakdown).some((item) => 'kind' in item)).toBe(false);
    expect(view.usage.rows.find((r) => r.id === 'r2_storage')?.breakdown).toEqual([
      { name: 'mail-hero-store', value: 781_000_000, kind: 'r2', resource: 'mail-hero-store' },
      { name: 'backup-synthetic', value: 56_000_000, kind: 'r2' },
    ]);
    expect(
      view.usage.rows
        .find((r) => r.id === 'do_rows_written')
        ?.breakdown.every((item) => item.kind === 'do' && item.resource === undefined),
    ).toBe(true);
    expect(view.usage.rows.find((r) => r.id === 'workers_requests')?.breakdown.every((item) => !('kind' in item))).toBe(
      true,
    );
    expect(view.do_storage_bytes).toBeNull();
    expect(view.workers_truncated).toBe(false);
    expect(bytes(view)).toBeLessThanOrEqual(viewBodyBudget('cloudflare'));

    // Non-ok status breakdown fields conform byte-for-byte with dashboard.ui.v1.
    if (count > 0) {
      const docScripts = scripts(usage);
      const withStatuses: CfScriptsDoc = {
        ...docScripts,
        scripts: docScripts.scripts.map((s, idx) =>
          idx === 0
            ? {
                ...s,
                today: {
                  ...s.today,
                  exceeded_resources: 2,
                  client_disconnected: 1,
                  script_exception: 3,
                  do_exceeded_resources: 1,
                  do_client_disconnected: 4,
                  do_script_exception: 2,
                },
              }
            : s,
        ),
      };
      const cfWithStatus = cloudflareView(base(), NOW, {
        usage: usageView(usage),
        usageDoc: doc,
        scripts: withStatuses,
        guard: GUARD,
        drift: DRIFT_OK,
      });
      expect(cfWithStatus.workers.some((w) => w.exceeded_resources === 2 && w.do_client_disconnected === 4)).toBe(true);
    }
  });

  it('ops: guard, the canary with its id, the digest and every ops-v1 app in registry order', () => {
    const ev = input();
    const ops = opsView(base(), {
      guard: GUARD,
      canary: canaryView(ev),
      digest: digestView([]),
      statuses: ev.statuses,
    });
    const apps = [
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
    ];
    expect(
      designed(
        ops.apps.map((a) => a.entry),
        apps,
      ),
    ).toEqual(apps);
    expect(ops.apps.map((a) => a.entry)).toEqual(
      REGISTRY.entries.filter((e) => e.status.type === 'ops_v1').map((e) => e.id),
    );
    expect(ops.apps[0]).toMatchObject({
      reachable: true,
      error: null,
      consecutive_failures: 0,
      status: { app: 'mail-hero' },
    });
    expect(ops.canary.id).toBe('mail-todofy');
    expect(ops.guard.apps).toHaveProperty('todofy');
    // An entry Home only probes gets a card when its probe answers an OpsStatus (synthetic: the public registry has none).
    const probed = {
      ...LINK_ONLY_ENTRY,
      id: 'probe-demo',
      status: {
        type: 'public_http' as const,
        url: 'https://probe-demo.ziyixi.science/healthz/ops',
        expect: [200],
        content_type: 'application/json',
        body: 'ops_v1' as const,
        enabled: true,
      },
    };
    const plain = {
      ...probed,
      id: 'plain-demo',
      status: { type: 'public_http' as const, url: 'https://plain-demo.ziyixi.science/', expect: [200], enabled: true },
    };
    const registry = { ...withLinkOnly(), entries: [...withLinkOnly().entries, probed, plain] };
    const answered = status('watch', { app: 'probe-demo' });
    const cards = opsView(
      base(),
      {
        guard: GUARD,
        canary: canaryView(ev),
        digest: digestView([]),
        statuses: { ...ev.statuses, 'probe-demo': answered },
      },
      registry,
    ).apps;
    expect(cards.map((card) => card.entry)).toContain('probe-demo');
    expect(cards.map((card) => card.entry)).not.toContain('plain-demo');
    expect(cards.map((card) => card.entry)).not.toContain(LINK_ONLY_ENTRY.id);
    expect(cards.find((card) => card.entry === 'probe-demo')).toMatchObject({
      reachable: true,
      error: null,
      status: { app: 'probe-demo' },
    });
  });

  it('stays within the body budgets on the mockup day (one warning, 14 runs, 5 Workers)', () => {
    const gemini = status('todofy', {
      health: 'degraded',
      signals: [signal('gemini_budget_80', 'warning', { percent: 82 }, '2026-09-29T11:20:00Z')],
    });
    const ev = input({
      statuses: { 'mail-hero': status('mail-hero'), todofy: gemini, watch: status('watch') },
      canaryRecent: fortnight(run('2026-09-29', 'ok', null, null, 9)),
    });
    const item: OpsReportItem = {
      source: 'todofy',
      code: 'gemini_budget_80',
      severity: 'warning',
      since: '2026-09-29T11:20:00.000Z',
      metrics: { percent: 82 },
    };
    const day = base({}, [item]);
    const sizes = {
      home: bytes(homeView(day, ev, usageView(REALISTIC_USAGE), DESIRED)),
      flows: bytes(flowsView(day, ev, canaryView(ev))),
      cloudflare: bytes(
        cloudflareView(day, NOW, {
          usage: usageView(REALISTIC_USAGE),
          usageDoc: usageDoc(REALISTIC_USAGE),
          scripts: ev.scripts,
          guard: GUARD,
          drift: DRIFT_OK,
        }),
      ),
      ops: bytes(
        opsView(day, { guard: GUARD, canary: canaryView(ev), digest: digestView([item]), statuses: ev.statuses }),
      ),
    };
    for (const view of ['home', 'flows', 'cloudflare', 'ops'] as const)
      expect({ view, bytes: sizes[view] }).toEqual({ view, bytes: Math.min(sizes[view], viewBodyBudget(view)) });
  });

  it('stays within VIEW_BODY_MAX on a heavy day (20 items, 16 signals per app, 14 failed runs, 20 scripts)', () => {
    const ev = heavyInput();
    const shellHeavy = base({}, HEAVY_ITEMS);
    const sizes = {
      home: bytes(homeView(shellHeavy, ev, usageView(usageWithScripts(20)), DESIRED)),
      flows: bytes(flowsView(shellHeavy, ev, canaryView(ev))),
      cloudflare: bytes(
        cloudflareView(shellHeavy, NOW, {
          usage: usageView(usageWithScripts(20)),
          usageDoc: usageDoc(usageWithScripts(20)),
          scripts: ev.scripts,
          guard: GUARD,
          drift: DRIFT_HEAVY,
        }),
      ),
      ops: bytes(
        opsView(shellHeavy, {
          guard: GUARD,
          canary: canaryView(ev),
          digest: digestView(HEAVY_ITEMS),
          statuses: ev.statuses,
        }),
      ),
    };
    for (const view of ['home', 'flows', 'cloudflare', 'ops'] as const)
      expect({ view, bytes: sizes[view] }).toEqual({ view, bytes: Math.min(sizes[view], VIEW_BODY_MAX) });
  });

  it('bounds the Cloudflare view at CF_SCRIPTS_MAX remembered scripts on a heavy day, active ones first (C2)', () => {
    // 100 remembered scripts with long names: 30 active today, 70 seen on earlier days.
    const record = (i: number): ScriptRecord => {
      const active = i < 30;
      return {
        script: `a-long-remembered-worker-name-${String(i).padStart(3, '0')}`,
        first_seen_day: '2026-09-01',
        last_seen_day: active ? '2026-09-29' : `2026-09-${String(1 + (i % 28)).padStart(2, '0')}`,
        last_active_hour: active ? NOW - 60 * MIN : null,
        day: '2026-09-29',
        today: active
          ? {
              requests: 1_000_000 + i,
              errors: 99_999,
              subrequests: 999_999,
              cpu_p50_us: 9_999,
              cpu_p99_us: 99_999,
              do_requests: 999_999,
              do_errors: 9_999,
            }
          : {
              requests: 0,
              errors: 0,
              subrequests: 0,
              cpu_p50_us: null,
              cpu_p99_us: null,
              do_requests: null,
              do_errors: null,
            },
      };
    };
    const doc: CfScriptsDoc = {
      since: NOW - 30 * DAY,
      observed_at: NOW,
      day: '2026-09-29',
      truncated: true,
      scripts: Array.from({ length: CF_SCRIPTS_MAX }, (_, i) => record(i)),
    };
    const view = cloudflareView(base({}, HEAVY_ITEMS), NOW, {
      usage: usageView(usageWithScripts(20)),
      usageDoc: usageDoc(usageWithScripts(20)),
      scripts: doc,
      guard: GUARD,
      drift: DRIFT_HEAVY,
    });
    expect(view.drift.findings).toHaveLength(DRIFT_VIEW_FINDINGS_MAX);
    expect(view.drift.findings_omitted).toBe(50 + 12 - DRIFT_VIEW_FINDINGS_MAX);
    expect(view.workers).toHaveLength(CF_VIEW_WORKERS_MAX);
    expect(view.workers_omitted).toBe(CF_SCRIPTS_MAX - CF_VIEW_WORKERS_MAX);
    // Every script active today is listed; the omitted ones are the least recently seen.
    expect(view.workers.filter((row) => row.requests > 0)).toHaveLength(30);
    const listedIdle = view.workers.filter((row) => row.requests === 0).map((row) => row.last_seen_day);
    expect(Math.min(...listedIdle.map((day) => Date.parse(day)))).toBeGreaterThanOrEqual(Date.parse('2026-09-08'));
    expect(bytes(view)).toBeLessThanOrEqual(VIEW_BODY_MAX);
    // Under the cap nothing is left out.
    expect(capWorkers(view.workers.slice(0, 10))).toEqual({ rows: view.workers.slice(0, 10), omitted: 0 });
  });
});

describe('documented budgets', () => {
  /** The first "≤ N KiB" (and "≤ M rows read") of each `GET <route>` row of a table in `text`. */
  function documented(text: string): Map<string, { kib: number; rows: number | null }> {
    const found = new Map<string, { kib: number; rows: number | null }>();
    for (const line of text.split('\n')) {
      const route = /GET\s+\/api\/v1\/([a-z]+?)(?:View)?\b/.exec(line)?.[1];
      const kib = /≤ (\d+) KiB/.exec(line)?.[1];
      if (route === undefined || kib === undefined) continue;
      const rows = /≤ (\d+) rows read/.exec(line)?.[1];
      found.set(route, { kib: Number(kib), rows: rows === undefined ? null : Number(rows) });
    }
    return found;
  }

  it('the route table of api-types.ts states VIEW_BODY_BUDGET and VIEW_ROWS_READ', () => {
    const header = apiTypesSource.split('*/', 1)[0] ?? '';
    const rows = documented(header);
    expect([...rows.keys()].sort()).toEqual(Object.keys(VIEW_BODY_BUDGET).sort());
    for (const [view, budget] of Object.entries(VIEW_BODY_BUDGET)) {
      expect({ view, kib: rows.get(view)?.kib }).toEqual({ view, kib: budget / 1024 });
      if (view in VIEW_ROWS_READ)
        expect({ view, rows: rows.get(view)?.rows }).toEqual({
          view,
          rows: VIEW_ROWS_READ[view as keyof typeof VIEW_ROWS_READ],
        });
    }
  });

  it('the route table of current docs/design.md states VIEW_BODY_BUDGET', () => {
    const rows = documented(design.split('\n| Route | Served by | Budget |', 2)[1]?.split('\n\n', 1)[0] ?? '');
    expect([...rows.keys()].sort()).toEqual(Object.keys(VIEW_BODY_BUDGET).sort());
    for (const [view, budget] of Object.entries(VIEW_BODY_BUDGET))
      expect({ view, kib: rows.get(view)?.kib }).toEqual({ view, kib: budget / 1024 });
  });
});
