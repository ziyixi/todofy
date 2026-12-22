/**
 * StorageState's backup (src/backup.ts) and restore (src/restore.ts) through the real Worker in workerd, with its bucket
 * bound. A backup made by the same code on node:sqlite (test/backup-fixture.ts) is put in the bucket of a new, empty
 * Storage, where Ops already refused an operation run; RestoreBackup loads it from the Alarm, every other request is
 * refused until it is done (Ops answers no run), a missing part stops it and the same call resumes it; then the restored
 * store backs itself up from its Alarm while the owner's object scan runs from the same Alarm, and the scan sets the
 * namespace totals. A store with rows is never a restore's target. On a new account (src/own-backup.ts) the backup comes
 * from Dropbox by itself, around the connection the owner made; until then nobody is served and nothing is written. An
 * object the Worker does not route to stays quiet. Synthetic data only.
 */
import { createHash } from 'node:crypto';
import { gunzipSync } from 'node:zlib';
import { afterEach, expect, it } from 'vitest';
import {
  MemoryBucket,
  backupJob,
  closeStores,
  json,
  seed,
  stateStore,
  type Manifest,
  type StateStore,
} from '../backup-fixture.ts';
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

const pause = () => new Promise((resolve) => setTimeout(resolve, 100));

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

  // A new Storage without a second copy, open once it found its bucket empty. Then the bucket holds the backup but one
  // part, which the owner asks for: the restore stops at it.
  current = await harness();
  const stat = () =>
    current?.machine('stat', 'sto_' + 'a'.repeat(43), {
      method: 'POST',
      body: '{"key":"a"}',
      headers: { 'content-type': 'application/json' },
    });
  for (let attempt = 0; attempt < 150 && (await stat())?.status !== 401; attempt++) await pause();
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
  expect(await status()).toEqual({
    name: 'backupStatus',
    state: 'never',
    second_copy: { state: 'not_configured' },
  });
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
  const asked = await stat();
  if (asked !== undefined) await expectRestoreRunning(asked);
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
  // The restored store's own backup, made before the scan or during it: the source's rows, without a secret.
  const restored = await backupRows(bucket, again.last_backup ?? '');
  const original = await backupRows(memory.bucket, PREFIX);
  for (const name of ['clients', 'recent_failures', 'usage_daily'])
    expect(restored.rows[name], name).toEqual(original.rows[name]);
  const keys = (rows: unknown[] | undefined) => (rows ?? []).map((row) => (row as unknown[])[0]);
  expect(keys(restored.rows.metadata)).not.toContain('connection');
  expect(keys(restored.rows.metadata)).not.toContain('cursor_key');
  expect(keys(restored.rows.metadata)).toEqual(expect.arrayContaining(['app_key', 'quota_limit']));
}, 120_000);

const OWN = '/namespaces/storage-copies/';
const CALLERS = '{"home":"home-copies","storage":"storage-copies"}';

/** A backup of a seeded store in Storage's own namespace, as the lost account left it; a client's key in it. */
async function leftBehind(into: Awaited<ReturnType<typeof harness>>, key: string): Promise<StateStore> {
  const source = stateStore();
  seed(source, 200);
  const digest = createHash('sha256').update(key).digest('hex');
  source.database.prepare("UPDATE clients SET token_sha256 = ? WHERE namespace = 'sample'").run(digest);
  const memory = new MemoryBucket();
  await backupJob(source, memory, SLOT);
  for (const [name, { data }] of memory.objects)
    if (name.startsWith(PREFIX)) into.provider.files.set(OWN + name, { bytes: new Uint8Array(data), revision: 'rev1' });
  return source;
}

it('brings its own backup back from the Dropbox the owner connects, and serves nobody before', async () => {
  const key = 'sto_' + 's'.repeat(43);
  const kvKey = 'sto_' + 'q'.repeat(43);
  // Retention and drills are on: neither may touch a copy for a store that is only new.
  current = await harness(false, { kvKey, callers: CALLERS, retention: '["home-copies","storage-copies"]', drills: true });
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
  // Before Dropbox is connected: an app's copy, the KV store's hourly listing, a client's key and a new one all wait.
  expect(await copy()).toEqual({ error: 'NOT_CONFIGURED' });
  for (const as of [kvKey, key, 'sto_' + 'x'.repeat(43)]) expect(await list(as)).toBe('NOT_CONFIGURED');
  expect(await create()).toBe('NOT_CONFIGURED');
  expect(await (await current.owner('overview')).json()).not.toHaveProperty('settings.connected');
  expect(await current.ops('status')).toMatchObject({
    ok: { modes: { maintenance: false }, signals: [{ code: 'provider_not_connected' }] },
  });
  expect(provider.calls).toEqual([]);

  await current.connect();
  const answers = new Set<unknown>();
  for (let attempt = 0; attempt < 250 && !answers.has(200); attempt++) {
    answers.add(await list(key));
    await pause();
  }
  answers.delete('RESTORE_RUNNING');
  expect([...answers]).toEqual([200]);
  const status = await (await current.owner('backupStatus')).json<Status>();
  expect(status.restore).toMatchObject({ backup: PREFIX, state: 'succeeded' });
  const overview = await (await current.owner('overview')).json<{
    settings: object;
    clients: { namespace: string }[];
    quota: { limit_bytes: number };
  }>();
  expect(overview.settings).toMatchObject({ connected: true, app_key: 'syntheticappkey' });
  expect(overview.clients.map(({ namespace }) => namespace).sort()).toEqual(['home', 'sample', 'tasks']);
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
  current = await harness(false, { callers: CALLERS });
  await current.connect();
  const { api_key: key } = await current.client('sample');
  const written = await current.machine('content?key=a', key, {
    method: 'PUT',
    body: 'synthetic',
    headers: { 'if-none-match': '*' },
  });
  expect(written.status).toBe(200);
}, 60_000);

it('keeps an object the Worker does not route to quiet, whatever it holds', async () => {
  current = await harness();
  const retired = async () => {
    const namespace = (await current?.runtime.getDurableObjectNamespace(
      'STORAGE',
      'storage',
    )) as unknown as DurableObjectNamespace;
    const answer = await namespace
      .get(namespace.idFromName('storage-v0'))
      .fetch('http://storage.internal/api/v1/backupStatus');
    return await answer.json<Status>();
  };
  await retired();
  await current.restart((database) => {
    database.exec(`INSERT INTO clients(id, label, namespace, access, token_sha256, create_time)
      VALUES ('00000000-0000-4000-8000-000000000001', 'Synthetic', 'sample', 2, '${'0'.repeat(64)}', 0)`);
  });
  for (let attempt = 0; attempt < 10; attempt++) {
    expect((await retired()).state).toBe('never');
    await new Promise((resolve) => setTimeout(resolve, 200));
  }
  expect((await (await current.backups()).list()).objects).toEqual([]);
}, 60_000);
