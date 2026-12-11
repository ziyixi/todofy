/**
 * What the daily backup copies (src/backup.ts) over the store on Node's SQLite (./fakes/sql.ts): every table of the
 * current schema, read in rowid or key order, documented in docs/backup.md; what counts as an empty store; the
 * step-by-step job and restore against an in-memory R2 bucket stand-in so R2 can be made to fail; and the manual job of
 * backup_now (op-runs.ts) beside the scheduled ones: its run's end, the schedule it leaves and the retention. The full
 * end-to-end job from MailsortState's alarm runs against workerd R2 in runtime/backup.test.ts, backup_now through Ops in
 * runtime/ops.test.ts. Synthetic rows only.
 */
import { readFileSync } from 'node:fs';
import { expect, it, test } from 'vitest';
import { Severity } from '@ziyixi/proto/ops/v1/ops_pb';
import {
  applyRetention,
  backupFacts,
  backupOps,
  encodeValue,
  LATEST,
  MANIFEST,
  nextRun,
  planTables,
  queueManual,
  runBackup,
  SELF_FILLED,
  storeEmpty,
  storeTables,
  type BackupDeps,
  type BackupManifest,
  type BackupState,
  type Kv,
  type ManualEnd,
} from '../src/backup.ts';
import {
  BACKUP_CONTINUE_MS,
  BACKUP_EMPTY_RECHECK_MS,
  BACKUP_FAILED_RETRY_MS,
  BACKUP_KEEP,
  BACKUP_MAX_ERRORS,
  BACKUP_MAX_JOB_MS,
  BACKUP_PART_ROWS,
  BACKUP_STALE_MS,
  BACKUP_STEP_RETRY_MS,
  DAY,
  HOUR,
  RESTORE_ROWS_PER_DAY,
} from '../src/limits.ts';
import {
  drillView,
  restoreState,
  restoreUnfinished,
  runRestore,
  startDrill,
  startRestore,
  type RestoreDeps,
  type RestoreState,
} from '../src/restore.ts';
import { Store } from '../src/store.ts';
import { memorySql } from './fakes/sql.ts';

const DOCS = readFileSync(decodeURIComponent(new URL('../../docs/backup.md', import.meta.url).pathname), 'utf8');
const T0 = Date.parse('2026-10-01T00:00:00Z');

class MemoryBucket {
  readonly objects = new Map<string, Uint8Array>();
  readonly metadata = new Map<string, Record<string, string>>();

  put(key: string, value: Uint8Array | string, options?: R2PutOptions): Promise<{ key: string }> {
    const bytes = typeof value === 'string' ? new TextEncoder().encode(value) : new Uint8Array(value);
    this.objects.set(key, bytes);
    this.metadata.set(key, { ...options?.customMetadata });
    return Promise.resolve({ key });
  }

  get(key: string): Promise<{
    key: string;
    arrayBuffer: () => Promise<ArrayBuffer>;
    text: () => Promise<string>;
    json: <T>() => Promise<T>;
  } | null> {
    const bytes = this.objects.get(key);
    if (bytes === undefined) return Promise.resolve(null);
    return Promise.resolve({
      key,
      arrayBuffer: () => Promise.resolve(bytes.slice().buffer),
      text: () => Promise.resolve(new TextDecoder().decode(bytes)),
      json: <T>() => Promise.resolve(JSON.parse(new TextDecoder().decode(bytes)) as T),
    });
  }

  head(key: string): Promise<{ key: string; customMetadata: Record<string, string> } | null> {
    return Promise.resolve(this.objects.has(key) ? { key, customMetadata: { ...this.metadata.get(key) } } : null);
  }

  list(options: R2ListOptions = {}): Promise<{
    objects: { key: string }[];
    delimitedPrefixes: string[];
    truncated: false;
  }> {
    const prefix = options.prefix ?? '';
    const delimiter = options.delimiter;
    const objects: { key: string }[] = [];
    const prefixes = new Set<string>();
    for (const key of [...this.objects.keys()].sort()) {
      if (!key.startsWith(prefix)) continue;
      if (delimiter !== undefined) {
        const rest = key.slice(prefix.length);
        const index = rest.indexOf(delimiter);
        if (index >= 0) {
          prefixes.add(prefix + rest.slice(0, index + delimiter.length));
          continue;
        }
      }
      objects.push({ key });
    }
    const limit = options.limit ?? 1000;
    return Promise.resolve({
      objects: objects.slice(0, limit),
      delimitedPrefixes: [...prefixes].sort(),
      truncated: false,
    });
  }

  delete(keys: string | string[]): Promise<void> {
    for (const key of Array.isArray(keys) ? keys : [keys]) {
      this.objects.delete(key);
      this.metadata.delete(key);
    }
    return Promise.resolve();
  }
}

const bucket = new MemoryBucket() as unknown as R2Bucket;

