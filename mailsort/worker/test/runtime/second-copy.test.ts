/**
 * Mailsort's second copy (src/second-copy.ts) in workerd, driven by alarm ticks at fixed clocks through a real service
 * binding with Mailsort's props into a fake BackupObjects entrypoint: nothing while the backup job runs, then its parts
 * in the manifest's order and the manifest last, byte for byte, at most OBJECTS_PER_STEP a tick; the status and Ops
 * report it. A restored store copies nothing while its restore runs, then copies the backup it makes at once. Without
 * the binding nothing is copied or reported. All data is synthetic.
 */
import { OBJECTS_PER_STEP, type CopyState } from '@ziyixi/backup-copy';
import type { FakeState } from '@ziyixi/backup-copy/testing';
import { afterEach, expect, it } from 'vitest';
import { LATEST, MANIFEST, type BackupManifest } from '../../src/backup.ts';
import { DAY as DAY_MS } from '../../src/limits.ts';
import { MINUTE, op, startHarness, T0, type Harness } from './harness.ts';

const SECOND = 1000;
const AT = T0 + 2 * DAY_MS;
const PROPS = { app: 'mailsort', namespace: 'mailsort-copies' };
const harnesses: Harness[] = [];
afterEach(async () => { await Promise.all(harnesses.splice(0).map((h) => h.dispose())); });

async function start(copies: boolean): Promise<Harness> {
  const h = await startHarness({ backups: true, copies });
  harnesses.push(h);
  return h;
}

/**
 * A store with records and `flow` rows: 60,000 are more parts than a copy step creates; a restore loads few within its
 * daily share of writes.
 */
async function populate(h: Harness, flow = 60_000): Promise<void> {
  await h.step(T0);
  await h.sql(`INSERT INTO retired_labels (id, retire_time) VALUES ('old-label', ${String(T0)})`);
  await h.sql(`WITH RECURSIVE n(i) AS (SELECT 1 UNION ALL SELECT i + 1 FROM n WHERE i < ${String(flow)})
    INSERT INTO flow (day, stage, outcome, label, n) SELECT printf('2025-%05d', i), 'claude', 'applied', 'p' || (i % 4 + 1), i FROM n`);
}

async function fake(h: Harness): Promise<FakeState> {
  return await (await h.storage('/state')).json<FakeState>();
}
const creates = async (h: Harness) => (await fake(h)).calls.filter((call) => call.method === 'create');

/** Ticks a second apart from `now` until `done`; answers the ticks' clocks. */
async function ticks(h: Harness, now: number, done: () => Promise<boolean>, limit = 200): Promise<number> {
  for (let at = now, tick = 0; tick < limit; tick++, at += SECOND) {
    await h.tick(at);
    if (await done()) return at;
  }
  throw new Error('the work did not end');
}
const backupDone = (h: Harness) => async () => ((await h.kv('backup')) as { job?: unknown } | null)?.job === null;
const copied = (h: Harness) => async () => {
  const state = (await h.kv('second_copy')) as CopyState | null;
  return state !== null && state.job === null && state.copied !== null;
};

it("copies the backup once it completed, its parts in order and its manifest last, a bounded number a tick", async () => {
  const h = await start(true);
  await populate(h);
  const finished = await ticks(h, AT, backupDone(h));
  // Nothing while the job ran.
  expect(await creates(h)).toEqual([]);
  const perTick: number[] = [];
  let at = finished + SECOND;
  for (let tick = 0; tick < 50 && !(await copied(h)()); tick++, at += SECOND) {
    const before = (await creates(h)).length;
    await h.tick(at);
    perTick.push((await creates(h)).length - before);
  }
  expect(await copied(h)()).toBe(true);
  const bucket = await h.mf.getR2Bucket('BACKUPS');
  const prefix = ((await (await bucket.get(LATEST))?.json()) as { key: string }).key;
  const manifest = (await (await bucket.get(prefix + MANIFEST))?.json()) as BackupManifest;
  const expected = [...manifest.tables.flatMap((table) => table.parts.map((part) => part.key)), prefix + MANIFEST];
  expect(expected.length).toBeGreaterThan(OBJECTS_PER_STEP);
  expect(Math.max(...perTick)).toBeLessThanOrEqual(OBJECTS_PER_STEP);
  expect(perTick.filter((count) => count > 0).length).toBe(Math.ceil(expected.length / OBJECTS_PER_STEP));
  const calls = await creates(h);
  expect(calls.map((call) => call.key)).toEqual(expected);
  expect(new Set(calls.map((call) => JSON.stringify(call.props)))).toEqual(new Set([JSON.stringify(PROPS)]));
  for (const key of expected) {
    const stored = new Uint8Array(await (await bucket.get(key))?.arrayBuffer() ?? new ArrayBuffer(0));
    expect(new Uint8Array(await (await h.storage(`/object?key=${encodeURIComponent(key)}`)).arrayBuffer()), key).toEqual(stored);
  }
  const backup = (await h.kv('backup')) as { last_backup_at: number };
  const state = (await h.kv('second_copy')) as CopyState;
  expect(state).toMatchObject({ failed: null, copied: { prefix, backup_at: backup.last_backup_at } });
  const status = await h.opsStatus();
  expect(status.counters).toMatchObject({ second_copy_at_ms: state.copied?.copied_at, second_copy_backup_at_ms: backup.last_backup_at });
  expect((status.signals as { code: string }[]).map((signal) => signal.code).filter((code) => code.startsWith('second_copy'))).toEqual([]);
}, 240_000);

it('copies nothing while a restore runs, then the backup the restored store makes at once', async () => {
  const source = await start(false);
  await populate(source, 100);
  await ticks(source, AT, backupDone(source));
  const bucket = await source.mf.getR2Bucket('BACKUPS');
  const prefix = ((await (await bucket.get(LATEST))?.json()) as { key: string }).key;
  const target = await start(true);
  await target.step(AT);
  const into = await target.mf.getR2Bucket('BACKUPS');
  const listed = await bucket.list({ limit: 1000 });
  for (const object of listed.objects) await into.put(object.key, await (await bucket.get(object.key))?.arrayBuffer() ?? new ArrayBuffer(0));
  await target.api.startBackupRestore({ name: 'backupRestore', backup: prefix, requestId: op() });
  await ticks(target, AT + MINUTE, async () => ((await target.kv('restore')) as { state?: string } | null)?.state !== 'running');
  expect((await fake(target)).calls).toEqual([]);
  expect(await target.kv('second_copy')).toBeNull();
  // The restored store's own backup comes at once, and its copy after it.
  const finished = await ticks(target, AT + 2 * MINUTE, backupDone(target));
  expect(await creates(target)).toEqual([]);
  await ticks(target, finished + SECOND, copied(target));
  const newest = ((await (await into.get(LATEST))?.json()) as { key: string }).key;
  expect(newest).not.toBe(prefix);
  expect((await creates(target)).map((call) => call.key).filter((key) => key.endsWith(MANIFEST))).toEqual([newest + MANIFEST]);
}, 240_000);

it('without the binding copies nothing, keeps no state and raises no signal', async () => {
  const h = await start(false);
  await populate(h);
  const finished = await ticks(h, AT, backupDone(h));
  await h.tick(finished + SECOND);
  expect(await h.kv('second_copy')).toBeNull();
  const status = await h.opsStatus();
  expect(Object.keys(status.counters as Record<string, number>).filter((name) => name.startsWith('second_copy'))).toEqual([]);
  expect((status.signals as { code: string }[]).map((signal) => signal.code).filter((code) => code.startsWith('second_copy'))).toEqual([]);
}, 240_000);
