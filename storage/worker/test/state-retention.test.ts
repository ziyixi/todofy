/** Exercise the scheduler against the real SQLite tables with a controlled alarm and no provider calls. */
import { afterEach, expect, it, vi } from 'vitest';
import { Cleanup } from '../src/cleanup.ts';
import { DRILL_KEY } from '../src/drill.ts';
import { STATE_NAME, type Env } from '../src/env.ts';
import { OWN_DRILL_OBJECT } from '../src/restore.ts';
import { digest } from '../src/keys.ts';
import { kvClient, KV_NAMESPACE } from '../src/kv-backup.ts';
import { StorageState } from '../src/state.ts';
import { backupJob, closeStores, MemoryBucket, seed, stateStore } from './backup-fixture.ts';

vi.mock('cloudflare:workers', () => {
  class Host {
    readonly ctx: DurableObjectState;
    readonly env: Env;
    constructor(ctx: DurableObjectState, env: Env) {
      this.ctx = ctx;
      this.env = env;
    }
  }
  return { DurableObject: Host, WorkerEntrypoint: Host };
});

const NOW = Date.parse('2026-12-13T12:00:00Z');
const NS = 'home-copies';
const ID = 'rolling-20261213t113500z';
afterEach(closeStores);

async function setup(bucket?: R2Bucket) {
  vi.spyOn(Date, 'now').mockReturnValue(NOW);
  const fixture = stateStore();
  if (!bucket)
    fixture.store.set('connection', {
      appKey: 'synthetic',
      refreshToken: 'synthetic',
      generation: 'synthetic',
      connectTime: NOW,
    });
  const setAlarm = vi.fn().mockResolvedValue(undefined);
  let ready: Promise<void> | undefined;
  const ctx = {
    id: { equals: (id: string) => id === (bucket ? OWN_DRILL_OBJECT : STATE_NAME) },
    storage: {
      ...fixture.storage,
      getAlarm: () => Promise.resolve(NOW + 86_400_000),
      setAlarm,
      deleteAlarm: () => Promise.resolve(),
    },
    blockConcurrencyWhile: (start: () => Promise<void>) => {
      ready = start();
      return ready;
    },
  } as unknown as DurableObjectState;
  const env = {
    STORAGE: { idFromName: (id: string) => id },
    STORAGE_BACKUPS: bucket,
    BACKUP_OBJECT_CALLERS: '{"home":"home-copies"}',
    BACKUP_ROLLING_RETENTION: '["home-copies"]',
  } as unknown as Env;
  const state = new StorageState(ctx, env);
  await ready;
  return { state, fixture, cleanup: new Cleanup(fixture.storage), setAlarm };
}

it('arms the next restore step when the scratch object runs its alarm', async () => {
  const bucket = new MemoryBucket();
  const source = stateStore();
  // Default data spans more than one restore step.
  seed(source);
  await backupJob(source, bucket, NOW - 86_400_000);
  const { state, setAlarm } = await setup(bucket.bucket);
  expect(await state.drillStart()).toBeNull();
  expect(setAlarm).toHaveBeenCalledWith(NOW);
  setAlarm.mockClear();
  await state.alarm();
  expect(setAlarm).toHaveBeenCalledOnce();
  expect(setAlarm).toHaveBeenCalledWith(NOW + 1000);
});

it('brings a later alarm forward for a first retention plan, then waits for scans and active batches', async () => {
  const { state, fixture, cleanup, setAlarm } = await setup();
  expect(state['dues']().retention).toBe(NOW);
  expect(setAlarm).toHaveBeenCalledWith(NOW);
  fixture.store.set('object_scan', { state: 'running' });
  expect(state['dues']().retention).toBe(Infinity);
  fixture.store.set('object_scan', { state: 'succeeded' });
  cleanup.start(NS, ID, 'retention', NOW);
  expect(state['dues']().retention).toBe(Infinity);
});

it('retries a held batch for Home and leaves its automatic plan paused after the restore', async () => {
  const { state, fixture, cleanup } = await setup();
  cleanup.start(NS, ID, 'retention', NOW);
  fixture.database.exec("UPDATE cleanup_batches SET phase='held'");
  const run = await state.runOp({
    run_id: 'op-2026-12-13-00000001',
    op: 'restore_trash',
    target: NS + ':' + ID,
    until: null,
    via: 'owner_home',
    reason: 'owner_decision',
  });
  expect(run.state).toBe('running');
  await state.alarm();
  expect(cleanup.batch(NS, ID)?.phase).toBe('restored');
  expect(state['dues']().retention).toBe(Infinity);
  fixture.quota.setCleanup(NS, true);
  expect(state['dues']().retention).toBe(NOW);
});

it('leaves a repeated plan and a different plan behind a running batch alone', async () => {
  const { state, cleanup, fixture } = await setup();
  await state['startOwnCleanup']('sample', ID, 'first');
  await state['startOwnCleanup']('sample', 'rolling-20261213t114000z', 'second');
  expect(cleanup.batches(3).map((b) => b.manifest_id)).toEqual([ID]);
  fixture.database.exec("UPDATE cleanup_batches SET phase='trashed'");
  await state['startOwnCleanup']('sample', ID, 'retry');
  expect(cleanup.batch('sample', ID)).toMatchObject({ phase: 'trashed', run_id: 'first' });
});

it('does not start a committed KV cleanup outside the rolling namespaces', async () => {
  const { state, cleanup } = await setup();
  const key = 'sto_' + 'k'.repeat(43);
  const client = await kvClient(key, await digest(key));
  if (client === null) throw new Error('missing fixture client');
  const header = JSON.stringify({
    objects: [{ key: '.storage-cleanup/kv-rolling-20261213t113500z.json', size_bytes: 1, content_hash: 'h' }],
    content_hash: 'h',
  });
  await state['noteFixedBatchCommit'](client, header);
  expect(cleanup.active()).toBeNull();
});

it('retains the proven KV base and the manifest of a planned copy as required roots', async () => {
  const { state, fixture } = await setup();
  const base = 'manifests/2026-12-12T040000Z-base.json';
  const prefix = 'backups/2026-12-12T061300Z/';
  fixture.kv.set(DRILL_KEY, { apps: { kv: { ok_backup: base }, home: { ok_backup: prefix } } });
  expect(state['requiredRoot'](KV_NAMESPACE)).toBe(base);
  expect(state['requiredRoot'](NS)).toBe(prefix + 'manifest.json');
});
