/**
 * Tasks' daily backup (src/backup-runner.ts) on real D1 and R2 at fixed clocks, with the object's storage as a Map,
 * and backup_now's manual job beside it; then the jobs object running it from its Alarm, Ops reporting it and
 * tools/backup-restore.ts restoring it with wrangler into a new local D1, as docs/backup.md rehearses. Synthetic rows
 * only.
 */
import { execFileSync, spawnSync } from 'node:child_process';
import { createHash, randomUUID } from 'node:crypto';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { gunzipSync } from 'node:zlib';
import { Severity } from '@ziyixi/proto/ops/v1/ops_pb';
import { afterAll, beforeAll, expect, test } from 'vitest';
import { BACKUP_TABLES, PLAN_STATEMENTS } from '../../src/backup.ts';
import {
  BACKUP_FORMAT,
  BACKUP_STALE_MS,
  backupNowRefusal,
  backupOps,
  backupStatus,
  CONTINUE_MS,
  ERROR_RETRY_MS,
  FAILED_RETRY_MS,
  LATEST,
  MANIFEST,
  MANUAL_ROOT,
  MAX_FAILED_JOBS,
  manualProgress,
  KEEP_RECENT,
  KEEP_WEEKS,
  nextRun,
  QUERY_BUDGET,
  retainedBackups,
  runBackup,
  startManualBackup,
  type BackupPart,
  type BackupState,
  type BackupStore,
} from '../../src/backup-runner.ts';
import type { Env } from '../../src/env.ts';
import { saveBucket, wranglerThroughFiles } from '../../../../tools/worker-test/wrangler-files.mts';
import { measuredReads, startHarness, type Harness } from './harness.ts';

const HERE = dirname(fileURLToPath(import.meta.url));
const TOOL = join(HERE, '../../../tools/backup-restore.ts');
const WRANGLER = process.env.BAZEL_WRANGLER
  ? resolve(process.env.TEST_SRCDIR ?? '', process.env.TEST_WORKSPACE ?? '', process.env.BAZEL_WRANGLER)
  : join(HERE, '../../node_modules/.bin/wrangler');
const DAY = 86_400_000;
/** A day's 10:00 UTC, the daily slot (a Sunday). */
const SLOT = Date.parse('2026-10-25T10:00:00Z');
/** More tasks than one step's pages hold: 1,600 rows are 16 pages of 100. */
const TASK_ROWS = 1600;

let harness: Harness;
let bucket: R2Bucket;
beforeAll(async () => {
  harness = await startHarness({ backups: true });
  bucket = (await harness.mf.getR2Bucket('BACKUPS', 'tasks')) as unknown as R2Bucket;
  await harness.db.batch([
    harness.db.prepare("INSERT INTO projects(id,title,created_at,updated_at) VALUES('work','Synthetic work',1,1)"),
    harness.db.prepare("INSERT INTO labels(id,title,created_at,updated_at) VALUES('l1','synthetic',1,1)"),
    harness.db
      .prepare(
        `INSERT INTO tasks(id,title,description,project_id,label_ids,sort_order,created_at,updated_at)
        SELECT printf('t%04d',value),'Synthetic task '||value,'it''s “quoted” 汉字'||char(10)||value,'work','["l1"]',
        value+0.5,value,value FROM json_each(?)`,
      )
      .bind(JSON.stringify(Array.from({ length: TASK_ROWS }, (_, index) => index))),
    harness.db.prepare(
      "INSERT INTO completions(id,task_id,title,completed_at,project_id) VALUES('c1','t0001','Synthetic task 1',5,'work')",
    ),
    harness.db.prepare(
      "INSERT INTO gtd_days(day,scope,open,age_0_7,age_8_14,age_15_30,age_31_plus,oldest_days,overdue,undated,computed_at) VALUES('2026-10-24','all',2,2,0,0,0,1,0,2,4)",
    ),
  ]);
});
afterAll(async () => {
  await harness.dispose();
});

