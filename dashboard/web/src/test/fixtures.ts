/**
 * Synthetic owner-API responses (dashboard.ui.v1) for the UI tests. The registry is the Worker's own public view
 * (worker/src/registry.ts), so the page is tested against the entries, flows and Workers it really
 * serves; app statuses and guard states are the contracts/ops-v1 fixtures. No real account data:
 * resource IDs, numbers and times are made up (magnitudes follow the mockup: ~700 requests a day).
 */
import mailHeroDegraded from '../../../../contracts/ops-v1/fixtures/OpsStatus/mail-hero-degraded.json';
import mailHeroOk from '../../../../contracts/ops-v1/fixtures/OpsStatus/mail-hero-ok.json';
import todofyDegraded from '../../../../contracts/ops-v1/fixtures/OpsStatus/todofy-degraded.json';
import todofyOk from '../../../../contracts/ops-v1/fixtures/OpsStatus/todofy-ok.json';
import shedMailHero from '../../../../contracts/ops-v1/fixtures/GuardState/shed-mail-hero.json';
import shedTodofy from '../../../../contracts/ops-v1/fixtures/GuardState/shed-todofy.json';
import guardNormal from '../../../../contracts/ops-v1/fixtures/GuardState/normal.json';
import codexGatewayOk from '../../../../contracts/ops-v1/fixtures/OpsStatus/codex-gateway-ok.json';
import type { CanaryRun, CanaryView, GuardState, OpsStatus, QuotaRow, Usage } from '../../../worker/src/api-types.ts';
import type {
  AttentionItem,
  CloudflareView,
  DriftFinding,
  Drift,
  EntryState,
  FlowState,
  FlowsView,
  GuardView,
  HomeView,
  OpsView,
  PlatformOpsKey,
  Registry,
  ShellFields,
  StageState,
  WorkerRow,
} from '../../../worker/src/api-types.ts';
import { HOME_QUOTA_IDS } from '../../../worker/src/api-types.ts';
import type { BackupStatus } from '@ziyixi/proto/common/backup/v1/backup_wire';
import type {
  AppBackup,
  AppRecord,
  BackupOverview,
  OpsInbox,
  OpsItem,
  OpsItemSummary,
  OpsPlanOption,
  OpsSwitch,
  PasskeyStatus,
  UsageHistory,
} from '@ziyixi/proto/dashboard/ui/v1/dashboard_ui_service_wire';
import type { UsageDay } from '../../../worker/src/api-types.ts';
import { REGISTRY, registryView } from '../../../worker/src/registry.ts';

/** The fixed "now" of every test: 2026-09-29 17:00 UTC (01:00 on 9-30 in Asia/Shanghai). */
export const NOW = new Date('2026-09-29T17:00:00.000Z');
export const BUILD = '0123456789abcdef0123456789abcdef01234567';
/** A synthetic public key of Home's VPS operations signing key (GetPlatformOpsKey): no deployment's. */
export const PLATFORM_OPS_KEY = {
  name: 'platformOpsKey',
  key_id: 'home_0a1b2c3d4e5f',
  public_key: 'c3ludGhldGljLXB1YmxpYy1rZXktZm9yLXRoZS11aQA',
  created_at: '2026-09-28T08:00:00.000Z',
} as const satisfies PlatformOpsKey;
/** The last tick: 00:30 on 9-30 in Asia/Shanghai ("今天 00:30"). */
const TICK = '2026-09-29T16:30:04.000Z';
const SNAPSHOT_AT = '2026-09-29T16:30:01.000Z';
const ACTIVE_HOUR = '2026-09-29T16:00:00.000Z';

export const status = {
  mailHeroOk: { ...(mailHeroOk as unknown as OpsStatus), generated_at: SNAPSHOT_AT },
  mailHeroDegraded: mailHeroDegraded as unknown as OpsStatus,
  todofyOk: { ...(todofyOk as unknown as OpsStatus), generated_at: SNAPSHOT_AT },
  todofyDegraded: todofyDegraded as unknown as OpsStatus,
};
export const guards = {
  normal: guardNormal as unknown as GuardState,
  shedMailHero: shedMailHero as unknown as GuardState,
  shedTodofy: shedTodofy as unknown as GuardState,
};

export function registry(): Registry {
  return registryView(BUILD);
}

function appSnapshot(
  entryId: string,
  snapshot: OpsStatus,
  patch: Partial<OpsView['apps'][number]> = {},
): OpsView['apps'][number] {
  return {
    entry: entryId,
    reachable: true,
    checked_at: SNAPSHOT_AT,
    error: null,
    consecutive_failures: 0,
    status: snapshot,
    status_at: SNAPSHOT_AT,
    ...patch,
  };
}

export function withCodex(): Scenario {
  const base = healthy();
  const nowIso = NOW.toISOString();
  const snapshot: OpsStatus = { ...(codexGatewayOk as unknown as OpsStatus), generated_at: nowIso };
  return {
    ...base,
    home: { ...base.home, entries: [...base.home.entries, entry('codex-gateway', { checked_at: nowIso })] },
    ops: {
      ...base.ops,
      apps: [...base.ops.apps, appSnapshot('codex-gateway', snapshot, { checked_at: nowIso, status_at: nowIso })],
    },
  };
}

// ---- shell ----------------------------------------------------------------------------------------

export function shell(patch: Partial<ShellFields> = {}): ShellFields {
  return {
    generated_at: TICK,
    rev: 7,
    build: BUILD,
    attention: { level: 'ok', items: [], info: [], held: [] },
    badges: { home: 0, flows: 0, cloudflare: 0, ops: 0 },
    refresh: {
      last_tick_at: TICK,
      next_tick_at: '2026-09-29T17:30:00.000Z',
      last_refresh_at: null,
      next_refresh_at: '2026-09-29T16:31:04.000Z',
      refreshed: false,
    },
    ...patch,
  };
}

function attentionItem(
  source: string,
  code: string,
  severity: AttentionItem['severity'],
  target: AttentionItem['target'],
  patch: Partial<AttentionItem> = {},
): AttentionItem {
  return { source, code, severity, since: null, metrics: {}, target, ...patch };
}

/** Todofy's Gemini budget at 82 %: the one warning of the mockup. */
export const GEMINI_ITEM: AttentionItem = attentionItem(
  'todofy',
  'gemini_budget_80',
  'warning',
  { view: 'flows', flow: 'mail-to-task', stage: 'consume', entry: 'todofy' },
  { since: '2026-09-29T03:20:00.000Z', metrics: { percent: 82.4 } },
);

