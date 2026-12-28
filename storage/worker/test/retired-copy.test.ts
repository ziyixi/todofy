/**
 * A removed service's old backups (src/retired-copy.ts) in Node: the job counts both places and deletes nothing until
 * they are let go; then it deletes exactly those two, never more than was counted, and forgets the namespace.
 * Synthetic files only.
 */
import { Code, RpcError } from '@ziyixi/proto/rpc-status';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import type { ListedFile } from '../src/copy-retention.ts';
import {
  RETIRED_NAMESPACE,
  RETIRED_PREFIX,
  RETIRED_RETRY_MS,
  retiredDue,
  retiredOps,
  retiredState,
  retiredStep,
  type Places,
  type RetiredDeps,
} from '../src/retired-copy.ts';
import { MemoryDropbox, MemoryKv } from './retention-fakes.ts';
import { sqliteSql, sqliteStore } from './sqlite.ts';

const NOW = Date.parse('2026-12-29T00:00:00Z');
const COUNTED: Places = { bucket: { files: 3, bytes: 60 }, folder: { files: 3, bytes: 111 } };
/** Neighbours that must outlive every run: one starts with the same letters, others share the bucket or the folder. */
const NEIGHBOURS = ['backups/2026-12-28T061300Z/manifest.json', 'kv-copies-2/objects/a', 'vps-copies/a', 'latest.json'];

class MemoryBucket {
  readonly objects = new Map<string, number>();
  page = 2;
  list(options: R2ListOptions = {}): Promise<R2Objects> {
    const all = [...this.objects].filter(([key]) => key.startsWith(options.prefix ?? '')).sort();
    const from = Number(options.cursor ?? 0);
    const objects = all.slice(from, from + this.page).map(([key, size]) => ({ key, size }));
    const truncated = from + this.page < all.length;
    return Promise.resolve({ objects, truncated, cursor: String(from + this.page) } as unknown as R2Objects);
  }
  delete(keys: string | string[]): Promise<void> {
    for (const key of [keys].flat()) this.objects.delete(key);
    return Promise.resolve();
  }
}

const file = (key: string, size_bytes: number): ListedFile => ({
  key,
  revision: '0123456789abcdef',
  size_bytes,
  content_hash: 'a'.repeat(64),
  modified_at: NOW,
});

function fixture() {
  const { store, quota } = sqliteStore();
  const sql = sqliteSql(store);
  for (const table of ['cleanup_batches', 'cleanup_entries'])
    sql.exec(`CREATE TABLE ${table} (namespace TEXT, manifest_id TEXT)`);
  const bucket = new MemoryBucket();
  const dropbox = new MemoryDropbox();
  dropbox.page = 2;
  const kv = new MemoryKv();
  kv.put('kv_copy', { since: 1 });
  kv.put('vps_copy', { since: 1 });
  for (const namespace of [RETIRED_NAMESPACE, 'vps-copies']) {
    quota.add(namespace, 111);
    for (const table of ['cleanup_batches', 'cleanup_entries'])
      sql.exec(`INSERT INTO ${table} VALUES (?, 'one')`, namespace);
  }
  for (const [index, key] of ['manifests/a.json', 'objects/b', 'objects/c'].entries())
    bucket.objects.set(RETIRED_PREFIX + key, 10 * (index + 1));
  for (const key of NEIGHBOURS) bucket.objects.set(key, 5);
  for (const [key, size] of [
    ['manifests/a.json', 1],
    ['objects/b', 10],
    ['.storage-trash/one/objects/c', 100],
  ] as const)
    dropbox.add(RETIRED_NAMESPACE, file(key, size));
  dropbox.add('kv-copies-2', file('objects/a', 7));
  dropbox.add('vps-copies', file('objects/a', 7));
  const deps = { kv, sql, bucket, dropbox } as unknown as RetiredDeps;
  const rows = (table: string) =>
    sql
      .exec<{ namespace: string }>(`SELECT namespace FROM ${table} ORDER BY namespace`)
      .toArray()
      .map((row) => row.namespace);
  return { bucket, dropbox, kv, deps, rows, quota };
}

beforeEach(() => {
  vi.spyOn(console, 'log').mockImplementation(() => undefined);
});

