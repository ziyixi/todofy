/** Pure projection into Home ops-v1. Process health never claims provider success. */
import { writeStatus, type SignalFacts } from '@ziyixi/ops-kit';
import type { NewsletterConfigSync, WorkloadObservation } from '@ziyixi/proto/fleet/telemetry/v1/host_report_wire';
import { Severity } from '@ziyixi/proto/ops/v1/ops_pb';
import type * as ops from '@ziyixi/proto/ops/v1/ops_wire';
import type { JobReport } from '@ziyixi/worker-jobs';
import type { Report } from './report.ts';
import { failedJob, FRESH_MS, freshness, pullFailed, reportCodes, unready } from './report.ts';
import { STATUS_APPS } from './status-apps.ts';
import { releaseReady, runtimeHealthReady, workload } from './runtime.ts';
import { configState } from './limits.ts';

const HOUR_MS = 3_600_000;
/**
 * The daily send (`[[jobs]]` in newsletter/app.toml) starts at 06:00 America/Los_Angeles; its run has a 2 h budget
 * and the hourly invocations after it resume a send that stopped early. By 09:30 there, the documented delivery target,
 * each day has an accepted delivery made that day; before 09:30 the previous day must have one. Calendar dates in
 * the zone keep this exact across DST, where a fixed age since the last delivery (28 h) warned hours late.
 */
export const DELIVERY_ZONE = 'America/Los_Angeles';
export const DELIVERY_DUE_MINUTES = 9 * 60 + 30;
/** A provider outcome still unknown after one run budget plus a margin will not settle by itself. */
export const DELIVERY_UNSETTLED_MS = 2.5 * HOUR_MS;
/** Kinds whose unknown outcome may hide a real email or packet; the rest are bookkeeping. */
const DELIVERY_KINDS = ['delivery', 'packets'] as const;

/** The workload key of the CronJob that starts the daily edition. */
const DAILY_JOB = 'newsletter-daily';

/** The states in which a run ended without an edition. */
const RUN_STOPPED: ReadonlySet<string> = new Set(['blocked', 'failed']);

/**
 * How a run ended, as metric names, since a signal carries numbers only: `run_<reason>` 1 (its state without one) and
 * `step_<error>` with how many of its steps failed. The run's reason is often only the last consequence
 * (`no_publishable_content`); the steps' error is the cause.
 */
function runEnd({ daily_run: run }: Report['newsletter']): Record<string, number> {
  if (run === undefined) return {};
  const step = run.step_error === undefined ? {} : { [`step_${run.step_error}`]: run.failed_steps ?? 1 };
  return { [`run_${run.reason ?? run.state}`]: 1, ...step };
}

/** What the run of the due day says about a late edition; `run_missing` 1 when the schedule started none. */
function dueRun(newsletter: Report['newsletter'], now: number): Record<string, number> {
  const date = newsletter.daily_run?.issue_date;
  const due = dueDeliveryDate(now);
  // An engine that reports no run may be an older one: it says nothing.
  if (date === undefined || date > due) return {};
  return date < due ? { run_missing: 1 } : runEnd(newsletter);
}

/** What stopped the run that the failed daily job was waiting for. */
function stoppedRun(newsletter: Report['newsletter'], failed: readonly WorkloadObservation[]): Record<string, number> {
  const stopped = RUN_STOPPED.has(newsletter.daily_run?.state ?? '');
  return stopped && failed.some((item) => item.workload_key === DAILY_JOB) ? runEnd(newsletter) : {};
}

/**
 * Business outcomes: only what the owner must act on warns. Every unknown record stays visible as info
 * with its counters; interrupted activities and workflow attempts alone never warn. A late edition says whether the
 * day's job failed (`daily_job_failed`): then `workload_job_failed` reports the same failure with its reason. Both
 * carry what the day's run ended with (runEnd).
 */
