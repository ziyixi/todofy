/**
 * ops-v1 in workerd (../../../docs/design.md §7, contracts/ops-v1): the named entrypoint Ops of the Worker "watch"
 * called over a service binding, as the dashboard calls it. status() answers counts that a strict read of the contract
 * accepts and that never carry a watch's name, URL or page text, and arms a missing alarm (real alarms); setGuard()
 * sheds: scheduled checks wait for a day since the last one and the daily sweep waits, while an owner's check still
 * runs; an input the contract refuses rejects with invalid_input. ops.catalog.v1's backup_now (src/op-runs.ts): refused
 * without the bucket, on an empty store, after a recent backup and past its daily run; accepted, it waits for the next
 * alarm step without holding a write, then copies the store with writes refused, ends succeeded with its counters and a
 * manual manifest, and leaves the daily slot; while a restore runs runOp and getOpRun answer unavailable and write
 * nothing, and the restored ledger reads the run the backup was making as lost; once the bucket's binding is gone a
 * queued run ends backup_unconfigured, while a job already copying keeps its run running until it ends with the binding
 * back.
 */
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { fromWire } from '@ziyixi/proto/wire-json';
import { OpRunSchema } from '@ziyixi/proto/ops/catalog/v1/op_catalog_pb';
import { OpsStatusSchema } from '@ziyixi/proto/ops/v1/ops_pb';
import { BackupRestore_State } from '@ziyixi/proto/common/backup/v1/backup_pb';
import { STATUS_ROWS_MAX } from '../../src/ops-status.ts';
import { page } from '../fake-sites.ts';
import { DAY, HOUR, MINUTE, op, reasonOf, rejection, resetWatches, startHarness, T0, type Harness } from './harness.ts';

const iso = (ms: number): string => new Date(ms).toISOString().replace('.000Z', 'Z');
/**
 * The most SQLite rows one runOp of backup_now reads on a small ledger: its row, the day's runs, the emptiness check (six
 * EXISTS), the backup state, the prune and the bounds' counts (each over the ledger: at its bounds up to 2,000 rows, a
 * few times a day). Measured 13 (2026-11-28).
 */
const RUN_OP_ROWS = 40;

