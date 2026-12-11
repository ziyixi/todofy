/**
 * Manifest cleanup (src/cleanup.ts) through the real Worker in workerd: the owning app publishes its manifest with its
 * own key, the owner switches cleanup on in the console, and Home's Ops calls run cleanup_by_manifest and restore_trash
 * from the Alarm. Both are refused unless they come from Home's own page (`owner_home`), while cleanup is off, for a
 * target that is not one, for a manifest used before and while another batch runs; a root that moved on fails a run
 * with nothing moved; a run waits for a running object scan. The grace period and the purge are in
 * test/cleanup.test.ts (their clock is two weeks). Fake Dropbox only.
 */
import { OpRunSchema } from '@ziyixi/proto/ops/catalog/v1/op_catalog_pb';
import type * as catalog from '@ziyixi/proto/ops/catalog/v1/op_catalog_wire';
import { fromWire } from '@ziyixi/proto/wire-json';
import { afterEach, expect, it } from 'vitest';
import { OPERATION_TABLE } from '../../src/op-runs.ts';
import { HASH, harness } from './harness.ts';

let current: Awaited<ReturnType<typeof harness>> | undefined;
afterEach(async () => {
  await current?.dispose();
  current = undefined;
});

const day = new Date().toISOString().slice(0, 10);
const ID = 'manifest-' + day;
const bytes = (text: string) => new TextEncoder().encode(text);

async function op(runId: string, op: string, via: string, target: string | null): Promise<catalog.OpRun> {
  const answer = await current?.ops('runOp', {
    run_id: `op-${day}-${runId}`,
    op,
    target,
    until: null,
    reason: 'owner_decision',
    via,
  });
  if (answer === undefined || !('ok' in answer)) throw new Error('rejected: ' + JSON.stringify(answer));
  fromWire(OpRunSchema, answer.ok as never, { strict: true });
  return answer.ok as catalog.OpRun;
}

async function ended(run: catalog.OpRun): Promise<catalog.OpRun> {
  let value = run;
  for (let attempt = 0; attempt < 100 && (value.state === 'running' || value.state === 'queued'); attempt++) {
    await new Promise((resolve) => setTimeout(resolve, 100));
    const answer = await current?.ops('getOpRun', value.run_id);
    if (answer === undefined || !('ok' in answer)) throw new Error('rejected');
    value = answer.ok as catalog.OpRun;
  }
  return value;
}

