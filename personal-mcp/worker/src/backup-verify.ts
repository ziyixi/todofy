/**
 * The ops.catalog.v1 operation `backup_verify` (op-runs.ts, docs/backup.md "Verification"): the SubscriptionStore reads
 * its newest complete backup back from its own bucket and checks every part against the manifest, in this Worker. It
 * creates and deletes nothing, and no content leaves it: the run, the status and the logs carry counts and codes only.
 * The steps themselves (reading the manifest, checking parts, the bounds, Ops' view) are packages/backup-kit's, which
 * Home and Tasks run too; this module keeps the run: its state in the store's KV, its Alarm steps and its ledger end.
 *
 * A run fixes the backup it checks when it starts: the backup state's last complete one (`last_key`, the backup
 * latest.json names). The store's Alarm then takes bounded steps a second apart, never while a backup job runs
 * (store.ts). Each step reads the manifest again, checks its own sums (each table's and the KV family's rows and bytes
 * are its parts'), and reads up to PARTS_PER_STEP parts, or STEP_BYTES of them (at least one), from where the last step
 * stopped: a part must exist, have the manifest's size and SHA-256, and gunzip to the manifest's number of rows, one
 * line each. A manifest of more than MAX_PARTS parts is not read part by part (`too_many_parts`). A step that R2 failed
 * (or a bug) is tried again VERIFY_RETRY_MS later, and VERIFY_ERRORS in a row end the run with `storage_error`; a part
 * checked before the failure counts. Every part is checked even after a problem, and the problems are counted by code.
 *
 * The run ends `succeeded` (counters `parts`, `rows`, `bytes` and `failed_parts`: 0) when every part matched, or
 * `failed` with the first problem found: `manifest_missing`, `manifest_invalid`, `too_many_parts`, `part_missing`,
 * `sha256_mismatch`, `rows_mismatch`, `storage_error`, or `backup_unconfigured` when a release removed the bucket
 * meanwhile; the end goes into the run ledger in the transaction that stores it. The last verification stays in the
 * store's KV (`verify`, one of backup.ts's STATE_KEYS, so no backup holds it and no restore writes it) until the next
 * one ends, and Ops reports it (`verifyOps`): when it ended, whether it passed, when the backup it checked completed,
 * and the signal `backup_verify_failed` (warning) with each problem's count while it failed.
 */
import { Severity } from '@ziyixi/proto/ops/v1/ops_pb';
import {
  CONTINUE_MS,
  manifestParts as kitManifestParts,
  readParts,
  startProgress,
  verifyEnd,
  verifyOps as kitVerifyOps,
  VERIFY_ERRORS,
  VERIFY_RETRY_MS,
  verifyStep,
  type CheckedPart,
  type VerifyCounters,
} from '@ziyixi/backup-kit';
import { BACKUP_FORMAT, BACKUP_KEY, VERIFY_KEY, type BackupState, type BackupStorage } from './backup.ts';

export {
  checkPart,
  CONTINUE_MS,
  MAX_MANIFEST_BYTES,
  MAX_PARTS,
  PARTS_PER_STEP,
  STEP_BYTES,
  VERIFY_ERRORS,
  VERIFY_RETRY_MS,
  type VerifyCounters,
} from '@ziyixi/backup-kit';
export type ManifestPart = CheckedPart;

/** The backup a run checks, fixed when it starts. */
interface Checked {
  run_id: string;
  prefix: string;
  /** When that backup completed (ms): the status's last_backup_at when the run started. */
  backup_at: number;
  started_at: number;
  counters: VerifyCounters;
  /** Problems found, by code. */
  failures: Record<string, number>;
  /** The first problem found; null while none. */
  code: string | null;
}
interface VerifyJob extends Checked {
  next_at: number;
  errors: number;
  /** The manifest's next part to check. */
  offset: number;
  /** Whether a step ran: the run reads queued until then. */
  stepped: boolean;
}
export interface VerifyResult extends Checked {
  finished_at: number;
}
export interface VerifyState {
  job: VerifyJob | null;
  /** The newest verification that ended. */
  last: VerifyResult | null;
}
/** How a run ended, for the ledger (op-runs.ts `RunEnd`): counters `parts`, `rows`, `bytes` and `failed_parts`. */
export interface VerifyEnd {
  runId: string;
  succeeded: boolean;
  code: string | null;
  counters: Record<string, number>;
  countsOnFailure: true;
}

/** Keys, counts and codes only: never row content. */
function log(fields: Record<string, unknown>): void {
  console.log(JSON.stringify({ verify: fields }));
}

/** The families of a manifest: its tables, then its KV keys. */
const families = (manifest: Record<string, unknown>) =>
  Array.isArray(manifest.tables) ? [...(manifest.tables as unknown[]), manifest.kv] : undefined;

/** The parts of a manifest under `prefix`, its tables' then its KV family's, or the code of what is wrong with it. */
export function manifestParts(text: string, prefix: string): ManifestPart[] | string {
  return kitManifestParts(text, prefix, BACKUP_FORMAT, families);
}

/** What backup_verify decides by, read at the moment of the decision (`verifyFacts`). */
export interface VerifyFacts {
  /** The BACKUPS bucket is bound. */
  readonly configured: boolean;
  /** The last complete backup, or null before one. */
  readonly backup: Pick<BackupState, 'last_key' | 'last_backup_at'> | null;
  /** A backup job or a verification runs. */
  readonly active: boolean;
}

