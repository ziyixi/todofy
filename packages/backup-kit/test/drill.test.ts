/**
 * The app's own monthly restore drill (src/drill.ts): the main object's record and due times, a drill restored by the
 * shared restore into a scratch store and read back, a refused start, a failed restore, a timeout, a scratch that
 * cannot be reached, and what Ops reports. Each app's own tests wire its scratch object. Synthetic values only.
 */
import { expect, it } from 'vitest';
import { jobKey } from '@ziyixi/worker-jobs';
import {
  DRILL_DEADLINE_MS,
  DRILL_INTERVAL_MS,
  DRILL_KEY,
  DRILL_POLL_MS,
  DRILL_RETRY_MS,
  DRILL_STALE_MS,
  drillDue,
  drillOps,
  drillRecord,
  drillTick,
  provenBackup,
  RESTORE_MAX_ERRORS,
  type DrillRecord,
  type DrillScratch,
  type RestoreState,
  type SqlBackupConfig,
  sqlBackup,
  sqlRestore,
  startDrill,
} from '../src/index.ts';
import { Bucket, clock, DAILY, NOW, objectStorage, PREFIX, runJob } from './helpers.ts';

const SCHEMA = 'CREATE TABLE items (id INTEGER PRIMARY KEY AUTOINCREMENT, name TEXT NOT NULL);';
const config: SqlBackupConfig = {
  format: 'synthetic-drill-v1',
  schemaVersion: 1,
  clock,
  excludedTables: [],
  excluded: { tables: [], kv: ['backup', 'restore'] },
  order: 'rowid',
  kvSkip: ['backup', 'restore', jobKey(DAILY)],
};
const HOUR = 3_600_000;
const DAY = 24 * HOUR;
const severity = { warning: 'warning' as const };

/** A source store's backup, the main object's KV, and a scratch store whose calls answer as the app's class does. */
async function setup() {
  const source = objectStorage(SCHEMA);
  source.db.exec("INSERT INTO items (name) VALUES ('a'), ('b'), ('c')");
  source.storage.kv.put('settings', 1);
  const bucket = new Bucket();
  await runJob(sqlBackup(config), source.storage, bucket);
  const restore = sqlRestore(sqlBackup(config));
  const main = objectStorage('');
  const scratch = objectStorage(SCHEMA);
  let clock = NOW;
  const calls = {
    drillStart: () => startDrill(restore, scratch.storage, bucket.bucket, clock),
    drillState: () => Promise.resolve(restore.restoreState(scratch.storage) ?? null),
  } satisfies DrillScratch;
  /** The scratch's Alarm: the restore's steps until it ends. */
  const runScratch = async () => {
    for (let next: number | null = clock, steps = 0; next !== null && steps < 50; steps++)
      next = await restore.restoreStep(scratch.storage, bucket.bucket, next);
  };
  /** The main object's Alarm at `now`. */
  const tick = (now: number) => {
    clock = now;
    return drillTick(main.storage.kv, calls, now);
  };
  return { bucket, main, scratch, restore, runScratch, tick };
}

/** A scratch whose state is set by the test; `failing` makes the next call throw. */
function fakeScratch() {
  const scratch = {
    state: null as RestoreState | null,
    refusal: null as string | null,
    failing: false,
    starts: 0,
    drillStart() {
      if (scratch.failing) return Promise.reject(new Error('synthetic unavailable'));
      scratch.starts += 1;
      return Promise.resolve(scratch.refusal);
    },
    drillState() {
      if (scratch.failing) return Promise.reject(new Error('synthetic unavailable'));
      return Promise.resolve(scratch.state);
    },
  };
  return scratch;
}

const ended = (phase: 'done' | 'failed', overrides: Partial<RestoreState> = {}): RestoreState => ({
  backup: PREFIX,
  phase,
  drill: true,
  started_at: NOW,
  finished_at: NOW,
  backup_created_at: '2026-11-28T05:23:00Z',
  schema_version: 1,
  tables: [],
  next: { table: 0, part: 0 },
  loaded: { items: 3, kv: 1 },
  errors: 0,
  error_code: '',
  verification: [{ name: 'items', expected: 3, restored: 3, ok: true }],
  ...overrides,
});

