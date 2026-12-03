/**
 * Tasks' daily backup (docs/backup.md): every table of backup.ts into the private bucket `tasks-backups` (binding
 * BACKUPS), one bounded step per Alarm of the jobs object (jobs.ts). The layout:
 *
 *   backups/<job start>/<table>/<seq:05d>.ndjson.gz   one gzip part per table and step, one JSON array per row
 *   backups/<job start>/manifest.json                 written after every part: a prefix without it is incomplete
 *   latest.json                                       {"key": "backups/<job start>/"}, after the manifest
 *
 * `<job start>` is the UTC second the job started (`2026-10-25T100000Z`). The manifest (format tasks-d1-backup-v1)
 * holds the same `tasks` section the backups Todofy made of Tasks held: the applied migration, the change sequence when
 * the job planned and when it ended, and each table with its columns, key, rows and every part's SHA-256
 * (tools/backup-restore.ts reads both).
 *
 * A job starts every day at 10:00 UTC, and at once when the object has no backup state yet (the first job after the
 * release that bound the bucket); a stored slot further ahead than the next day's 10:00, which only the weekly releases
 * stored, counts as today's 10:00 (`dueAt`). A step reads at most QUERY_BUDGET D1 statements (the plan's one batch, or
 * pages of two) and stores each table it read as one part; a cursor moves only after its part is stored, so a failed
 * step repeats its pages and overwrites the same keys. Owner edits continue while a job runs (a minute or so): the
 * restore tool warns when the two change sequences differ. A job never touches another backup; after its manifest, the
 * retention (`retainedBackups`) keeps the KEEP_RECENT newest complete backups and the newest of each of the KEEP_WEEKS
 * newest ISO weeks, and deletes the other complete ones with every incomplete prefix older than the new one. MAX_ERRORS
 * failed steps in a row fail the job, which starts again FAILED_RETRY_MS later, or at the next day's 10:00 after
 * MAX_FAILED_JOBS failed jobs in a row.
 *
 * The object's storage holds the state (`backup`), which it can lose: the next job is then due at once.
 *
 * The ops.catalog.v1 operation `backup_now` (op-runs.ts, `backupNowHost`) starts a manual job: the same steps, under
 * `manual/<job start>/`, never one of the daily backups the retention keeps and never moving the daily schedule. After
 * its manifest it becomes latest.json and every other manual prefix is deleted, so only the newest manual backup is
 * kept beside the daily ones (a daily job's retention also deletes a failed manual job's leftovers). Its job starts at
 * once from the object's Alarm; a daily job due meanwhile runs right after it. A manual backup that completes counts as
 * the last complete backup (backup_stale and backup_failed clear); one that fails sets the status failed
 * (backup_failed) with its code, as a daily job does. Either way the daily schedule and its retries (next_run,
 * failed_jobs) stay as they were. Without the binding a stored manual job ends its run `backup_unconfigured` and is
 * dropped at the next Alarm, while a daily job waits for the binding. A job is stored before its first step reads D1, so a backup_now arriving
 * while that step waits finds it running.
 */
import { Severity } from '@ziyixi/proto/ops/v1/ops_pb';
import type { RunOpInput } from '@ziyixi/proto/ops/catalog/v1/op_catalog_pb';
import type { Env } from './env.ts';
import { backupPage, PAGE_STATEMENTS, planBackup } from './backup.ts';
import { OPERATION_TABLE, type OpHost, type Progress } from './op-runs.ts';

export const BACKUP_FORMAT = 'tasks-d1-backup-v1';
export const BACKUP_ROOT = 'backups/';
/** backup_now's backups: only the newest complete one is kept. */
export const MANUAL_ROOT = 'manual/';
export const MANIFEST = 'manifest.json';
export const LATEST = 'latest.json';
/**
 * The retention: the KEEP_RECENT newest complete backups (a week of daily ones), and the newest of each of the
 * KEEP_WEEKS newest ISO weeks (the newest weeks' are among the recent ones). About a dozen copies reach back as far as
 * the six weekly ones did before the backup ran daily, five to six weeks.
 */
