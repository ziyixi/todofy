/**
 * Daily D1 -> R2 backup, run by the coordinator's alarm loop (core/backup.ts has the layout).
 */
import { DAY, HOUR, MINUTE } from '../core/backoff.ts';
import * as layout from '../core/backup.ts';
import { Step } from '../core/metrics.ts';
import * as sql from '../core/sql/backup.ts';
import { integer, type Env } from '../env.ts';
import { writePoint } from './metrics.ts';
import { asStr, errorName, nowMs, nowS } from './util.ts';

export const DO_SCHEMA = [
  'CREATE TABLE IF NOT EXISTS backup_state (id INTEGER PRIMARY KEY CHECK (id = 1), doc TEXT NOT NULL)',
] as const;

export const LEASE = 30 * MINUTE;
export const CONTINUE_MS = 1000;
export const ERROR_RETRY_MS = MINUTE * 1000;
export const MAX_ERRORS = 3;
export const FAILED_RETRY = 6 * HOUR;
export const MAX_FAILED_JOBS = 3;
export const DEFAULT_QUERY_BUDGET = 30;
export const RAW_BUDGET = 24 << 20;
export const WALL_BUDGET_MS = 15_000;
export const MAX_LIST_PAGES = 10;
export const STORAGE_ERROR = 'storage_error';
export const LEASE_EXPIRED = 'lease_expired';

interface BackupCursor {
  table: string;
  max_rid: number;
  columns: string[];
  last_rid: number;
  done: boolean;
  parts: layout.PartEntry[];
}

interface BackupJob {
  prefix: string;
  started_at: number;
  planned: boolean;
  schema_version: string;
  errors: number;
  cursors: BackupCursor[];
}

interface BackupState {
  next_run: number;
  failed_jobs: number;
  last_status: string;
  last_backup_at: number;
  last_key: string;
  last_bytes: number;
  last_rows: number;
  failed_at: number;
  error_code: string;
  job: BackupJob | null;
}

interface Budget {
  queries: number;
  readonly deadlineMs: number;
  rawBytes: number;
}

