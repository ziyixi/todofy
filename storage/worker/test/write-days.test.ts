/**
 * What write-days.ts keeps of each namespace's UTC days: the writes as they come, the failures, the days before the
 * counting (the keys' daily counts, once, and the backup folders a plan listed) and the pruning. Synthetic data only.
 */
import { DatabaseSync } from 'node:sqlite';
import { describe, expect, it } from 'vitest';
import { folders, listedCopies, type ListedFile } from '../src/copy-retention.ts';
import { FIXED_NAMESPACES } from '../src/fixed-clients.ts';
import { DAY_MS, Usage } from '../src/usage.ts';
import { WRITE_DAYS_KEPT, WriteDays } from '../src/write-days.ts';
import { seedNamespaceAndKey, sqliteSql, sqliteStore } from './sqlite.ts';

const NOW = Date.parse('2026-11-03T12:00:00Z');
const WRITER = '00000000-0000-4000-8000-000000000001';
const transaction = (write: () => void): void => {
  write();
};

function fixture() {
  const { store, database } = sqliteStore(new DatabaseSync(':memory:'));
  return { store, database, make: () => new WriteDays(sqliteSql(store), store, FIXED_NAMESPACES) };
}

describe('the writes of each day', () => {
  it('adds each write to its UTC day, counts a failure beside it and skips a write that created nothing', () => {
    const writes = fixture().make();
    expect(writes.firstCounted()).toBeNull();
    writes.wrote('tasks-copies', 3, 300, NOW);
    writes.wrote('tasks-copies', 1, 40, NOW + 1000);
    writes.wrote('tasks-copies', 0, 0, NOW + 2000);
    writes.failed('tasks-copies', NOW + 3000);
    writes.failed('links-copies', NOW + DAY_MS);
    expect(writes.days('2026-11-01')).toEqual([
      { day: '2026-11-03', namespace: 'tasks-copies', objects: 4, bytes: 340, failures: 1, last_time: NOW + 1000 },
      { day: '2026-11-04', namespace: 'links-copies', objects: 0, bytes: 0, failures: 1, last_time: 0 },
    ]);
    expect(writes.days('2026-11-01', 'links-copies').map((row) => row.day)).toEqual(['2026-11-04']);
    expect(writes.days('2026-11-04').map((row) => row.namespace)).toEqual(['links-copies']);
    expect(writes.firstCounted()).toBe('2026-11-03');
  });

  it('keeps a year of days', () => {
    const writes = fixture().make();
    writes.wrote('tasks-copies', 1, 1, NOW - (WRITE_DAYS_KEPT + 1) * DAY_MS);
    writes.wrote('tasks-copies', 1, 1, NOW - WRITE_DAYS_KEPT * DAY_MS);
    writes.wrote('tasks-copies', 1, 1, NOW);
    expect(writes.days('2000-01-01').map((row) => row.day)).toEqual(['2025-11-03', '2026-11-03']);
  });
});

describe('the days before the counting', () => {
  it("takes the keys' daily writes once, a fixed backup key's too, and leaves reads and unknown keys out", () => {
    const { store, make } = fixture();
    seedNamespaceAndKey({ id: WRITER, namespace: 'exports' }, store);
    const usage = new Usage();
    usage.succeeded(WRITER, 'put', { objects: 1, uploadBytes: 10 }, NOW);
    usage.succeeded(WRITER, 'get', { downloadBytes: 99 }, NOW);
    usage.succeeded('vps-backup', 'batch_create', { objects: 5, uploadBytes: 500 }, NOW);
    usage.succeeded('no-longer-known', 'put', { objects: 1, uploadBytes: 1 }, NOW);
    usage.failed(WRITER, 'put', new Error('synthetic'), NOW);
    usage.flush(store, transaction, NOW);

    const writes = make();
    const kept = [
      { day: '2026-11-03', namespace: 'exports', objects: 1, bytes: 10, failures: 1, last_time: 0 },
      { day: '2026-11-03', namespace: 'vps-copies', objects: 5, bytes: 500, failures: 0, last_time: 0 },
    ];
    expect(writes.days('2026-11-01')).toEqual(kept);
    expect(writes.firstCounted()).toBeNull();
    // Another start of the object finds the table and adds nothing twice.
    expect(make().days('2026-11-01')).toEqual(kept);
  });

  it('fills in the days of the backup folders a plan listed, never below what was counted', () => {
    const writes = fixture().make();
    const file = (key: string, size: number, modified: string): ListedFile => ({
      key,
      revision: 'rev',
      size_bytes: size,
      content_hash: 'hash',
      modified_at: Date.parse(modified),
    });
    const listed = listedCopies(
      folders([
        file('backups/2026-11-01T040500Z/part-1.gz', 100, '2026-11-01T04:06:00Z'),
        file('backups/2026-11-01T040500Z/manifest.json', 1, '2026-11-01T04:07:00Z'),
        file('backups/2026-11-01T160500Z/manifest.json', 9, '2026-11-01T16:07:00Z'),
        // An unfinished backup has no manifest, so its day has no copy.
        file('backups/2026-11-02T040500Z/part-1.gz', 100, '2026-11-02T04:06:00Z'),
        file('backups/2026-11-03T040500Z/manifest.json', 2, '2026-11-03T04:07:00Z'),
      ]),
    );
    expect(listed).toHaveLength(3);
    writes.wrote('tasks-copies', 7, 700, NOW);
    writes.listed('tasks-copies', listed);
    writes.listed('tasks-copies', listed);
    expect(writes.days('2026-11-01')).toEqual([
      {
        day: '2026-11-01',
        namespace: 'tasks-copies',
        objects: 3,
        bytes: 110,
        failures: 0,
        last_time: Date.parse('2026-11-01T16:07:00Z'),
      },
      { day: '2026-11-03', namespace: 'tasks-copies', objects: 7, bytes: 700, failures: 0, last_time: NOW },
    ]);
    expect(writes.firstCounted()).toBe('2026-11-03');
  });
});