function newsletterOutcomes({ newsletter, workload_inventory }: Report, now: number): SignalFacts[] {
  const signals: SignalFacts[] = [];
  const state = newsletter.latest_delivery_state;
  const since = newsletter.latest_delivery_time == null ? {} : { since: newsletter.latest_delivery_time };
  if (state === 'provider_accepted')
    signals.push({ code: 'newsletter_delivery_accepted', severity: Severity.INFO, ...since, metrics: {} });
  if (state === 'rejected')
    signals.push({ code: 'newsletter_delivery_rejected', severity: Severity.WARNING, ...since, metrics: {} });
  if (deliveryOverdue(newsletter, now)) {
    const job = workload_inventory?.jobs?.find((item) => item.workload_key === DAILY_JOB);
    const failed = job !== undefined && failedJob(job) ? { daily_job_failed: 1 } : {};
    const metrics = { ...failed, ...dueRun(newsletter, now) };
    signals.push({ code: 'newsletter_delivery_overdue', severity: Severity.WARNING, ...since, metrics });
  }

  const unknownCount = newsletter.unknown_count ?? 0;
  // The revision names the batch, so Home reopens a dismissed reminder only when new records appear.
  const revision = newsletter.unknown_revision == null ? {} : { unknown_revision: newsletter.unknown_revision };
  if (unknownCount > 0)
    signals.push({
      code: 'newsletter_unknown',
      severity: Severity.INFO,
      metrics: { unknown_count: unknownCount, ...revision },
    });
  const byKind = newsletter.unknown_by_kind;
  // A legacy observer does not classify, so every unknown record may be a delivery's.
  const delivery = byKind ? DELIVERY_KINDS.reduce((total, kind) => total + (byKind[kind] ?? 0), 0) : unknownCount;
  if (delivery > 0) {
    signals.push({
      code: 'newsletter_side_effect_unknown',
      severity: Severity.WARNING,
      metrics: { count: delivery, delivery, ...revision },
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

/** ops-v1 allows a signal 12 metrics: what `workload_job_failed` says beside its count, the failed jobs first. */
const NAMED_MAX = 11;
const METRIC_NAME = /^[a-z][a-z0-9_]{0,47}$/;

/**
 * The failed jobs by alias, as `job_<alias>` metrics (hyphens as underscores, the first `max` in alias
 * order), so Home's item says which job failed without a look at the cluster; the count still counts them all. When
 * the observer read why the last run ended, the name says it (`job_<alias>_<last_failure>`, such as
 * `job_sample_backup_oom_killed`) and the value is the exit code; otherwise the value is 1.
 */
function namedJobs(jobs: readonly WorkloadObservation[], max: number): Record<string, number> {
  const named = jobs.flatMap((item): [string, number][] => {
    const name = `job_${item.workload_key.replace(/-/g, '_')}`;
    const why = item.last_failure === undefined ? name : `${name}_${item.last_failure}`;
    if (METRIC_NAME.test(why)) return [[why, item.last_exit_code ?? 1]];
    return METRIC_NAME.test(name) ? [[name, 1]] : [];
  });
  return Object.fromEntries(named.slice(0, max));
}

/**
 * Why the failed jobs failed in their own words, as `reason_<code>` metrics with how many of them ended so: a job on the
 * framework (docs/jobs.md) records a code for its run (`model_unusable`), where the cluster only knows that it exited.
 * The newest run that says something counts; one that succeeded since leaves nothing to say.
 */
function jobReasons(jobs: readonly WorkloadObservation[], max: number): Record<string, number> {
  const counts = new Map<string, number>();
  for (const { job } of jobs) {
    const run = job?.recent_runs?.find(({ state, error }) => state === 'succeeded' || error !== undefined);
    if (run?.error?.reason === undefined) continue;
    const name = `reason_${run.error.reason}`;
    if (METRIC_NAME.test(name)) counts.set(name, (counts.get(name) ?? 0) + 1);
  }
  return Object.fromEntries([...counts].slice(0, max));
}

/**
 * `workload_unready` (after the grace, by when the code last appeared anywhere: a second app's workload going unready
 * while one already is warns at once), `workload_job_failed` and `workload_image_pull_failed` (a Pod waiting on its
 * image, after the same grace, so a registry hiccup that the next pull clears passes quietly), each with its count;
 * `workload_job_failed` also names the failed jobs (namedJobs) and, with room left, their reasons (jobReasons).
 */
function workloadSignals(
  report: Report,
  app: string,
  now: number,
  since: (code: string) => number | null,
): SignalFacts[] {
  const deployments = alertedWorkloads(report.workload_inventory?.workloads ?? [], app);
  const jobs = alertedWorkloads(report.workload_inventory?.jobs ?? [], app);
  const notReady = deployments.filter(unready).length;
  const failedJobs = jobs.filter(failedJob);
  const failed = failedJobs.length;
  const pulls = [...deployments, ...jobs].filter(pullFailed).length;
  const settled = (code: string): boolean => (since(code) ?? -Infinity) <= now - WORKLOAD_UNREADY_GRACE_MS;
  const signals: SignalFacts[] = [];
  if (notReady > 0 && settled('workload_unready'))
    signals.push({ code: 'workload_unready', severity: Severity.WARNING, metrics: { count: notReady } });
  if (failed > 0) {
    const run = app === 'newsletter' ? stoppedRun(report.newsletter, failedJobs) : {};
    const named = { ...namedJobs(failedJobs, NAMED_MAX - Object.keys(run).length), ...run };
    const metrics = { count: failed, ...named, ...jobReasons(failedJobs, NAMED_MAX - Object.keys(named).length) };
    signals.push({ code: 'workload_job_failed', severity: Severity.WARNING, metrics });
  }
  if (pulls > 0 && settled('workload_image_pull_failed'))
    signals.push({ code: 'workload_image_pull_failed', severity: Severity.WARNING, metrics: { count: pulls } });
  return signals;
}

type Add = (code: string, severity?: Severity, metrics?: Record<string, number>) => void;

/** How a status is served: the Worker's public host, and when each report code's current run began. */
export interface StatusView {
  readonly publicHost: string;
  /**
   * When the current run of a report code began (the newest `changes` row adding it), or null when that is no longer
   * known, which counts as long-standing.
   */
  readonly since?: ((code: string) => number | null) | undefined;
  /** The records of its scheduled jobs (job-records.ts). */
  readonly jobs?: readonly JobReport[];
}

export function statusSnapshot(
  app: string,
  report: Report | null,
  receivedAt: number | null,
  now: number,
  view: StatusView,
): ops.OpsStatus {
  const age = freshness(receivedAt, now);
  const fresh = age === 'fresh' ? report : null;
  const signals: SignalFacts[] = [];
  const add: Add = (code, severity = Severity.WARNING, metrics = {}) => {
    signals.push({ code, severity, metrics });
  };
  if (age !== 'fresh') {
    const code = age === 'never_seen' ? 'host_never_seen' : age === 'stale' ? 'host_stale' : 'host_missing';
    add(code, age === 'missing' ? Severity.CRITICAL : Severity.WARNING);
  }
  const since = view.since ?? (() => null);
  if (fresh && app === 'codex-gateway') gatewaySignals(fresh, add);
  else if (fresh && app === 'newsletter') signals.push(...newsletterSignals(fresh, now, add));
  else if (fresh && app === 'fleet') fleetSignals(fresh, { now, since }, add);
  if (fresh) signals.push(...workloadSignals(fresh, app, now, since));
  return writeStatus(
    { app, now, milliseconds: true, host: view.publicHost, capabilities: [], knownModes: { maintenance: false } },
    () => ({
      modes: {
        maintenance: false,
        ...(app === 'newsletter' && {
          deployment_paused: fresh !== null && ['draining', 'frozen'].includes(fresh.newsletter.drain_state),
        }),
      },
      signals,
      degrades,
      counters: countersOf(app, fresh, receivedAt, now),
      // The signed report carries no backup observation, so the time stays null rather than a guess
      // (contracts/ops-v1/IMPLEMENTATION.md, "Fleet, Newsletter and Codex gateway").
      lastBackupAt: null,
      jobs: view.jobs ?? [],
    }),
  );
}

/** Historical outcomes and configuration checks do not change process availability. */
function degrades({ code }: SignalFacts): boolean {
  return code !== 'newsletter_side_effect_unknown' && !code.startsWith('newsletter_config_');
}

function gatewaySignals(report: Report, add: Add): void {
  const runtime = workload(report, 'codex-gateway');
  // A pod may be draining or starting while the gateway still answers the health check.
  // degraded: the gateway serves, but its own calls saw repeated model-auth failures (its /healthz login_state).
  if (runtime?.health_state === 'degraded') add('codex_login_invalid');
  else if (runtime?.health_state !== 'healthy') add('codex_gateway_unavailable', Severity.CRITICAL);
  if (!runtime || !releaseReady(runtime)) add('deployment_pending');
}

/** Adds the newsletter's own signals and returns its outcome signals. */
function newsletterSignals(report: Report, now: number, add: Add): SignalFacts[] {
  const runtime = workload(report, 'newsletter');
  const healthy =
    runtime?.process_state === 'running' &&
    runtime.health_state !== 'unsupported' &&
    runtimeHealthReady(runtime) &&
    report.cluster.state === 'ready' &&
    report.cluster.ready_count === 1 &&
    report.newsletter.state === 'healthy' &&
    report.newsletter.worker_healthy === true;
  if (!healthy) add('newsletter_unavailable', Severity.CRITICAL);
  if (!runtime || !releaseReady(runtime)) add('deployment_pending');
  if (['draining', 'frozen'].includes(report.newsletter.drain_state)) add('newsletter_paused', Severity.INFO);
  const outcomes = newsletterOutcomes(report, now);
  const config = configState(report.newsletter.config_sync, now);
  add(`newsletter_config_${config}`, config === 'failed' || config === 'stale' ? Severity.WARNING : Severity.INFO);
  return outcomes;
}

function fleetSignals(
  report: Report,
  { now, since }: { readonly now: number; readonly since: (code: string) => number | null },
  add: Add,
): void {
  for (const code of reportCodes(report)) {
    if (code.startsWith('newsletter_')) continue;
    if (WORKLOAD_CODES.has(code)) continue;
    const unobserved = /^daemon_.+_unknown$/.test(code) && (since(code) ?? -Infinity) > now - DAEMON_UNKNOWN_GRACE_MS;
    const critical = (code.startsWith('daemon_') && !unobserved) || code === 'cluster_unavailable';
    const quiet = code === 'workload_inventory_incomplete';
    add(code, critical ? Severity.CRITICAL : quiet ? Severity.INFO : Severity.WARNING);
  }
}

function countersOf(app: string, fresh: Report | null, receivedAt: number | null, now: number): Record<string, number> {
  const counters: Record<string, number> = {};
  if (receivedAt !== null) counters.heartbeat_age_seconds = Math.floor(Math.max(0, now - receivedAt) / 1000);
  if (fresh && app === 'newsletter') {
    Object.assign(counters, configCounters(fresh.newsletter.config_sync, now));
    for (const [key, count] of Object.entries(fresh.newsletter.unknown_by_kind ?? {}))
      counters[`unknown_${key}`] = count;
    for (const key of ['queued_count', 'inflight_count', 'unknown_count', 'unknown_revision'] as const) {
      const value = fresh.newsletter[key];
      if (typeof value === 'number') counters[key] = value;
    }
  } else if (fresh && app === 'fleet') {
    if (typeof fresh.disk_used_percent === 'number') counters.disk_used_percent = fresh.disk_used_percent;
    if (typeof fresh.memory_used_percent === 'number') counters.memory_used_percent = fresh.memory_used_percent;
  }
  if (fresh?.workload_inventory) Object.assign(counters, workloadCounters(fresh.workload_inventory, app));
  return counters;
}

/** Fleet counts every workload on the server; an app, its own. */
function workloadCounters(inventory: NonNullable<Report['workload_inventory']>, app: string): Record<string, number> {
  const own = (item: WorkloadObservation) => app === 'fleet' || item.app === app;
  const deployments = (inventory.workloads ?? []).filter(own);
  const jobs = (inventory.jobs ?? []).filter(own);
  return {
    workloads: deployments.length + jobs.length,
    workloads_unready: deployments.filter(unready).length,
    jobs_failed: jobs.filter(failedJob).length,
  };
}

/** Ops carries clocks as numbers; release identities remain in Fleet's authenticated owner view. */
function configCounters(config: NewsletterConfigSync | null | undefined, now: number): Record<string, number> {
  const counters: Record<string, number> = {};
  if (config?.last_attempt_time) {
    const attempt = Date.parse(config.last_attempt_time);
    if (attempt <= now + 120_000) {
      counters.newsletter_config_last_attempt_at = attempt / 1000;
      counters.newsletter_config_attempt_age_seconds = Math.floor(Math.max(0, now - attempt) / 1000);
    }
  }
  if (config?.last_success_time) {
    const success = Date.parse(config.last_success_time);
    if (success <= now + 120_000) counters.newsletter_config_last_success_at = success / 1000;
  }
  return counters;
}