/** The object's storage: values are copied in and out, as Durable Object storage does. */
class Store implements BackupStore {
  readonly values = new Map<string, unknown>();
  get<T>(key: string): Promise<T | undefined> {
    return Promise.resolve(structuredClone(this.values.get(key)) as T | undefined);
  }
  put(key: string, value: unknown): Promise<void> {
    this.values.set(key, structuredClone(value));
    return Promise.resolve();
  }
  get state(): BackupState {
    return this.values.get('backup') as BackupState;
  }
}
function env(overrides: Partial<Env> = {}): Env {
  return { DB: harness.db, BACKUPS: bucket, ...overrides } as unknown as Env;
}
/** Steps the job at `now` until it ends: the number of steps. */
async function finish(store: Store, now: number, environment = env()): Promise<number> {
  for (let steps = 1; steps < 100; steps++) {
    await runBackup(environment, store, now);
    if (!store.state.job) return steps;
  }
  throw new Error('The job did not end');
}
async function json<T>(key: string): Promise<T> {
  const object = await bucket.get(key);
  if (!object) throw new Error(`Missing ${key}`);
  return (await object.json()) as T;
}
interface Manifest {
  format: string;
  started_at: string;
  created_at: string;
  tasks: {
    schema_version: string;
    change_sequence: { start: number; end: number };
    tables: { name: string; columns: string[]; key: string[]; max_rowid: number; rows: number; parts: BackupPart[] }[];
  };
}
/** A table's rows as its parts hold them, each part checked against its SHA-256. */
async function partRows(parts: BackupPart[]): Promise<unknown[][]> {
  const rows: unknown[][] = [];
  for (const part of parts) {
    const object = await bucket.get(part.key);
    if (!object) throw new Error(`Missing ${part.key}`);
    const data = new Uint8Array(await object.arrayBuffer());
    expect(createHash('sha256').update(data).digest('hex'), part.key).toBe(part.sha256);
    expect(object.customMetadata?.sha256).toBe(part.sha256);
    const lines = new TextDecoder().decode(gunzipSync(data)).split('\n').filter(Boolean);
    expect(lines, part.key).toHaveLength(part.rows);
    rows.push(...lines.map((line) => JSON.parse(line) as unknown[]));
  }
  return rows;
}

test('a job plans, writes one part per table and step, then its manifest and latest.json', async () => {
  const store = new Store();
  // Without a state the job is due at once, so Home's status brings the Alarm forward.
  expect(await backupStatus(env(), store, SLOT)).toEqual({
    facts: { status: 'never', last_backup_at: null, since: null },
    due: 0,
  });
  // The first step only plans, in one batch; nothing is stored yet.
  const planning = measuredReads(harness.db);
  expect(await runBackup(env({ DB: planning.db }), store, SLOT)).toBe(SLOT + CONTINUE_MS);
  expect(planning.metrics.statements).toBe(PLAN_STATEMENTS);
  expect(store.state.job?.prefix).toBe('backups/2026-10-25T100000Z/');
  expect((await bucket.list({ prefix: 'backups/' })).objects).toEqual([]);
  // A running job keeps its own pace: the status does not bring its next step forward.
  expect(await backupStatus(env(), store, SLOT)).toEqual({
    facts: { status: 'running', last_backup_at: null, since: SLOT },
    due: Infinity,
  });
  // Every later step stays within its statement budget.
  let next = SLOT + CONTINUE_MS;
  for (let steps = 0; next === SLOT + CONTINUE_MS; steps++) {
    expect(steps).toBeLessThan(20);
    const step = measuredReads(harness.db);
    next = await runBackup(env({ DB: step.db }), store, SLOT);
    expect(step.metrics.statements).toBeLessThanOrEqual(QUERY_BUDGET);
  }
  // Done: the next job is the next day's.
  expect(next).toBe(SLOT + DAY);
  expect(nextRun(SLOT, true)).toBe(next);
  expect(nextRun(SLOT - 1)).toBe(SLOT);
  expect(nextRun(SLOT + 1)).toBe(SLOT + DAY);
  expect(nextRun(SLOT - 9 * 3_600_000, true)).toBe(SLOT + DAY);
  expect(store.state).toMatchObject({ status: 'ok', last_backup_at: SLOT, failed_jobs: 0, job: null });
  expect((await backupStatus(env(), store, SLOT)).due).toBe(SLOT + DAY);

  expect(await json(LATEST)).toEqual({ key: 'backups/2026-10-25T100000Z/' });
  const manifest = await json<Manifest>(`backups/2026-10-25T100000Z/${MANIFEST}`);
  expect(manifest).toMatchObject({ format: BACKUP_FORMAT, started_at: '2026-10-25T10:00:00Z' });
  expect(manifest.tasks.schema_version).toMatch(/^\d{4}_.*\.sql$/);
  expect(manifest.tasks.change_sequence.start).toBe(manifest.tasks.change_sequence.end);
  expect(manifest.tasks.tables.map((table) => table.name)).toEqual(BACKUP_TABLES.map((table) => table.name));
  for (const table of manifest.tasks.tables) {
    const stored = await harness.db
      .prepare(`SELECT ${table.columns.join(',')} FROM ${table.name} ORDER BY rowid`)
      .raw();
    expect(await partRows(table.parts), table.name).toEqual(stored);
    expect(table.rows, table.name).toBe(stored.length);
  }
  // 16 pages of tasks: the first step that reads them stops at its budget, the next one finishes them.
  const tasks = manifest.tasks.tables.find((table) => table.name === 'tasks');
  expect(tasks?.parts.length).toBeGreaterThan(1);
  expect(tasks?.rows).toBe(TASK_ROWS);
  // Not due again before the next day's slot.
  expect(await runBackup(env(), store, SLOT + 3_600_000)).toBe(SLOT + DAY);
});

