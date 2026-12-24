/**
 * The types and constants of the owner API (proto/dashboard/ui/v1, docs/design-v2.md §5) that the Worker and the
 * web UI share. The UI imports this file by relative path (`../../worker/src/api-types.ts`), so it holds types and
 * plain constants only: `import type` for everything imported, erasable syntax, no Workers or DOM types, no runtime
 * imports. No hostname may appear here: URLs reach the UI only through GetRegistry (web/src/test/no-external.test.ts, and
 * the build's own check, tools/bundle-size/finish-dist.mjs).
 *
 * Every message type is the generated wire JSON type of dashboard.ui.v1 (proto/tools/gen_wire_ts.py): the JSON
 * HomeState writes and the UI reads, field for field. This file only names them for the code (aliases and the
 * parts of a message a builder fills in), and adds what the IDL does not describe:
 *
 * - the transport outside the service: GET /health (HealthResponse);
 * - OpsApp, the apps this build binds (the registry's ops_v1 entries; OpsStatus.app is open on the wire);
 * - the constants of the dashboard's rules (thresholds, budgets, bounds), which are behaviour, not wire.
 *
 * The value lists of the IDL's enums and allowed lists are read from the descriptors where code needs them
 * (`wireEnum`, `fieldRules` in @ziyixi/proto/wire-json), never copied here.
 *
 * Routes (DashboardUiService; Access + owner check, private no-store headers, google.rpc.Status errors):
 *
 * | Method                | HTTP                                  | Served by      | Budget per call                |
 * | --------------------- | ------------------------------------- | -------------- | ------------------------------ |
 * | GetRegistry           | GET  /api/v1/registry                 | Worker (no DO) | ≤ 96 KiB; ETag "<build>" → 304 |
 * | GetHomeView           | GET  /api/v1/homeView                 | DO, 1 call     | ≤ 10 KiB; ≤ 44 rows read       |
 * | GetFlowsView          | GET  /api/v1/flowsView                | DO, 1 call     | ≤ 20 KiB; ≤ 44 rows read       |
 * | GetCloudflareView     | GET  /api/v1/cloudflareView           | DO, 1 call     | ≤ 24 KiB; ≤ 44 rows read       |
 * | GetOpsView            | GET  /api/v1/opsView                  | DO, 1 call     | ≤ 24 KiB; ≤ 44 rows read       |
 * | RefreshHomeView       | POST /api/v1/homeView:refresh         | DO             | CSRF + Origin; once a minute   |
 * | RefreshCloudflareView | POST /api/v1/cloudflareView:refresh   | DO             | CSRF + Origin; once a minute   |
 * | OverrideGuard         | POST /api/v1/guard:override           | DO             | CSRF + Origin; request_id      |
 * | RunCanary             | POST /api/v1/canaries/mail-todofy:run | DO             | CSRF + Origin; request_id      |
 * | RequestWebsiteSync    | POST /api/v1/websiteSync:request      | DO             | CSRF + Origin; request_id      |
 *
 * An app's page (docs/design.md §19): GetAppRecord (GET /api/v1/appRecords/{entry}, one DO call reading the app's
 * operation runs within the audit retention and its items by their key).
 *
 * The usage history (docs/design.md §20): GetUsageHistory (GET /api/v1/usageHistory, one DO call reading at most a line's
 * HISTORY_DAYS + 4 weeks of days and the windows), AddUsageWindow and EndUsageWindow (POSTs: CSRF + Origin, request_id).
 *
 * The views carry `ETag: "<rev>-<hash>"` (the hash covers the body except generated_at) and answer 304 to a matching
 * If-None-Match; sizes are a normal day's (VIEW_BODY_BUDGET, VIEW_BODY_MAX for a bad day), rows are VIEW_ROWS_READ
 * (measured in workerd).
 */