export const UNREACHABLE_ITEM: AttentionItem = attentionItem(
  'todofy',
  'app_unreachable',
  'critical',
  { view: 'ops', entry: 'todofy' },
  { since: '2026-09-29T16:00:01.000Z', metrics: { consecutive_failures: 2 } },
);

function warned(items: AttentionItem[], badges: Partial<ShellFields['badges']>): Partial<ShellFields> {
  const critical = items.some((item) => item.severity === 'critical');
  const unknown = items.some((item) => item.observed === 'unknown');
  return {
    attention: { level: critical ? 'critical' : unknown ? 'unknown' : 'warning', items, info: [], held: [] },
    badges: { home: 0, flows: 0, cloudflare: 0, ops: 0, ...badges },
  };
}

// ---- quota ----------------------------------------------------------------------------------------

/**
 * Made-up D1/DO identifiers of the breakdowns and the resource table (not the account's). The Worker
 * joins each to the registry (`resource`); the page only names what it was told.
 */
export const IDS = {
  mailHeroDb: '3c59dc04-8b3a-4f1e-9d2c-0000000000cc',
  unknownDb: '8f14e45f-ceea-467a-9575-0000000000aa',
  otherDb: 'c9f0f895-fb98-4b91-9f0a-0000000000bb',
  mailCoordinator: 'a87ff679a2f3471d8c2b0000000000dd',
  todofyCore: 'e4da3b7fbbce4a5c9f7e0000000000ee',
  homeState: '1679091c5a884faf9fb50000000000ff',
  unknownNs: '0123456789abcdef0123456789abcdef',
} as const;

const DOCS = 'https://developers.cloudflare.com/workers/platform/limits/';

function row(partial: Partial<QuotaRow> & Pick<QuotaRow, 'id' | 'period' | 'unit' | 'limit'>): QuotaRow {
  const used = partial.used === undefined ? 0 : partial.used;
  return {
    used,
    percent: used === null ? null : Math.round((used / partial.limit) * 1000) / 10,
    projected: null,
    projected_percent: null,
    guard_trigger: partial.period !== 'storage',
    truncated: false,
    breakdown: [],
    source: DOCS,
    ...partial,
  };
}

const dailyRow = (
  id: QuotaRow['id'],
  unit: QuotaRow['unit'],
  limit: number,
  used: number,
  patch: Partial<QuotaRow> = {},
): QuotaRow => row({ id, period: 'daily', unit, limit, used, ...patch });

const storageRow = (id: QuotaRow['id'], limit: number, used: number, breakdown: QuotaRow['breakdown'] = []): QuotaRow =>
  row({ id, period: 'storage', unit: 'bytes', limit, used, breakdown });

export function quotaRows(overrides: Partial<Record<QuotaRow['id'], Partial<QuotaRow>>> = {}): QuotaRow[] {
  const rows: QuotaRow[] = [
    dailyRow('workers_requests', 'requests', 100_000, 712, {
      projected: 790,
      projected_percent: 0.8,
      breakdown: [
        { name: 'mail-hero', value: 268 },
        { name: 'todofy', value: 214 },
        { name: 'new-worker', value: 3 },
      ],
    }),
    dailyRow('d1_rows_read', 'rows', 5_000_000, 7_142, {
      breakdown: [
        { name: IDS.mailHeroDb, value: 5_210, kind: 'd1', resource: 'mail-hero-db' },
        { name: IDS.unknownDb, value: 1_932, kind: 'd1' },
      ],
    }),
    dailyRow('d1_rows_written', 'rows', 100_000, 486),
    dailyRow('do_requests', 'requests', 100_000, 1_380, {
      breakdown: [
        { name: 'mail-hero', value: 1_020 },
        { name: 'todofy-core', value: 360 },
      ],
    }),
    dailyRow('do_duration', 'gb_seconds', 13_000, 212),
    dailyRow('do_rows_read', 'rows', 5_000_000, 21_400),
    dailyRow('do_rows_written', 'rows', 100_000, 1_920, {
      breakdown: [
        { name: IDS.mailCoordinator, value: 1_020, kind: 'do', resource: 'mail-coordinator' },
        { name: IDS.todofyCore, value: 610, kind: 'do', resource: 'todofy-core-do' },
        { name: IDS.homeState, value: 240, kind: 'do', resource: 'home-state' },
        { name: IDS.unknownNs, value: 50, kind: 'do' },
      ],
    }),
    // Workers AI: daily but never a guard trigger; synthetic public model IDs.
    dailyRow('ai_neurons', 'neurons', 10_000, 300, {
      projected: 423.5,
      projected_percent: 4.2,
      guard_trigger: false,
      breakdown: [
        { name: '@cf/meta/llama-3.1-8b-instruct', value: 225 },
        { name: '@cf/baai/bge-m3', value: 75 },
      ],
      source: 'https://developers.cloudflare.com/workers-ai/platform/pricing/',
    }),
    row({ id: 'r2_class_a', period: 'monthly', unit: 'operations', limit: 1_000_000, used: 18_450 }),
    row({ id: 'r2_class_b', period: 'monthly', unit: 'operations', limit: 10_000_000, used: 61_200 }),
    storageRow('d1_storage', 5_000_000_000, 46_200_000),
    storageRow('d1_database_max', 500_000_000, 38_900_000),
    storageRow('do_storage', 5_000_000_000, 12_400_000),
    storageRow('r2_storage', 10_000_000_000, 837_000_000, [
      { name: 'mail-hero-store', value: 781_000_000, kind: 'r2', resource: 'mail-hero-store' },
      { name: 'todofy-backups', value: 52_000_000, kind: 'r2', resource: 'todofy-backups' },
      { name: 'scratch-bucket', value: 4_000_000, kind: 'r2' },
    ]),
  ];
  return rows.map((item) => {
    const patch = overrides[item.id];
    if (!patch) return item;
    const merged = { ...item, ...patch };
    const percent = merged.used === null ? null : Math.round((merged.used / merged.limit) * 1000) / 10;
    return { ...merged, percent: patch.percent !== undefined ? patch.percent : percent };
  });
}