test('a failed step repeats its pages; three in a row fail the job, which is tried again later', async () => {
  let failures = 0;
  const flaky = {
    put: (...args: Parameters<R2Bucket['put']>) => {
      if (failures > 0) {
        failures--;
        return Promise.reject(new Error('Synthetic R2 failure'));
      }
      return bucket.put(...args);
    },
    get: bucket.get.bind(bucket),
    head: bucket.head.bind(bucket),
    list: bucket.list.bind(bucket),
    delete: bucket.delete.bind(bucket),
  } as unknown as R2Bucket;
  const at = SLOT + 7 * DAY;
  const store = new Store();
  await runBackup(env({ BACKUPS: flaky }), store, at); // the plan
  failures = 1;
  expect(await runBackup(env({ BACKUPS: flaky }), store, at)).toBe(at + ERROR_RETRY_MS);
  expect(store.state.job?.errors).toBe(1);
  expect(store.state.job?.cursors.every((cursor) => cursor.parts.length === 0)).toBe(true);
  await finish(store, at, env({ BACKUPS: flaky }));
  const manifest = await json<Manifest>(`${store.state.last_key}${MANIFEST}`);
  const tasks = manifest.tasks.tables.find((table) => table.name === 'tasks');
  expect((await partRows(tasks?.parts ?? [])).length).toBe(TASK_ROWS);

  const failing = new Store();
  const later = at + 60_000;
  failures = Infinity;
  await runBackup(env({ BACKUPS: flaky }), failing, later); // the plan reads D1 only
  for (let step = 1; step <= 3; step++) await runBackup(env({ BACKUPS: flaky }), failing, later);
  expect(failing.state).toMatchObject({ status: 'failed', error_code: 'storage_error', failed_jobs: 1, job: null });
  expect(failing.state.next_run).toBe(later + FAILED_RETRY_MS);
  expect((await backupStatus(env(), failing, later)).facts).toMatchObject({ status: 'failed', last_backup_at: null });
  failures = 0;
});