import type {
  Attention,
  AttentionItem,
  Badges,
  HeldItem,
  Level,
  Refresh,
  Target,
  View,
} from '@ziyixi/proto/dashboard/ui/v1/attention_wire';
import type {
  CanaryKind,
  CanaryOutcome,
  CanaryPhase,
  CanaryRun,
  CanaryStage,
  CanaryView,
} from '@ziyixi/proto/dashboard/ui/v1/canary_wire';
import type {
  CloudflareView,
  Drift,
  Drift_State,
  DriftCategory,
  DriftFinding,
  ResourceRow,
  WorkerRow,
} from '@ziyixi/proto/dashboard/ui/v1/cloudflare_view_wire';
import type {
  OverrideGuardResponse,
  RequestWebsiteSyncResponse,
  RunCanaryResponse,
} from '@ziyixi/proto/dashboard/ui/v1/dashboard_ui_service_wire';
import type { CanaryBadge, FlowState, FlowsView, StageState } from '@ziyixi/proto/dashboard/ui/v1/flows_view_wire';
import type { GuardAppView, GuardSource, GuardView } from '@ziyixi/proto/dashboard/ui/v1/guard_wire';
import type {
  EntryState,
  FlowSummary,
  Freshness,
  HomeView,
  TileMetric,
} from '@ziyixi/proto/dashboard/ui/v1/home_view_wire';
import type { AppDetail, Digest, OpsView } from '@ziyixi/proto/dashboard/ui/v1/ops_view_wire';
import type {
  Domain,
  EntryGroup,
  Flow,
  FlowGroup,
  Registry,
  RegistryEntry,
  RegistryResource,
  RegistryWorker,
  SignalCard as RegistrySignalCard,
  Stage,
  TileMetricDef,
} from '@ziyixi/proto/dashboard/ui/v1/registry_wire';
import type {
  QuotaBreakdownItem,
  QuotaPeriod,
  QuotaPlan,
  QuotaResource,
  QuotaRow,
  QuotaUnit,
  StorageKind,
  Usage,
  Usage_State,
  UsageAnomaly,
  UsageConsumer,
  UsageDay,
  UsageForecast,
  UsageWindow,
} from '@ziyixi/proto/dashboard/ui/v1/usage_wire';
import type { UsageHistory } from '@ziyixi/proto/dashboard/ui/v1/dashboard_ui_service_wire';
import type { GuardLevel, GuardState, OpsReportItem, OpsStatus, Severity, Signal } from '@ziyixi/proto/ops/v1/ops_wire';
import type { WebsiteSyncRequestResult, WebsiteSyncStatus } from '@ziyixi/proto/website/sync/v1/sync_wire';

// ---- the messages of dashboard.ui.v1 (generated) -------------------------------------------------------------

export type {
  AppDetail,
  Attention,
  AttentionItem,
  Badges,
  CanaryBadge,
  CanaryKind,
  CanaryOutcome,
  CanaryPhase,
  CanaryRun,
  CanaryStage,
  CanaryView,
  CloudflareView,
  Digest,
  Domain,
  Drift,
  DriftCategory,
  DriftFinding,
  EntryGroup,
  EntryState,
  Flow,
  FlowGroup,
  FlowState,
  FlowSummary,
  FlowsView,
  Freshness,
  GuardAppView,
  GuardSource,
  GuardView,
  HeldItem,
  HomeView,
  Level,
  OpsView,
  OverrideGuardResponse,
  QuotaBreakdownItem,
  QuotaPeriod,
  QuotaPlan,
  QuotaResource,
  QuotaRow,
  QuotaUnit,
  Refresh,
  Registry,
  RegistryEntry,
  RegistryResource,
  RegistrySignalCard,
  RegistryWorker,
  RequestWebsiteSyncResponse,
  ResourceRow,
  RunCanaryResponse,
  Stage,
  StageState,
  StorageKind,
  Target,
  TileMetric,
  TileMetricDef,
  Usage,
  UsageAnomaly,
  UsageConsumer,
  UsageDay,
  UsageForecast,
  UsageHistory,
  UsageWindow,
  WorkerRow,
};
export type { GuardLevel, GuardState, OpsReportItem, OpsStatus, WebsiteSyncRequestResult, WebsiteSyncStatus };

/** The state of the usage read (Usage.State). */
export type UsageState = Usage_State;
/** The state of the drift check (Drift.State). */
export type DriftState = Drift_State;
/** A view (a tab of the UI). */
export type ViewId = View;
/** The strip's level: the worst of its items (Attention.level's allowed list). */
export type OverallLevel = Attention['level'];
/** The levels that take part in a roll-up; `link` and `unmonitored` never do. */
export type RollupLevel = Exclude<Level, 'link' | 'unmonitored'>;
/** A signal's or a report item's severity (ops-v1). */
export type OpsSeverity = Severity;
/** One active condition of an app's status (ops-v1). */
export type OpsSignal = Signal;
/** An ops-v1 rejection code (invalid_input, busy, unavailable), or what the dashboard observed itself. */
export type AppErrorCode = NonNullable<AppDetail['error']>;
/** The parts of a registry entry the IDL restricts. */
export type IconKey = RegistryEntry['icon'];
export type Accent = RegistryEntry['accent'];
export type StatusSourceType = RegistryEntry['status_type'];

