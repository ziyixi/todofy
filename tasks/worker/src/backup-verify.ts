/**
 * The ops.catalog.v1 operation `backup_verify` (op-runs.ts, docs/backup.md "Verification"): Tasks reads its newest
 * complete backup back from its own bucket and checks every part against the manifest, in this Worker. It creates and
 * deletes nothing, and no content leaves it: the run, the status and the logs carry counts and codes only.
 * The steps themselves (reading the manifest, checking parts, the bounds, Ops' view) are packages/backup-kit's, which
 * Home and Personal MCP run too; this module keeps the run: its state in the jobs object's storage, its Alarm steps and
 * its ledger side.
 *
 * A run fixes the backup it checks when it starts: the backup state's last complete one (`last_key`, the backup
 * latest.json names). The jobs object's Alarm then takes bounded steps a second apart, never while a backup job runs
 * (jobs.ts). Each step reads the manifest again, checks its own sums (each table's rows and bytes are its parts'), and
 * reads up to PARTS_PER_STEP parts, or STEP_BYTES of them (at least one), from where the last step stopped: a part
 * must exist, have the manifest's size and SHA-256, and gunzip to the manifest's number of rows, one line each. A
 * manifest of more than MAX_PARTS parts is not read part by part (`too_many_parts`). A step that R2 failed (or a bug)
 * is tried again VERIFY_RETRY_MS later, and VERIFY_ERRORS in a row end the run with `storage_error`; a part checked
 * before the failure counts. Every part is checked even after a problem, and the problems are counted by code.
 *
 * The run ends `succeeded` (counters `parts`, `rows`, `bytes` and `failed_parts`: 0) when every part matched, or
 * `failed` with the first problem found: `manifest_missing`, `manifest_invalid`, `too_many_parts`, `part_missing`,
 * `sha256_mismatch`, `rows_mismatch`, `storage_error`, or `backup_unconfigured` when a release removed the bucket
 * meanwhile. The last verification stays in the object's storage (`verify`, beside the backup's state, never in a
 * backup) until the next one ends, and Ops reports it (`verifyOps`): when it ended, whether it passed, when the backup
 * it checked completed, and the signal `backup_verify_failed` (warning) with each problem's count while it failed.
 */
import { Severity } from '@ziyixi/proto/ops/v1/ops_pb';
import type { RunOpInput } from '@ziyixi/proto/ops/catalog/v1/op_catalog_pb';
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
import { BACKUP_FORMAT, type BackupState, type BackupStore, type SyncBackupStore } from './backup-runner.ts';
import type { Env } from './env.ts';
import { OPERATION_TABLE, type OpHost, type Progress } from './op-runs.ts';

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

export const VERIFY_KEY = 'verify';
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
/** Keys, counts and codes only: never row content. */
function log(fields: Record<string, unknown>): void {
  console.log(JSON.stringify({ verify: fields }));
}

/** The families of a manifest: its Tasks section's tables. */
const families = (manifest: Record<string, unknown>) => {
  const section = manifest.tasks;
  return typeof section === 'object' && section !== null ? (section as Record<string, unknown>).tables : undefined;
};

/** The parts of a manifest under `prefix`, in order, or the code of what is wrong with it. */
export function manifestParts(text: string, prefix: string): ManifestPart[] | string {
  return kitManifestParts(text, prefix, BACKUP_FORMAT, families);
}

/**
 * Why backup_verify may not start now (a refusal code), or null, in this order: `invalid_argument` (a target or an
 * until), `backup_unconfigured` (no BACKUPS binding), `backup_missing` (no complete backup yet), `daily_cap` (a run
 * already started this UTC day, a failed one included) and `busy` (a backup job or a verification runs).
 */
export function verifyRefusal(
  env: Pick<Env, 'BACKUPS'>,
  request: Pick<RunOpInput, 'target' | 'until'>,
  backup: BackupState | undefined,
  verify: VerifyState | undefined,
  startedToday: number,
): string | null {
  if (request.target !== undefined || request.until !== undefined) return 'invalid_argument';
  if (!env.BACKUPS) return 'backup_unconfigured';
  if (!backup?.last_key || backup.last_backup_at === null) return 'backup_missing';
  if (startedToday >= OPERATION_TABLE.backup_verify.perUtcDay) return 'daily_cap';
  if (backup.job || verify?.job) return 'busy';
  return null;
}