/** The object's key-value storage: values are copied in and out, as Durable Object storage does. */
class MemoryKv implements Kv {
  readonly values = new Map<string, unknown>();
  // eslint-disable-next-line @typescript-eslint/no-unnecessary-type-parameters -- SyncKvStorage's own signature
  get<T>(key: string): T | undefined {
    return structuredClone(this.values.get(key)) as T | undefined;
  }
  put(key: string, value: unknown): void {
    this.values.set(key, structuredClone(value));
  }
  delete(key: string): boolean {
    return this.values.delete(key);
  }
  get state(): BackupState {
    return this.values.get('backup') as BackupState;
  }
}

function store(): Store {
  const value = new Store(memorySql());
  value.migrate();
  return value;
}

/** A migrated store with its four priority labels and more flow counters than one part holds. */
function populatedStore(rows = 2 * BACKUP_PART_ROWS + 10): Store {
  const value = store();
  for (const [i, id] of ['p1', 'p2', 'p3', 'p4'].entries()) {
    value.run(
      `INSERT INTO labels (id, seq, display_name, gmail_state, create_time, update_time, etag) VALUES (?, ?, ?, 'pending', ?, ?, 'e')`,
      id,
      i + 1,
      id.toUpperCase(),
      T0,
      T0,
    );
  }
  value.run(
    `WITH RECURSIVE n(i) AS (SELECT 1 UNION ALL SELECT i + 1 FROM n WHERE i < ?) INSERT INTO flow (day, stage, outcome, label, n) SELECT printf('2025-%05d', i), 'claude', 'applied', '', i FROM n`,
    rows,
  );
  return value;
}

/** A bucket whose puts fail while `failures` is above zero, after `succeed` more puts went through. */
function flaky(base: R2Bucket = bucket): { bucket: R2Bucket; failures: number; succeed: number } {
  const control = { failures: 0, succeed: 0, bucket: undefined as unknown as R2Bucket };
  control.bucket = {
    put: (...args: Parameters<R2Bucket['put']>) => {
      if (control.succeed > 0) control.succeed -= 1;
      else if (control.failures > 0) {
        control.failures -= 1;
        return Promise.reject(new Error('Synthetic R2 failure'));
      }
      return base.put(...args);
    },
    get: base.get.bind(base),
    head: base.head.bind(base),
    list: base.list.bind(base),
    delete: base.delete.bind(base),
  } as unknown as R2Bucket;
  return control;
}

async function json<T>(key: string): Promise<T> {
  const object = await bucket.get(key);
  if (object === null) throw new Error(`missing ${key}`);
  return object.json<T>();
}

async function keys(prefix: string): Promise<string[]> {
  return (await bucket.list({ prefix, limit: 1000 })).objects.map((object) => object.key).sort();
}

test('every table of the current schema is backed up with its statement, and docs/backup.md names each one', () => {
  const plan = planTables(store());
  const names = plan.map((table) => table.name);
  expect(names).toEqual(storeTables(store()).map((table) => table.name));
  expect(names).toHaveLength(23);
  for (const name of names) expect(DOCS, name).toContain(`\`${name}\``);
  for (const table of plan) expect(table.sql, table.name).toMatch(/^CREATE TABLE /);
  // A rowid table carries its rowid; a WITHOUT ROWID table is read in primary key order.
  const keysByTable = Object.fromEntries(plan.map((table) => [table.name, table.key]));
  expect(keysByTable).toMatchObject({
    meta: ['rowid'],
    decisions: ['rowid'],
    flow: ['day', 'stage', 'outcome', 'label'],
    trusted_domains: ['label_id', 'domain'],
    replay: ['job_id', 'message_id'],
  });
  for (const table of plan) expect(table.columns[0] === 'rowid', table.name).toBe(table.key[0] === 'rowid');
  expect(plan.find((table) => table.name === 'ledger')?.indexes).toHaveLength(3);
});

test('a store is empty while only the tables a new object fills by itself hold rows', () => {
  const target = store();
  expect([...SELF_FILLED].sort()).toEqual(['meta', 'op_runs', 'pending', 'requests', 'usage']);
  target.run(`INSERT INTO pending (message_id, added_at) VALUES ('abc0000000000001', 1)`);
  target.addUsage('2026-10-01', 'gmail_calls', 3);
  target.putRequest('r1', 'UpdateSettings', 'settings', '{}', 1);
  // A backup_now that Ops refused on the new object (store_empty) is no record of the owner's.
  target.run(
    `INSERT INTO op_runs (run_id, input, op, day, started_at, outcome, code, finished_at) VALUES ('op-2026-10-01-0000aaaa', '{}', 'backup_now', '2026-10-01', 1, 'refused', 'store_empty', 1)`,
  );
  expect(storeEmpty(target)).toBe(true);
  target.run(
    `INSERT INTO labels (id, seq, display_name, gmail_state, create_time, update_time, etag) VALUES ('p1', 1, 'P1', 'pending', 1, 1, 'e')`,
  );
  expect(storeEmpty(target)).toBe(false);
});

test('values keep their type: a blob as base64, an infinity by name, everything else as JSON', () => {
  expect(encodeValue(new Uint8Array([0, 255, 16]).buffer)).toEqual({ blob: 'AP8Q' });
  expect(encodeValue(-Infinity)).toEqual({ real: '-Infinity' });
  expect(encodeValue(0.30000000000000004)).toBe(0.30000000000000004);
  expect(encodeValue(null)).toBeNull();
  expect(encodeValue('合成')).toBe('合成');
});