/** The fields every view shares, as HomeState's shell() fills them in (each view adds its `name` first). */
export type ShellFields = Pick<HomeView, 'generated_at' | 'rev' | 'build' | 'attention' | 'badges' | 'refresh'>;
/** The canary as HomeState builds it, before a view adds its ID (CanaryView without `id`). */
export type CanaryState = Omit<CanaryView, 'id'>;

/**
 * An app of ops-v1 that this dashboard calls: an ops_v1 entry of the registry (OPS_APPS reads them; ops-client.test.ts
 * holds them equal), generated with Home's bindings from the app.toml files (tools/service-catalog/catalog.py).
 * OpsStatus.app is open on the wire (any app may answer ops-v1), so its generated type is a string; this dashboard knows
 * exactly the apps it binds. OpsBinding is the name of each one's binding (an ops_v1 status source's `binding`; env.ts
 * types every one at least as a plain Ops entrypoint).
 */
// BEGIN service-catalog ops-apps
// prettier-ignore
export type OpsApp = 'mail-hero' | 'todofy' | 'links' | 'watch' | 'notion-publish' | 'newsletter' | 'fleet' | 'mailsort' | 'recall' | 'tasks' | 'personal-mcp' | 'codex-gateway' | 'model-router' | 'newsletter-console' | 'storage' | 'ui' | 'money' | 'traces' | 'books' | 'piano' | 'api' | 'memory' | 'flows';
// prettier-ignore
export type OpsBinding = 'MAIL_HERO' | 'TODOFY' | 'LINKS' | 'WATCH' | 'NOTION_PUBLISH' | 'NEWSLETTER' | 'FLEET' | 'MAILSORT' | 'RECALL' | 'TASKS' | 'PERSONAL_MCP' | 'CODEX_GATEWAY' | 'MODEL_ROUTER' | 'NEWSLETTER_CONSOLE' | 'STORAGE' | 'UI' | 'MONEY' | 'TRACES_OPS' | 'BOOKS' | 'PIANO' | 'API' | 'MEMORY' | 'FLOWS';
// END service-catalog ops-apps

// ---- transport outside the service --------------------------------------------------------------------------

/** GET /health (no app auth; Access still guards the host) -> 200. */
export interface HealthResponse {
  readonly service: 'home';
  readonly status: 'ok';
  readonly build: string;
}

// ---- constants shared by the Worker (evaluation) and the UI (explanations) ------------------------------------

/** Guard thresholds (percent of a Free allowance, actual usage). */
export const GUARD_SHED_PERCENT = 80;
export const GUARD_CLEAR_PERCENT = 70;
/** Quota items become critical at this percent (warning from GUARD_SHED_PERCENT). */
export const QUOTA_CRITICAL_PERCENT = 95;
/** Manual canary runs per UTC day. */
export const CANARY_MANUAL_PER_DAY = 3;
/**
 * The info item the attention strip shows while CANARY_ENABLED=false. Page only: the digest carries warning and
 * critical items, so it is never a digest item.
 */
export const CANARY_DISABLED_ITEM = { source: 'dashboard', code: 'canary_disabled', severity: 'info' } as const;
/** Minimum seconds between two owner refreshes of the home scope (RefreshHomeView). */
export const REFRESH_MIN_INTERVAL_SECONDS = 60;

/**
 * Rows whose remaining allowance the UI states in words ("剩余 9,700"). Workers AI: on Workers Free calls above
 * 10,000 neurons a day fail until 00:00 UTC, and the guard does not act on it (it does not trigger shed,
 * docs/limits.md §1), so the headroom left today is the number that matters.
 */
export const QUOTA_SHOW_REMAINING: readonly QuotaResource[] = ['ai_neurons'];

/**
 * The breakdown key of a measured row without its dimension (no scriptName, databaseId, namespaceId, bucketName or
 * modelId). On a D1/DO/R2 item (`kind` set) the page reads it as 未归类 (R2: 未归类操作, like the resource table),
 * never as an ID.
 */