export const KEEP_RECENT = 7;
export const KEEP_WEEKS = 6;
/** D1 statements a step may read: the plan's batch, or 15 pages. With runJobs' at most 9 an Alarm stays under 50. */
export const QUERY_BUDGET = 30;
const HOUR_MS = 3_600_000;
/** While a job runs, the next step comes this soon; after a failed step, ERROR_RETRY_MS. */
export const CONTINUE_MS = 1000;
export const ERROR_RETRY_MS = 60_000;
export const MAX_ERRORS = 3;
export const FAILED_RETRY_MS = 6 * HOUR_MS;
export const MAX_FAILED_JOBS = 3;
/**
 * backup_stale: no complete backup for this long, or since the first step when there is none: three days, as the other
 * daily backups (Personal MCP, Home, the links app), so a day's failed jobs and their retries raise backup_failed first.
 */
export const BACKUP_STALE_MS = 72 * HOUR_MS;
/**
 * backup_now is refused with `recent_backup` when a complete backup (daily or manual) finished less than this long
 * ago: a backup of about the same day already exists, and owner edits since then are in D1 Time Travel. It is shorter
 * than a day so a backup made yesterday never blocks today's, and far shorter than BACKUP_STALE_MS, so it never stands
 * in the way of a stale backup; Mail Hero's backup_now uses the same window.
 */
export const RECENT_BACKUP_MS = 20 * HOUR_MS;
/** Every day at this UTC hour. */
const RUN_HOUR = 10;
const MAX_LIST_PAGES = 10;
export const STATE_KEY = 'backup';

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
  max_rowid: number;
  last: number;
  done: boolean;
  parts: BackupPart[];
}
interface Job {
  prefix: string;
  /** The backup_now run this job belongs to: a manual job under MANUAL_ROOT. Absent: the daily job. */
  run_id?: string;
  started_at: number;
  planned: boolean;
  schema_version: string;
  change_start: number;
  change_end: number;
  errors: number;
  cursors: Cursor[];
}
export interface BackupState {
  /** When the object first ran a backup step (ms): a first backup's stale time runs from it. */
  since: number;
  /** When the next job may start (ms); 0 at once. */
  next_run: number;
  /** Failed daily jobs since the last complete daily one: a manual job leaves it, as it leaves next_run. */
  failed_jobs: number;
  status: 'never' | 'ok' | 'failed';
  last_backup_at: number | null;
  last_key: string;
  error_code: string;
  job: Job | null;
  /** The newest backup_now run's job (absent before the first): running while `job` is its job, then how it ended. */
  manual?: ManualRun;
}
/** A backup_now run's job, as getOpRun reports it (counts only). */
export interface ManualRun {
  run_id: string;
  /** null while its job runs. */
  outcome: 'succeeded' | 'failed' | null;
  code: string;
  finished_at: number | null;
  tables: number;
  rows: number;
  bytes: number;
}
/** What Ops reports (ops.ts): none of it without the binding. */
export interface BackupFacts {
  status: 'never' | 'ok' | 'failed' | 'running';
  /** When the newest complete backup finished (ms). */
  last_backup_at: number | null;
  /** When the backup first ran (ms), or null before. */
  since: number | null;
}
/** The object's storage, as much of it as the backup uses. */
export interface BackupStore {
  get<T>(key: string): Promise<T | undefined>;
  put(key: string, value: unknown): Promise<void>;
}

/** Keys, counts and codes only: never row content. */
function log(fields: Record<string, unknown>): void {
  console.log(JSON.stringify({ backup: fields }));
}

/** `2026-10-25T10:00:00Z`: the manifest's times. */
function timestamp(ms: number): string {
  return new Date(ms).toISOString().replace(/\.\d{3}Z$/, 'Z');
}

/** The first 10:00 UTC after `now`; with `skipToday`, not on `now`'s UTC day (a backup finished early). */
export function nextRun(now: number, skipToday = false): number {
  const today = new Date(now);
  today.setUTCHours(RUN_HOUR, 0, 0, 0);
  let at = today.getTime();
  if (at <= now || skipToday) at += 24 * HOUR_MS;
  return at;
}