it('drills the newest backup in the scratch, keeps the outcome, reports it and starts again after 30 days', async () => {
  const { main, scratch, runScratch, tick } = await setup();
  expect(drillRecord(main.storage.kv)).toBeNull();
  expect(drillDue(null, NOW)).toBe(NOW);
  expect(drillOps(null, NOW, severity)).toEqual({ counters: {}, signals: [] });

  let record = await tick(NOW);
  expect(record).toEqual({
    since: NOW,
    running: { started_at: NOW, checked_at: NOW },
    last: null,
    last_passed_at: null,
  });
  expect(main.storage.kv.get(DRILL_KEY)).toEqual(record);
  expect(drillDue(record, NOW)).toBe(NOW + DRILL_POLL_MS);
  // Not done yet: read back again later.
  record = await tick(NOW + DRILL_POLL_MS);
  expect(record.running).toEqual({ started_at: NOW, checked_at: NOW + DRILL_POLL_MS });

  await runScratch();
  expect(scratch.db.prepare('SELECT count(*) AS n FROM items').get()).toEqual({ n: 0 });
  const done = NOW + 2 * DRILL_POLL_MS;
  record = await tick(done);
  expect(record).toEqual({
    since: NOW,
    running: null,
    last_passed_at: done,
    last: { started_at: NOW, finished_at: done, backup: PREFIX, code: '', rows: 4 },
    passed_backup: PREFIX,
  });
  expect(provenBackup(record)).toBe(PREFIX);
  expect(drillDue(record, done)).toBe(done + DRILL_INTERVAL_MS);
  expect(drillOps(record, done + 5 * HOUR, severity)).toEqual({
    counters: { restore_drill_age_hours: 5 },
    signals: [],
  });

  // The next month's drill starts over the scratch's ended state.
  const next = done + DRILL_INTERVAL_MS;
  record = await tick(next);
  expect(record.running).toEqual({ started_at: next, checked_at: next });
  await runScratch();
  record = await tick(next + DRILL_POLL_MS);
  expect(record).toMatchObject({ running: null, last: { code: '', rows: 4 }, last_passed_at: next + DRILL_POLL_MS });
});

it('keeps a refused start and a failed restore as failed drills, tried again after a day', async () => {
  const { bucket, main, tick } = await setup();
  bucket.objects.clear();
  let record = await tick(NOW);
  expect(record).toEqual({
    since: NOW,
    running: null,
    last_passed_at: null,
    last: { started_at: NOW, finished_at: NOW, backup: '', code: 'backup_not_found', rows: 0 },
  });
  expect(drillDue(record, NOW)).toBe(NOW + DRILL_RETRY_MS);
  expect(drillOps(record, NOW + 2 * HOUR, severity)).toEqual({
    counters: {},
    signals: [{ code: 'restore_drill_failed', severity: 'warning', metrics: { backup_not_found: 1, age_hours: 2 } }],
  });

  const again = await setup();
  await again.tick(NOW);
  again.bucket.failGets = RESTORE_MAX_ERRORS;
  await again.runScratch();
  record = await again.tick(NOW + DRILL_POLL_MS);
  expect(record.last).toMatchObject({ backup: PREFIX, code: 'storage_error' });
  expect(record.last_passed_at).toBeNull();
  expect(provenBackup(record)).toBeUndefined();
  expect(drillDue(record, NOW + DRILL_POLL_MS)).toBe(NOW + DRILL_POLL_MS + DRILL_RETRY_MS);
  // The record of the first object is its own.
  expect(drillRecord(main.storage.kv)?.last?.code).toBe('backup_not_found');
});

