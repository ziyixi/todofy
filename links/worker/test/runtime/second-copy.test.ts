/**
 * The links app's second copy (src/second-copy.ts) from the LinksBackup object's real Alarm in workerd, through a real
 * service binding with the links app's props into a fake BackupObjects entrypoint: the backup's parts in the manifest's
 * order and the manifest last, byte for byte, and Ops reports the copy; without the binding, nothing. What the copy does
 * about failures is test/second-copy.test.ts's. Synthetic rows only.
 */
import { LATEST, MANIFEST } from '@ziyixi/backup-kit';
import type { FakeState } from '@ziyixi/backup-copy/testing';
import { afterEach, expect, it } from 'vitest';
import { createLink, startHarness, type Harness } from './harness.ts';

const PROPS = { app: 'links', namespace: 'links-copies' };
const harnesses: Harness[] = [];
afterEach(async () => {
  await Promise.all(harnesses.splice(0).map((h) => h.dispose()));
});

async function creates(h: Harness): Promise<FakeState['calls']> {
  return (await (await h.storage('/state')).json<FakeState>()).calls.filter((call) => call.method === 'create');
}
async function opsStatus(
  h: Harness,
): Promise<{ counters: Record<string, number>; signals: { code: string }[]; last_backup_at: string | null }> {
  const answer = await h.ops('status');
  if (!('ok' in answer)) throw new Error(`status: ${answer.error}`);
  return answer.ok as { counters: Record<string, number>; signals: { code: string }[]; last_backup_at: string | null };
}

it('copies the backup after its job, its parts in order and its manifest last', async () => {
  const h = await startHarness({ backups: true, copies: true });
  harnesses.push(h);
  for (const key of ['alpha', 'beta']) await createLink(h, key, { target: `https://example.com/${key}` });
  await expect
    .poll(async () => (await opsStatus(h)).counters.second_copy_at_ms, { timeout: 20_000, interval: 200 })
    .toBeDefined();
  const bucket = await h.mf.getR2Bucket('BACKUPS', 'links');
  const latest = (await (await bucket.get(LATEST))?.json()) as { key: string };
  const manifest = (await (await bucket.get(latest.key + MANIFEST))?.json()) as {
    links: { tables: { parts: { key: string }[] }[] };
  };
  const parts = manifest.links.tables.flatMap((table) => table.parts.map((part) => part.key));
  // The links, their revisions and the create requests, a part each.
  expect(parts).toHaveLength(3);
  const calls = await creates(h);
  expect(calls.map((call) => call.key)).toEqual([...parts, latest.key + MANIFEST]);
  expect(new Set(calls.map((call) => JSON.stringify(call.props)))).toEqual(new Set([JSON.stringify(PROPS)]));
  for (const { key } of calls) {
    const stored = new Uint8Array((await (await bucket.get(key))?.arrayBuffer()) ?? new ArrayBuffer(0));
    const copy = await h.storage(`/object?key=${encodeURIComponent(key)}`);
    expect(new Uint8Array(await copy.arrayBuffer()), key).toEqual(stored);
  }
  const status = await opsStatus(h);
  expect(status.counters.second_copy_backup_at_ms).toBe(Date.parse(status.last_backup_at ?? ''));
  expect(status.signals).toEqual([]);
});

it('without the binding Ops hears nothing of a copy', async () => {
  const h = await startHarness({ backups: true });
  harnesses.push(h);
  await opsStatus(h);
  await h.backupsDone(1);
  const status = await opsStatus(h);
  expect(status.last_backup_at).not.toBeNull();
  expect(Object.keys(status.counters).filter((name) => name.startsWith('second_copy'))).toEqual([]);
  expect(status.signals).toEqual([]);
});