/**
 * When the next daily job is due: the stored slot, unless it lies past the next day's 10:00 (`nextRun(now, true)`),
 * where no slot the daily code stores lies (a retry, the next 10:00, or after a backup the next day's). Only the weekly
 * releases stored one that far ahead (the next Sunday's): it counts as today's 10:00 UTC, which may have passed, or
 * tomorrow's after a backup that completed today. The first daily job after the release therefore comes that day, not
 * up to a week later, and never on the day of the last backup; the stored slot stays until a daily job ends. A value
 * that moved with `now` (the next 10:00 after it) would never fall due.
 */
function dueAt(state: BackupState, now: number): number {
  const tomorrow = nextRun(now, true);
  if (state.next_run <= tomorrow) return state.next_run;
  return Math.max(tomorrow - 24 * HOUR_MS, nextRun(state.last_backup_at ?? 0, true));
}

function newState(now: number): BackupState {
  return {
    since: now,
    next_run: 0,
    failed_jobs: 0,
    status: 'never',
    last_backup_at: null,
    last_key: '',
    error_code: '',
    job: null,
  };
}

/** A daily job, or with `runId` the manual job of that backup_now run. */
function newJob(now: number, runId?: string): Job {
  const second = timestamp(now).replaceAll(':', '');
  return {
    prefix: `${runId === undefined ? BACKUP_ROOT : MANUAL_ROOT}${second}/`,
    ...(runId === undefined ? {} : { run_id: runId }),
    started_at: now,
    planned: false,
    schema_version: '',
    change_start: 0,
    change_end: 0,
    errors: 0,
    cursors: [],
  };
}

/**
 * The facts Ops reports, and when the next job may start at `now` (`dueAt`): at once without a state, Infinity without
 * the binding or while a job runs (its own Alarm, a second or a failed step's minute away, keeps it going).
 */
export async function backupStatus(
  env: Env,
  store: BackupStore,
  now: number,
): Promise<{ facts: BackupFacts | null; due: number }> {
  if (!env.BACKUPS) return { facts: null, due: Infinity };
  const state = await store.get<BackupState>(STATE_KEY);
  if (!state) return { facts: { status: 'never', last_backup_at: null, since: null }, due: 0 };
  return {
    facts: { status: state.job ? 'running' : state.status, last_backup_at: state.last_backup_at, since: state.since },
    due: state.job ? Infinity : dueAt(state, now),
  };
}

/**
 * Ops' view of the backup (ops.ts): the counter backup_age_seconds and the last backup's time once there is one, and the
 * signals backup_stale (critical) and backup_failed (warning, the last job failed). Nothing without the binding.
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

/** Runs the backup's step due at `now` and answers when the next one is due (Infinity without the binding). */
export async function runBackup(env: Env, store: BackupStore, now: number): Promise<number> {
  const bucket = env.BACKUPS;
  if (!bucket) {
    // No backup without the binding: a stored manual job ends its run (a daily one waits for the binding to return).
    const stored = await store.get<BackupState>(STATE_KEY);
    const job = stored?.job;
    if (stored && job?.run_id !== undefined) {
      log({ failed: 'backup_unconfigured', prefix: job.prefix });
      stored.job = null;
      stored.manual = { ...manualRun(job.run_id), outcome: 'failed', code: 'backup_unconfigured', finished_at: now };
      await store.put(STATE_KEY, stored);
    }
    return Infinity;
  }
  const state = (await store.get<BackupState>(STATE_KEY)) ?? newState(now);
  if (!state.job) {
    const due = dueAt(state, now);
    if (due > now) return due;
    state.job = newJob(now);
    // Stored before the step reads D1: a backup_now arriving while it waits finds this job and is refused busy, instead
    // of starting a manual job that this step's own write would then replace.
    await store.put(STATE_KEY, state);
  }
  const job = state.job;
  const step = !job.planned ? 'plan' : job.cursors.some((cursor) => !cursor.done) ? 'export' : 'finish';
  let retry = CONTINUE_MS;
  try {
    if (step === 'plan') await plan(env.DB, job);
    else if (step === 'export') await exportStep(env.DB, bucket, job);
    else await finish(bucket, state, job, now);
    job.errors = 0;
  } catch (error) {
    // D1 or R2 failed (or a bug): the step runs again from the cursors of the parts stored so far.
    job.errors += 1;
    retry = ERROR_RETRY_MS;
    log({ error: error instanceof Error ? error.name : 'unknown', step, errors: job.errors });
    if (job.errors >= MAX_ERRORS) {
      log({ failed: 'storage_error', prefix: job.prefix });
      state.job = null;
      state.status = 'failed';
      state.error_code = 'storage_error';
      if (job.run_id !== undefined) {
        // The status reports a manual job's failure too; the daily schedule and its retries stay as they were.
        state.manual = { ...manualRun(job.run_id), outcome: 'failed', code: 'storage_error', finished_at: now };
      } else {
        state.failed_jobs += 1;
        state.next_run = state.failed_jobs < MAX_FAILED_JOBS ? now + FAILED_RETRY_MS : nextRun(now);
      }
    }
  }
  await store.put(STATE_KEY, state);
  return state.job ? now + retry : dueAt(state, now);
}

