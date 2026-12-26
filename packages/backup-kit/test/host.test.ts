/**
 * An app's whole backup (src/host.ts) in one object, over days of its own clock: the daily job, the second copy, the
 * check (src/check.ts), the operations' ledger and what the status says. Each of the parts has its own tests; here is how
 * they share the object. Synthetic values only.
 */
import { FakeBackupObjects } from '@ziyixi/backup-copy/testing';
import type { OperationFacts, OpRunOutcome } from '@ziyixi/ops-kit';
import { expect, it, vi } from 'vitest';
import {
  backupHost,
  backupReport,
  checkProgress,
  checkStarted,
  lastCheck,
  startCheck,
  type BackupHost,
} from '../src/host.ts';
import { CHECK_KEY, checkDue } from '../src/check.ts';
import { d1Backup, MANIFEST, VERIFY_ERRORS, VERIFY_RETRY_MS, verifyOps } from '../src/index.ts';
import { Bucket, clock, database, NOW, objectStorage, PREFIX } from './helpers.ts';

vi.spyOn(console, 'log').mockImplementation(() => undefined);

const DAY = 86_400_000;
const daily: OperationFacts = {
  tier: 'T1',
  undo: 'idempotent',
  target: null,
  untilMaxHours: null,
  perUtcDay: 1,
  via: null,
};

function app({ bucket = new Bucket(), copies = new FakeBackupObjects() } = {}) {
  const { db, d1 } = database('CREATE TABLE notes(id TEXT PRIMARY KEY, note TEXT); CREATE TABLE tags(id TEXT);');
  db.exec("INSERT INTO notes VALUES ('a', 'first'), ('b', 'second'); INSERT INTO tags VALUES ('t')");
  const { storage } = objectStorage('');
  const table = (name: string, columns: string[]) => ({ name, columns, key: ['id'] });
  const job = d1Backup(d1, {
    format: 'sample-backup-v1',
    section: 'sample',
    clock,
    tables: [table('notes', ['id', 'note']), table('tags', ['id'])],
    changes: { field: 'changes', read: () => Promise.resolve(0) },
  });
  const operations = { backup_now: daily, backup_verify: daily };
  const host = (bound = true): BackupHost =>
    backupHost(
      storage,
      bound ? { job, bucket: bucket.bucket, copies, operations } : { job, bucket: undefined, operations },
    );
  return { bucket, copies, host, job, storage };
}

/** The object's Alarm from `now` on, until nothing is due within the hour; answers the last step's time. */
async function run(host: BackupHost, now: number): Promise<number> {
  for (let steps = 0; steps < 100; steps++) {
    await host.step(now);
    const due = host.due();
    if (due > now + 3_600_000) return now;
    now = Math.max(due, now);
  }
  throw new Error('The backup does not come to rest');
}

let runs = 0;
function start(host: BackupHost, op: string, now: number, fields: object = {}) {
  runs += 1;
  const day = new Date(now).toISOString().slice(0, 10);
  const run_id = `op-${day}-${String(runs).padStart(8, '0')}`;
  return host.runOp({ run_id, op, target: null, until: null, reason: 'owner_question', via: 'agent', ...fields }, now);
}
const runOf = (outcome: OpRunOutcome) => {
  if (!('ok' in outcome)) throw new Error(outcome.error);
  return outcome.ok;
};

it('backs up, copies the backup and says so; an app’s status needs nothing else', async () => {
  const { bucket, copies, host } = app();
  const backup = host();
  expect(backup.due()).toBe(0);
  expect(backupReport(backup.report(), NOW)).toMatchObject({ counters: {}, signals: [], lastBackupAt: undefined });
  const done = await run(backup, NOW);
  // Every object of the backup, its manifest last, under the same keys.
  const created = copies.calls.filter(({ method }) => method === 'create').map(({ key }) => key);
  expect(created).toEqual([`${PREFIX}notes/00001.ndjson.gz`, `${PREFIX}tags/00001.ndjson.gz`, PREFIX + MANIFEST]);
  for (const key of created) expect(copies.objects.get(key)?.bytes).toEqual(bucket.objects.get(key)?.data);
  const report = backupReport(backup.report(), done);
  expect(report.signals).toEqual([]);
  expect(Object.keys(report.counters)).toEqual(['backup_age_seconds', 'second_copy_at_ms', 'second_copy_backup_at_ms']);
  expect(Date.parse(report.lastBackupAt ?? '')).toBe(report.counters.second_copy_backup_at_ms);
  // The job's record is in it only when it is asked for with the time to judge it by.
  expect(report.jobs).toEqual([]);
  const [job, ...others] = backupReport(backup.report(done), done).jobs ?? [];
  expect(others).toEqual([]);
  expect(job).toMatchObject({ late: false, recent_runs: [{ state: 'succeeded', attempt_count: 1 }] });
  // The next one is due the next day at the app's minute.
  expect(backup.due()).toBe(NOW + DAY);
});

