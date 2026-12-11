import { describe, expect, it } from 'vitest';
import { Severity } from '@ziyixi/proto/ops/v1/ops_pb';
import { Client_Access } from '@ziyixi/proto/storage/ui/v1/client_pb';
import { digest } from '../src/keys.ts';
import {
  manifestCommitted,
  VPS_CLIENT_ID,
  VPS_KEY,
  VPS_NAMESPACE,
  VPS_STALE_MS,
  vpsAllowed,
  vpsClient,
  vpsCommitted,
  vpsConfigured,
  vpsOps,
  vpsState,
  type VpsBackupState,
} from '../src/vps-backup.ts';

const KEY = 'sto_' + 'k'.repeat(43);
const OTHER = 'sto_' + 'o'.repeat(43);
const HOUR = 3_600_000;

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

describe('the VPS backup key', () => {
  it('is the fixed create-only client of the VPS namespace, and only for its own digest', async () => {
    const client = await vpsClient(KEY, await digest(KEY));
    expect(client).toMatchObject({
      id: VPS_CLIENT_ID,
      namespace: VPS_NAMESPACE,
      access: Client_Access.APPEND,
      update_keys: '[]',
      revoked: 0,
    });
    expect(await vpsClient(KEY, await digest(OTHER))).toBeNull();
    expect(await vpsClient(undefined, await digest(KEY))).toBeNull();
    // A configured value that is not a key shape admits nothing, not even its own digest.
    expect(await vpsClient('sto_short', await digest('sto_short'))).toBeNull();
  });

  it('admits the previous key beside the current one while its slot holds one, and nothing for a cleared slot', async () => {
    expect(await vpsClient(KEY, await digest(OTHER), OTHER)).toMatchObject({ id: VPS_CLIENT_ID });
    expect(await vpsClient(KEY, await digest(KEY), OTHER)).toMatchObject({ id: VPS_CLIENT_ID });
    // Never without a configured current key.
    expect(await vpsClient(undefined, await digest(OTHER), OTHER)).toBeNull();
    expect(await vpsClient(KEY, await digest(OTHER), ' ')).toBeNull();
    expect(await vpsClient(KEY, await digest(' '), ' ')).toBeNull();
    expect(await vpsClient(KEY, await digest('sto_short'), 'sto_short')).toBeNull();
  });

  it('creates, stats, lists and reads, and never replaces', () => {
    expect(['batch_create', 'stat', 'list', 'get'].every((operation) => vpsAllowed(operation as never))).toBe(true);
    expect(['head', 'put'].some((operation) => vpsAllowed(operation as never))).toBe(false);
  });
});

describe('a committed VPS backup', () => {
  it('is a batch that names a backup manifest', () => {
    const batch = (keys: string[]) =>
      JSON.stringify({ objects: keys.map((key) => ({ key, size_bytes: 1, content_hash: 'h' })), content_hash: 'h' });
    expect(manifestCommitted(batch(['backups/2026-12-09T104000Z/manifest.json']))).toBe(true);
    expect(manifestCommitted(batch(['backups/2026-12-09T104000Z/newsletter/runs/00001.ndjson.gz']))).toBe(false);
    expect(manifestCommitted(batch(['backups/2026-12-09T104000Z/x/manifest.json', 'manifest.json']))).toBe(false);
    expect(manifestCommitted(null)).toBe(false);
    expect(manifestCommitted('{')).toBe(false);
    expect(manifestCommitted('{"objects":"backups/2026-12-09T104000Z/manifest.json"}')).toBe(false);
  });

  it('starts the stale clock once, and records each commit', () => {
    const { kv, map } = memoryKv();
    vpsConfigured(kv, undefined, 1000);
    expect(map.size).toBe(0);
    vpsConfigured(kv, KEY, 1000);
    vpsConfigured(kv, KEY, 2000);
    expect(vpsState(kv)).toEqual({ since: 1000, at: null });
    vpsCommitted(kv, 5000);
    expect(map.get(VPS_KEY)).toEqual({ since: 1000, at: 5000 });
  });
});

describe('the VPS backup in the status', () => {
  const now = Date.parse('2026-12-10T12:00:00Z');

  it('says nothing without the key', () => {
    expect(vpsOps(null, now)).toEqual({ counters: {}, signals: [] });
  });

  it('waits a day and a half for the first backup, then warns', () => {
    const fresh: VpsBackupState = { since: now - VPS_STALE_MS, at: null };
    expect(vpsOps(fresh, now)).toEqual({ counters: {}, signals: [] });
    expect(vpsOps({ since: now - VPS_STALE_MS - 1, at: null }, now).signals).toEqual([
      { code: 'vps_backup_stale', severity: Severity.WARNING, metrics: { has_backup: 0 } },
    ]);
  });

  it('counts the newest backup age, and warns once it is stale', () => {
    expect(vpsOps({ since: 0, at: now - 5 * HOUR - 1 }, now)).toEqual({
      counters: { vps_backup_age_hours: 5 },
      signals: [],
    });
    expect(vpsOps({ since: 0, at: now - 37 * HOUR }, now)).toEqual({
      counters: { vps_backup_age_hours: 37 },
      signals: [{ code: 'vps_backup_stale', severity: Severity.WARNING, metrics: { has_backup: 1 } }],
    });
  });
});