test('the newest seven complete backups and the newest of six ISO weeks stay; others and incomplete leftovers go', async () => {
  // The earlier tests left complete backups on 25 October and 1 November. Older ones: some days apart, two on one day,
  // a failed job's parts among them, and one long gone by.
  const older = [
    'backups/2020-01-04T100000Z/',
    'backups/2026-09-01T100000Z/',
    'backups/2026-09-30T100000Z/',
    'backups/2026-10-02T100000Z/',
    'backups/2026-10-05T100000Z/',
    'backups/2026-10-14T100000Z/',
    'backups/2026-10-15T100000Z/',
    'backups/2026-10-15T160000Z/',
    'backups/2026-11-05T100000Z/',
    'backups/2026-11-06T100000Z/',
    'backups/2026-11-07T100000Z/',
  ];
  const incomplete = ['backups/2026-10-16T100000Z/', 'backups/2026-11-07T160000Z/'];
  for (const prefix of older) {
    await bucket.put(`${prefix}${MANIFEST}`, '{}');
    await bucket.put(`${prefix}tasks/00001.ndjson.gz`, 'x');
  }
  for (const prefix of incomplete) await bucket.put(`${prefix}tasks/00001.ndjson.gz`, 'x');
  const store = new Store();
  await finish(store, SLOT + 14 * DAY);
  expect(store.state.last_key).toBe('backups/2026-11-08T100000Z/');
  // The newest seven: 8, 7, 6, 5 and 1 November, 25 October and the later one of 15 October. ISO weeks: 2026-W45
  // (8 November), W44 (1 November), W43 (25 October), W42 (15 October, the later one), W41 (5 October) and W40
  // (2 October).
  expect((await bucket.list({ prefix: 'backups/', delimiter: '/' })).delimitedPrefixes).toEqual([
    'backups/2026-10-02T100000Z/',
    'backups/2026-10-05T100000Z/',
    'backups/2026-10-15T160000Z/',
    'backups/2026-10-25T100000Z/',
    'backups/2026-11-01T100000Z/',
    'backups/2026-11-05T100000Z/',
    'backups/2026-11-06T100000Z/',
    'backups/2026-11-07T100000Z/',
    'backups/2026-11-08T100000Z/',
  ]);
  for (const prefix of incomplete) expect((await bucket.list({ prefix })).objects).toEqual([]);
});

test('the retention keeps two backups of a day among the newest, and a week by the ISO week of its start', () => {
  const days = (count: number, from: string) =>
    Array.from(
      { length: count },
      (_, index) => `backups/${new Date(Date.parse(from) - index * DAY).toISOString().slice(0, 10)}T100000Z/`,
    );
  // Daily for 60 days: the last seven, then each ISO week's Sunday (its newest day) back to the sixth week.
  const daily = days(60, '2026-11-25T00:00:00Z');
  expect([...retainedBackups(daily)].sort()).toEqual(
    [
      ...days(7, '2026-11-25T00:00:00Z'),
      'backups/2026-11-15T100000Z/',
      'backups/2026-11-08T100000Z/',
      'backups/2026-11-01T100000Z/',
      'backups/2026-10-25T100000Z/',
    ].sort(),
  );
  // Two backups of one day (a job after the object lost its state) are two of the newest seven.
  const today = ['backups/2026-11-24T100000Z/', 'backups/2026-11-24T160000Z/'];
  expect([...retainedBackups([...today, ...days(10, '2026-11-23T00:00:00Z')])].sort()).toEqual(
    [...today, ...days(5, '2026-11-23T00:00:00Z'), 'backups/2026-11-15T100000Z/'].sort(),
  );
  // Past the seven, a week is its ISO week: 2026's week 53 runs from 28 December to 3 January, and 2027's week 1
  // starts on 4 January, so 4 January shares a week with the ones kept and 28 December one with 3 January.
  expect(
    [
      ...retainedBackups([
        ...days(8, '2027-01-11T00:00:00Z'),
        'backups/2027-01-03T100000Z/',
        'backups/2026-12-28T100000Z/',
      ]),
    ].sort(),
  ).toEqual([...days(7, '2027-01-11T00:00:00Z'), 'backups/2027-01-03T100000Z/'].sort());
  expect(KEEP_RECENT).toBe(7);
  expect(KEEP_WEEKS).toBe(6);
  expect(retainedBackups([]).size).toBe(0);
});

