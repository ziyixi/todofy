/**
 * The day's check of the website's content (app.toml `[[jobs]]`, docs/jobs.md). GitHub's runs and receipts are its
 * record, so the relay keeps none: an hourly look reads them, and asks for a run only when the day's check is owed.
 */
import type { WebsiteSyncRequestResult } from '@ziyixi/proto/website/sync/v1/sync_wire';
import { jobReport, newestSlot, nextSlot, REPORTED_SLOTS, type Job, type Slot } from '@ziyixi/worker-jobs';
import type { Env } from './env.ts';
import { ACTIVE_STATUSES, listRuns, STATUS_RUN_PAGE, WAIT_MS, type RunSummary } from './github.ts';
import { receipts, type Receipt } from './receipts.ts';
import { requestSync } from './request.ts';

// prettier-ignore
const JOBS = {
  // BEGIN service-catalog jobs
  'website-sync': { id: 'website-sync', schedule: '17 10 * * *', timeZone: 'Etc/UTC', catchUp: 'latest', timeoutMinutes: 15, giveUpHours: 22 },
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

// A run can leave a receipt before publishing fails. A run outside the page is still unknown.
function successfulCheck(runs: readonly RunSummary[], check: Receipt): boolean {
  return runs.every((run) => run.id !== check.runId || run.conclusion === 'success');
}

/** What GitHub's record says of the check that was due last. A run a code push started counts like any other. */
export function dailyState(runs: readonly RunSummary[], checks: readonly Receipt[], now: number): DailyState {
  const slot = newestSlot(JOB, now) ?? now;
  const since = runs.filter((run) => Date.parse(run.createdAt) >= slot);
  if (checks.some((check) => Date.parse(check.checkedAt ?? '') >= slot && successfulCheck(runs, check))) return 'done';
  if (since.some((run) => ACTIVE_STATUSES.has(run.status))) return 'under_way';
  return since.length >= TRIES || now >= slot + JOB.giveUpHours * HOUR_MS ? 'given_up' : 'owed';
}

const SLOT_STATE = {
  done: 'done',
  under_way: 'running',
  given_up: 'missed',
  owed: 'owed',
} as const satisfies Record<DailyState, Slot['state']>;

/** One day's check from the runs and receipts before the next was due. */
function daySlot(runs: readonly RunSummary[], checks: readonly Receipt[], at: number, now: number): Slot {
  const end = nextSlot(JOB, at) ?? Infinity;
  const until = (time: string | null) => Date.parse(time ?? '') < end;
  const [ranBy, checkedBy] = [runs.filter((run) => until(run.createdAt)), checks.filter((c) => until(c.checkedAt))];
  const state = SLOT_STATE[dailyState(ranBy, checkedBy, Math.min(now, end - 1))];
  const checked = checkedBy
    .filter((check) => successfulCheck(ranBy, check))
    .map((check) => Date.parse(check.checkedAt ?? ''))
    .filter((time) => time >= at);
  const done = state === 'done' ? Math.min(...checked) : Infinity;
  // A run after the day's check is a code push or a change of the content, not a try at this job.
  const tried = ranBy.map((run) => Date.parse(run.createdAt)).filter((time) => time >= at && time < done);
  return {
    at,
    state,
    code: state === 'missed' ? (tried.length > 0 ? 'sync_check_failed' : 'job_too_late') : '',
    tries: tried.length,
    next: at,
    started: tried.length > 0 ? Math.min(...tried) : 0,
    tried: Math.max(0, ...tried),
    ended: state === 'done' ? done : state === 'missed' ? Math.min(now, end) : 0,
    counts: {},
  };
}

/** The time since which `runs` holds every run: a page that is not full holds them all. */
function wholeSince(runs: readonly RunSummary[]): number {
  return runs.length < STATUS_RUN_PAGE ? -Infinity : Math.min(...runs.map((run) => Date.parse(run.createdAt)));
}

/**
 * The job's record for Home, as far back as GitHub's receipts go. When the runs of a past day have left the page, only a
 * receipt with nothing to publish still says how that day went: a changed content may have failed after its check.
 */
export function dailyReport(runs: readonly RunSummary[], checks: readonly Receipt[], now: number) {
  const timeOf = (check: Receipt) => Date.parse(check.checkedAt ?? '');
  const oldest = Math.min(...checks.map(timeOf).filter(Number.isFinite));
  const newest = newestSlot(JOB, now);
  const since = wholeSince(runs);
  const settled = (at: number, end: number) =>
    checks.some((check) => check.decision === 'unchanged' && timeOf(check) >= at && timeOf(check) < end);
  const slots: Slot[] = [];
  let [at, end] = [newest, Infinity];
  for (let day = 0; day < REPORTED_SLOTS && at !== null && at >= oldest; day += 1) {
    if (at === newest || at >= since || settled(at, end)) slots.unshift(daySlot(runs, checks, at, now));
    [at, end] = [newestSlot(JOB, at - 1), at];
  }
  return jobReport(JOB, slots, now);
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
