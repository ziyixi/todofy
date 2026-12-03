/**
 * The daily backup (../../docs/backup.md): every table of backup.ts into the private bucket `links-backups` (binding
 * BACKUPS), one bounded step per Alarm of the LinksBackup object (backup-alarm.ts), which sets its next Alarm from the
 * time runBackup answers. The layout:
 *
 *   backups/<job start>/<table>/<seq:05d>.ndjson.gz   one gzip part per table and step, one JSON array per row
 *   backups/<job start>/manifest.json                 written after every part: a prefix without it is incomplete
 *   latest.json                                       {"key": "backups/<job start>/"}, after the manifest
 *   state.json                                        the job's cursors and the last result, after every step
 *
 * `<job start>` is the UTC second the job started (`2026-10-28T052500Z`). The manifest (format links-backup-v1) holds
 * the applied migration, the change mark when the job planned and when it ended, and each table with its columns,
 * key, rows and every part's SHA-256 (tools/backup-restore.ts reads it).
 *
 * A job starts every day at 05:25 UTC, and at once when the bucket holds no state yet (the first job after the release
 * that bound it). A run with no job due reads state.json and sleeps until the next start; while a job runs, its steps
 * are STEP_MS apart. A step reads at most QUERY_BUDGET D1 statements and STEP_BYTES of rows, and stores each table it
 * read as one part; a cursor moves only after its part is stored, so a failed step repeats its pages and overwrites
 * the same keys. The last step checks every part's stored SHA-256 and size against the job's record before it writes
 * the manifest.
 * Owner edits continue while a job runs: the restore tool warns when the two change marks differ. A job never touches
 * another backup; after its manifest, all but the newest KEEP complete scheduled backups and the newest manual one are
 * deleted with every incomplete prefix older than it. MAX_ERRORS failed steps in a row fail the job, which starts again
 * FAILED_RETRY_MS later, or at the next daily slot after MAX_FAILED_JOBS failed jobs in a row. Losing state.json only
 * makes the next job due at once.
 *
 * A manual job (the operation backup_now, ops-catalog.ts) is the same job started at once for a queued run, before a
 * scheduled job that is due (which stays due and starts once the manual one ended). Its manifest carries the custom
 * metadata `trigger: manual`, so it never takes one of the KEEP places; its end, success or failure, leaves next_run and
 * failed_jobs as they were, and state.json keeps it (`manual`) for the run ledger.
 *
 * Ops reports a failed job until a complete backup ends: a job that starts after it (manual, the retry or the daily one)
 * keeps `backup_failed` while it runs, so backup_now's check that the condition cleared passes only on a success.
 */
import { Severity } from '@ziyixi/proto/ops/v1/ops_pb';
import { BACKUP_TABLES, backupPage, changeMark, planBackup, type ChangeMark } from './backup.ts';
import type { Env } from './env.ts';
import type { BackupNowState } from './ops-catalog.ts';

export const BACKUP_FORMAT = 'links-backup-v1';
export const BACKUP_ROOT = 'backups/';
export const MANIFEST = 'manifest.json';
export const LATEST = 'latest.json';
export const STATE = 'state.json';
/** Complete scheduled backups kept, the new one included; the newest manual backup is kept beside them. */
export const KEEP = 30;
/** The manifest's custom metadata `trigger` of a manual backup (backup_now): retention keeps it apart. */
export const MANUAL_TRIGGER = 'manual';
/** D1 statements a step may read: under Free's 50 per invocation. */
export const QUERY_BUDGET = 30;
/**
 * Bytes of row JSON a step may read and store: gzip and SHA-256 stay within 10 ms of CPU (test/runtime/cpu.test.ts),
 * the size the steps had under a cron trigger, though an Alarm may use 30 s.
 */
export const STEP_BYTES = 128 << 10;
export const MAX_ERRORS = 3;
/** Between two steps of a running job, and after a run that failed before it saved the state. */
export const STEP_MS = 5 * 60_000;
const HOUR_MS = 3_600_000;
export const FAILED_RETRY_MS = HOUR_MS;
export const MAX_FAILED_JOBS = 3;
/** backup_stale: no complete backup for this long, or since the first step when there is none. */
export const BACKUP_STALE_MS = 72 * HOUR_MS;
/** The daily slot: this many minutes after 00:00 UTC (05:25). */
const RUN_MINUTE = 5 * 60 + 25;
const MAX_LIST_PAGES = 5;
/** The last step found a part that differs from the job's record (another step overwrote it): the job fails. */
const PART_MISMATCH = 'part_mismatch';

