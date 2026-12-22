/**
 * Mailsort's second copy in workerd, driven by alarm ticks at fixed clocks through a real service binding with Mailsort's
 * props into a fake BackupObjects entrypoint: nothing while the backup job runs, then its parts in the manifest's order
 * and the manifest last, byte for byte; the status and Ops report it. @ziyixi/backup-copy tests the copy itself, its
 * bounds and a new account's pull-back included. All data is synthetic.
 */
import type { CopyState } from '@ziyixi/backup-copy';
import type { FakeState } from '@ziyixi/backup-copy/testing';
import { SecondCopy_State } from '@ziyixi/proto/common/backup/v1/backup_pb';
import { timestampMs } from '@ziyixi/proto/protobuf/wkt';
import { LATEST, MANIFEST } from '@ziyixi/backup-kit';
import { afterAll, expect, it } from 'vitest';
import { DAY as DAY_MS } from '../../src/limits.ts';
import { startHarness, T0, type Harness } from './harness.ts';

const SECOND = 1000;
const AT = T0 + 2 * DAY_MS;
const PROPS = { app: 'mailsort', namespace: 'mailsort-copies' };
let h: Harness;
afterAll(() => h.dispose());

async function fake(): Promise<FakeState> {
  return await (await h.storage('/state')).json<FakeState>();
}
const creates = async () => (await fake()).calls.filter((call) => call.method === 'create');

/** Ticks a second apart from `now` until `done`; answers the ticks' clocks. */
async function ticks(now: number, done: () => Promise<boolean>, limit = 200): Promise<number> {
  for (let at = now, tick = 0; tick < limit; tick++, at += SECOND) {
    await h.tick(at);
    if (await done()) return at;
  }
  throw new Error('the work did not end');
}
const backupDone = async () => ((await h.kv('backup')) as { job?: unknown } | null)?.job === null;
const copied = async () => {
  const state = (await h.kv('second_copy')) as CopyState | null;
  return state !== null && state.job === null && state.copied !== null;
};

it('copies the backup once it completed, its parts in order and its manifest last', async () => {
  h = await startHarness({ backups: true, copies: true });
  await h.step(T0);
  await h.sql(`INSERT INTO retired_labels (id, retire_time) VALUES ('old-label', ${String(T0)})`);
  const finished = await ticks(AT, backupDone);
  // Nothing while the job ran.
  expect(await creates()).toEqual([]);
  await ticks(finished + SECOND, copied);
  const bucket = await h.mf.getR2Bucket('BACKUPS');
  const prefix = ((await (await bucket.get(LATEST))?.json()) as { key: string }).key;
  const manifest = (await (await bucket.get(prefix + MANIFEST))?.json()) as {
    tables: { parts: { key: string }[] }[];
  };
  const expected = [...manifest.tables.flatMap((table) => table.parts.map((part) => part.key)), prefix + MANIFEST];
  const calls = await creates();
  expect(calls.map((call) => call.key)).toEqual(expected);
  expect(new Set(calls.map((call) => JSON.stringify(call.props)))).toEqual(new Set([JSON.stringify(PROPS)]));
  for (const key of expected) {
    const stored = new Uint8Array((await (await bucket.get(key))?.arrayBuffer()) ?? new ArrayBuffer(0));
    expect(
      new Uint8Array(await (await h.storage(`/object?key=${encodeURIComponent(key)}`)).arrayBuffer()),
      key,
    ).toEqual(stored);
  }
  const backup = (await h.kv('backup')) as { last_backup_at: number };
  const state = (await h.kv('second_copy')) as CopyState;
  expect(state).toMatchObject({ failed: null, copied: { prefix, backup_at: backup.last_backup_at } });
  const status = await h.opsStatus();
  expect(status.counters).toMatchObject({
    second_copy_at_ms: state.copied?.copied_at,
    second_copy_backup_at_ms: backup.last_backup_at,
  });
  expect(
    (status.signals as { code: string }[])
      .map((signal) => signal.code)
      .filter((code) => code.startsWith('second_copy')),
  ).toEqual([]);
  // The backup status (common.backup.v1) says the same.
  const copy = (await h.backup.getBackupStatus({ name: 'backupStatus' })).secondCopy;
  expect(copy).toMatchObject({ state: SecondCopy_State.SUCCEEDED, errorCode: '', stale: false });
  expect(copy?.copyTime && timestampMs(copy.copyTime)).toBe(state.copied?.copied_at);
  expect(copy?.backupTime && timestampMs(copy.backupTime)).toBe(backup.last_backup_at);
}, 240_000);
