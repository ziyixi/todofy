import { describe, expect, it } from 'vitest';
import mailHeroDegraded from '../../../contracts/ops-v1/fixtures/OpsStatus/mail-hero-degraded.json';
import todofyOk from '../../../contracts/ops-v1/fixtures/OpsStatus/todofy-ok.json';
import unavailable from '../../../contracts/ops-v1/fixtures/OpsStatus/status-unavailable.json';
import type { OpsReportItem, OpsStatus } from '@ziyixi/proto/ops/v1/ops_wire';
import { DIGEST_ITEMS_MAX } from '../src/idl.ts';
import { METRICS_MAX_KEYS, OPS_APPS } from '../src/ops-client.ts';
import type { OpsApp, QuotaRow } from '../src/api-types.ts';
import { finish, newRun } from '../src/canary.ts';
import { NO_DRIFT } from '../src/drift.ts';
import {
  candidates as digestCandidates,
  cleanMetrics,
  finalizeItems,
  itemKey,
  type Candidate,
  type DigestInput,
} from '../src/digest.ts';
import { HOME_ITEM_CODES } from '../src/item-codes.ts';

const NOW = Date.parse('2026-09-29T14:00:00Z');

function quota(id: QuotaRow['id'], percent: number): QuotaRow {
  return {
    id,
    period: 'daily',
    unit: 'rows',
    used: percent * 1000,
    limit: 100_000,
    percent,
    projected: percent * 1500,
    projected_percent: percent * 1.5,
    guard_trigger: true,
    truncated: false,
    breakdown: [],
    source: 'https://developers.cloudflare.com/',
  };
}

/** One value per app Home calls, a new app's included. */
function perApp<T>(make: (app: OpsApp) => T): Record<OpsApp, T> {
  return Object.fromEntries(OPS_APPS.map((app) => [app, make(app)])) as Record<OpsApp, T>;
}

function input(overrides: Partial<DigestInput> = {}): DigestInput {
  return {
    now: NOW,
    usage: { configured: true, fresh: true, rows: [], fetched_at: NOW, consecutive_failures: 0, last_http_status: 200 },
    desired: { level: 'normal', reason: 'quota_normal', until: null, source: 'auto' },
    guardFailures: perApp(() => 0),
    latestFinished: null,
    lastTickAt: NOW,
    apps: {
      ...perApp(() => ({ consecutive_failures: 0, status: null, status_at: null })),
      todofy: { consecutive_failures: 0, status: todofyOk as OpsStatus, status_at: NOW - 60_000 },
    },
    ...overrides,
  };
}

/** Every source:code the digest raised in a case here that no status it read carried (the last case reads them). */
const RAISED = new Set<string>();

/** The digest's candidates, each that no read status carried remembered in RAISED. */
function candidates(value: DigestInput): Candidate[] {
  const carried = new Set<string>();
  for (const [source, health] of [...Object.entries(value.apps), ...Object.entries(value.probed ?? {})])
    for (const signal of health.status?.signals ?? []) carried.add(itemKey({ source, code: signal.code }));
  const out = digestCandidates(value);
  for (const candidate of out) if (!carried.has(itemKey(candidate))) RAISED.add(itemKey(candidate));
  return out;
}

function items(overrides: Partial<DigestInput> = {}): OpsReportItem[] {
  return finalizeItems(candidates(input(overrides)), new Map(), NOW);
}

