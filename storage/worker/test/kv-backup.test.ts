import { describe, expect, it } from 'vitest';
import { Severity } from '@ziyixi/proto/ops/v1/ops_pb';
import { Client_Access } from '@ziyixi/proto/storage/ui/v1/client_pb';
import { digest } from '../src/keys.ts';
import {
  KV_CLIENT_ID,
  KV_KEY,
  KV_MANIFEST_FORMAT,
  KV_NAMESPACE,
  KV_STALE_MS,
  kvCleanupCommitted,
  kvClient,
  kvCommitted,
  kvConfigured,
  kvManifestCommitted,
  kvOps,
  kvState,
  parseKvManifest,
  type KvBackupState,
} from '../src/kv-backup.ts';

const KEY = 'sto_' + 'k'.repeat(43);
const OTHER = 'sto_' + 'p'.repeat(43);
const HOUR = 3_600_000;
const HASH_A = 'a'.repeat(64);
const HASH_B = 'b'.repeat(64);

function memoryKv() {
  const map = new Map<string, unknown>();
  const kv = {
    get: (key: string): unknown => map.get(key),
    put: (key: string, value: unknown): void => {
      map.set(key, structuredClone(value));
    },
  };
  return { map, kv: kv as unknown as Pick<DurableObjectStorage['kv'], 'get' | 'put'> };
}

describe('the KV backup key', () => {
  it('is the fixed create-only client of kv-copies, accepting current and previous derived keys', async () => {
    const client = await kvClient(KEY, await digest(KEY));
    expect(client).toMatchObject({
      id: KV_CLIENT_ID,
      namespace: KV_NAMESPACE,
      access: Client_Access.APPEND,
      update_keys: '[]',
      revoked: 0,
    });
    expect(await kvClient(KEY, await digest(OTHER))).toBeNull();
    expect(await kvClient(KEY, await digest(OTHER), OTHER)).toMatchObject({ id: KV_CLIENT_ID });
    expect(await kvClient(undefined, await digest(OTHER), OTHER)).toBeNull();
    expect(await kvClient('sto_short', await digest('sto_short'))).toBeNull();
  });
});

describe('committed KV backup manifests and parsing', () => {
  it('recognizes base and delta manifest paths in x-storage-batch only', () => {
    const batch = (keys: string[]) =>
      JSON.stringify({ objects: keys.map((key) => ({ key, size_bytes: 1, content_hash: 'h' })), content_hash: 'h' });
    expect(kvManifestCommitted(batch(['manifests/2026-12-12T040000Z-base.json']))).toBe('base');
    expect(kvManifestCommitted(batch(['manifests/2026-12-12T050000Z-delta.json']))).toBe('delta');
    expect(kvManifestCommitted(batch([`objects/${HASH_A}`]))).toBeNull();
    expect(kvManifestCommitted(batch(['manifests/invalid.json']))).toBeNull();
    expect(kvManifestCommitted(null)).toBeNull();
    expect(kvManifestCommitted('{')).toBeNull();
    expect(kvCleanupCommitted(batch(['.storage-cleanup/kv-rolling-20261213t113500z.json']))).toBe(
      'kv-rolling-20261213t113500z',
    );
    expect(kvCleanupCommitted(batch(['.storage-cleanup/UPPER.json']))).toBeNull();
    expect(kvCleanupCommitted(batch(['manifests/2026-12-12T040000Z-base.json']))).toBeNull();
    expect(kvCleanupCommitted(null)).toBeNull();
  });

  it('parses valid kv-backup-v1 base and delta manifests and rejects malformed ones', () => {
    const base = parseKvManifest({
      format: KV_MANIFEST_FORMAT,
      kind: 'base',
      created_at: '2026-12-12T04:00:00Z',
      objects: [{ key: `objects/${HASH_A}`, sha256: HASH_A, bytes: 12 }],
    });
    expect(base).toMatchObject({
      kind: 'base',
      base_manifest: null,
      objects: [{ key: `objects/${HASH_A}`, bytes: 12 }],
    });
    const delta = parseKvManifest({
      format: KV_MANIFEST_FORMAT,
      kind: 'delta',
      created_at: '2026-12-12T05:00:00Z',
      base_manifest: 'manifests/2026-12-12T040000Z-base.json',
      objects: [{ key: `objects/${HASH_B}`, sha256: HASH_B, bytes: 20 }],
    });
    expect(delta).toMatchObject({ kind: 'delta', base_manifest: 'manifests/2026-12-12T040000Z-base.json' });
    // Mismatched key vs sha256 or bad format is rejected.
    expect(
      parseKvManifest({
        format: KV_MANIFEST_FORMAT,
        kind: 'base',
        created_at: '2026-12-12T04:00:00Z',
        objects: [{ key: `objects/${HASH_A}`, sha256: HASH_B, bytes: 12 }],
      }),
    ).toBeNull();
    expect(parseKvManifest({ format: 'wrong', kind: 'base', created_at: 'x', objects: [] })).toBeNull();
  });

  it('tracks configured time, commit time, and staleness signals', () => {
    const { kv, map } = memoryKv();
    const now = Date.parse('2026-12-12T12:00:00Z');
    kvConfigured(kv, KEY, now - KV_STALE_MS - HOUR);
    kvConfigured(kv, KEY, now);
    expect(kvState(kv)).toEqual({ since: now - KV_STALE_MS - HOUR, at: null });
    expect(kvOps(kvState(kv), now).signals).toEqual([
      { code: 'kv_backup_stale', severity: Severity.WARNING, metrics: { has_backup: 0 } },
    ]);
    kvCommitted(kv, now - 2 * HOUR);
    expect(map.get(KV_KEY)).toEqual({ since: now - KV_STALE_MS - HOUR, at: now - 2 * HOUR });
    expect(kvOps(kvState(kv), now)).toEqual({ counters: { kv_backup_age_hours: 2 }, signals: [] });
    const stale: KvBackupState = { since: now - 100 * HOUR, at: now - KV_STALE_MS - HOUR };
    expect(kvOps(stale, now)).toEqual({
      counters: { kv_backup_age_hours: 37 },
      signals: [{ code: 'kv_backup_stale', severity: Severity.WARNING, metrics: { has_backup: 1 } }],
    });
  });
});