test('Ops reports the age of the last backup, a stale one and a failed job', () => {
  const now = SLOT + DAY;
  expect(backupOps(null, now)).toEqual({ counters: {}, signals: [], lastBackupAt: null });
  expect(backupOps({ status: 'never', last_backup_at: null, since: null }, now).signals).toEqual([]);
  expect(backupOps({ status: 'ok', last_backup_at: SLOT, since: SLOT - 30 * DAY }, now)).toEqual({
    counters: { backup_age_seconds: 86_400 },
    signals: [],
    lastBackupAt: '2026-10-25T10:00:00.000Z',
  });
  expect(BACKUP_STALE_MS).toBe(3 * DAY);
  const stale = backupOps({ status: 'failed', last_backup_at: now - BACKUP_STALE_MS - 1000, since: 0 }, now);
  expect(stale.signals).toEqual([
    { code: 'backup_stale', severity: Severity.CRITICAL, metrics: { age_seconds: 3 * 86_400 + 1, has_backup: 1 } },
    { code: 'backup_failed', severity: Severity.WARNING, metrics: {} },
  ]);
  // Before a first complete backup, from the first step on.
  expect(backupOps({ status: 'running', last_backup_at: null, since: now - DAY }, now).signals).toEqual([]);
  expect(backupOps({ status: 'failed', last_backup_at: null, since: now - 4 * DAY }, now).signals).toEqual([
    { code: 'backup_stale', severity: Severity.CRITICAL, metrics: { has_backup: 0 } },
    { code: 'backup_failed', severity: Severity.WARNING, metrics: {} },
  ]);
});