function usage(patch: Partial<Usage> = {}): Usage {
  const paidRows = [
    row({
      id: 'workers_requests',
      period: 'monthly',
      unit: 'requests',
      limit: 10_000_000,
      used: 712,
      percent: 0,
      guard_trigger: false,
      source: 'https://developers.cloudflare.com/workers/platform/pricing/',
    }),
    row({
      id: 'workers_cpu_ms',
      period: 'monthly',
      unit: 'milliseconds',
      limit: 30_000_000,
      used: 12_000,
      percent: 0,
      projected: 600_000,
      projected_percent: 2,
      guard_trigger: false,
      source: 'https://developers.cloudflare.com/workers/platform/pricing/',
    }),
    ...quotaRows({
      d1_rows_read: { period: 'monthly', limit: 25_000_000_000, used: 7_142, percent: 0, guard_trigger: false },
      d1_rows_written: { period: 'monthly', limit: 50_000_000, used: 486, percent: 0, guard_trigger: false },
      do_requests: { period: 'monthly', limit: 1_000_000, used: 1_380, percent: 0.1, guard_trigger: false },
      do_duration: { period: 'monthly', limit: 400_000, used: 212, percent: 0.1, guard_trigger: false },
      do_rows_read: { period: 'monthly', limit: 25_000_000_000, used: 21_400, percent: 0, guard_trigger: false },
      do_rows_written: { period: 'monthly', limit: 50_000_000, used: 1_920, percent: 0, guard_trigger: false },
      r2_class_a: { guard_trigger: false },
      r2_class_b: { guard_trigger: false },
      d1_database_max: { limit: 10_000_000_000, used: 38_900_000, percent: 0.4 },
    }).filter((r) => r.id !== 'workers_requests'),
  ];
  return {
    status: 'ok',
    fetched_at: '2026-09-29T16:30:02.000Z',
    day: '2026-09-29',
    month: '2026-09-01',
    last_error: null,
    last_error_at: null,
    consecutive_failures: 0,
    rows: quotaRows(),
    unclassified_r2_operations: 0,
    plan: 'free',
    alternate_rows: paidRows,
    billing_period_start: '2026-09-24',
    billing_period_end: '2026-10-23',
    ...patch,
  };
}

export const UNAVAILABLE_USAGE: Usage = usage({
  status: 'unavailable',
  fetched_at: null,
  day: null,
  month: null,
  last_error: 'http_401',
  last_error_at: '2026-09-29T16:30:02.000Z',
  consecutive_failures: 5,
  rows: [],
});

// ---- entries (首页) --------------------------------------------------------------------------------

function entry(id: string, patch: Partial<EntryState> = {}): EntryState {
  return {
    id,
    level: 'ok',
    reason: null,
    checked_at: TICK,
    consecutive_failures: 0,
    top_signals: [],
    metric: null,
    ...patch,
  };
}

const unmonitoredEntry = (id: string, patch: Partial<EntryState> = {}): EntryState =>
  entry(id, { level: 'unmonitored', checked_at: null, ...patch });

function entries(patch: Record<string, Partial<EntryState>> = {}): EntryState[] {
  return [
    entry('mail-hero', {
      metric: { kind: 'counter', name: 'ingest_today_messages', value: 37 },
      ...patch['mail-hero'],
    }),
    entry('todofy', { metric: { kind: 'counter', name: 'received_24h', value: 41 }, ...patch.todofy }),
    entry('links', { metric: { kind: 'latency', ms: 40 }, ...patch.links }),
    entry('website', { metric: { kind: 'latency', ms: 180 }, ...patch.website }),
    entry('notion-publish', patch['notion-publish']),
    unmonitoredEntry('newsletter', patch.newsletter),
    // The Newsletter console's own availability and Storage, through their Ops entrypoints.
    entry('newsletter-console', patch['newsletter-console']),
    entry('storage', patch.storage),
  ];
}

// ---- flows ----------------------------------------------------------------------------------------

function stage(id: string, patch: Partial<StageState> = {}): StageState {
  return {
    id,
    level: 'ok',
    reason: null,
    held: false,
    signals: [],
    counters: [],
    canary: null,
    analytics: null,
    probe: null,
    checked_at: patch.level === 'unmonitored' ? null : TICK,
    ...patch,
  };
}

const IDLE_DELIVERY: CanaryRun['delivery'] = { state: null, attempts: 0, last_http_status: null, error_code: null };
const IDLE_CONSUMER: CanaryRun['consumer'] = { state: null, waiting_code: null, error_code: null };

function canaryRun(partial: Partial<CanaryRun> & Pick<CanaryRun, 'run_id' | 'day' | 'created_at'>): CanaryRun {
  return {
    kind: 'scheduled',
    phase: 'done',
    outcome: 'ok',
    stage: null,
    code: null,
    event_id: '3f1d2c4b-5a69-4e7f-8a1b-2c3d4e5f6a7b',
    queued_at: null,
    delivered_at: null,
    completed_at: null,
    finished_at: null,
    deadline_at: new Date(new Date(partial.created_at).getTime() + 2 * 3600_000).toISOString(),
    delivery: { state: 'delivered', attempts: 1, last_http_status: 204, error_code: null },
    consumer: { state: 'ok', waiting_code: null, error_code: null },
    polls: 3,
    start_code: null,
    last_call_error: null,
    ...partial,
  };
}

export const RUN_OK_TODAY = canaryRun({
  run_id: 'canary-2026-09-29',
  day: '2026-09-29',
  created_at: '2026-09-29T16:00:05.000Z',
  queued_at: '2026-09-29T16:00:06.000Z',
  delivered_at: '2026-09-29T16:02:09.000Z',
  completed_at: '2026-09-29T16:06:01.000Z',
  finished_at: '2026-09-29T16:06:02.000Z',
});

export const RUN_FAILED_TODAY = canaryRun({
  run_id: 'canary-2026-09-29',
  day: '2026-09-29',
  created_at: '2026-09-29T14:00:05.000Z',
  queued_at: '2026-09-29T14:00:06.000Z',
  finished_at: '2026-09-29T16:00:10.000Z',
  outcome: 'failed',
  stage: 'delivery',
  code: 'http_503',
  delivery: { state: 'failed', attempts: 4, last_http_status: 503, error_code: 'http_503' },
  consumer: IDLE_CONSUMER,
  polls: 5,
});

/** 14 scheduled runs, 9-16 … 9-29; the one on 9-22 skipped because Todofy paused processing. */
function recentRuns(today: CanaryRun = RUN_OK_TODAY): CanaryRun[] {
  const runs: CanaryRun[] = [today];
  for (let date = 28; date >= 16; date -= 1) {
    const day = `2026-09-${String(date).padStart(2, '0')}`;
    const created = `${day}T16:00:04.000Z`;
    runs.push(
      date === 22
        ? canaryRun({
            run_id: `canary-${day}`,
            day,
            created_at: created,
            finished_at: `${day}T16:30:05.000Z`,
            outcome: 'skipped',
            stage: 'consumer',
            code: 'processing_paused',
            delivery: IDLE_DELIVERY,
            consumer: IDLE_CONSUMER,
          })
        : canaryRun({ run_id: `canary-${day}`, day, created_at: created, finished_at: `${day}T16:06:00.000Z` }),
    );
  }
  return runs;
}

