/**
 * StorageState's backup (src/backup.ts) and restore (src/restore.ts) through the real Worker in workerd, with its bucket
 * bound. A backup made by the same code on node:sqlite (test/backup-fixture.ts) is put in the bucket of a new, empty
 * Storage, where Ops already refused an operation run; RestoreBackup loads it from the Alarm, every other request is
 * refused until it is done (Ops answers no run), a missing part stops it and the same call resumes it; then the restored store backs itself up from its Alarm while the owner's object scan
 * runs from the same Alarm, and the scan sets the namespace totals. A store with rows is never a restore's target, and a
 * new one that backup clients called before Dropbox is connected still is; an object the Worker does not route to stays
 * quiet. Synthetic data only.
 */
import { createHash } from 'node:crypto';
import { gunzipSync } from 'node:zlib';
import { FakeBackupObjects } from '@ziyixi/backup-copy/testing';
import { runCopy } from '@ziyixi/backup-copy';
import { exportCopy } from '../../src/copy-source.ts';
import { afterEach, expect, it } from 'vitest';
import { MemoryBucket, backupJob, closeStores, json, seed, stateStore, type Manifest } from '../backup-fixture.ts';
import { HASH, harness } from './harness.ts';

// The backup's layout, pinned here: bump the schema version (src/backup.ts) with any change of the tables below.
const FORMAT = 'storage-backup-v1';
const SCHEMA_VERSION = 4;
const MANIFEST = 'manifest.json';
const SLOT = Date.parse('2026-11-28T06:13:00Z');
const PREFIX = 'backups/2026-11-28T061300Z/';

interface Status {
  readonly state?: string;
  readonly last_backup?: string;
  readonly last_backup_time?: string;
  readonly restore?: {
    readonly backup: string;
    readonly state: string;
    readonly error_code?: string;
    readonly loaded_part_count?: number;
    readonly part_count?: number;
    readonly tables?: readonly {
      readonly table: string;
      readonly expected_row_count?: number;
      readonly restored_row_count?: number;
    }[];
  };
}
interface Overview {
  readonly object_scan?: { readonly state: string; readonly total_bytes?: number };
  readonly quota?: {
    readonly used_bytes?: number;
    readonly namespaces?: readonly { readonly name: string; readonly tier: string; readonly used_bytes?: number }[];
  };
}

let current: Awaited<ReturnType<typeof harness>> | undefined;
afterEach(async () => {
  await current?.dispose();
  current = undefined;
  closeStores();
});

async function reason(response: Response): Promise<string | undefined> {
  const body = await response.json<{ error?: { details?: { '@type': string; reason?: string }[] } }>();
  return body.error?.details?.find((detail) => detail['@type'] === 'type.googleapis.com/google.rpc.ErrorInfo')?.reason;
}

/** A backup's rows by table, every part checked against its SHA-256 and row count. */
async function backupRows(
  bucket: R2Bucket,
  prefix: string,
): Promise<{ manifest: Manifest; rows: Record<string, unknown[]> }> {
  const object = await bucket.get(prefix + MANIFEST);
  if (!object) throw new Error('Missing manifest');
  const manifest = await object.json<Manifest>();
  const rows: Record<string, unknown[]> = {};
  for (const table of manifest.tables) {
    rows[table.name] = [];
    for (const part of table.parts) {
      const stored = await bucket.get(part.key);
      if (!stored) throw new Error(`Missing ${part.key}`);
      const data = new Uint8Array(await stored.arrayBuffer());
      expect(createHash('sha256').update(data).digest('hex'), part.key).toBe(part.sha256);
      const lines = new TextDecoder().decode(gunzipSync(data)).split('\n').filter(Boolean);
      expect(lines).toHaveLength(part.rows);
      rows[table.name]?.push(...lines.map((line) => JSON.parse(line) as unknown));
    }
  }
  return { manifest, rows };
}

