/**
 * Home's own operation `backup_verify` (docs/backup.md "Verification"): HomeState reads its newest complete backup back
 * from its own bucket and checks every part against the manifest, in this Worker. It creates and deletes nothing, and no
 * content leaves it: its outcome and conditions carry counts and codes only. Personal MCP's
 * (personal-mcp/worker/src/backup-verify.ts) does the same over the same format, copied because apps never import each
 * other.
 *
 * Home's operation queue runs it as one of Home's own operations (op-queue.ts HOME_OPERATIONS, docs/design.md §15):
 * its start is `startBackupVerify`, its later reads `backupVerifyOutcome`. A run fixes the backup it checks when it
 * starts: the backup state's last complete one (`last_key`, the backup latest.json names). HomeState's Alarm then takes
 * bounded steps a second apart, in place of the queue's step and never while a backup job or a restore runs (state.ts).
 * Each step reads the manifest again, checks its own sums (each table's rows and bytes are its parts'), and reads up to
 * PARTS_PER_STEP parts, or STEP_BYTES of them (at least one), from where the last step stopped: a part must exist, have
 * the manifest's size and SHA-256, and gunzip to the manifest's number of rows, one line each. A manifest of more than
 * MAX_PARTS parts is not read part by part (`too_many_parts`). A step that R2 failed (or a bug) is tried again
 * VERIFY_RETRY_MS later, and VERIFY_ERRORS in a row end the run with `storage_error`; a part checked before the failure
 * counts. Every part is checked even after a problem, and the problems are counted by code.
 *
 * The run ends `succeeded` (counters `parts`, `rows`, `bytes` and `failed_parts`: 0) when every part matched, or `failed`
 * with the first problem found and the same counters: `manifest_missing`, `manifest_invalid`, `too_many_parts`,
 * `part_missing`, `sha256_mismatch`, `rows_mismatch`, `storage_error`, or `backup_unconfigured` when a release removed
 * the bucket meanwhile. The last verification stays in HomeState's KV (`verify`; the backup holds SQL tables only) until
 * the next one ends; while it failed, Home's own condition `backup_verify_failed` (warning) counts each problem by its
 * code (backup.ts backupConditions).
 */
import { BACKUP_FORMAT, BACKUP_KEY, MANIFEST, sha256Hex, VERIFY_KEY, type BackupState, type BackupStorage } from './backup.ts';

/** A manifest of more parts than this is not checked part by part. */
export const MAX_PARTS = 10_000;
/** Parts a step reads at most, and their bytes (by the manifest; a step reads at least one part). */
export const PARTS_PER_STEP = 20;
export const STEP_BYTES = 16 << 20;
/** A manifest larger than this is not read: 10,000 parts take about 2 MiB. */
export const MAX_MANIFEST_BYTES = 8 << 20;
/** While a run checks, the next step comes this soon; after a failed step, VERIFY_RETRY_MS. */
export const CONTINUE_MS = 1000;
export const VERIFY_RETRY_MS = 60_000;
export const VERIFY_ERRORS = 3;
/**
 * The operation as Home's own operations table holds it (op-queue.ts HOME_OPERATIONS; dashboard/app.toml declares it):
 * T1, idempotent (it changes nothing), no target or until, once a UTC day, any caller.
 */
export const BACKUP_VERIFY_OPERATION = {
  tier: 'T1', undo: 'idempotent', until_max_hours: null, target: null, per_utc_day: 1, via: null,
} as const;

export interface VerifyCounters {
  parts: number;
  rows: number;
  bytes: number;
  failed_parts: number;
}
/** The backup a run checks, fixed when it starts. */
interface Checked {
  run_id: string;
  prefix: string;
  /** When that backup completed (ms): the backup state's last_backup_at when the run started. */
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
}
export interface VerifyResult extends Checked {
  finished_at: number;
}
export interface VerifyState {
  job: VerifyJob | null;
  /** The newest verification that ended. */
  last: VerifyResult | null;
  /** The UTC day (`2026-11-28`) the newest run started on: one a day. */
  started_on: string | null;
}
export interface ManifestPart {
  key: string;
  rows: number;
  bytes: number;
  sha256: string;
}
/** A run as Home's operation queue reads it: running until it ended, refused (never started) or lost. */
export interface VerifyOutcome {
  readonly state: 'running' | 'succeeded' | 'failed' | 'refused' | 'lost';
  readonly code: string | null;
  readonly counters: Readonly<Record<string, number>>;
  readonly started_at: number | null;
  readonly finished_at: number | null;
}

/** Keys, counts and codes only: never row content. */
function log(fields: Record<string, unknown>): void {
  console.log(JSON.stringify({ verify: fields }));
}