export function canaryView(patch: Partial<CanaryView> = {}): CanaryView {
  return {
    id: 'mail-todofy',
    enabled: true,
    hour_utc: 16,
    next_scheduled_at: '2026-09-30T16:00:00.000Z',
    today: RUN_OK_TODAY,
    active: null,
    recent: recentRuns(),
    manual_today: 0,
    manual_limit: 3,
    ...patch,
  };
}

function flowState(
  id: FlowState['id'],
  monitored: number,
  total: number,
  stages: StageState[],
  patch: Partial<FlowState> = {},
): FlowState {
  return {
    id,
    level: 'ok',
    partial: false,
    coverage: { monitored, total },
    first_issue: null,
    freshness: { kind: 'none', at: null },
    stages,
    unclassified: [],
    canary: null,
    ...patch,
  };
}

function flowStates(options: { geminiWarning?: boolean; todofyDown?: boolean } = {}): FlowState[] {
  const todofyLevel = options.todofyDown ? 'critical' : options.geminiWarning ? 'warning' : 'ok';
  const consumeReason = options.todofyDown ? 'unreachable' : options.geminiWarning ? 'gemini_budget_80' : null;
  const consumeSignals = options.geminiWarning
    ? [{ code: 'gemini_budget_80', severity: 'warning' as const, since: GEMINI_ITEM.since, metrics: { percent: 82.4 } }]
    : [];
  return [
    flowState(
      'mail-to-task',
      5,
      6,
      [
        stage('forward', { level: 'unmonitored' }),
        stage('ingest', {
          counters: [
            { name: 'ingest_today_messages', value: 37 },
            { name: 'capacity_used_bytes', value: 1_288_490_188 },
          ],
          analytics: { requests: 268, errors: 0, error_percent: 0, last_active_hour: ACTIVE_HOUR },
        }),
        stage('parse', {
          counters: [
            { name: 'jobs_pending', value: 0 },
            { name: 'oldest_pending_age_seconds', value: 0 },
          ],
        }),
        stage('deliver', {
          canary: 'verified',
          counters: [
            { name: 'delivery_failed', value: 0 },
            { name: 'blocked_waiting', value: 0 },
          ],
        }),
        stage('consume', {
          level: todofyLevel,
          reason: consumeReason,
          canary: 'verified',
          signals: consumeSignals,
          counters: [
            { name: 'received_24h', value: 41 },
            { name: 'gemini_calls', value: 43 },
            { name: 'active_events', value: 0 },
          ],
          analytics: { requests: 310, errors: 2, error_percent: 0.6, last_active_hour: ACTIVE_HOUR },
        }),
        stage('tasks', {
          level: options.todofyDown ? 'critical' : 'ok',
          reason: options.todofyDown ? 'unreachable' : null,
          counters: [{ name: 'attention_events', value: 0 }],
        }),
      ],
      {
        level: todofyLevel,
        first_issue: consumeReason ? { stage: 'consume', code: consumeReason } : null,
        freshness: { kind: 'canary', at: RUN_OK_TODAY.finished_at, ok_runs: 13, runs: 14 },
        canary: { ...canaryView(), last_ok_at: RUN_OK_TODAY.finished_at },
      },
    ),
    flowState(
      'site-publish',
      2,
      3,
      [
        stage('source', { level: 'unmonitored' }),
        stage('publish', { checked_at: TICK }),
        stage('serve', { probe: { checked_at: TICK, ok: true, http_status: 200, latency_ms: 180 } }),
      ],
      { freshness: { kind: 'content_check', at: ACTIVE_HOUR } },
    ),
    // Todofy's personal items, then the engine (unseen in these fixtures); Notion is a backup copy, not a stage.
    flowState('daily-newsletter', 1, 2, [stage('report'), stage('fetch', { level: 'unmonitored' })]),
  ];
}

// ---- Cloudflare -----------------------------------------------------------------------------------

function worker(script: string, entryId: string | null, patch: Partial<WorkerRow> = {}): WorkerRow {
  return {
    script,
    entry: entryId,
    requests: 0,
    errors: 0,
    error_percent: 0,
    level: 'ok',
    subrequests: 0,
    cpu_p50_us: 900,
    cpu_p99_us: 3_000,
    do_requests: null,
    do_errors: null,
    first_seen_day: '2026-09-01',
    last_seen_day: '2026-09-29',
    last_active_hour: ACTIVE_HOUR,
    ...patch,
  };
}

/** The five Workers of the mockup, errors first then requests (the Worker's order). */
export function workerRows(): WorkerRow[] {
  return [
    worker('todofy', 'todofy', {
      requests: 214,
      errors: 2,
      error_percent: 0.9,
      subrequests: 58,
      cpu_p50_us: 900,
      cpu_p99_us: 3_600,
    }),
    worker('ziyixi-notion-publish', 'notion-publish', {
      requests: 16,
      errors: 1,
      error_percent: null,
      subrequests: 48,
      cpu_p50_us: 2_300,
      cpu_p99_us: 8_400,
      last_active_hour: ACTIVE_HOUR,
    }),
    worker('mail-hero', 'mail-hero', {
      requests: 268,
      subrequests: 41,
      cpu_p50_us: 1_100,
      cpu_p99_us: 4_800,
      do_requests: 612,
      do_errors: 0,
    }),
    worker('home', 'home', {
      requests: 118,
      subrequests: 29,
      cpu_p50_us: 800,
      cpu_p99_us: 2_900,
      do_requests: 136,
      do_errors: 0,
    }),
    worker('todofy-core', 'todofy', {
      requests: 96,
      subrequests: 37,
      cpu_p50_us: 1_400,
      cpu_p99_us: 6_200,
      do_requests: 632,
      do_errors: 0,
    }),
  ];
}

/** `count` unregistered Workers (a busy account), for the table's layout and counts. */
export function manyWorkers(count: number): WorkerRow[] {
  return Array.from({ length: count }, (_, index) =>
    worker(`worker-${String(index + 1).padStart(2, '0')}`, null, { requests: 100 - index, subrequests: index }),
  );
}

