/**
 * Home's backup_verify (src/backup-verify.ts) on HomeState's real schema in node:sqlite and a bucket in memory
 * (test/backup-fixture.ts): a real backup read back part by part in bounded steps, the refusals, a changed or missing
 * part, a manifest that is gone, failed reads, and the condition Home raises while the last verification failed. Home's
 * operation queue starts runs through startBackupVerify and reads them through backupVerifyOutcome
 * (test/runtime/op-queue.test.ts, in workerd); this file covers the functions themselves. Synthetic rows only.
 */
import { afterEach, describe, expect, it } from 'vitest';
import { backupConditions, backupStatus, MANIFEST } from '../src/backup.ts';
import {
  BACKUP_VERIFY_OPERATION,
  CONTINUE_MS,
  PARTS_PER_STEP,
  VERIFY_ERRORS,
  VERIFY_RETRY_MS,
  backupVerifyOutcome,
  lastVerify,
  runVerify,
  startBackupVerify,
  verifyDue,
  verifying,
} from '../src/backup-verify.ts';
import {
  MemoryBucket,
  backupJob,
  backupStep,
  closeStores,
  homeStore,
  json,
  seed,
  type Manifest,
  type SqliteStore,
} from './backup-fixture.ts';

const DAY = 86_400_000;
const SLOT = Date.parse('2026-11-28T05:47:00Z');
const PREFIX = 'backups/2026-11-28T054700Z/';
afterEach(closeStores);

/** A store with a complete backup made at SLOT. */
async function backedUp(): Promise<{ store: SqliteStore; bucket: MemoryBucket; manifest: Manifest; done: number }> {
  const store = homeStore();
  const bucket = new MemoryBucket();
  seed(store.database);
  const steps = await backupJob(store, bucket, SLOT);
  return { store, bucket, manifest: json<Manifest>(bucket, `${PREFIX}${MANIFEST}`), done: steps.at(-1)?.at ?? 0 };
}
/** Steps the verification from `at` until it ends: the number of steps. */
async function finish(store: SqliteStore, bucket: MemoryBucket, at: number): Promise<number> {
  for (let steps = 1; steps < 100; steps++, at += CONTINUE_MS) {
    await runVerify(store.storage, bucket.bucket, at);
    if (!verifying(store.storage)) return steps;
  }
  throw new Error('The verification did not end');
}
const parts = (manifest: Manifest) => manifest.tables.flatMap((table) => table.parts);

describe('a verification', () => {
  it('reads the newest backup back part by part, in bounded steps, then passes with its counts', async () => {
    const { store, bucket, manifest, done } = await backedUp();
    const at = SLOT + 3_600_000;
    expect(startBackupVerify(store.storage, bucket.bucket, 'op-2026-11-28-h0000001', at)).toEqual({
      state: 'running',
      code: null,
      counters: {},
      started_at: at,
      finished_at: null,
    });
    expect(verifyDue(store.storage, bucket.bucket)).toBe(at);
    const before = { ...bucket.calls };
    expect(await finish(store, bucket, at)).toBe(Math.max(1, Math.ceil(parts(manifest).length / PARTS_PER_STEP)));
    // A manifest read per step, and every part once; nothing written, listed or deleted.
    const reads = Math.ceil(parts(manifest).length / PARTS_PER_STEP) + parts(manifest).length;
    expect(bucket.calls).toEqual({ ...before, get: before.get + reads });
    const outcome = backupVerifyOutcome(store.storage, 'op-2026-11-28-h0000001');
    expect(outcome).toMatchObject({ state: 'succeeded', code: null, started_at: at });
    expect(outcome.counters).toEqual({
      parts: parts(manifest).length,
      rows: manifest.tables.reduce((sum, table) => sum + table.rows, 0),
      bytes: parts(manifest).reduce((sum, part) => sum + part.bytes, 0),
      failed_parts: 0,
    });
    expect(lastVerify(store.storage)).toMatchObject({ prefix: PREFIX, backup_at: done, code: null });
    expect(backupStatus(store.storage, bucket.bucket).facts?.verify).toMatchObject({
      run_id: 'op-2026-11-28-h0000001',
      code: null,
    });
    expect(
      backupConditions(backupStatus(store.storage, bucket.bucket).facts, at).map((condition) => condition.code),
    ).toEqual([]);
    // The same run id answers its run; another the same UTC day is refused, and the next day's runs.
    expect(startBackupVerify(store.storage, bucket.bucket, 'op-2026-11-28-h0000001', at + 1)).toMatchObject({
      state: 'succeeded',
    });
    expect(startBackupVerify(store.storage, bucket.bucket, 'op-2026-11-28-h0000002', at + 2)).toMatchObject({
      state: 'refused',
      code: 'daily_cap',
    });
    expect(startBackupVerify(store.storage, bucket.bucket, 'op-2026-11-29-h0000003', at + DAY)).toMatchObject({
      state: 'running',
    });
    expect(backupVerifyOutcome(store.storage, 'op-2026-11-28-h0000009')).toMatchObject({
      state: 'lost',
      code: 'run_lost',
    });
    expect(BACKUP_VERIFY_OPERATION).toEqual({
      tier: 'T1',
      undo: 'idempotent',
      until_max_hours: null,
      target: null,
      per_utc_day: 1,
      via: null,
    });
  });

  it('checks every part after a problem, counts the problems by code, and Home raises backup_verify_failed', async () => {
    const { store, bucket, manifest } = await backedUp();
    const [first, second] = parts(manifest);
    if (!first || !second) throw new Error('Two parts expected');
    bucket.objects.delete(first.key);
    await bucket.put(second.key, 'not the part the manifest names');
    const at = SLOT + 3_600_000;
    startBackupVerify(store.storage, bucket.bucket, 'op-2026-11-28-h0000004', at);
    await finish(store, bucket, at);
    expect(backupVerifyOutcome(store.storage, 'op-2026-11-28-h0000004')).toMatchObject({
      state: 'failed',
      code: 'part_missing',
      counters: { parts: parts(manifest).length, failed_parts: 2 },
    });
    expect(backupConditions(backupStatus(store.storage, bucket.bucket).facts, at)).toContainEqual({
      code: 'backup_verify_failed',
      severity: 'warning',
      metrics: { part_missing: 1, sha256_mismatch: 1 },
    });
  });

  it('fails without the manifest, retries a failed read, and ends storage_error after three in a row', async () => {
    const { store, bucket } = await backedUp();
    const at = SLOT + 3_600_000;
    startBackupVerify(store.storage, bucket.bucket, 'op-2026-11-28-h0000005', at);
    bucket.fail('get', VERIFY_ERRORS);
    for (let attempt = 0; attempt < VERIFY_ERRORS; attempt++) {
      // An Alarm before the retry is due takes no step.
      await runVerify(store.storage, bucket.bucket, at + attempt * VERIFY_RETRY_MS - 1);
      await runVerify(store.storage, bucket.bucket, at + attempt * VERIFY_RETRY_MS);
    }
    expect(backupVerifyOutcome(store.storage, 'op-2026-11-28-h0000005')).toMatchObject({
      state: 'failed',
      code: 'storage_error',
    });
    expect(backupConditions(backupStatus(store.storage, bucket.bucket).facts, at)).toContainEqual({
      code: 'backup_verify_failed',
      severity: 'warning',
      metrics: { storage_error: 1 },
    });
    bucket.objects.delete(`${PREFIX}${MANIFEST}`);
    startBackupVerify(store.storage, bucket.bucket, 'op-2026-11-29-h0000006', at + DAY);
    await finish(store, bucket, at + DAY);
    expect(backupVerifyOutcome(store.storage, 'op-2026-11-29-h0000006')).toMatchObject({
      state: 'failed',
      code: 'manifest_missing',
    });
  });
});

