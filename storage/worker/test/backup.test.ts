/**
 * StorageState's daily backup (src/backup.ts) on its real tables in node:sqlite and a bucket in memory
 * (test/backup-fixture.ts): the clock, the values, the secret rows it leaves out, the bounded steps by primary key, a
 * failed step and a failed job, retention, and the Ops view. The workerd suite (test/runtime/backup.test.ts) runs it from
 * the real Alarm. Synthetic rows only.
 */
import { gunzipSync } from 'node:zlib';
import { afterEach, describe, expect, it } from 'vitest';
import {
  BACKUP_FORMAT,
  BACKUP_STALE_MS,
  CONTINUE_MS,
  ERROR_RETRY_MS,
  EXCLUDED_TABLES,
  FAILED_RETRY_MS,
  KEEP,
  LATEST,
  MANIFEST,
  MAX_FAILED_JOBS,
  SCHEMA_VERSION,
  SECRET_METADATA_KEYS,
  STEP_BYTES,
  backupOps,
  backupStatus,
  encodeValue,
  nextRun,
  rowLine,
  runBackup,
  storeIsEmpty,
  storeTables,
  timestamp,
} from '../src/backup.ts';
import { OpRunStore } from '../src/op-runs.ts';
import {
  MemoryBucket,
  backupJob,
  backupRows,
  backupStep as step,
  closeStores,
  dump,
  json,
  partLines,
  seed,
  stateStore,
  type Manifest,
  type Step,
} from './backup-fixture.ts';

const DAY = 86_400_000;
const SLOT = Date.parse('2026-11-28T06:13:00Z');
const PREFIX = 'backups/2026-11-28T061300Z/';
const CRITICAL = 3;
const WARNING = 2;
afterEach(closeStores);

/** Each step but the last stored at most STEP_BYTES of rows, plus the row that crossed it. */
function expectBoundedSteps(bucket: MemoryBucket, steps: readonly Step[]): void {
  const known = new Set<string>();
  for (const done of steps.slice(0, -1)) {
    const parts = (done.state?.job?.tables ?? [])
      .flatMap((table) => table.parts)
      .filter((part) => !known.has(part.key));
    let bytes = 0;
    let largest = 0;
    for (const part of parts) {
      known.add(part.key);
      for (const line of partLines(bucket, part)) {
        bytes += line.length + 1;
        largest = Math.max(largest, line.length + 1);
      }
    }
    expect(bytes).toBeLessThanOrEqual(STEP_BYTES + largest);
  }
}

/** No object in the bucket, gzipped or not, holds a synthetic secret or the cursor-signing key. */
function expectNoSecrets(bucket: MemoryBucket, secret: string): void {
  for (const object of bucket.objects.values()) {
    const text = new TextDecoder().decode(object.data[0] === 0x1f ? gunzipSync(object.data) : object.data);
    for (const value of ['synthetic-private-refresh', 'synthetic-private-verifier', secret])
      expect(text).not.toContain(value);
  }
}

/** The names of the tables a step's job has finished. */
function doneTables(answer: Step): string[] | undefined {
  return answer.state?.job?.tables?.filter((table) => table.done).map((table) => table.name);
}

/** Three steps in a row from `at`, an error retry apart; the last one's answer. */
async function threeSteps(
  store: ReturnType<typeof stateStore>,
  bucket: MemoryBucket,
  at: number,
): Promise<Step | undefined> {
  let last: Step | undefined;
  for (let index = 0; index < 3; index++) last = await step(store, bucket, at + index * ERROR_RETRY_MS);
  return last;
}

describe('values and clock', () => {
  it('runs daily at 06:13 UTC, and not again on the day of an early backup', () => {
    expect(nextRun(SLOT - 1)).toBe(SLOT);
    expect(nextRun(SLOT)).toBe(SLOT + DAY);
    expect(nextRun(Date.parse('2026-11-28T00:10:00Z'))).toBe(SLOT);
    expect(nextRun(Date.parse('2026-11-28T00:10:00Z'), true)).toBe(SLOT + DAY);
    expect(timestamp(SLOT + 456)).toBe('2026-11-28T06:13:00Z');
  });

  it('writes rows as JSON arrays with a blob as base64', () => {
    expect(encodeValue('it’s “text”\n汉字')).toBe('it’s “text”\n汉字');
    expect(encodeValue(new Uint8Array([0, 1, 255]).buffer)).toEqual({ blob: 'AAH/' });
    expect(rowLine(['a', null, 1.5, new Uint8Array([104, 105]).buffer])).toBe('["a",null,1.5,{"blob":"aGk="}]');
  });

  it('reports a stale backup and a failed job to Ops, and nothing without the bucket', () => {
    const now = SLOT + DAY;
    expect(backupOps(null, now)).toEqual({ counters: {}, signals: [], lastBackupAt: null });
    expect(backupOps({ status: 'ok', last_backup_at: SLOT, last_key: PREFIX, since: SLOT - 30 * DAY }, now)).toEqual({
      counters: { backup_age_seconds: 86_400 },
      signals: [],
      lastBackupAt: '2026-11-28T06:13:00.000Z',
    });
    expect(
      backupOps({ status: 'failed', last_backup_at: now - BACKUP_STALE_MS - 1000, last_key: PREFIX, since: 0 }, now)
        .signals,
    ).toEqual([
      { code: 'backup_stale', severity: CRITICAL, metrics: { age_seconds: 3 * 86_400 + 1, has_backup: 1 } },
      { code: 'backup_failed', severity: WARNING, metrics: {} },
    ]);
    // Before the first complete backup, counted from the first job.
    expect(backupOps({ status: 'running', last_backup_at: null, last_key: '', since: now - DAY }, now).signals).toEqual(
      [],
    );
    expect(
      backupOps({ status: 'failed', last_backup_at: null, last_key: '', since: now - 4 * DAY }, now).signals,
    ).toEqual([
      { code: 'backup_stale', severity: CRITICAL, metrics: { has_backup: 0 } },
      { code: 'backup_failed', severity: WARNING, metrics: {} },
    ]);
  });
});