/** The drift panel: a check this morning that found nothing (synthetic). */
export function driftView(patch: Partial<Drift> = {}): Drift {
  return {
    status: 'ok',
    checked_at: '2026-09-29T02:30:05.000Z',
    in_progress: false,
    desired_workers: 7,
    counts: { scripts: 0, custom_domains: 0, routes: 0, crons: 0, bindings: 0, workers_dev: 0, personal: 0 },
    findings: [],
    findings_omitted: 0,
    zones_unchecked: 0,
    truncated: false,
    last_error: null,
    last_error_step: null,
    last_error_at: null,
    consecutive_failed_days: 0,
    ...patch,
  };
}

/** Synthetic findings of every kind (names only, as the Worker sends them). */
export const DRIFT_FINDINGS: DriftFinding[] = [
  { category: 'scripts', script: 'synthetic-orphan', name: 'synthetic-orphan', kind: 'extra' },
  { category: 'custom_domains', script: 'home', name: 'stray.example.com', kind: 'extra' },
  { category: 'bindings', script: 'watch', name: 'SYNTHETIC_KEY', kind: 'missing', expected: 'secret_text' },
  {
    category: 'personal',
    script: 'mail-hero',
    name: 'SYNTHETIC_PERSONAL',
    kind: 'changed',
    expected: 'secret_text',
    actual: 'plain_text',
  },
];

function guardView(patch: Partial<GuardView> = {}): GuardView {
  return {
    desired: { level: 'normal', reason: 'quota_normal', until: null, source: 'auto' },
    override: null,
    thresholds: { shed_percent: 80, clear_percent: 70 },
    apps: {
      'mail-hero': { state: guards.normal, last_call_at: null, last_error: null },
      todofy: { state: guards.normal, last_call_at: null, last_error: null },
    },
    ...patch,
  };
}

export function guardActive(): GuardView {
  return guardView({
    desired: { level: 'shed', reason: 'quota_d1_rows_read', until: '2026-09-30T00:10:00.000Z', source: 'auto' },
    apps: {
      'mail-hero': { state: guards.shedMailHero, last_call_at: '2026-09-29T14:05:00.000Z', last_error: null },
      todofy: { state: guards.shedTodofy, last_call_at: '2026-09-29T14:05:00.000Z', last_error: 'timeout' },
    },
  });
}

// ---- scenarios ------------------------------------------------------------------------------------

export interface Scenario {
  registry: Registry;
  home: HomeView;
  flows: FlowsView;
  cloudflare: CloudflareView;
  ops: OpsView;
  /** The inbox's pages (GetOpsInbox, ListOpsItems, GetOpsItem) and the passkeys; absent: an empty inbox. */
  inbox?: OpsInbox;
  items?: OpsItemSummary[];
  item?: OpsItem;
  passkeys?: PasskeyStatus;
  /** 用量's history (GetUsageHistory); absent: usageHistory(). */
  usageHistory?: UsageHistory;
  /** The apps' records (GetAppRecord) by entry; absent: appRecord(entry); null: the read fails. */
  records?: Readonly<Record<string, AppRecord | null>>;
  /** Home's own backup (GetBackupStatus); absent: backupStatus(). */
  backup?: BackupStatus;
  /** Every backup's second copy and verification (GetBackupOverview); absent: backupOverview(); null: the read fails. */
  overview?: BackupOverview | null;
}

function scenario(
  shellPatch: Partial<ShellFields>,
  parts: {
    entries?: EntryState[];
    flows?: FlowState[];
    usage?: Usage;
    workers?: WorkerRow[];
    guard?: GuardView;
    canary?: CanaryView;
    apps?: OpsView['apps'];
    drift?: Drift;
  } = {},
): Scenario {
  const base = shell(shellPatch);
  const flows = parts.flows ?? flowStates();
  const use = parts.usage ?? usage();
  const workers = parts.workers ?? workerRows();
  const guard = parts.guard ?? guardView();
  return {
    registry: registry(),
    home: {
      name: 'homeView',
      ...base,
      entries: parts.entries ?? entries(),
      flows: flows.map(({ id, level, partial, coverage, first_issue, freshness }) => ({
        id,
        level,
        partial,
        coverage,
        first_issue,
        freshness,
      })),
      cloudflare: {
        usage_status: use.status,
        fetched_at: use.fetched_at,
        quota: use.rows.filter((item) => HOME_QUOTA_IDS.includes(item.id)),
        workers: workers.length,
        errors_today: workers.reduce((sum, item) => sum + item.errors, 0),
        guard_level: guard.desired.level,
        plan: use.plan ?? 'free',
        ...(use.billing_period_start === undefined ? {} : { billing_period_start: use.billing_period_start }),
        ...(use.billing_period_end === undefined ? {} : { billing_period_end: use.billing_period_end }),
      },
      digest: { last_sent_at: null, accepted: null },
    },
    flows: { name: 'flowsView', ...base, flows },
    cloudflare: {
      name: 'cloudflareView',
      ...base,
      drift: parts.drift ?? driftView(),
      usage: use,
      workers,
      workers_omitted: 0,
      workers_truncated: false,
      resources: [
        {
          kind: 'd1',
          id: IDS.unknownDb,
          resource: null,
          entry: null,
          size_bytes: 38_900_000,
          requests: null,
          rows_read: 5_210,
          rows_written: 318,
        },
        {
          kind: 'd1',
          id: IDS.otherDb,
          resource: null,
          entry: null,
          size_bytes: 7_300_000,
          requests: null,
          rows_read: 1_932,
          rows_written: 168,
        },
        {
          kind: 'do',
          id: IDS.unknownNs,
          resource: null,
          entry: null,
          size_bytes: null,
          requests: null,
          rows_read: 4_100,
          rows_written: 1_020,
        },
        {
          kind: 'r2',
          id: 'mail-hero-store',
          resource: 'mail-hero-store',
          entry: 'mail-hero',
          size_bytes: 781_000_000,
          requests: null,
          class_a: 15_900,
          class_b: 52_800,
        },
        {
          kind: 'r2',
          id: 'unclassified',
          resource: null,
          entry: null,
          size_bytes: null,
          requests: null,
          class_a: 1_340,
          class_b: 5_300,
        },
      ],
      do_storage_bytes: 12_400_000,
      guard,
    },
    ops: {
      name: 'opsView',
      ...base,
      guard,
      canary: parts.canary ?? canaryView(),
      digest: {
        items: [],
        enabled: false,
        last_sent_at: null,
        last_generated_at: null,
        last_receipt: null,
        last_error: null,
        next_due_at: null,
      },
      apps: parts.apps ?? [appSnapshot('mail-hero', status.mailHeroOk), appSnapshot('todofy', status.todofyOk)],
    },
  };
}