it('checks the newest backup once a day, and reports what it found', async () => {
  const { bucket, host } = app();
  const backup = host();
  expect(runOf(start(backup, 'backup_verify', NOW)).code).toBe('backup_missing');
  const done = await run(backup, NOW);
  const before = new Map(bucket.objects);

  const passed = runOf(start(backup, 'backup_verify', done));
  expect(passed.state).toBe('queued');
  expect(backup.due()).toBe(done);
  // A manual backup's cleanup could delete the backup being checked.
  expect(runOf(start(backup, 'backup_now', done + DAY)).code).toBe('busy');
  expect(runOf(start(backup, 'backup_verify', done + DAY)).code).toBe('busy');
  await run(backup, done);
  const counters = { parts: 2, rows: 3, bytes: expect.any(Number) as number, failed_parts: 0 };
  expect(runOf(backup.getOpRun(passed.run_id, done))).toMatchObject({ state: 'succeeded', code: null, counters });
  expect(bucket.objects).toEqual(before);
  expect(verifyOps(backup.report().verify).counters).toMatchObject({
    backup_verify_ok: 1,
    backup_verify_at_ms: done,
  });
  expect(runOf(start(backup, 'backup_verify', done)).code).toBe('daily_cap');
  expect(runOf(start(backup, 'backup_verify', done, { target: 'notes' })).code).toBe('invalid_argument');

  // The next day's backup loses a part and has another one changed: both are found, the first names the run.
  const next = await run(backup, NOW + DAY);
  const { last_key: prefix = '' } = backup.report().backup ?? {};
  bucket.objects.delete(`${prefix}notes/00001.ndjson.gz`);
  const changed = bucket.objects.get(`${prefix}tags/00001.ndjson.gz`);
  if (changed) changed.data = changed.data.map((byte, index) => (index === 12 ? byte ^ 1 : byte));
  const failed = runOf(start(backup, 'backup_verify', next));
  await run(backup, next);
  expect(runOf(backup.getOpRun(failed.run_id, next))).toMatchObject({
    state: 'failed',
    code: 'part_missing',
    counters: { parts: 2, failed_parts: 2 },
  });
  const metrics = { part_missing: 1, sha256_mismatch: 1 };
  expect(verifyOps(backup.report().verify).signals).toEqual([{ code: 'backup_verify_failed', metrics }]);
});

it('reads a part again after a failure, and ends a check that keeps failing or finds no manifest', async () => {
  const { bucket, host } = app();
  const backup = host();
  let now = await run(backup, NOW);
  const check = async (failures: number) => {
    const { run_id } = runOf(start(backup, 'backup_verify', now));
    bucket.failGets = failures;
    await backup.step(now);
    for (let attempt = 1; attempt < failures; attempt++) await backup.step(now + attempt * VERIFY_RETRY_MS);
    await run(backup, now + failures * VERIFY_RETRY_MS);
    const ended = runOf(backup.getOpRun(run_id, now + 3_600_000));
    now = await run(backup, now + DAY);
    return ended.code ?? ended.state;
  };
  expect(await check(1)).toBe('succeeded');
  expect(await check(VERIFY_ERRORS)).toBe('storage_error');
  bucket.objects.delete((backup.report().backup?.last_key ?? '') + MANIFEST);
  expect(await check(0)).toBe('manifest_missing');
});

it('starts a backup at once when Home asks, and leaves the daily one where it was', async () => {
  const { host } = app();
  const backup = host();
  await run(backup, NOW);
  const now = NOW + DAY - 3_600_000 * 2;
  const manual = runOf(start(backup, 'backup_now', now));
  expect(manual.state).toBe('queued');
  expect(backup.due()).toBe(now);
  expect(runOf(start(backup, 'backup_verify', now)).code).toBe('busy');
  await run(backup, now);
  expect(runOf(backup.getOpRun(manual.run_id, now))).toMatchObject({
    state: 'succeeded',
    counters: { rows: 3, parts: 2, bytes: expect.any(Number) as number },
  });
  expect(backup.due()).toBe(NOW + DAY);
  expect(start(backup, 'backup_now', now, { reason: 'free text' })).toEqual({ error: 'invalid_input' });
  expect(backup.getOpRun('op-2026-11-28-99999999', now)).toEqual({ error: 'not_found' });
});