it('tries a failed drill again at once under another release, when the app passes its release', async () => {
  const kv = objectStorage('').storage.kv;
  const scratch = fakeScratch();
  scratch.refusal = 'backup_unsupported';
  // A record kept before the release was (no build): an app that passes one tries again at once.
  let record = await drillTick(kv, scratch, NOW);
  expect(record.last).toEqual({ started_at: NOW, finished_at: NOW, backup: '', code: 'backup_unsupported', rows: 0 });
  expect(drillDue(record, NOW)).toBe(NOW + DRILL_RETRY_MS);
  expect(drillDue(record, NOW + HOUR, 'a1')).toBe(NOW + HOUR);

  // Failed again under release a1: the next try is a day later under a1, at once under a2.
  record = await drillTick(kv, scratch, NOW + HOUR, 'a1');
  expect(record.last).toMatchObject({ code: 'backup_unsupported', build: 'a1' });
  expect(drillDue(record, NOW + HOUR, 'a1')).toBe(NOW + HOUR + DRILL_RETRY_MS);
  expect(drillDue(record, NOW + 2 * HOUR, 'a2')).toBe(NOW + 2 * HOUR);

  // A passed drill waits its 30 days whatever the release.
  scratch.refusal = null;
  await drillTick(kv, scratch, NOW + 2 * HOUR, 'a2');
  scratch.state = ended('done');
  record = await drillTick(kv, scratch, NOW + 3 * HOUR, 'a2');
  expect(record.last).toMatchObject({ code: '', build: 'a2' });
  expect(drillDue(record, NOW + 3 * HOUR, 'a3')).toBe(NOW + 3 * HOUR + DRILL_INTERVAL_MS);
});

it('ends a drill that fails a verification or runs past its deadline', async () => {
  const kv = objectStorage('').storage.kv;
  const scratch = fakeScratch();
  await drillTick(kv, scratch, NOW);
  scratch.state = ended('done', { verification: [{ name: 'items', expected: 3, restored: 2, ok: false }] });
  let record = await drillTick(kv, scratch, NOW + DRILL_POLL_MS);
  expect(record.last).toMatchObject({ code: 'verification_failed', rows: 4 });

  // A drill that compared nothing proves nothing.
  for (const verification of [[], null]) {
    scratch.state = ended('done', { verification });
    await drillTick(kv, scratch, NOW + DAY / 2);
    record = await drillTick(kv, scratch, NOW + DAY / 2 + DRILL_POLL_MS);
    expect(record.last?.code).toBe('verification_failed');
  }

  scratch.state = ended('failed', { error_code: '' });
  await drillTick(kv, scratch, NOW + DAY);
  record = await drillTick(kv, scratch, NOW + DAY + DRILL_POLL_MS);
  expect(record.last?.code).toBe('restore_failed');

  // A state that is not this drill's end (still running, or no drill) waits until the deadline.
  scratch.state = { ...ended('done'), phase: 'running' };
  const start = NOW + 2 * DAY;
  await drillTick(kv, scratch, start);
  record = await drillTick(kv, scratch, start + DRILL_DEADLINE_MS - 1);
  expect(record.running).toEqual({ started_at: start, checked_at: start + DRILL_DEADLINE_MS - 1 });
  const { drill: _, ...notDrill } = ended('done');
  scratch.state = notDrill;
  record = await drillTick(kv, scratch, start + DRILL_DEADLINE_MS);
  expect(record).toMatchObject({ running: null, last: { started_at: start, code: 'drill_timeout' } });
  expect(scratch.starts).toBe(5);
});

it('tries a scratch that cannot be reached again in 5 minutes, without a failed drill', async () => {
  const kv = objectStorage('').storage.kv;
  const scratch = fakeScratch();
  scratch.failing = true;
  let record: DrillRecord = await drillTick(kv, scratch, NOW);
  expect(record).toEqual({
    since: NOW,
    running: null,
    last: null,
    last_passed_at: null,
    retry_at: NOW + DRILL_POLL_MS,
  });
  expect(drillDue(record, NOW)).toBe(NOW + DRILL_POLL_MS);
  expect(drillOps(record, NOW, severity)).toEqual({ counters: {}, signals: [] });

  scratch.failing = false;
  record = await drillTick(kv, scratch, NOW + DRILL_POLL_MS);
  expect(record).toEqual({
    since: NOW,
    running: { started_at: NOW + DRILL_POLL_MS, checked_at: NOW + DRILL_POLL_MS },
    last: null,
    last_passed_at: null,
  });
  scratch.failing = true;
  record = await drillTick(kv, scratch, NOW + 2 * DRILL_POLL_MS);
  expect(record).toMatchObject({ running: { started_at: NOW + DRILL_POLL_MS }, retry_at: NOW + 3 * DRILL_POLL_MS });
});

