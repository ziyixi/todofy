/**
 * Manifest cleanup (src/cleanup.ts) through the real Worker in workerd: an app whose copy is under rolling retention
 * publishes its manifest and starts it through BackupObjects `retire`, the Alarm moves its entries into the trash, and
 * Home's Ops call restore_trash moves them back: refused unless it comes from Home's own page (`owner_home`), for a target
 * that is not one and for a batch that is not in the trash. A root that moved on fails a batch with nothing moved; a
 * batch waits for a running object scan. An application key's own plan runs only where the owner switched cleanup on. The
 * grace period and the purge are in test/cleanup.test.ts (their clock is two
 * weeks). Fake Dropbox only.
 */
import { OpRunSchema } from '@ziyixi/proto/ops/catalog/v1/op_catalog_pb';
import { createHash } from 'node:crypto';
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
const NS = 'mail-hero-copies';
const ROOT = '/namespaces/' + NS + '/';
const ID = 'retention-' + day.replaceAll('-', '') + 't000000z';
/** Mail Hero retires its own copy: allowed to, with its namespace under rolling retention. */
const OPTIONS = { callers: '{"home":"home-copies","mail-hero":"mail-hero-copies"}', retention: '["mail-hero-copies"]' };
const bytes = (text: string) => new TextEncoder().encode(text);

interface Written {
  readonly key: string;
  readonly revision: string;
  readonly size_bytes: number;
  readonly content_hash: string;
}
interface Batch {
  readonly manifest_id: string;
  readonly state: string;
  readonly entry_count: number;
  readonly moved_count?: number;
  readonly purge_time?: string;
  readonly failure_reason?: string;
}

async function create(key: string, text: string): Promise<Written> {
  const body = bytes(text);
  const answer = await current?.backupObjects('retiring', 'create', [key, body.byteLength, HASH(body)], body);
  if (answer === undefined || !('ok' in answer)) throw new Error('rejected: ' + JSON.stringify(answer));
  return answer.ok as Written;
}

/** Publishes a manifest of `entries` rooted at `root` under `id`, as Mail Hero does before `retire`. */
async function publish(id: string, root: Written, entries: readonly Written[]): Promise<void> {
  const manifest = {
    format: 'storage-cleanup-v1',
    manifest_id: id,
    namespace: NS,
    created_at: new Date().toISOString().replace(/\.\d{3}Z$/, 'Z'),
    roots: [{ namespace: NS, key: root.key, revision: root.revision }],
    entries,
  };
  await create(`.storage-cleanup/${id}.json`, JSON.stringify(manifest));
}

async function batch(id: string): Promise<Batch | undefined> {
  const overview = await (await current?.owner('overview'))?.json<{ cleanup_batches?: Batch[] }>();
  return overview?.cleanup_batches?.find((row) => row.manifest_id === id);
}

/** The batch once it reached one of `states`. */
async function settled(id: string, states: readonly string[]): Promise<Batch | undefined> {
  let found = await batch(id);
  for (let attempt = 0; attempt < 150 && !states.includes(found?.state ?? ''); attempt++) {
    await new Promise((resolve) => setTimeout(resolve, 100));
    found = await batch(id);
  }
  return found;
}