it('refuses a backup Home asks for while the first step of the daily one waits for the bucket', async () => {
  const { bucket, host } = app();
  const backup = host();
  const put = bucket.put.bind(bucket);
  let asked: OpRunOutcome | undefined;
  bucket.put = (...args) => {
    asked ??= start(backup, 'backup_now', NOW);
    return put(...args);
  };
  await run(backup, NOW);
  expect(asked).toMatchObject({ ok: { state: 'refused', code: 'busy' } });
  expect(backup.report().backup).toMatchObject({ status: 'ok' });
  expect(bucket.objects.get(PREFIX + MANIFEST)?.meta?.customMetadata).toMatchObject({ trigger: 'scheduled' });
});

it('without its bucket does nothing, says nothing and ends the runs that waited', async () => {
  const { host, copies } = app();
  const bound = host();
  const done = await run(bound, NOW);
  const check = runOf(start(bound, 'backup_verify', done));
  const later = done + DAY - 3_600_000;
  const calls = copies.calls.length;
  // A release took the bucket away.
  const unbound = host(false);
  await unbound.step(later);
  expect(runOf(unbound.getOpRun(check.run_id, later))).toMatchObject({ state: 'failed', code: 'backup_unconfigured' });
  expect(unbound.due()).toBe(Infinity);
  expect(copies.calls).toHaveLength(calls);
  expect(backupReport(unbound.report(), later)).toMatchObject({ counters: {}, signals: [] });
  for (const op of ['backup_now', 'backup_verify'])
    expect(runOf(start(unbound, op, later)).code).toBe('backup_unconfigured');
});

it('keeps the last completed verification while the next checks its original backup', async () => {
  const { host, storage, bucket } = app();
  const backup = host();
  const done = await run(backup, NOW);
  startCheck(storage, 'first', done);
  await run(backup, done);
  const previous = lastCheck(storage);
  expect(previous?.code).toBeNull();
  startCheck(storage, 'next', done + DAY);
  expect(lastCheck(storage)).toEqual(previous);
  // The next backup holds verification until it finishes and changes the latest pointer.
  await backup.step(done + DAY);
  expect(checkDue(storage, bucket.bucket)).toBe(Infinity);
  bucket.objects.delete(PREFIX + MANIFEST);
  await run(backup, done + DAY);
  expect(lastCheck(storage)).toMatchObject({ run_id: 'next', prefix: PREFIX, code: 'manifest_missing' });
});

it('holds a pending second copy while the next backup writes', async () => {
  const { host, job, storage, bucket, copies } = app();
  await run(backupHost(storage, { job, bucket: bucket.bucket }), NOW);
  const bound = host();
  await bound.step(NOW + DAY);
  expect(bound.report().backup?.status).toBe('running');
  expect(copies.calls).toHaveLength(0);
});

it.each([true, false])('explains a missing verification job with bucket bound=%s', async (bound) => {
  const { host, storage } = app();
  const backup = host();
  const done = await run(backup, NOW);
  const check = runOf(start(backup, 'backup_verify', done));
  storage.kv.delete(CHECK_KEY);
  expect(runOf(host(bound).getOpRun(check.run_id, done))).toMatchObject({
    state: 'failed',
    code: bound ? 'run_lost' : 'backup_unconfigured',
  });
});

it('keeps no ledger for an app that keeps its runs itself, whose check runs all the same', async () => {
  const { bucket, job, storage } = app();
  const backup = backupHost(storage, { job, bucket: bucket.bucket });
  const done = await run(backup, NOW);
  expect(checkStarted(storage)).toBeNull();
  startCheck(storage, 'run-1', done);
  expect(checkProgress(storage, 'run-1')).toBe('queued');
  expect(checkStarted(storage)).toBe(done);
  await run(backup, done);
  expect(checkProgress(storage, 'run-1')).toBeNull();
  expect(lastCheck(storage)).toMatchObject({ run_id: 'run-1', code: null });
  expect(checkStarted(storage)).toBe(done);
  expect([...storage.sql.exec("SELECT name FROM sqlite_master WHERE name = 'op_runs'")]).toEqual([]);
});