export interface BackupPart {
  key: string;
  rows: number;
  bytes: number;
  sha256: string;
}
/** One table of the running job, with the columns its plan named. */
interface Cursor {
  table: string;
  columns: string[];
  key: string[];
  /** The key of the last row stored; null before the first. */
  after: unknown[] | null;
  done: boolean;
  parts: BackupPart[];
}
interface Job {
  prefix: string;
  started_at: number;
  /** The backup_now run (ops-catalog.ts) this job belongs to: a manual job. Absent: the scheduled one. */
  run_id?: string;
  planned: boolean;
  schema_version: string;
  mark: ChangeMark | null;
  errors: number;
  cursors: Cursor[];
}
/**
 * The end of a manual job (a backup_now run), kept in state.json with the state that ended it: the run ledger records it
 * from there (ops-catalog.ts `settle`), so an end the Alarm could not record is recorded by the next one.
 */
export interface ManualEnd {
  run_id: string;
  outcome: 'succeeded' | 'failed';
  /** The job's error code when it failed; empty when it succeeded. */
  code: string;
  /** When the job ended (ms). */
  finished_at: number;
  /** The backup's rows and stored (gzip) bytes; 0 when it failed. */
  rows: number;
  bytes: number;
}
export interface BackupState {
  /** When the first backup step ran (ms): a first backup's stale time runs from it. */
  since: number;
  /** When the next scheduled job may start (ms); 0 at once. A manual job never moves it. */
  next_run: number;
  /** Failed scheduled jobs since the last complete scheduled one: they space the retries. */
  failed_jobs: number;
  status: 'never' | 'ok' | 'failed';
  last_backup_at: number | null;
  last_key: string;
  error_code: string;
  job: Job | null;
  /** The end of the last manual job; absent before one (and in a state written before manual jobs existed). */
  manual?: ManualEnd;
}
/** What Ops reports (ops.ts): none of it without the binding. */
export interface BackupFacts {
  /** The last job that ended; `running` while a job runs after none failed (a failure stays until a success). */
  status: 'never' | 'ok' | 'failed' | 'running';
  /** When the newest complete backup finished (ms). */
  last_backup_at: number | null;
  /** When the backup first ran (ms), or null before. */
  since: number | null;
}
export type BackupStep = 'unbound' | 'idle' | 'plan' | 'export' | 'finish';
/**
 * The step a run took and when the next one is due (ms); null without the bucket: nothing to schedule. For the run
 * ledger (ops-catalog.ts), once state.json was read: the backup_now run whose job runs now, and the last manual job's end.
 */
export interface BackupRun {
  step: BackupStep;
  next: number | null;
  manual_job?: string;
  manual_end?: ManualEnd;
}

/** Keys, counts and codes only: never row content. */
function log(fields: Record<string, unknown>): void {
  console.log(JSON.stringify({ backup: fields }));
}

/** `2026-10-28T05:25:00Z`: the manifest's times. */
function timestamp(ms: number): string {
  return new Date(ms).toISOString().replace(/\.\d{3}Z$/, 'Z');
}

/** The first daily slot after `now`; with `skipToday`, not on `now`'s UTC day (a backup finished early). */
export function nextRun(now: number, skipToday = false): number {
  const today = new Date(now);
  today.setUTCHours(0, RUN_MINUTE, 0, 0);
  const at = today.getTime();
  return at <= now || skipToday ? at + 24 * HOUR_MS : at;
}

async function readState(bucket: R2Bucket): Promise<BackupState | null> {
  const object = await bucket.get(STATE);
  if (!object) return null;
  try {
    return await object.json<BackupState>();
  } catch {
    // An unreadable state is a lost one: the next job is due at once.
    return null;
  }
}

/**
 * The facts Ops reports; null without the binding. A bucket that does not answer is a failed backup: no step can run
 * either, and a state that cannot be read could never turn stale.
 */
export async function backupFacts(env: Env): Promise<BackupFacts | null> {
  if (!env.BACKUPS) return null;
  let state: BackupState | null;
  try {
    state = await readState(env.BACKUPS);
  } catch {
    return { status: 'failed', last_backup_at: null, since: null };
  }
  if (!state) return { status: 'never', last_backup_at: null, since: null };
  // A job that started after a failed one does not hide it: only its success clears it.
  const status = state.job && state.status !== 'failed' ? 'running' : state.status;
  return { status, last_backup_at: state.last_backup_at, since: state.since };
}

