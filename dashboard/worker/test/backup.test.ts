/**
 * HomeState's daily backup (src/backup.ts) on its real schema in node:sqlite and a bucket in memory (test/backup-fixture.ts):
 * the clock, the values, the bounded steps and their parts, a failed step and a failed job, retention, and Home's own
 * conditions. The workerd suite (test/runtime/backup.test.ts) runs it from the real Alarm. Synthetic rows only.
 */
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
  STEP_BYTES,
  backupConditions,
  backupStatus,
  encodeValue,
  nextRun,
  rowLine,
  runBackup,
  storeIsEmpty,
  storeTables,
  timestamp,
} from '../src/backup.ts';
import {
  MemoryBucket,
  asBackupRows,
  backupJob,
  backupStep as step,
  closeStores,
  dump,
  homeStore,
  json,
  partLines,
  seed,
  type Manifest,
  type SqliteStore,
  type Step,
} from './backup-fixture.ts';

const DAY = 86_400_000;
const SLOT = Date.parse('2026-11-28T05:47:00Z');
const PREFIX = 'backups/2026-11-28T054700Z/';
/** Home's own condition while the last backup job failed. */
const FAILED_JOB = [{ code: 'backup_failed', severity: 'warning', metrics: {} }];
afterEach(closeStores);

/** A backup table's rows, read from its parts (each checked against its hash and row count). */
function tableRows(bucket: MemoryBucket, table: Manifest['tables'][number]): unknown[] {
  const rows: unknown[] = [];
  for (const part of table.parts) rows.push(...partLines(bucket, part).map((line) => JSON.parse(line) as unknown));
  return rows;
}

/** Each step of a job but the last stored at most STEP_BYTES of rows, plus the row that crossed it. */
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

/**
 * The retry jobs after a failed one on a bucket that refuses every write, up to MAX_FAILED_JOBS failed jobs in a row,
 * three failed steps each: each job runs and backup_failed stays. The last step, and when the last job started.
 */
async function failRetryJobs(
  store: SqliteStore,
  bucket: MemoryBucket,
  failed: Step | undefined,
): Promise<{ last: Step | undefined; at: number }> {
  let last = failed;
  let at = last?.due ?? 0;
  for (let job = 1; job < MAX_FAILED_JOBS; job++) {
    if (job > 1) at = last?.due ?? 0;
    for (let index = 0; index < 3; index++) {
      last = await step(store, bucket, at + index * ERROR_RETRY_MS);
      // The retry job runs, and backup_failed stays.
      if (index === 0)
        expect(backupStatus(store.storage, bucket.bucket).facts).toMatchObject({
          status: 'running',
          failed_jobs: job,
        });
      expect(backupConditions(backupStatus(store.storage, bucket.bucket).facts, last.at)).toEqual(FAILED_JOB);
    }
  }
  return { last, at };
}