it('moves a published manifest into the trash for Home, refuses every other way, and restores it', async () => {
  current = await harness();
  await current.connect();
  const quant = await current.client('quant');
  const put = async (key: string, text: string, condition: Record<string, string> = { 'if-none-match': '*' }) => {
    const response = await current?.machine('content?key=' + key, quant.api_key, {
      method: 'PUT',
      body: bytes(text),
      headers: { 'content-length': String(bytes(text).byteLength), ...condition },
    });
    expect(response?.status, key).toBe(200);
    return (await response?.json<{ revision: string }>()) ?? { revision: '' };
  };
  const head = await put('control/head.json', '{"packs":["kept"]}');
  await put('packs/kept.bin', 'kept');
  const entries = [];
  for (const index of [0, 1, 2]) {
    const text = 'pack-' + String(index);
    const written = await put(`packs/old-${String(index)}.bin`, text);
    entries.push({
      key: `packs/old-${String(index)}.bin`,
      revision: written.revision,
      size_bytes: text.length,
      content_hash: HASH(bytes(text)),
    });
  }
  const manifest = {
    format: 'storage-cleanup-v1',
    manifest_id: ID,
    namespace: 'quant',
    created_at: new Date().toISOString().replace(/\.\d{3}Z$/, 'Z'),
    roots: [{ namespace: 'quant', key: 'control/head.json', revision: head.revision }],
    entries,
  };
  await put(`.storage-cleanup/${ID}.json`, JSON.stringify(manifest));
  const target = 'quant:' + ID;

  // Only Home's own page may ask (the callers OPERATION_TABLE, and so app.toml, declares), only while the owner lets this
  // namespace clean up, only for a target that is one.
  const others = (['home', 'agent', 'owner_mcp', 'owner_home'] as const).filter(
    (via) => !(OPERATION_TABLE.cleanup_by_manifest.via as readonly string[]).includes(via),
  );
  expect([others, OPERATION_TABLE.restore_trash.via]).toEqual([['home', 'agent', 'owner_mcp'], ['owner_home']]);
  for (const via of others)
    expect(await op('0000000' + String(via.length), 'cleanup_by_manifest', via, target)).toMatchObject({
      state: 'refused',
      code: 'owner_home_only',
    });
  expect(await op('00000010', 'cleanup_by_manifest', 'owner_home', target)).toMatchObject({
    state: 'refused',
    code: 'cleanup_disabled',
  });
  const enabled = await current.owner('namespaces/quant?update_mask=cleanup_enabled', 'PATCH', {
    name: 'namespaces/quant',
    tier: 'a',
    cleanup_enabled: true,
  });
  expect(enabled.status).toBe(200);
  // The mask names only cleanup_enabled: the tier every update body carries is ignored.
  expect(await enabled.json()).toMatchObject({ tier: 'b', cleanup_enabled: true });
  expect(await op('00000011', 'cleanup_by_manifest', 'owner_home', 'quant')).toMatchObject({
    state: 'refused',
    code: 'invalid_argument',
  });
  expect(await op('00000012', 'cleanup_by_manifest', 'owner_home', null)).toMatchObject({
    state: 'refused',
    code: 'invalid_argument',
  });
  expect(await op('00000013', 'restore_trash', 'owner_home', target)).toMatchObject({
    state: 'refused',
    code: 'batch_not_found',
  });

  const run = await op('00000014', 'cleanup_by_manifest', 'owner_home', target);
  expect(run).toMatchObject({ state: 'running' });
  const done = await ended(run);
  expect(done).toMatchObject({ state: 'succeeded', code: null, counters: { entries: 3, bytes: 18, moved: 3 } });
  for (const entry of entries) {
    expect(current.provider.files.has('/namespaces/quant/' + entry.key)).toBe(false);
    expect(current.provider.files.has(`/namespaces/quant/.storage-trash/${ID}/${entry.key}`)).toBe(true);
  }
  expect(current.provider.files.has('/namespaces/quant/control/head.json')).toBe(true);
  expect(current.provider.files.has('/namespaces/quant/packs/kept.bin')).toBe(true);
  // The console shows the batch and when it is purged; nothing was deleted.
  const overview = await (
    await current.owner('overview')
  ).json<{ cleanup_batches: { manifest_id: string; state: string; entry_count: number; purge_time?: string }[] }>();
  expect(overview.cleanup_batches).toEqual([
    expect.objectContaining({ manifest_id: ID, state: 'trashed', entry_count: 3 }),
  ]);
  expect(Date.parse(overview.cleanup_batches[0]?.purge_time ?? '') - Date.now()).toBeGreaterThan(13 * 86_400_000);
  expect(current.provider.calls.filter((call) => call.path === '/2/files/delete_v2')).toEqual([]);
  expect(await op('00000015', 'cleanup_by_manifest', 'owner_home', target)).toMatchObject({
    state: 'refused',
    code: 'manifest_reused',
  });

  // restore_trash is Home's only as well.
  expect(await op('00000016', 'restore_trash', 'agent', target)).toMatchObject({
    state: 'refused',
    code: 'owner_home_only',
  });
  const restored = await ended(await op('00000017', 'restore_trash', 'owner_home', target));
  expect(restored).toMatchObject({ state: 'succeeded', counters: { restored: 3, held: 0 } });
  for (const entry of entries)
    expect(current.provider.files.get('/namespaces/quant/' + entry.key)?.revision).toBe(entry.revision);
  expect(await op('00000018', 'restore_trash', 'owner_home', target)).toMatchObject({
    state: 'refused',
    code: 'not_in_trash',
  });

  // A second manifest whose root moved on since its mark fails with nothing moved.
  const second = 'manifest-' + day + '-b';
  await put(`.storage-cleanup/${second}.json`, JSON.stringify({ ...manifest, manifest_id: second }));
  await put('control/head.json', '{"packs":["kept","old-0"]}', { 'if-match': head.revision });
  const refused = await ended(await op('00000019', 'cleanup_by_manifest', 'owner_home', 'quant:' + second));
  expect(refused).toMatchObject({ state: 'failed', code: 'root_changed', counters: { moved: 0 } });
  for (const entry of entries) expect(current.provider.files.has('/namespaces/quant/' + entry.key)).toBe(true);
  // Switched off again, no cleanup runs.
  expect(
    (
      await current.owner('namespaces/quant?update_mask=cleanup_enabled', 'PATCH', {
        name: 'namespaces/quant',
        tier: 'b',
        cleanup_enabled: false,
      })
    ).status,
  ).toBe(200);
  expect(await op('00000020', 'cleanup_by_manifest', 'owner_home', 'quant:manifest-' + day + '-c')).toMatchObject({
    state: 'refused',
    code: 'cleanup_disabled',
  });
}, 120_000);

