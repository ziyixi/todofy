/**
 * The unified ops digest (docs/design.md §5.5): pure functions building the items (codes, severities, times and
 * numbers only) that the attention strip, the views and the personal MCP's `service.attention` events read.
 */
import type { OpsReportItem } from '@ziyixi/proto/ops/v1/ops_wire';
import {
  GUARD_SHED_PERCENT,
  QUOTA_CRITICAL_PERCENT,
  type CanaryStage,
  type OpsApp,
  type OpsSeverity,
  type OpsStatus,
  type QuotaPlan,
  type QuotaRow,
} from './api-types.ts';
import { DRIFT_UNAVAILABLE_AFTER_DAYS } from './api-types.ts';
import type { CopyFacts } from '@ziyixi/backup-copy';
import { backupConditions, drillConditions, type BackupFacts } from './backup.ts';
import type { DrillRecord } from '@ziyixi/backup-kit';
import {
  CAPABILITY_REPORTS,
  capabilityConditions,
  type CapabilityReport,
  type CapabilityWatch,
} from './capability-report.ts';
import { actionsConditions, type ActionsDoc, type PrivateWorkflowCheck } from './github-actions.ts';
import { CANARY_DISABLED_CODE, type CanaryRecord } from './canary.ts';
import { CONFIG_DRIFT_CATEGORIES, configurationFindings, type DriftDoc } from './drift.ts';
import { hoursLeft, reachesPercent, type DesiredGuard } from './guard.ts';
import { DIGEST_ITEMS_MAX } from './idl.ts';
import { DO_NAMESPACE_WARN_PERCENT } from './limits.ts';
import { isOpsCode, isOpsSource, METRICS_MAX_KEYS, OPS_APPS } from './ops-client.ts';
import { secondCopyConditions } from './second-copy.ts';
import { vaultCopyConditions, type CredentialReport, type ReportedCredential, type VaultCopy } from './vault-copy.ts';
import type { StoreOverLimit } from './store-limits.ts';
import { HOUR_MS, MINUTE_MS, iso, isTimestamp } from './time.ts';
import type { ForecastDoc } from './usage-history.ts';

/** A usage fetch failing for this long becomes `usage_unavailable`. */
export const USAGE_UNAVAILABLE_AFTER_MS = 2 * HOUR_MS;
/** App statuses older than this do not contribute signals. */
export const STATUS_SIGNAL_MAX_AGE_MS = HOUR_MS;
/** No completed cron tick for this long (two and a half ticks) is `tick_stale`: guard, canary and digest have stopped. */
export const TICK_STALE_MS = 75 * MINUTE_MS;

/** An item before its `since` is resolved. */
export interface Candidate {
  readonly source: string;
  readonly code: string;
  readonly severity: OpsSeverity;
  readonly metrics: Readonly<Record<string, number>>;
  readonly since?: string;
}

export interface AppHealthInput {
  readonly consecutive_failures: number;
  readonly status: OpsStatus | null;
  readonly status_at: number | null;
}

