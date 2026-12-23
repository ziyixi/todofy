/**
 * Home's backup_verify (src/backup-verify.ts) as its operation queue starts and reads it, on HomeState's real schema in
 * node:sqlite and a bucket in memory (test/backup-fixture.ts): a run's start, end and counts, the refusals, and a run the
 * release before this one left. The check itself is @ziyixi/backup-kit's, tested there; test/runtime/op-queue.test.ts
 * runs it from the Alarm in workerd. Synthetic rows only.
 */
import { MANIFEST } from '@ziyixi/backup-kit';
import { afterEach, expect, it } from 'vitest';
import { homeBackup } from '../src/restore.ts';
import { BACKUP_VERIFY_OPERATION, backupVerifyOutcome, startBackupVerify } from '../src/backup-verify.ts';
import {
  MemoryBucket,
  backupJob,
  backupStep,
  closeStores,
  homeStore,
  json,
  seed,
  type Manifest,
} from './backup-fixture.ts';

const DAY = 86_400_000;
const SLOT = Date.parse('2026-11-28T05:47:00Z');
const PREFIX = 'backups/2026-11-28T054700Z/';
afterEach(closeStores);

/** A store with a complete backup made at SLOT, its verification's start and its Alarm until nothing is due. */
async function backedUp() {
  const store = homeStore();
  const bucket = new MemoryBucket();
  seed(store.database);
  await backupJob(store, bucket, SLOT);
  const start = (run: string, at: number, restoring = false) =>
    startBackupVerify(store.storage, bucket.bucket, run, at, restoring);
  const finish = async (at: number) => {
    const backup = homeBackup(store.storage, { BACKUPS: bucket.bucket });
    for (let step = 0; step < 20 && backup.due(at + step * 1000) <= at + step * 1000; step++)
      await backup.step(at + step * 1000);
  };
  return { store, bucket, manifest: json<Manifest>(bucket, `${PREFIX}${MANIFEST}`), start, finish };
}

it('starts a run once, reads it until it ended with its counts, and refuses another that day', async () => {
  const { store, manifest, start, finish } = await backedUp();
  const at = SLOT + 3_600_000;
  const running = { state: 'running', code: null, counters: {}, started_at: at, finished_at: null };
  expect(start('op-2026-11-28-h0000001', at)).toEqual(running);
  expect(start('op-2026-11-28-h0000001', at + 1)).toEqual(running);
  expect(start('op-2026-11-28-h0000002', at + 1)).toMatchObject({ state: 'refused', code: 'daily_cap' });
  await finish(at);
  const parts = manifest.tables.flatMap((table) => table.parts);
  const outcome = backupVerifyOutcome(store.storage, 'op-2026-11-28-h0000001');
  expect(outcome).toMatchObject({ state: 'succeeded', code: null, started_at: at });
  expect(outcome.finished_at).toBeGreaterThanOrEqual(at);
  expect(outcome.counters).toEqual({
    parts: parts.length,
    rows: manifest.tables.reduce((sum, table) => sum + table.rows, 0),
    bytes: parts.reduce((sum, part) => sum + part.bytes, 0),
    failed_parts: 0,
  });
  expect(start('op-2026-11-28-h0000001', at + 2)).toEqual(outcome);
  expect(start('op-2026-11-28-h0000002', at + 2)).toMatchObject({ state: 'refused', code: 'daily_cap' });
  expect(start('op-2026-11-29-h0000003', at + DAY)).toMatchObject({ state: 'running' });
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

it('refuses without the bucket or a backup, and while a backup job, a restore or a verification runs', async () => {
  const empty = homeStore();
  const refused = (code: string) => ({ state: 'refused', code });
  expect(startBackupVerify(empty.storage, undefined, 'op-1', SLOT)).toMatchObject(refused('backup_unconfigured'));
  const { bucket: unused } = new MemoryBucket();
  expect(startBackupVerify(empty.storage, unused, 'op-2', SLOT)).toMatchObject(refused('backup_missing'));
  const { store, bucket, start, finish } = await backedUp();
  expect(start('op-3', SLOT + 1000, true)).toMatchObject(refused('busy'));
  // The next day's backup job runs: its first step stored it.
  await backupStep(store, bucket, SLOT + DAY);
  expect(start('op-4', SLOT + DAY + 500)).toMatchObject(refused('busy'));
  await backupJob(store, bucket, SLOT + DAY + 1000);
  // A refusal is not the day's run; a verification runs, and the next one waits.
  expect(start('op-5', SLOT + DAY + 60_000)).toMatchObject({ state: 'running' });
  expect(start('op-6', SLOT + 2 * DAY - 1000)).toMatchObject(refused('busy'));
  await finish(SLOT + DAY + 60_000);
  expect(backupVerifyOutcome(store.storage, 'op-5')).toMatchObject({ state: 'succeeded' });
});

it('goes on with a run of the release before, and knows the day it started', async () => {
  const { store, start, finish } = await backedUp();
  const at = SLOT + 3_600_000;
  const run = { run_id: 'op-old', prefix: PREFIX, backup_at: SLOT + 1000, started_at: at, next_at: at, errors: 0 };
  const counters = { parts: 0, rows: 0, bytes: 0, failed_parts: 0 };
  // As that release stored it: with the day beside the run, and without the mark of a first step.
  store.storage.kv.put('verify', {
    job: { ...run, counters, failures: {}, code: null, offset: 0 },
    last: null,
    started_on: '2026-11-28',
  });
  expect(backupVerifyOutcome(store.storage, 'op-old')).toMatchObject({ state: 'running', started_at: at });
  await finish(at);
  expect(backupVerifyOutcome(store.storage, 'op-old')).toMatchObject({ state: 'succeeded' });
  expect(start('op-new', at + 60_000)).toMatchObject({ state: 'refused', code: 'daily_cap' });
});
