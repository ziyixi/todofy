/**
 * The restore (src/restore.ts) of a backup (src/backup.ts) into a new StorageState, on node:sqlite and a bucket in memory
 * (test/backup-fixture.ts): row for row by primary key with the new object's own key kept, a schema version 1 backup
 * from before the manifest cleanup, the refusals, a failed part resumed without duplicates, a failed verification, and
 * the store's fresh backup afterwards. Synthetic rows only.
 */
import { Code } from '@ziyixi/proto/rpc-status';
import { afterEach, describe, expect, it } from 'vitest';
import { BACKUP_KEY, LATEST, MANIFEST, SECRET_METADATA_KEYS } from '../src/backup.ts';
import { KV_CLIENT_ID } from '../src/kv-backup.ts';
import { failure } from '../src/errors.ts';
import { OpRunStore } from '../src/op-runs.ts';
import {
  connectionStore,
  RESTORE_MAX_ERRORS,
  RESTORE_RETRY_MS,
  restoreProgress,
  restoreState,
  restoreStep,
  restoreUnfinished,
  startRestore,
} from '../src/restore.ts';
import { installConnection } from '../src/store.ts';
import { Usage } from '../src/usage.ts';
import {
  MemoryBucket,
  backupJob,
  closeStores,
  dump,
  json,
  seed,
  stateStore,
  type Manifest,
  type StateStore,
} from './backup-fixture.ts';

const SLOT = Date.parse('2026-11-28T06:13:00Z');
const PREFIX = 'backups/2026-11-28T061300Z/';
afterEach(closeStores);

/** A seeded store and its complete backup. */
async function backedUp(usageRows?: number): Promise<{ source: StateStore; bucket: MemoryBucket; manifest: Manifest }> {
  const source = stateStore();
  const bucket = new MemoryBucket();
  seed(source, usageRows);
  await backupJob(source, bucket, SLOT);
  return { source, bucket, manifest: json<Manifest>(bucket, `${PREFIX}${MANIFEST}`) };
}

/** Runs the restore's steps until it is done or failed; answers the times they ran at. */
async function run(target: StateStore, bucket: MemoryBucket, now: number): Promise<number[]> {
  const times: number[] = [];
  for (let at: number | null = now; at !== null && times.length < 50;) {
    times.push(at);
    at = await restoreStep(target.storage, bucket.bucket, at);
  }
  return times;
}

/** Every row but the secret metadata: what a restore brings back. */
function data(store: StateStore): Record<string, unknown[][]> {
  const rows = dump(store.database);
  return { ...rows, metadata: (rows.metadata ?? []).filter((row) => !SECRET_METADATA_KEYS.includes(row[0] as string)) };
}

