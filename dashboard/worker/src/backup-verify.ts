/**
 * Home's own operation `backup_verify` (docs/backup.md "Verification") for its operation queue, which keeps the runs
 * (op-queue.ts HOME_OPERATIONS): a start that only records the run, and what a later read finds of it. The check itself
 * is @ziyixi/backup-kit's (check.ts), as in every app: HomeState's newest complete backup read back from its own bucket,
 * every part against the manifest, one bounded step per Alarm of the backup's host (backup.ts), with counts and codes only.
 */
import { checking, checkProgress, checkStarted, lastCheck, startCheck } from '@ziyixi/backup-kit/host';
import { backupVerifyFactsRefusal } from '@ziyixi/ops-kit';
import { backupJob, type BackupStorage } from './backup.ts';

/**
 * The operation as Home's own operations table holds it (op-queue.ts HOME_OPERATIONS; dashboard/app.toml declares it):
 * T1, idempotent (it changes nothing), no target or until, once a UTC day, any caller.
 */
export const BACKUP_VERIFY_OPERATION = {
  tier: 'T1',
  undo: 'idempotent',
  until_max_hours: null,
  target: null,
  per_utc_day: 1,
  via: null,
} as const;

/** A run as Home's operation queue reads it: running until it ended, refused (never started) or lost. */
export interface VerifyOutcome {
  readonly state: 'running' | 'succeeded' | 'failed' | 'refused' | 'lost';
  readonly code: string | null;
  readonly counters: Readonly<Record<string, number>>;
  readonly started_at: number | null;
  readonly finished_at: number | null;
}

const refusalOf = backupVerifyFactsRefusal(BACKUP_VERIFY_OPERATION.per_utc_day);
const utcDay = (time: number) => new Date(time).toISOString().slice(0, 10);

/**
 * Starts the run `runId` checking the last complete backup at `now`, or refuses it (never started) as every app does:
 * `backup_unconfigured`, `backup_missing`, `daily_cap`, or `busy` (a backup job, a restore (`restoring`) or a
 * verification runs). The same run id answers its run again. The caller arms the Alarm for a started run.
 */
export function startBackupVerify(
  storage: BackupStorage,
  bucket: R2Bucket | undefined,
  runId: string,
  now: number,
  restoring = false,
): VerifyOutcome {
  const known = backupVerifyOutcome(storage, runId);
  if (known.state !== 'lost') return known;
  const { configured, lastComplete, active } = backupJob.manualFacts(storage, bucket);
  const facts = { configured, lastComplete, active: active || restoring || checking(storage) };
  const started = checkStarted(storage);
  const code = refusalOf({}, facts, started !== null && utcDay(started) === utcDay(now) ? 1 : 0, now);
  if (code !== null) return { state: 'refused', code, counters: {}, started_at: now, finished_at: now };
  startCheck(storage, runId, now);
  return backupVerifyOutcome(storage, runId);
}

/** The run `runId` now: running, how it ended, or lost (neither the current run nor the newest that ended). */
export function backupVerifyOutcome(storage: BackupStorage, runId: string): VerifyOutcome {
  if (checkProgress(storage, runId) !== null)
    return { state: 'running', code: null, counters: {}, started_at: checkStarted(storage), finished_at: null };
  const last = lastCheck(storage);
  if (last?.run_id !== runId)
    return { state: 'lost', code: 'run_lost', counters: {}, started_at: null, finished_at: null };
  return {
    state: last.code === null ? 'succeeded' : 'failed',
    code: last.code,
    counters: { ...last.counters },
    started_at: last.started_at,
    finished_at: last.finished_at,
  };
}