describe('the Alarm', () => {
  it('leaves a running backup job to arm it while that job holds the verification', async () => {
    const { store, bucket } = await backedUp();
    // The next day's job falls due while a verification started a minute before it runs.
    const at = backupStatus(store.storage, bucket.bucket).due;
    startBackupVerify(store.storage, bucket.bucket, 'op-2026-11-29-h0000013', at - 60_000);
    expect(verifyDue(store.storage, bucket.bucket)).toBe(at - 60_000);
    await backupStep(store, bucket, at);
    expect(backupStatus(store.storage, bucket.bucket).facts?.status).toBe('running');
    // Held: only the backup's own next step arms the Alarm, not a past verification step every second.
    expect(verifyDue(store.storage, bucket.bucket)).toBe(Infinity);
    // Without the bucket the run is due, to end backup_unconfigured.
    expect(verifyDue(store.storage, undefined)).toBe(at - 60_000);
    await backupJob(store, bucket, at + 1000);
    expect(verifyDue(store.storage, bucket.bucket)).toBe(at - 60_000);
    expect(await finish(store, bucket, at + 2000)).toBeGreaterThan(0);
    expect(backupVerifyOutcome(store.storage, 'op-2026-11-29-h0000013')).toMatchObject({ state: 'succeeded' });
  });
});

describe('the refusals', () => {
  it('refuses without the bucket or a backup, and while a backup job, a restore or a verification runs', async () => {
    const empty = homeStore();
    const bucket = new MemoryBucket();
    expect(startBackupVerify(empty.storage, undefined, 'op-2026-11-28-h0000007', SLOT)).toMatchObject({
      state: 'refused',
      code: 'backup_unconfigured',
    });
    expect(startBackupVerify(empty.storage, bucket.bucket, 'op-2026-11-28-h0000008', SLOT)).toMatchObject({
      state: 'refused',
      code: 'backup_missing',
    });
    const { store, bucket: full } = await backedUp();
    expect(startBackupVerify(store.storage, full.bucket, 'op-2026-11-28-h0000009', SLOT + 1000, true)).toMatchObject({
      state: 'refused',
      code: 'busy',
    });
    // The next day's backup job runs: its first step stored it.
    await backupStep(store, full, SLOT + DAY);
    expect(startBackupVerify(store.storage, full.bucket, 'op-2026-11-29-h0000010', SLOT + DAY + 500)).toMatchObject({
      state: 'refused',
      code: 'busy',
    });
    await backupJob(store, full, SLOT + DAY + 1000);
    // A refusal is not the day's run; a verification runs, and the next one waits.
    expect(startBackupVerify(store.storage, full.bucket, 'op-2026-11-29-h0000011', SLOT + DAY + 60_000)).toMatchObject({
      state: 'running',
    });
    expect(startBackupVerify(store.storage, full.bucket, 'op-2026-11-30-h0000012', SLOT + 2 * DAY)).toMatchObject({
      state: 'refused',
      code: 'busy',
    });
    // A release removed the bucket meanwhile.
    await runVerify(store.storage, undefined, SLOT + DAY + 61_000);
    expect(backupVerifyOutcome(store.storage, 'op-2026-11-29-h0000011')).toMatchObject({
      state: 'failed',
      code: 'backup_unconfigured',
    });
  });
});
