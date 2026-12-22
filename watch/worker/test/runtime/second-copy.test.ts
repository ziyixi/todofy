/**
 * Watch's second copy in workerd, stepped at fixed clocks through a real service binding with Watch's props into a fake
 * BackupObjects entrypoint: nothing while the backup job runs, then its parts in the manifest's order, the page texts and
 * pictures it names, and the manifest last, byte for byte; the next day's copy sends only that day's new files; the status
 * and Ops report it. @ziyixi/backup-copy tests the copy itself, its bounds and a new account's pull-back included.
 * Synthetic pages only.
 */
import { EVIDENCE_ROOT, LATEST, MANIFEST } from '@ziyixi/backup-kit';
import type { CopyState } from '@ziyixi/backup-copy';
import type { FakeState } from '@ziyixi/backup-copy/testing';
import { SecondCopy_State } from '@ziyixi/proto/common/backup/v1/backup_pb';
import { timestampMs } from '@ziyixi/proto/protobuf/wkt';
import { afterAll, expect, it } from 'vitest';
import { page } from '../fake-sites.ts';
import { HOUR, MINUTE, op, startHarness, T0, type Harness } from './harness.ts';

const SHOP = 'https://shop.example.com/kettle';
/** The first daily slot after T0, 11:23 UTC. */
const SLOT = T0 + 11 * HOUR + 23 * MINUTE;
const PROPS = { app: 'watch', namespace: 'watch-copies' };
const shop = (n: number) =>
  page('Synthetic kettle', `<p>The synthetic kettle costs ${String(100 - n)} coins today.</p>`);
let h: Harness;
afterAll(() => h.dispose());

const creates = async () =>
  (await (await h.storage('/state')).json<FakeState>()).calls.filter((call) => call.method === 'create');
const backupRuns = async () => ((await h.kv('backup')) as { job: unknown } | null)?.job !== null;

/** Steps from `now` until the scheduler idles for over a minute; nothing is copied while the backup job runs. */
async function drive(now: number): Promise<void> {
  let at = now;
  for (let steps = 0; steps < 300; steps++) {
    await h.clock(at);
    const before = (await creates()).length;
    const { next } = await h.step(at);
    if (await backupRuns()) expect((await creates()).length).toBe(before);
    if (next - at > MINUTE) return;
    at = Math.max(at + 1000, next);
  }
  throw new Error('still busy');
}

/** The newest backup's objects in the order a copy sends them: its parts, its files and its manifest. */
async function newest(): Promise<{ parts: string[]; files: string[]; manifest: string }> {
  const bucket = await h.mf.getR2Bucket('BACKUPS');
  const prefix = ((await (await bucket.get(LATEST))?.json()) as { key: string }).key;
  const manifest = (await (await bucket.get(prefix + MANIFEST))?.json()) as {
    tables: { parts: { key: string }[] }[];
    evidence: { objects: { key: string }[] };
  };
  return {
    parts: manifest.tables.flatMap((table) => table.parts.map((part) => part.key)),
    files: manifest.evidence.objects.map((object) => EVIDENCE_ROOT + object.key),
    manifest: prefix + MANIFEST,
  };
}

it("copies each day's backup, a page's text once, the manifest last", async () => {
  h = await startHarness({ evidence: true, backups: true, copies: true });
  h.sites.html(SHOP, shop(0));
  await h.clock(T0 + HOUR);
  await h.api.createWatch({
    watchId: 'shop',
    requestId: op(),
    watch: { displayName: '合成：水壶', uri: SHOP, checkIntervalMinutes: 60, stability: { skipConfirmation: true } },
  });
  // The first alarm backs up at once (no state yet), copies that backup, then checks: no page text yet.
  await drive(T0 + HOUR);
  const empty = await newest();
  expect(empty.files).toEqual([]);
  expect((await creates()).map((call) => call.key)).toEqual([...empty.parts, empty.manifest]);
  await drive(SLOT);
  const first = await newest();
  expect(first.files.length).toBeGreaterThan(0);
  expect((await creates()).map((call) => call.key).slice(empty.parts.length + 1)).toEqual([
    ...first.parts,
    ...first.files,
    first.manifest,
  ]);
  // A change, then the next day's backup: only its new files are sent.
  h.sites.html(SHOP, shop(1));
  await drive(SLOT + 3 * HOUR);
  const sent = (await creates()).length;
  await drive(SLOT + 24 * HOUR);
  const second = await newest();
  const added = second.files.filter((key) => !first.files.includes(key));
  expect(added.length).toBeGreaterThan(0);
  expect(second.files.length).toBeGreaterThan(added.length);
  const calls = await creates();
  expect(calls.slice(sent).map((call) => call.key)).toEqual([...second.parts, ...added, second.manifest]);
  expect(new Set(calls.map((call) => JSON.stringify(call.props)))).toEqual(new Set([JSON.stringify(PROPS)]));
  const bucket = await h.mf.getR2Bucket('BACKUPS');
  for (const { key } of calls) {
    const stored = new Uint8Array((await (await bucket.get(key))?.arrayBuffer()) ?? new ArrayBuffer(0));
    expect(
      new Uint8Array(await (await h.storage(`/object?key=${encodeURIComponent(key)}`)).arrayBuffer()),
      key,
    ).toEqual(stored);
  }

  const backup = (await h.kv('backup')) as { last_backup_at: number };
  const state = (await h.kv('second_copy')) as CopyState;
  expect(state).toMatchObject({ job: null, failed: null, copied: { backup_at: backup.last_backup_at } });
  const status = (await h.opsStatus()) as { counters: Record<string, number>; signals: { code: string }[] };
  expect(status.counters).toMatchObject({
    second_copy_at_ms: state.copied?.copied_at,
    second_copy_backup_at_ms: backup.last_backup_at,
  });
  expect(status.signals.map((signal) => signal.code).filter((code) => code.startsWith('second_copy'))).toEqual([]);
  // The backup status (common.backup.v1) says the same.
  const copy = (await h.backup.getBackupStatus({ name: 'backupStatus' })).secondCopy;
  expect(copy).toMatchObject({ state: SecondCopy_State.SUCCEEDED, errorCode: '', stale: false });
  expect(copy?.copyTime && timestampMs(copy.copyTime)).toBe(state.copied?.copied_at);
}, 240_000);