/**
 * What backup_now decides by (ops-catalog.ts): whether a job runs or is due now (the daily slot came, or there is no
 * state: the next run starts a job at once), and when the newest complete backup finished. Throws when the bucket does
 * not answer.
 */
export async function backupNowState(bucket: R2Bucket, now: number): Promise<BackupNowState> {
  const state = await readState(bucket);
  if (!state) return { busy: true, lastComplete: null };
  return { busy: state.job !== null || state.next_run <= now, lastComplete: state.last_backup_at };
}

/**
 * The newest complete backup (its prefix and when it completed) and whether a job runs, from state.json, for the
 * second copy (second-copy.ts); none before the first. Throws when the bucket does not answer.
 */
export async function backupLatest(bucket: R2Bucket): Promise<{ latest: { prefix: string; backup_at: number } | null; running: boolean }> {
  const state = await readState(bucket);
  const latest = state?.last_key && state.last_backup_at !== null ? { prefix: state.last_key, backup_at: state.last_backup_at } : null;
  return { latest, running: state?.job != null };
}

/**
 * Ops' view of the backup (ops.ts): the counter backup_age_seconds and the last backup's time once there is one, and the
 * signals backup_stale (critical) and backup_failed (warning: the last job that ended failed, also while a later one
 * runs). Nothing without the binding.
 */
export function backupOps(facts: BackupFacts | null, now: number) {
  const counters: Record<string, number> = {};
  const signals: { code: string; severity: Severity; metrics: Record<string, number> }[] = [];
  const last = facts?.last_backup_at ?? null;
  const age = last === null ? null : Math.max(Math.floor((now - last) / 1000), 0);
  if (age !== null) counters.backup_age_seconds = age;
  const since = last ?? facts?.since ?? null;
  if (since !== null && now - since > BACKUP_STALE_MS)
    signals.push({
      code: 'backup_stale',
      severity: Severity.CRITICAL,
      metrics: age === null ? { has_backup: 0 } : { age_seconds: age, has_backup: 1 },
    });
  if (facts?.status === 'failed') signals.push({ code: 'backup_failed', severity: Severity.WARNING, metrics: {} });
  return { counters, signals, lastBackupAt: last === null ? null : new Date(last).toISOString() };
}

function newJob(now: number, runId: string | null): Job {
  return {
    prefix: `${BACKUP_ROOT}${timestamp(now).replaceAll(':', '')}/`,
    started_at: now,
    ...(runId === null ? {} : { run_id: runId }),
    planned: false,
    schema_version: '',
    mark: null,
    errors: 0,
    cursors: [],
  };
}

/** The run ledger's part of a run's answer (BackupRun). */
function manualFacts(state: BackupState): Pick<BackupRun, 'manual_job' | 'manual_end'> {
  const job = state.job?.run_id;
  return { ...(job === undefined ? {} : { manual_job: job }), ...(state.manual ? { manual_end: state.manual } : {}) };
}

/**
 * Runs the backup's step due at `now` (an Alarm) and answers which one it was and when the next is due. `manual` is the
 * queued backup_now run (ops-catalog.ts): with no job running, its job starts now.
 */