it('a failed step repeats its parts without duplicates; three in a row fail the job, which is tried again later', async () => {
  const source = populatedStore();
  const kv = new MemoryKv();
  const control = flaky();
  const at = Date.parse('2026-10-10T11:41:00Z');
  const deps = { store: source, kv, bucket: control.bucket, object: 'mailsort-v1' };
  expect(await runBackup(deps, at)).toEqual({ running: true, due: at + BACKUP_CONTINUE_MS }); // the plan
  control.succeed = 1;
  control.failures = 2;
  // The first export step stores meta's part, then fails on the labels': meta's cursor moved, the labels' did not.
  expect(await runBackup(deps, at + 1000)).toEqual({ running: true, due: at + 1000 + BACKUP_STEP_RETRY_MS });
  expect(kv.state.job?.errors).toBe(1);
  const cursors = new Map(kv.state.job?.cursors.map((cursor) => [cursor.name, cursor]));
  expect(cursors.get('meta')).toMatchObject({
    done: true,
    parts: [{ key: 'backups/2026-10-10T114100Z/meta/00001.ndjson.gz' }],
  });
  expect(cursors.get('labels')).toMatchObject({ done: false, after: null, parts: [] });
  expect(await runBackup(deps, at + 2000)).toMatchObject({ running: true }); // not due yet: nothing runs
  expect(await runBackup(deps, at + 1000 + BACKUP_STEP_RETRY_MS)).toMatchObject({ running: true });
  expect(kv.state.job?.errors).toBe(2);
  let now = at + 1000 + 2 * BACKUP_STEP_RETRY_MS;
  while (kv.state.job !== null) {
    await runBackup(deps, now);
    now += BACKUP_CONTINUE_MS;
  }
  expect(kv.state).toMatchObject({ status: 'ok', failed_jobs: 0, last_key: 'backups/2026-10-10T114100Z/' });
  const manifest = await json<BackupManifest>(`backups/2026-10-10T114100Z/${MANIFEST}`);
  const flow = manifest.tables.find((table) => table.name === 'flow');
  expect(flow?.rows).toBe(2 * BACKUP_PART_ROWS + 10);
  // Every object under the prefix is one of the manifest's parts (or the manifest): a repeat overwrote its keys.
  const parts = manifest.tables.flatMap((table) => table.parts.map((part) => part.key));
  expect(new Set(parts).size).toBe(parts.length);
  expect(await keys('backups/2026-10-10T114100Z/')).toEqual(
    [...parts, `backups/2026-10-10T114100Z/${MANIFEST}`].sort(),
  );
  expect(await json(LATEST)).toEqual({ key: 'backups/2026-10-10T114100Z/' });

  // R2 refuses every write: three failed steps fail the job, retried 6 hours later, three times, then the next day.
  const failing = new MemoryKv();
  const later = at + DAY;
  control.failures = Infinity;
  const failingDeps = { ...deps, kv: failing };
  let next = later;
  for (let job = 1; job <= 3; job++) {
    const start = next;
    await runBackup(failingDeps, start); // the plan reads SQLite only
    for (let step = 0; step < 3; step++) await runBackup(failingDeps, start + 1000 + step * BACKUP_STEP_RETRY_MS);
    expect(failing.state).toMatchObject({
      status: 'failed',
      error_code: 'storage_error',
      failed_jobs: job,
      job: null,
      last_backup_at: null,
    });
    next = failing.state.next_run;
    expect(next).toBe(
      job < 3
        ? start + 1000 + 2 * BACKUP_STEP_RETRY_MS + BACKUP_FAILED_RETRY_MS
        : nextRun(start + 1000 + 2 * BACKUP_STEP_RETRY_MS),
    );
  }
  control.failures = 0;
});

it('a job that runs too long fails; a store without the owner records is not backed up', async () => {
  const kv = new MemoryKv();
  const at = Date.parse('2026-10-12T11:41:00Z');
  const deps = { store: populatedStore(10), kv, bucket, object: 'mailsort-v1' };
  await runBackup(deps, at);
  await runBackup(deps, at + BACKUP_MAX_JOB_MS + 1);
  expect(kv.state).toMatchObject({ status: 'failed', error_code: 'job_timeout', job: null, failed_jobs: 1 });

  const empty = store();
  empty.run(`INSERT INTO pending (message_id, added_at) VALUES ('abc0000000000001', ?)`, at);
  const quiet = new MemoryKv();
  expect(await runBackup({ ...deps, store: empty, kv: quiet }, at)).toEqual({
    running: false,
    due: at + BACKUP_EMPTY_RECHECK_MS,
  });
  expect(quiet.state).toMatchObject({ since: null, status: 'never', job: null });
  expect(await keys('backups/2026-10-12T114100Z/')).toEqual([]);
});

