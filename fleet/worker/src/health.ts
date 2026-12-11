/** Pure projection into Home ops-v1. Process health never claims provider success. */
import type * as ops from '@ziyixi/proto/ops/v1/ops_wire';
import type { WorkloadObservation } from '@ziyixi/proto/fleet/telemetry/v1/host_report_wire';
import type { Report } from './report.ts';
import { failedJob, FRESH_MS, freshness, pullFailed, reportCodes, unready } from './report.ts';
import { STATUS_APPS } from './status-apps.ts';
import { releaseReady, runtimeHealthReady, workload } from './runtime.ts';
import { configCounters, configState } from './newsletter-config.ts';

const HOUR_MS = 3_600_000;
/**
 * The daily send (platform/k3s/newsletter/daily.yaml) starts at 06:00 America/Los_Angeles; its run has a 2 h budget
 * and the 07:00–09:00 invocations resume a send that stopped early. By 09:30 there, the documented delivery target,
 * each day has an accepted delivery made that day; before 09:30 the previous day must have one. Calendar dates in
 * the zone keep this exact across DST, where a fixed age since the last delivery (28 h) warned hours late.
 */
export const DELIVERY_ZONE = 'America/Los_Angeles';
export const DELIVERY_DUE_MINUTES = 9 * 60 + 30;
/** A provider outcome still unknown after one run budget plus a margin will not settle by itself. */
export const DELIVERY_UNSETTLED_MS = 2.5 * HOUR_MS;
/**
 * Kinds whose unknown outcome may hide a real email or packet, or a Notion write; the rest are bookkeeping. Home offers
 * Newsletter's Notion operations only on a batch without the first two (dashboard/worker/src/ops-policy.ts).
 */
const DELIVERY_KINDS = ['delivery', 'packets'] as const;
const NOTION_KINDS = ['notion_entities', 'notion_versions'] as const;

/**
 * Business outcomes: only what the owner must act on warns. Every unknown record stays visible as info
 * with its counters; interrupted activities and workflow attempts alone never warn.
 */
function newsletterOutcomes(newsletter: Report['newsletter'], now: number): ops.Signal[] {
  const signals: ops.Signal[] = [];
  const state = newsletter.latest_delivery_state;
  const since = newsletter.latest_delivery_time == null ? {} : { since: newsletter.latest_delivery_time };
  if (state === 'provider_accepted')
    signals.push({ code: 'newsletter_delivery_accepted', severity: 'info', ...since, metrics: {} });
  if (state === 'rejected')
    signals.push({ code: 'newsletter_delivery_rejected', severity: 'warning', ...since, metrics: {} });
  if (deliveryOverdue(newsletter, now))
    signals.push({ code: 'newsletter_delivery_overdue', severity: 'warning', ...since, metrics: {} });

  const unknownCount = newsletter.unknown_count ?? 0;
  // The revision names the batch, so Home reopens a dismissed reminder only when new records appear.
  const revision = newsletter.unknown_revision == null ? {} : { unknown_revision: newsletter.unknown_revision };
  if (unknownCount > 0)
    signals.push({
      code: 'newsletter_unknown',
      severity: 'info',
      metrics: { unknown_count: unknownCount, ...revision },
    });
  const byKind = newsletter.unknown_by_kind;
  const sum = (kinds: readonly string[]): number => kinds.reduce((total, kind) => total + (byKind?.[kind] ?? 0), 0);
  // A legacy observer does not classify, so every unknown record may be a side effect, a delivery's as well.
  const delivery = byKind ? sum(DELIVERY_KINDS) : unknownCount;
  const notion = byKind ? sum(NOTION_KINDS) : 0;
  if (delivery + notion > 0) {
    signals.push({
      code: 'newsletter_side_effect_unknown',
      severity: 'warning',
      metrics: { count: delivery + notion, delivery, notion, ...revision },
    });
  }
  return signals;
}

const zoned = new Intl.DateTimeFormat('en-CA', {
  timeZone: DELIVERY_ZONE,
  year: 'numeric',
  month: '2-digit',
  day: '2-digit',
  hour: '2-digit',
  minute: '2-digit',
  hourCycle: 'h23',
});

/** The calendar date (YYYY-MM-DD) and minute of the day of an instant in the delivery zone. */
function deliveryClock(at: number): { date: string; minutes: number } {
  const parts = zoned.formatToParts(at);
  const part = (type: Intl.DateTimeFormatPartTypes): string => parts.find((item) => item.type === type)?.value ?? '';
  return {
    date: `${part('year')}-${part('month')}-${part('day')}`,
    minutes: Number(part('hour')) * 60 + Number(part('minute')),
  };
}

/** The newest day whose delivery is due by `now`: today from 09:30 in the zone, else yesterday. */
export function dueDeliveryDate(now: number): string {
  const today = deliveryClock(now);
  // Twelve hours back from before 09:30 is always the previous day there, a 23 h or 25 h DST day included.
  return today.minutes >= DELIVERY_DUE_MINUTES ? today.date : deliveryClock(now - 12 * HOUR_MS).date;
}