/** The state with the run `runId` checking the last complete backup of `backup`, started at `now`. */
export function startVerify(
  verify: VerifyState | undefined,
  backup: BackupState,
  runId: string,
  now: number,
): VerifyState {
  return {
    last: verify?.last ?? null,
    job: {
      run_id: runId,
      prefix: backup.last_key,
      backup_at: backup.last_backup_at ?? 0,
      started_at: now,
      ...startProgress(),
      next_at: now,
      errors: 0,
      stepped: false,
    },
  };
}

/** Where the run `runId` is: queued until its first step, running until it ended, then how it ended. */
export function verifyProgress(verify: VerifyState | undefined, runId: string): Progress {
  if (verify?.job?.run_id === runId) return { state: verify.job.stepped ? 'running' : 'queued' };
  const last = verify?.last;
  if (last?.run_id !== runId) return { state: 'failed', code: 'run_lost' };
  const counters = { ...last.counters };
  if (last.code === null) return { state: 'succeeded', counters, finishedAt: last.finished_at };
  return { state: 'failed', code: last.code, counters, finishedAt: last.finished_at };
}

/** Whether a verification runs: backup_now waits for it (a manual backup's cleanup could delete the one it checks). */
export function verifying(store: SyncBackupStore): boolean {
  return !!(store.get(VERIFY_KEY) as VerifyState | undefined)?.job;
}

/** backup_verify's side of the run ledger (op-runs.ts) over the object's synchronous storage, in its transaction. */
export function verifyHost(env: Pick<Env, 'BACKUPS'>, store: SyncBackupStore, backupKey: string): OpHost {
  const backup = () => store.get(backupKey) as BackupState | undefined;
  const verify = () => store.get(VERIFY_KEY) as VerifyState | undefined;
  return {
    refusal: (request, startedToday) => verifyRefusal(env, request, backup(), verify(), startedToday),
    start: (request, now) => {
      const state = backup();
      if (!state) throw new Error('backup_missing');
      store.put(VERIFY_KEY, startVerify(verify(), state, request.runId, now));
    },
    progress: (runId) => verifyProgress(verify(), runId),
  };
}

/** Ends the run of `job`: with `code` (a problem that stopped it), or as its parts were found when null. */
function end(state: VerifyState, job: VerifyJob, code: string | null, now: number): void {
  state.last = {
    run_id: job.run_id,
    prefix: job.prefix,
    backup_at: job.backup_at,
    started_at: job.started_at,
    counters: job.counters,
    ...verifyEnd(job, code),
    finished_at: now,
  };
  state.job = null;
  log({ verified: job.prefix, code: state.last.code, parts: job.counters.parts, failed: job.counters.failed_parts });
}

/**
 * Runs the verification's step due at `now`, if any, and answers when the next one is due (Infinity: none). `held`
 * (a backup job runs) takes no step: the backup's own steps keep the Alarm coming.
 */
export async function runVerify(env: Env, store: BackupStore, now: number, held = false): Promise<number> {
  const state = await store.get<VerifyState>(VERIFY_KEY);
  const job = state?.job;
  if (!state || !job) return Infinity;
  if (held) return Infinity;
  const bucket = env.BACKUPS;
  if (!bucket) {
    end(state, job, 'backup_unconfigured', now);
    await store.put(VERIFY_KEY, state);
    return Infinity;
  }
  if (job.next_at > now) return job.next_at;
  job.stepped = true;
  try {
    const parts = await readParts(bucket, job.prefix, BACKUP_FORMAT, families);
    if (typeof parts === 'string') end(state, job, parts, now);
    else if (await verifyStep(bucket, parts, job)) end(state, job, null, now);
    job.errors = 0;
    job.next_at = now + CONTINUE_MS;
  } catch (error) {
    // R2 failed (or a bug): the step runs again from the next part not yet checked.
    job.errors += 1;
    job.next_at = now + VERIFY_RETRY_MS;
    log({ error: error instanceof Error ? error.name : 'unknown', errors: job.errors });
    if (job.errors >= VERIFY_ERRORS) end(state, job, 'storage_error', now);
  }
  await store.put(VERIFY_KEY, state);
  return state.job ? state.job.next_at : Infinity;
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

/** The last verification Ops reports (jobs.ts status); null before one, or without the binding. */
export async function verifyStatus(env: Env, store: BackupStore): Promise<VerifyResult | null> {
  if (!env.BACKUPS) return null;
  return (await store.get<VerifyState>(VERIFY_KEY))?.last ?? null;
}
