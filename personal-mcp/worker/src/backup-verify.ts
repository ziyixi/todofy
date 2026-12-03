/**
 * The ops.catalog.v1 operation `backup_verify` (op-runs.ts, docs/backup.md "Verification"): the SubscriptionStore reads
 * its newest complete backup back from its own bucket and checks every part against the manifest, in this Worker. It
 * creates and deletes nothing, and no content leaves it: the run, the status and the logs carry counts and codes only.
 * Tasks' (tasks/worker/src/backup-verify.ts) does the same, copied because apps never import each other.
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
export interface ManifestPart {
  key: string;
  rows: number;
  bytes: number;
  sha256: string;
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

const isCount = (value: unknown): value is number => Number.isSafeInteger(value) && (value as number) >= 0;
const isRecord = (value: unknown): value is Record<string, unknown> => typeof value === 'object' && value !== null;

function readJson(text: string): unknown {
  try { return JSON.parse(text); }
  catch { return null; }
}

/** The parts of one family (a table, or the KV keys) under `prefix`, appended to `parts`; false when it is not sound. */
function familyParts(family: unknown, prefix: string, parts: ManifestPart[]): boolean | 'too_many_parts' {
  if (!isRecord(family) || !isCount(family.rows) || !isCount(family.bytes) || !Array.isArray(family.parts)) return false;
  let rows = 0;
  let bytes = 0;
  for (const part of family.parts as unknown[]) {
    if (!isRecord(part) || typeof part.key !== 'string' || !part.key.startsWith(prefix)) return false;
    if (!isCount(part.rows) || !isCount(part.bytes)) return false;
    if (typeof part.sha256 !== 'string' || !/^[0-9a-f]{64}$/.test(part.sha256)) return false;
    if (parts.length === MAX_PARTS) return 'too_many_parts';
    parts.push({ key: part.key, rows: part.rows, bytes: part.bytes, sha256: part.sha256 });
    rows += part.rows;
    bytes += part.bytes;
  }
  return rows === family.rows && bytes === family.bytes;
}

/** The parts of a manifest under `prefix`, its tables' then its KV family's, or the code of what is wrong with it. */
export function manifestParts(text: string, prefix: string): ManifestPart[] | string {
  const manifest = readJson(text);
  if (!isRecord(manifest) || manifest.format !== BACKUP_FORMAT || !Array.isArray(manifest.tables)) return 'manifest_invalid';
  const parts: ManifestPart[] = [];
  for (const family of [...manifest.tables as unknown[], manifest.kv]) {
    const sound = familyParts(family, prefix, parts);
    if (sound !== true) return sound === false ? 'manifest_invalid' : sound;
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
  try { return (await gzipLines(data)) === part.rows ? null : 'rows_mismatch'; }
  catch { return 'rows_mismatch'; }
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
      run_id: runId, prefix: backup.last_key, backup_at: backup.last_backup_at, started_at: now,
      counters: { parts: 0, rows: 0, bytes: 0, failed_parts: 0 }, failures: {}, code: null,
      next_at: now, errors: 0, offset: 0, stepped: false,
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
  const failures = code === null ? job.failures : { ...job.failures, [code]: (job.failures[code] ?? 0) + 1 };
  const last: VerifyResult = { run_id: job.run_id, prefix: job.prefix, backup_at: job.backup_at, started_at: job.started_at,
    counters: job.counters, failures, code: job.code ?? code, finished_at: now };
  state.last = last;
  state.job = null;
  log({ verified: job.prefix, code: last.code, parts: job.counters.parts, failed: job.counters.failed_parts });
  return { runId: job.run_id, succeeded: last.code === null, code: last.code, counters: { ...job.counters }, countsOnFailure: true };
}

/**
 * Runs the verification's step due at `now`, if any; `ended` records a run's end in the transaction that stores it.
 * `held` (a backup job runs) takes no step: the backup's own steps keep the Alarm coming. The caller arms the Alarm for
 * verifyDue().
 */
export async function runVerify(storage: BackupStorage, bucket: R2Bucket | undefined, now: number, held = false,
  ended?: (end: VerifyEnd) => void): Promise<void> {
  const state = storage.kv.get<VerifyState>(VERIFY_KEY);
  const job = state?.job;
  if (!state || !job || held || (bucket && job.next_at > now)) return;
  let result: VerifyEnd | null = null;
  if (!bucket) result = end(state, job, 'backup_unconfigured', now);
  else {
    job.stepped = true;
    try {
      const manifest = await bucket.get(job.prefix + MANIFEST);
      let parts: ManifestPart[] | string = 'manifest_missing';
      if (manifest !== null)
        parts = manifest.size > MAX_MANIFEST_BYTES ? 'manifest_invalid' : manifestParts(await manifest.text(), job.prefix);
      if (typeof parts === 'string') result = end(state, job, parts, now);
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
        if (job.offset >= parts.length) result = end(state, job, null, now);
      }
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
  return bucket ? storage.kv.get<VerifyState>(VERIFY_KEY)?.last ?? null : null;
}

/**
 * Ops' view of the last verification (ops.ts): the counters backup_verify_at_ms (when it ended), backup_verify_ok (1
 * passed, 0 failed) and backup_verify_backup_at_ms (when the backup it checked completed, as last_backup_at reported it
 * then), and while it failed the signal backup_verify_failed (warning) with each problem's count by its code. Nothing
 * before the first verification ends, or without the binding.
 */
export function verifyOps(last: VerifyResult | null) {
  const counters: Record<string, number> = {};
  const signals: { code: string; severity: Severity; metrics: Record<string, number> }[] = [];
  if (!last) return { counters, signals };
  counters.backup_verify_at_ms = last.finished_at;
  counters.backup_verify_ok = last.code === null ? 1 : 0;
  counters.backup_verify_backup_at_ms = last.backup_at;
  if (last.code !== null) signals.push({ code: 'backup_verify_failed', severity: Severity.WARNING, metrics: { ...last.failures } });
  return { counters, signals };
}
