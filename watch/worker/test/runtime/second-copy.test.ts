/**
 * Watch's second copy (src/second-copy.ts) with the real WatchState in workerd, stepped at fixed clocks through a real
 * service binding with Watch's props into a fake BackupObjects entrypoint: three daily backups of a store whose checks
 * capture page evidence; each copy is its backup's parts, then its evidence copies, then the manifest last, byte for
 * byte, at most OBJECTS_PER_STEP a step and never in a step of a backup job; an evidence copy an earlier copy made is
 * not sent again; Ops reports the copy. A create whose answer was lost is found again by its metadata, an existing key
 * is taken as copied and a different one refused; nothing is copied while a restore runs, and the job goes on from
 * where it was after it. Without the binding nothing is copied or reported. Synthetic pages only.
 */
import { OBJECTS_PER_STEP } from '@ziyixi/backup-copy';
import type { FakeState } from '@ziyixi/backup-copy/testing';
import { BackupRestore_State, SecondCopy_State } from '@ziyixi/proto/common/backup/v1/backup_pb';
import { afterEach, expect, it } from 'vitest';
import { LATEST, MANIFEST, type Manifest } from '../../src/backup.ts';
import { page } from '../fake-sites.ts';
import { DAY, HOUR, MINUTE, op, startHarness, T0, type Harness } from './harness.ts';

const SHOP = 'https://shop.example.com/kettle';
/** The daily slot, 11:23 UTC, of the days after T0. */
const SLOT = T0 + 11 * HOUR + 23 * MINUTE;
const shop = (n: number) =>
  page('Synthetic kettle', `<p>The synthetic kettle costs ${String(100 - n)} coins today.</p>`);
const harnesses: Harness[] = [];
afterEach(async () => {
  await Promise.all(harnesses.splice(0).map((h) => h.dispose()));
});

async function creates(h: Harness): Promise<string[]> {
  const state = await (await h.storage('/state')).json<FakeState>();
  return state.calls.filter((call) => call.method === 'create').map((call) => call.key);
}

/** Steps from `now` until the scheduler idles for over a minute; a backup's steps create nothing; answers each copy step's creates. */
async function drive(h: Harness, now: number): Promise<number[]> {
  const perCopyStep: number[] = [];
  let at = now;
  for (let steps = 0; steps < 300; steps++) {
    await h.clock(at);
    const before = (await creates(h)).length;
    const result = await h.step(at);
    const made = (await creates(h)).length - before;
    const job = result.job ?? 'pass';
    if (job === 'second_copy') perCopyStep.push(made);
    else expect(made, job).toBe(0);
    if (result.next - at > MINUTE) return perCopyStep;
    at = Math.max(at + 1000, result.next);
  }
  throw new Error('still busy');
}

async function newest(h: Harness): Promise<{ prefix: string; manifest: Manifest }> {
  const bucket = await h.mf.getR2Bucket('BACKUPS');
  const prefix = ((await (await bucket.get(LATEST))?.json()) as { key: string }).key;
  return { prefix, manifest: (await (await bucket.get(prefix + MANIFEST))?.json()) as Manifest };
}

/**
 * Steps from `now` to the step that starts a copy's job, which calls nothing; answers its clock. The pull-back's check
 * (one listing of the namespace, once in an object) is a copy step of its own before the first job.
 */
async function untilCopyJob(h: Harness, now: number): Promise<number> {
  let at = now;
  for (let steps = 0; steps < 100; steps++) {
    await h.clock(at);
    const before = (await (await h.storage('/state')).json<FakeState>()).calls.length;
    const result = await h.step(at);
    if (result.job === 'second_copy') {
      const made = (await (await h.storage('/state')).json<FakeState>()).calls.slice(before).map((call) => call.method);
      if (made.length === 0) return at;
      expect(made).toEqual(['list']);
    }
    at = Math.max(at + 1000, result.next);
  }
  throw new Error('no copy job started');
}

/** A POST to the fake BackupObjects' view (/preload, /fault). */
async function post(h: Harness, path: string, body: BodyInit): Promise<void> {
  expect((await h.storage(path, { method: 'POST', body })).status).toBe(204);
}

/** The shop watch, made at T0 + HOUR before any alarm: the first one backs the store up at once (no state yet). */
async function watching(h: Harness): Promise<void> {
  h.sites.html(SHOP, shop(0));
  await h.clock(T0 + HOUR);
  await h.api.createWatch({
    watchId: 'shop',
    requestId: op(),
    watch: { displayName: '合成：水壶', uri: SHOP, checkIntervalMinutes: 60, stability: { skipConfirmation: true } },
  });
}