export interface DigestInput {
  readonly now: number;
  readonly usage: {
    readonly configured: boolean;
    readonly fresh: boolean;
    readonly rows: readonly QuotaRow[];
    readonly fetched_at: number | null;
    readonly consecutive_failures: number;
    readonly last_http_status: number | null;
    readonly plan?: QuotaPlan;
    /** The databases and buckets over their declared size (store-limits.ts); absent in tests that predate it. */
    readonly stores_over_limit?: readonly StoreOverLimit[];
  };
  readonly desired: DesiredGuard;
  readonly guardFailures: Readonly<Record<OpsApp, number>>;
  /** The run that finished most recently, if any. */
  readonly latestFinished: CanaryRecord | null;
  /** The last completed cron tick (a tick passes its own time). */
  readonly lastTickAt: number | null;
  readonly apps: Readonly<Record<OpsApp, AppHealthInput>>;
  /**
   * The statuses read from probe answers (registry-types.ts PublicProbe `body: 'ops_v1'`), by entry id: their signals
   * are items as an app's are (a failed probe is the entry's own item); absent in tests that predate it.
   */
  readonly probed?: Readonly<Record<string, AppHealthInput>>;
  /** The drift check (design-v2.md §10): its last result; absent in tests that predate it. */
  readonly drift?: { readonly configured: boolean; readonly doc: DriftDoc };
  /** HomeState's own backup (backup.ts): null without its bucket; absent in tests that predate it. */
  readonly backup?: BackupFacts | null;
  /** GitHub Actions on main (github-actions.ts): its last reads; absent in tests that predate it. */
  readonly actions?: ActionsDoc;
  /** Unblinded private repository workflows from the release ledger; absent without a private catalogue. */
  readonly privateWorkflows?: readonly PrivateWorkflowCheck[];
  /**
   * The usage history's judgements (usage-history.ts), computed today: yesterday's anomalies and the forecasts; null
   * (or absent) when none was computed today.
   */
  readonly usageHistory?: Pick<ForecastDoc, 'anomalies' | 'forecasts'> | null;
  /** Its second copy (second-copy.ts): `not_configured` without the binding; absent in tests that predate it. */
  readonly secondCopy?: CopyFacts | null;
  /** Its monthly restore drill's record (restore.ts): null before the first drill; absent in tests that predate it. */
  readonly drill?: DrillRecord | null;
  /**
   * The owner's offline copy (vault-copy.ts): its fingerprints (VAULT_FINGERPRINTS) and Home's own credentials'; absent
   * in tests that predate it.
   */
  readonly vault?: { readonly copy: VaultCopy; readonly home: readonly ReportedCredential[] };
  /**
   * When each declared capability was first seen unreported (capability-report.ts, HomeState's `capability_watch`);
   * absent in tests that predate it.
   */
  readonly capabilityWatch?: CapabilityWatch;
  /** The capability reports the clocks follow (HomeCatalog `capabilities`); CAPABILITY_REPORTS when absent. */
  readonly capabilityReports?: readonly CapabilityReport[];
}

/** Numbers only, named by codes, at most 12 keys. */
export function cleanMetrics(metrics: Readonly<Record<string, unknown>>): Record<string, number> {
  const out: Record<string, number> = {};
  let count = 0;
  for (const [key, value] of Object.entries(metrics)) {
    if (count >= METRICS_MAX_KEYS) break;
    if (!isOpsCode(key) || typeof value !== 'number' || !Number.isFinite(value)) continue;
    out[key] = value;
    count++;
  }
  return out;
}

const CANARY_CODES: Readonly<Record<CanaryStage, string>> = {
  start: 'canary_start_failed',
  delivery: 'canary_not_delivered',
  consumer: 'canary_consumer_failed',
};

/** The `tick_stale` item when no tick completed within TICK_STALE_MS (or none ever did), else null. */
export function tickStale(lastTickAt: number | null, now: number): Candidate | null {
  if (lastTickAt !== null && now - lastTickAt <= TICK_STALE_MS) return null;
  return {
    source: 'dashboard',
    code: 'tick_stale',
    severity: 'warning',
    metrics: lastTickAt === null ? {} : { minutes_since: Math.floor((now - lastTickAt) / MINUTE_MS) },
    ...(lastTickAt === null ? {} : { since: iso(lastTickAt) }),
  };
}

/** Current configuration differences only; audit history remains on the Cloudflare view. */
export function configurationDrift(doc: DriftDoc): Candidate | null {
  const total = configurationFindings(doc.counts);
  if (doc.checked_at === null || total === 0) return null;
  const metrics: Record<string, number> = { total };
  for (const category of CONFIG_DRIFT_CATEGORIES)
    if (doc.counts[category] > 0) metrics[category] = doc.counts[category];
  return { source: 'dashboard', code: 'config_drift', severity: 'warning', metrics };
}

/** Every warning or critical condition of this tick (§5.5 table). */
export function candidates(input: DigestInput): Candidate[] {
  const { now } = input;
  const out: Candidate[] = [];
  usageCandidates(input, out);

  const stale = tickStale(input.lastTickAt, now);
  if (stale !== null) out.push(stale);

  // Configuration differences persist until the live account or committed state changes.
  if (input.drift?.configured === true) driftCandidates(input.drift.doc, out);

  homeCandidates(input, out);

  const canary = canaryCandidate(input.latestFinished);
  if (canary !== null) out.push(canary);

  appCandidates(input, out);
  credentialCandidates(input, out);
  return out;
}