/** Everything fine. */
export function healthy(): Scenario {
  return scenario({});
}

/** One warning: Todofy's Gemini budget at 82 % (mail flow › Todofy 摘要). */
export function oneWarning(): Scenario {
  return scenario(warned([GEMINI_ITEM], { flows: 1 }), {
    entries: entries({
      todofy: {
        level: 'warning',
        reason: 'gemini_budget_80',
        top_signals: [{ code: 'gemini_budget_80', severity: 'warning', since: GEMINI_ITEM.since }],
      },
    }),
    flows: flowStates({ geminiWarning: true }),
  });
}

/** Todofy's status() failed twice: critical tile, stages and strip; its last good status in 应用详情. */
export function todofyUnreachable(): Scenario {
  const base = scenario(warned([UNREACHABLE_ITEM], { ops: 1 }), {
    entries: entries({
      todofy: { level: 'critical', reason: 'unreachable', consecutive_failures: 2, checked_at: TICK },
    }),
    flows: flowStates({ todofyDown: true }),
  });
  return {
    ...base,
    ops: {
      ...base.ops,
      apps: base.ops.apps.map((app) =>
        app.entry === 'todofy'
          ? {
              ...app,
              reachable: false,
              error: 'timeout',
              consecutive_failures: 2,
              status_at: '2026-09-29T15:30:01.000Z',
            }
          : app,
      ),
    },
  };
}

/**
 * Todofy's status() failed once (no fresh status left) and the site probe answered 503 once: no digest
 * item explains either, so the Worker adds observed items (◆ 未知 first, then ▲ 需关注).
 */
export function observedOnly(): Scenario {
  const items: AttentionItem[] = [
    attentionItem('todofy', 'unreachable', 'warning', { view: 'home', entry: 'todofy' }, { observed: 'unknown' }),
    attentionItem('website', 'http_status', 'warning', { view: 'home', entry: 'website' }, { observed: 'warning' }),
  ];
  return scenario(warned(items, { home: 2 }), {
    entries: entries({
      todofy: { level: 'unknown', reason: 'unreachable', consecutive_failures: 1, checked_at: TICK },
      website: { level: 'warning', reason: 'http_status', consecutive_failures: 1, checked_at: TICK, metric: null },
    }),
  });
}

/** The analytics token is rejected: no usage, no Worker rows. */
export function analyticsUnavailable(): Scenario {
  const item = attentionItem(
    'dashboard',
    'usage_unavailable',
    'warning',
    { view: 'cloudflare' },
    { since: '2026-09-29T14:30:02.000Z' },
  );
  return scenario(warned([item], { cloudflare: 1 }), { usage: UNAVAILABLE_USAGE, workers: [] });
}

/** The drift check found four differences (one of each kind) and its item is on the strip. */
export function configDrift(): Scenario {
  const item = attentionItem(
    'dashboard',
    'config_drift',
    'warning',
    { view: 'cloudflare' },
    {
      since: '2026-09-29T02:30:05.000Z',
      metrics: { total: 4, scripts: 1, custom_domains: 1, bindings: 1, personal: 1 },
    },
  );
  return scenario(warned([item], { cloudflare: 1 }), {
    drift: driftView({
      status: 'drift',
      counts: { scripts: 1, custom_domains: 1, routes: 0, crons: 0, bindings: 1, workers_dev: 0, personal: 1 },
      findings: DRIFT_FINDINGS,
    }),
  });
}

/** `count` Workers in the table (0: a new account or a quiet day). */
export function withWorkers(count: number): Scenario {
  return scenario({}, { workers: count === 0 ? [] : manyWorkers(count) });
}

/** D1 rows read at 84 %: the auto guard shed both apps (Todofy's setGuard timed out). */
export function guardShed(): Scenario {
  const guard = guardActive();
  return scenario(
    {},
    {
      guard,
      apps: [
        appSnapshot('mail-hero', { ...status.mailHeroOk, guard: guards.shedMailHero }),
        appSnapshot('todofy', { ...status.todofyOk, guard: guards.shedTodofy }),
      ],
    },
  );
}

/** Both apps degraded with their contract signals (应用详情). */
export function degradedApps(): Scenario {
  return scenario(
    {},
    {
      apps: [
        appSnapshot('mail-hero', { ...status.mailHeroDegraded, guard: guards.normal }),
        appSnapshot('todofy', { ...status.todofyDegraded, guard: guards.normal }),
      ],
    },
  );
}

/** A manual canary in progress: queued, waiting for delivery. */
export function canaryActive(): Scenario {
  const active = canaryRun({
    run_id: 'canary-manual-20260929T165500Z',
    kind: 'manual',
    day: '2026-09-29',
    created_at: '2026-09-29T16:55:00.000Z',
    queued_at: '2026-09-29T16:55:01.000Z',
    phase: 'delivering',
    outcome: null,
    delivery: { state: 'pending', attempts: 1, last_http_status: 503, error_code: 'http_503' },
    consumer: IDLE_CONSUMER,
    polls: 1,
  });
  return scenario(
    {},
    { canary: canaryView({ today: active, active, recent: [active, ...recentRuns().slice(1)], manual_today: 1 }) },
  );
}

/** CANARY_ENABLED=false with a run still in progress (polled to its end); the strip's info item. */
export function canaryDisabled(): Scenario {
  const base = canaryActive();
  const info = attentionItem('dashboard', 'canary_disabled', 'info', { view: 'ops' });
  const canary = { ...base.ops.canary, enabled: false, next_scheduled_at: null };
  const attention = { ...base.ops.attention, info: [info] };
  const mail = base.flows.flows[0]!;
  return {
    ...base,
    home: { ...base.home, attention },
    flows: {
      ...base.flows,
      attention,
      flows: [{ ...mail, canary: { ...canary, last_ok_at: null } }, ...base.flows.flows.slice(1)],
    },
    ops: { ...base.ops, attention, canary },
  };
}

/** Today's canary failed at delivery with HTTP 503. */
export function canaryFailed(): Scenario {
  const canary = canaryView({ today: RUN_FAILED_TODAY, recent: recentRuns(RUN_FAILED_TODAY), manual_today: 1 });
  const base = scenario({}, { canary });
  const mail = base.flows.flows[0]!;
  const stages = mail.stages.map((item) =>
    item.id === 'deliver'
      ? { ...item, level: 'critical' as const, reason: 'canary_failed', canary: 'failed' as const }
      : item,
  );
  return {
    ...base,
    flows: {
      ...base.flows,
      flows: [
        { ...mail, level: 'critical', stages, canary: { ...canary, last_ok_at: null } },
        ...base.flows.flows.slice(1),
      ],
    },
  };
}