it('retention keeps the newest 30 complete backups and drops older incomplete ones; it never touches a kept one', async () => {
  // 31 complete backups before, and two incomplete prefixes: one between them, one after the newest complete.
  const days = Array.from({ length: BACKUP_KEEP + 1 }, (_, i) =>
    new Date(Date.parse('2026-08-01T11:41:00Z') + i * DAY).toISOString().slice(0, 10),
  );
  const complete = days.map((day) => `backups/${day}T114100Z/`);
  for (const prefix of complete) {
    await bucket.put(`${prefix}${MANIFEST}`, '{}');
    await bucket.put(`${prefix}meta/00001.ndjson.gz`, 'x');
  }
  const incomplete = ['backups/2026-08-05T120000Z/', 'backups/2026-09-01T120000Z/'];
  for (const prefix of incomplete) await bucket.put(`${prefix}meta/00001.ndjson.gz`, 'x');
  const kv = new MemoryKv();
  let now = Date.parse('2026-11-20T11:41:00Z');
  const deps = { store: populatedStore(10), kv, bucket, object: 'mailsort-v1' };
  do {
    await runBackup(deps, now);
    now += BACKUP_CONTINUE_MS;
  } while (kv.state.job !== null);
  const prefixes = (await bucket.list({ prefix: 'backups/', delimiter: '/' })).delimitedPrefixes;
  // This job's, and the 29 newest complete before it; the earlier tests' complete backups are among the newest.
  const kept = prefixes.filter((prefix) => prefix <= 'backups/2026-11-20T114100Z/');
  expect(kept).toHaveLength(BACKUP_KEEP);
  expect(kept.at(-1)).toBe('backups/2026-11-20T114100Z/');
  for (const prefix of kept) expect(await bucket.head(`${prefix}${MANIFEST}`), prefix).not.toBeNull();
  for (const prefix of incomplete) expect(await keys(prefix), prefix).toEqual([]);
  expect(kept).not.toContain(complete[0]);
  expect(kept).toContain(complete.at(-1));
  // A kept backup keeps every object.
  expect(await keys(complete.at(-1) ?? '')).toEqual([
    `${complete.at(-1) ?? ''}${MANIFEST}`,
    `${complete.at(-1) ?? ''}meta/00001.ndjson.gz`,
  ]);
});

it('the next daily start, and Ops: the age of the last backup, a stale one and a failed job', () => {
  expect(new Date(nextRun(Date.parse('2026-10-28T09:00:00Z'))).toISOString()).toBe('2026-10-28T11:41:00.000Z');
  expect(new Date(nextRun(Date.parse('2026-10-28T11:41:00Z'))).toISOString()).toBe('2026-10-29T11:41:00.000Z');
  expect(new Date(nextRun(Date.parse('2026-10-28T09:00:00Z'), true)).toISOString()).toBe('2026-10-29T11:41:00.000Z');
  const now = T0 + 10 * DAY;
  expect(backupOps(null, now)).toEqual({ counters: {}, signals: [], lastBackupAt: null });
  expect(backupOps({ status: 'never', last_backup_at: null, last_key: '', since: null }, now).signals).toEqual([]);
  expect(
    backupOps({ status: 'ok', last_backup_at: now - DAY, last_key: 'backups/2026-10-01T000000Z/', since: T0 }, now),
  ).toEqual({ counters: { backup_age_seconds: 86_400 }, signals: [], lastBackupAt: now - DAY });
  expect(
    backupOps(
      {
        status: 'failed',
        last_backup_at: now - BACKUP_STALE_MS - 1000,
        last_key: 'backups/2026-10-01T000000Z/',
        since: T0,
      },
      now,
    ).signals,
  ).toEqual([
    { code: 'backup_stale', severity: Severity.CRITICAL, metrics: { age_seconds: 3 * 86_400 + 1, has_backup: 1 } },
    { code: 'backup_failed', severity: Severity.WARNING, metrics: {} },
  ]);
  // Before a first complete backup, from the first job on.
  expect(backupOps({ status: 'running', last_backup_at: null, last_key: '', since: now - HOUR }, now).signals).toEqual(
    [],
  );
  expect(
    backupOps({ status: 'failed', last_backup_at: null, last_key: '', since: now - 4 * DAY }, now).signals,
  ).toEqual([
    { code: 'backup_stale', severity: Severity.CRITICAL, metrics: { has_backup: 0 } },
    { code: 'backup_failed', severity: Severity.WARNING, metrics: {} },
  ]);
});

