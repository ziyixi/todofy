/**
 * The day's check of the website's content (app.toml `[[jobs]]`, docs/jobs.md). GitHub's runs and receipts are its
 * record, so the relay keeps none: an hourly look reads them, and asks for a run only when the day's check is owed.
 */
import type { WebsiteSyncRequestResult } from '@ziyixi/proto/website/sync/v1/sync_wire';
import { newestSlot, nextSlot, type Job } from '@ziyixi/worker-jobs';
import type { Env } from './env.ts';
import { ACTIVE_STATUSES, listRuns, STATUS_RUN_PAGE, WAIT_MS, type RunSummary } from './github.ts';
import { receipts, type Receipt } from './receipts.ts';
import { requestSync } from './request.ts';

// prettier-ignore
const JOBS = {
  // BEGIN service-catalog jobs
  'website-sync': { id: 'website-sync', schedule: '17 10 * * *', timeZone: 'Etc/UTC', catchUp: 'latest', timeoutMinutes: 1, giveUpHours: 22 },
  // END service-catalog jobs
} as const satisfies Readonly<Record<string, Job>>;
const JOB = JOBS['website-sync'];
const HOUR_MS = 3_600_000;
/** Runs that may end without a check on one day before the next day is waited for. */
const TRIES = 3;

export type DailyState = 'done' | 'under_way' | 'given_up' | 'owed';
export interface DailyLook {
  readonly state: DailyState | 'unreadable' | WebsiteSyncRequestResult['state'];
  readonly run_id: string | null;
  readonly error_code: string | null;
}

/** What GitHub's record says of the check that was due last. A run a code push started counts like any other. */
export function dailyState(runs: readonly RunSummary[], checks: readonly Receipt[], now: number): DailyState {
  const slot = newestSlot(JOB, now) ?? now;
  const since = runs.filter((run) => Date.parse(run.createdAt) >= slot);
  if (since.some((run) => ACTIVE_STATUSES.has(run.status))) return 'under_way';
  const green = (id: number) => runs.every((run) => run.id !== id || run.conclusion === 'success');
  if (checks.some((check) => Date.parse(check.checkedAt ?? '') >= slot && green(check.runId))) return 'done';
  return since.length >= TRIES || now >= slot + JOB.giveUpHours * HOUR_MS ? 'given_up' : 'owed';
}

/** One hourly look. While GitHub cannot be read nothing is asked for: the next look decides. */
export async function lookDaily(env: Env, now: number): Promise<DailyLook> {
  const plain = (state: DailyLook['state'], code: string | null = null) => ({ state, run_id: null, error_code: code });
  if (!env.GITHUB_DISPATCH_TOKEN) return plain('failed', 'not_configured');
  let state: DailyState;
  try {
    const signal = AbortSignal.timeout(WAIT_MS);
    const [runs, checks] = await Promise.all([listRuns(env, STATUS_RUN_PAGE, signal), receipts(env, signal)]);
    state = dailyState(runs, checks, now);
  } catch {
    return plain('unreadable', 'github_unavailable');
  }
  if (state !== 'owed') return plain(state);
  const asked = await requestSync(env, { request_id: crypto.randomUUID() }, 'cron');
  return { state: asked.state, run_id: asked.run_id ?? null, error_code: asked.error_code ?? null };
}

/** When the next day's check is due, for Home. */
export function nextCheck(now: Date): string {
  return new Date(nextSlot(JOB, now.getTime()) ?? now).toISOString();
}