async function op(runId: string, via: string, target: string | null): Promise<catalog.OpRun> {
  const answer = await current?.ops('runOp', {
    run_id: `op-${day}-${runId}`,
    op: 'restore_trash',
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

it('exposes the native drill pin only through its binding and refuses a cleanup omitting it', async () => {
  const app = await harness(false, { ...OPTIONS, callers: '{"mail-hero":"mail-hero-copies"}', drills: true });
  current = app;
  app.provider.childrenOnly = true;
  const prefix = 'snapshots-v2/' + day + '/00000000-0000-4000-8000-000000000001/';
  const part = bytes('synthetic');
  const manifest = {
    version: 2,
    format: 'mailhero.native-backup.v2',
    created_at: new Date().toISOString(),
    files: [
      {
        path: 'control.json',
        kind: 'control',
        bytes: part.length,
        sha256: createHash('sha256').update(part).digest('hex'),
      },
    ],
  };
  app.provider.files.set(ROOT + prefix + 'control.json', { bytes: part, revision: 'r1' });
  app.provider.files.set(ROOT + prefix + 'manifest.json', { bytes: bytes(JSON.stringify(manifest)), revision: 'r2' });
  await app.connect();
  await expect
    .poll(() => app.backupObjects('retiring', 'provenBackup', []), { timeout: 15000 })
    .toEqual({ ok: prefix });
  await app.restart();
  expect(await app.backupObjects('retiring', 'provenBackup', [])).toEqual({ ok: prefix });
  expect(await app.backupObjects('other', 'provenBackup', [])).toEqual({ error: 'CALLER_NOT_ALLOWED' });
  const kept = await create('new/manifest.json', 'new');
  const old = await create('old/part.bin', 'old');
  await publish(ID, kept, [old]);
  expect(await app.backupObjects('retiring', 'retire', [ID])).toEqual({ ok: { manifest_id: ID } });
  expect(await settled(ID, ['failed'])).toMatchObject({ failure_reason: 'proven_root_missing' });
  expect(app.provider.files.has(ROOT + old.key)).toBe(true);
}, 120_000);

it('moves a retired manifest into the trash, restores it only for Home, and fails one whose root moved on', async () => {
  current = await harness(false, OPTIONS);
  await current.connect();
  const head = await create('snapshots/new/manifest.json', '{"kept":true}');
  const entries = [];
  for (const index of [0, 1, 2])
    entries.push(await create(`snapshots/old/part-${String(index)}.bin`, 'part ' + String(index)));
  await publish(ID, head, entries);
  const target = NS + ':' + ID;
  // The mask names only cleanup_enabled, so a tier sent with it changes nothing.
  const switched = await current.owner(`namespaces/${NS}?update_mask=cleanup_enabled`, 'PATCH', {
    name: 'namespaces/' + NS,
    tier: 'b',
    cleanup_enabled: false,
  });
  expect(switched.status).toBe(200);
  expect(await switched.json()).toMatchObject({ tier: 'a' });
  expect(await op('00000001', 'owner_home', target)).toMatchObject({ state: 'refused', code: 'batch_not_found' });

  // Its own app starts the batch; the Alarm checks the manifest and moves its entries into the trash.
  expect(await current.backupObjects('retiring', 'retire', [ID])).toEqual({ ok: { manifest_id: ID } });
  const trashed = await settled(ID, ['trashed', 'failed']);
  expect(trashed).toMatchObject({ state: 'trashed', entry_count: 3, moved_count: 3 });
  expect(Date.parse(trashed?.purge_time ?? '') - Date.now()).toBeGreaterThan(13 * 86_400_000);
  for (const entry of entries) {
    expect(current.provider.files.has(ROOT + entry.key)).toBe(false);
    expect(current.provider.files.has(`${ROOT}.storage-trash/${ID}/${entry.key}`)).toBe(true);
  }
  expect(current.provider.files.has(ROOT + head.key)).toBe(true);
  expect(current.provider.calls.filter((call) => call.path === '/2/files/delete_v2')).toEqual([]);
  expect(await current.backupObjects('retiring', 'retire', [ID])).toEqual({ error: 'MANIFEST_REUSED' });

  // restore_trash is Home's own page's only (the callers OPERATION_TABLE, and so app.toml, declares), for a target that
  // is one.
  const others = (['home', 'agent', 'owner_mcp', 'owner_home'] as const).filter(
    (via) => !(OPERATION_TABLE.restore_trash.via as readonly string[]).includes(via),
  );
  expect(others).toEqual(['home', 'agent', 'owner_mcp']);
  for (const via of others)
    expect(await op('0000001' + String(via.length), via, target)).toMatchObject({
      state: 'refused',
      code: 'owner_home_only',
    });
  expect(await op('00000020', 'owner_home', NS)).toMatchObject({ state: 'refused', code: 'invalid_argument' });
  expect(await op('00000021', 'owner_home', null)).toMatchObject({ state: 'refused', code: 'invalid_argument' });
  const restored = await ended(await op('00000022', 'owner_home', target));
  expect(restored).toMatchObject({ state: 'succeeded', counters: { restored: 3, held: 0 } });
  for (const entry of entries) expect(current.provider.files.get(ROOT + entry.key)?.revision).toBe(entry.revision);
  expect(await op('00000023', 'owner_home', target)).toMatchObject({ state: 'refused', code: 'not_in_trash' });

  // The restore switched the namespace's cleanup off: the app's next plan would retire the same files again, so none
  // starts until the owner switches it on in the console.
  const next = ID.replace('t000000z', 't000002z');
  await publish(next, head, entries);
  expect(await current.backupObjects('retiring', 'retire', [next])).toEqual({ error: 'CLEANUP_PAUSED' });
  for (const entry of entries) expect(current.provider.files.has(ROOT + entry.key)).toBe(true);
  const on = { name: 'namespaces/' + NS, cleanup_enabled: true };
  expect((await current.owner(`namespaces/${NS}?update_mask=cleanup_enabled`, 'PATCH', on)).status).toBe(200);

  // A second manifest whose root moved on since its plan fails with nothing moved.
  const second = ID.replace('t000000z', 't000001z');
  await publish(second, head, entries);
  const root = current.provider.files.get(ROOT + head.key);
  if (root === undefined) throw new Error('root missing');
  current.provider.files.set(ROOT + head.key, { ...root, revision: 'movedon1' });
  expect(await current.backupObjects('retiring', 'retire', [second])).toEqual({ ok: { manifest_id: second } });
  expect(await settled(second, ['trashed', 'failed'])).toMatchObject({
    state: 'failed',
    failure_reason: 'root_changed',
  });
  for (const entry of entries) expect(current.provider.files.has(ROOT + entry.key)).toBe(true);
}, 120_000);

it('runs the plan an application key creates only where the owner switched cleanup on, and only in its folder', async () => {
  const app = await harness(false, OPTIONS);
  current = app;
  await app.connect();
  const put = async (apiKey: string, key: string, text: string): Promise<Written> => {
    const body = bytes(text);
    const answer = await app.machine('content?key=' + encodeURIComponent(key), apiKey, {
      method: 'PUT',
      body,
      headers: {
        'content-length': String(body.byteLength),
        'content-type': 'application/octet-stream',
        'if-none-match': '*',
        'x-storage-content-hash': HASH(body),
      },
    });
    expect(answer.status).toBe(200);
    return answer.json<Written>();
  };
  const plan = async (apiKey: string, namespace: string, id: string, root: Written, entries: readonly Written[]) => {
    const roots = [{ namespace, key: root.key, revision: root.revision }];
    const created_at = new Date().toISOString().replace(/\.\d{3}Z$/, 'Z');
    const manifest = { format: 'storage-cleanup-v1', manifest_id: id, namespace, created_at, roots, entries };
    await put(apiKey, `.storage-cleanup/${id}.json`, JSON.stringify(manifest));
  };
  const switchOn = async (namespace: string) => {
    const answer = await app.owner(`namespaces/${namespace}?update_mask=cleanup_enabled`, 'PATCH', {
      name: 'namespaces/' + namespace,
      cleanup_enabled: true,
    });
    expect(answer.status).toBe(200);
  };
  const { api_key: key } = await app.client('sample');
  const latest = await put(key, 'copies/current/latest.json', '{"kept":true}');
  const old = await put(key, 'copies/current/objects/old', 'superseded');
  const original = await put(key, 'originals/one', 'never retired');

  // Off by default: the plan is one more object, and nothing starts.
  await plan(key, 'sample', 'rolling-00000001', latest, [old]);
  expect(await batch('rolling-00000001')).toBeUndefined();
  await switchOn('sample');
  await plan(key, 'sample', 'rolling-00000002', latest, [old, original]);
  expect(await settled('rolling-00000002', ['trashed', 'failed'])).toMatchObject({
    state: 'failed',
    failure_reason: 'entry_outside_copy',
  });
  // An original as the first root does not make its folder a copy's.
  const beside = await put(key, 'originals/two', 'never retired either');
  await plan(key, 'sample', 'rolling-00000005', beside, [original]);
  expect(await settled('rolling-00000005', ['trashed', 'failed'])).toMatchObject({
    state: 'failed',
    failure_reason: 'entry_outside_copy',
  });
  await plan(key, 'sample', 'rolling-00000003', latest, [old]);
  expect(await settled('rolling-00000003', ['trashed', 'failed'])).toMatchObject({ state: 'trashed', moved_count: 1 });
  const stored = (name: string) => app.provider.files.has('/namespaces/sample/' + name);
  expect(stored(old.key)).toBe(false);
  expect(stored('.storage-trash/rolling-00000003/' + old.key)).toBe(true);
  expect(stored(latest.key) && stored(original.key)).toBe(true);

  // A namespace under rolling retention takes no application key's plan, whatever its switch says.
  const { api_key: other } = await app.client(NS);
  await switchOn(NS);
  const head = await put(other, 'snapshots/new/manifest.json', '{"kept":true}');
  const part = await put(other, 'snapshots/new/part.bin', 'part');
  await plan(other, NS, 'rolling-00000004', head, [part]);
  expect(await batch('rolling-00000004')).toBeUndefined();
}, 120_000);

it('waits for a running object scan before any step, so a move or a purge never races its listing', async () => {
  current = await harness(false, OPTIONS);
  await current.connect();
  const head = await create('snapshots/new/manifest.json', '{"kept":true}');
  const part = await create('snapshots/old/part-0.bin', 'part 0');
  await publish(ID, head, [part]);
  // A scan of many small pages, which takes several Alarm invocations (40 pages each, a second apart).
  const provider = current.provider;
  provider.listPages = Array.from({ length: 125 }, (_, index) => ({
    entries: [
      {
        '.tag': 'file',
        ...provider.metadata(`${ROOT}scanned/${String(index)}.bin`, {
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
  expect(await current.backupObjects('retiring', 'retire', [ID])).toEqual({ ok: { manifest_id: ID } });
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
  expect(await settled(ID, ['trashed', 'failed'])).toMatchObject({ state: 'trashed', entry_count: 1, moved_count: 1 });
  expect(provider.files.has(`${ROOT}.storage-trash/${ID}/${part.key}`)).toBe(true);
}, 120_000);