export const BREAKDOWN_UNCLASSIFIED = 'unknown';

/**
 * Response size budgets (bytes of the JSON body) of a normal day (test/views.test.ts: the mockup day, and the
 * Cloudflare view with 20 Workers). Reminder controls add opaque identities to the complete attention set;
 * the ops view digest's 20-item cap does not limit the page. VIEW_BODY_MAX is the regression budget for the
 * representative bad-day tests (six sources with 16 signals each, current and dismissed reminders, plus history).
 * It is not a platform limit or proof of every possible combination. HomeState logs `over_budget` separately.
 */
export const VIEW_BODY_MAX = 64 * 1024;
export const VIEW_BODY_BUDGET = {
  // The entries, their resources and the flows take about 20 KiB, the signal cards the rest (80 KiB on 2026-12-24).
  // A page loads it once per release.
  registry: 96 * 1024,
  home: 10 * 1024,
  // Six flows: 16.1 KB on the mockup day (2026-09-30), 17.4 KB in the workerd suite's full canary history with 20
  // Workers.
  flows: 20 * 1024,
  // Current REST inventory plus separate bounded historical Analytics rows.
  cloudflare: 24 * 1024,
  ops: 24 * 1024,
} as const;

/**
 * Durable Object rows one view may read (SqlStorageCursor.rowsRead per call; the workerd suite asserts it with a
 * full 14-run canary history and 20 Workers). Every view reads the shared shell (meta, digest, the guard docs, one
 * status per ops_v1 entry) and, for the strip's observed items, what the evaluation reads (one probe document per
 * probed entry, cf_scripts, the 14 recent canary runs); cloudflare adds the usage and drift documents. Each
 * document is read once per build (HomeState's read cache). The reminder ledger and episode index bring the
 * representative ordinary case to 40 / 41 / 40 / 41 (home / flows / cloudflare / ops); budget 44 per view.
 * Larger stress cases use VIEW_ROWS_READ_MAX, including up to 256 retained reminder decisions. These are
 * per-build regression budgets, not Cloudflare billing limits; the runtime tests measure actual cursor reads.
 */
export const VIEW_ROWS_READ: Readonly<Record<ViewId, number>> = { home: 44, flows: 44, cloudflare: 44, ops: 44 };
export const VIEW_ROWS_READ_MAX = 320;
/**
 * VIEW_BODY_BUDGET and VIEW_ROWS_READ hold for a registry of this many sources a view reads (a status per ops_v1 entry,
 * a probe document per probed entry: 15 and 2 when they were measured). Each source beyond adds one row and
 * VIEW_BODY_PER_SOURCE bytes (registry.ts viewBodyBudget, viewRowsRead): a new app's entry, tile, Worker row and status
 * card measured 0.1 / 0.3 / 0.5 KiB on home / cloudflare / ops (2026-12-10), so a new app needs no budget edit.
 */
export const VIEW_BUDGET_SOURCES = 17;
export const VIEW_BODY_PER_SOURCE: Readonly<Record<keyof typeof VIEW_BODY_BUDGET, number>> = {
  registry: 4096,
  home: 256,
  flows: 0,
  cloudflare: 512,
  ops: 1024,
};

/**
 * Outbound calls one tick may make. Home ran within Workers Free's 50 subrequests until the owner chose, on 2026-12-10,
 * to size it for the account's Workers Paid plan (10,000 subrequests per invocation by default), so that a new app does
 * not need another's room. What a tick makes is computed from the registry (outboundPerTick() in registry.ts, tested
 * against this bound); MAX_WORKER_CALLS bounds the calls into other Workers.
 */
export const MAX_OUTBOUND_PER_TICK = 80;
/**
 * Outbound calls one owner refresh may make (tested). The public registry's own refresh is pinned in its test; the rest
 * is room for a private catalog's probes, which join every refresh, and new apps.
 */
export const MAX_OUTBOUND_PER_REFRESH = 48;
/**
 * Calls into other Workers through service bindings that one tick, refresh or Alarm makes at most (registry.ts
 * workerCallsPerTick and roomAfterGuard, op-queue.ts queueWorkerCallsPerAlarm). Cloudflare allows one request 32 Worker invocations on
 * any plan, each service binding call counting as one (Service bindings docs); two stay for Home's own Worker and
 * HomeState. A private catalog adds none: its entries are probes and links. Every new Ops app adds one: with no room
 * left, the status reads need a second invocation.
 */