export function verifyFacts(storage: BackupStorage, bucket: R2Bucket | undefined): VerifyFacts {
  const backup = storage.kv.get<BackupState>(BACKUP_KEY);
  const complete = backup?.last_key && backup.last_backup_at !== null ? backup : null;
  return { configured: bucket !== undefined, backup: complete, active: !!backup?.job || verifying(storage) };
}

/** Whether a verification runs: backup_now waits for it (a manual backup's cleanup could delete the one it checks). */
export function verifying(storage: BackupStorage): boolean {
  return !!storage.kv.get<VerifyState>(VERIFY_KEY)?.job;
}

/**
 * Starts the run `runId` checking the last complete backup at `now`. Its caller (op-runs.ts) found it may start in the
 * same synchronous transaction, and arms the Alarm.
 */
export function startVerify(storage: BackupStorage, runId: string, now: number): void {
  const backup = storage.kv.get<BackupState>(BACKUP_KEY);
  if (!backup?.last_key || backup.last_backup_at === null) throw new Error('backup_missing');
  const state = storage.kv.get<VerifyState>(VERIFY_KEY);
  storage.kv.put(VERIFY_KEY, {
    last: state?.last ?? null,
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
  } satisfies VerifyState);
}

/** The run `runId` while it is the current one: queued until its first step, then running; null once it is not. */
export function verifyProgress(storage: BackupStorage, runId: string): 'queued' | 'running' | null {
  const job = storage.kv.get<VerifyState>(VERIFY_KEY)?.job;
  if (job?.run_id !== runId) return null;
  return job.stepped ? 'running' : 'queued';
}

/** Ends the run of `job`: with `code` (a problem that stopped it), or as its parts were found when null. */
function end(state: VerifyState, job: VerifyJob, code: string | null, now: number): VerifyEnd {
  const last: VerifyResult = {
    run_id: job.run_id,
    prefix: job.prefix,
    backup_at: job.backup_at,
    started_at: job.started_at,
    counters: job.counters,
    ...verifyEnd(job, code),
    finished_at: now,
  };
  state.last = last;
  state.job = null;
  log({ verified: job.prefix, code: last.code, parts: job.counters.parts, failed: job.counters.failed_parts });
  return {
    runId: job.run_id,
    succeeded: last.code === null,
    code: last.code,
    counters: { ...job.counters },
    countsOnFailure: true,
  };
}

/**
 * Runs the verification's step due at `now`, if any; `ended` records a run's end in the transaction that stores it.
 * `held` (a backup job runs) takes no step: the backup's own steps keep the Alarm coming. The caller arms the Alarm for
 * verifyDue().
 */
export async function runVerify(
  storage: BackupStorage,
  bucket: R2Bucket | undefined,
  now: number,
  held = false,
  ended?: (end: VerifyEnd) => void,
): Promise<void> {
  const state = storage.kv.get<VerifyState>(VERIFY_KEY);
  const job = state?.job;
  if (!state || !job || held || (bucket && job.next_at > now)) return;
  let result: VerifyEnd | null = null;
  if (!bucket) result = end(state, job, 'backup_unconfigured', now);
  else {
    job.stepped = true;
    try {
      const parts = await readParts(bucket, job.prefix, BACKUP_FORMAT, families);
      if (typeof parts === 'string') result = end(state, job, parts, now);
      else if (await verifyStep(bucket, parts, job)) result = end(state, job, null, now);
      job.errors = 0;
      job.next_at = now + CONTINUE_MS;
    } catch (error) {
      // R2 failed (or a bug): the step runs again from the next part not yet checked.
      job.errors += 1;
      job.next_at = now + VERIFY_RETRY_MS;
      log({ error: error instanceof Error ? error.name : 'unknown', errors: job.errors });
      if (job.errors >= VERIFY_ERRORS) result = end(state, job, 'storage_error', now);
    }
  }
  storage.transactionSync(() => {
    storage.kv.put(VERIFY_KEY, state);
    if (result) ended?.(result);
  });
}

/**
 * When the verification's next step is due: Infinity without one, and while a backup job holds it (runVerify `held`),
 * so that the backup's own steps arm the Alarm. Without the bucket a run is due, to end `backup_unconfigured`.
 */
export function verifyDue(storage: BackupStorage, bucket: R2Bucket | undefined): number {
  if (bucket && storage.kv.get<BackupState>(BACKUP_KEY)?.job) return Infinity;
  return storage.kv.get<VerifyState>(VERIFY_KEY)?.job?.next_at ?? Infinity;
}

/** The last verification status and Ops report: null before one ends, or without the binding. */
export function lastVerify(storage: BackupStorage, bucket: R2Bucket | undefined): VerifyResult | null {
  return bucket ? (storage.kv.get<VerifyState>(VERIFY_KEY)?.last ?? null) : null;
}

/**
 * Ops' view of the last verification (ops.ts): the counters backup_verify_at_ms (when it ended), backup_verify_ok (1
 * passed, 0 failed) and backup_verify_backup_at_ms (when the backup it checked completed, as last_backup_at reported it
 * then), and while it failed the signal backup_verify_failed (warning) with each problem's count by its code. Nothing
 * before the first verification ends, or without the binding.
 */
export function verifyOps(last: VerifyResult | null) {
  return kitVerifyOps(last, Severity.WARNING);
}