it("copies each day's backup, its evidence once, the manifest last, and never in a backup job's step", async () => {
  const h = await startHarness({ evidence: true, backups: true, copies: true });
  harnesses.push(h);
  await watching(h);
  // The first alarm backs up at once (no state yet), copies that backup, then checks.
  await drive(h, T0 + HOUR);
  const first = await newest(h);
  expect(await creates(h)).toEqual([
    ...first.manifest.tables.flatMap((table) => table.parts.map((part) => part.key)),
    first.prefix + MANIFEST,
  ]);
  const copies: { prefix: string; manifest: Manifest; perStep: number[]; keys: string[] }[] = [];
  for (let day = 1; day <= 2; day++) {
    // A change during the day, then the daily backup and its copy.
    h.sites.html(SHOP, shop(day));
    await drive(h, T0 + (day - 1) * DAY + 14 * HOUR);
    const before = (await creates(h)).length;
    const perStep = await drive(h, SLOT + day * DAY);
    const backup = await newest(h);
    copies.push({ ...backup, perStep, keys: (await creates(h)).slice(before) });
  }
  const bucket = await h.mf.getR2Bucket('BACKUPS');
  for (const [index, { prefix, manifest, perStep, keys }] of copies.entries()) {
    const parts = manifest.tables.flatMap((table) => table.parts.map((part) => part.key));
    const evidence = manifest.evidence.objects.map((object) => `evidence/${object.key}`);
    // What the copy before named is there already: only this backup's new evidence is sent.
    const before = new Set(
      index === 0 ? [] : copies[index - 1]?.manifest.evidence.objects.map((object) => `evidence/${object.key}`),
    );
    if (index === 0) expect(evidence.length, prefix).toBeGreaterThan(0);
    else
      expect(
        evidence.some((key) => before.has(key)),
        prefix,
      ).toBe(true);
    expect(keys, prefix).toEqual([...parts, ...evidence.filter((key) => !before.has(key)), prefix + MANIFEST]);
    expect(Math.max(...perStep)).toBeLessThanOrEqual(OBJECTS_PER_STEP);
    for (const key of keys) {
      const stored = new Uint8Array((await (await bucket.get(key))?.arrayBuffer()) ?? new ArrayBuffer(0));
      expect(
        new Uint8Array(await (await h.storage(`/object?key=${encodeURIComponent(key)}`)).arrayBuffer()),
        key,
      ).toEqual(stored);
    }
  }
  // Each evidence copy was sent once.
  const all = (await creates(h)).filter((key) => key.startsWith('evidence/'));
  expect(new Set(all).size).toBe(all.length);
  const status = (await h.opsStatus()) as { counters: Record<string, number>; signals: { code: string }[] };
  expect(status.counters.second_copy_at_ms).toBeGreaterThan(0);
  expect(status.counters.second_copy_backup_at_ms).toBeGreaterThan(SLOT + 2 * DAY - MINUTE);
  expect(status.signals.map((signal) => signal.code).filter((code) => code.startsWith('second_copy'))).toEqual([]);
  // BackupService answers the same copy.
  const copy = (await h.backup.getBackupStatus({ name: 'backupStatus' })).secondCopy;
  expect(copy?.state).toBe(SecondCopy_State.SUCCEEDED);
  expect(Number(copy?.copyTime?.seconds) * 1000).toBe(
    Math.floor((status.counters.second_copy_at_ms ?? 0) / 1000) * 1000,
  );
  expect(copy?.stale).toBe(false);
}, 240_000);

