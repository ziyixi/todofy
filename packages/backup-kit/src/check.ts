/**
 * The run of the operation `backup_verify` (verify.ts's steps): it reads the newest complete backup back from the app's
 * own bucket and checks every part against the manifest. It creates and deletes nothing, and no content leaves it.
 *
 * A run fixes the backup it checks when it starts. The object's Alarm then takes one bounded step a second, never while a
 * backup job runs. A step that R2 failed is tried again VERIFY_RETRY_MS later from the next part not yet checked, and
 * VERIFY_ERRORS in a row end the run with `storage_error`. The run ends `succeeded` when every part matched, or `failed`
 * with the first problem found; `backup_unconfigured` when a release took the bucket away meanwhile.
 *
 * The object's KV holds the run and the last one that ended under `verify`, with the field names the apps always stored,
 * beside the backup's state: no backup holds it and no restore writes it.
 */
import { limitedBucket } from '@ziyixi/worker-kit/dependency';
import { BACKUP_KEY, type BackupStorage, type JobBase, type JobState, type ManifestShape } from './job.ts';
import {
  CONTINUE_MS,
  readParts,
  startProgress,
  verifyEnd,
  VERIFY_ERRORS,
  VERIFY_RETRY_MS,
  verifyStep,
  type VerifyCounters,
} from './verify.ts';

/** The KV key of the run's state. */
export const CHECK_KEY = 'verify';

/** The backup a run checks, fixed when it starts. */
interface Checked {
  run_id: string;
  prefix: string;
  /** When that backup completed (ms). */
  backup_at: number;
  started_at: number;
  counters: VerifyCounters;
  /** Problems found, by code. */
  failures: Record<string, number>;
  /** The first problem found; null while none. */
  code: string | null;
}
interface CheckRun extends Checked {
  next_at: number;
  errors: number;
  /** The manifest's next part to check. */
  offset: number;
  /** Whether a step ran: the run reads queued until then. */
  stepped: boolean;
}
export interface CheckResult extends Checked {
  finished_at: number;
}
export interface CheckState {
  job: CheckRun | null;
  /** The newest run that ended. */
  last: CheckResult | null;
}
/** How a run ended, for the run ledger: counters `parts`, `rows`, `bytes` and `failed_parts`. */
export interface CheckEnd {
  runId: string;
  succeeded: boolean;
  code: string | null;
  counters: Record<string, number>;
  countsOnFailure: true;
}

type Kv = Pick<BackupStorage, 'kv'>;
const stateOf = ({ kv }: Kv) => kv.get<CheckState>(CHECK_KEY);
const backupOf = ({ kv }: Kv) => kv.get<JobState<JobBase>>(BACKUP_KEY);

/** Keys, counts and codes only: never row content. */
function log(fields: Record<string, unknown>): void {
  console.log(JSON.stringify({ verify: fields }));
}

/** Whether a run goes on: a manual backup waits for it, since its cleanup could delete the backup it checks. */
export const checking = (storage: Kv): boolean => !!stateOf(storage)?.job;

/** When the newest run started, for an app that counts its runs itself; null before one. */
export const checkStarted = (storage: Kv): number | null => {
  const state = stateOf(storage);
  return state?.job?.started_at ?? state?.last?.started_at ?? null;
};

/** The last run that ended, or null before one. */
export const lastCheck = (storage: Kv): CheckResult | null => stateOf(storage)?.last ?? null;

/** Where the run `runId` is while it goes on: queued until its first step, then running; null once it does not. */
export function checkProgress(storage: Kv, runId: string): 'queued' | 'running' | null {
  const run = stateOf(storage)?.job;
  if (run?.run_id !== runId) return null;
  return run.stepped ? 'running' : 'queued';
}

/** Starts the run `runId` on the last complete backup, which its caller found in the same synchronous transaction. */
export function startCheck(storage: Kv, runId: string, now: number): void {
  const backup = backupOf(storage);
  if (!backup?.last_key || backup.last_backup_at === null) throw new Error('backup_missing');
  storage.kv.put(CHECK_KEY, {
    last: lastCheck(storage),
    job: {
      run_id: runId,
      prefix: backup.last_key,
      backup_at: backup.last_backup_at,
      started_at: now,
      ...startProgress(),
      next_at: now,
      errors: 0,
      stepped: false,
    },
  } satisfies CheckState);
}

/** When the run's next step is due: Infinity without one, and while a backup job holds it. */
export function checkDue(storage: Kv, bucket: R2Bucket | undefined): number {
  if (bucket && backupOf(storage)?.job) return Infinity;
  return stateOf(storage)?.job?.next_at ?? Infinity;
}

/** Ends `run`: with `code` (a problem that stopped it), or as its parts were found when null. */
function end(state: CheckState, run: CheckRun, code: string | null, now: number): CheckEnd {
  const { run_id, prefix, backup_at, started_at, counters } = run;
  const last = { run_id, prefix, backup_at, started_at, counters, ...verifyEnd(run, code), finished_at: now };
  state.last = last;
  state.job = null;
  log({ verified: prefix, code: last.code, parts: counters.parts, failed: counters.failed_parts });
  return {
    runId: run_id,
    succeeded: last.code === null,
    code: last.code,
    counters: { ...counters },
    countsOnFailure: true,
  };
}

/** Runs the step due at `now`, if any; `ended` records a run's end in the transaction that stores it. */
export async function runCheck(
  storage: BackupStorage,
  bucket: R2Bucket | undefined,
  shape: ManifestShape,
  now: number,
  ended: (end: CheckEnd) => void,
): Promise<void> {
  if (checkDue(storage, bucket) > now) return;
  const state = stateOf(storage);
  const run = state?.job;
  if (!state || !run) return;
  let result: CheckEnd | null = null;
  if (!bucket) result = end(state, run, 'backup_unconfigured', now);
  else {
    run.stepped = true;
    try {
      const limited = limitedBucket(bucket);
      const parts = await readParts(limited, run.prefix, shape.format, shape.families);
      if (typeof parts === 'string') result = end(state, run, parts, now);
      else if (await verifyStep(limited, parts, run)) result = end(state, run, null, now);
      run.errors = 0;
      run.next_at = now + CONTINUE_MS;
    } catch (error) {
      run.errors += 1;
      run.next_at = now + VERIFY_RETRY_MS;
      log({ error: error instanceof Error ? error.name : 'unknown', errors: run.errors });
      if (run.errors >= VERIFY_ERRORS) result = end(state, run, 'storage_error', now);
    }
  }
  storage.transactionSync(() => {
    storage.kv.put(CHECK_KEY, state);
    if (result) ended(result);
  });
}