export const MAX_WORKER_CALLS = 30;

/** A Worker's error rate is judged only with at least this many requests today (UTC). */
export const ERROR_RATE_MIN_REQUESTS = 20;
/** errors / requests × 100 at or above: warning / critical. */
export const ERROR_RATE_WARN_PERCENT = 5;
export const ERROR_RATE_CRITICAL_PERCENT = 20;
/** Workers Free CPU per plain invocation, and the hint threshold (information only, never an alarm). */
export const CPU_LIMIT_US = 10_000;
export const CPU_HINT_US = 8_000;

/** workersInvocationsAdaptive `limit` (was 20 in v1, 50 before status split); a dataset returning this many rows is truncated. */
export const WORKERS_QUERY_LIMIT = 200;
/** Scripts not seen for this many UTC days leave the remembered `cf_scripts` set; at most this many kept. */
export const CF_SCRIPTS_RETENTION_DAYS = 30;
export const CF_SCRIPTS_MAX = 100;

/** A public_http probe runs at most once per tick, and an owner refresh re-probes only after this. */
export const PROBE_MIN_INTERVAL_SECONDS = 600;
export const PROBE_TIMEOUT_MS = 10_000;

/** The attention strip shows at most this many items (worst first), then "还有 N 项". */
export const ATTENTION_SHOWN = 3;
/** RefreshCloudflareView re-queries GraphQL at most this often (the v1 value). */
export const CLOUDFLARE_REFRESH_MIN_SECONDS = 60;

/**
 * Configuration drift (docs/design-v2.md §10): once per UTC day, starting with the first tick at or after this hour,
 * and at every tick after a release that changed the desired state or while differences stand, the Worker compares the
 * live account with the desired state generated from the committed configs (src/drift-desired.json), at most
 * DRIFT_CALLS_PER_TICK read-only API calls per tick and as many per Alarm that goes on with it.
 */
export const DRIFT_UTC_HOUR = 2;
export const DRIFT_CALLS_PER_TICK = 12;
/**
 * GitHub Actions on main (github-actions.ts): at most this many REST requests per tick (ACTIONS_READS_PER_TICK and
 * ACTIONS_JOB_READS_MAX, tested against it): the read in turn (one workflow's runs or the workflows' states), the runs of
 * at most ACTIONS_REREADS_MAX other watched workflows whose kept run failed, then the next workflows in turn, however
 * many workflows the list names, and the jobs of two runs that newly failed. Counted in outboundPerTick() within
 * MAX_OUTBOUND_PER_TICK.
 */
export const ACTIONS_CALLS_PER_TICK = 8;
/**
 * CI and infrastructure merges on main (infra-changes.ts): at most this many REST requests per tick, one watched path's
 * commits, and only once that path's last read is two hours old. Counted in outboundPerTick() like the Actions read.
 */
export const CHANGES_CALLS_PER_TICK = 1;
/**
 * The repository's layout around the guarded paths (repo-layout.ts): at most this many REST requests per tick, one tree
 * (main's top level or one app directory's), and only once its last read is six hours old. Counted in outboundPerTick().
 */
export const LAYOUT_CALLS_PER_TICK = 1;
/** The canary's calls in one tick at most: a delivery that completes and its result (state-tick.ts advance). */
export const CANARY_CALLS_PER_TICK = 2;
/** Services one tick asks which settings they refuse (refused-settings.ts); most ticks ask none. */
export const SETTINGS_CALLS_PER_TICK = 1;
/**
 * The production ledger on the deploy-state branch (release-ledger.ts): at most this many REST requests per tick, one
 * ledger file whose blob changed, else the branch's tree once its last read is twenty minutes old. Counted in
 * outboundPerTick().
 */
export const RELEASES_CALLS_PER_TICK = 1;
/**
 * The same read when the owner opens 发布 and the tree was last read over LEDGER_VIEW_FRESH_MS ago: at most this many
 * requests, the tree and then each of the five ledger files whose blob changed (LEDGER_FILES; a test holds the two
 * together). One request a tick alone kept the page up to two hours behind a branch that changes every few minutes.
 */