it('restores a backup into an empty Storage, then backs it up from its Alarm beside the object scan', async () => {
  // The source: a seeded store's backup, made by the real backup code.
  const source = stateStore();
  seed(source, 3000);
  const memory = new MemoryBucket();
  await backupJob(source, memory, SLOT);
  const manifest = json<Manifest>(memory, PREFIX + MANIFEST);
  expect(manifest).toMatchObject({
    format: FORMAT,
    schema_version: SCHEMA_VERSION,
    excluded: { tables: [], metadata_keys: ['connection', 'pending', 'cursor_key'] },
  });
  expect(manifest.tables.map((table) => [table.name, table.columns, table.key])).toEqual([
    [
      'cleanup_batches',
      [
        'namespace',
        'manifest_id',
        'run_id',
        'phase',
        'created_at',
        'next_at',
        'errors',
        'roots',
        'entry_count',
        'total_bytes',
        'cursor',
        'moved',
        'restored',
        'purged',
        'conflicts',
        'trashed_at',
        'purge_after',
        'finished_at',
        'code',
        'restore_run',
        'restore_code',
      ],
      ['namespace', 'manifest_id'],
    ],
    [
      'cleanup_entries',
      [
        'namespace',
        'manifest_id',
        'position',
        'key',
        'revision',
        'size_bytes',
        'content_hash',
        'state',
        'trash_revision',
      ],
      ['namespace', 'manifest_id', 'position'],
    ],
    [
      'clients',
      ['id', 'label', 'namespace', 'access', 'token_sha256', 'create_time', 'revoked', 'last_use_time', 'update_keys'],
      ['id'],
    ],
    ['metadata', ['key', 'value'], ['key']],
    ['namespace_days', ['day', 'namespace', 'bytes'], ['day', 'namespace']],
    ['namespaces', ['namespace', 'tier', 'bytes', 'scan_written', 'reconcile_time', 'cleanup'], ['namespace']],
    [
      'op_runs',
      ['run_id', 'input', 'op', 'day', 'started_at', 'ref', 'outcome', 'code', 'finished_at', 'counters'],
      ['run_id'],
    ],
    ['recent_failures', ['slot', 'time', 'client_id', 'operation', 'reason', 'http_status', 'retry_after'], ['slot']],
    [
      'usage_daily',
      [
        'day',
        'client_id',
        'operation',
        'outcome',
        'requests',
        'objects',
        'upload_bytes',
        'download_bytes',
        'max_batch',
      ],
      ['day', 'client_id', 'operation', 'outcome'],
    ],
    ['write_days', ['day', 'namespace', 'objects', 'bytes', 'failures', 'last_time', 'counted'], ['day', 'namespace']],
  ]);

  // A new Storage whose bucket holds the backup but one part: the restore stops at it.
  current = await harness();
  const bucket = await current.backups();
  const held = manifest.tables.find((table) => table.name === 'usage_daily')?.parts[0]?.key ?? '';
  for (const [key, object] of memory.objects)
    if (key !== held) await bucket.put(key, object.data, { customMetadata: object.customMetadata });
  const status = async (): Promise<Status> => {
    const response = await current?.owner('backupStatus');
    expect(response?.status).toBe(200);
    return (await response?.json<Status>()) ?? {};
  };
  const until = async (ready: (value: Status) => boolean): Promise<Status> => {
    for (let attempt = 0; attempt < 150; attempt++) {
      const value = await status();
      if (ready(value)) return value;
      await new Promise((resolve) => setTimeout(resolve, 100));
    }
    throw new Error('the Alarm did not get there');
  };
  expect(await status()).toEqual({ name: 'backupStatus', state: 'never' });
  // Ops refuses a run while Dropbox is not connected; the refused run is no data, so the store is still empty.
  const run = (suffix: string) => ({
    run_id: `op-2026-11-28-${suffix}`,
    op: 'scan_sizes',
    target: null,
    until: null,
    reason: 'scan_stale',
    via: 'agent',
  });
  expect(await current.ops('runOp', run('00000001'))).toMatchObject({
    ok: { state: 'refused', code: 'not_configured' },
  });
  const started = await current.owner('backupStatus:restoreBackup', 'POST', { backup: '' });
  expect(started.status).toBe(200);
  expect(await started.json<Status>()).toMatchObject({ restore: { backup: PREFIX, state: 'running' } });
  const stopped = await until((value) => value.restore?.error_code === 'part_missing');
  expect(stopped.restore).toMatchObject({ state: 'running' });

  // Until it is done every other request is refused: the console, the Dropbox callback, every application request.
  // Each answer is read as soon as it arrives: Miniflare drops the inner response behind dispatchFetch's, and once that
  // is collected the body nobody has read yet is cancelled ("Body is unusable").
  const expectRestoreRunning = async (response: Response) => {
    expect(response.status).toBe(503);
    expect(await reason(response)).toBe('RESTORE_RUNNING');
  };
  await expectRestoreRunning(await current.owner('overview'));
  await expectRestoreRunning(
    await current.owner('clients?request_id=' + crypto.randomUUID(), 'POST', {
      label: 'Synthetic',
      namespace: 'sample',
      access: 'read_write',
    }),
  );
  await expectRestoreRunning(
    await current.machine('stat', 'sto_' + 'a'.repeat(43), {
      method: 'POST',
      body: '{"key":"a"}',
      headers: { 'content-type': 'application/json' },
    }),
  );
  await expectRestoreRunning(
    await current.owner('backupStatus:restoreBackup', 'POST', { backup: 'backups/2020-01-01T000000Z/' }),
  );
  expect(await current.ops('status')).toMatchObject({ ok: { health: 'down', modes: { maintenance: true } } });
  // Ops answers no run, so the restored run ledger stays as the backup holds it and the verification below adds up.
  expect(await current.ops('runOp', run('00000002'))).toEqual({ error: 'unavailable' });
  expect(await current.ops('runOp', run('00000001'))).toEqual({ error: 'unavailable' });
  expect(await current.ops('getOpRun', 'op-2026-11-20-synthetic')).toEqual({ error: 'unavailable' });
  // BackupObjects too: a second copy's create would write its namespace's quota row into the tables being filled.
  const copy = new TextEncoder().encode('synthetic backup part');
  expect(
    await current.backupObjects('allowed', 'create', ['home/part-0001.gz', copy.byteLength, HASH(copy)], copy),
  ).toEqual({ error: 'RESTORE_RUNNING' });
  for (const [method, args] of [
    ['stat', ['home/part-0001.gz']],
    ['get', ['home/part-0001.gz']],
    ['list', ['home/', '', 10]],
    ['retire', ['manifest-2026-11-28']],
  ] as const)
    expect(await current.backupObjects('allowed', method, [...args]), method).toEqual({ error: 'RESTORE_RUNNING' });

  // The part is back; repeating the call resumes it.
  const part = memory.objects.get(held);
  if (!part) throw new Error('no part');
  await bucket.put(held, part.data, { customMetadata: part.customMetadata });
  expect((await current.owner('backupStatus:restoreBackup', 'POST', { backup: '' })).status).toBe(200);
  const done = await until((value) => value.restore?.state === 'succeeded');
  expect(done.restore?.loaded_part_count).toBe(done.restore?.part_count);
  // The wire leaves out a count of 0.
  expect(done.restore?.tables).toEqual(
    manifest.tables.map((table) => ({
      table: table.name,
      ...(table.rows === 0 ? {} : { expected_row_count: table.rows, restored_row_count: table.rows }),
    })),
  );
  // A store with rows is never a restore's target.
  const refused = await current.owner('backupStatus:restoreBackup', 'POST', { backup: PREFIX });
  expect(refused.status).toBe(400);
  expect(await reason(refused)).toBe('STORE_NOT_EMPTY');

  // The owner connects Dropbox again and scans while the restored store backs itself up: one Alarm runs both.
  for (let index = 0; index < 1200; index++)
    current.provider.files.set(`/namespaces/sample/blocks/${String(index).padStart(5, '0')}`, {
      bytes: new Uint8Array(5),
      revision: 'rev' + String(index),
    });
  await current.connect();
  expect((await current.owner('objectScan:start', 'POST', {})).status).toBe(200);
  const again = await until((value) => value.state === 'succeeded');
  let overview: Overview = {};
  for (let attempt = 0; attempt < 150 && overview.object_scan?.state !== 'succeeded'; attempt++) {
    overview = await (await current.owner('overview')).json<Overview>();
    await new Promise((resolve) => setTimeout(resolve, 100));
  }
  expect(overview.object_scan).toMatchObject({ state: 'succeeded', total_bytes: 6000 });
  // The scan set the sample total; home's, which it did not list, holds only what was written since it started.
  expect(overview.quota?.namespaces).toEqual(
    expect.arrayContaining([expect.objectContaining({ name: 'namespaces/sample', tier: 'a', used_bytes: 6000 })]),
  );
  expect(overview.quota?.used_bytes).toBe(6000);
  // The restored store's own backup: the source's rows, the namespace totals and the newest scan as they are now.
  const restored = await backupRows(bucket, again.last_backup ?? '');
  const original = await backupRows(memory.bucket, PREFIX);
  for (const name of ['clients', 'recent_failures', 'usage_daily'])
    expect(restored.rows[name], name).toEqual(original.rows[name]);
  const keys = (rows: unknown[] | undefined) => (rows ?? []).map((row) => (row as unknown[])[0]);
  expect(keys(restored.rows.metadata)).not.toContain('connection');
  expect(keys(restored.rows.metadata)).not.toContain('cursor_key');
  expect(keys(restored.rows.metadata)).toEqual(expect.arrayContaining(['app_key', 'quota_limit', 'object_scan']));
}, 120_000);