it('a restore whose last step fails after the migration repeats it without counting the migrated store again', async () => {
  const kv = new MemoryKv();
  const at = Date.parse('2026-10-14T11:41:00Z');
  const deps = { store: populatedStore(10), kv, bucket, object: 'mailsort-v1' };
  let now = at;
  do {
    await runBackup(deps, now);
    now += BACKUP_CONTINUE_MS;
  } while (kv.state.job !== null);
  const target = store();
  const restoreKv = new MemoryKv();
  // The first transaction after the count (the migration's) fails once.
  let failFinal = true;
  const transact = <T>(fn: () => T): T => {
    if (failFinal && (restoreKv.values.get('restore') as RestoreState | undefined)?.step === 'migrate') {
      failFinal = false;
      throw new Error('Synthetic SQLite failure');
    }
    return fn();
  };
  const restoreDeps = { store: target, kv: restoreKv, bucket, transact };
  await startRestore(restoreDeps, kv.state.last_key, now);
  while ((restoreKv.values.get('restore') as RestoreState).step !== 'migrate') now = await runRestore(restoreDeps, now);
  const verified = (restoreKv.values.get('restore') as RestoreState).tables;
  expect(verified.every((table) => table.restored_rows === table.backup_rows)).toBe(true);
  // What a later migration might do to the loaded rows: the repeat keeps the counts it verified.
  target.run(`DELETE FROM flow WHERE day = (SELECT min(day) FROM flow)`);
  now = await runRestore(restoreDeps, now);
  expect(restoreKv.values.get('restore')).toMatchObject({
    state: 'succeeded',
    step: 'migrate',
    errors: 0,
    tables: verified,
  });
  expect(now).toBe(Infinity);
});

/** Steps a second apart from `now` until the job that runs (or is due, or waits) ends; the last step's clock. */
async function finishJob(deps: BackupDeps, now: number): Promise<number> {
  let at = now;
  for (let step = 0; step < 100; step++, at += BACKUP_CONTINUE_MS) {
    await runBackup(deps, at);
    if ((deps.kv.get<BackupState>('backup')?.job ?? null) === null) return at;
  }
  throw new Error('the job did not end');
}

function manifestIn(target: MemoryBucket, prefix: string): BackupManifest {
  return JSON.parse(new TextDecoder().decode(target.objects.get(`${prefix}${MANIFEST}`))) as BackupManifest;
}

it('a manual job runs at the next step and leaves the schedule; its end is reported with the state that stores it', async () => {
  const own = new MemoryBucket();
  const kv = new MemoryKv();
  const ended: ManualEnd[] = [];
  let inTransaction = false;
  const deps: BackupDeps = {
    store: populatedStore(10),
    kv,
    bucket: own as unknown as R2Bucket,
    object: 'mailsort-v1',
    transact: (fn) => {
      inTransaction = true;
      try {
        return fn();
      } finally {
        inTransaction = false;
      }
    },
    ended: (end) => {
      expect(inTransaction).toBe(true);
      ended.push(end);
    },
  };
  // A scheduled job first, then the state a manual one finds: a slot due later and two failed jobs counted.
  await finishJob(deps, Date.parse('2026-10-20T11:41:00Z'));
  const scheduled = 'backups/2026-10-20T114100Z/';
  expect(manifestIn(own, scheduled).trigger).toBe('scheduled');
  expect((await own.head(`${scheduled}${MANIFEST}`))?.customMetadata).toEqual({ trigger: 'scheduled' });
  const slot = Date.parse('2026-10-21T05:00:00Z');
  kv.put('backup', { ...kv.state, failed_jobs: 2, next_run: slot });
  const at = Date.parse('2026-10-21T04:00:00Z');
  queueManual(kv, 'op-2026-10-21-0000aaaa');
  // Its first step is the plan: the job is the manual one, and the queue is empty again.
  expect(await runBackup(deps, at)).toEqual({ running: true, due: at + BACKUP_CONTINUE_MS });
  expect(kv.state).toMatchObject({ manual: null, job: { manual: 'op-2026-10-21-0000aaaa' } });
  await finishJob(deps, at + BACKUP_CONTINUE_MS);
  const prefix = 'backups/2026-10-21T040000Z/';
  expect(kv.state).toMatchObject({
    status: 'ok',
    error_code: '',
    last_key: prefix,
    next_run: slot,
    failed_jobs: 2,
    manual: null,
    job: null,
  });
  const manifest = manifestIn(own, prefix);
  expect(manifest.trigger).toBe('manual');
  expect((await own.head(`${prefix}${MANIFEST}`))?.customMetadata).toEqual({ trigger: 'manual' });
  expect(JSON.parse(new TextDecoder().decode(own.objects.get(LATEST)))).toEqual({ key: prefix });
  const parts = manifest.tables.flatMap((table) => table.parts);
  expect(ended).toEqual([
    {
      runId: 'op-2026-10-21-0000aaaa',
      succeeded: true,
      code: null,
      counters: {
        rows: manifest.tables.reduce((sum, table) => sum + table.rows, 0),
        parts: parts.length,
        bytes: parts.reduce((sum, part) => sum + part.bytes, 0),
      },
    },
  ]);
  // The scheduled backup stays: a manual one never takes its place.
  expect(own.objects.has(`${scheduled}${MANIFEST}`)).toBe(true);
});