describe('digest items', () => {
  it('is empty for a healthy system', () => {
    expect(items()).toEqual([]);
  });

  it('judges quota items on the measured value, not the percent rounded to 0.1', () => {
    // 79.95 % and 94.95 % display as 80.0 and 95.0 but are below the thresholds.
    const edge = (id: QuotaRow['id'], used: number): QuotaRow => ({ ...quota(id, Math.round(used / 100) / 10), used });
    const list = items({
      usage: { ...input().usage, rows: [edge('d1_rows_read', 79_950), edge('do_rows_written', 94_950)] },
    });
    expect(list.map((i) => [i.code, i.severity])).toEqual([['do_rows_written_high', 'warning']]);
  });

  it('reports quota rows at 80 % (warning) and 95 % (critical) with numeric metrics', () => {
    const list = items({
      usage: {
        ...input().usage,
        rows: [quota('d1_rows_read', 81.5), quota('do_rows_written', 96), quota('workers_requests', 50)],
      },
    });
    expect(list.map((i) => [i.source, i.code, i.severity])).toEqual([
      ['cloudflare', 'do_rows_written_high', 'critical'],
      ['cloudflare', 'd1_rows_read_high', 'warning'],
    ]);
    expect(list[1]?.metrics).toEqual({ percent: 81.5, used: 81_500, limit: 100_000, projected_percent: 122.25 });
    // Stale usage: no quota items.
    expect(items({ usage: { ...input().usage, fresh: false, rows: [quota('d1_rows_read', 99)] } })).toEqual([]);
  });

  it('reports the stores over their declared size under their kind, once a kind, on a fresh read only', () => {
    const over = [
      { kind: 'r2' as const, id: 'links-backups', used_bytes: 300_000_000, limit_bytes: 100_000_000 },
      { kind: 'r2' as const, id: 'mail-hero-store', used_bytes: 2_500_000_000, limit_bytes: 2_000_000_000 },
      { kind: 'd1' as const, id: 'links-db', used_bytes: 110_000_000, limit_bytes: 100_000_000 },
    ];
    const usage = { ...input().usage, stores_over_limit: over };
    const list = items({ usage });
    expect(list.map((i) => [i.source, i.code, i.severity])).toEqual([
      ['cloudflare', 'd1_storage_high', 'warning'],
      ['cloudflare', 'r2_storage_high', 'warning'],
    ]);
    expect(list[1]?.metrics).toEqual({
      stores_over_limit: 2,
      percent: 300,
      used_bytes: 300_000_000,
      limit_bytes: 100_000_000,
      links_backups_bytes: 300_000_000,
      mail_hero_store_bytes: 2_500_000_000,
    });
    expect(items({ usage: { ...usage, fresh: false } })).toEqual([]);
    // The kind's own row at its allowance is the more urgent of the two.
    const row = { ...quota('r2_storage', 96), period: 'storage' as const, projected: null, projected_percent: null };
    expect(items({ usage: { ...usage, rows: [row] } }).filter((i) => i.code === 'r2_storage_high')).toEqual([
      expect.objectContaining({ severity: 'critical', metrics: { percent: 96, used: 96_000, limit: 100_000 } }),
    ]);
  });

  it('reports Workers AI neurons as ai_neurons_high at 80 % (warning) and 95 % (critical)', () => {
    const ai = (percent: number): QuotaRow => ({
      ...quota('ai_neurons', percent),
      unit: 'neurons',
      used: percent * 100,
      limit: 10_000,
      guard_trigger: false,
    });
    const at = (percent: number) =>
      items({ usage: { ...input().usage, rows: [ai(percent)] } }).map((i) => [i.source, i.code, i.severity]);
    expect(at(79.9)).toEqual([]);
    expect(at(80)).toEqual([['cloudflare', 'ai_neurons_high', 'warning']]);
    expect(at(94.9)).toEqual([['cloudflare', 'ai_neurons_high', 'warning']]);
    expect(at(95)).toEqual([['cloudflare', 'ai_neurons_high', 'critical']]);
    expect(items({ usage: { ...input().usage, rows: [ai(97)] } })[0]?.metrics).toEqual({
      percent: 97,
      used: 9700,
      limit: 10_000,
      projected_percent: 145.5,
    });
    // Not a guard trigger, so no guard_shed item comes with it (the desired guard stays normal).
    expect(items({ usage: { ...input().usage, rows: [ai(99)] } }).map(itemKey)).toEqual(['cloudflare:ai_neurons_high']);
  });

  it('warns when any single Durable Object namespace exceeds 15 % of the daily duration allowance (1,950 GB-s)', () => {
    const doRow = (breakdown: QuotaRow['breakdown'], used = 3_000): QuotaRow => ({
      ...quota('do_duration', Math.round((used / 13_000) * 1000) / 10),
      unit: 'gb_seconds',
      used,
      limit: 13_000,
      breakdown,
    });
    // Exactly at 1,950 GB-s (15 %): no warning.
    expect(
      items({
        usage: {
          ...input().usage,
          rows: [
            doRow([
              { name: 'ns-a', value: 1_950 },
              { name: 'ns-b', value: 1_050 },
            ]),
          ],
        },
      }),
    ).toEqual([]);
    // Above 1,950 GB-s: warns even when account-wide DO duration is well below 80 %.
    const high = items({
      usage: {
        ...input().usage,
        rows: [
          doRow(
            [
              { name: 'ns-a', value: 2_600 },
              { name: 'ns-b', value: 2_000 },
              { name: 'ns-c', value: 400 },
            ],
            5_000,
          ),
        ],
      },
    });
    expect(high).toEqual([
      {
        source: 'cloudflare',
        code: 'do_namespace_duration_high',
        severity: 'warning',
        since: '2026-09-29T14:00:00.000Z',
        metrics: { used: 2_600, percent: 20, limit: 1_950, namespaces: 2 },
      },
    ]);
  });

  it('reports the analytics token missing or failing for 2 h', () => {
    expect(items({ usage: { ...input().usage, configured: false } }).map(itemKey)).toEqual([
      'dashboard:usage_not_configured',
    ]);
    const failing = {
      ...input().usage,
      consecutive_failures: 5,
      fetched_at: NOW - 2 * 3_600_000,
      last_http_status: 401,
    };
    expect(items({ usage: failing })).toMatchObject([
      { code: 'usage_unavailable', metrics: { consecutive_failures: 5, http_status: 401 } },
    ]);
    expect(items({ usage: { ...failing, fetched_at: NOW - 3_600_000 } })).toEqual([]);
    expect(items({ usage: { ...failing, fetched_at: null, last_http_status: null } })).toMatchObject([
      { metrics: { http_status: 0 } },
    ]);
  });

  it('reports configuration drift by category counts, and a drift check failing two days in a row', () => {
    const counts = { ...NO_DRIFT.counts, personal: 4, bindings: 1, account_changes: 3 };
    const drift = { ...NO_DRIFT, checked_at: NOW - 3_600_000, counts };
    expect(candidates(input({ drift: { configured: true, doc: drift } }))).toEqual([
      {
        source: 'dashboard',
        code: 'config_drift',
        severity: 'warning',
        metrics: { total: 5, bindings: 1, personal: 4 },
      },
    ]);
    // Nothing without findings, before the first check, or without the token (usage_not_configured covers that).
    expect(candidates(input({ drift: { configured: true, doc: { ...drift, counts: NO_DRIFT.counts } } }))).toEqual([]);
    expect(
      candidates(
        input({ drift: { configured: true, doc: { ...drift, counts: { ...NO_DRIFT.counts, account_changes: 3 } } } }),
      ),
    ).toEqual([]);
    expect(candidates(input({ drift: { configured: true, doc: NO_DRIFT } }))).toEqual([]);
    expect(candidates(input({ drift: { configured: false, doc: drift } }))).toEqual([]);
    expect(
      candidates(input({ drift: { configured: true, doc: { ...NO_DRIFT, consecutive_failed_days: 1 } } })),
    ).toEqual([]);
    expect(
      candidates(input({ drift: { configured: true, doc: { ...NO_DRIFT, consecutive_failed_days: 2 } } })),
    ).toEqual([
      { source: 'dashboard', code: 'drift_unavailable', severity: 'warning', metrics: { consecutive_failed_days: 2 } },
    ]);
  });

  it("reports the usage history's anomaly of yesterday, and a line that runs out before its period ends on a fresh read only", () => {
    const forecast = {
      quota: 'do_requests' as const,
      used: 700_000,
      limit: 1_000_000,
      period_end: '2026-10-23',
      period_days_left: 24,
      rate: 25_000,
      rate_days: 7,
      window_extra: 0,
      days_left: 12,
      runs_out: true,
      remaining_at_period_end: -300_000,
      window_ends_at: null,
      remaining_after_window: null,
      windows: 0,
      period_days: 30,
    };
    const usageHistory = {
      anomalies: [{ quota: 'workers_requests' as const, day: '2026-09-28', used: 9000, baseline: 2000, ratio: 4.5 }],
      forecasts: [forecast, { ...forecast, quota: 'd1_rows_read' as const, runs_out: false, days_left: null }],
    };
    expect(items({ usageHistory }).map((item) => [item.source, item.code, item.severity, item.metrics])).toEqual([
      [
        'cloudflare',
        'do_requests_exhaustion',
        'warning',
        {
          days_left: 12,
          period_days_left: 24,
          used: 700_000,
          limit: 1_000_000,
          rate: 25_000,
          rate_days: 7,
          remaining_at_period_end: -300_000,
          window_extra: 0,
          windows: 0,
        },
      ],
      ['cloudflare', 'workers_requests_anomaly', 'warning', { used: 9000, baseline: 2000, ratio: 4.5 }],
    ]);
    const stale = {
      configured: true,
      fresh: false,
      rows: [],
      fetched_at: NOW - 3 * 3_600_000,
      consecutive_failures: 0,
      last_http_status: 200,
    };
    expect(items({ usageHistory, usage: stale }).map((item) => item.code)).toEqual(['workers_requests_anomaly']);
    expect(items({ usageHistory: null })).toEqual([]);
  });

  it('reports stopped cron ticks (none completed for 75 minutes, or none ever)', () => {
    expect(items({ lastTickAt: NOW - 75 * 60_000 })).toEqual([]);
    expect(items({ lastTickAt: NOW - 3 * 3_600_000 })).toEqual([
      {
        source: 'dashboard',
        code: 'tick_stale',
        severity: 'warning',
        since: '2026-09-29T11:00:00.000Z',
        metrics: { minutes_since: 180 },
      },
    ]);
    expect(items({ lastTickAt: null }).map(itemKey)).toEqual(['dashboard:tick_stale']);
  });

  it("reports Home's own backup: stale (critical) and a failed last job (warning), nothing without its bucket", () => {
    const day = 86_400_000;
    expect(items({ backup: null })).toEqual([]);
    expect(
      items({
        backup: {
          status: 'ok',
          last_backup_at: NOW - day,
          last_key: 'backups/2026-09-28T054700Z/',
          since: NOW - 9 * day,
          failed_jobs: 0,
        },
      }),
    ).toEqual([]);
    expect(
      items({
        backup: {
          status: 'failed',
          last_backup_at: NOW - 4 * day,
          last_key: 'backups/2026-09-25T054700Z/',
          since: NOW - 9 * day,
          failed_jobs: 2,
        },
      }),
    ).toEqual([
      {
        source: 'dashboard',
        code: 'backup_stale',
        severity: 'critical',
        since: '2026-09-29T14:00:00.000Z',
        metrics: { age_seconds: 4 * 86_400, has_backup: 1 },
      },
      {
        source: 'dashboard',
        code: 'backup_failed',
        severity: 'warning',
        since: '2026-09-29T14:00:00.000Z',
        metrics: {},
      },
    ]);
  });

  it("reports Home's own second copy: failed and stale (warnings), nothing without its binding", () => {
    const day = 86_400_000;
    const copy = {
      status: 'ok' as const,
      copied_at: NOW - day,
      backup_at: NOW - day - 60_000,
      code: null,
      since: NOW - 9 * day,
    };
    expect(items({ secondCopy: null })).toEqual([]);
    expect(
      items({ secondCopy: { status: 'not_configured', copied_at: null, backup_at: null, code: null, since: null } }),
    ).toEqual([]);
    expect(items({ secondCopy: copy })).toEqual([]);
    expect(
      items({ secondCopy: { ...copy, status: 'failed', code: 'caller_not_allowed', backup_at: NOW - 4 * day } }),
    ).toEqual([
      {
        source: 'dashboard',
        code: 'second_copy_failed',
        severity: 'warning',
        since: '2026-09-29T14:00:00.000Z',
        metrics: { caller_not_allowed: 1 },
      },
      {
        source: 'dashboard',
        code: 'second_copy_stale',
        severity: 'warning',
        since: '2026-09-29T14:00:00.000Z',
        metrics: { age_seconds: 4 * 86_400, has_copy: 1 },
      },
    ]);
    // No copy three days after the copy found its binding.
    expect(
      items({
        secondCopy: { status: 'waiting', copied_at: null, backup_at: null, code: null, since: NOW - 4 * day },
      }).map(itemKey),
    ).toEqual(['dashboard:second_copy_stale']);
  });

  it("reports Home's own restore drill: the newest failed by its code, and none passed for 35 days (warnings)", () => {
    const day = 86_400_000;
    const passed = {
      started_at: NOW - 2 * day,
      finished_at: NOW - 2 * day + 60_000,
      backup: 'backups/2026-09-27T054700Z/',
      code: '',
      rows: 120,
    };
    expect(items({ drill: null })).toEqual([]);
    expect(
      items({ drill: { since: NOW - 40 * day, running: null, last: passed, last_passed_at: passed.finished_at } }),
    ).toEqual([]);
    // Running for the first time: nothing until 35 days pass.
    expect(
      items({
        drill: {
          since: NOW - day,
          running: { started_at: NOW - day, checked_at: NOW },
          last: null,
          last_passed_at: null,
        },
      }),
    ).toEqual([]);
    const failed = {
      ...passed,
      started_at: NOW - 3 * 3_600_000,
      finished_at: NOW - 3 * 3_600_000,
      code: 'part_missing',
      rows: 0,
    };
    expect(
      items({ drill: { since: NOW - 40 * day, running: null, last: failed, last_passed_at: NOW - 36 * day } }),
    ).toEqual([
      {
        source: 'dashboard',
        code: 'restore_drill_failed',
        severity: 'warning',
        since: '2026-09-29T14:00:00.000Z',
        metrics: { part_missing: 1, age_hours: 3 },
      },
      {
        source: 'dashboard',
        code: 'restore_drill_stale',
        severity: 'warning',
        since: '2026-09-29T14:00:00.000Z',
        metrics: { age_hours: 36 * 24, has_passed: 1 },
      },
    ]);
    expect(
      items({ drill: { since: NOW - 36 * day, running: null, last: failed, last_passed_at: null } }).map((item) => [
        item.code,
        item.metrics,
      ]),
    ).toEqual([
      ['restore_drill_failed', { part_missing: 1, age_hours: 3 }],
      ['restore_drill_stale', { has_passed: 0 }],
    ]);
  });

  it("compares the offline copy's fingerprints with Home's and each fresh status's credentials", () => {
    const home = [{ name: 'PLATFORM_OPS_TOKEN', fingerprint: '0123456789abcdef' }];
    const held = {
      ...(todofyOk as OpsStatus),
      credentials: [
        { name: 'EXAMPLE_TOKEN', fingerprint: 'fedcba9876543210' },
        { name: 'EXAMPLE_KEY', fingerprint: '00000000000000aa' },
      ],
    };
    const apps = { ...input().apps, todofy: { consecutive_failures: 0, status: held, status_at: NOW - 60_000 } };
    // No credential reported anywhere: nothing to compare, nothing reported.
    expect(items({ vault: { copy: 'unset', home: [] } })).toEqual([]);
    // Without the copy's fingerprints (or unreadable ones): one warning of Home's.
    expect(items({ apps, vault: { copy: 'unset', home } })).toEqual([
      {
        source: 'dashboard',
        code: 'vault_copy_unchecked',
        severity: 'warning',
        since: '2026-09-29T14:00:00.000Z',
        metrics: { credentials_reported: 3, fingerprints_invalid: 0 },
      },
    ]);
    expect(items({ apps, vault: { copy: 'invalid', home } })[0]?.metrics).toEqual({
      credentials_reported: 3,
      fingerprints_invalid: 1,
    });
    // Every held one in the copy: nothing; one the copy lacks: the app's warning.
    expect(
      items({ apps, vault: { copy: new Set(['0123456789abcdef', 'fedcba9876543210', '00000000000000aa']), home } }),
    ).toEqual([]);
    expect(items({ apps, vault: { copy: new Set(['fedcba9876543210']), home } })).toEqual([
      {
        source: 'dashboard',
        code: 'vault_copy_stale',
        severity: 'warning',
        since: '2026-09-29T14:00:00.000Z',
        metrics: { credentials_unmatched: 1, credentials_reported: 1 },
      },
      {
        source: 'todofy',
        code: 'vault_copy_stale',
        severity: 'warning',
        since: '2026-09-29T14:00:00.000Z',
        metrics: { credentials_unmatched: 1, credentials_reported: 2 },
      },
    ]);
    // A status older than an hour is not compared.
    const stale = { ...apps, todofy: { ...apps.todofy, status_at: NOW - 2 * 3_600_000 } };
    expect(items({ apps: stale, vault: { copy: new Set(['0123456789abcdef']), home } })).toEqual([]);
  });

  it('reports a declared capability a fresh status has not reported past its deadline', () => {
    const hour = 3_600_000;
    // Todofy reports its backup (last_backup_at) but, in this fixture, no second copy; Storage has no fresh status.
    const watch = {
      'todofy:backup': NOW - 100 * hour,
      'todofy:second_copy': NOW - 72 * hour,
      'todofy:restore_drill': NOW - 900 * hour,
    };
    expect(items({ capabilityWatch: {} })).toEqual([]);
    expect(items({ capabilityWatch: watch })).toEqual([
      {
        source: 'todofy',
        code: 'capability_unreported',
        severity: 'warning',
        since: '2026-09-29T14:00:00.000Z',
        metrics: { second_copy_unreported_hours: 72 },
      },
    ]);
    expect(items({ capabilityWatch: { 'todofy:second_copy': NOW - 71 * hour } })).toEqual([]);
    const stale = { ...input().apps, todofy: { ...input().apps.todofy, status_at: NOW - 2 * hour } };
    expect(items({ apps: stale, capabilityWatch: watch })).toEqual([]);
  });

  it("follows a private app's capability reports from the status its probe read", () => {
    const hour = 3_600_000;
    const status = { ...(todofyOk as OpsStatus), last_backup_at: null };
    const probed = { 'private-demo': { consecutive_failures: 0, status, status_at: NOW - 60_000 } };
    const capabilityWatch = { 'private-demo:backup': NOW - 30 * hour };
    const capabilityReports = [
      { source: 'private-demo', capability: 'backup' as const, from: 'private-demo', counter: null },
    ];
    // The public reports alone do not name it; the catalogue's do.
    expect(items({ probed, capabilityWatch })).toEqual([]);
    expect(items({ probed, capabilityWatch, capabilityReports })).toEqual([
      {
        source: 'private-demo',
        code: 'capability_unreported',
        severity: 'warning',
        since: '2026-09-29T14:00:00.000Z',
        metrics: { backup_unreported_hours: 30 },
      },
    ]);
  });

  it('reports an active shed and repeated setGuard failures', () => {
    const list = items({
      desired: { level: 'shed', reason: 'owner_shed', until: NOW + 5_400_000, source: 'owner' },
      guardFailures: { ...perApp(() => 0), 'mail-hero': 2, todofy: 1 },
    });
    expect(list.map(itemKey)).toEqual(['dashboard:guard_shed', 'mail-hero:guard_apply_failed']);
    expect(list[0]?.metrics).toEqual({ hours_left: 1.5, manual: 1 });
  });

  it('reports the latest finished canary run when it failed (critical) or was skipped (warning, with its reason)', () => {
    const run = newRun('canary-2026-09-29', 'scheduled', NOW - 3 * 3_600_000);
    const failed = finish(
      { ...run, delivery: { state: 'pending', attempts: 3, last_http_status: 503, error_code: 'http_503' } },
      'failed',
      'delivery',
      'timeout',
      NOW - 3_600_000,
    );
    const list = items({ latestFinished: failed });
    expect(list).toEqual([
      {
        source: 'dashboard',
        code: 'canary_not_delivered',
        severity: 'critical',
        since: '2026-09-29T13:00:00.000Z',
        metrics: { attempts: 3, timed_out: 1, last_http_status: 503 },
      },
    ]);
    expect(items({ latestFinished: finish(run, 'failed', 'start', 'invalid_input', NOW) })[0]?.code).toBe(
      'canary_start_failed',
    );
    expect(items({ latestFinished: finish(run, 'failed', 'consumer', 'llm_quota', NOW) })[0]?.code).toBe(
      'canary_consumer_failed',
    );
    expect(items({ latestFinished: finish(run, 'skipped', 'start', 'canary_consumer_missing', NOW) })).toEqual([
      {
        source: 'dashboard',
        code: 'canary_skipped',
        severity: 'warning',
        since: '2026-09-29T14:00:00.000Z',
        metrics: { canary_consumer_missing: 1 },
      },
    ]);
    // contracts/ops-v1 "Daily canary" step 2: paused/unavailable is reported with its reason, never as a failure.
    for (const [stage, code] of [
      ['start', 'no_endpoint'],
      ['start', 'send_paused'],
      ['start', 'maintenance'],
      ['delivery', 'endpoint_paused'],
      ['consumer', 'processing_paused'],
    ] as const) {
      expect(items({ latestFinished: finish(run, 'skipped', stage, code, NOW) })).toEqual([
        {
          source: 'dashboard',
          code: 'canary_skipped',
          severity: 'warning',
          since: '2026-09-29T14:00:00.000Z',
          metrics: { [code]: 1 },
        },
      ]);
    }
    expect(items({ latestFinished: finish(run, 'ok', null, null, NOW) })).toEqual([]);
    // Ended by the switch (CANARY_ENABLED=false): nothing to report.
    expect(items({ latestFinished: finish(run, 'skipped', 'start', 'canary_disabled', NOW) })).toEqual([]);
  });

  it('reports unreachable and down apps and passes on warning/critical signals', () => {
    const list = items({
      apps: {
        ...perApp(() => ({ consecutive_failures: 0, status: null, status_at: null })),
        'mail-hero': { consecutive_failures: 0, status: mailHeroDegraded as OpsStatus, status_at: NOW - 60_000 },
        todofy: { consecutive_failures: 2, status: unavailable as OpsStatus, status_at: NOW - 30 * 60_000 },
      },
    });
    const keys = list.map((i) => `${itemKey(i)}:${i.severity}`);
    expect(keys).toContain('todofy:app_unreachable:critical');
    expect(keys).toContain('todofy:app_down:critical');
    expect(keys).toContain('todofy:status_unavailable:critical');
    for (const signal of (mailHeroDegraded as OpsStatus).signals) {
      expect(keys.includes(`mail-hero:${signal.code}:${signal.severity}`)).toBe(signal.severity !== 'info');
    }
    const withSince = (mailHeroDegraded as OpsStatus).signals.find(
      (s) => s.since !== undefined && s.severity !== 'info',
    );
    if (withSince) expect(list.find((i) => i.code === withSince.code)?.since).toBe(withSince.since);
    // A status older than an hour contributes no signals.
    const old = items({
      apps: {
        ...input().apps,
        'mail-hero': { consecutive_failures: 0, status: mailHeroDegraded as OpsStatus, status_at: NOW - 61 * 60_000 },
      },
    });
    expect(old.filter((i) => i.source === 'mail-hero')).toEqual([]);
  });

  it("passes on the signals of a status a probe read (body ops_v1), but no unreachable item: the probe's failure is its own", () => {
    const degraded = mailHeroDegraded as OpsStatus;
    const list = items({
      probed: {
        'private-demo': { consecutive_failures: 3, status: { ...degraded, health: 'down' }, status_at: NOW - 60_000 },
      },
    });
    const keys = list.map((i) => `${itemKey(i)}:${i.severity}`);
    expect(keys).toContain('private-demo:app_down:critical');
    for (const signal of degraded.signals)
      expect(keys.includes(`private-demo:${signal.code}:${signal.severity}`)).toBe(signal.severity !== 'info');
    expect(keys).not.toContain('private-demo:app_unreachable:critical');
    // Older than an hour, or none read: nothing.
    expect(
      items({
        probed: { 'private-demo': { consecutive_failures: 0, status: degraded, status_at: NOW - 61 * 60_000 } },
      }),
    ).toEqual([]);
    expect(items({ probed: { 'private-demo': { consecutive_failures: 2, status: null, status_at: null } } })).toEqual(
      [],
    );
  });

  it('orders critical first, deduplicates, keeps 20 and uses first-seen times', () => {
    const list = finalizeItems(
      [
        { source: 'b', code: 'x', severity: 'warning', metrics: {} },
        { source: 'a', code: 'y', severity: 'critical', metrics: {} },
        { source: 'b', code: 'x', severity: 'critical', metrics: {} },
        { source: 'a', code: 'z', severity: 'info', metrics: {} },
        ...Array.from({ length: 30 }, (_, i) => ({
          source: 'c',
          code: `c${String(i).padStart(2, '0')}`,
          severity: 'warning' as const,
          metrics: {},
        })),
      ],
      new Map([['b:x', NOW - 1000]]),
      NOW,
    );
    expect(list).toHaveLength(DIGEST_ITEMS_MAX);
    expect(list.slice(0, 3).map((i) => `${itemKey(i)}:${i.severity}`)).toEqual([
      'a:y:critical',
      'b:x:critical',
      'c:c00:warning',
    ]);
    expect(list[1]?.since).toBe(new Date(NOW - 1000).toISOString());
    expect(list[0]?.since).toBe(new Date(NOW).toISOString());
  });

  it('keeps metrics numeric and named by codes', () => {
    expect(cleanMetrics({ ok: 1, 'Bad-Key': 2, nan: Number.NaN, text: 'x' })).toEqual({ ok: 1 });
    const many = Object.fromEntries(Array.from({ length: 20 }, (_, i) => [`m${String(i)}`, i]));
    expect(Object.keys(cleanMetrics(many))).toHaveLength(METRICS_MAX_KEYS);
  });

  it('evaluates do_namespace_duration_high against each row limit (Free vs Paid)', () => {
    const baseRow = {
      id: 'do_duration' as const,
      unit: 'gb_seconds' as const,
      used: 2_500,
      percent: 19.2,
      projected: null,
      projected_percent: null,
      guard_trigger: true,
      truncated: false,
      breakdown: [{ name: 'ns-a', value: 2_500 }],
      source: 'https://developers.cloudflare.com/durable-objects/platform/pricing/',
    };
    const freeRow = { ...baseRow, period: 'daily' as const, limit: 13_000 };
    const paidRow = { ...baseRow, period: 'monthly' as const, limit: 400_000, percent: 0.6 };
    const underFree = candidates(
      input({
        usage: {
          configured: true,
          fresh: true,
          rows: [freeRow],
          fetched_at: NOW,
          consecutive_failures: 0,
          last_http_status: 200,
        },
      }),
    );
    expect(underFree.find((item) => item.code === 'do_namespace_duration_high')).toMatchObject({
      severity: 'warning',
      metrics: { used: 2_500, percent: 19.2, limit: 1_950, namespaces: 1 },
    });
    const underPaid = candidates(
      input({
        usage: {
          configured: true,
          fresh: true,
          plan: 'paid',
          rows: [paidRow],
          fetched_at: NOW,
          consecutive_failures: 0,
          last_http_status: 200,
        },
      }),
    );
    expect(underPaid.find((item) => item.code === 'do_namespace_duration_high')).toBeUndefined();
  });

  it('warns under Paid when a monthly quota projects to >= 100 % even while current usage is < 80 %', () => {
    const projectedRow = {
      id: 'workers_cpu_ms' as const,
      period: 'monthly' as const,
      unit: 'milliseconds' as const,
      used: 6_000_000,
      limit: 30_000_000,
      percent: 20,
      projected: 36_000_000,
      projected_percent: 120,
      guard_trigger: false,
      truncated: false,
      breakdown: [],
      source: 'https://developers.cloudflare.com/workers/platform/pricing/',
    };
    const paid = candidates(
      input({
        usage: {
          configured: true,
          fresh: true,
          plan: 'paid',
          rows: [projectedRow],
          fetched_at: NOW,
          consecutive_failures: 0,
          last_http_status: 200,
        },
      }),
    );
    expect(paid.find((item) => item.code === 'workers_cpu_ms_projected_high')).toEqual({
      source: 'cloudflare',
      code: 'workers_cpu_ms_projected_high',
      severity: 'warning',
      metrics: { percent: 20, used: 6_000_000, limit: 30_000_000, projected: 36_000_000, projected_percent: 120 },
    });
    // Under Free, monthly rows do not emit _projected_high.
    const free = candidates(
      input({
        usage: {
          configured: true,
          fresh: true,
          plan: 'free',
          rows: [projectedRow],
          fetched_at: NOW,
          consecutive_failures: 0,
          last_http_status: 200,
        },
      }),
    );
    expect(free.find((item) => item.code === 'workers_cpu_ms_projected_high')).toBeUndefined();
  });

  it('leaves a line forecast today to its forecast, not to the straight-line projection, which knows no windows', () => {
    const row: QuotaRow = {
      ...quota('do_requests', 54),
      period: 'monthly',
      limit: 1_000_000,
      used: 540_000,
      percent: 54,
      projected: 1_080_000,
      projected_percent: 108,
      guard_trigger: false,
    };
    const usage = {
      configured: true,
      fresh: true,
      plan: 'paid' as const,
      rows: [row],
      fetched_at: NOW,
      consecutive_failures: 0,
      last_http_status: 200,
    };
    // The forecast takes a window's expected extra out of the rate: the line lasts its period.
    const lasts = {
      quota: 'do_requests' as const,
      used: 540_000,
      limit: 1_000_000,
      period_end: '2026-10-13',
      period_days_left: 15,
      rate: 30_000,
      rate_days: 7,
      window_extra: 0,
      days_left: null,
      runs_out: false,
      remaining_at_period_end: 10_000,
      window_ends_at: null,
      remaining_after_window: null,
      windows: 0,
      period_days: 30,
    };
    const codes = (usageHistory: NonNullable<DigestInput['usageHistory']> | null) =>
      items({ usage, usageHistory }).map((item) => item.code);
    expect(codes({ anomalies: [], forecasts: [lasts] })).toEqual([]);
    expect(codes({ anomalies: [], forecasts: [{ ...lasts, runs_out: true, days_left: 12 }] })).toEqual([
      'do_requests_exhaustion',
    ]);
    // Without today's forecast of the line, the projection still opens its item.
    expect(codes(null)).toEqual(['do_requests_projected_high']);
    expect(codes({ anomalies: [], forecasts: [{ ...lasts, quota: 'd1_rows_read' }] })).toEqual([
      'do_requests_projected_high',
    ]);
  });
});

describe("the codes the ops policy's inventory reads", () => {
  it('lists every code the digest raised of its own in the cases above, by its source or as any entry', () => {
    expect(RAISED.size).toBeGreaterThan(20);
    const listed = (source: string, code: string): boolean =>
      (HOME_ITEM_CODES[source] ?? []).includes(code) ||
      (!['dashboard', 'cloudflare'].includes(source) && (HOME_ITEM_CODES['*'] ?? []).includes(code));
    const unlisted = [...RAISED].filter((key) => {
      const [source = '', code = ''] = key.split(':');
      return !listed(source, code);
    });
    expect(unlisted).toEqual([]);
  });
});
