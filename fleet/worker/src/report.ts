import { HostReportSchema } from '@ziyixi/proto/fleet/telemetry/v1/host_report_pb';
import { fromWire, toWire } from '@ziyixi/proto/wire-json';
import type { HostReport, WorkloadObservation } from '@ziyixi/proto/fleet/telemetry/v1/host_report_wire';
import { hostConvergeCodes } from './host-converge.ts';
import { validMetrics } from './metrics.ts';
import { releaseReady, validRuntime } from './runtime.ts';

export type Report = HostReport;
export const MAX_REPORT_BYTES = 16_384;
export const REPORT_PATH = '/api/internal/fleet/v1/receipt';
export const REPORT_KEY_ID = 'primary';
export const FRESH_MS = 10 * 60_000;
export const MISSING_MS = 20 * 60_000;
const UNKNOWN_CATEGORIES = [
  'interrupted_activities',
  'packets',
  'workflow_attempts',
  'notion_entities',
  'notion_versions',
  'delivery',
];

function validNewsletter(report: Report['newsletter']): boolean {
  const counts = report.unknown_by_kind;
  if (counts !== undefined || report.unknown_revision != null) {
    if (
      !counts ||
      report.unknown_revision == null ||
      Object.keys(counts).length !== UNKNOWN_CATEGORIES.length ||
      UNKNOWN_CATEGORIES.some((key) => !Object.hasOwn(counts, key)) ||
      Object.values(counts).some((count) => !Number.isInteger(count) || count < 0) ||
      Object.values(counts).reduce((sum, count) => sum + count, 0) !== report.unknown_count
    )
      return false;
  }
  return (report.latest_delivery_state != null) === (report.latest_delivery_time != null);
}

export class ReceiptError extends Error {
  readonly status: number;

  constructor(code: string, status: number) {
    super(code);
    this.status = status;
  }
}

/** Throws when the decoded report breaks a rule its schema cannot state (order, cross-field agreement). */
function checkReportShape(input: unknown, report: Report): void {
  if (!validNewsletter(report.newsletter)) throw new Error('invalid_newsletter_outcomes');
  if (report.metrics && !validMetrics(report.metrics)) throw new Error('invalid_metrics');
  if (report.workload_inventory) {
    // Each list in ascending order, and no alias in both.
    const lists = [report.workload_inventory.workloads ?? [], report.workload_inventory.jobs ?? []];
    const sorted = (keys: string[]) => keys.every((key, index) => index === 0 || key > (keys[index - 1] ?? ''));
    const keys = lists.map((list) => list.map((item) => item.workload_key));
    if (!keys.every(sorted) || new Set(keys.flat()).size !== keys.flat().length) {
      throw new Error('invalid_workload_inventory');
    }
  }
  if (typeof input === 'object' && input !== null && 'configured_daemons' in input) {
    const daemons = report.configured_daemons;
    if (
      !daemons?.k3s ||
      !daemons.ssh ||
      Object.entries(daemons).some(([name, daemon]) => report.daemons[name]?.state !== daemon.state)
    ) {
      throw new Error('invalid_configured_daemons');
    }
  }
}

export function parseReport(text: string, host: string, epoch: string, now: number): Report {
  let report: Report;
  try {
    const input: unknown = JSON.parse(text);
    const decoded = fromWire(HostReportSchema, input, { strict: true });
    report = toWire(HostReportSchema, decoded.message);
    checkReportShape(input, report);
  } catch {
    throw new ReceiptError('invalid_report', 400);
  }
  if (report.host_key !== host || report.epoch !== Number(epoch)) {
    throw new ReceiptError('wrong_host', 403);
  }
  const observed = Date.parse(report.observation_time);
  if (!Number.isFinite(observed) || observed < now - FRESH_MS || observed > now + 120_000) {
    throw new ReceiptError('report_clock', 400);
  }
  if (report.runtime && !validRuntime(report.runtime, host, observed)) {
    throw new ReceiptError('invalid_report', 400);
  }
  return report;
}

export function freshness(received: number | null, now: number): 'never_seen' | 'fresh' | 'stale' | 'missing' {
  if (received === null) return 'never_seen';
  const age = Math.max(0, now - received);
  if (age <= FRESH_MS) return 'fresh';
  if (age <= MISSING_MS) return 'stale';
  return 'missing';
}

