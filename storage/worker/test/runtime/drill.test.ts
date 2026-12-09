/**
 * The monthly restore drills (src/drill.ts) through the real Worker in workerd, with RESTORE_DRILLS on: a backup made by
 * the real backup code on node:sqlite (test/backup-fixture.ts) is Storage's own newest backup in its bucket and, under
 * the same keys, the second copy of the one allowlisted app (`home-copies` in the fake Dropbox). The Alarm restores
 * both into the scratch Durable Object, table by table, and Ops reports each app's drill; a copy with a broken part
 * fails its drill and Ops warns. Synthetic data only.
 */
import { OpsStatusSchema } from '@ziyixi/proto/ops/v1/ops_pb';
import type * as wire from '@ziyixi/proto/ops/v1/ops_wire';
import { fromWire } from '@ziyixi/proto/wire-json';
import { afterEach, expect, it } from 'vitest';
import { MemoryBucket, backupJob, closeStores, json, seed, stateStore, type Manifest } from '../backup-fixture.ts';
import { harness } from './harness.ts';

const SLOT = Date.parse('2026-11-28T06:13:00Z');
const PREFIX = 'backups/2026-11-28T061300Z/';
const COPY = '/namespaces/home-copies/';

let current: Awaited<ReturnType<typeof harness>> | undefined;
afterEach(async () => { await current?.dispose(); current = undefined; closeStores(); });

/** A seeded store's backup, its bucket's objects by key, and the key of one part. */
async function backup(): Promise<{ memory: MemoryBucket; part: string }> {
  const source = stateStore();
  seed(source, 3000);
  const memory = new MemoryBucket();
  await backupJob(source, memory, SLOT);
  const manifest = json<Manifest>(memory, PREFIX + 'manifest.json');
  return { memory, part: manifest.tables.find((table) => table.name === 'usage_daily')?.parts[0]?.key ?? '' };
}

/** Storage with the backup in its bucket and as home's copy in Dropbox; `broken`: one part's last byte changed in the copy. */
async function drilled(broken: boolean): Promise<wire.OpsStatus> {
  const { memory, part } = await backup();
  current = await harness(false, { drills: true });
  const bucket = await current.backups();
  for (const [key, object] of memory.objects) {
    await bucket.put(key, object.data, { customMetadata: object.customMetadata });
    const bytes = object.data.slice();
    if (broken && key === part) bytes[bytes.length - 1] = (bytes[bytes.length - 1] ?? 0) ^ 0xff;
    current.provider.files.set(COPY + key, { bytes, revision: 'synthetic-' + String(current.provider.files.size + 1) });
  }
  current.provider.listPages = [{ entries: [{ '.tag': 'folder', name: '2026-11-28T061300Z' }], has_more: false, cursor: 'synthetic-backups' }];
  await current.connect();
  for (let attempt = 0; attempt < 200; attempt++) {
    const answer = await current.ops('status');
    if (!('ok' in answer)) throw new Error('rejected: ' + answer.error);
    fromWire(OpsStatusSchema, answer.ok as never, { strict: true });
    const status = answer.ok as wire.OpsStatus;
    const ended = (status.counters.restore_drill_passed_apps ?? 0) + (status.counters.restore_drill_failed_apps ?? 0);
    if (ended >= 2 && status.counters.drill_storage_age_hours !== undefined) return status;
    await new Promise((resolve) => setTimeout(resolve, 150));
  }
  throw new Error('the drills did not end');
}

it('restores Storage\'s own backup and an app\'s second copy into the scratch object, and reports both passed', async () => {
  const status = await drilled(false);
  expect(status.counters).toMatchObject({ drill_home_age_hours: 0, drill_storage_age_hours: 0, restore_drill_passed_apps: 2, restore_drill_failed_apps: 0 });
  expect(status.signals.filter((signal) => signal.code.startsWith('restore_drill'))).toEqual([]);
});

it('fails the drill of a copy whose part was changed, and warns', async () => {
  const status = await drilled(true);
  expect(status.counters).toMatchObject({ drill_storage_age_hours: 0, restore_drill_passed_apps: 1, restore_drill_failed_apps: 1 });
  expect(status.counters.drill_home_age_hours).toBeUndefined();
  expect(status.signals.filter((signal) => signal.code.startsWith('restore_drill'))).toEqual([{ code: 'restore_drill_failed', severity: 'warning', metrics: { apps: 1 } }]);
});