test('a manual job stores under manual/, keeps only the newest manual backup, sets the status and leaves the daily schedule', async () => {
  const daily = await bucket.list({ prefix: 'backups/', delimiter: '/' });
  const manual = async () => (await bucket.list({ prefix: MANUAL_ROOT, delimiter: '/' })).delimitedPrefixes;
  const hour = 3_600_000;
  const next = SLOT + 16 * DAY;
  const at = SLOT + 15 * DAY;
  const store = new Store();
  const signals = async (now: number) =>
    backupOps((await backupStatus(env(), store, now)).facts, now).signals.map((signal) => signal.code);
  // The daily state after failed jobs in a row (the next one at the next day's 10:00), the last complete backup more
  // than three days old: backup_stale and backup_failed.
  store.values.set('backup', {
    since: SLOT,
    next_run: next,
    failed_jobs: MAX_FAILED_JOBS,
    status: 'failed',
    last_backup_at: at - BACKUP_STALE_MS - 1000,
    last_key: 'backups/2026-11-01T100000Z/',
    error_code: 'storage_error',
    job: null,
  } satisfies BackupState);
  expect(await signals(at)).toEqual(['backup_stale', 'backup_failed']);
  store.values.set('backup', startManualBackup(store.state, 'op-2026-11-09-00000001', at));
  expect(manualProgress(store.state, 'op-2026-11-09-00000001')).toEqual({ state: 'queued' });
  expect(await runBackup(env(), store, at)).toBe(at + CONTINUE_MS); // the plan
  expect(manualProgress(store.state, 'op-2026-11-09-00000001')).toEqual({ state: 'running' });
  await finish(store, at);
  const first = `${MANUAL_ROOT}2026-11-09T100000Z/`;
  // Complete: the last backup and latest.json, its counts on the run, both signals clear; the daily schedule and its
  // failed jobs as they were.
  const total = (await harness.db.prepare('SELECT count(*) AS n FROM tasks').first<number>('n')) ?? 0;
  expect(store.state).toMatchObject({
    status: 'ok',
    error_code: '',
    last_backup_at: at,
    last_key: first,
    next_run: next,
    failed_jobs: MAX_FAILED_JOBS,
    job: null,
  });
  expect(await signals(at)).toEqual([]);
  expect(store.state.manual).toMatchObject({ run_id: 'op-2026-11-09-00000001', outcome: 'succeeded', finished_at: at });
  expect(store.state.manual?.tables).toBe(BACKUP_TABLES.length);
  expect(await json(LATEST)).toEqual({ key: first });
  const manifest = await json<Manifest>(`${first}${MANIFEST}`);
  const tasks = manifest.tasks.tables.find((table) => table.name === 'tasks');
  expect((await partRows(tasks?.parts ?? [])).length).toBe(total);
  expect(tasks?.parts.every((part) => part.key.startsWith(first))).toBe(true);
  expect(store.state.manual?.rows).toBe(manifest.tasks.tables.reduce((sum, table) => sum + table.rows, 0));
  expect(manualProgress(store.state, 'op-2026-11-09-00000001')).toEqual({
    state: 'succeeded',
    counters: { tables: BACKUP_TABLES.length, rows: store.state.manual?.rows, bytes: store.state.manual?.bytes },
    finishedAt: at,
  });
  expect(await runBackup(env(), store, at + 1000)).toBe(next);
  expect(backupNowRefusal(env(), {}, { state: store.state, startedToday: 0, now: at + 1000 })).toBe('recent_backup');
  expect((await bucket.list({ prefix: 'backups/', delimiter: '/' })).delimitedPrefixes).toEqual(
    daily.delimitedPrefixes,
  );

  // A later manual backup replaces it.
  store.values.set('backup', startManualBackup(store.state, 'op-2026-11-09-00000002', at + 2 * hour));
  await finish(store, at + 2 * hour);
  expect(await manual()).toEqual([`${MANUAL_ROOT}2026-11-09T120000Z/`]);
  expect(await json(LATEST)).toEqual({ key: `${MANUAL_ROOT}2026-11-09T120000Z/` });

  // A manual job that fails after its first parts: its run's code and backup_failed; the daily schedule and its
  // failed jobs stay, and its parts until the next complete backup.
  let failing = false;
  const flaky = {
    put: (...args: Parameters<R2Bucket['put']>) =>
      failing ? Promise.reject(new Error('Synthetic R2 failure')) : bucket.put(...args),
    get: bucket.get.bind(bucket),
    head: bucket.head.bind(bucket),
    list: bucket.list.bind(bucket),
    delete: bucket.delete.bind(bucket),
  } as unknown as R2Bucket;
  const before = store.state;
  store.values.set('backup', startManualBackup(store.state, 'op-2026-11-09-00000003', at + 4 * hour));
  await runBackup(env({ BACKUPS: flaky }), store, at + 4 * hour); // the plan
  await runBackup(env({ BACKUPS: flaky }), store, at + 4 * hour); // the first parts
  failing = true;
  for (let step = 1; step <= 3; step++) await runBackup(env({ BACKUPS: flaky }), store, at + 4 * hour);
  failing = false;
  expect({ ...store.state, manual: null }).toEqual({
    ...before,
    status: 'failed',
    error_code: 'storage_error',
    manual: null,
  });
  expect(await signals(at + 4 * hour)).toEqual(['backup_failed']);
  expect(store.state.manual).toMatchObject({
    run_id: 'op-2026-11-09-00000003',
    outcome: 'failed',
    code: 'storage_error',
  });
  expect(manualProgress(store.state, 'op-2026-11-09-00000003')).toMatchObject({
    state: 'failed',
    code: 'storage_error',
  });
  expect(manualProgress(store.state, 'op-2026-11-09-00000002')).toEqual({ state: 'failed', code: 'run_lost' });
  expect(await manual()).toEqual([`${MANUAL_ROOT}2026-11-09T120000Z/`, `${MANUAL_ROOT}2026-11-09T140000Z/`]);

  // The daily job, due when it was, deletes the failed job's parts and keeps the newest complete manual backup; it
  // clears the failed jobs.
  expect(await finish(store, next)).toBeGreaterThan(1);
  expect(store.state).toMatchObject({
    status: 'ok',
    failed_jobs: 0,
    last_key: 'backups/2026-11-10T100000Z/',
    next_run: next + DAY,
  });
  expect(await signals(next)).toEqual([]);
  expect(await json(LATEST)).toEqual({ key: 'backups/2026-11-10T100000Z/' });
  expect(await manual()).toEqual([`${MANUAL_ROOT}2026-11-09T120000Z/`]);
});

