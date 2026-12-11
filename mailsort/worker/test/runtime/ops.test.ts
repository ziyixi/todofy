/**
 * ops.catalog.v1's backup_now (src/op-runs.ts) in workerd, called through the named entrypoint Ops of "mailsort" over a
 * service binding, as the dashboard calls it, with real SQLite Durable Objects and R2: refused on an empty store, before
 * the first scheduled job, after a recent backup and past its daily run; accepted, it waits for the next Alarm step,
 * then copies the store while the pipeline waits and the owner's edits go on, ends succeeded with its counters and a
 * manual manifest, and leaves the daily slot; while a restore runs runOp and getOpRun answer unavailable and write
 * nothing, and the restored ledger reads the run the backup was making as lost; a run accepted while a pass waits on
 * Gmail starts right after that pass; once the bucket's binding is gone a queued run ends backup_unconfigured, while a
 * job already copying keeps its run running until it ends with the binding back. All data is synthetic.
 */
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { create } from '@ziyixi/proto/protobuf';
import { fromWire } from '@ziyixi/proto/wire-json';
import { OpRunSchema } from '@ziyixi/proto/ops/catalog/v1/op_catalog_pb';
import { BackupRestore_State as State } from '@ziyixi/proto/common/backup/v1/backup_pb';
import { Mode, SettingsSchema } from '@ziyixi/proto/mailsort/ui/v2/status_pb';
import { LATEST, MANIFEST } from '../../src/backup.ts';
import { MAILS, type SyntheticMail } from '../fakes/fixtures.ts';
import { HOUR, MINUTE, op, startHarness, T0, type Harness } from './harness.ts';
import { checkGoogleCalls, deliver, modifies, setMode } from './helpers.ts';

const SECOND = 1000;
/**
 * The most SQLite rows one runOp of backup_now reads on a small ledger: its row, the day's runs, the emptiness check
 * (the schema, then a row of a table), the prune and the bounds' counts (each over the ledger: at its bounds up to 2,000
 * rows, a few times a day). Measured 76 (2026-11-28).
 */
const RUN_OP_ROWS = 100;
const mail = (i: number): SyntheticMail => ({ ...MAILS.bankEn, id: `abd${i.toString(16).padStart(13, '0')}` });

/** RunOpInput for backup_now, as Home sends it. */
function runInput(runId: string, extra: Record<string, unknown> = {}): Record<string, unknown> {
  return { run_id: runId, op: 'backup_now', target: null, until: null, reason: 'backup_stale', via: 'agent', ...extra };
}

interface Run {
  state: string;
  code: string | null;
  started_at: string;
  finished_at: string | null;
  counters: Record<string, number>;
}
/** An OpRun read back strictly with the contract's rules, as Home reads it. */
function strict(run: unknown): Run {
  expect(() => fromWire(OpRunSchema, run as never, { strict: true })).not.toThrow();
  return run as Run;
}

interface BackupState {
  status: string;
  next_run: number;
  failed_jobs: number;
  last_key: string;
  manual?: string | null;
  job: { manual?: string } | null;
}
const backupState = async (h: Harness) => (await h.kv('backup')) as BackupState | null;

/** Alarm ticks a second apart from `now` until the work in progress (a backup job, a restore) ends; the last tick's clock. */
async function settle(h: Harness, now: number, what: 'backup' | 'restore', limit = 200): Promise<number> {
  for (let ticks = 0; ticks < limit; ticks++) {
    const at = now + ticks * SECOND;
    await h.tick(at);
    const state = (await h.kv(what)) as { job?: unknown; state?: string } | null;
    if (
      what === 'backup'
        ? state !== null && state.job === null && (state as BackupState).manual == null
        : state?.state !== 'running'
    )
      return at;
  }
  throw new Error(`the ${what} did not end`);
}

