/**
 * What the Worker and the UI (../../web) hold the same way: the state of Newsletter's settings on the server, and the
 * bounds of the job runs.
 */
import type { NewsletterConfigSync } from '@ziyixi/proto/fleet/telemetry/v1/host_report_wire';

/** Days the grid of the jobs shows. */
export const GRID_DAYS = 14;
/** Runs one read returns of a job: those days fit for a job that starts every half hour, the most often a job does. */
export const RUNS_READ_MAX = 700;
/** The observer's own job: every report is a run of it, so its runs are not recorded. */
export const OBSERVER_JOB = 'platform-observer';

export type ConfigState = 'current' | 'failed' | 'unobserved';

/** Reflect the active bundle the engine reports from ConfigMap/settings-newsletter (or fallback error). */
export function configState(config: NewsletterConfigSync | null | undefined, now: number): ConfigState {
  if (config?.error) return 'failed';
  if (!config?.active_revision || !config.active_digest) return 'unobserved';
  if (config.last_attempt_time) {
    const attempt = Date.parse(config.last_attempt_time);
    if (attempt > now + 120_000) return 'unobserved';
  }
  return 'current';
}