export const RELEASES_CALLS_PER_VIEW = 6;
/** A day's check stops after this many failed attempts (one per tick); the next day starts over. */
export const DRIFT_MAX_ATTEMPTS = 3;
/** Findings kept per check (the Cloudflare view lists idl.ts DRIFT_VIEW_FINDINGS_MAX of them; the counts stay complete). */
export const DRIFT_FINDINGS_MAX = 50;
/** Failed check days in a row before the digest reports `drift_unavailable`. */
export const DRIFT_UNAVAILABLE_AFTER_DAYS = 2;

/** Worst wins: critical > unknown > warning > held > ok (a silent check is never shown healthy). */
export const LEVEL_RANK: Readonly<Record<RollupLevel, number>> = {
  ok: 0,
  held: 1,
  warning: 2,
  unknown: 3,
  critical: 4,
};

/**
 * The home view's four quota rows (Q3 keeps four, next to the four flow lines). `ai_neurons` replaced `do_requests` on
 * 2026-09-30 as the least informative of the four: the same 100,000-a-day allowance as `workers_requests` and driven
 * by the same app traffic, while the Workers AI headroom (a hard daily cap the guard does not act on) was otherwise
 * only on the Cloudflare view, where DO requests stay.
 */
export const HOME_QUOTA_IDS: readonly QuotaResource[] = [
  'workers_requests',
  'd1_rows_read',
  'ai_neurons',
  'r2_storage',
];
/** The home view's four quota rows under Workers Paid (bounded by HOME_QUOTA_MAX = 4). */
export const PAID_HOME_QUOTA_IDS: readonly QuotaResource[] = [
  'workers_requests',
  'workers_cpu_ms',
  'do_duration',
  'd1_rows_read',
];
// HOME_QUOTA_IDS.length is CloudflareSummary.quota's max_items (idl.ts HOME_QUOTA_MAX; test/idl.test.ts).

/**
 * Home's usage history (docs/design.md §20). It keeps each quota line's UTC days for HISTORY_DAYS. A day's baseline is
 * the median of the same weekday in the BASELINE_WEEKS weeks before it, and a complete day above ANOMALY_FACTOR times it
 * that no window explains is an anomaly; without all those weeks no day is judged. The exhaustion forecast takes the
 * rate over the last RATE_DAYS complete days, and none with fewer than RATE_MIN_DAYS of them.
 */
export const HISTORY_DAYS = 400;
/** The quota lines Home keeps days of: every quota used per period (a storage row is a size, not a day's use). */
export const HISTORY_LINES = [
  'workers_requests',
  'workers_cpu_ms',
  'd1_rows_read',
  'd1_rows_written',
  'do_requests',
  'do_duration',
  'do_rows_read',
  'do_rows_written',
  'ai_neurons',
  'r2_class_a',
  'r2_class_b',
] as const satisfies readonly QuotaResource[];
/** The line the forecasts, the history's default and the brief's headline put first. */
export const FIRST_LINE = 'do_requests' satisfies (typeof HISTORY_LINES)[number];
export const BASELINE_WEEKS = 4;
export const ANOMALY_FACTOR = 3;
export const RATE_DAYS = 7;
export const RATE_MIN_DAYS = 3;
/**
 * A day is known only from a last read at most this long before its end (one failed half-hourly read at the end still
 * counts): an earlier one (failed reads, a restore) leaves the day unknown, and a period-total line's next day too.
 */
export const DAY_END_SLACK_MS = 3_600_000;
/** The days GetUsageHistory answers when asked for none. */
export const HISTORY_DAYS_DEFAULT = 90;
/**
 * Windows of expected usage: at most WINDOWS_OPEN_MAX open or still to come; one the owner registers starts no earlier
 * than WINDOW_PAST_DAYS before today and within WINDOW_AHEAD_DAYS, and lasts at most WINDOW_MAX_DAYS; an ended one is
 * kept WINDOW_KEEP_DAYS (the anomalies and the rate look back that far at most).
 */
export const WINDOWS_OPEN_MAX = 8;
export const WINDOW_PAST_DAYS = 7;
export const WINDOW_AHEAD_DAYS = 30;
export const WINDOW_MAX_DAYS = 14;
export const WINDOW_KEEP_DAYS = 35;

/** The strip level of an item: the observed level, else the digest severity. */
export function attentionLevel(
  item: Pick<AttentionItem, 'severity' | 'observed'>,
): 'info' | 'warning' | 'critical' | 'unknown' {
  return item.observed ?? item.severity;
}