it('restores after backup clients called the new object, and keeps their counts out of the restoring store', async () => {
  const source = stateStore();
  seed(source, 200);
  const memory = new MemoryBucket();
  await backupJob(source, memory, SLOT);
  const parts = json<Manifest>(memory, PREFIX + MANIFEST).tables.flatMap((table) => table.parts);
  const held = parts.find((part) => part.key.includes('usage_daily'))?.key ?? '';
  const vpsKey = 'sto_' + 'q'.repeat(43);
  current = await harness(false, { vpsKey });
  const bucket = await current.backups();
  for (const [key, object] of memory.objects)
    if (key !== held) await bucket.put(key, object.data, { customMetadata: object.customMetadata });

  // Before the owner's call, and before Dropbox is connected: a second copy's upload and the VPS backup's listing.
  const upload = new Uint8Array([1, 2, 3]);
  expect(await current.backupObjects('allowed', 'create', ['backups/x', 3, HASH(upload)], upload)).toEqual({
    error: 'NOT_CONFIGURED',
  });
  const list = async () => {
    const response = await current?.machine('list', vpsKey, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ prefix: 'objects/', cursor: '', page_size: 100 }),
    });
    expect(response === undefined ? undefined : await reason(response)).toBe('NOT_CONFIGURED');
  };
  await list();
  await new Promise((resolve) => setTimeout(resolve, 200));
  // This one is still counted in memory when the restore starts.
  await list();
  const started = await current.owner('backupStatus:restoreBackup', 'POST', { backup: '' });
  expect(await started.json<Status>()).toMatchObject({ restore: { backup: PREFIX, state: 'running' } });
  const status = async (): Promise<Status> => {
    const response = await current?.owner('backupStatus');
    return (await response?.json<Status>()) ?? {};
  };
  for (let attempt = 0; attempt < 150 && (await status()).restore?.error_code !== 'part_missing'; attempt++)
    await new Promise((resolve) => setTimeout(resolve, 100));
  const object = memory.objects.get(held);
  if (object === undefined) throw new Error('fixture');
  await bucket.put(held, object.data, { customMetadata: object.customMetadata });
  // The same call takes the next step at once.
  await (await current.owner('backupStatus:restoreBackup', 'POST', { backup: PREFIX })).body?.cancel();
  let ended = await status();
  for (let attempt = 0; attempt < 250 && ended.restore?.state === 'running'; attempt++) {
    await new Promise((resolve) => setTimeout(resolve, 100));
    ended = await status();
  }
  expect(ended.restore).toMatchObject({ backup: PREFIX, state: 'succeeded' });
  for (const table of ended.restore?.tables ?? [])
    expect(table.restored_row_count, table.table).toBe(table.expected_row_count);
}, 120_000);