test("a slot the weekly releases stored counts as the day's 10:00; the daily slots and retries stay", async () => {
  // The last weekly backup finished on Sunday 22 November and stored the next Sunday's slot. After the release that
  // backs up daily, the first daily job comes at 10:00 on the day of the release, at once when that has passed, and on
  // the Monday when the release comes that Sunday: never on 29 November.
  const hour = 3_600_000;
  const sunday = SLOT + 28 * DAY;
  const store = new Store();
  const weekly: BackupState = {
    since: SLOT,
    next_run: sunday + 7 * DAY,
    failed_jobs: 0,
    status: 'ok',
    last_backup_at: sunday + 60_000,
    last_key: 'backups/2026-11-22T100000Z/',
    error_code: '',
    job: null,
  };
  store.values.set('backup', weekly);
  const due = async (now: number) => (await backupStatus(env(), store, now)).due;
  expect(await due(sunday + 5 * hour)).toBe(sunday + DAY);
  expect(await due(sunday + DAY - 2 * hour)).toBe(sunday + DAY);
  expect(await due(sunday + 3 * DAY + 5 * hour)).toBe(sunday + 3 * DAY);
  expect(await runBackup(env(), store, sunday + DAY - 2 * hour)).toBe(sunday + DAY);
  expect(store.state.job).toBeNull();
  // The Alarm comes a little after 10:00: the job starts.
  expect(await runBackup(env(), store, sunday + DAY + 50)).toBe(sunday + DAY + 50 + CONTINUE_MS); // the plan
  expect(store.state.job?.prefix).toBe('backups/2026-11-23T100000Z/');
  // The slot stays stored until a daily job ends.
  expect(store.state.next_run).toBe(sunday + 7 * DAY);

  // What the daily code stores is left alone: the next day's slot after a backup that finished before 10:00 (no second
  // backup that day), and a failed job's retry.
  const early = sunday + DAY - 5 * hour;
  store.values.set('backup', { ...weekly, last_backup_at: early, next_run: nextRun(early, true) });
  expect(await due(early + hour)).toBe(sunday + 2 * DAY);
  expect(await runBackup(env(), store, sunday + DAY + 50)).toBe(sunday + 2 * DAY);
  expect(store.state.job).toBeNull();
  const failed = sunday + DAY + 5 * 60_000;
  store.values.set('backup', { ...weekly, status: 'failed', failed_jobs: 1, next_run: failed + FAILED_RETRY_MS });
  expect(await due(failed + hour)).toBe(failed + FAILED_RETRY_MS);
});

test('a daily job is stored before its first step reads D1, so a backup_now meanwhile finds it busy', async () => {
  const store = new Store();
  const at = SLOT + 28 * DAY;
  const seen: (string | null)[] = [];
  const db = {
    prepare: harness.db.prepare.bind(harness.db),
    batch: (statements: D1PreparedStatement[]) => {
      seen.push(
        store.state.job?.prefix ?? null,
        backupNowRefusal(env(), {}, { state: store.state, startedToday: 0, now: at }),
      );
      return harness.db.batch(statements);
    },
  } as unknown as D1Database;
  expect(await runBackup(env({ DB: db }), store, at)).toBe(at + CONTINUE_MS);
  expect(seen).toEqual(['backups/2026-11-22T100000Z/', 'busy']);
});

test('without the binding a stored manual job ends its run backup_unconfigured, and a daily job waits for it', async () => {
  const at = SLOT + 35 * DAY;
  const run = 'op-2026-11-29-00000004';
  const unbound = { DB: harness.db } as unknown as Env;
  const store = new Store();
  store.values.set('backup', startManualBackup(undefined, run, at));
  // A release removed the binding while the job was stored: its next Alarm ends the run and drops the job.
  expect(await runBackup(unbound, store, at + 1000)).toBe(Infinity);
  expect(store.state).toMatchObject({ status: 'never', next_run: 0, failed_jobs: 0, job: null });
  expect(manualProgress(store.state, run)).toEqual({
    state: 'failed',
    code: 'backup_unconfigured',
    finishedAt: at + 1000,
  });
  // A daily job stays stored without the binding and goes on once it is back.
  expect(await runBackup(env(), store, at + 2000)).toBe(at + 2000 + CONTINUE_MS); // the plan
  const prefix = 'backups/2026-11-29T100002Z/';
  expect(store.state.job?.prefix).toBe(prefix);
  expect(await runBackup(unbound, store, at + 3000)).toBe(Infinity);
  expect(store.state.job).toMatchObject({ prefix, planned: true, errors: 0 });
  await finish(store, at + 4000);
  expect(store.state).toMatchObject({ status: 'ok', last_key: prefix, last_backup_at: at + 4000, job: null });
});

// The whole rehearsal starts a process for each of the owner's commands: past two minutes on a busy runner.
const LONG = { timeout: 300_000 };