it('finds a create whose answer was lost by its metadata, takes an existing key as copied, refuses a different one', async () => {
  const h = await startHarness({ evidence: true, backups: true, copies: true });
  harnesses.push(h);
  await watching(h);
  const at = await untilCopyJob(h, T0 + HOUR);
  const { prefix, manifest } = await newest(h);
  const parts = manifest.tables.flatMap((table) => table.parts.map((part) => part.key));
  if (parts.length < 2) throw new Error('too few parts');
  const [first, second] = parts as [string, string];
  // The second part is there already with the same bytes; the manifest's key holds other bytes.
  const bucket = await h.mf.getR2Bucket('BACKUPS');
  const other = new TextEncoder().encode('{"other": "synthetic"}');
  await post(
    h,
    `/preload?key=${encodeURIComponent(second)}`,
    new Uint8Array((await (await bucket.get(second))?.arrayBuffer()) ?? new ArrayBuffer(0)),
  );
  await post(h, `/preload?key=${encodeURIComponent(prefix + MANIFEST)}`, other);
  // The first create lands but its answer is lost: its step fails, and the next one reads its metadata first.
  await post(h, '/fault', JSON.stringify({ create: 1, land: true }));
  await drive(h, at + 1000);
  const { calls } = await (await h.storage('/state')).json<FakeState>();
  const methods = (key: string) => calls.filter((call) => call.key === key).map((call) => call.method);
  expect(methods(first)).toEqual(['create', 'stat']);
  expect(methods(second)).toEqual(['create', 'stat']);
  expect(methods(prefix + MANIFEST)).toEqual(['create', 'stat']);
  expect(
    new Uint8Array(await (await h.storage(`/object?key=${encodeURIComponent(prefix + MANIFEST)}`)).arrayBuffer()),
  ).toEqual(other);
  const status = (await h.opsStatus()) as {
    counters: Record<string, number>;
    signals: { code: string; metrics: Record<string, number> }[];
  };
  expect(status.signals.find((signal) => signal.code === 'second_copy_failed')?.metrics).toEqual({ copy_conflict: 1 });
  expect(status.counters.second_copy_at_ms).toBeUndefined();
  expect((await h.backup.getBackupStatus({ name: 'backupStatus' })).secondCopy?.errorCode).toBe('copy_conflict');
}, 240_000);

it('copies nothing while a restore runs, then goes on with its job from where it was', async () => {
  const h = await startHarness({ evidence: true, backups: true, copies: true });
  harnesses.push(h);
  await watching(h);
  await drive(h, T0 + HOUR);
  h.sites.html(SHOP, shop(1));
  await drive(h, T0 + 14 * HOUR);
  // The next daily backup, up to the step that starts its copy's job.
  const at = await untilCopyJob(h, SLOT + DAY);
  const { prefix, manifest } = await newest(h);
  const calls = async () => (await (await h.storage('/state')).json<FakeState>()).calls.length;
  const before = await calls();
  const copied = (await creates(h)).length;
  // The store emptied, as a new object is, and that backup restored into it; the copy's job is due all along.
  for (const table of ['evidence_snapshots', 'intents', 'notifications', 'changes', 'snapshots', 'watches'])
    await h.sql(`DELETE FROM ${table}`);
  expect((await h.backup.restoreBackup({ name: 'backupStatus', backup: prefix })).restore?.state).toBe(
    BackupRestore_State.RUNNING,
  );
  let now = at + 1000;
  for (
    let steps = 0;
    (await h.backup.getBackupStatus({ name: 'backupStatus' })).restore?.state === BackupRestore_State.RUNNING;
    steps++
  ) {
    expect(steps).toBeLessThan(50);
    await h.clock(now);
    const result = await h.step(now);
    expect(result.job).toBe('restore');
    now = Math.max(now + 1000, result.next);
  }
  expect((await h.backup.getBackupStatus({ name: 'backupStatus' })).restore?.state).toBe(BackupRestore_State.SUCCEEDED);
  expect(await calls()).toBe(before);
  // The restored store backs itself up, then the job copies this backup from its first object, its evidence included.
  await drive(h, now);
  const parts = manifest.tables.flatMap((table) => table.parts.map((part) => part.key));
  const evidence = manifest.evidence.objects.map((object) => `evidence/${object.key}`);
  expect(evidence.length).toBeGreaterThan(0);
  const keys = (await creates(h)).slice(copied);
  expect(keys.slice(0, parts.length + evidence.length + 1)).toEqual([...parts, ...evidence, prefix + MANIFEST]);
  expect(keys.filter((key) => key.startsWith(prefix))).toEqual([...parts, prefix + MANIFEST]);
}, 240_000);

it('without the binding copies nothing and Ops hears nothing of a copy', async () => {
  const h = await startHarness({ evidence: true, backups: true });
  harnesses.push(h);
  h.sites.html(SHOP, shop(0));
  await h.clock(T0 + HOUR);
  await h.api.createWatch({
    watchId: 'shop',
    requestId: op(),
    watch: { displayName: '合成：水壶', uri: SHOP, checkIntervalMinutes: 60 },
  });
  await h.run(T0 + HOUR);
  const status = (await h.opsStatus()) as {
    counters: Record<string, number>;
    signals: { code: string }[];
    last_backup_at: string | null;
  };
  expect(status.last_backup_at).not.toBeNull();
  expect(Object.keys(status.counters).filter((name) => name.startsWith('second_copy'))).toEqual([]);
  expect(status.signals.map((signal) => signal.code).filter((code) => code.startsWith('second_copy'))).toEqual([]);
  expect((await h.backup.getBackupStatus({ name: 'backupStatus' })).secondCopy?.state).toBe(
    SecondCopy_State.NOT_CONFIGURED,
  );
}, 240_000);