/** The owner's priorities and a few classified mails: the owner's records, and a pipeline that writes to Gmail. */
async function populate(h: Harness): Promise<void> {
  await h.step(T0);
  await setMode(h, Mode.LIVE);
  await h.api.initializePriorities({ requestId: op() });
  await h.sql(`UPDATE meta SET value = '0' WHERE key = 'next_model_at'`);
  h.up.claude.bucket = 'P2';
  for (let i = 1; i <= 2; i++) deliver(h, mail(i), T0 + MINUTE);
  for (let pass = 2; pass <= 4; pass++) await h.step(T0 + pass * MINUTE);
  expect(modifies(h).length).toBeGreaterThan(0);
}

describe('backup_now over ops.catalog.v1 (manual alarms, the backup bucket bound)', () => {
  let h: Harness;
  beforeAll(async () => {
    h = await startHarness({ backups: true });
  });
  afterAll(async () => {
    checkGoogleCalls(h);
    await h.dispose();
  });

  it('names op_catalog, refuses on an empty store, and reads input strictly; a run it has none of is not_found', async () => {
    expect((await h.opsStatus())['capabilities']).toEqual(['op_catalog']);
    expect(strict(await h.opsRunOp(runInput('op-2026-10-01-00000001')))).toMatchObject({
      state: 'refused',
      code: 'store_empty',
      started_at: new Date(T0).toISOString(),
    });
    await expect(h.opsGetOpRun('op-2026-10-01-0000ffff')).rejects.toThrow('not_found');
    await expect(h.opsRunOp(runInput('op-2026-10-01-0000aaaa', { via: 'cron' }))).rejects.toThrow('invalid_input');
    await expect(
      h.opsRunOp(runInput('op-2026-10-01-0000aaaa', { until: new Date(T0 + HOUR).toISOString() })),
    ).resolves.toMatchObject({ state: 'refused', code: 'invalid_argument' });
    await expect(h.opsGetOpRun('NOT AN ID')).rejects.toThrow('invalid_input');
  });

  it('is busy before the first scheduled job, refused after a recent backup; the same run_id answers the same', async () => {
    await populate(h);
    const at = T0 + 5 * MINUTE;
    await h.clock(at);
    // No backup state yet: the next alarm starts the first scheduled job anyway.
    expect(strict(await h.opsRunOp(runInput('op-2026-10-01-00000002')))).toMatchObject({
      state: 'refused',
      code: 'busy',
    });
    await settle(h, at, 'backup');
    expect(await backupState(h)).toMatchObject({
      status: 'ok',
      last_key: 'backups/2026-10-01T000500Z/',
      next_run: Date.parse('2026-10-02T11:41:00Z'),
    });
    await h.clock(T0 + HOUR);
    const recent = strict(await h.opsRunOp(runInput('op-2026-10-01-00000003')));
    expect(recent).toMatchObject({
      state: 'refused',
      code: 'recent_backup',
      started_at: new Date(T0 + HOUR).toISOString(),
    });
    await h.clock(T0 + 2 * HOUR);
    expect(await h.opsRunOp(runInput('op-2026-10-01-00000003'))).toEqual(recent);
    expect(await h.opsGetOpRun('op-2026-10-01-00000003')).toEqual(recent);
    expect(strict(await h.opsRunOp(runInput('op-2026-10-01-00000003', { reason: 'backup_failed' })))).toMatchObject({
      state: 'refused',
      code: 'run_id_reused',
    });
  });

  it('waits for the next step, copies while the pipeline waits and owner edits go on, ends with its counters', async () => {
    const at = T0 + 21 * HOUR;
    const slot = (await backupState(h))?.next_run;
    await h.clock(at);
    await h.rows();
    const queued = strict(await h.opsRunOp(runInput('op-2026-10-01-00000004')));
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
    expect(await backupState(h)).toMatchObject({ manual: 'op-2026-10-01-00000004', job: null });
    // A second run the same UTC day: its daily run is taken.
    expect(strict(await h.opsRunOp(runInput('op-2026-10-01-00000005')))).toMatchObject({
      state: 'refused',
      code: 'daily_cap',
    });
    // The next step starts the job (its plan): the alarm runs backup steps, never a pass, until it ends.
    expect((await h.tick(at)).code).toBe('backup');
    expect(strict(await h.opsGetOpRun('op-2026-10-01-00000004')).state).toBe('running');
    expect((await backupState(h))?.job?.manual).toBe('op-2026-10-01-00000004');
    await h.api.updateSettings({
      settings: create(SettingsSchema, { name: 'settings', runWriteLimit: 9 }),
      updateMask: { paths: ['run_write_limit'] },
      requestId: op(),
    });
    await settle(h, at + SECOND, 'backup');
    const done = strict(await h.opsGetOpRun('op-2026-10-01-00000004'));
    expect(done.state).toBe('succeeded');
    expect(Object.keys(done.counters)).toEqual(['rows', 'parts', 'bytes']);
    expect(done.counters.rows).toBeGreaterThan(0);
    expect(Date.parse(done.finished_at ?? '')).toBeGreaterThan(at);
    // A manual backup: its manifest and its metadata say so, it is the newest backup, and the daily slot is where it was.
    const prefix = 'backups/2026-10-01T210000Z/';
    expect(await backupState(h)).toMatchObject({
      status: 'ok',
      last_key: prefix,
      manual: null,
      job: null,
      next_run: slot,
      failed_jobs: 0,
    });
    const bucket = await h.mf.getR2Bucket('BACKUPS');
    expect(await (await bucket.get(LATEST))?.json()).toEqual({ key: prefix });
    expect(await (await bucket.get(`${prefix}${MANIFEST}`))?.json()).toMatchObject({ trigger: 'manual' });
    expect((await bucket.head(`${prefix}${MANIFEST}`))?.customMetadata).toEqual({ trigger: 'manual' });
    expect((await bucket.head(`backups/2026-10-01T000500Z/${MANIFEST}`))?.customMetadata).toEqual({
      trigger: 'scheduled',
    });
    const status = await h.opsStatus();
    expect(status['capabilities']).toEqual(['op_catalog']);
    // No backup signal (the pipeline's own freshness is another matter: no pass ran for hours here).
    expect(
      (status['signals'] as { code: string }[])
        .map((signal) => signal.code)
        .filter((code) => code.startsWith('backup_')),
    ).toEqual([]);
    // Recorded: a repeat of the run answers the same.
    expect(await h.opsRunOp(runInput('op-2026-10-01-00000004'))).toEqual(done);
    // The next UTC day, the slot not due yet: the backup three hours ago is recent.
    await h.clock(Date.parse('2026-10-02T00:00:00Z'));
    expect(strict(await h.opsRunOp(runInput('op-2026-10-02-00000006')))).toMatchObject({
      state: 'refused',
      code: 'recent_backup',
    });
    const text = JSON.stringify([done, status]);
    for (const leak of ['bank.example.com', 'statement', 'owner@example.com', 'P2']) expect(text).not.toContain(leak);
  });

  it('answers unavailable and writes nothing while a restore runs; the restored ledger reads the copied run as lost', async () => {
    const target = await startHarness({ backups: true });
    try {
      const at = Date.parse('2026-10-02T01:00:00Z');
      await target.clock(at);
      expect(strict(await target.opsRunOp(runInput('op-2026-10-02-00000007')))).toMatchObject({
        state: 'refused',
        code: 'store_empty',
      });
      // The source's bucket into the target's, as for a new account; the newest backup is the manual one.
      const from = await h.mf.getR2Bucket('BACKUPS');
      const to = await target.mf.getR2Bucket('BACKUPS');
      for (const object of (await from.list({ prefix: 'backups/2026-10-01T210000Z/', limit: 1000 })).objects) {
        await to.put(object.key, (await (await from.get(object.key))?.arrayBuffer()) ?? new ArrayBuffer(0));
      }
      const started = await target.backup.restoreBackup({
        name: 'backupStatus',
        backup: 'backups/2026-10-01T210000Z/',
      });
      expect(started.restore?.state).toBe(State.RUNNING);
      const before = await target.sql<{ n: number }>(`SELECT count(*) AS n FROM op_runs`);
      await expect(target.opsRunOp(runInput('op-2026-10-02-00000008'))).rejects.toThrow('unavailable');
      await expect(target.opsGetOpRun('op-2026-10-01-00000004')).rejects.toThrow('unavailable');
      expect(await target.sql<{ n: number }>(`SELECT count(*) AS n FROM op_runs`)).toEqual(before);
      await settle(target, at, 'restore');
      const restored = (await target.backup.getBackupStatus({ name: 'backupStatus' })).restore;
      expect(restored?.state).toBe(State.SUCCEEDED);
      // The ledger is a table the backup held and the restore counted, as every table.
      const ledger = restored?.tables.find((table) => table.table === 'op_runs');
      expect(ledger?.expectedRowCount).toBeGreaterThan(0);
      expect(ledger?.restoredRowCount).toBe(ledger?.expectedRowCount);
      // The backup copied the run while it was running: restored, it has no end and no job.
      expect(strict(await target.opsGetOpRun('op-2026-10-01-00000004'))).toMatchObject({
        state: 'failed',
        code: 'run_lost',
      });
      expect(strict(await target.opsGetOpRun('op-2026-10-01-00000003'))).toMatchObject({
        state: 'refused',
        code: 'recent_backup',
      });
      // The new object's own refusal went with its tables.
      await expect(target.opsGetOpRun('op-2026-10-02-00000007')).rejects.toThrow('not_found');
    } finally {
      await target.dispose();
    }
  });

  it('a run accepted while a pass waits on Gmail starts a step after that pass, not at its next pass time', async () => {
    // The day's scheduled job first (its slot has passed), so the next run is neither busy nor recent.
    await settle(h, Date.parse('2026-10-02T11:41:00Z'), 'backup');
    const at = Date.parse('2026-10-03T08:00:00Z');
    await h.clock(at);
    deliver(h, mail(9), at - MINUTE);
    const ledgerRows = h.up.ledgerRows;
    const seen = { arrived: false };
    let release = (): void => undefined;
    const held = new Promise<void>((resolve) => {
      release = resolve;
    });
    h.up.ledgerRows = async (messageId) => {
      seen.arrived = true;
      await held;
      return (await ledgerRows?.(messageId)) ?? [];
    };
    try {
      const pass = h.tick(at);
      for (let i = 0; i < 400 && !seen.arrived; i++) await new Promise((resolve) => setTimeout(resolve, 25));
      expect(seen.arrived).toBe(true);
      expect(strict(await h.opsRunOp(runInput('op-2026-10-03-00000009'))).state).toBe('queued');
      release();
      const result = await pass;
      expect(result.code).not.toBe('backup');
      expect(result.next).toBe(0);
    } finally {
      release();
      h.up.ledgerRows = ledgerRows;
    }
    await settle(h, at + SECOND, 'backup');
    expect(strict(await h.opsGetOpRun('op-2026-10-03-00000009')).state).toBe('succeeded');
  });
});

