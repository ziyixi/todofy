import { describe, expect, it } from 'vitest';
import { Severity } from '@ziyixi/proto/ops/v1/ops_pb';
import { Client_Access } from '@ziyixi/proto/storage/ui/v1/client_pb';
import {
  CODE_CLIENT_ID,
  CODE_DRILL_STALE_MS,
  CODE_KEY,
  CODE_NAMESPACE,
  CODE_STALE_MS,
  codeClient,
  codeCommitted,
  codeConfigured,
  codeOps,
  codeState,
} from '../src/code-backup.ts';
import { digest } from '../src/keys.ts';
import { vpsClient } from '../src/vps-backup.ts';

const KEY = 'sto_' + 'c'.repeat(43);
const HOUR = 3_600_000;
const RUN = 'backups/2026-12/2026-12-11T104700Z/manifest.json';
const DRILL = 'drills/2026/2026-12-11T104700Z.json';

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

const batch = (keys: string[]) =>
  JSON.stringify({ objects: keys.map((key) => ({ key, size_bytes: 1, content_hash: 'h' })), content_hash: 'h' });

describe('the code backup key', () => {
  it('is the fixed client of the code namespace, only for its own digest, and never the VPS one', async () => {
    expect(await codeClient(KEY, await digest(KEY))).toMatchObject({
      id: CODE_CLIENT_ID,
      namespace: CODE_NAMESPACE,
      access: Client_Access.APPEND,
      update_keys: '[]',
      revoked: 0,
    });
    expect(await codeClient(KEY, await digest('sto_' + 'o'.repeat(43)))).toBeNull();
    expect(await codeClient(undefined, await digest(KEY))).toBeNull();
    expect(await codeClient('sto_short', await digest('sto_short'))).toBeNull();
    // The VPS client is configured with another key: this one does not reach its namespace.
    expect(await vpsClient('sto_' + 'v'.repeat(43), await digest(KEY))).toBeNull();
  });

  it('admits the key derived from the previous Fleet key beside the current one, and nothing for a cleared slot', async () => {
    const previous = 'sto_' + 'p'.repeat(43);
    expect(await codeClient(KEY, await digest(previous), previous)).toMatchObject({ id: CODE_CLIENT_ID });
    expect(await codeClient(KEY, await digest(KEY), previous)).toMatchObject({ id: CODE_CLIENT_ID });
    expect(await codeClient(undefined, await digest(previous), previous)).toBeNull();
    expect(await codeClient(KEY, await digest(' '), ' ')).toBeNull();
  });
});

describe('a committed code backup', () => {
  it('records a run manifest and a drill marker, and nothing else', () => {
    const { kv, map } = memoryKv();
    codeConfigured(kv, undefined, 1000);
    expect(map.size).toBe(0);
    codeConfigured(kv, KEY, 1000);
    codeConfigured(kv, KEY, 2000);
    expect(codeState(kv)).toEqual({ since: 1000, at: null, drill: null });
    codeCommitted(kv, batch(['backups/2026-12/2026-12-11T104700Z/todofy/full-0000.part']), 3000);
    codeCommitted(kv, batch(['backups/2026-12-11T104700Z/manifest.json', 'drills/x.json']), 3000);
    codeCommitted(kv, null, 3000);
    expect(codeState(kv)).toEqual({ since: 1000, at: null, drill: null });
    codeCommitted(kv, batch([RUN]), 4000);
    expect(map.get(CODE_KEY)).toEqual({ since: 1000, at: 4000, drill: null });
    codeCommitted(kv, batch([DRILL]), 5000);
    expect(map.get(CODE_KEY)).toEqual({ since: 1000, at: 4000, drill: 5000 });
  });
});

describe('the code backup in the status', () => {
  const now = Date.parse('2026-12-11T12:00:00Z');

  it('says nothing without the key', () => {
    expect(codeOps(null, now)).toEqual({ counters: {}, signals: [] });
  });

  it('waits a day and a half for the first backup and eight days for the first drill', () => {
    expect(codeOps({ since: now - CODE_STALE_MS, at: null, drill: null }, now).signals).toEqual([]);
    expect(codeOps({ since: now - CODE_STALE_MS - 1, at: null, drill: null }, now).signals).toEqual([
      { code: 'code_backup_stale', severity: Severity.WARNING, metrics: { has_backup: 0 } },
    ]);
    expect(codeOps({ since: now - CODE_DRILL_STALE_MS - 1, at: now, drill: null }, now).signals).toEqual([
      { code: 'code_drill_stale', severity: Severity.WARNING, metrics: { has_drill: 0 } },
    ]);
  });

  it('counts both ages, and warns once either is stale', () => {
    expect(codeOps({ since: 0, at: now - 5 * HOUR - 1, drill: now - 5 * HOUR }, now)).toEqual({
      counters: { code_backup_age_hours: 5, code_drill_age_hours: 5 },
      signals: [],
    });
    expect(codeOps({ since: 0, at: now - 37 * HOUR, drill: now - 9 * 24 * HOUR }, now)).toEqual({
      counters: { code_backup_age_hours: 37, code_drill_age_hours: 216 },
      signals: [
        { code: 'code_backup_stale', severity: Severity.WARNING, metrics: { has_backup: 1 } },
        { code: 'code_drill_stale', severity: Severity.WARNING, metrics: { has_drill: 1 } },
      ],
    });
  });
});