it('a manual job fails as a job does and leaves the schedule; backup_failed stays up until a job succeeds', async () => {
  const own = new MemoryBucket();
  const control = flaky(own as unknown as R2Bucket);
  const kv = new MemoryKv();
  const ended: ManualEnd[] = [];
  const deps: BackupDeps = {
    store: populatedStore(10),
    kv,
    bucket: control.bucket,
    object: 'mailsort-v1',
    ended: (end) => ended.push(end),
  };
  await finishJob(deps, Date.parse('2026-10-22T11:41:00Z'));
  const slot = kv.state.next_run;
  expect(slot).toBe(Date.parse('2026-10-23T11:41:00Z'));
  control.failures = Infinity;
  const start = Date.parse('2026-10-23T06:00:00Z');
  queueManual(kv, 'op-2026-10-23-0000bbbb');
  await runBackup(deps, start); // the plan reads SQLite only
  for (let step = 0; step < 3; step++) await runBackup(deps, start + 1000 + step * BACKUP_STEP_RETRY_MS);
  expect(kv.state).toMatchObject({
    status: 'failed',
    error_code: 'storage_error',
    job: null,
    manual: null,
    next_run: slot,
    failed_jobs: 0,
  });
  expect(ended).toEqual([{ runId: 'op-2026-10-23-0000bbbb', succeeded: false, code: 'storage_error', counters: {} }]);
  expect(backupFacts(control.bucket, kv)?.status).toBe('failed');
  expect(backupOps(backupFacts(control.bucket, kv), slot).signals.map((signal) => signal.code)).toEqual([
    'backup_failed',
  ]);
  // The scheduled job at its slot: while it runs backup_failed stays up, and its success clears it.
  control.failures = 0;
  expect(await runBackup(deps, slot)).toMatchObject({ running: true });
  expect(backupFacts(control.bucket, kv)?.status).toBe('failed');
  const done = await finishJob(deps, slot + BACKUP_CONTINUE_MS);
  expect(backupFacts(control.bucket, kv)?.status).toBe('ok');
  expect(kv.state).toMatchObject({ failed_jobs: 0, next_run: nextRun(done, true) });
  expect(ended).toHaveLength(1);
});

it('a manual job that runs too long ends its run job_timeout and leaves the schedule and the failed jobs', async () => {
  const own = new MemoryBucket();
  const kv = new MemoryKv();
  const ended: ManualEnd[] = [];
  const deps: BackupDeps = {
    store: populatedStore(10),
    kv,
    bucket: own as unknown as R2Bucket,
    object: 'mailsort-v1',
    ended: (end) => ended.push(end),
  };
  await finishJob(deps, Date.parse('2026-10-25T11:41:00Z'));
  const slot = Date.parse('2026-10-26T05:00:00Z');
  kv.put('backup', { ...kv.state, failed_jobs: 1, next_run: slot });
  const start = Date.parse('2026-10-26T01:00:00Z');
  queueManual(kv, 'op-2026-10-26-0000dddd');
  await runBackup(deps, start); // the plan
  expect(kv.state.job?.manual).toBe('op-2026-10-26-0000dddd');
  expect(await runBackup(deps, start + BACKUP_MAX_JOB_MS + 1)).toEqual({ running: false, due: slot });
  expect(ended).toEqual([{ runId: 'op-2026-10-26-0000dddd', succeeded: false, code: 'job_timeout', counters: {} }]);
  expect(kv.state).toMatchObject({
    status: 'failed',
    error_code: 'job_timeout',
    job: null,
    manual: null,
    next_run: slot,
    failed_jobs: 1,
  });
  // The last backup is still the scheduled one.
  expect(JSON.parse(new TextDecoder().decode(own.objects.get(LATEST)))).toEqual({ key: 'backups/2026-10-25T114100Z/' });
});

it('ends a manual run whose store emptied since it was queued: store_empty, nothing written, the schedule as it was', async () => {
  const own = new MemoryBucket();
  const kv = new MemoryKv();
  const slot = Date.parse('2026-10-24T11:41:00Z');
  kv.put('backup', {
    since: T0,
    next_run: slot,
    failed_jobs: 0,
    status: 'ok',
    last_backup_at: T0,
    last_key: 'backups/2026-10-01T000000Z/',
    error_code: '',
    job: null,
  } satisfies BackupState);
  queueManual(kv, 'op-2026-10-24-0000cccc');
  const ended: ManualEnd[] = [];
  const at = Date.parse('2026-10-24T06:00:00Z');
  expect(
    await runBackup(
      {
        store: store(),
        kv,
        bucket: own as unknown as R2Bucket,
        object: 'mailsort-v1',
        ended: (end) => ended.push(end),
      },
      at,
    ),
  ).toEqual({ running: false, due: slot });
  expect(ended).toEqual([{ runId: 'op-2026-10-24-0000cccc', succeeded: false, code: 'store_empty', counters: {} }]);
  expect(kv.state).toMatchObject({ status: 'ok', next_run: slot, manual: null, job: null });
  expect(own.objects.size).toBe(0);
});