describe('backup_now while the BACKUPS binding goes and comes back (manual alarms, one persistence)', () => {
  it('a queued run ends backup_unconfigured; a job already copying keeps its run running, then ends it', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'mailsort-ops-binding-'));
    let current = null as Harness | null;
    // A release that drops or brings back the binding: the same object storage and bucket, BACKUPS bound or not.
    const open = async (backups: boolean, now: number): Promise<Harness> => {
      await current?.mf.dispose();
      current = null;
      const next = await startHarness({ backups, persistTo: dir, provider: 'none' });
      current = next;
      await next.clock(now);
      return next;
    };
    try {
      let h = await open(true, T0);
      // One of the owner's records (a retired label's history), and the first scheduled backup.
      await h.sql(`INSERT INTO retired_labels (id, retire_time) VALUES ('old-label', ?)`, T0);
      await settle(h, T0, 'backup');
      const queuedAt = T0 + 21 * HOUR;
      await h.clock(queuedAt);
      expect(strict(await h.opsRunOp(runInput('op-2026-10-01-0000aaaa'))).state).toBe('queued');
      h = await open(false, queuedAt + SECOND);
      expect(strict(await h.opsGetOpRun('op-2026-10-01-0000aaaa'))).toMatchObject({
        state: 'failed',
        code: 'backup_unconfigured',
      });
      expect(await backupState(h)).toMatchObject({ manual: null, job: null });
      h = await open(true, Date.parse('2026-10-02T11:41:00Z'));
      await settle(h, Date.parse('2026-10-02T11:41:00Z'), 'backup');
      const copyAt = Date.parse('2026-10-03T08:00:00Z');
      await h.clock(copyAt);
      expect(strict(await h.opsRunOp(runInput('op-2026-10-03-0000bbbb'))).state).toBe('queued');
      // Its plan: the job is the manual one, copying.
      await h.tick(copyAt);
      expect((await backupState(h))?.job?.manual).toBe('op-2026-10-03-0000bbbb');
      h = await open(false, copyAt + SECOND);
      expect(strict(await h.opsGetOpRun('op-2026-10-03-0000bbbb')).state).toBe('running');
      h = await open(true, copyAt + 2 * SECOND);
      await settle(h, copyAt + 2 * SECOND, 'backup');
      expect(strict(await h.opsGetOpRun('op-2026-10-03-0000bbbb')).state).toBe('succeeded');
      expect(strict(await h.opsGetOpRun('op-2026-10-01-0000aaaa'))).toMatchObject({
        state: 'failed',
        code: 'backup_unconfigured',
      });
    } finally {
      await current?.mf.dispose();
      await rm(dir, { recursive: true, force: true });
    }
  });
});

