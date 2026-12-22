/**
 * ops.catalog.v1's backup_now in workerd, called through the named entrypoint Ops of "mailsort" over a service binding, as
 * the dashboard calls it, with real SQLite Durable Objects and R2: strict input and its refusals; accepted, it waits for
 * the next Alarm step, then copies the store while the pipeline waits and the owner's edits go on, and ends succeeded; a
 * run accepted while a pass waits on Gmail starts right after that pass; and the two mode operations. @ziyixi/backup-kit tests the job and its runs
 * themselves (a lost binding, a restore); test/runtime/backup.test.ts has Ops while a restore holds the store. All data is
 * synthetic.
 */
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { LATEST, MANIFEST } from '@ziyixi/backup-kit';
import { create } from '@ziyixi/proto/protobuf';
import { fromWire } from '@ziyixi/proto/wire-json';
import { OpRunSchema } from '@ziyixi/proto/ops/catalog/v1/op_catalog_pb';
import { Mode, SettingsSchema } from '@ziyixi/proto/mailsort/ui/v2/status_pb';
import { MAILS, type SyntheticMail } from '../fakes/fixtures.ts';
import { HOUR, MINUTE, op, startHarness, T0, type Harness } from './harness.ts';
import { checkGoogleCalls, deliver, modifies, setMode } from './helpers.ts';

const SECOND = 1000;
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
  last_key: string;
  job: { manual?: string } | null;
}
const backupState = async (h: Harness) => (await h.kv('backup')) as BackupState | null;

/** Alarm ticks a second apart from `now` until no backup job is due or running. */
async function settle(h: Harness, now: number): Promise<void> {
  for (let at = now; at < now + 200 * SECOND; at += SECOND) if ((await h.tick(at)).code !== 'backup') return;
  throw new Error('the backup did not end');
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

  it('is refused after a recent backup; the same run_id answers the same', async () => {
    await populate(h);
    await settle(h, T0 + 5 * MINUTE);
    expect(await backupState(h)).toMatchObject({ last_key: 'backups/2026-10-01T000500Z/', job: null });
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
    // The day's scheduled job first, then a time before the next one's and 20 hours after the last.
    await settle(h, Date.parse('2026-10-01T11:41:00Z'));
    const at = Date.parse('2026-10-02T08:00:00Z');
    await h.clock(at);
    const queued = strict(await h.opsRunOp(runInput('op-2026-10-02-00000004')));
    expect(queued).toMatchObject({
      state: 'queued',
      code: null,
      started_at: new Date(at).toISOString(),
      finished_at: null,
      counters: {},
    });
    // A second run the same UTC day: its daily run is taken.
    expect(strict(await h.opsRunOp(runInput('op-2026-10-02-00000005')))).toMatchObject({
      state: 'refused',
      code: 'daily_cap',
    });
    // The next step plans the job: the alarm runs backup steps, never a pass, until it ends.
    expect((await h.tick(at)).code).toBe('backup');
    expect(strict(await h.opsGetOpRun('op-2026-10-02-00000004')).state).toBe('running');
    expect((await backupState(h))?.job?.manual).toBe('op-2026-10-02-00000004');
    await h.api.updateSettings({
      settings: create(SettingsSchema, { name: 'settings', runWriteLimit: 9 }),
      updateMask: { paths: ['run_write_limit'] },
      requestId: op(),
    });
    await settle(h, at + SECOND);
    const done = strict(await h.opsGetOpRun('op-2026-10-02-00000004'));
    expect(done.state).toBe('succeeded');
    expect(Object.keys(done.counters)).toEqual(['rows', 'parts', 'bytes']);
    expect(done.counters.rows).toBeGreaterThan(0);
    expect(Date.parse(done.finished_at ?? '')).toBeGreaterThan(at);
    // A manual backup: its manifest and its metadata say so, and it is the newest backup.
    const prefix = 'backups/2026-10-02T080000Z/';
    expect(await backupState(h)).toMatchObject({ last_key: prefix, job: null });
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
    expect(await h.opsRunOp(runInput('op-2026-10-02-00000004'))).toEqual(done);
    const text = JSON.stringify([done, status]);
    for (const leak of ['bank.example.com', 'statement', 'owner@example.com', 'P2']) expect(text).not.toContain(leak);
  });

  it('a run accepted while a pass waits on Gmail starts a step after that pass, not at its next pass time', async () => {
    // The day's scheduled job first (its time has passed), so the next run is neither busy nor recent.
    await settle(h, Date.parse('2026-10-02T11:41:00Z'));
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
      expect(result.next).toBeLessThanOrEqual(at);
    } finally {
      release();
      h.up.ledgerRows = ledgerRows;
    }
    await settle(h, at + SECOND);
    expect(strict(await h.opsGetOpRun('op-2026-10-03-00000009')).state).toBe('succeeded');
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