describe('the Ops entrypoint (manual alarms)', () => {
  let h: Harness;
  beforeAll(async () => {
    h = await startHarness();
  });
  afterAll(async () => {
    await h.dispose();
  });

  it('status() counts what the inbox and the scheduler hold, in the contract, with no name or URL', async () => {
    h.sites.html(
      'https://shop.example.org/kettle',
      page('Kettle', '<p>A synthetic kettle costs 30 dollars today.</p>'),
    );
    await h.clock(T0);
    await h.api.createWatch({
      watchId: 'kettle',
      requestId: op(),
      watch: {
        displayName: '合成：水壶',
        uri: 'https://shop.example.org/kettle',
        stability: { skipConfirmation: true },
      },
    });
    await h.run(T0);
    h.sites.html(
      'https://shop.example.org/kettle',
      page('Kettle', '<p>A synthetic kettle costs 25 dollars today.</p>'),
    );
    await h.clock(T0 + 7 * HOUR);
    await h.run(T0 + 7 * HOUR);
    const status = (await h.opsStatus()) as {
      app: string;
      health: string;
      counters: Record<string, number>;
      capabilities: string[];
      modes: Record<string, boolean>;
    };
    // A strict read by the generated codec: every rule of the contract holds.
    expect(() => fromWire(OpsStatusSchema, status, { strict: true })).not.toThrow();
    expect(status.app).toBe('watch');
    expect(status.health).toBe('ok');
    expect(status.capabilities).toEqual(['guard', 'op_catalog']);
    expect(status.modes).toEqual({ maintenance: false, notifications: false });
    expect(status.counters).toMatchObject({
      watches_active: 1,
      watches_broken: 0,
      changes_new: 1,
      notifications_pending: 1,
    });
    const text = JSON.stringify(status);
    for (const leak of ['水壶', 'shop.example.org', 'kettle', 'dollars']) expect(text).not.toContain(leak);
    await resetWatches(h);
  });

  it('setGuard() sheds: a scheduled check waits a day since the last, an owner check runs, the sweep waits', async () => {
    const at = T0 + 10 * DAY;
    h.sites.html('https://news.example.org/a', page('A', '<p>Synthetic page A, checked every hour.</p>'));
    h.sites.html('https://blog.example.org/b', page('B', '<p>Synthetic page B, checked every hour.</p>'));
    await h.clock(at);
    for (const [id, url] of [
      ['a', 'https://news.example.org/a'],
      ['b', 'https://blog.example.org/b'],
    ] as const) {
      await h.api.createWatch({
        watchId: id,
        requestId: op(),
        watch: { displayName: id, uri: url, checkIntervalMinutes: 60, stability: { skipConfirmation: true } },
      });
    }
    await h.run(at);
    const before = await h.sql<{ id: string; last_check_at: number }>(
      'SELECT id, last_check_at FROM watches ORDER BY id',
    );
    expect(before.every((row) => row.last_check_at >= at)).toBe(true);

    const shed = await h.opsSetGuard({ level: 'shed', reason: 'do_rows_read_high', until: iso(at + DAY + HOUR) });
    expect(shed).toMatchObject({
      level: 'shed',
      reason: 'do_rows_read_high',
      deferred: ['scheduled_checks', 'daily_sweep'],
    });
    // Two hours on: both are due by their schedule, neither is checked; the alarm sleeps (at most its idle interval).
    const { next, outcomes } = await h.step(at + 2 * HOUR);
    expect(outcomes).toEqual({});
    expect(next).toBe(at + 2 * HOUR + 6 * HOUR);
    // An owner's check is not deferred.
    await h.clock(at + 2 * HOUR);
    await h.api.checkWatch({ name: 'watches/a', requestId: op() });
    await h.run(at + 2 * HOUR);
    const after = await h.sql<{ id: string; last_check_at: number }>(
      'SELECT id, last_check_at FROM watches ORDER BY id',
    );
    expect(after.map((row) => [row.id, row.last_check_at >= at + 2 * HOUR])).toEqual([
      ['a', true],
      ['b', false],
    ]);
    // status() shows the shed.
    const status = (await h.opsStatus()) as { guard: { level: string }; signals: { code: string }[] };
    expect(status.guard.level).toBe('shed');
    expect(status.signals.map((signal) => signal.code)).toContain('guard_shed');
    // The next UTC day, still shed: b, a day since its last check, is checked (the bound); a, checked by the owner
    // since, waits; the sweep of the new day waits.
    const swept = (await h.sql<{ value: string }>("SELECT value FROM meta WHERE key = 'swept_day'"))[0]?.value;
    expect(swept).toBe(iso(at).slice(0, 10));
    const bound = await h.step(at + DAY + 5 * MINUTE);
    expect(bound.outcomes).toEqual({ unchanged: 1 });
    expect((await h.sql<{ value: string }>("SELECT value FROM meta WHERE key = 'swept_day'"))[0]?.value).toBe(swept);
    // Back to normal: the schedule applies again at once.
    await h.clock(at + DAY + 5 * MINUTE);
    expect(await h.opsSetGuard({ level: 'normal', reason: 'quota_recovered', until: null })).toMatchObject({
      level: 'normal',
      deferred: [],
    });
    const resumed = await h.step(at + DAY + 6 * MINUTE);
    expect(resumed.outcomes).toEqual({ unchanged: 1 });
    await resetWatches(h);
  });

  it("pause_checks holds every scheduled check but the owner's, resumes only what it paused, and ends early", async () => {
    const at = T0 + 20 * DAY;
    h.sites.html('https://news.example.org/p', page('P', '<p>Synthetic page P, checked every hour.</p>'));
    h.sites.html('https://blog.example.org/q', page('Q', '<p>Synthetic page Q, checked every hour.</p>'));
    h.sites.html('https://docs.example.org/r', page('R', '<p>Synthetic page R, checked every hour.</p>'));
    await h.clock(at);
    for (const [id, url] of [
      ['p', 'https://news.example.org/p'],
      ['q', 'https://blog.example.org/q'],
      ['r', 'https://docs.example.org/r'],
    ] as const) {
      await h.api.createWatch({
        watchId: id,
        requestId: op(),
        watch: { displayName: id, uri: url, checkIntervalMinutes: 60, stability: { skipConfirmation: true } },
      });
    }
    await h.run(at);
    // The owner pauses r before the operation does.
    const r = await h.api.getWatch({ name: 'watches/r' });
    await h.api.pauseWatch({ name: 'watches/r', requestId: op(), etag: r.etag });

    const paused = strict(await h.opsRunOp(pauseInput('op-2026-11-28-0000f001', at + 3 * HOUR)));
    expect([paused.state, paused.code, (paused as { effect_until?: string }).effect_until]).toEqual([
      'succeeded',
      null,
      new Date(at + 3 * HOUR).toISOString(),
    ]);
    // Two hours on, p and q are due by their schedule and neither is checked; the alarm sleeps until the pause ends.
    const held = await h.step(at + 2 * HOUR);
    expect(held.outcomes).toEqual({});
    expect(held.next).toBe(at + 3 * HOUR);
    await h.clock(at + 2 * HOUR);
    const status = (await h.opsStatus()) as {
      health: string;
      signals: { code: string; severity: string; metrics: Record<string, number>; since?: string }[];
    };
    expect(status.health).toBe('ok');
    expect(status.signals.find((signal) => signal.code === 'op_paused')).toEqual({
      code: 'op_paused',
      severity: 'info',
      metrics: { seconds_left: 3600 },
      since: iso(at),
    });
    // The owner's check still runs.
    await h.api.checkWatch({ name: 'watches/p', requestId: op() });
    await h.run(at + 2 * HOUR);
    const checked = await h.sql<{ id: string; last_check_at: number; state: string }>(
      'SELECT id, last_check_at, state FROM watches ORDER BY id',
    );
    expect(checked.map((row) => [row.id, row.last_check_at >= at + 2 * HOUR])).toEqual([
      ['p', true],
      ['q', false],
      ['r', false],
    ]);
    // Its end: q is checked again (p too if its schedule is due), r stays the owner's pause.
    await h.step(at + 3 * HOUR);
    const after = await h.sql<{ id: string; last_check_at: number; state: string }>(
      'SELECT id, last_check_at, state FROM watches ORDER BY id',
    );
    expect(
      after.filter((row) => row.id !== 'p').map((row) => [row.id, row.state, row.last_check_at >= at + 3 * HOUR]),
    ).toEqual([
      ['q', 'active', true],
      ['r', 'paused', false],
    ]);
    // Paused again, then ended early by an until at or before now: the next step checks what is due at once.
    await h.clock(at + 4 * HOUR);
    strict(await h.opsRunOp(pauseInput('op-2026-11-28-0000f002', at + 10 * HOUR)));
    expect((await h.step(at + 5 * HOUR)).outcomes).toEqual({});
    await h.clock(at + 5 * HOUR);
    const end = strict(await h.opsRunOp(pauseInput('op-2026-11-28-0000f003', at + 5 * HOUR)));
    expect([end.state, end.counters]).toEqual(['succeeded', { ended: 1 }]);
    expect((await h.step(at + 5 * HOUR + MINUTE)).outcomes).toEqual({ unchanged: 2 });
    expect(
      ((await h.opsStatus()) as { signals: { code: string }[] }).signals.map((signal) => signal.code),
    ).not.toContain('op_paused');
    await resetWatches(h);
  });

  it('status() reads at most STATUS_ROWS_MAX rows at the bounds (SQLite rows are a budget, docs/design.md §8)', async () => {
    // The bounds: 50 watches, 1,000 new changes and more, 500 undelivered events, 300 intents of 30 days (a week of
    // them unsettled or ended badly, as many recorded today as Todofy allows).
    const at = T0 + 20 * DAY + 12 * HOUR;
    await h.clock(at);
    await h.sql(
      `WITH RECURSIVE n(i) AS (SELECT 1 UNION ALL SELECT i + 1 FROM n WHERE i < 50)
       INSERT INTO watches (id, settings, host, read_hash, check_hash, state, etag, create_time, update_time, failures, failure_start)
       SELECT 'bound' || i, '{}', 'b' || i || '.example.org', 'r', 'c', CASE WHEN i % 10 = 0 THEN 'broken' ELSE 'active' END, 'e', ?, ?, i % 3, ? FROM n`,
      at - DAY,
      at - DAY,
      at - DAY,
    );
    await h.sql(
      `WITH RECURSIVE n(i) AS (SELECT 1 UNION ALL SELECT i + 1 FROM n WHERE i < 1200)
       INSERT INTO changes (id, watch_id, state, trigger_kind, summary, added, removed, diff, detect_time)
       SELECT printf('bound%05d', i), 'bound' || (1 + i % 50), CASE WHEN i <= 1100 THEN 'confirmed' ELSE 'acknowledged' END, 'any_change', 's', 1, 0, '', ? FROM n`,
      at - HOUR,
    );
    await h.sql(
      `WITH RECURSIVE n(i) AS (SELECT 1 UNION ALL SELECT i + 1 FROM n WHERE i < 600)
       INSERT INTO notifications (kind, watch_id, change_id, policy, created_at, delivered_at)
       SELECT 'change_confirmed', 'bound' || (1 + i % 50), printf('bound%05d', i), 'digest', ?, CASE WHEN i <= 500 THEN NULL ELSE ? END FROM n`,
      at - HOUR,
      at - HOUR,
    );
    // 300 sink rows: 70 open (a week of carried-over ones), 70 ended badly this week, 10 created today, the rest
    // settled before.
    await h.sql(
      `WITH RECURSIVE n(i) AS (SELECT 1 UNION ALL SELECT i + 1 FROM n WHERE i < 300)
       INSERT INTO intents (intent_id, kind, day, payload, events, state, attempts, next_at, last_code, recorded_at, created_at, updated_at)
       SELECT 'urgent-bound' || i, 'urgent', '2026-10-21', '', 1,
              CASE WHEN i <= 70 THEN 'open' WHEN i <= 140 THEN 'expired' ELSE 'recorded' END,
              1, ?, CASE WHEN i <= 70 THEN 'unavailable' ELSE 'created' END,
              CASE WHEN i > 140 AND i <= 150 THEN ? - 3600000 WHEN i > 150 THEN ? - 10 * 86400000 END,
              ? - (i % 30) * 86400000, CASE WHEN i > 70 AND i <= 140 THEN ? - 86400000 ELSE ? - 20 * 86400000 END FROM n`,
      at + HOUR,
      at,
      at,
      at,
      at,
      at,
    );
    await h.rows();
    const status = (await h.opsStatus()) as { counters: Record<string, number>; signals: { code: string }[] };
    const { read, written } = await h.rows();
    console.log(`rows: status() at the bounds read ${String(read)}, wrote ${String(written)}`);
    expect(status.counters).toMatchObject({
      watches_active: 45,
      watches_broken: 5,
      changes_new: 1000,
      notifications_pending: 500,
      intents_open: 70,
      intents_sent_today: 10,
    });
    expect(status.signals.map((signal) => signal.code)).toContain('notify_unsettled');
    expect(read).toBeLessThanOrEqual(STATUS_ROWS_MAX);
    expect(written).toBe(0);
    for (const table of ['watches', 'changes', 'notifications', 'intents']) await h.sql(`DELETE FROM ${table}`);
  });

  it('an input the contract refuses rejects with invalid_input', async () => {
    await h.clock(T0);
    await expect(h.opsSetGuard({ level: 'shed', reason: 'Not A Code', until: iso(T0 + HOUR) })).rejects.toThrow(
      'invalid_input',
    );
    await expect(h.opsSetGuard({ level: 'shed', reason: 'x', until: iso(T0 + 40 * HOUR) })).rejects.toThrow(
      'invalid_input',
    );
    await expect(h.opsRunOp({ ...runInput('op-2026-10-01-0000aaaa'), via: 'cron' })).rejects.toThrow('invalid_input');
    await expect(h.opsGetOpRun('NOT AN ID')).rejects.toThrow('invalid_input');
  });

  it('backup_now without the bucket is refused (backup_unconfigured); a run it has none of is not_found', async () => {
    await h.clock(T0);
    expect(strict(await h.opsRunOp(runInput('op-2026-10-01-0000bbbb')))).toMatchObject({
      state: 'refused',
      code: 'backup_unconfigured',
    });
    await expect(h.opsGetOpRun('op-2026-10-01-0000ffff')).rejects.toThrow('not_found');
  });
});