it('retention keeps the newest 30 scheduled backups and, beside them, only the newest manual one', async () => {
  const own = new MemoryBucket();
  const target = own as unknown as R2Bucket;
  const days = Array.from({ length: BACKUP_KEEP + 2 }, (_, i) =>
    new Date(Date.parse('2026-08-01T11:41:00Z') + i * DAY).toISOString().slice(0, 10),
  );
  const scheduled = days.map((day) => `backups/${day}T114100Z/`);
  const put = async (prefix: string, trigger?: 'scheduled' | 'manual') => {
    await own.put(`${prefix}${MANIFEST}`, '{}', trigger === undefined ? {} : { customMetadata: { trigger } });
    await own.put(`${prefix}meta/00001.ndjson.gz`, 'x');
  };
  // The first half written before backup_now (no trigger in their metadata): they count as scheduled.
  for (const [i, prefix] of scheduled.entries()) await put(prefix, i < 16 ? undefined : 'scheduled');
  const manual = [`backups/${days[10] ?? ''}T060000Z/`, `backups/${days[20] ?? ''}T060000Z/`];
  for (const prefix of manual) await put(prefix, 'manual');
  const listed = async () => (await target.list({ prefix: 'backups/', delimiter: '/' })).delimitedPrefixes;

  // A scheduled job ends: it and the 29 newest scheduled before it, and the newest manual one.
  const current = scheduled.at(-1) ?? '';
  await applyRetention(target, current, 'scheduled');
  expect(await listed()).toEqual([...scheduled.slice(2), manual[1]].sort());
  expect([...own.objects.keys()].filter((key) => key.startsWith(manual[0] ?? '-'))).toEqual([]);

  // A manual job ends: the 30 scheduled ones stay, and only it of the manual ones.
  const newest = `backups/${days.at(-1) ?? ''}T200000Z/`;
  await put(newest, 'manual');
  await applyRetention(target, newest, 'manual');
  expect(await listed()).toEqual([...scheduled.slice(2), newest].sort());
});

it('retention keeps the newest manual backup older than every kept scheduled one until a later manual one ends', async () => {
  const own = new MemoryBucket();
  const target = own as unknown as R2Bucket;
  const days = Array.from({ length: BACKUP_KEEP + 2 }, (_, i) =>
    new Date(Date.parse('2026-08-01T11:41:00Z') + i * DAY).toISOString().slice(0, 10),
  );
  const scheduled = days.map((day) => `backups/${day}T114100Z/`);
  const put = async (prefix: string, trigger: 'scheduled' | 'manual') => {
    await own.put(`${prefix}${MANIFEST}`, '{}', { customMetadata: { trigger } });
    await own.put(`${prefix}meta/00001.ndjson.gz`, 'x');
  };
  for (const prefix of scheduled) await put(prefix, 'scheduled');
  // Older than the oldest scheduled backup, so outside the 30 the retention keeps.
  const old = `backups/${days[0] ?? ''}T060000Z/`;
  await put(old, 'manual');
  const listed = async () => (await target.list({ prefix: 'backups/', delimiter: '/' })).delimitedPrefixes;

  // A scheduled job ends: the two oldest scheduled ones go, the manual one stays, whatever its age.
  await applyRetention(target, scheduled.at(-1) ?? '', 'scheduled');
  expect(await listed()).toEqual([old, ...scheduled.slice(2)].sort());

  // Only a manual job that ends replaces it.
  const newest = `backups/${days.at(-1) ?? ''}T200000Z/`;
  await put(newest, 'manual');
  await applyRetention(target, newest, 'manual');
  expect(await listed()).toEqual([...scheduled.slice(2), newest].sort());
  expect([...own.objects.keys()].filter((key) => key.startsWith(old))).toEqual([]);
});

/** A complete backup of a populated store, in a bucket of its own: the bucket, the backup's prefix and the store. */
async function backedUp(): Promise<{ own: MemoryBucket; prefix: string; source: Store }> {
  const own = new MemoryBucket();
  const kv = new MemoryKv();
  const source = populatedStore(10);
  const deps = { store: source, kv, bucket: own as unknown as R2Bucket, object: 'mailsort-v1' };
  let now = Date.parse('2026-10-14T11:41:00Z');
  do {
    await runBackup(deps, now);
    now += BACKUP_CONTINUE_MS;
  } while (kv.state.job !== null);
  return { own, prefix: kv.state.last_key, source };
}

/** A new object's store and key-value storage, restoring from `bucket`. */
function scratch(bucket: MemoryBucket): { kv: MemoryKv; store: Store; deps: RestoreDeps } {
  const kv = new MemoryKv();
  const target = store();
  return {
    kv,
    store: target,
    deps: { store: target, kv, bucket: bucket as unknown as R2Bucket, transact: <T>(fn: () => T): T => fn() },
  };
}

/** Restore steps from `now`, each at the time the last one asked for, until the restore ended. */
async function restoreAll(deps: RestoreDeps, now: number): Promise<void> {
  let at = now;
  for (let step = 0; step < 100; step++) {
    const next = await runRestore(deps, at);
    if (next === Infinity) return;
    at = next;
  }
  throw new Error('the restore did not end');
}

function ended(kv: MemoryKv): RestoreState {
  const state = restoreState(kv);
  if (state === null) throw new Error('no restore');
  return state;
}

const DRILL_AT = Date.parse('2026-11-13T09:00:00Z');