/** Home's own conditions: its backup, second copy and restore drill, the workflows on main, and a shed guard. */
function homeCandidates(input: DigestInput, out: Candidate[]): void {
  const { now } = input;
  // Home's own backup, like an app's: stale (critical) or the last job failed (warning); its second copy failed or
  // stale (warnings).
  for (const condition of backupConditions(input.backup ?? null, now)) out.push({ source: 'dashboard', ...condition });
  for (const condition of secondCopyConditions(input.secondCopy ?? null, now))
    out.push({ source: 'dashboard', ...condition });
  // Its monthly restore drill (restore.ts): the newest drill failed, or none passed for 35 days (warnings).
  for (const condition of drillConditions(input.drill ?? null, now)) out.push({ source: 'dashboard', ...condition });

  // A workflow on main whose latest decisive run failed, scheduled ones that stopped running, and reads of them that keep
  // failing (warnings).
  if (input.actions !== undefined) out.push(...actionsConditions(input.actions, now, input.privateWorkflows));

  if (input.desired.level === 'shed') {
    out.push({
      source: 'dashboard',
      code: 'guard_shed',
      severity: 'warning',
      metrics: { hours_left: hoursLeft(input.desired.until, now), manual: input.desired.source === 'owner' ? 1 : 0 },
    });
  }
}

/** The offline copy's and the declared capabilities' conditions. */
function credentialCandidates(input: DigestInput, out: Candidate[]): void {
  const { now } = input;
  // The offline copy against the credentials Home and each app with a fresh status hold (warnings).
  if (input.vault !== undefined) {
    const reports: CredentialReport[] = [{ source: 'dashboard', credentials: input.vault.home }];
    for (const app of OPS_APPS) {
      const health = input.apps[app];
      if (health.status === null || health.status_at === null || now - health.status_at > STATUS_SIGNAL_MAX_AGE_MS)
        continue;
      reports.push({ source: app, credentials: health.status.credentials ?? [] });
    }
    out.push(...vaultCopyConditions(input.vault.copy, reports));
  }
  // A declared capability that a fresh status has not reported past its deadline (warning, one per source).
  if (input.capabilityWatch !== undefined) {
    out.push(
      ...capabilityConditions(
        input.capabilityWatch,
        { ...input.probed, ...input.apps },
        now,
        STATUS_SIGNAL_MAX_AGE_MS,
        input.capabilityReports ?? CAPABILITY_REPORTS,
      ),
    );
  }
}

/** The usage conditions: the read itself, each quota row, and the usage history's anomalies and forecasts. */
function usageCandidates(input: DigestInput, out: Candidate[]): void {
  const { now, usage } = input;
  if (!usage.configured) {
    out.push({ source: 'dashboard', code: 'usage_not_configured', severity: 'warning', metrics: {} });
  } else if (
    usage.consecutive_failures > 0 &&
    (usage.fetched_at === null || now - usage.fetched_at >= USAGE_UNAVAILABLE_AFTER_MS)
  ) {
    out.push({
      source: 'dashboard',
      code: 'usage_unavailable',
      severity: 'warning',
      metrics: { consecutive_failures: usage.consecutive_failures, http_status: usage.last_http_status ?? 0 },
    });
  }
  const activePlan: QuotaPlan = usage.plan ?? 'free';
  // A line forecast today (usage-history.ts: its recent rate, the windows' expected extra counted) is judged by the
  // forecast, not by the straight-line projection below, which knows no windows.
  const forecastLines = new Set<string>(
    (usage.fresh ? (input.usageHistory?.forecasts ?? []) : []).map((forecast) => forecast.quota),
  );
  if (usage.fresh) {
    for (const row of usage.rows) rowCandidates(row, activePlan, forecastLines, out);
    storeCandidates(usage.stores_over_limit, out);
  }

  // The usage history (docs/design.md §20): yesterday's high day of a line that no window explains, and a line that
  // runs out before its period ends at its recent rate (judged only on a fresh read).
  for (const anomaly of input.usageHistory?.anomalies ?? []) {
    out.push({
      source: 'cloudflare',
      code: `${anomaly.quota}_anomaly`,
      severity: 'warning',
      metrics: { used: anomaly.used, baseline: anomaly.baseline, ratio: anomaly.ratio },
    });
  }
  if (usage.fresh) {
    for (const forecast of input.usageHistory?.forecasts ?? []) {
      if (forecast.runs_out) out.push(exhaustionCandidate(forecast));
    }
  }
}

/**
 * The stores over the size their app declares (warnings, one per kind): the storage row's own code, with the furthest
 * over in `percent`, `used_bytes` and `limit_bytes`, and each store's size under its name.
 */