/** RunOpInput for pause_checks, as Home sends it. */
function pauseInput(runId: string, until: number): Record<string, unknown> {
  return {
    run_id: runId,
    op: 'pause_checks',
    target: null,
    until: new Date(until).toISOString(),
    reason: 'watches_broken',
    via: 'owner_mcp',
  };
}

/** RunOpInput for backup_now, as Home sends it. */
function runInput(runId: string, extra: Record<string, unknown> = {}): Record<string, unknown> {
  return { run_id: runId, op: 'backup_now', target: null, until: null, reason: 'backup_stale', via: 'agent', ...extra };
}

/** An OpRun read back strictly with the contract's rules, as Home reads it. */
function strict(run: unknown): {
  state: string;
  code: string | null;
  started_at: string;
  finished_at: string | null;
  counters: Record<string, number>;
} {
  expect(() => fromWire(OpRunSchema, run as never, { strict: true })).not.toThrow();
  return run as ReturnType<typeof strict>;
}

describe('backup_now over ops.catalog.v1 (manual alarms, the backup buckets bound)', () => {
  let h: Harness;
  beforeAll(async () => {
    // A page request may be held by a test (the last one) longer than the harness's default 10 s.
    h = await startHarness({ backups: true, evidence: true, bindings: { DEV_FETCH_TIMEOUT_MS: '20000' } });
  });
  afterAll(async () => {
    await h.dispose();
  });
  const KETTLE = 'https://shop.example.org/kettle';
  const backupState = async () =>
    JSON.parse((await h.sql<{ value: string }>(`SELECT value FROM meta WHERE key = 'backup'`))[0]?.value ?? 'null') as {
      next_run: number;
      last_key: string;
      manual?: string | null;
      job: { manual?: string } | null;
    } | null;

  it('is refused on an empty store, after a recent backup and past its daily run; the same run_id answers the same', async () => {
    await h.clock(T0);
    expect(strict(await h.opsRunOp(runInput('op-2026-10-01-00000001')))).toMatchObject({
      state: 'refused',
      code: 'store_empty',
    });
    h.sites.html(KETTLE, page('Kettle', '<p>A synthetic kettle costs 30 coins today.</p>'));
    await h.api.createWatch({
      watchId: 'kettle',
      requestId: op(),
      watch: { displayName: '合成：水壶', uri: KETTLE, stability: { skipConfirmation: true } },
    });
    // The first alarm backs the store up at once (the bucket was just bound), then checks.
    await h.run(T0);
    expect((await backupState())?.last_key).toBe('backups/2026-10-01T000000Z/');
    await h.clock(T0 + HOUR);
    const recent = strict(await h.opsRunOp(runInput('op-2026-10-01-00000002')));
    expect(recent).toMatchObject({
      state: 'refused',
      code: 'recent_backup',
      started_at: new Date(T0 + HOUR).toISOString(),
    });
    await h.clock(T0 + 2 * HOUR);
    expect(await h.opsRunOp(runInput('op-2026-10-01-00000002'))).toEqual(recent);
    expect(await h.opsGetOpRun('op-2026-10-01-00000002')).toEqual(recent);
    expect(strict(await h.opsRunOp(runInput('op-2026-10-01-00000002', { reason: 'backup_failed' })))).toMatchObject({
      state: 'refused',
      code: 'run_id_reused',
    });
  });

  it('waits for the next step without holding a write, copies with writes refused, ends with its counters', async () => {
    const at = T0 + 21 * HOUR;
    const slot = (await backupState())?.next_run;
    expect(slot).toBe(Date.parse('2026-10-02T11:23:00Z'));
    await h.clock(at);
    await h.rows();
    const queued = strict(await h.opsRunOp(runInput('op-2026-10-01-00000003')));
    const rows = await h.rows();
    console.log(`rows: runOp backup_now read ${String(rows.read)}, wrote ${String(rows.written)}`);
    expect(rows.read).toBeLessThanOrEqual(RUN_OP_ROWS);
    expect(queued).toMatchObject({
      state: 'queued',
      code: null,
      started_at: new Date(at).toISOString(),
      finished_at: null,
      counters: {},
    });
    expect(await backupState()).toMatchObject({ manual: 'op-2026-10-01-00000003', job: null });
    // Queued, nothing copies yet: a write goes through.
    await h.api.pauseWatch({ name: 'watches/kettle', requestId: op() });
    // A second run the same UTC day: its daily run is taken.
    expect(strict(await h.opsRunOp(runInput('op-2026-10-01-00000004')))).toMatchObject({
      state: 'refused',
      code: 'daily_cap',
    });
    // The next step starts the job: from now until it ends, writes wait.
    await h.step(at);
    expect(strict(await h.opsGetOpRun('op-2026-10-01-00000003')).state).toBe('running');
    expect((await backupState())?.job?.manual).toBe('op-2026-10-01-00000003');
    expect(reasonOf(await rejection(h.api.resumeWatch({ name: 'watches/kettle', requestId: op() })))).toBe(
      'BACKUP_RUNNING',
    );
    await h.run(at + 1000);
    const done = strict(await h.opsGetOpRun('op-2026-10-01-00000003'));
    expect(done.state).toBe('succeeded');
    expect(Object.keys(done.counters)).toEqual(['rows', 'parts', 'bytes', 'evidence_objects', 'evidence_missing']);
    expect(done.counters.rows).toBeGreaterThan(0);
    expect(Date.parse(done.finished_at ?? '')).toBeGreaterThan(at);
    // A manual backup: its manifest says so, it is the newest backup, and the daily slot is where it was.
    const state = await backupState();
    expect(state).toMatchObject({ last_key: 'backups/2026-10-01T210000Z/', manual: null, job: null, next_run: slot });
    const bucket = (await h.mf.getR2Bucket('BACKUPS', 'watch')) as unknown as R2Bucket;
    expect(
      await (await bucket.get('backups/2026-10-01T210000Z/manifest.json'))?.json<{ trigger: string }>(),
    ).toMatchObject({ trigger: 'manual' });
    const status = (await h.opsStatus()) as {
      capabilities: string[];
      counters: Record<string, number>;
      signals: { code: string }[];
    };
    expect(status.capabilities).toEqual(['guard', 'op_catalog']);
    // The restore drill the first backup started never ran here (manual alarms: its scratch is not stepped), so it
    // timed out; runtime/restore.test.ts runs one.
    expect(status.signals.map((signal) => signal.code).filter((code) => !code.startsWith('restore_drill'))).toEqual([]);
    // Writes go on; the run is recorded, so a repeat of it answers the same.
    await h.api.resumeWatch({ name: 'watches/kettle', requestId: op() });
    expect(await h.opsRunOp(runInput('op-2026-10-01-00000003'))).toEqual(done);
    // The next UTC day, the slot not due yet: the backup three hours ago is recent.
    await h.clock(Date.parse('2026-10-02T00:00:00Z'));
    expect(strict(await h.opsRunOp(runInput('op-2026-10-02-00000005')))).toMatchObject({
      state: 'refused',
      code: 'recent_backup',
    });
    const text = JSON.stringify([done, status]);
    for (const leak of ['水壶', 'shop.example.org', 'kettle']) expect(text).not.toContain(leak);
  });

  it('answers unavailable and writes nothing while a restore runs; the restored ledger reads the copied run as lost', async () => {
    const at = Date.parse('2026-10-02T01:00:00Z');
    await h.clock(at);
    // An empty store (as after a loss): nothing a backup keeps.
    for (const table of ['watches', 'snapshots', 'changes', 'notifications', 'intents', 'evidence_snapshots'])
      await h.sql(`DELETE FROM ${table}`);
    expect(strict(await h.opsRunOp(runInput('op-2026-10-02-00000006')))).toMatchObject({
      state: 'refused',
      code: 'store_empty',
    });
    await h.backup.restoreBackup({ name: 'backupStatus', backup: '' });
    const before = await h.sql<{ n: number }>(`SELECT count(*) AS n FROM op_runs`);
    await expect(h.opsRunOp(runInput('op-2026-10-02-00000007'))).rejects.toThrow('unavailable');
    await expect(h.opsGetOpRun('op-2026-10-01-00000003')).rejects.toThrow('unavailable');
    expect(await h.sql<{ n: number }>(`SELECT count(*) AS n FROM op_runs`)).toEqual(before);
    await h.run(at);
    expect((await h.backup.getBackupStatus({ name: 'backupStatus' })).restore?.state).toBe(
      BackupRestore_State.SUCCEEDED,
    );
    // The newest backup was the manual one, copied while its run was running: the restored run has no end and no job.
    expect(strict(await h.opsGetOpRun('op-2026-10-01-00000003'))).toMatchObject({ state: 'failed', code: 'run_lost' });
    expect(strict(await h.opsGetOpRun('op-2026-10-01-00000002'))).toMatchObject({
      state: 'refused',
      code: 'recent_backup',
    });
    await expect(h.opsGetOpRun('op-2026-10-02-00000006')).rejects.toThrow('not_found');
  });

  it('a run accepted while a pass waits on a page starts a second after that pass, not at its next alarm', async () => {
    const at = Date.parse('2026-10-03T00:00:00Z');
    await h.clock(at);
    let release = (): void => undefined;
    const held = new Promise<void>((resolve) => {
      release = resolve;
    });
    h.sites.set(KETTLE, async () => {
      await held;
      return {
        headers: { 'content-type': 'text/html; charset=utf-8' },
        body: page('Kettle', '<p>A synthetic kettle costs 31 coins today.</p>'),
      };
    });
    const asked = h.sites.requests.length;
    await h.api.checkWatch({ name: 'watches/kettle', requestId: op() });
    const pass = h.step(at);
    for (let i = 0; i < 200 && !h.sites.requests.slice(asked).some(({ url }) => url === KETTLE); i++)
      await new Promise((resolve) => setTimeout(resolve, 25));
    expect(strict(await h.opsRunOp(runInput('op-2026-10-03-00000008'))).state).toBe('queued');
    release();
    const { next } = await pass;
    expect(next).toBe(at + 1000);
    await h.run(next);
    expect(strict(await h.opsGetOpRun('op-2026-10-03-00000008')).state).toBe('succeeded');
  });
});

