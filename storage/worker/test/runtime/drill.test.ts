/**
 * The monthly restore drills through the real Worker in workerd, with RESTORE_DRILLS on. A backup made by the real
 * backup code on node:sqlite (test/backup-fixture.ts) is the second copy of the one allowlisted app (`home-copies` in
 * the fake Dropbox): the Alarm restores it into the scratch Durable Object, table by table (src/drill.ts), and Ops
 * reports the drill; a copy with a broken part fails its drill and Ops warns. The same backup restored into Storage
 * backs itself up, and Storage's own drill (src/restore.ts) restores that backup with Storage's own restore into its
 * scratch object, which verifies every table and empties itself. Synthetic data only.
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
afterEach(async () => {
  await current?.dispose();
  current = undefined;
  closeStores();
});

/** A seeded store's backup, its bucket's objects by key, and the key of one part. */
async function backup(): Promise<{ memory: MemoryBucket; part: string }> {
  const source = stateStore();
  seed(source, 3000);
  const memory = new MemoryBucket();
  await backupJob(source, memory, SLOT);
  const manifest = json<Manifest>(memory, PREFIX + 'manifest.json');
  return { memory, part: manifest.tables.find((table) => table.name === 'usage_daily')?.parts[0]?.key ?? '' };
}

/** Storage with the backup as home's copy in Dropbox; `broken`: one part's last byte changed in the copy. */
async function drilled(broken: boolean): Promise<wire.OpsStatus> {
  const { memory, part } = await backup();
  current = await harness(false, { drills: true });
  for (const [key, object] of memory.objects) {
    const bytes = object.data.slice();
    if (broken && key === part) bytes[bytes.length - 1] = (bytes[bytes.length - 1] ?? 0) ^ 0xff;
    current.provider.files.set(COPY + key, { bytes, revision: 'synthetic-' + String(current.provider.files.size + 1) });
  }
  current.provider.listPages = [
    { entries: [{ '.tag': 'folder', name: '2026-11-28T061300Z' }], has_more: false, cursor: 'synthetic-backups' },
  ];
  await current.connect();
  for (let attempt = 0; attempt < 200; attempt++) {
    const answer = await current.ops('status');
    if (!('ok' in answer)) throw new Error('rejected: ' + answer.error);
    fromWire(OpsStatusSchema, answer.ok as never, { strict: true });
    const status = answer.ok as wire.OpsStatus;
    const ended = (status.counters.restore_drill_passed_apps ?? 0) + (status.counters.restore_drill_failed_apps ?? 0);
    if (ended >= 1) return status;
    await new Promise((resolve) => setTimeout(resolve, 150));
  }
  throw new Error('the drills did not end');
}

it("restores an app's second copy into the scratch object, and reports it passed", async () => {
  const status = await drilled(false);
  expect(status.counters).toMatchObject({
    drill_home_age_hours: 0,
    restore_drill_passed_apps: 1,
    restore_drill_failed_apps: 0,
  });
  // Storage's own backup is not this drill's: its own drill waits for a backup Storage made (the next test).
  expect(status.counters.drill_storage_age_hours).toBeUndefined();
  expect(status.signals.filter((signal) => signal.code.startsWith('restore_drill'))).toEqual([]);
});

it('fails the drill of a copy whose part was changed, and warns', async () => {
  const status = await drilled(true);
  expect(status.counters).toMatchObject({ restore_drill_passed_apps: 0, restore_drill_failed_apps: 1 });
  expect(status.counters.drill_home_age_hours).toBeUndefined();
  expect(status.signals.filter((signal) => signal.code.startsWith('restore_drill'))).toEqual([
    {
      code: 'restore_drill_failed',
      severity: 'warning',
      metrics: { apps: 1, app_home: 1, reason_gzip_invalid: 1 },
    },
  ]);
});

it("drills Storage's own newest backup with its own restore in the scratch object, which empties itself", async () => {
  const { memory } = await backup();
  current = await harness(false, { drills: true });
  const bucket = await current.backups();
  for (const [key, object] of memory.objects)
    await bucket.put(key, object.data, { customMetadata: object.customMetadata });
  const harnessed = current;
  type Status = {
    readonly state?: string;
    readonly last_backup?: string;
    readonly restore?: { readonly state: string };
  };
  const until = async (ready: (value: Status) => boolean): Promise<Status> => {
    for (let attempt = 0; attempt < 300; attempt++) {
      const response = await harnessed.owner('backupStatus');
      const value = await response.json<Status>();
      if (ready(value)) return value;
      await new Promise((resolve) => setTimeout(resolve, 100));
    }
    throw new Error('the Alarm did not get there');
  };
  // The backup restored into this new Storage, which then backs itself up: its own drill comes after that first backup.
  expect((await current.owner('backupStatus:restoreBackup', 'POST', { backup: '' })).status).toBe(200);
  await until((value) => value.restore?.state === 'succeeded');
  const backed = await until((value) => value.state === 'succeeded');
  expect(backed.last_backup).not.toBe(PREFIX);
  const namespace = await current.runtime.getDurableObjectNamespace('STORAGE', 'storage');
  // Its refusals (only the scratch answers the drill's calls) are plain guards: the test's own stubs cannot read a
  // rejected call.
  type Drill = {
    drillState(): Promise<{
      drill?: true;
      phase: string;
      backup: string;
      error_code: string;
      verification: { name: string; ok: boolean }[] | null;
    } | null>;
  };
  const scratch = namespace.get(namespace.idFromName('restore-drill-own')) as unknown as Drill;
  let state = null as Awaited<ReturnType<Drill['drillState']>>;
  for (let attempt = 0; attempt < 300 && state?.phase !== 'done'; attempt++) {
    state = await scratch.drillState();
    if (state?.phase !== 'done') await new Promise((resolve) => setTimeout(resolve, 100));
  }
  expect(state).toMatchObject({ drill: true, phase: 'done', backup: backed.last_backup, error_code: '' });
  expect(state?.verification?.length).toBeGreaterThan(0);
  expect(state?.verification?.every((check) => check.ok)).toBe(true);
}, 120_000);