/** Missing, missed or stuck delivery evidence; a rejection already warns on its own. */
function deliveryOverdue(newsletter: Report['newsletter'], now: number): boolean {
  const state = newsletter.latest_delivery_state;
  if (state == null || newsletter.latest_delivery_time == null) return true;
  const time = Date.parse(newsletter.latest_delivery_time);
  if (!Number.isFinite(time)) return true;
  if (state === 'provider_accepted') return deliveryClock(time).date < dueDeliveryDate(now);
  if (state === 'unknown') return now - time > DELIVERY_UNSETTLED_MS;
  return false;
}

/**
 * How long a daemon whose state the observer could not read (`daemon_<name>_unknown`) stays a warning: one freshness
 * window of reports. Unknown means a gap in observation, not a stopped service; a real outage also shows as
 * `cluster_*` or an app's own unavailability. Past this it is critical like any other daemon state.
 */
export const DAEMON_UNKNOWN_GRACE_MS = FRESH_MS;

/**
 * How long a labelled Deployment may stay not ready before it warns: one freshness window, so a rollout or a Pod's
 * restart passes quietly. Any app's workload counts, found by its label alone (no list in Fleet).
 */
export const WORKLOAD_UNREADY_GRACE_MS = FRESH_MS;

/** The apps whose main Deployment (alias = app id) this file judges by process evidence instead of readiness. */
const PROCESS_JUDGED: ReadonlySet<string> = new Set(['newsletter', 'codex-gateway']);

/**
 * The workloads an app's status alerts on: an app Fleet reports for has its own labelled ones (less the main process
 * judged above); Fleet's own status has the rest (other apps', private apps' and unlabelled ones).
 */
function alertedWorkloads(rows: readonly WorkloadObservation[], app: string): WorkloadObservation[] {
  if (app === 'fleet') return rows.filter((item) => item.app === undefined || !STATUS_APPS.includes(item.app));
  return rows.filter((item) => item.app === app && !(PROCESS_JUDGED.has(app) && item.workload_key === app));
}

/** The report codes `workloadSignals` derives per app; Fleet's own pass over the report codes skips them. */
const WORKLOAD_CODES: ReadonlySet<string> = new Set([
  'workload_unready',
  'workload_job_failed',
  'workload_image_pull_failed',
]);

/**
 * `workload_unready` (after the grace, by when the code last appeared anywhere: a second app's workload going unready
 * while one already is warns at once), `workload_job_failed` and `workload_image_pull_failed` (a Pod waiting on its
 * image, after the same grace, so a registry hiccup that the next pull clears passes quietly), each with its count.
 */
function workloadSignals(
  report: Report,
  app: string,
  now: number,
  since: (code: string) => number | null,
): ops.Signal[] {
  const deployments = alertedWorkloads(report.workload_inventory?.workloads ?? [], app);
  const jobs = alertedWorkloads(report.workload_inventory?.jobs ?? [], app);
  const notReady = deployments.filter(unready).length;
  const failed = jobs.filter(failedJob).length;
  const pulls = [...deployments, ...jobs].filter(pullFailed).length;
  const settled = (code: string): boolean => (since(code) ?? -Infinity) <= now - WORKLOAD_UNREADY_GRACE_MS;
  const signals: ops.Signal[] = [];
  if (notReady > 0 && settled('workload_unready'))
    signals.push({ code: 'workload_unready', severity: 'warning', metrics: { count: notReady } });
  if (failed > 0) signals.push({ code: 'workload_job_failed', severity: 'warning', metrics: { count: failed } });
  if (pulls > 0 && settled('workload_image_pull_failed'))
    signals.push({ code: 'workload_image_pull_failed', severity: 'warning', metrics: { count: pulls } });
  return signals;
}

/**
 * `since(code)` is when the current run of a report code began (the newest `changes` row adding it), or null when that
 * is no longer known, which counts as long-standing.
 */