describe('backup_now while the BACKUPS binding goes and comes back (manual alarms, one persistence)', () => {
  const KETTLE = 'https://shop.example.org/kettle';

  it('a queued run ends backup_unconfigured; a job already copying keeps its run running, then ends it', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'watch-ops-binding-'));
    let current = null as Harness | null;
    // A release that drops or brings back the binding: the same object storage and buckets, BACKUPS bound or not.
    const open = async (backups: boolean, now: number): Promise<Harness> => {
      await current?.mf.dispose();
      current = null;
      const next = await startHarness({ evidence: true, backups, persistTo: dir });
      current = next;
      next.sites.html(KETTLE, page('Kettle', '<p>A synthetic kettle costs 30 coins today.</p>'));
      await next.clock(now);
      return next;
    };
    const backup = async (h: Harness) =>
      JSON.parse(
        (await h.sql<{ value: string }>(`SELECT value FROM meta WHERE key = 'backup'`))[0]?.value ?? 'null',
      ) as {
        last_key: string;
        manual: string | null;
        job: { manual?: string } | null;
      } | null;
    try {
      let h = await open(true, T0);
      await h.api.createWatch({
        watchId: 'kettle',
        requestId: op(),
        watch: { displayName: 'kettle', uri: KETTLE, stability: { skipConfirmation: true } },
      });
      await h.run(T0);
      // Queued, then the binding goes: the run ends at its next read, and its queued job is dropped.
      const queuedAt = T0 + 21 * HOUR;
      await h.clock(queuedAt);
      expect(strict(await h.opsRunOp(runInput('op-2026-10-01-0000c001'))).state).toBe('queued');
      h = await open(false, queuedAt + 1000);
      expect(strict(await h.opsGetOpRun('op-2026-10-01-0000c001'))).toMatchObject({
        state: 'failed',
        code: 'backup_unconfigured',
      });
      expect(await backup(h)).toMatchObject({ manual: null, job: null });
      // The next UTC day, bound again: a run starts its job, and the binding goes while it copies.
      const startedAt = Date.parse('2026-10-02T00:00:00Z');
      h = await open(true, startedAt);
      expect(strict(await h.opsRunOp(runInput('op-2026-10-02-0000c002'))).state).toBe('queued');
      await h.step(startedAt);
      expect((await backup(h))?.job?.manual).toBe('op-2026-10-02-0000c002');
      h = await open(false, startedAt + 1000);
      expect(strict(await h.opsGetOpRun('op-2026-10-02-0000c002'))).toMatchObject({
        state: 'running',
        finished_at: null,
      });
      expect((await backup(h))?.job?.manual).toBe('op-2026-10-02-0000c002');
      // The binding back: the job goes on where it stopped, and its run records how it ended.
      h = await open(true, startedAt + 2000);
      await h.run(startedAt + 2000);
      const done = strict(await h.opsGetOpRun('op-2026-10-02-0000c002'));
      expect(done.state).toBe('succeeded');
      expect(done.counters.rows).toBeGreaterThan(0);
      expect(await backup(h)).toMatchObject({ last_key: 'backups/2026-10-02T000000Z/', manual: null, job: null });
    } finally {
      await current?.mf.dispose();
      await rm(dir, { recursive: true, force: true });
    }
  });
});