/** Fixes the snapshot: the migration, the change sequence and every table's max rowid, in one batch. */
async function plan(db: D1Database, job: Job): Promise<void> {
  const planned = await planBackup(db);
  job.schema_version = planned.schema_version;
  job.change_start = job.change_end = planned.change_sequence;
  job.cursors = planned.tables.map((table) => ({
    table: table.name,
    columns: [...table.columns],
    key: [...table.key],
    max_rowid: table.max_rowid,
    last: 0,
    done: table.max_rowid === 0,
    parts: [],
  }));
  job.planned = true;
}

/** Pages of the tables still open into one part each, until the step's statement budget is spent. */
async function exportStep(db: D1Database, bucket: R2Bucket, job: Job): Promise<void> {
  let budget = QUERY_BUDGET;
  for (const cursor of job.cursors) {
    if (cursor.done) continue;
    if (budget < PAGE_STATEMENTS) break;
    const lines: string[] = [];
    let last = cursor.last;
    let done = false;
    while (!done && budget >= PAGE_STATEMENTS) {
      budget -= PAGE_STATEMENTS;
      const page = await backupPage(db, { name: cursor.table, columns: cursor.columns }, last, cursor.max_rowid);
      lines.push(...page.rows);
      ({ last, done } = page);
      job.change_end = Math.max(job.change_end, page.change_sequence);
    }
    if (lines.length) {
      const key = `${job.prefix}${cursor.table}/${String(cursor.parts.length + 1).padStart(5, '0')}.ndjson.gz`;
      cursor.parts.push(await storePart(bucket, key, lines));
    }
    cursor.last = last;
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

/**
 * Writes the manifest (it marks the backup complete) and latest.json, then applies retention: a daily job's to the
 * daily backups, and to the manual ones every job's (only the newest complete one stays). A manual job leaves the
 * daily schedule and its retries (next_run, failed_jobs) as they were.
 */
async function finish(bucket: R2Bucket, state: BackupState, job: Job, now: number): Promise<void> {
  const tables = job.cursors.map((cursor) => ({
    name: cursor.table,
    columns: cursor.columns,
    key: cursor.key,
    max_rowid: cursor.max_rowid,
    rows: cursor.parts.reduce((sum, part) => sum + part.rows, 0),
    bytes: cursor.parts.reduce((sum, part) => sum + part.bytes, 0),
    parts: cursor.parts,
  }));
  const manifest = JSON.stringify(
    {
      format: BACKUP_FORMAT,
      started_at: timestamp(job.started_at),
      created_at: timestamp(now),
      tasks: {
        schema_version: job.schema_version,
        change_sequence: { start: job.change_start, end: job.change_end },
        // Rows with rowid <= max_rowid when the job planned; nothing newer.
        tables,
      },
    },
    null,
    1,
  );
  const json = { httpMetadata: { contentType: 'application/json' } };
  await bucket.put(job.prefix + MANIFEST, manifest, json);
  await bucket.put(LATEST, JSON.stringify({ key: job.prefix }), json);
  state.job = null;
  state.status = 'ok';
  state.error_code = '';
  state.last_backup_at = now;
  state.last_key = job.prefix;
  const rows = tables.reduce((sum, table) => sum + table.rows, 0);
  if (job.run_id === undefined) {
    state.failed_jobs = 0;
    state.next_run = nextRun(now, true);
  } else {
    state.manual = {
      ...manualRun(job.run_id),
      outcome: 'succeeded',
      finished_at: now,
      tables: tables.length,
      rows,
      bytes: tables.reduce((sum, table) => sum + table.bytes, 0),
    };
  }
  log({ done: job.prefix, rows });
  try {
    if (job.run_id === undefined) await applyRetention(bucket, job.prefix);
    await pruneManual(bucket, job.run_id === undefined ? null : job.prefix);
  } catch (error) {
    // The backup is complete; the next one retries the cleanup.
    log({ retention_error: error instanceof Error ? error.name : 'unknown' });
  }
}

/** The ISO week (`2026-W43`) of a backup prefix's job start (`backups/2026-10-25T100000Z/`). */
function isoWeek(prefix: string): string {
  // The ISO week is the week of its Thursday.
  const date = new Date(`${prefix.slice(BACKUP_ROOT.length, BACKUP_ROOT.length + 10)}T00:00:00Z`);
  date.setUTCDate(date.getUTCDate() + 4 - (date.getUTCDay() || 7));
  const year = date.getUTCFullYear();
  const week = Math.ceil(((date.getTime() - Date.UTC(year, 0, 1)) / (24 * HOUR_MS) + 1) / 7);
  return `${String(year)}-W${String(week).padStart(2, '0')}`;
}

/**
 * The complete backups the retention keeps, of `complete` (prefixes under BACKUP_ROOT): the KEEP_RECENT newest, and the
 * newest of each of the KEEP_WEEKS newest ISO weeks. Two backups of one day (a job after the object lost its state)
 * both count among the newest, so a newer job never takes the place of a complete one made hours before it.
 */
export function retainedBackups(complete: readonly string[]): Set<string> {
  const newest = [...complete].sort().reverse();
  const kept = new Set(newest.slice(0, KEEP_RECENT));
  const weeks = new Set<string>();
  for (const prefix of newest) {
    const week = isoWeek(prefix);
    if (!weeks.has(week) && weeks.size < KEEP_WEEKS) {
      weeks.add(week);
      kept.add(prefix);
    }
  }
  return kept;
}

/** Every complete backup `retainedBackups` does not keep (`current` counts) and every incomplete one older than `current`. */
async function applyRetention(bucket: R2Bucket, current: string): Promise<void> {
  const listed = await bucket.list({ prefix: BACKUP_ROOT, delimiter: '/' });
  const older = listed.delimitedPrefixes.filter((prefix) => prefix < current).sort().reverse();
  const complete = [current];
  for (const prefix of older) if ((await bucket.head(prefix + MANIFEST)) !== null) complete.push(prefix);
  const kept = retainedBackups(complete);
  for (const prefix of older) {
    if (kept.has(prefix)) continue;
    await deletePrefix(bucket, prefix);
    log({ deleted: prefix });
  }
}

/** Every manual backup but `keep`, or without it the newest complete one: older manual backups and failed jobs' parts. */
async function pruneManual(bucket: R2Bucket, keep: string | null): Promise<void> {
  const listed = await bucket.list({ prefix: MANUAL_ROOT, delimiter: '/' });
  const prefixes = [...listed.delimitedPrefixes].sort().reverse();
  let kept = keep;
  for (const prefix of prefixes) {
    if (kept !== null) break;
    if ((await bucket.head(prefix + MANIFEST)) !== null) kept = prefix;
  }
  for (const prefix of prefixes) {
    if (prefix === kept) continue;
    await deletePrefix(bucket, prefix);
    log({ deleted: prefix });
  }
}

function manualRun(runId: string): ManualRun {
  return { run_id: runId, outcome: null, code: '', finished_at: null, tables: 0, rows: 0, bytes: 0 };
}

/** The object's synchronous storage (SQLite-backed `ctx.storage.kv`), the same values the async API reads. */
export interface SyncBackupStore {
  get(key: string): unknown;
  put(key: string, value: unknown): void;
}

/**
 * Why backup_now may not start now (a refusal code), or null, in this order: `invalid_argument` (a target or an
 * until), `backup_unconfigured` (no BACKUPS binding: Tasks then makes no backup at all, its only backup switch),
 * `daily_cap` (a run already started this UTC day, a failed one included), `busy` (a daily or manual job runs, or with
 * `verifying` a backup_verify run checks the newest backup, which a manual backup's cleanup could delete) and
 * `recent_backup` (a complete backup finished within RECENT_BACKUP_MS). `startedToday` counts this UTC day's runs
 * that were not refused.
 */
export function backupNowRefusal(
  env: Pick<Env, 'BACKUPS'>,
  request: Pick<RunOpInput, 'target' | 'until'>,
  state: BackupState | undefined,
  startedToday: number,
  now: number,
  verifying = false,
): string | null {
  if (request.target !== undefined || request.until !== undefined) return 'invalid_argument';
  if (!env.BACKUPS) return 'backup_unconfigured';
  if (startedToday >= OPERATION_TABLE.backup_now.perUtcDay) return 'daily_cap';
  if (state?.job || verifying) return 'busy';
  if (state?.last_backup_at != null && now - state.last_backup_at < RECENT_BACKUP_MS) return 'recent_backup';
  return null;
}

/** The state with the manual job of the backup_now run `runId` started at `now`; the daily schedule as it was. */
export function startManualBackup(state: BackupState | undefined, runId: string, now: number): BackupState {
  return { ...(state ?? newState(now)), job: newJob(now, runId), manual: manualRun(runId) };
}

/** Where the backup_now run `runId` is: queued until its job planned, running until it ended, then how it ended. */
export function manualProgress(state: BackupState | undefined, runId: string): Progress {
  if (state?.job?.run_id === runId) return { state: state.job.planned ? 'running' : 'queued' };
  const manual = state?.manual;
  if (manual?.run_id !== runId || manual.outcome === null) return { state: 'failed', code: 'run_lost' };
  if (manual.outcome === 'failed') return { state: 'failed', code: manual.code, finishedAt: manual.finished_at };
  return {
    state: 'succeeded',
    counters: { tables: manual.tables, rows: manual.rows, bytes: manual.bytes },
    finishedAt: manual.finished_at,
  };
}

/**
 * backup_now's side of the run ledger (op-runs.ts) over the object's synchronous storage, inside its transaction.
 * Without the binding a stored manual job runs no further step (runBackup drops it at the next Alarm), so its run
 * reads failed with `backup_unconfigured` at once.
 */
export function backupNowHost(
  env: Pick<Env, 'BACKUPS'>,
  store: SyncBackupStore,
  verifying: () => boolean = () => false,
): OpHost {
  const state = () => store.get(STATE_KEY) as BackupState | undefined;
  return {
    refusal: (request, startedToday, now) => backupNowRefusal(env, request, state(), startedToday, now, verifying()),
    start: (request, now) => {
      store.put(STATE_KEY, startManualBackup(state(), request.runId, now));
    },
    progress: (runId) => {
      const current = state();
      if (!env.BACKUPS && current?.job?.run_id === runId) return { state: 'failed', code: 'backup_unconfigured' };
      return manualProgress(current, runId);
    },
  };
}

/** Every object under `prefix` (a backup has a few dozen; bounded anyway). */
async function deletePrefix(bucket: R2Bucket, prefix: string): Promise<void> {
  for (let page = 0; page < MAX_LIST_PAGES; page++) {
    const listed = await bucket.list({ prefix, limit: 1000 });
    const keys = listed.objects.map((object) => object.key);
    if (keys.length) await bucket.delete(keys);
    if (!listed.truncated) return;
  }
  throw new Error('Too many objects under a backup prefix');
}