it('waits for a running object scan before any step, so a move or a purge never races its listing', async () => {
  current = await harness();
  await current.connect();
  const quant = await current.client('quant');
  const put = async (key: string, text: string) => {
    const response = await current?.machine('content?key=' + key, quant.api_key, {
      method: 'PUT',
      body: bytes(text),
      headers: { 'content-length': String(bytes(text).byteLength), 'if-none-match': '*' },
    });
    expect(response?.status, key).toBe(200);
    return (await response?.json<{ revision: string }>()) ?? { revision: '' };
  };
  const head = await put('control/head.json', '{"packs":[]}');
  const pack = await put('packs/old-0.bin', 'pack-0');
  await put(
    `.storage-cleanup/${ID}.json`,
    JSON.stringify({
      format: 'storage-cleanup-v1',
      manifest_id: ID,
      namespace: 'quant',
      created_at: new Date().toISOString().replace(/\.\d{3}Z$/, 'Z'),
      roots: [{ namespace: 'quant', key: 'control/head.json', revision: head.revision }],
      entries: [
        { key: 'packs/old-0.bin', revision: pack.revision, size_bytes: 6, content_hash: HASH(bytes('pack-0')) },
      ],
    }),
  );
  expect(
    (
      await current.owner('namespaces/quant?update_mask=cleanup_enabled', 'PATCH', {
        name: 'namespaces/quant',
        tier: 'b',
        cleanup_enabled: true,
      })
    ).status,
  ).toBe(200);
  // A scan of many small pages, which takes several Alarm invocations (40 pages each, a second apart).
  const provider = current.provider;
  provider.listPages = Array.from({ length: 125 }, (_, index) => ({
    entries: [
      {
        '.tag': 'file',
        ...provider.metadata(`/namespaces/quant/scanned/${String(index)}.bin`, {
          bytes: new Uint8Array(1),
          revision: 'rs' + String(index),
        }),
      },
    ],
    has_more: index < 124,
    cursor: 'synthetic-scan-' + String(index),
  }));
  const cleanupCalls = () =>
    provider.calls.filter((call) =>
      ['/2/files/download', '/2/files/get_metadata', '/2/files/move_v2'].includes(call.path),
    ).length;
  const before = cleanupCalls();
  expect((await current.owner('objectScan:start', 'POST', {})).status).toBe(200);
  const run = await op('00000021', 'cleanup_by_manifest', 'owner_home', 'quant:' + ID);
  expect(run).toMatchObject({ state: 'running' });
  let scanning = 0;
  for (let attempt = 0; attempt < 150; attempt++) {
    // The calls counted before the scan reads as running were all made while it ran: the cleanup made none, not even
    // the read of its manifest.
    const calls = cleanupCalls();
    const overview = await (await current.owner('overview')).json<{ object_scan?: { state: string } }>();
    if (overview.object_scan?.state !== 'running') break;
    scanning++;
    expect(calls).toBe(before);
    await new Promise((resolve) => setTimeout(resolve, 100));
  }
  expect(scanning).toBeGreaterThan(0);
  expect(await ended(run)).toMatchObject({ state: 'succeeded', counters: { entries: 1, moved: 1 } });
  expect(provider.files.has(`/namespaces/quant/.storage-trash/${ID}/packs/old-0.bin`)).toBe(true);
}, 120_000);