export function statusSnapshot(
  app: string,
  report: Report | null,
  receivedAt: number | null,
  now: number,
  publicHost: string,
  since: (code: string) => number | null = () => null,
): ops.OpsStatus {
  const age = freshness(receivedAt, now);
  const signals: ops.Signal[] = [];
  const add = (code: string, severity: ops.Severity = 'warning', metrics: Record<string, number> = {}): void => {
    signals.push({ code, severity, metrics });
  };
  if (age !== 'fresh') {
    const code = age === 'never_seen' ? 'host_never_seen' : age === 'stale' ? 'host_stale' : 'host_missing';
    add(code, age === 'missing' ? 'critical' : 'warning');
  }
  if (age === 'fresh' && report) {
    if (app === 'codex-gateway') {
      const runtime = workload(report, app);
      const running = runtime?.process_state === 'running';
      // degraded: the gateway serves, but its own calls saw repeated model-auth failures (its /healthz login_state).
      if (running && runtime.health_state === 'degraded') add('codex_login_invalid');
      else if (!running || runtime.health_state !== 'healthy') add('codex_gateway_unavailable', 'critical');
      if (!runtime || !releaseReady(runtime)) add('deployment_pending');
    } else if (app === 'newsletter') {
      const runtime = workload(report, 'newsletter');
      const healthy =
        runtime?.process_state === 'running' &&
        runtime.health_state !== 'unsupported' &&
        runtimeHealthReady(runtime) &&
        report.cluster.state === 'ready' &&
        report.cluster.ready_count === 1 &&
        report.newsletter.state === 'healthy' &&
        report.newsletter.worker_healthy === true;
      if (!healthy) add('newsletter_unavailable', 'critical');
      if (!runtime || !releaseReady(runtime)) add('deployment_pending');
      if (['draining', 'frozen'].includes(report.newsletter.drain_state)) add('newsletter_paused', 'info');
      signals.push(...newsletterOutcomes(report.newsletter, now));
      const config = configState(report.newsletter.config_sync, now);
      add(`newsletter_config_${config}`, config === 'failed' || config === 'stale' ? 'warning' : 'info');
    } else if (app === 'fleet') {
      for (const code of reportCodes(report)) {
        if (code.startsWith('newsletter_')) continue;
        if (WORKLOAD_CODES.has(code)) continue;
        const unobserved =
          /^daemon_.+_unknown$/.test(code) && (since(code) ?? -Infinity) > now - DAEMON_UNKNOWN_GRACE_MS;
        const critical =
          (code.startsWith('daemon_') && !unobserved) ||
          ['cluster_unavailable', 'release_failed', 'release_held'].includes(code);
        const quiet = code === 'release_in_progress' || code === 'workload_inventory_incomplete';
        add(code, critical ? 'critical' : quiet ? 'info' : 'warning');
      }
    }
    signals.push(...workloadSignals(report, app, now, since));
  }
  const counters: Record<string, number> = {};
  if (receivedAt !== null) counters.heartbeat_age_seconds = Math.floor(Math.max(0, now - receivedAt) / 1000);
  if (age === 'fresh' && report) {
    if (app === 'newsletter') {
      Object.assign(counters, configCounters(report.newsletter.config_sync, now));
      for (const [key, count] of Object.entries(report.newsletter.unknown_by_kind ?? {}))
        counters[`unknown_${key}`] = count;
      for (const key of ['queued_count', 'inflight_count', 'unknown_count', 'unknown_revision'] as const) {
        const value = report.newsletter[key];
        if (typeof value === 'number') counters[key] = value;
      }
    } else if (app === 'fleet') {
      if (typeof report.disk_used_percent === 'number') counters.disk_used_percent = report.disk_used_percent;
      if (typeof report.memory_used_percent === 'number') counters.memory_used_percent = report.memory_used_percent;
    }
    // Fleet counts every workload on the server; an app, its own.
    if (report.workload_inventory) {
      const own = (item: WorkloadObservation) => app === 'fleet' || item.app === app;
      const deployments = (report.workload_inventory.workloads ?? []).filter(own);
      const jobs = (report.workload_inventory.jobs ?? []).filter(own);
      counters.workloads = deployments.length + jobs.length;
      counters.workloads_unready = deployments.filter(unready).length;
      counters.jobs_failed = jobs.filter(failedJob).length;
    }
  }
  const rank = (severity: ops.Severity): number => (severity === 'critical' ? 0 : severity === 'warning' ? 1 : 2);
  signals.sort((a, b) => rank(a.severity) - rank(b.severity) || a.code.localeCompare(b.code));
  const modes: { maintenance: boolean } & Record<string, boolean> = { maintenance: false };
  if (app === 'newsletter')
    modes.deployment_paused =
      age === 'fresh' && report !== null && ['draining', 'frozen'].includes(report.newsletter.drain_state);
  return {
    version: 'ops-v1',
    app,
    generated_at: new Date(now).toISOString(),
    // Historical outcomes and configuration checks do not change process availability.
    health: signals.some(
      (item) =>
        item.severity !== 'info' &&
        item.code !== 'newsletter_side_effect_unknown' &&
        !item.code.startsWith('newsletter_config_'),
    )
      ? 'degraded'
      : 'ok',
    modes,
    guard: { level: 'normal', reason: null, until: null, set_at: null, deferred: [] },
    signals,
    counters,
    // The signed report carries no backup observation, so the time stays null rather than a guess
    // (contracts/ops-v1/IMPLEMENTATION.md, "Fleet, Newsletter and Codex gateway").
    last_backup_at: null,
    ui_url: `https://${publicHost}/`,
    capabilities: [],
  };
}