function storeCandidates(over: readonly StoreOverLimit[] | undefined, out: Candidate[]): void {
  for (const kind of ['d1', 'r2'] as const) {
    const stores = (over ?? []).filter((store) => store.kind === kind);
    const [worst] = stores;
    if (worst === undefined) continue;
    out.push({
      source: 'cloudflare',
      code: `${kind}_storage_high`,
      severity: 'warning',
      metrics: {
        stores_over_limit: stores.length,
        percent: Math.round((worst.used_bytes / worst.limit_bytes) * 1000) / 10,
        used_bytes: worst.used_bytes,
        limit_bytes: worst.limit_bytes,
        ...Object.fromEntries(stores.map((store) => [`${store.id.replaceAll('-', '_')}_bytes`, store.used_bytes])),
      },
    });
  }
}

/** A quota row's conditions: a Durable Object namespace's high duration on Free, the row high, or projected high on Paid. */
function rowCandidates(
  row: QuotaRow,
  activePlan: QuotaPlan,
  forecastLines: ReadonlySet<string>,
  out: Candidate[],
): void {
  if (activePlan === 'free' && row.id === 'do_duration' && row.breakdown.length > 0 && row.limit > 0) {
    const threshold = (row.limit * DO_NAMESPACE_WARN_PERCENT) / 100;
    const above = row.breakdown.filter((b) => b.value > threshold);
    const top = above[0];
    if (top !== undefined) {
      out.push({
        source: 'cloudflare',
        code: 'do_namespace_duration_high',
        severity: 'warning',
        metrics: {
          used: top.value,
          percent: Math.round((top.value / row.limit) * 1000) / 10,
          limit: threshold,
          namespaces: above.length,
        },
      });
    }
  }
  if (row.percent !== null && row.used !== null && reachesPercent(row, GUARD_SHED_PERCENT)) {
    const metrics: Record<string, number> = { percent: row.percent, used: row.used, limit: row.limit };
    if (row.projected_percent !== null) metrics.projected_percent = row.projected_percent;
    out.push({
      source: 'cloudflare',
      code: `${row.id}_high`,
      severity: reachesPercent(row, QUOTA_CRITICAL_PERCENT) ? 'critical' : 'warning',
      metrics,
    });
    return;
  }
  if (
    activePlan === 'paid' &&
    !forecastLines.has(row.id) &&
    row.period === 'monthly' &&
    row.used !== null &&
    row.percent !== null &&
    row.projected !== null &&
    row.projected_percent !== null &&
    row.limit > 0 &&
    row.projected >= row.limit
  ) {
    out.push({
      source: 'cloudflare',
      code: `${row.id}_projected_high`,
      severity: 'warning',
      metrics: {
        percent: row.percent,
        used: row.used,
        limit: row.limit,
        projected: row.projected,
        projected_percent: row.projected_percent,
      },
    });
  }
}

/** A line that runs out before its period ends at its recent rate. */
function exhaustionCandidate(forecast: ForecastDoc['forecasts'][number]): Candidate {
  return {
    source: 'cloudflare',
    code: `${forecast.quota}_exhaustion`,
    severity: 'warning',
    metrics: {
      days_left: forecast.days_left ?? 0,
      period_days_left: forecast.period_days_left,
      used: forecast.used,
      limit: forecast.limit,
      rate: forecast.rate,
      rate_days: forecast.rate_days,
      remaining_at_period_end: forecast.remaining_at_period_end,
      window_extra: forecast.window_extra,
      windows: forecast.windows,
      ...(forecast.remaining_after_window === null ? {} : { remaining_after_window: forecast.remaining_after_window }),
    },
  };
}

/** The drift conditions: configuration differences, and drift checks that keep failing. */
function driftCandidates(doc: DriftDoc, out: Candidate[]): void {
  const drift = configurationDrift(doc);
  if (drift !== null) out.push(drift);
  if (doc.consecutive_failed_days >= DRIFT_UNAVAILABLE_AFTER_DAYS) {
    out.push({
      source: 'dashboard',
      code: 'drift_unavailable',
      severity: 'warning',
      metrics: { consecutive_failed_days: doc.consecutive_failed_days },
    });
  }
}