describe('a restore', () => {
  it('fills a new store row for row, keeps its own cursor-signing key and lets it back itself up at once', async () => {
    const { source, bucket } = await backedUp();
    const target = stateStore();
    const own = target.store.get('cursor_key');
    // An operation run Ops refused on the new object is no data: the restore starts, and its start deletes the row.
    new OpRunStore(target.storage, {}).run(
      {
        run_id: 'op-2026-11-28-00000001',
        op: 'scan_sizes',
        target: null,
        until: null,
        reason: 'scan_stale',
        via: 'agent',
      },
      SLOT,
    );
    expect(target.database.prepare("SELECT count(*) AS n FROM op_runs WHERE outcome = 'refused'").get()).toEqual({
      n: 1,
    });
    expect(await startRestore(target.storage, bucket.bucket, '', SLOT)).toEqual({ ok: true });
    expect(target.database.prepare('SELECT count(*) AS n FROM op_runs').get()).toEqual({ n: 0 });
    expect(restoreUnfinished(target.storage)).toBe(true);
    const state = restoreState(target.storage);
    expect(state).toMatchObject({ backup: PREFIX, phase: 'running', backup_created_at: expect.any(String) as string });
    expect(state && restoreProgress(state)).toMatchObject({ loaded: 0 });
    const times = await run(target, bucket, SLOT);
    expect(times.length).toBeGreaterThan(1);
    const done = restoreState(target.storage);
    expect(done).toMatchObject({ phase: 'done', error_code: '' });
    expect(done?.verification?.every((item) => item.ok)).toBe(true);
    expect(restoreUnfinished(target.storage)).toBe(false);
    expect(data(target)).toEqual(data(source));
    // The new object keeps its own key; the Dropbox connection and a pending authorization are not restored.
    expect(target.store.get('cursor_key')).toBe(own);
    expect(target.store.connection()).toBeNull();
    expect(target.store.get('pending')).toBeNull();
    expect(target.quota.tier('sample')).toBe('a');
    expect(target.quota.limit()).toBe(400 * 10 ** 9);
    // No backup state: the store backs itself up at once.
    expect(target.kv.has(BACKUP_KEY)).toBe(false);
  });

  it('restores a schema version 1 backup, from before the manifest cleanup, with cleanup off in every namespace', async () => {
    // The release before the cleanup: no cleanup tables and no cleanup switch on the namespaces.
    const source = stateStore();
    source.database.exec(
      'DROP TABLE cleanup_batches; DROP TABLE cleanup_entries; ALTER TABLE namespaces DROP COLUMN cleanup',
    );
    seed(source, 10);
    const bucket = new MemoryBucket();
    await backupJob(source, bucket, SLOT);
    const manifest = json<Manifest>(bucket, `${PREFIX}${MANIFEST}`);
    expect(manifest.tables.map((table) => table.name)).not.toContain('cleanup_batches');
    expect(manifest.tables.find((table) => table.name === 'namespaces')?.columns).toEqual([
      'namespace',
      'tier',
      'bytes',
      'scan_written',
      'reconcile_time',
    ]);
    await bucket.put(`${PREFIX}${MANIFEST}`, JSON.stringify({ ...manifest, schema_version: 1 }));

    const target = stateStore();
    expect(await startRestore(target.storage, bucket.bucket, PREFIX, SLOT)).toEqual({ ok: true });
    await run(target, bucket, SLOT);
    const done = restoreState(target.storage);
    expect(done).toMatchObject({ phase: 'done', schema_version: 1 });
    expect(done?.verification?.every((item) => item.ok)).toBe(true);
    // Every row came back; the switch is off (its default) in each namespace, and there is no batch.
    const old = data(source);
    expect(data(target)).toEqual({
      ...old,
      namespaces: (old.namespaces ?? []).map((row) => [...row, 0]),
      cleanup_batches: [],
      cleanup_entries: [],
    });
    expect(target.quota.row('sample')).toMatchObject({ tier: 'a', cleanup: 0 });
    expect(target.quota.row('home')).toMatchObject({ tier: 'b', cleanup: 0 });
  });

  it('is refused into a store with rows, for a name that is no backup, for a missing or unsupported one', async () => {
    const { source, bucket, manifest } = await backedUp(10);
    expect(await startRestore(source.storage, bucket.bucket, '', SLOT)).toEqual({ ok: false, code: 'store_not_empty' });
    const target = stateStore();
    expect(await startRestore(target.storage, bucket.bucket, '../escape/', SLOT)).toEqual({
      ok: false,
      code: 'invalid_backup',
    });
    expect(await startRestore(target.storage, undefined, '', SLOT)).toEqual({ ok: false, code: 'backup_not_found' });
    expect(await startRestore(target.storage, bucket.bucket, 'backups/2020-01-01T000000Z/', SLOT)).toEqual({
      ok: false,
      code: 'backup_not_found',
    });
    const unsupported = async (change: (value: Manifest) => unknown) => {
      const copy = new MemoryBucket();
      for (const [key, object] of bucket.objects)
        await copy.put(key, object.data, { customMetadata: object.customMetadata });
      const value = structuredClone(manifest);
      await copy.put(`${PREFIX}${MANIFEST}`, JSON.stringify(change(value) ?? value));
      return startRestore(stateStore().storage, copy.bucket, PREFIX, SLOT);
    };
    for (const change of [
      (value: Manifest) => {
        value.format = 'other-backup-v1';
      },
      (value: Manifest) => {
        value.schema_version = 99;
      },
      (value: Manifest) => {
        value.tables.push({
          ...value.tables.find((item) => item.name === 'clients'),
          name: 'unknown_table',
        } as Manifest['tables'][number]);
      },
      (value: Manifest) => {
        value.tables.find((item) => item.name === 'clients')?.columns.push('unknown_column');
      },
      (value: Manifest) => {
        const table = value.tables.find((item) => item.name === 'usage_daily');
        if (table) table.key = ['day'];
      },
      (value: Manifest) => {
        const part = value.tables.find((item) => item.name === 'clients')?.parts[0];
        if (part) part.key = 'backups/2020-01-01T000000Z/tables/x/00001.ndjson.gz';
      },
    ])
      expect(await unsupported(change)).toEqual({ ok: false, code: 'backup_unsupported' });
    expect(json(bucket, LATEST)).toEqual({ key: PREFIX });
  });

  it('takes a refused upload in the daily history for no data, and a written object for data', async () => {
    const { source, bucket } = await backedUp(200);
    const target = stateStore();
    // A second copy's upload before Dropbox is connected, and the day keepDay keeps of its empty namespace.
    target.writes.failed('home-copies', SLOT);
    target.database.exec("INSERT INTO namespace_days(day, namespace, bytes) VALUES ('2026-11-28', 'home-copies', 0)");
    expect(await startRestore(target.storage, bucket.bucket, '', SLOT)).toEqual({ ok: true });
    expect(dump(target.database)).toMatchObject({ write_days: [], namespace_days: [] });
    await run(target, bucket, SLOT);
    expect(data(target)).toEqual(data(source));

    const written = stateStore();
    written.writes.failed('home-copies', SLOT);
    written.writes.wrote('home-copies', 1, 0, SLOT);
    expect(await startRestore(written.storage, bucket.bucket, '', SLOT)).toEqual({
      ok: false,
      code: 'store_not_empty',
    });
  });

  it('starts after backup clients called the new object: their failed calls are no data, nor worth a backup', async () => {
    const { source, bucket } = await backedUp(200);
    const target = stateStore();
    // As state.ts does before Dropbox is connected: the KV store's flush is counted as failed, an upload makes its row.
    const usage = new Usage();
    usage.failed(KV_CLIENT_ID, 'list', failure(Code.FAILED_PRECONDITION, 'NOT_CONFIGURED'), SLOT);
    usage.flush(
      target.store,
      (write) => {
        write();
      },
      SLOT,
    );
    target.quota.startTier('home-copies', 'a');
    expect(dump(target.database)).toMatchObject({
      namespaces: [['home-copies', 'a', 0, 0, 0, 0]],
      recent_failures: [[0, SLOT, KV_CLIENT_ID, 'list', 'NOT_CONFIGURED', 400, 0]],
      usage_daily: [['2026-11-28', KV_CLIENT_ID, 'list', 'failed', 1, 0, 0, 0, 0]],
    });
    // Its daily job writes no backup of it: latest.json keeps naming the lost object's.
    await backupJob(target, bucket, SLOT + 86_400_000);
    expect(json(bucket, LATEST)).toEqual({ key: PREFIX });
    expect(await startRestore(target.storage, bucket.bucket, '', SLOT + 90_000_000)).toEqual({ ok: true });
    await run(target, bucket, SLOT + 90_000_000);
    expect(restoreState(target.storage)).toMatchObject({ backup: PREFIX, phase: 'done' });
    expect(data(target)).toEqual(data(source));
  });

  it('fills the store around a connection made before it, and keeps nothing of the lost one', async () => {
    const { source, bucket } = await backedUp(200);
    expect(source.store.get('last_success')).not.toBeNull();
    const target = stateStore();
    const connection = { appKey: 'anotherappkey', refreshToken: 'synthetic-new', generation: 'new', connectTime: SLOT };
    installConnection(target.store, connection);
    target.store.set('space', { state: 'available', used: 1, allocated: 2, time: SLOT });
    expect(await startRestore(target.storage, bucket.bucket, '', SLOT)).toEqual({ ok: true });
    // A call that ends while the tables fill: its row would meet the backup's own.
    const quiet = connectionStore(target.store, target.storage);
    quiet.set('provider_error', { reason: 'UNAVAILABLE', time: SLOT });
    quiet.set('connection', { ...connection, refreshToken: 'synthetic-rotated' });
    expect(quiet.get('provider_error')).toBeNull();
    await run(target, bucket, SLOT);
    expect(restoreState(target.storage)).toMatchObject({ phase: 'done' });
    expect(target.store.connection()).toEqual({ ...connection, refreshToken: 'synthetic-rotated' });
    expect(target.store.get('app_key')).toBe('anotherappkey');
    for (const key of ['provider_error', 'last_success', 'last_write_success', 'space', 'object_scan'])
      expect(target.store.get(key), key).toBeNull();
    expect({ ...data(target), metadata: [] }).toEqual({ ...data(source), metadata: [] });
    expect(target.quota.limit()).toBe(400 * 10 ** 9);
    quiet.set('last_success', SLOT);
    expect(target.store.get('last_success')).toBe(SLOT);
  });

  it('counts what an owner wrote as data', async () => {
    const { bucket } = await backedUp(200);
    const writes: ((target: StateStore) => void)[] = [
      (target) => {
        target.quota.setLimit(10 ** 9);
      },
      (target) => {
        target.quota.setTier('sample', 'b');
      },
      (target) => {
        target.quota.setCleanup('sample', true);
      },
      (target) => {
        target.quota.add('sample', 1);
      },
    ];
    for (const write of writes) {
      const target = stateStore();
      write(target);
      expect(await startRestore(target.storage, bucket.bucket, '', SLOT)).toEqual({
        ok: false,
        code: 'store_not_empty',
      });
    }
  });

  it('refuses another backup while one is unfinished, stops at a bad part and resumes without duplicates', async () => {
    const { source, bucket, manifest } = await backedUp(5000);
    const target = stateStore();
    const part = manifest.tables.find((table) => table.name === 'usage_daily')?.parts[0];
    const original = bucket.objects.get(part?.key ?? '');
    if (!part || !original) throw new Error('no part');
    bucket.objects.set(part.key, { ...original, data: new Uint8Array([1, 2, 3]) });
    expect(await startRestore(target.storage, bucket.bucket, PREFIX, SLOT)).toEqual({ ok: true });
    expect(await startRestore(target.storage, bucket.bucket, 'backups/2020-01-01T000000Z/', SLOT)).toEqual({
      ok: false,
      code: 'restore_running',
    });
    const times = await run(target, bucket, SLOT);
    expect(times).toEqual([SLOT, SLOT + RESTORE_RETRY_MS, SLOT + 2 * RESTORE_RETRY_MS].slice(0, RESTORE_MAX_ERRORS));
    expect(restoreState(target.storage)).toMatchObject({
      phase: 'failed',
      error_code: 'part_hash_mismatch',
      errors: RESTORE_MAX_ERRORS,
    });
    expect(restoreUnfinished(target.storage)).toBe(true);
    // The tables before the bad part are in; the part is back, and the same call resumes from it.
    bucket.objects.set(part.key, original);
    expect(await startRestore(target.storage, bucket.bucket, '', SLOT)).toEqual({ ok: true });
    await run(target, bucket, SLOT + 3 * RESTORE_RETRY_MS);
    expect(restoreState(target.storage)).toMatchObject({ phase: 'done' });
    expect(data(target)).toEqual(data(source));
  });

  it('fails a restore whose rows do not add up to the manifest', async () => {
    const { bucket, manifest } = await backedUp(10);
    const table = manifest.tables.find((item) => item.name === 'clients');
    if (table) table.rows += 1;
    await bucket.put(`${PREFIX}${MANIFEST}`, JSON.stringify(manifest));
    const target = stateStore();
    expect(await startRestore(target.storage, bucket.bucket, PREFIX, SLOT)).toEqual({ ok: true });
    await run(target, bucket, SLOT);
    const state = restoreState(target.storage);
    expect(state).toMatchObject({ phase: 'failed', error_code: 'verification_failed' });
    expect(state?.verification?.find((item) => item.name === 'clients')).toMatchObject({
      ok: false,
      expected: 4,
      restored: 3,
    });
  });
});