it('reports a drill that has not passed for 35 days as stale', () => {
  const never: DrillRecord = {
    since: NOW,
    running: { started_at: NOW, checked_at: NOW },
    last: null,
    last_passed_at: null,
  };
  expect(drillOps(never, NOW + DRILL_STALE_MS, severity).signals).toEqual([]);
  expect(drillOps(never, NOW + DRILL_STALE_MS + 1, severity).signals).toEqual([
    { code: 'restore_drill_stale', severity: 'warning', metrics: { has_passed: 0 } },
  ]);

  const passed = NOW + DAY;
  const failedSince: DrillRecord = {
    since: NOW,
    running: null,
    last_passed_at: passed,
    last: {
      started_at: passed + DRILL_INTERVAL_MS,
      finished_at: passed + DRILL_INTERVAL_MS,
      backup: '',
      code: 'backup_not_found',
      rows: 0,
    },
  };
  const now = passed + DRILL_STALE_MS + HOUR;
  expect(drillOps(failedSince, now, severity)).toEqual({
    counters: { restore_drill_age_hours: 841 },
    signals: [
      { code: 'restore_drill_failed', severity: 'warning', metrics: { backup_not_found: 1, age_hours: 121 } },
      { code: 'restore_drill_stale', severity: 'warning', metrics: { age_hours: 841, has_passed: 1 } },
    ],
  });
});

it('takes the pace of an app whose backups turn over in a week', () => {
  const pace = { intervalMs: 6 * DAY, staleMs: 7 * DAY };
  const last = { started_at: NOW, finished_at: NOW, backup: PREFIX, code: '', rows: 1 };
  const record: DrillRecord = { since: NOW, running: null, last, last_passed_at: NOW };
  expect(drillDue(record, NOW, undefined, pace)).toBe(NOW + 6 * DAY);
  expect(drillOps(record, NOW + 7 * DAY, severity, pace).signals).toEqual([]);
  expect(drillOps(record, NOW + 7 * DAY + 1, severity, pace).signals).toMatchObject([{ code: 'restore_drill_stale' }]);
});

it('names the backup the newest passed drill proved, which a failed drill after it does not take away', async () => {
  const kv = objectStorage('').storage.kv;
  const scratch = fakeScratch();
  expect(provenBackup(null)).toBeUndefined();
  await drillTick(kv, scratch, NOW);
  scratch.state = ended('done');
  let record = await drillTick(kv, scratch, NOW + DRILL_POLL_MS);
  expect(record.passed_backup).toBe(PREFIX);

  scratch.state = ended('failed', { error_code: 'storage_error' });
  const later = NOW + DRILL_INTERVAL_MS;
  await drillTick(kv, scratch, later);
  record = await drillTick(kv, scratch, later + DRILL_POLL_MS);
  expect(record).toMatchObject({ last: { code: 'storage_error' }, last_passed_at: NOW + DRILL_POLL_MS });
  expect(provenBackup(record)).toBe(PREFIX);
  // The failure is reported until a drill passes, also while the next one runs.
  record = await drillTick(kv, scratch, later + DRILL_POLL_MS + DRILL_RETRY_MS);
  expect(record.running).not.toBeNull();
  expect(drillOps(record, later + 2 * DAY, severity).signals.map(({ code }) => code)).toEqual(['restore_drill_failed']);
  expect(drillRecord(kv)?.passed_backup).toBe(PREFIX);

  // A record from before passed_backup was kept: its last drill, when that passed.
  const { passed_backup: _, ...old } = record;
  if (old.last === null) throw new Error('the drill ended');
  expect(provenBackup({ ...old, last: { ...old.last, code: '' } })).toBe(PREFIX);
  expect(provenBackup(old)).toBeUndefined();
});