describe('the Ops entrypoint (real alarms)', () => {
  it("status() arms a missing alarm, so the dashboard's tick restarts a lost scheduler", async () => {
    const h = await startHarness({ bindings: { DEV_MANUAL_ALARMS: 'false' } });
    try {
      expect(await h.alarmAt()).toBeNull();
      await h.opsStatus();
      expect(await h.alarmAt()).not.toBeNull();
    } finally {
      await h.dispose();
    }
  });

  it('a pause_checks run that shortens or ends the pause brings the alarm forward, so the held checks resume then', async () => {
    const h = await startHarness({ bindings: { DEV_MANUAL_ALARMS: 'false' } });
    const second = (ms: number): number => Math.floor(ms / 1000) * 1000;
    const lastCheck = async (): Promise<unknown> =>
      (await h.api.getWatch({ name: 'watches/held' })).health?.lastCheckTime;
    try {
      h.sites.html('https://held.example.org/p', page('P', '<p>Synthetic page P, held by the pause.</p>'));
      expect(strict(await h.opsRunOp(pauseInput('op-2026-11-28-0000f101', second(Date.now() + 20 * HOUR)))).state).toBe(
        'succeeded',
      );
      // A new watch's first check is a scheduled one, which the pause holds: the pass checks nothing and arms the alarm
      // toward the pause's end (the idle cap first).
      await h.api.createWatch({
        watchId: 'held',
        requestId: op(),
        watch: { displayName: 'held', uri: 'https://held.example.org/p' },
      });
      await waitFor(
        () => h.alarmAt(),
        (at) => at !== null && at > Date.now() + HOUR,
      );
      expect(await lastCheck()).toBeUndefined();
      // A shorter pause: the alarm is due no later than its end, a second away until the next pass arms it at that end.
      const shorter = second(Date.now() + 30 * MINUTE);
      expect(strict(await h.opsRunOp(pauseInput('op-2026-11-28-0000f102', shorter))).state).toBe('succeeded');
      expect(await h.alarmAt()).toBeLessThanOrEqual(shorter);
      await waitFor(
        () => h.alarmAt(),
        (at) => at !== null && at > Date.now() + 10 * MINUTE,
      );
      expect(await lastCheck()).toBeUndefined();
      // The early end: the next pass, a second away, checks the held watch.
      const end = strict(await h.opsRunOp(pauseInput('op-2026-11-28-0000f103', second(Date.now()))));
      expect([end.state, end.counters]).toEqual(['succeeded', { ended: 1 }]);
      expect(await waitFor(lastCheck, (at) => at !== undefined)).toBeDefined();
    } finally {
      await h.dispose();
    }
  });
});

/** Polls `read` every 100 ms until `done` holds (real alarms run on their own clock). */
async function waitFor<T>(read: () => Promise<T>, done: (value: T) => boolean, timeoutMs = 15_000): Promise<T> {
  const start = Date.now();
  for (;;) {
    const value = await read();
    if (done(value)) return value;
    if (Date.now() - start > timeoutMs) throw new Error('timed out waiting');
    await new Promise((resolve) => setTimeout(resolve, 100));
  }
}