test("the jobs object runs the first backup from Home's status, Ops reports it, and it restores", LONG, async () => {
  const jobs = await harness.mf.getWorker('tasks-jobs');
  const before = (await (await jobs.fetch('https://jobs.internal/')).json()) as { backup: unknown };
  expect(before.backup).toEqual({ status: 'never', last_backup_at: null, since: null });
  const ops = await harness.mf.getWorker('tasks-ops');
  const started = Date.now();
  let status: { counters: Record<string, number>; signals: { code: string }[]; last_backup_at: string | null };
  for (;;) {
    status = (await (await ops.fetch('https://tasks-ops.internal/')).json()) as typeof status;
    if (status.last_backup_at) break;
    expect(Date.now() - started).toBeLessThan(30_000);
    await new Promise((resolve) => setTimeout(resolve, 250));
  }
  expect(status.counters.backup_age_seconds).toBeGreaterThanOrEqual(0);
  expect(status.signals.map((signal) => signal.code)).not.toContain('backup_failed');
  const latest = await json<{ key: string }>(LATEST);
  const manifest = await json<Manifest>(`${latest.key}${MANIFEST}`);
  // The real jobs object writes no task (the weekly review task is retired), so the rows are the seeded ones.
  const taskRows = await harness.db.prepare('SELECT COUNT(*) AS n FROM tasks').first<number>('n');
  expect(taskRows).toBeGreaterThanOrEqual(TASK_ROWS);
  expect(manifest.tasks.tables.find((table) => table.name === 'tasks')?.rows).toBe(taskRows);
  const after = (await (await jobs.fetch('https://jobs.internal/')).json()) as { backup: { status: string } };
  expect(after.backup.status).toBe('ok');

  // The rehearsal of docs/backup.md: download the newest backup from the local bucket, load it into a new local D1
  // with the migrations applied, and verify the row counts.
  const work = await mkdtemp(join(tmpdir(), 'tasks-restore-'));
  try {
    // The backup's parts come through files beside the real wrangler (tools/worker-test/wrangler-files.mts).
    await saveBucket(bucket, join(work, 'files'), 'tasks-backups');
    const executables: Record<string, string> = {
      download: wranglerThroughFiles(join(work, 'files'), WRANGLER),
      verify: WRANGLER,
    };
    const tool = (command: string, ...args: string[]) => {
      const executable = executables[command];
      return spawnSync('node', [TOOL, command, ...args, ...(executable ? ['--wrangler', executable] : [])], {
        encoding: 'utf8',
      });
    };
    const wrangler = (...args: string[]) =>
      execFileSync(WRANGLER, args, {
        env: { ...process.env, CI: 'true', WRANGLER_SEND_METRICS: 'false' },
        stdio: 'pipe',
      });
    const restore = join(work, 'restore');
    const downloaded = tool('download', '--out', restore, '--local', '--persist-to', harness.persistTo);
    expect(downloaded.status, downloaded.stderr).toBe(0);
    expect(downloaded.stdout).toContain(`backup ${latest.key}\n`);
    expect(downloaded.stdout).toMatch(new RegExp(`\\nPASS tasks rows=${String(taskRows)} parts=\\d+\\n`));
    const config = join(work, 'restore.toml');
    const configured = tool(
      'config',
      '--database-name',
      'tasks-restore',
      '--database-id',
      randomUUID(),
      '--out',
      config,
    );
    expect(configured.status, configured.stderr).toBe(0);
    const target = ['--local', '--persist-to', join(work, 'd1'), '--config', config];
    wrangler('d1', 'migrations', 'apply', 'DB', ...target);
    const written = tool('sql', '--in', restore, '--out', join(work, 'restore.sql'));
    expect(written.status, written.stderr).toBe(0);
    wrangler('d1', 'execute', 'DB', ...target, '--file', join(work, 'restore.sql'));
    const verified = tool('verify', '--in', restore, ...target);
    expect(verified.status, verified.stdout + verified.stderr).toBe(0);
    expect(verified.stdout).toContain(`PASS tasks rows=${String(taskRows)}/${String(taskRows)}\n`);
    expect(verified.stdout.trim().split('\n').at(-1)).toBe('verify PASS');
  } finally {
    await rm(work, { recursive: true, force: true });
  }
});