describe('the retired copies', () => {
  it('counts both places once and deletes nothing before they are let go', async () => {
    const { bucket, dropbox, deps, kv, rows } = fixture();
    expect(retiredDue(deps, null)).toBe(0);
    await retiredStep(deps, NOW, null);
    expect(retiredState(kv)?.found).toEqual(COUNTED);
    expect(retiredOps(retiredState(kv)).counters).toEqual({
      retired_bucket_files: 3,
      retired_bucket_bytes: 60,
      retired_folder_files: 3,
      retired_folder_bytes: 111,
    });
    expect([bucket.objects.size, dropbox.files.size]).toEqual([3 + NEIGHBOURS.length, 5]);
    expect(dropbox.calls).not.toContain('files/delete_v2');
    expect(rows('namespaces')).toEqual([RETIRED_NAMESPACE, 'vps-copies']);
    expect(retiredDue(deps, null)).toBe(Infinity);
    // Letting them go is another run.
    expect(retiredDue(deps, COUNTED)).toBe(0);
  });

  it('deletes exactly the two places that were let go, and forgets the namespace', async () => {
    const { bucket, dropbox, deps, kv, rows, quota } = fixture();
    await retiredStep(deps, NOW, COUNTED);
    expect([...bucket.objects.keys()].sort()).toEqual([...NEIGHBOURS].sort());
    expect([...dropbox.files.keys()].sort()).toEqual([
      '/namespaces/kv-copies-2/objects/a',
      '/namespaces/vps-copies/objects/a',
    ]);
    for (const table of ['namespaces', 'cleanup_batches', 'cleanup_entries'])
      expect(rows(table)).toEqual(['vps-copies']);
    expect(quota.used()).toBe(111);
    expect([kv.get('kv_copy'), kv.get('vps_copy')]).toEqual([undefined, { since: 1 }]);
    expect(Object.values(retiredOps(retiredState(kv)).counters ?? {})).toEqual([0, 0, 0, 0]);
    expect(retiredDue(deps, COUNTED)).toBe(Infinity);
  });

  it.each([
    ['a file more in the bucket', { ...COUNTED, bucket: { files: 2, bytes: 60 } }],
    ['a byte more in the bucket', { ...COUNTED, bucket: { files: 3, bytes: 59 } }],
    ['a file more in the folder', { ...COUNTED, folder: { files: 2, bytes: 111 } }],
    ['a byte more in the folder', { ...COUNTED, folder: { files: 3, bytes: 110 } }],
  ])('deletes nothing with %s than was let go', async (_name, letGo) => {
    const { bucket, dropbox, deps, kv } = fixture();
    await retiredStep(deps, NOW, letGo);
    expect([bucket.objects.size, dropbox.files.size]).toEqual([3 + NEIGHBOURS.length, 5]);
    expect(retiredState(kv)).toMatchObject({ due: Infinity, found: COUNTED });
  });

  it('tries again an hour later when a place cannot be read or stays, and ends when it is gone', async () => {
    const { dropbox, deps, kv, rows } = fixture();
    dropbox.fail = new RpcError(Code.UNAVAILABLE, 'UNAVAILABLE', 'synthetic');
    await retiredStep(deps, NOW, COUNTED);
    expect(retiredState(kv)).toMatchObject({ due: NOW + RETIRED_RETRY_MS, found: null });
    expect(retiredOps(retiredState(kv))).toEqual({});
    expect(rows('namespaces')).toEqual([RETIRED_NAMESPACE, 'vps-copies']);
    dropbox.fail = null;
    // The bucket's half went before; the folder went with an answer that never came.
    for (const at of [...dropbox.files.keys()]) if (at.startsWith('/namespaces/kv-copies/')) dropbox.files.delete(at);
    await retiredStep(deps, NOW + RETIRED_RETRY_MS, COUNTED);
    expect(retiredState(kv)?.due).toBe(Infinity);
    expect(rows('namespaces')).toEqual(['vps-copies']);
  });

  it('is not due again at once when the platform ends a run', async () => {
    const { deps, kv, dropbox } = fixture();
    const silent = { ...deps, dropbox: { json: () => new Promise<never>(() => undefined) } } as unknown as RetiredDeps;
    void retiredStep(silent, NOW, COUNTED);
    await Promise.resolve();
    expect(retiredState(kv)).toMatchObject({ due: NOW + RETIRED_RETRY_MS, found: null });
    expect(dropbox.calls).toEqual([]);
  });

  it('is never due in a store that does not know the namespace', () => {
    const { store } = sqliteStore();
    expect(retiredDue({ kv: new MemoryKv(), sql: sqliteSql(store) }, COUNTED)).toBe(Infinity);
  });
});