export async function runBackup(env: Env, now: number, manual: string | null = null): Promise<BackupRun> {
  const bucket = env.BACKUPS;
  if (!bucket) return { step: 'unbound', next: null };
  const state = (await readState(bucket)) ?? {
    since: now,
    next_run: 0,
    failed_jobs: 0,
    status: 'never',
    last_backup_at: null,
    last_key: '',
    error_code: '',
    job: null,
  };
  if (!state.job) {
    // A queued manual job starts before a scheduled one that is due: that one stays due and starts once this ended.
    if (manual !== null) state.job = newJob(now, manual);
    else if (state.next_run > now) return { step: 'idle', next: state.next_run, ...manualFacts(state) };
    else state.job = newJob(now, null);
  }
  const job = state.job;
  const step = !job.planned ? 'plan' : job.cursors.some((cursor) => !cursor.done) ? 'export' : 'finish';
  try {
    if (step === 'plan') await plan(env.DB, job);
    else if (step === 'export') await exportStep(env.DB, bucket, job);
    else await finish(env.DB, bucket, state, job, now);
    job.errors = 0;
  } catch (error) {
    // D1 or R2 failed (or a bug): the next run takes the step again from the parts stored so far.
    const code = error instanceof Error && error.message === PART_MISMATCH ? PART_MISMATCH : 'storage_error';
    job.errors += 1;
    log({ error: error instanceof Error ? error.name : 'unknown', code, step, errors: job.errors });
    if (job.errors >= MAX_ERRORS) {
      log({ failed: code, prefix: job.prefix });
      state.job = null;
      state.status = 'failed';
      state.error_code = code;
      // A failed manual job leaves the schedule and the scheduled job's retries where they were.
      if (job.run_id !== undefined) state.manual = { run_id: job.run_id, outcome: 'failed', code, finished_at: now, rows: 0, bytes: 0 };
      else {
        state.failed_jobs += 1;
        state.next_run = state.failed_jobs < MAX_FAILED_JOBS ? now + FAILED_RETRY_MS : nextRun(now);
      }
    }
  }
  await bucket.put(STATE, JSON.stringify(state), { httpMetadata: { contentType: 'application/json' } });
  return { step, next: state.job ? now + STEP_MS : state.next_run, ...manualFacts(state) };
}

/** Fixes the migration and the change mark in one batch, and opens every table. */
async function plan(db: D1Database, job: Job): Promise<void> {
  const planned = await planBackup(db);
  job.schema_version = planned.schema_version;
  job.mark = planned.mark;
  job.cursors = BACKUP_TABLES.map((table) => ({
    table: table.name,
    columns: [...table.columns],
    key: [...table.key],
    after: null,
    done: false,
    parts: [],
  }));
  job.planned = true;
}

/** Pages of the tables still open into one part each, until the step's statements or bytes are spent. */
async function exportStep(db: D1Database, bucket: R2Bucket, job: Job): Promise<void> {
  let statements = QUERY_BUDGET;
  let bytes = STEP_BYTES;
  for (const cursor of job.cursors) {
    if (cursor.done) continue;
    if (statements < 1 || bytes <= 0) break;
    const lines: string[] = [];
    let after = cursor.after;
    let done = false;
    while (!done && statements >= 1 && bytes > 0) {
      statements -= 1;
      const page = await backupPage(db, { name: cursor.table, columns: cursor.columns }, after, bytes);
      lines.push(...page.rows);
      bytes -= page.bytes;
      ({ last: after, done } = page);
    }
    if (lines.length) {
      const key = `${job.prefix}${cursor.table}/${String(cursor.parts.length + 1).padStart(5, '0')}.ndjson.gz`;
      cursor.parts.push(await storePart(bucket, key, lines));
    }
    cursor.after = after;
    cursor.done = done;
  }
}

async function storePart(bucket: R2Bucket, key: string, lines: string[]): Promise<BackupPart> {
  const gzip = new Blob([`${lines.join('\n')}\n`]).stream().pipeThrough(new CompressionStream('gzip'));
  const data = new Uint8Array(await new Response(gzip).arrayBuffer());
  const sha256 = Array.from(new Uint8Array(await crypto.subtle.digest('SHA-256', data)), (byte) =>
    byte.toString(16).padStart(2, '0'),
  ).join('');
  await bucket.put(key, data, { httpMetadata: { contentType: 'application/gzip' }, customMetadata: { sha256 } });
  return { key, rows: lines.length, bytes: data.byteLength, sha256 };
}

/** Every object under `prefix`, or null past MAX_LIST_PAGES pages (never decide on a partial listing). */
async function listAll(bucket: R2Bucket, prefix: string): Promise<R2Object[] | null> {
  const objects: R2Object[] = [];
  let cursor: string | undefined;
  for (let page = 0; page < MAX_LIST_PAGES; page++) {
    const listed = await bucket.list({
      prefix,
      limit: 1000,
      include: ['customMetadata'],
      ...(cursor === undefined ? {} : { cursor }),
    });
    objects.push(...listed.objects);
    if (!listed.truncated) return objects;
    cursor = listed.cursor;
  }
  return null;
}

/**
 * Checks every part against the bucket (its SHA-256 and size), then writes the manifest (it marks the backup complete)
 * and latest.json, and applies retention.
 */