function emptyState(): BackupState {
  return {
    next_run: 0,
    failed_jobs: 0,
    last_status: 'never',
    last_backup_at: 0,
    last_key: '',
    last_bytes: 0,
    last_rows: 0,
    failed_at: 0,
    error_code: '',
    job: null,
  };
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function parseCursor(value: unknown): BackupCursor | null {
  if (!isRecord(value)) return null;
  const { table, max_rid, columns, last_rid = 0, done = false, parts = [] } = value;
  if (
    typeof table !== 'string' ||
    typeof max_rid !== 'number' ||
    !Array.isArray(columns) ||
    !columns.every((c) => typeof c === 'string') ||
    typeof last_rid !== 'number' ||
    typeof done !== 'boolean' ||
    !Array.isArray(parts)
  ) {
    return null;
  }
  return {
    table,
    max_rid,
    columns: [...columns],
    last_rid,
    done,
    parts: parts as layout.PartEntry[],
  };
}

function parseJob(value: unknown): BackupJob | null {
  if (!isRecord(value) || !Array.isArray(value['cursors'])) return null;
  const cursors: BackupCursor[] = [];
  for (const item of value['cursors']) {
    const cursor = parseCursor(item);
    if (cursor === null || sql.TABLES[cursor.table] === undefined) return null;
    cursors.push(cursor);
  }
  if (typeof value['prefix'] !== 'string' || typeof value['started_at'] !== 'number') return null;
  return {
    prefix: value['prefix'],
    started_at: value['started_at'],
    planned: Boolean(value['planned']),
    schema_version: typeof value['schema_version'] === 'string' ? value['schema_version'] : '',
    errors: typeof value['errors'] === 'number' ? value['errors'] : 0,
    cursors,
  };
}

function loadState(store: SqlStorage): BackupState {
  const rows = store.exec('SELECT doc FROM backup_state WHERE id = 1').toArray();
  const first = rows[0];
  if (first === undefined || typeof first['doc'] !== 'string') return emptyState();
  try {
    const doc: unknown = JSON.parse(first['doc']);
    if (!isRecord(doc) || !('job' in doc)) return emptyState();
    const base = emptyState();
    const state: BackupState = {
      next_run: typeof doc['next_run'] === 'number' ? doc['next_run'] : base.next_run,
      failed_jobs: typeof doc['failed_jobs'] === 'number' ? doc['failed_jobs'] : base.failed_jobs,
      last_status: typeof doc['last_status'] === 'string' ? doc['last_status'] : base.last_status,
      last_backup_at: typeof doc['last_backup_at'] === 'number' ? doc['last_backup_at'] : base.last_backup_at,
      last_key: typeof doc['last_key'] === 'string' ? doc['last_key'] : base.last_key,
      last_bytes: typeof doc['last_bytes'] === 'number' ? doc['last_bytes'] : base.last_bytes,
      last_rows: typeof doc['last_rows'] === 'number' ? doc['last_rows'] : base.last_rows,
      failed_at: typeof doc['failed_at'] === 'number' ? doc['failed_at'] : base.failed_at,
      error_code: typeof doc['error_code'] === 'string' ? doc['error_code'] : base.error_code,
      job: doc['job'] === null ? null : parseJob(doc['job']),
    };
    return state;
  } catch {
    return emptyState();
  }
}

function saveState(store: SqlStorage, state: BackupState): void {
  store.exec(
    'INSERT INTO backup_state (id, doc) VALUES (1, ?) ON CONFLICT (id) DO UPDATE SET doc = excluded.doc',
    JSON.stringify(state),
  );
}

function log(fields: Record<string, unknown>): void {
  console.log(JSON.stringify({ backup: fields }));
}

function isHolding(state: BackupState, now: number): boolean {
  return state.job !== null && now - state.job.started_at <= LEASE;
}

function dueTime(state: BackupState, now: number): number {
  const tomorrow = layout.nextRun(now, true);
  if (state.next_run <= tomorrow) return state.next_run;
  return Math.max(tomorrow - DAY, layout.nextRun(state.last_backup_at, true));
}

export function holdsLedger(env: Env, store: SqlStorage, now: number): boolean {
  return env.BACKUPS !== undefined && isHolding(loadState(store), now);
}

export function nextBackupRun(env: Env, store: SqlStorage): number | null {
  return env.BACKUPS === undefined ? null : dueTime(loadState(store), nowS());
}

export function lastBackupAt(store: SqlStorage): number | null {
  return loadState(store).last_backup_at || null;
}

export function lastComplete(store: SqlStorage): readonly [string, number] | null {
  const state = loadState(store);
  return state.last_key && state.last_backup_at ? [state.last_key, state.last_backup_at] : null;
}

export interface BackupStatusFacts {
  readonly bound: boolean;
  readonly active: boolean;
  readonly status: string;
  readonly last_backup_at: number | null;
}

export function backupStatusFacts(env: Env, store: SqlStorage, now: number): BackupStatusFacts {
  const state = loadState(store);
  const bound = env.BACKUPS !== undefined;
  const active = bound && isHolding(state, now);
  return {
    bound,
    active,
    status: !bound ? 'disabled' : active ? 'running' : state.last_status,
    last_backup_at: state.last_backup_at || null,
  };
}

export interface BackupOverview {
  readonly status: string;
  readonly last_backup_at: string | null;
  readonly last_backup_key: string | null;
  readonly last_backup_bytes: number;
  readonly last_backup_rows: number;
  readonly last_failure_at: string | null;
  readonly last_error_code: string | null;
  readonly next_backup_at: string | null;
}

export function backupOverview(env: Env, store: SqlStorage, now: number): BackupOverview {
  const state = loadState(store);
  const at = (seconds: number): string | null => (seconds ? layout.timestamp(seconds) : null);
  const status = env.BACKUPS === undefined ? 'disabled' : isHolding(state, now) ? 'running' : state.last_status;
  return {
    status,
    last_backup_at: at(state.last_backup_at),
    last_backup_key: state.last_key || null,
    last_backup_bytes: state.last_bytes,
    last_backup_rows: state.last_rows,
    last_failure_at: at(state.failed_at),
    last_error_code: state.error_code || null,
    next_backup_at: status === 'disabled' || status === 'running' ? null : at(Math.max(dueTime(state, now), now)),
  };
}

function budgetLeft(budget: Budget): boolean {
  return budget.queries > 0 && budget.rawBytes > 0 && nowMs() < budget.deadlineMs;
}

function plannedTable(cursor: BackupCursor): sql.BackupTable {
  const table = sql.TABLES[cursor.table];
  if (table === undefined) throw new Error(`unknown backup table: ${cursor.table}`);
  return { ...table, columns: [...cursor.columns] };
}

async function planJob(env: Env, job: BackupJob): Promise<void> {
  const statements = [
    env.DB.prepare(sql.SCHEMA_VERSION),
    ...sql.TABLE_LIST.map((t) => env.DB.prepare(sql.maxRowid(t))),
  ];
  const results = await env.DB.batch<Record<string, unknown>>(statements);
  job.schema_version = asStr(results[0]?.results[0]?.['name']);
  sql.TABLE_LIST.forEach((table, index) => {
    const n = Number(results[index + 1]?.results[0]?.['n'] ?? 0);
    job.cursors.push({
      table: table.name,
      max_rid: Math.trunc(n),
      columns: [...table.columns],
      last_rid: 0,
      done: false,
      parts: [],
    });
  });
  job.planned = true;
  log({ planned: job.prefix, tables: job.cursors.length });
}

async function fetchDeferred(
  db: D1Database,
  table: sql.BackupTable,
  rows: readonly Record<string, unknown>[],
  budget: Budget,
): Promise<Map<number, unknown>> {
  const values = new Map<number, unknown>();
  if (table.deferred === undefined) return values;
  const rids = rows.filter((row) => Boolean(row['_deferred'])).map((row) => Math.trunc(Number(row['_rid'])));
  if (rids.length === 0) return values;
  budget.queries -= 1;
  const found = (
    await db
      .prepare(sql.deferred(table, rids.length))
      .bind(...rids)
      .all()
  ).results;
  for (const row of found) {
    values.set(Math.trunc(Number(row['_rid'])), row['value']);
  }
  return values;
}

async function exportPart(
  db: D1Database,
  bucket: R2Bucket,
  prefix: string,
  cursor: BackupCursor,
  budget: Budget,
): Promise<void> {
  const table = plannedTable(cursor);
  const part = new layout.Part();
  let last = cursor.last_rid;
  let done = false;
  while (!done && budgetLeft(budget)) {
    budget.queries -= 1;
    const rows = (await db.prepare(sql.page(table)).bind(last, cursor.max_rid, table.pageRows).all()).results;
    done = rows.length < table.pageRows;
    const groups =
      table.deferred !== undefined
        ? [...layout.slices(rows, (row) => Boolean(row['_deferred']), sql.DEFERRED_ROWS)]
        : [rows];
    for (let index = 0; index < groups.length; index += 1) {
      const group = groups[index];
      if (!group || group.length === 0) continue;
      const deferredMap = await fetchDeferred(db, table, group, budget);
      const before = part.rawBytes;
      for (const row of group) {
        const rid = Math.trunc(Number(row['_rid']));
        await part.add(
          table.columns.map((name) => (name === table.deferred ? (deferredMap.get(rid) ?? null) : (row[name] ?? null))),
        );
      }
      budget.rawBytes -= part.rawBytes - before;
      last = Math.trunc(Number(group[group.length - 1]?.['_rid'] ?? last));
      if (index + 1 < groups.length && !budgetLeft(budget)) {
        done = false;
        break;
      }
    }
  }
  if (part.rows > 0) {
    const { data, sha256 } = await part.finish();
    const key = layout.partKey(prefix, table.name, cursor.parts.length + 1);
    await bucket.put(key, data, {
      httpMetadata: { contentType: 'application/gzip' },
      customMetadata: { sha256 },
    });
    cursor.parts.push({ key, rows: part.rows, bytes: data.byteLength, sha256 });
  }
  cursor.last_rid = last;
  cursor.done = done;
}

async function deletePrefix(bucket: R2Bucket, prefix: string): Promise<void> {
  for (let page = 0; page < MAX_LIST_PAGES; page += 1) {
    const listed = await bucket.list({ prefix, limit: 1000 });
    const keys = listed.objects.map((item) => item.key);
    if (keys.length > 0) await bucket.delete(keys);
    if (!listed.truncated) return;
  }
  throw new Error('too many objects under a backup prefix');
}

export async function applyRetention(bucket: R2Bucket, current: string): Promise<void> {
  const listed = await bucket.list({ prefix: layout.BACKUP_ROOT, delimiter: '/' });
  const prefixes = [...listed.delimitedPrefixes];
  const complete = new Set<string>();
  for (const prefix of prefixes) {
    if (prefix < current && (await bucket.head(prefix + layout.MANIFEST)) !== null) {
      complete.add(prefix);
    }
  }
  for (const prefix of layout.expiredPrefixes(prefixes, complete, current)) {
    await deletePrefix(bucket, prefix);
    log({ deleted: prefix });
  }
}

async function finishJob(bucket: R2Bucket, state: BackupState, job: BackupJob, now: number): Promise<void> {
  const finished = nowS();
  const tables = job.cursors.map((cursor) => {
    const table = plannedTable(cursor);
    return layout.tableEntry({
      name: table.name,
      columns: table.columns,
      key: table.key,
      maxRowid: cursor.max_rid,
      parts: cursor.parts,
    });
  });
  const data = layout.manifest({
    startedAt: job.started_at,
    finishedAt: finished,
    schemaVersion: job.schema_version,
    tables,
  });
  await bucket.put(job.prefix + layout.MANIFEST, data, { httpMetadata: { contentType: 'application/json' } });
  state.job = null;
  state.failed_jobs = 0;
  state.last_status = 'ok';
  state.error_code = '';
  state.last_backup_at = finished;
  state.last_key = job.prefix;
  state.last_bytes = tables.reduce((sum, t) => sum + t.bytes, 0) + data.byteLength;
  state.last_rows = tables.reduce((sum, t) => sum + t.rows, 0);
  state.next_run = layout.nextRun(now, true);
  log({ done: job.prefix, rows: state.last_rows, bytes: state.last_bytes });
  try {
    await applyRetention(bucket, job.prefix);
  } catch (error) {
    log({ retention_error: errorName(error) });
  }
}

function failJob(state: BackupState, now: number, code: string): void {
  log({ failed: code, prefix: state.job?.prefix ?? '' });
  state.job = null;
  state.failed_jobs += 1;
  state.last_status = 'failed';
  state.failed_at = now;
  state.error_code = code;
  state.next_run = state.failed_jobs < MAX_FAILED_JOBS ? now + FAILED_RETRY : layout.nextRun(now);
}

export async function runBackup(env: Env, store: SqlStorage, now: number, mayStart = true): Promise<number | null> {
  const bucket = env.BACKUPS;
  if (bucket === undefined) return null;
  const state = loadState(store);
  if (state.job === null) {
    if (dueTime(state, now) > now || !mayStart) return null;
    state.job = {
      prefix: layout.jobPrefix(now),
      started_at: now,
      planned: false,
      schema_version: '',
      errors: 0,
      cursors: [],
    };
  }
  const job = state.job;
  let retryMs = CONTINUE_MS;
  const step = !job.planned ? 'plan' : job.cursors.some((c) => !c.done) ? 'export' : 'finish';
  try {
    if (step === 'plan') {
      await planJob(env, job);
    } else if (step === 'export') {
      const budget: Budget = {
        queries: integer(env, 'BACKUP_QUERY_BUDGET', DEFAULT_QUERY_BUDGET),
        deadlineMs: nowMs() + WALL_BUDGET_MS,
        rawBytes: RAW_BUDGET,
      };
      for (const cursor of job.cursors) {
        if (!cursor.done && budgetLeft(budget)) {
          await exportPart(env.DB, bucket, job.prefix, cursor, budget);
        }
      }
    } else {
      await finishJob(bucket, state, job, now);
    }
    job.errors = 0;
  } catch (error) {
    job.errors += 1;
    retryMs = ERROR_RETRY_MS;
    log({ error: errorName(error), step, errors: job.errors });
    if (job.errors >= MAX_ERRORS) failJob(state, now, STORAGE_ERROR);
  }
  const currentJob = (): BackupJob | null => state.job;
  if (currentJob() !== null && !isHolding(state, nowS())) failJob(state, now, LEASE_EXPIRED);
  saveState(store, state);
  if (currentJob() === null) {
    writePoint(env, {
      step: Step.BACKUP,
      outcome: state.last_status,
      code: state.error_code,
      upstreamMs: nowMs() - job.started_at * 1000,
    });
    return null;
  }
  return nowMs() + retryMs;
}