const isCount = (value: unknown): value is number => Number.isSafeInteger(value) && (value as number) >= 0;
const isRecord = (value: unknown): value is Record<string, unknown> => typeof value === 'object' && value !== null;
const utcDay = (time: number) => new Date(time).toISOString().slice(0, 10);

function readJson(text: string): unknown {
  try { return JSON.parse(text); } catch { return null; }
}

/** The parts of a manifest under `prefix`, in order, or the code of what is wrong with it. */
export function manifestParts(text: string, prefix: string): ManifestPart[] | string {
  const manifest = readJson(text);
  if (!isRecord(manifest) || manifest.format !== BACKUP_FORMAT || !Array.isArray(manifest.tables)) return 'manifest_invalid';
  const parts: ManifestPart[] = [];
  for (const table of manifest.tables as unknown[]) {
    if (!isRecord(table) || !isCount(table.rows) || !isCount(table.bytes) || !Array.isArray(table.parts)) return 'manifest_invalid';
    let rows = 0;
    let bytes = 0;
    for (const part of table.parts as unknown[]) {
      if (!isRecord(part) || typeof part.key !== 'string' || !part.key.startsWith(prefix)) return 'manifest_invalid';
      if (!isCount(part.rows) || !isCount(part.bytes)) return 'manifest_invalid';
      if (typeof part.sha256 !== 'string' || !/^[0-9a-f]{64}$/.test(part.sha256)) return 'manifest_invalid';
      if (parts.length === MAX_PARTS) return 'too_many_parts';
      parts.push({ key: part.key, rows: part.rows, bytes: part.bytes, sha256: part.sha256 });
      rows += part.rows;
      bytes += part.bytes;
    }
    if (rows !== table.rows || bytes !== table.bytes) return 'manifest_invalid';
  }
  return parts;
}

/** The lines of a gzip part (one row each: a row's JSON never holds a raw newline). */
async function gzipLines(data: Uint8Array<ArrayBuffer>): Promise<number> {
  const reader = new Blob([data]).stream().pipeThrough(new DecompressionStream('gzip')).getReader();
  let lines = 0;
  for (;;) {
    const { done, value } = await reader.read();
    if (done) return lines;
    for (let index = value.indexOf(10); index !== -1; index = value.indexOf(10, index + 1)) lines += 1;
  }
}

/**
 * What is wrong with a stored part, or null. A failed read rejects (the step is tried again). A part of another size
 * than the manifest's is not read: it could be far larger than the step's bound.
 */
export async function checkPart(bucket: R2Bucket, part: ManifestPart): Promise<string | null> {
  const object = await bucket.get(part.key);
  if (!object) return 'part_missing';
  if (object.size !== part.bytes) {
    await object.body.cancel();
    return 'sha256_mismatch';
  }
  const data = new Uint8Array(await object.arrayBuffer());
  if ((await sha256Hex(data)) !== part.sha256) return 'sha256_mismatch';
  try { return (await gzipLines(data)) === part.rows ? null : 'rows_mismatch'; } catch { return 'rows_mismatch'; }
}

function verifyState(storage: BackupStorage): VerifyState {
  return storage.kv.get<VerifyState>(VERIFY_KEY) ?? { job: null, last: null, started_on: null };
}

/** Whether a verification runs. */
export function verifying(storage: BackupStorage): boolean {
  return verifyState(storage).job !== null;
}

/**
 * Starts the run `runId` checking the last complete backup at `now`, or refuses it (never started), in this order:
 * `backup_unconfigured` (no HOME_BACKUPS binding), `backup_missing` (no complete backup yet), `daily_cap` (a run already
 * started this UTC day), `busy` (a backup job, a restore or a verification runs; `restoring` says whether a restore is
 * unfinished). The same run id answers its run again. The caller arms the Alarm for a started run.
 */
export function startBackupVerify(storage: BackupStorage, bucket: R2Bucket | undefined, runId: string, now: number,
  restoring = false): VerifyOutcome {
  const state = verifyState(storage);
  if (state.job?.run_id === runId || state.last?.run_id === runId) return backupVerifyOutcome(storage, runId);
  const backup = storage.kv.get<BackupState>(BACKUP_KEY);
  const refusal = !bucket ? 'backup_unconfigured'
    : !backup?.last_key || backup.last_backup_at === null ? 'backup_missing'
    : state.started_on === utcDay(now) ? 'daily_cap'
    : backup.job || restoring || state.job ? 'busy'
    : null;
  if (refusal !== null || !backup) return { state: 'refused', code: refusal ?? 'backup_missing', counters: {}, started_at: now, finished_at: now };
  storage.kv.put(VERIFY_KEY, {
    last: state.last,
    started_on: utcDay(now),
    job: {
      run_id: runId, prefix: backup.last_key, backup_at: backup.last_backup_at ?? 0, started_at: now,
      counters: { parts: 0, rows: 0, bytes: 0, failed_parts: 0 }, failures: {}, code: null, next_at: now, errors: 0, offset: 0,
    },
  } satisfies VerifyState);
  return { state: 'running', code: null, counters: {}, started_at: now, finished_at: null };
}