async function finish(db: D1Database, bucket: R2Bucket, state: BackupState, job: Job, now: number): Promise<void> {
  const end = await changeMark(db);
  const stored = new Map((await listAll(bucket, job.prefix))?.map((object) => [object.key, object]));
  for (const part of job.cursors.flatMap((cursor) => cursor.parts)) {
    const object = stored.get(part.key);
    if (object?.size !== part.bytes || object.customMetadata?.sha256 !== part.sha256)
      throw new Error(PART_MISMATCH);
  }
  const tables = job.cursors.map((cursor) => ({
    name: cursor.table,
    columns: cursor.columns,
    key: cursor.key,
    rows: cursor.parts.reduce((sum, part) => sum + part.rows, 0),
    bytes: cursor.parts.reduce((sum, part) => sum + part.bytes, 0),
    parts: cursor.parts,
  }));
  const manifest = JSON.stringify(
    {
      format: BACKUP_FORMAT,
      started_at: timestamp(job.started_at),
      created_at: timestamp(now),
      links: {
        schema_version: job.schema_version,
        // Rows read page by page between the two marks; equal marks: nothing changed meanwhile.
        change_mark: { start: job.mark, end },
        tables,
      },
    },
    null,
    1,
  );
  const json = { httpMetadata: { contentType: 'application/json' } };
  const manual = job.run_id !== undefined;
  // A finish that stored its manifest but failed after it runs again: the complete backup is never rewritten.
  if (!stored.has(job.prefix + MANIFEST))
    await bucket.put(job.prefix + MANIFEST, manifest, manual ? { ...json, customMetadata: { trigger: MANUAL_TRIGGER } } : json);
  await bucket.put(LATEST, JSON.stringify({ key: job.prefix }), json);
  const rows = tables.reduce((sum, table) => sum + table.rows, 0);
  state.job = null;
  state.status = 'ok';
  state.error_code = '';
  state.last_backup_at = now;
  state.last_key = job.prefix;
  // A manual job leaves the daily slot and the scheduled job's retries where they were: at once if the slot passed.
  if (job.run_id !== undefined) {
    const bytes = tables.reduce((sum, table) => sum + table.bytes, 0);
    state.manual = { run_id: job.run_id, outcome: 'succeeded', code: '', finished_at: now, rows, bytes };
  } else {
    state.failed_jobs = 0;
    state.next_run = nextRun(now, true);
  }
  log({ done: job.prefix, rows, ...(manual ? { trigger: MANUAL_TRIGGER } : {}) });
  try {
    await applyRetention(bucket, job.prefix, manual);
  } catch (error) {
    // The backup is complete; the next one retries the cleanup.
    log({ retention_error: error instanceof Error ? error.name : 'unknown' });
  }
}

/**
 * Deletes every complete scheduled backup but the newest KEEP, every manual one but the newest, and every incomplete
 * prefix older than `current`, which takes the place of its kind (`manual`). Nothing newer than `current` is touched.
 * One listing of the prefixes and a manifest check each (its custom metadata names a manual one), so the cost does not
 * grow with the parts the bucket holds.
 */
async function applyRetention(bucket: R2Bucket, current: string, manual: boolean): Promise<void> {
  const listed = await bucket.list({ prefix: BACKUP_ROOT, delimiter: '/' });
  const older = listed.delimitedPrefixes.filter((prefix) => prefix < current).sort().reverse();
  const kept = new Set<string>();
  let scheduled = manual ? 0 : 1;
  let keptManual = manual;
  for (const prefix of older) {
    if (scheduled >= KEEP && keptManual) break;
    const head = await bucket.head(prefix + MANIFEST);
    if (head === null) continue;
    if (head.customMetadata?.trigger === MANUAL_TRIGGER) {
      if (!keptManual) kept.add(prefix);
      keptManual = true;
    } else if (scheduled < KEEP) {
      kept.add(prefix);
      scheduled += 1;
    }
  }
  for (const prefix of older) {
    if (kept.has(prefix)) continue;
    await deletePrefix(bucket, prefix);
    log({ deleted: prefix });
  }
}

/** Every object under `prefix`, a page of at most 1000 keys at a time. */
async function deletePrefix(bucket: R2Bucket, prefix: string): Promise<void> {
  for (let page = 0; page < MAX_LIST_PAGES; page++) {
    const listed = await bucket.list({ prefix, limit: 1000 });
    const keys = listed.objects.map((object) => object.key);
    if (keys.length) await bucket.delete(keys);
    if (!listed.truncated) return;
  }
  throw new Error('Too many objects under a backup prefix');
}