describe('the daily job', () => {
  it('takes every table by its primary key, and writes nothing for a new store that holds only its own key', async () => {
    const store = stateStore();
    const bucket = new MemoryBucket();
    // Ops refuses a run on a new object too (here an operation it has no host for): a refused run is no data.
    const run = (runId: string, runs: OpRunStore) =>
      runs.run(
        { run_id: runId, op: 'scan_sizes', target: null, until: null, reason: 'scan_stale', via: 'agent' },
        SLOT,
      );
    expect(run('op-2026-11-28-00000001', new OpRunStore(store.storage, {}))).toMatchObject({
      state: 'refused',
      code: 'unknown_op',
    });
    expect(EXCLUDED_TABLES).toEqual([]);
    expect(SECRET_METADATA_KEYS).toEqual(['connection', 'pending', 'cursor_key']);
    expect(storeTables(store.storage.sql).map((table) => [table.name, table.key])).toEqual([
      ['cleanup_batches', ['namespace', 'manifest_id']],
      ['cleanup_entries', ['namespace', 'manifest_id', 'position']],
      ['clients', ['id']],
      ['metadata', ['key']],
      ['namespace_days', ['day', 'namespace']],
      ['namespaces', ['namespace']],
      ['op_runs', ['run_id']],
      ['recent_failures', ['slot']],
      ['usage_daily', ['day', 'client_id', 'operation', 'outcome']],
      ['write_days', ['day', 'namespace']],
    ]);
    expect(storeIsEmpty(store.storage.sql)).toBe(true);
    await runBackup(store.storage, undefined, SLOT);
    expect(backupStatus(store.storage, undefined)).toEqual({ facts: null, due: Infinity });
    expect(store.kv.size).toBe(0);
    const empty = await step(store, bucket, SLOT);
    expect(empty.state).toMatchObject({ status: 'never', since: null, job: null, next_run: nextRun(SLOT) });
    expect(bucket.objects.size).toBe(0);
    // A pending Dropbox authorization is no data either; a started operation run is.
    store.store.set('pending', { state: 'synthetic' });
    expect(storeIsEmpty(store.storage.sql)).toBe(true);
    const started = new OpRunStore(store.storage, {
      scan_sizes: { refusal: () => null, start: () => 'synthetic-ref', progress: () => ({ state: 'running' }) },
    });
    expect(run('op-2026-11-28-00000002', started)).toMatchObject({ state: 'running' });
    expect(storeIsEmpty(store.storage.sql)).toBe(false);
    store.database.exec('DELETE FROM op_runs WHERE outcome IS NULL');
    expect(storeIsEmpty(store.storage.sql)).toBe(true);
    store.store.set('app_key', 'syntheticappkey');
    expect(storeIsEmpty(store.storage.sql)).toBe(false);
  });

  it('backs up every row but the secrets in bounded steps, then writes the manifest, latest.json and the next slot', async () => {
    const store = stateStore();
    const bucket = new MemoryBucket();
    seed(store);
    const source = dump(store.database);
    expect(backupStatus(store.storage, bucket.bucket)).toEqual({
      facts: { status: 'never', last_backup_at: null, last_key: '', since: null },
      due: 0,
    });

    const first = await step(store, bucket, SLOT);
    expect(first.due).toBe(SLOT + CONTINUE_MS);
    expect(first.state?.job?.prefix).toBe(PREFIX);
    // The fewest rows first (then by name), so the small tables share the first step.
    expect(first.state?.job?.tables?.map((table) => table.name)).toEqual([
      'cleanup_batches',
      'cleanup_entries',
      'namespace_days',
      'write_days',
      'op_runs',
      'recent_failures',
      'namespaces',
      'clients',
      'metadata',
      'usage_daily',
    ]);
    const steps = [first, ...(await backupJob(store, bucket, first.due))];
    expect(steps.length).toBeGreaterThan(2);
    expectBoundedSteps(bucket, steps);
    const last = steps.at(-1);
    expect(last?.state).toMatchObject({
      status: 'ok',
      last_backup_at: last?.at,
      last_key: PREFIX,
      failed_jobs: 0,
      job: null,
      since: SLOT,
    });
    expect(last?.due).toBe(SLOT + DAY);
    expect(json(bucket, LATEST)).toEqual({ key: PREFIX });

    const manifest = json<Manifest>(bucket, `${PREFIX}${MANIFEST}`);
    expect(manifest).toMatchObject({
      format: BACKUP_FORMAT,
      schema_version: SCHEMA_VERSION,
      started_at: '2026-11-28T06:13:00Z',
      excluded: { tables: [], metadata_keys: SECRET_METADATA_KEYS },
    });
    const rows = backupRows(bucket, manifest);
    for (const table of manifest.tables) {
      expect(table.sql).toMatch(new RegExp(`^CREATE TABLE ${table.name}[ (]`));
      const expected = (source[table.name] ?? []).filter(
        (row) => table.name !== 'metadata' || !SECRET_METADATA_KEYS.includes(row[0] as string),
      );
      expect(rows[table.name], table.name).toEqual(expected);
      expect(table.rows).toBe(expected.length);
    }
    expect(manifest.tables.find((table) => table.name === 'usage_daily')?.parts.length).toBeGreaterThan(1);
    // No secret reaches the bucket: the refresh token, the pending verifier and the cursor-signing key.
    expectNoSecrets(bucket, store.store.get('cursor_key') as string);
    expect((await step(store, bucket, SLOT + DAY - 1)).state?.job).toBeNull();
  });

  it('repeats a failed step from the parts stored, and fails a job after three failed steps in a row', async () => {
    const store = stateStore();
    const bucket = new MemoryBucket();
    seed(store, 600);
    const source = dump(store.database);
    // The second part of the first step fails: the first part's cursor moved, the rest repeat.
    bucket.fail('put', 1, 1);
    const failed = await step(store, bucket, SLOT);
    expect(failed.due).toBe(SLOT + ERROR_RETRY_MS);
    expect(failed.state?.job?.errors).toBe(1);
    expect(doneTables(failed)).toEqual([
      'cleanup_batches',
      'cleanup_entries',
      'namespace_days',
      'write_days',
      'op_runs',
    ]);
    const steps = await backupJob(store, bucket, SLOT + ERROR_RETRY_MS);
    expect(steps.at(-1)?.state?.status).toBe('ok');
    const rows = backupRows(bucket, json<Manifest>(bucket, `${PREFIX}${MANIFEST}`));
    expect(rows.usage_daily).toEqual(source.usage_daily);

    const other = stateStore();
    seed(other, 10);
    const broken = new MemoryBucket();
    broken.fail('put', 100);
    let last = await threeSteps(other, broken, SLOT);
    expect(last?.state).toMatchObject({ status: 'failed', error_code: 'storage_error', failed_jobs: 1, job: null });
    expect(last?.due).toBe(SLOT + 2 * ERROR_RETRY_MS + FAILED_RETRY_MS);
    let at = last?.due ?? 0;
    for (let job = 1; job < MAX_FAILED_JOBS; job++) {
      if (job > 1) at = last?.due ?? 0;
      last = await threeSteps(other, broken, at);
    }
    expect(last?.state).toMatchObject({ status: 'failed', failed_jobs: MAX_FAILED_JOBS });
    expect(last?.due).toBe(nextRun(at + 2 * ERROR_RETRY_MS));
    expect(broken.objects.size).toBe(0);
    broken.fail('put', 0);
    const recovered = await backupJob(other, broken, last?.due ?? 0);
    expect(recovered.at(-1)?.state).toMatchObject({ status: 'ok', failed_jobs: 0 });
  });

  it('keeps the newest complete backups and deletes older ones and incomplete leftovers, in a few R2 calls', async () => {
    const store = stateStore();
    const bucket = new MemoryBucket();
    const older = Array.from(
      { length: KEEP + 1 },
      (_, index) => `backups/2020-01-${String(index + 1).padStart(2, '0')}T061300Z/`,
    );
    for (const prefix of older) {
      await bucket.put(`${prefix}${MANIFEST}`, '{}');
      await bucket.put(`${prefix}tables/metadata/00001.ndjson.gz`, 'x');
    }
    await bucket.put('backups/2020-02-01T061300Z/tables/metadata/00001.ndjson.gz', 'incomplete');
    seed(store, 10);
    await backupJob(store, bucket, SLOT);
    const prefixes = new Set(
      [...bucket.objects.keys()]
        .filter((key) => key.startsWith('backups/'))
        .map((key) => key.split('/').slice(0, 2).join('/') + '/'),
    );
    expect(prefixes.size).toBe(KEEP);
    expect(prefixes.has(PREFIX)).toBe(true);
    expect(prefixes.has(older[0] ?? '')).toBe(false);
    expect(prefixes.has(older[1] ?? '')).toBe(false);
    expect(prefixes.has('backups/2020-02-01T061300Z/')).toBe(false);
    expect(bucket.calls.list).toBe(1);
    expect(bucket.calls.delete).toBe(1);
  });
});
