/**
 * Watch's second copy (src/second-copy.ts) with the real WatchState in workerd, stepped at fixed clocks through a real
 * service binding with Watch's props into a fake BackupObjects entrypoint: three daily backups of a store whose checks
 * capture page evidence; each copy is its backup's parts, then its evidence copies, then the manifest last, byte for
 * byte, at most OBJECTS_PER_STEP a step and never in a step of a backup job; an evidence copy an earlier copy made is
 * not sent again; Ops reports the copy. Without the binding nothing is copied or reported. Synthetic pages only.
 */
import { OBJECTS_PER_STEP } from '@ziyixi/backup-copy';
import type { FakeState } from '@ziyixi/backup-copy/testing';
import { afterEach, expect, it } from 'vitest';
import { LATEST, MANIFEST, type Manifest } from '../../src/backup.ts';
import { page } from '../fake-sites.ts';
import { DAY, HOUR, MINUTE, op, startHarness, T0, type Harness } from './harness.ts';

const SHOP = 'https://shop.example.com/kettle';
/** The daily slot, 11:23 UTC, of the days after T0. */
const SLOT = T0 + 11 * HOUR + 23 * MINUTE;
const shop = (n: number) => page('Synthetic kettle', `<p>The synthetic kettle costs ${String(100 - n)} coins today.</p>`);
const harnesses: Harness[] = [];
afterEach(async () => { await Promise.all(harnesses.splice(0).map((h) => h.dispose())); });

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

it("copies each day's backup, its evidence once, the manifest last, and never in a backup job's step", async () => {
  const h = await startHarness({ evidence: true, backups: true, copies: true });
  harnesses.push(h);
  h.sites.html(SHOP, shop(0));
  await h.clock(T0 + HOUR);
  await h.api.createWatch({ watchId: 'shop', requestId: op(), watch: { displayName: '合成：水壶', uri: SHOP, checkIntervalMinutes: 60, stability: { skipConfirmation: true } } });
  // The first alarm backs up at once (no state yet), copies that backup, then checks.
  await drive(h, T0 + HOUR);
  const first = await newest(h);
  expect(await creates(h)).toEqual([...first.manifest.tables.flatMap((table) => table.parts.map((part) => part.key)), first.prefix + MANIFEST]);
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
    const before = new Set(index === 0 ? [] : copies[index - 1]?.manifest.evidence.objects.map((object) => `evidence/${object.key}`));
    if (index === 0) expect(evidence.length, prefix).toBeGreaterThan(0);
    else expect(evidence.some((key) => before.has(key)), prefix).toBe(true);
    expect(keys, prefix).toEqual([...parts, ...evidence.filter((key) => !before.has(key)), prefix + MANIFEST]);
    expect(Math.max(...perStep)).toBeLessThanOrEqual(OBJECTS_PER_STEP);
    for (const key of keys) {
      const stored = new Uint8Array(await (await bucket.get(key))?.arrayBuffer() ?? new ArrayBuffer(0));
      expect(new Uint8Array(await (await h.storage(`/object?key=${encodeURIComponent(key)}`)).arrayBuffer()), key).toEqual(stored);
    }
  }
  // Each evidence copy was sent once.
  const all = (await creates(h)).filter((key) => key.startsWith('evidence/'));
  expect(new Set(all).size).toBe(all.length);
  const status = await h.opsStatus() as { counters: Record<string, number>; signals: { code: string }[] };
  expect(status.counters.second_copy_at_ms).toBeGreaterThan(0);
  expect(status.counters.second_copy_backup_at_ms).toBeGreaterThan(SLOT + 2 * DAY - MINUTE);
  expect(status.signals.map((signal) => signal.code).filter((code) => code.startsWith('second_copy'))).toEqual([]);
}, 240_000);

it('without the binding copies nothing and Ops hears nothing of a copy', async () => {
  const h = await startHarness({ evidence: true, backups: true });
  harnesses.push(h);
  h.sites.html(SHOP, shop(0));
  await h.clock(T0 + HOUR);
  await h.api.createWatch({ watchId: 'shop', requestId: op(), watch: { displayName: '合成：水壶', uri: SHOP, checkIntervalMinutes: 60 } });
  await h.run(T0 + HOUR);
  const status = await h.opsStatus() as { counters: Record<string, number>; signals: { code: string }[]; last_backup_at: string | null };
  expect(status.last_backup_at).not.toBeNull();
  expect(Object.keys(status.counters).filter((name) => name.startsWith('second_copy'))).toEqual([]);
  expect(status.signals.map((signal) => signal.code).filter((code) => code.startsWith('second_copy'))).toEqual([]);
}, 240_000);