const pause = () => new Promise((resolve) => setTimeout(resolve, 100));
const OWN = '/namespaces/storage-copies/';

/** A backup of a seeded store in Storage's own namespace, as the lost account left it; the key belonged to the previous account. */
async function leftBehind(
  into: Awaited<ReturnType<typeof harness>>,
  key: string,
): Promise<ReturnType<typeof stateStore>> {
  const source = stateStore();
  seed(source, 200);
  const digest = createHash('sha256').update(key).digest('hex');
  source.database.prepare("UPDATE clients SET token_sha256 = ? WHERE namespace = 'sample'").run(digest);
  const memory = new MemoryBucket();
  await backupJob(source, memory, SLOT);
  const copies = new FakeBackupObjects();
  const deps = exportCopy(source.storage, memory.bucket, copies);
  for (let at = SLOT + 60_000, i = 0; i < 30 && Number.isFinite(at); i++) at = await runCopy(deps, at);
  expect(copies.objects.has(PREFIX + MANIFEST)).toBe(true);
  for (const [name, { bytes }] of copies.objects)
    into.provider.files.set(OWN + name, { bytes: new Uint8Array(bytes), revision: 'rev1' });
  return source;
}

it('brings its own backup back from the Dropbox the owner connects, and serves nobody before', async () => {
  const key = 'sto_' + 's'.repeat(43);
  const vpsKey = 'sto_' + 'q'.repeat(43);
  // Retention and drills are on: neither may touch a copy for a store that is only new.
  current = await harness(false, {
    vpsKey,
    ownCopy: true,
    retention: '["home-copies","storage-copies"]',
    drills: true,
  });
  const { provider } = current;
  const source = await leftBehind(current, key);
  const before = new Map(provider.files);

  const upload = new Uint8Array([1, 2, 3]);
  const copy = () => current?.backupObjects('allowed', 'create', ['backups/x', 3, HASH(upload)], upload);
  const list = async (as: string) => {
    const response = await current?.machine('list', as, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ prefix: '', cursor: '', page_size: 100 }),
    });
    return response === undefined || response.ok ? response?.status : await reason(response);
  };
  const create = async () => {
    const answer = await current?.owner('clients?request_id=' + crypto.randomUUID(), 'POST', {
      label: 'Synthetic',
      namespace: 'sample',
      access: 'read_write',
    });
    return answer === undefined ? undefined : await reason(answer);
  };
  // Before Dropbox is connected: an app's copy, the VPS backup's listing, a client's key and a new one all wait.
  expect(await copy()).toEqual({ error: 'NOT_CONFIGURED' });
  for (const as of [vpsKey, key, 'sto_' + 'x'.repeat(43)]) expect(await list(as)).toBe('NOT_CONFIGURED');
  expect(await create()).toBe('NOT_CONFIGURED');
  expect(await (await current.owner('overview')).json()).not.toHaveProperty('settings.connected');
  expect(await current.ops('status')).toMatchObject({
    ok: { modes: { maintenance: false }, signals: [{ code: 'provider_not_connected' }] },
  });
  expect(provider.calls).toEqual([]);

  await current.connect();
  const readStatus = async () => await (await current?.owner('backupStatus'))?.json<Status>();
  for (let attempt = 0; attempt < 250 && (await readStatus())?.restore?.state !== 'succeeded'; attempt++) await pause();
  const status = await (await current.owner('backupStatus')).json<Status>();
  expect(status.restore).toMatchObject({ backup: PREFIX, state: 'succeeded' });
  const overview = await (
    await current.owner('overview')
  ).json<{
    settings: object;
    clients?: { namespace: string }[];
    quota: { limit_bytes: number };
  }>();
  expect(overview.settings).toMatchObject({ connected: true, app_key: 'syntheticappkey' });
  expect(overview.clients ?? []).toHaveLength(0);
  expect(await list(vpsKey)).toBe(200);
  const fresh = await current.client('sample');
  expect(await list(fresh.api_key)).toBe(200);
  const refused = await current.machine('stat', key, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: '{"key":"a"}',
  });
  expect(refused.status).toBe(401);
  expect(overview.quota.limit_bytes).toBe(source.quota.limit());
  expect(await copy()).toMatchObject({ ok: { key: 'backups/x' } });
  // It backs itself up at once, and that backup is copied like an app's.
  const copied = () => [...provider.files.keys()].filter((name) => name.startsWith(OWN) && name.endsWith(MANIFEST));
  for (let attempt = 0; attempt < 250 && copied().length < 2; attempt++) await pause();
  expect(copied()).toHaveLength(2);
  // Nothing the lost account left is gone or moved.
  for (const name of before.keys()) expect(provider.files.has(name), name).toBe(true);
  expect([...provider.files.keys()].filter((name) => name.includes('/.storage-trash/'))).toEqual([]);
}, 120_000);