/**
 * 网站发布 seeing one of its three stages: the website's probe switched off (`enabled: false`) and no content check
 * recorded yet, so it is partial (fewer than half its stages seen) and has no freshness.
 */
export function withPartialSite(patch: Partial<FlowState> = {}): Scenario {
  const base = healthy();
  const partial = {
    partial: true,
    coverage: { monitored: 1, total: 3 },
    freshness: { kind: 'none' as const, at: null },
  };
  const flows = base.flows.flows.map((flow) =>
    flow.id !== 'site-publish'
      ? flow
      : {
          ...flow,
          ...partial,
          stages: flow.stages.map((s) => (s.id === 'serve' ? stage('serve', { level: 'unmonitored' }) : s)),
          ...patch,
        },
  );
  const summaries = base.home.flows.map((summary) =>
    summary.id !== 'site-publish'
      ? summary
      : {
          ...summary,
          ...partial,
          ...(patch.level ? { level: patch.level } : {}),
          ...(patch.first_issue !== undefined ? { first_issue: patch.first_issue } : {}),
        },
  );
  return { ...base, flows: { ...base.flows, flows }, home: { ...base.home, flows: summaries } };
}

/**
 * Healthy, plus a synthetic link-only app tile (the registry has had none since 2026-09-30): an
 * Access-protected host shown as a link, never probed.
 */
export function withLinkOnly(): Scenario {
  const base = healthy();
  const linkOnly = {
    id: 'link-demo',
    name: 'Link Demo',
    description: '仅链接的测试条目',
    group: 'apps',
    icon: 'calendar-clock',
    accent: 'teal',
    url: 'https://link-demo.ziyixi.science/',
    access: true,
    status: { type: 'link_only' },
    tile_metric: null,
    app_only_signals: [],
    order: 3,
  } as const;
  return {
    ...base,
    registry: registryView(BUILD, { ...REGISTRY, entries: [...REGISTRY.entries, linkOnly] }),
    home: { ...base.home, entries: [...base.home.entries, entry('link-demo', { level: 'link', checked_at: null })] },
  };
}

// ---- the incident inbox and the passkeys (dashboard.ui.v1 OpsInbox, OpsItem, PasskeyStatus) ---------------

/** A synthetic plan option of a synthetic item. */
export function planOption(patch: Partial<OpsPlanOption> = {}): OpsPlanOption {
  return {
    plan_id: 'plan-synthetic-1',
    fingerprint: '0123456789abcdef',
    version: 1,
    type: 'runtime_op',
    op: 'shed',
    target: 'mail-hero',
    params: { hours: 3 },
    scope: [],
    summary: '合成：延后后台任务 3 小时，等用量回落。',
    approvable: true,
    home_only: false,
    op_title: '延后后台任务',
    ...patch,
  };
}

/** A synthetic item that needs the owner, as a list shows it. */
export function itemSummary(patch: Partial<OpsItemSummary> = {}): OpsItemSummary {
  return {
    name: 'opsItems/M-17',
    etag: 'i1-synthetic',
    app: 'mail-hero',
    code: 'pending_stale',
    severity: 'warning',
    state: 'needs_owner',
    active: true,
    security: false,
    opened_at: '2026-09-29T14:00:00.000Z',
    state_at: '2026-09-29T15:00:00.000Z',
    shelved_until: null,
    conclusion: '合成：投递积压超过一小时，影响任务及时创建。',
    recommendation: planOption(),
    ...patch,
  };
}

export function opsSwitch(name: 'agent_mode' | 'mcp_command', patch: Partial<OpsSwitch> = {}): OpsSwitch {
  return {
    name: `opsSwitches/${name}`,
    value: name === 'agent_mode' ? 'allow_t1' : 'allow',
    stored: name === 'agent_mode' ? 'allow_t1' : 'allow',
    changed_at: '2026-09-20T08:00:00.000Z',
    changed_via: 'home',
    reason: 'owner',
    blocked_by: [],
    ...patch,
  };
}

/** The inbox: nothing needs the owner unless `patch` says so. */
export function opsInbox(patch: Partial<OpsInbox> = {}): OpsInbox {
  return {
    name: 'opsInbox',
    generated_at: NOW.toISOString(),
    policy: 'active',
    needs_owner: [],
    needs_owner_omitted: 0,
    activity: [],
    changes: [],
    switches: [opsSwitch('agent_mode'), opsSwitch('mcp_command')],
    incidents: [],
    health: {
      last_round_result: 'ok',
      last_round_at: '2026-09-29T13:35:00.000Z',
      round_running: false,
      agent_stopped: false,
      agent_missing: false,
      brief_read_at: '2026-09-29T14:00:00.000Z',
      last_tick_at: TICK,
    },
    states: {},
    ...patch,
  };
}

/** A synthetic item in full. */
export function opsItem(patch: Partial<OpsItem> = {}): OpsItem {
  const option = planOption();
  return {
    name: 'opsItems/M-17',
    etag: 'i1-synthetic',
    app: 'mail-hero',
    code: 'pending_stale',
    object: '',
    severity: 'warning',
    state: 'needs_owner',
    active: true,
    security: false,
    first_seen: '2026-09-29T12:00:00.000Z',
    opened_at: '2026-09-29T14:00:00.000Z',
    critical_at: null,
    last_seen: '2026-09-29T16:30:00.000Z',
    state_at: '2026-09-29T15:00:00.000Z',
    attempts: 1,
    harmless_until: null,
    shelved_until: null,
    reason: null,
    evidence: { codes: ['pending_stale'], metrics: { waiting_deliveries: 12 }, times: {}, ids: {} },
    plan: {
      conclusion: '合成：投递积压超过一小时，影响任务及时创建。',
      root_cause: '合成：消费者答 503，重试按退避等待。',
      consequence: '合成：积压继续增长。',
      options: [
        option,
        planOption({
          plan_id: 'plan-synthetic-2',
          fingerprint: 'fedcba9876543210',
          type: 'code_change',
          op: '',
          target: 'mail-hero',
          params: {},
          scope: ['mail-hero/cloudflare/src/native/pipeline.ts'],
          summary: '合成：把重试上限改为可配置。',
          op_title: null,
        }),
      ],
    },
    approved: null,
    owner_note: null,
    runs: [],
    history: [
      {
        at: '2026-09-29T15:00:00.000Z',
        via: 'ops',
        item: 'opsItems/M-17',
        app: 'mail-hero',
        code: 'pending_stale',
        op: 'escalate',
        result: 'ok',
        verify: null,
        op_title: null,
      },
      {
        at: '2026-09-29T14:30:00.000Z',
        via: 'ops',
        item: 'opsItems/M-17',
        app: 'mail-hero',
        code: 'pending_stale',
        op: 'start',
        result: 'ok',
        verify: null,
        op_title: null,
      },
    ],
    decisions: ['approve', 'reject', 'shelve', 'close', 'owner_done'],
    shelve_until_max: '2026-10-13T17:00:00.000Z',
    incidents: [],
    ...patch,
  };
}