describe('mode_off and mode_live over ops.catalog.v1 (manual alarms)', () => {
  const mode = (id: string, op: 'mode_off' | 'mode_live', via = 'owner_home') => ({
    run_id: id,
    op,
    target: null,
    until: null,
    reason: 'gmail_auth_failed',
    via,
  });
  const modes = async (h: Harness) => (await h.opsStatus())['modes'] as Record<string, boolean>;

  it("sets the owner's mode as the settings do, and mode_live never above the deployment ceiling", async () => {
    const h = await startHarness();
    try {
      expect((await modes(h)).sorting_off).toBe(false);
      const off = strict(await h.opsRunOp(mode('op-2026-10-01-0000b001', 'mode_off')));
      expect([off.state, off.code, off.counters]).toEqual(['succeeded', null, { changed: 1 }]);
      expect((await h.api.getSettings({ name: 'settings' })).mode).toBe(Mode.OFF);
      expect(await modes(h)).toMatchObject({ sorting_off: true, live: false, mode_limited: false });
      expect(strict(await h.opsRunOp(mode('op-2026-10-01-0000b002', 'mode_off'))).counters).toEqual({ changed: 0 });
      // mode_live writes labels to Gmail: only the owner starts it on Home, the agent's run changes nothing.
      const agent = strict(await h.opsRunOp(mode('op-2026-10-01-0000b006', 'mode_live', 'agent')));
      expect([agent.state, agent.code]).toEqual(['refused', 'owner_home_only']);
      expect((await h.api.getSettings({ name: 'settings' })).mode).toBe(Mode.OFF);
      const live = strict(await h.opsRunOp(mode('op-2026-10-01-0000b003', 'mode_live')));
      expect([live.state, live.counters]).toEqual(['succeeded', { changed: 1 }]);
      expect((await h.api.getSettings({ name: 'settings' })).mode).toBe(Mode.LIVE);
      expect(await modes(h)).toMatchObject({ sorting_off: false, live: true });
      // The owner's settings undo it, as for any mode the owner chose.
      await setMode(h, Mode.SHADOW);
      expect(await modes(h)).toMatchObject({ sorting_off: false, live: false });
    } finally {
      await h.dispose();
    }
    const limited = await startHarness({ bindings: { MODE: 'shadow' } });
    try {
      const refused = strict(await limited.opsRunOp(mode('op-2026-10-01-0000b004', 'mode_live')));
      expect([refused.state, refused.code]).toEqual(['refused', 'mode_limited']);
      expect((await limited.api.getSettings({ name: 'settings' })).mode).toBe(Mode.SHADOW);
      expect(strict(await limited.opsRunOp(mode('op-2026-10-01-0000b005', 'mode_off'))).state).toBe('succeeded');
    } finally {
      await limited.dispose();
    }
  });
});