/** The run `runId` now: running, how it ended, or lost (neither the current run nor the newest that ended). */
export function backupVerifyOutcome(storage: BackupStorage, runId: string): VerifyOutcome {
  const state = verifyState(storage);
  if (state.job?.run_id === runId) return { state: 'running', code: null, counters: {}, started_at: state.job.started_at, finished_at: null };
  const last = state.last;
  if (last?.run_id !== runId) return { state: 'lost', code: 'run_lost', counters: {}, started_at: null, finished_at: null };
  return { state: last.code === null ? 'succeeded' : 'failed', code: last.code, counters: { ...last.counters }, started_at: last.started_at,
    finished_at: last.finished_at };
}

/** Ends the run of `job`: with `code` (a problem that stopped it), or as its parts were found when null. */
function end(state: VerifyState, job: VerifyJob, code: string | null, now: number): void {
  const failures = code === null ? job.failures : { ...job.failures, [code]: (job.failures[code] ?? 0) + 1 };
  state.last = { run_id: job.run_id, prefix: job.prefix, backup_at: job.backup_at, started_at: job.started_at, counters: job.counters,
    failures, code: job.code ?? code, finished_at: now };
  state.job = null;
  log({ verified: job.prefix, code: state.last.code, parts: job.counters.parts, failed: job.counters.failed_parts });
}

/**
 * Runs the verification's step due at `now`, if any. The caller holds it while a restore or a backup job runs: state.ts
 * alarmStep takes only the restore's step while one is unfinished, and verifyDue is Infinity while a backup job runs, so
 * their own steps keep the Alarm coming. The caller arms the Alarm for verifyDue().
 */
export async function runVerify(storage: BackupStorage, bucket: R2Bucket | undefined, now: number): Promise<void> {
  const state = verifyState(storage);
  const job = state.job;
  if (!job || (bucket && job.next_at > now)) return;
  if (!bucket) end(state, job, 'backup_unconfigured', now);
  else {
    try {
      const manifest = await bucket.get(job.prefix + MANIFEST);
      let parts: ManifestPart[] | string = 'manifest_missing';
      if (manifest !== null) parts = manifest.size > MAX_MANIFEST_BYTES ? 'manifest_invalid' : manifestParts(await manifest.text(), job.prefix);
      if (typeof parts === 'string') end(state, job, parts, now);
      else {
        let budget = STEP_BYTES;
        for (let checked = 0; checked < PARTS_PER_STEP; checked += 1) {
          const part = parts[job.offset];
          if (part === undefined || (checked > 0 && part.bytes > budget)) break;
          const problem = await checkPart(bucket, part);
          job.counters.parts += 1;
          job.counters.rows += part.rows;
          job.counters.bytes += part.bytes;
          if (problem !== null) {
            job.counters.failed_parts += 1;
            job.failures[problem] = (job.failures[problem] ?? 0) + 1;
            job.code ??= problem;
          }
          budget -= part.bytes;
          job.offset += 1;
        }
        if (job.offset >= parts.length) end(state, job, null, now);
      }
      job.errors = 0;
      job.next_at = now + CONTINUE_MS;
    } catch (error) {
      // R2 failed (or a bug): the step runs again from the next part not yet checked.
      job.errors += 1;
      job.next_at = now + VERIFY_RETRY_MS;
      log({ error: error instanceof Error ? error.name : 'unknown', errors: job.errors });
      if (job.errors >= VERIFY_ERRORS) end(state, job, 'storage_error', now);
    }
  }
  storage.kv.put(VERIFY_KEY, state);
}

/**
 * When the verification's next step is due: Infinity without one, and while a backup job runs, so that the backup's own
 * steps arm the Alarm. Without the bucket a run is due, to end `backup_unconfigured`.
 */
export function verifyDue(storage: BackupStorage, bucket: R2Bucket | undefined): number {
  if (bucket && storage.kv.get<BackupState>(BACKUP_KEY)?.job) return Infinity;
  return verifyState(storage).job?.next_at ?? Infinity;
}

/** The newest verification that ended, or null before one. */
export function lastVerify(storage: BackupStorage): VerifyResult | null {
  return verifyState(storage).last;
}