export function reportCodes(report: Report): string[] {
  const codes: string[] = [];
  for (const [name, daemon] of Object.entries(report.configured_daemons ?? report.daemons)) {
    if (daemon.state !== 'active') codes.push(`daemon_${name}_${daemon.state}`);
  }
  if (report.cluster.state !== 'ready') codes.push(`cluster_${report.cluster.state}`);
  return [
    ...codes,
    ...newsletterCodes(report),
    ...resourceCodes(report),
    ...runtimeCodes(report),
    ...workloadCodes(report),
    ...hostConvergeCodes(report.host_converge),
  ].sort();
}

function newsletterCodes({ newsletter }: Report): string[] {
  const codes: string[] = [];
  if (newsletter.state !== 'healthy' || newsletter.worker_healthy !== true) codes.push('newsletter_unavailable');
  if (['draining', 'frozen'].includes(newsletter.drain_state)) codes.push('newsletter_paused');
  if ((newsletter.unknown_count ?? 0) > 0) codes.push('newsletter_unknown');
  return codes;
}

function resourceCodes(report: Report): string[] {
  const codes: string[] = [];
  // Any observed filesystem: the observer's own volume (legacy percent) and, from metrics, the root and K3s ones.
  const filesystems = Object.values(report.metrics?.filesystems ?? {});
  if (
    (report.disk_used_percent ?? 0) >= 90 ||
    filesystems.some((fs) => fs.used_bytes >= 0.9 * (fs.used_bytes + fs.available_bytes))
  ) {
    codes.push('disk_high');
  }
  if ((report.memory_used_percent ?? 0) >= 90) codes.push('memory_high');
  // A host component older than the observer image's pin (platform/versions.json) waits for the host's upgrade.
  if ((report.host_components ?? []).some((item) => item.state === 'outdated')) codes.push('host_component_outdated');
  return codes;
}

/** The code of a current release that is not ready; any other phase is one still in progress. */
const PHASE_CODES: Readonly<Record<string, string>> = { held: 'release_held', failed: 'release_failed' };

function runtimeCodes({ runtime }: Report): string[] {
  const codes: string[] = [];
  const workloads = runtime?.workloads ?? [];
  if (!workloads.length || workloads.some((item) => !releaseReady(item))) codes.push('deployment_pending');
  const phase = runtime?.current_release?.phase;
  if (phase && phase !== 'ready') codes.push(PHASE_CODES[phase] ?? 'release_in_progress');
  const plan = runtime?.reconcile_plan;
  if (plan?.state === 'repairable') codes.push('runtime_drift');
  if (plan?.state === 'manual_required' && plan.changes.length > 0) codes.push('runtime_repair_manual');
  if (plan?.state === 'unavailable') codes.push('runtime_comparison_unavailable');
  // The daemon refused its operations settings at startup and serves with that channel off.
  if (runtime?.ops_channel === 'invalid') codes.push('ops_channel_invalid');
  return codes;
}

function workloadCodes(report: Report): string[] {
  const codes: string[] = [];
  const inventory = report.workload_inventory;
  if (unreadyWorkloads(report).length) codes.push('workload_unready');
  if (failedJobs(report).length) codes.push('workload_job_failed');
  if (pullFailedWorkloads(report).length) codes.push('workload_image_pull_failed');
  if (inventory && inventory.state !== 'observed') codes.push('workload_inventory_incomplete');
  return codes;
}

/** A labelled Deployment not serving: degraded, or still starting (Home waits out a rollout, see health.ts). */
export const unready = (item: WorkloadObservation): boolean => item.state === 'degraded' || item.state === 'starting';

/** A labelled CronJob (a row of `jobs`) whose last scheduled run did not succeed. */
export const failedJob = (item: WorkloadObservation): boolean => item.state === 'degraded';

export function unreadyWorkloads(report: Report): WorkloadObservation[] {
  return (report.workload_inventory?.workloads ?? []).filter(unready);
}

export function failedJobs(report: Report): WorkloadObservation[] {
  return (report.workload_inventory?.jobs ?? []).filter(failedJob);
}

/** A labelled Deployment or CronJob with a current Pod waiting on its image. */
export const pullFailed = (item: WorkloadObservation): boolean => item.image_pull_failed === true;

export function pullFailedWorkloads(report: Report): WorkloadObservation[] {
  const inventory = report.workload_inventory;
  return [...(inventory?.workloads ?? []), ...(inventory?.jobs ?? [])].filter(pullFailed);
}