describe('values and clock', () => {
  it('runs daily at 05:47 UTC, and not again on the day of an early backup', () => {
    expect(nextRun(SLOT - 1)).toBe(SLOT);
    expect(nextRun(SLOT)).toBe(SLOT + DAY);
    expect(nextRun(Date.parse('2026-11-28T00:10:00Z'))).toBe(SLOT);
    expect(nextRun(Date.parse('2026-11-28T00:10:00Z'), true)).toBe(SLOT + DAY);
    expect(nextRun(Date.parse('2026-11-28T23:59:00Z'), true)).toBe(SLOT + DAY);
    expect(timestamp(SLOT + 456)).toBe('2026-11-28T05:47:00Z');
  });

  it('writes rows as JSON arrays with a blob as base64', () => {
    expect(encodeValue('it’s “text”\n汉字')).toBe('it’s “text”\n汉字');
    expect(encodeValue(null)).toBeNull();
    expect(encodeValue(new Uint8Array([0, 1, 255]).buffer)).toEqual({ blob: 'AAH/' });
    expect(rowLine([3, 'a', null, 1.5, new Uint8Array([104, 105]).buffer])).toBe('[3,"a",null,1.5,{"blob":"aGk="}]');
  });

  it("reports a stale backup and a failed job as Home's own conditions, and nothing without the bucket", () => {
    const now = SLOT + DAY;
    expect(backupConditions(null, now)).toEqual([]);
    expect(
      backupConditions({ status: 'never', last_backup_at: null, last_key: '', since: null, failed_jobs: 0 }, now),
    ).toEqual([]);
    expect(
      backupConditions(
        { status: 'ok', last_backup_at: SLOT, last_key: PREFIX, since: SLOT - 30 * DAY, failed_jobs: 0 },
        now,
      ),
    ).toEqual([]);
    expect(
      backupConditions(
        { status: 'failed', last_backup_at: now - BACKUP_STALE_MS - 1000, last_key: PREFIX, since: 0, failed_jobs: 1 },
        now,
      ),
    ).toEqual([
      { code: 'backup_stale', severity: 'critical', metrics: { age_seconds: 3 * 86_400 + 1, has_backup: 1 } },
      { code: 'backup_failed', severity: 'warning', metrics: {} },
    ]);
    // Before the first complete backup, counted from the first job.
    expect(
      backupConditions(
        { status: 'running', last_backup_at: null, last_key: '', since: now - DAY, failed_jobs: 0 },
        now,
      ),
    ).toEqual([]);
    expect(
      backupConditions(
        { status: 'failed', last_backup_at: null, last_key: '', since: now - 4 * DAY, failed_jobs: 3 },
        now,
      ),
    ).toEqual([
      { code: 'backup_stale', severity: 'critical', metrics: { has_backup: 0 } },
      { code: 'backup_failed', severity: 'warning', metrics: {} },
    ]);
    // A retry job after a failed one keeps backup_failed while it runs: only a complete job ends it.
    expect(
      backupConditions({ status: 'running', last_backup_at: SLOT, last_key: PREFIX, since: SLOT, failed_jobs: 1 }, now),
    ).toEqual([{ code: 'backup_failed', severity: 'warning', metrics: {} }]);
  });
});