export function passkeyStatus(patch: Partial<PasskeyStatus> = {}): PasskeyStatus {
  return {
    name: 'passkeyStatus',
    registration_open_until: null,
    max_passkeys: 4,
    passkeys: [
      {
        name: 'passkeys/c3ludGhldGlj',
        label: 'phone',
        created_at: '2026-09-20T08:00:00.000Z',
        last_used_at: '2026-09-28T09:00:00.000Z',
      },
    ],
    ...patch,
  };
}

/**
 * 用量's history of Durable Object requests: 30 complete UTC days before NOW (about 3,000 a day, a Monday at 9,600 that a
 * window explains, yesterday at 12,000 that none does) and today so far; one forecast that runs out, one that lasts;
 * an open window of the owner's and an ended one of the agent's.
 */
export function usageHistory(patch: Partial<UsageHistory> = {}): UsageHistory {
  const days: UsageDay[] = Array.from({ length: 30 }, (_, k) => {
    const day = new Date(Date.UTC(2026, 8, 29 - 30 + k)).toISOString().slice(0, 10);
    const used = k === 29 ? 12_000 : k === 22 ? 9600 : 3000 + (k % 7) * 100;
    const baseline = k >= 28 ? 3000 + (k % 7) * 100 : null;
    return {
      day,
      used,
      baseline,
      high: k === 29 || k === 22,
      explained: k === 22,
      partial: false,
      top: [
        { app: 'mail-hero', name: null, value: Math.round(used * 0.6) },
        { app: null, name: 'retired-worker', value: Math.round(used * 0.1) },
      ],
    };
  });
  return {
    name: 'usageHistory',
    generated_at: NOW.toISOString(),
    quota: 'do_requests',
    first_day: '2026-08-30',
    plan: 'paid',
    forecast_at: '2026-09-29T16:30:00.000Z',
    days: [
      ...days,
      { day: '2026-09-29', used: 2100, baseline: null, high: false, explained: false, partial: true, top: [] },
    ],
    windows: [
      {
        name: 'usageWindows/w-synthetic-open',
        quota: 'do_requests',
        starts_at: '2026-09-29T12:00:00.000Z',
        ends_at: '2026-10-01T12:00:00.000Z',
        expected_extra: 40_000,
        via: 'owner_home',
        created_at: '2026-09-29T11:00:00.000Z',
        open: true,
      },
      {
        name: 'usageWindows/op-synthetic',
        quota: null,
        starts_at: '2026-09-21T00:00:00.000Z',
        ends_at: '2026-09-22T00:00:00.000Z',
        expected_extra: null,
        via: 'agent',
        created_at: '2026-09-21T00:00:00.000Z',
        open: false,
      },
    ],
    forecasts: [
      {
        quota: 'do_requests',
        used: 700_000,
        limit: 1_000_000,
        period_end: '2026-10-23',
        period_days_left: 24,
        rate: 25_000,
        rate_days: 7,
        window_extra: 40_000,
        days_left: 10.4,
        runs_out: true,
        remaining_at_period_end: -340_000,
        window_ends_at: '2026-10-01T12:00:00.000Z',
        remaining_after_window: 165_000,
        windows: 1,
      },
      {
        quota: 'workers_requests',
        used: 1_000_000,
        limit: 10_000_000,
        period_end: '2026-10-23',
        period_days_left: 24,
        rate: 50_000,
        rate_days: 7,
        window_extra: 0,
        days_left: null,
        runs_out: false,
        remaining_at_period_end: 7_800_000,
        window_ends_at: null,
        remaining_after_window: null,
        windows: 0,
      },
    ],
    anomalies: [{ quota: 'do_requests', day: '2026-09-28', used: 12_000, baseline: 3100, ratio: 3.9 }],
    ...patch,
  };
}

// ---- an app's page and the backups (dashboard.ui.v1 AppRecord, common.backup.v1 BackupStatus) ---------------------

/**
 * An app's record: the operations its app.toml declares (the Worker's own registry, as GetAppRecord answers them), none
 * of them run yet, and no items, unless `patch` says otherwise.
 */
export function appRecord(entry: string, patch: Partial<AppRecord> = {}): AppRecord {
  return {
    name: `appRecords/${entry}`,
    generated_at: NOW.toISOString(),
    operations: REGISTRY.operations
      .filter((operation) => operation.entry === entry)
      .map((operation) => ({
        id: operation.id,
        title: operation.title,
        description: operation.description,
        tier: operation.tier,
        undo: operation.undo,
        until_max_hours: operation.until_max_hours,
        per_utc_day: operation.per_utc_day,
        home_only: operation.via !== null && operation.via.every((via) => via === 'owner_home'),
        runs: [],
      })),
    items: [],
    items_omitted: 0,
    ...patch,
  };
}

/** Home's own daily backup: the last one complete an hour before NOW, its second copy made, no verification yet. */
export function backupStatus(patch: Partial<BackupStatus> = {}): BackupStatus {
  return {
    name: 'backupStatus',
    state: 'succeeded',
    last_backup_time: '2026-09-29T16:00:00Z',
    last_backup: 'backups/2026-09-29T155800Z/',
    second_copy: { state: 'succeeded', copy_time: '2026-09-29T16:00:20Z', backup_time: '2026-09-29T16:00:00Z' },
    ...patch,
  };
}

/**
 * GetBackupOverview: Home's own entry as backupStatus() has it (its copy made, no verification), then `apps` (an app
 * that reports neither its copy nor a verification has an entry with neither on Home's real answer; leaving it out here
 * shows the same).
 */
export function backupOverview(apps: readonly AppBackup[] = []): BackupOverview {
  return { name: 'backupOverview', apps: [...apps, { entry: 'home', status_at: null, backup: backupStatus() }] };
}