it('opens a new installation in the answer that connected it', async () => {
  current = await harness(false, { ownCopy: true });
  await current.connect();
  const internal = await current.owner('clients?request_id=' + crypto.randomUUID(), 'POST', {
    label: 'Not allowed',
    namespace: 'storage-copies',
    access: 'read_write',
  });
  expect(internal.status).toBe(400);
  const { api_key: key } = await current.client('sample');
  const written = await current.machine('content?key=a', key, {
    method: 'PUT',
    body: 'synthetic',
    headers: { 'if-none-match': '*' },
  });
  expect(written.status).toBe(200);
}, 60_000);

it('keeps an object the Worker does not route to quiet', async () => {
  current = await harness();
  const bucket = await current.backups();
  const namespace = (await current.runtime.getDurableObjectNamespace(
    'STORAGE',
    'storage',
  )) as unknown as DurableObjectNamespace;
  const retired = namespace.get(namespace.idFromName('storage-v0'));
  const created = await retired.fetch('http://storage.internal/api/v1/clients?request_id=' + crypto.randomUUID(), {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ label: 'Synthetic', namespace: 'sample', access: 'read_write' }),
  });
  expect(created.status).toBe(200);
  for (let attempt = 0; attempt < 10; attempt++) {
    const answer = await (await retired.fetch('http://storage.internal/api/v1/backupStatus')).json<Status>();
    expect(answer.state).toBe('never');
    await new Promise((resolve) => setTimeout(resolve, 200));
  }
  expect((await bucket.list()).objects).toEqual([]);
}, 60_000);
