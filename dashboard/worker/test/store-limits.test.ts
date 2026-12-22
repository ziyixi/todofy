/** The declared sizes against the measured ones (src/store-limits.ts, generated from each app.toml). */
import { describe, expect, it } from 'vitest';
import { REGISTRY } from '../src/registry.ts';
import { STORE_LIMITS_GB, storesOverLimit } from '../src/store-limits.ts';

const GB = 1e9;
const LIMITS = { 'd1:links-db': 0.1, 'r2:links-backups': 0.1, 'r2:mail-hero-store': 2 };
const LINKS_DB = REGISTRY.resources.find((resource) => resource.id === 'links-db')?.match ?? '';

const bucket = (id: string, size_bytes: number | null) => ({ id, size_bytes, class_a: 0, class_b: 0 });
const database = (id: string, size_bytes: number | null) => ({ id, size_bytes, rows_read: 0, rows_written: 0 });

describe('STORE_LIMITS_GB', () => {
  it('names each app database and bucket of the registry, and nothing else', () => {
    // The two buckets no app.toml owns: the OpenTofu state and the servers' own backups.
    const unowned = ['r2:infra-state', 'r2:vultr-backup'];
    const registered = REGISTRY.resources
      .filter((resource) => resource.kind !== 'do')
      .map((resource) => (resource.kind === 'd1' ? `d1:${resource.id}` : `r2:${resource.match ?? ''}`));
    expect(Object.keys(STORE_LIMITS_GB).sort()).toEqual(registered.filter((key) => !unowned.includes(key)).sort());
  });
});

describe('storesOverLimit', () => {
  it('returns the stores over their limit, the furthest over first', () => {
    const usage = {
      d1: [database(LINKS_DB, 0.3 * GB)],
      r2: [bucket('mail-hero-store', 2.5 * GB), bucket('links-backups', 0.1 * GB)],
    };
    expect(storesOverLimit(usage, REGISTRY, LIMITS)).toEqual([
      { kind: 'd1', id: 'links-db', used_bytes: 0.3 * GB, limit_bytes: 0.1 * GB },
      { kind: 'r2', id: 'mail-hero-store', used_bytes: 2.5 * GB, limit_bytes: 2 * GB },
    ]);
  });

  it('says nothing of a store without a size, without a limit or outside the registry', () => {
    const usage = {
      d1: [database('00000000-0000-0000-0000-000000000000', 9 * GB)],
      r2: [bucket('mail-hero-store', null), bucket('vultr-backup', 9 * GB)],
    };
    expect(storesOverLimit(usage, REGISTRY, LIMITS)).toEqual([]);
    expect(storesOverLimit(undefined, REGISTRY, LIMITS)).toEqual([]);
  });
});