/** The latest finished canary run's condition: the stage it failed at, or why it was skipped; null when neither. */
function canaryCandidate(run: CanaryRecord | null): Candidate | null {
  if (run === null || run.finished_at === null) return null;
  const since = iso(run.finished_at);
  if (run.outcome === 'failed' && run.stage !== null) {
    const metrics: Record<string, number> = {
      attempts: run.delivery.attempts,
      timed_out: run.code === 'timeout' ? 1 : 0,
    };
    if (run.delivery.last_http_status !== null) metrics.last_http_status = run.delivery.last_http_status;
    return { source: 'dashboard', code: CANARY_CODES[run.stage], severity: 'critical', since, metrics };
  }
  if (run.outcome === 'skipped' && run.code !== CANARY_DISABLED_CODE) {
    // (A run ended by switching the canary off is the owner's doing, not a condition to report: the
    // page shows the switch as an info item instead.)
    // contracts/ops-v1 README "Daily canary": a skip (paused, unavailable, a missing capability, a held
    // run) is reported with its reason, never as a pipeline failure. The reason is a metric key
    // (numbers only), e.g. {"no_endpoint": 1}.
    return {
      source: 'dashboard',
      code: 'canary_skipped',
      severity: 'warning',
      since,
      metrics: run.code !== null && isOpsCode(run.code) ? { [run.code]: 1 } : {},
    };
  }
  return null;
}

/** The apps' conditions: guard writes and status reads that keep failing, and a fresh status's down and signals. */
function appCandidates(input: DigestInput, out: Candidate[]): void {
  const { now } = input;
  for (const app of OPS_APPS) {
    const health = input.apps[app];
    if (input.guardFailures[app] >= 2) {
      out.push({
        source: app,
        code: 'guard_apply_failed',
        severity: 'warning',
        metrics: { consecutive_failures: input.guardFailures[app] },
      });
    }
    if (health.consecutive_failures >= 2) {
      out.push({
        source: app,
        code: 'app_unreachable',
        severity: 'critical',
        metrics: { consecutive_failures: health.consecutive_failures },
      });
    }
    const status = health.status;
    if (status === null || health.status_at === null || now - health.status_at > STATUS_SIGNAL_MAX_AGE_MS) continue;
    if (
      status.health === 'down' &&
      !(
        app === 'notion-publish' && status.signals.some((signal) => signal.code === 'website_sync_provider_unavailable')
      )
    )
      out.push({ source: app, code: 'app_down', severity: 'critical', metrics: {} });
    out.push(...signalItems(app, status));
  }
  for (const [entry, health] of Object.entries(input.probed ?? {})) {
    const status = health.status;
    if (status === null || health.status_at === null || now - health.status_at > STATUS_SIGNAL_MAX_AGE_MS) continue;
    if (status.health === 'down') out.push({ source: entry, code: 'app_down', severity: 'critical', metrics: {} });
    out.push(...signalItems(entry, status));
  }
}

/** An app status's warning and critical signals as items of `source`. */
function signalItems(source: string, status: OpsStatus): Candidate[] {
  return status.signals.flatMap((signal): Candidate[] =>
    signal.severity === 'info' || !isOpsCode(signal.code)
      ? []
      : [
          {
            source,
            code: signal.code,
            severity: signal.severity,
            metrics: signal.metrics,
            ...(isTimestamp(signal.since) ? { since: signal.since } : {}),
          },
        ],
  );
}

const RANK: Readonly<Record<OpsSeverity, number>> = { critical: 0, warning: 1, info: 2 };

export function itemKey(item: { readonly source: string; readonly code: string }): string {
  return `${item.source}:${item.code}`;
}

/**
 * Warning/critical only, deduplicated by source:code (highest severity wins), critical first then
 * source then code, at most 20. `since` is the app's own when it has one, else `firstSeen` of the key.
 */
export function finalizeItems(
  list: readonly Candidate[],
  firstSeen: ReadonlyMap<string, number>,
  now: number,
  limit = DIGEST_ITEMS_MAX,
): OpsReportItem[] {
  const byKey = new Map<string, Candidate>();
  for (const candidate of list) {
    if (candidate.severity === 'info' || !isOpsSource(candidate.source) || !isOpsCode(candidate.code)) continue;
    const key = itemKey(candidate);
    const existing = byKey.get(key);
    if (existing === undefined || RANK[candidate.severity] < RANK[existing.severity]) byKey.set(key, candidate);
  }
  return [...byKey.values()]
    .sort(
      (a, b) => RANK[a.severity] - RANK[b.severity] || a.source.localeCompare(b.source) || a.code.localeCompare(b.code),
    )
    .slice(0, limit)
    .map((c) => ({
      source: c.source,
      code: c.code,
      severity: c.severity,
      since: c.since ?? iso(firstSeen.get(itemKey(c)) ?? now),
      metrics: cleanMetrics(c.metrics),
    }));
}