describe('the daily job', () => {
  it("takes every table but SQLite's, Cloudflare's and the excluded ones, and writes nothing for an empty store", async () => {
    const store = homeStore();
    const bucket = new MemoryBucket();
    // The guardrails' one-time tokens, the private key of the VPS operations method (src/platform-ops-key.ts), which
    // never leaves HomeState, and the owner's passkeys (src/passkeys.ts): a restore of an older backup must not bring
    // back a removed passkey.
    expect(EXCLUDED_TABLES).toEqual(['ops_tokens', 'platform_ops_key', 'passkey_challenges', 'passkeys']);
    expect(storeTables(store.storage.sql).map((table) => table.name)).toEqual([
      'attention_occurrences',
      'canary_runs',
      'guard_applied',
      'item_since',
      'ops_audit',
      'ops_fix_locks',
      'ops_items',
      'ops_requests',
      'ops_rounds',
      'ops_runs',
      'state',
      'status_days',
      'usage_days',
      'usage_windows',
      'website_sync_requests',
    ]);
    // The guardrails' one-time tokens are never data: a store holding only them is empty.
    store.database
      .prepare("INSERT INTO ops_tokens (hash, item, etag, issued_at, expires_at) VALUES ('synthetic', 1, 'i1-a', 0, 1)")
      .run();
    expect(storeIsEmpty(store.storage.sql)).toBe(true);
    // Nor does the signing key make a store non-empty: the owner may read (and so make) it before a restore.
    store.database.exec(
      `INSERT INTO platform_ops_key (slot, key_id, public_key, private_key, created_at) VALUES (1, 'home_000000000001', '${'A'.repeat(43)}', 'c3ludGhldGlj', 1)`,
    );
    // A registered passkey does not make a store non-empty: the owner may register one before a restore.
    store.database.exec(
      `INSERT INTO passkeys (credential_id, public_key, sign_count, label, created_at) VALUES ('c3ludGhldGlj', '${'A'.repeat(87)}', 0, 'phone', 1)`,
    );
    expect(storeIsEmpty(store.storage.sql)).toBe(true);
    // Nothing without the binding.
    await runBackup(store.storage, undefined, SLOT);
    expect(backupStatus(store.storage, undefined)).toEqual({ facts: null, due: Infinity });
    expect(store.kv.size).toBe(0);
    // A store without rows (a new object waiting for its restore) writes no backup and starts no stale clock.
    const empty = await step(store, bucket, SLOT);
    expect(empty.state).toMatchObject({ status: 'never', since: null, job: null, next_run: nextRun(SLOT) });
    expect(bucket.objects.size).toBe(0);
  });

  it('backs up every table in bounded steps, then writes the manifest, latest.json and the next slot', async () => {
    const store = homeStore();
    const bucket = new MemoryBucket();
    seed(store.database);
    store.database.exec(
      `INSERT INTO platform_ops_key (slot, key_id, public_key, private_key, created_at) VALUES (1, 'home_000000000001', '${'A'.repeat(43)}', 'c3ludGhldGlj', 1)`,
    );
    store.database.exec(
      `INSERT INTO passkeys (credential_id, public_key, sign_count, label, created_at) VALUES ('c3ludGhldGlj', '${'A'.repeat(87)}', 0, 'phone', 1)`,
    );
    const source = dump(store.database);
    // No backup state yet: due at once.
    expect(backupStatus(store.storage, bucket.bucket)).toEqual({
      facts: { status: 'never', last_backup_at: null, last_key: '', since: null, failed_jobs: 0 },
      due: 0,
    });

    const first = await step(store, bucket, SLOT);
    expect(first.due).toBe(SLOT + CONTINUE_MS);
    expect(first.state?.job?.prefix).toBe(PREFIX);
    // The fewest rows first (then by name), so the small tables share the first step.
    expect(first.state?.job?.tables?.map((table) => table.name)).toEqual([
      'ops_fix_locks',
      'ops_requests',
      'ops_rounds',
      'ops_runs',
      'status_days',
      'usage_days',
      'usage_windows',
      'guard_applied',
      'website_sync_requests',
      'ops_audit',
      'ops_items',
      'item_since',
      'state',
      'attention_occurrences',
      'canary_runs',
    ]);
    expect(backupStatus(store.storage, bucket.bucket).facts?.status).toBe('running');
    // Rows written after the plan are not in this backup.
    store.database.prepare("INSERT INTO website_sync_requests (request_id, at, answer) VALUES ('late', 1, '{}')").run();
    const steps = [first, ...(await backupJob(store, bucket, first.due))];
    expect(steps.length).toBeGreaterThan(2);
    expectBoundedSteps(bucket, steps);
    const last = steps.at(-1);
    expect(last?.at).toBe(SLOT + (steps.length - 1) * CONTINUE_MS);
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
      started_at: '2026-11-28T05:47:00Z',
      excluded: { tables: ['ops_tokens', 'platform_ops_key', 'passkey_challenges', 'passkeys'] },
    });
    expect(manifest.tables.map((table) => table.name)).toEqual(
      Object.keys(source).filter((name) => name !== '_cf_KV' && !EXCLUDED_TABLES.includes(name)),
    );
    for (const table of manifest.tables) {
      expect(table.sql).toMatch(new RegExp(`^CREATE TABLE ${table.name} `));
      // The AUTOINCREMENT table's sequence: the item numbers it handed out.
      expect(table.sequence, table.name).toBe(table.name === 'ops_items' ? 5 : null);
      const rows = tableRows(bucket, table);
      expect(rows, table.name).toEqual(asBackupRows(source[table.name] ?? []));
      expect(table.rows).toBe(rows.length);
      expect(table.bytes).toBe(table.parts.reduce((sum, part) => sum + part.bytes, 0));
    }
    expect(manifest.tables.find((table) => table.name === 'canary_runs')?.parts.length).toBeGreaterThan(1);
    // Not due again before the next slot.
    expect((await step(store, bucket, SLOT + DAY - 1)).state?.job).toBeNull();
  });

  it('repeats a failed step from the parts stored, and fails a job after three failed steps in a row', async () => {
    const store = homeStore();
    const bucket = new MemoryBucket();
    seed(store.database, 50);
    const source = dump(store.database);
    // The second part of the first step fails: the first part's cursor moved, the rest repeat.
    bucket.fail('put', 1, 1);
    const failed = await step(store, bucket, SLOT);
    expect(failed.due).toBe(SLOT + ERROR_RETRY_MS);
    expect(failed.state?.job?.errors).toBe(1);
    // The guardrails' tables hold no rows here: done without a part.
    expect(failed.state?.job?.tables?.filter((table) => table.done).map((table) => table.name)).toEqual([
      'ops_fix_locks',
      'ops_requests',
      'ops_rounds',
      'ops_runs',
      'status_days',
      'usage_days',
      'usage_windows',
      'guard_applied',
    ]);
    const steps = await backupJob(store, bucket, SLOT + ERROR_RETRY_MS);
    expect(steps.at(-1)?.state?.status).toBe('ok');
    const manifest = json<Manifest>(bucket, `${PREFIX}${MANIFEST}`);
    for (const table of manifest.tables)
      expect(tableRows(bucket, table), table.name).toEqual(asBackupRows(source[table.name] ?? []));

    const other = homeStore();
    seed(other.database, 10);
    const broken = new MemoryBucket();
    broken.fail('put', 100);
    let last: Step | undefined;
    for (let index = 0; index < 3; index++) last = await step(other, broken, SLOT + index * ERROR_RETRY_MS);
    expect(last?.state).toMatchObject({ status: 'failed', error_code: 'storage_error', failed_jobs: 1, job: null });
    expect(last?.due).toBe(SLOT + 2 * ERROR_RETRY_MS + FAILED_RETRY_MS);
    expect(backupConditions(backupStatus(other.storage, broken.bucket).facts, SLOT + DAY)).toEqual(FAILED_JOB);
    // After MAX_FAILED_JOBS failed jobs in a row, the next try is the next daily slot.
    const retried = await failRetryJobs(other, broken, last);
    expect(retried.last?.state).toMatchObject({ status: 'failed', failed_jobs: MAX_FAILED_JOBS });
    expect(retried.last?.due).toBe(nextRun(retried.at + 2 * ERROR_RETRY_MS));
    expect(broken.objects.size).toBe(0);
    // A complete job ends it.
    broken.fail('put', 0);
    const recovered = await backupJob(other, broken, retried.last?.due ?? 0);
    expect(recovered.at(-1)?.state).toMatchObject({ status: 'ok', failed_jobs: 0 });
    expect(backupConditions(backupStatus(other.storage, broken.bucket).facts, recovered.at(-1)?.at ?? 0)).toEqual([]);
  });

  it('keeps the newest complete backups and deletes older ones and incomplete leftovers, in a few R2 calls', async () => {
    const store = homeStore();
    const bucket = new MemoryBucket();
    const older = Array.from(
      { length: KEEP + 1 },
      (_, index) => `backups/2020-01-${String(index + 1).padStart(2, '0')}T054700Z/`,
    );
    for (const prefix of older) {
      await bucket.put(`${prefix}${MANIFEST}`, '{}');
      await bucket.put(`${prefix}tables/state/00001.ndjson.gz`, 'x');
    }
    const incomplete = 'backups/2020-01-05T120000Z/';
    await bucket.put(`${incomplete}tables/state/00001.ndjson.gz`, 'x');
    seed(store.database, 5);
    Object.assign(bucket.calls, { put: 0, get: 0, head: 0, list: 0, delete: 0 });
    await backupJob(store, bucket, SLOT);
    // One part per table, the manifest and latest.json, then one listing and one delete: well inside the subrequest limit.
    expect(bucket.calls).toEqual({ put: 8 + 2, get: 0, head: 0, list: 1, delete: 1 });
    const prefixes = [
      ...new Set([...bucket.objects.keys()].filter((key) => key.startsWith('backups/')).map((key) => key.slice(0, 27))),
    ].sort();
    expect(prefixes).toEqual([...older.slice(-(KEEP - 1)), PREFIX]);
    expect(json(bucket, LATEST)).toEqual({ key: PREFIX });
  });
});