it('a drill restores the newest backup into a scratch, counts every table and empties it; the next starts over it', async () => {
  const { own, prefix, source } = await backedUp();
  const { kv, store: target, deps } = scratch(own);
  expect(await startDrill(deps, DRILL_AT)).toBeNull();
  expect(restoreState(kv)).toMatchObject({ state: 'running', drill: true, backup: prefix, step: 'schema' });
  // Started again while it runs: the same drill goes on.
  expect(await startDrill(deps, DRILL_AT + 1000)).toBeNull();
  expect(restoreState(kv)?.started_at).toBe(DRILL_AT);
  await restoreAll(deps, DRILL_AT);
  expect(ended(kv)).toMatchObject({ state: 'succeeded', drill: true, error_code: '' });
  const manifest = manifestIn(own, prefix);
  expect(drillView(ended(kv))).toMatchObject({
    phase: 'done',
    drill: true,
    backup: prefix,
    error_code: '',
    loaded: { flow: source.count(`SELECT count(*) AS n FROM flow`) },
    verification: manifest.tables.map((table) => ({
      name: table.name,
      expected: table.rows,
      restored: table.rows,
      ok: true,
    })),
  });
  // Nothing of the owner's is left, and the scratch stays unfinished: it never runs a pass or a backup.
  expect(storeTables(target)).toEqual([]);
  expect(restoreUnfinished(kv)).toBe(true);
  expect(await startDrill(deps, DRILL_AT + DAY)).toBeNull();
  expect(restoreState(kv)).toMatchObject({ state: 'running', drill: true, started_at: DRILL_AT + DAY, errors: 0 });
  await restoreAll(deps, DRILL_AT + DAY);
  expect(ended(kv)).toMatchObject({ state: 'succeeded', drill: true });
  expect(storeTables(target)).toEqual([]);
});

it('a drill never waits for the daily row allowance; an owner restore does', async () => {
  const { own, prefix } = await backedUp();
  const drill = scratch(own);
  const owner = scratch(own);
  expect(await startDrill(drill.deps, DRILL_AT)).toBeNull();
  await startRestore(owner.deps, prefix, DRILL_AT);
  for (const { kv, deps } of [drill, owner]) {
    await runRestore(deps, DRILL_AT);
    kv.put('restore', { ...ended(kv), day_rows: RESTORE_ROWS_PER_DAY });
  }
  expect(await runRestore(drill.deps, DRILL_AT + 1000)).toBe(DRILL_AT + 1000 + BACKUP_CONTINUE_MS);
  expect(await runRestore(owner.deps, DRILL_AT + 1000)).toBe(Date.parse('2026-11-14T00:00:00Z'));
});

it('a drill is refused into a store with records, over an owner restore, without a backup, and for one it cannot read', async () => {
  const { own, prefix } = await backedUp();
  expect(await startDrill({ ...scratch(own).deps, store: populatedStore(1) }, DRILL_AT)).toBe('store_not_empty');
  const owner = scratch(own);
  await startRestore(owner.deps, prefix, DRILL_AT);
  expect(await startDrill(owner.deps, DRILL_AT)).toBe('restore_running');
  expect(await startDrill({ ...scratch(own).deps, bucket: undefined }, DRILL_AT)).toBe('backup_not_found');
  const other = new MemoryBucket();
  expect(await startDrill(scratch(other).deps, DRILL_AT)).toBe('backup_not_found');
  await other.put(LATEST, JSON.stringify({ key: 'backups/2026-01-01T000000Z/' }));
  expect(await startDrill(scratch(other).deps, DRILL_AT)).toBe('backup_not_found');
  await other.put(`backups/2026-01-01T000000Z/${MANIFEST}`, '{');
  expect(await startDrill(scratch(other).deps, DRILL_AT)).toBe('backup_unreadable');
  // A backup a newer release made: that release's drill restores it.
  await own.put(`${prefix}${MANIFEST}`, JSON.stringify({ ...manifestIn(own, prefix), schema_version: 99 }));
  expect(await startDrill(scratch(own).deps, DRILL_AT)).toBe('backup_unsupported');
});

it('a drill whose part fails its SHA-256 fails after three tries and empties the scratch; the next starts over', async () => {
  const { own, prefix } = await backedUp();
  const key = manifestIn(own, prefix).tables.find((table) => table.name === 'flow')?.parts[0]?.key ?? '';
  const good = own.objects.get(key) ?? new Uint8Array();
  const changed = good.slice();
  changed[changed.length - 1] = (changed[changed.length - 1] ?? 0) ^ 1;
  own.objects.set(key, changed);
  const { kv, store: target, deps } = scratch(own);
  expect(await startDrill(deps, DRILL_AT)).toBeNull();
  await restoreAll(deps, DRILL_AT);
  expect(ended(kv)).toMatchObject({
    state: 'failed',
    drill: true,
    error_code: 'part_checksum',
    errors: BACKUP_MAX_ERRORS,
  });
  expect(drillView(ended(kv))).toMatchObject({
    phase: 'failed',
    drill: true,
    error_code: 'part_checksum',
    verification: null,
  });
  expect(storeTables(target)).toEqual([]);
  expect(restoreUnfinished(kv)).toBe(true);
  own.objects.set(key, good);
  expect(await startDrill(deps, DRILL_AT + DAY)).toBeNull();
  await restoreAll(deps, DRILL_AT + DAY);
  expect(ended(kv)).toMatchObject({ state: 'succeeded', drill: true });
});
