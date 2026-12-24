/**
 * Storage itself: namespace tiers, quota, trash, counters and historical client references. Only a fresh
 * authorization can read the original files through the restored service.
 */
import { createHash } from 'node:crypto';
import { create } from '@ziyixi/proto/protobuf';
import { Client_Access, ClientSchema } from '@ziyixi/proto/storage/ui/v1/client_pb';
import {
  CleanupBatch_State,
  Namespace_Tier,
  NamespaceSchema,
  ObjectScan_State,
  QuotaSchema,
} from '@ziyixi/proto/storage/ui/v1/overview_pb';
import { StorageUiService } from '@ziyixi/proto/storage/ui/v1/storage_ui_service_pb';
import { expect } from 'vitest';
import { chosen, statusOf, utcDay, type AppRebuild } from '../src/account.ts';
import { BACKUP_FILES } from '../src/state.ts';
import type { Cloud } from '../src/cloud.ts';

const APP = 'sample-app';
const ARCHIVE = 'sample_archive';
const LABELS = { write: 'Rechnungen · 帳單 🧾', read: 'nur lesen', append: 'アーカイブ', gone: 'revoked' };
const LIMIT = 123_456_789_012;
const PLAN = 'plan-0001';
const text = (value: string) => new TextEncoder().encode(value);
const NOTE = { key: 'notes/first.txt', bytes: text('Ünïcode 文字 🗂️\u0000 end') };
const BLOB = { key: 'raw/bytes.bin', bytes: Uint8Array.from({ length: 70_000 }, (_, index) => (index * 7) % 256) };
const RETIRED = { key: 'copies/old/part.bin', bytes: text('an old copy') };
const POINTER = { key: 'copies/latest.json', bytes: text('{"key":"copies/new/"}') };

interface Written {
  readonly key: string;
  readonly revision: string;
  readonly size_bytes: number;
  readonly content_hash: string;
}
interface File {
  readonly key: string;
  readonly bytes: Uint8Array;
}
/** The clients' keys, which only the clients have. */
const keys: Record<keyof typeof LABELS, string> = { write: '', read: '', append: '', gone: '' };

/** Dropbox's content hash of up to one block. */
function hashOf(bytes: Uint8Array): string {
  const block = createHash('sha256').update(bytes).digest();
  return createHash('sha256')
    .update(bytes.byteLength === 0 ? new Uint8Array() : block)
    .digest('hex');
}

const machine = (account: Cloud, key: string, path: string, init: RequestInit = {}): Promise<Response> =>
  account.fetch('storage', `/api/storage/v1/${path}`, {
    ...init,
    headers: { ...(init.headers as Record<string, string> | undefined), authorization: `Bearer ${key}` },
  });

/** One file of a client; without `revision` it must be new. */
const put = (account: Cloud, key: string, { key: name, bytes }: File, revision?: string): Promise<Response> =>
  machine(account, key, `content?key=${name}`, {
    method: 'PUT',
    body: bytes as BodyInit,
    headers: {
      'content-length': String(bytes.byteLength),
      'x-storage-content-hash': hashOf(bytes),
      ...(revision === undefined ? { 'if-none-match': '*' } : { 'if-match': `"${revision}"` }),
    },
  });
async function written(response: Promise<Response>): Promise<Written> {
  const answer = await response;
  expect([answer.status, answer.status < 300 ? '' : await answer.clone().text()]).toEqual([
    expect.toSatisfy((status: number) => status < 300),
    '',
  ]);
  return (await answer.json()) as Written;
}
async function readBack(account: Cloud, key: string, { key: name, bytes }: File): Promise<void> {
  const answer = await machine(account, key, `content?key=${name}`);
  expect(answer.status).toBe(200);
  expect(Buffer.from(await answer.arrayBuffer()).equals(Buffer.from(bytes))).toBe(true);
}
/** Several files in one request. */
function batch(account: Cloud, key: string, files: readonly File[]): Promise<Response> {
  const body = Buffer.concat(files.map(({ bytes }) => bytes));
  const objects = files.map(({ key: name, bytes }) => ({
    key: name,
    size_bytes: bytes.byteLength,
    content_hash: hashOf(bytes),
  }));
  return machine(account, key, 'content', {
    method: 'POST',
    body: body as unknown as BodyInit,
    headers: {
      'content-type': 'application/octet-stream',
      'content-length': String(body.byteLength),
      'x-storage-batch': JSON.stringify({ objects, content_hash: hashOf(body) }),
    },
  });
}

/** The owner's page, which names the type of every call, one without a body too. */
const console_ = (account: Cloud) =>
  account.client('storage', StorageUiService, { 'content-type': 'application/json' });
const overview = (account: Cloud) => console_(account).getOverview({ name: 'overview' });
const batchState = async (account: Cloud) => (await overview(account)).cleanupBatches.map(({ state }) => state);

async function createKeys(account: Cloud): Promise<void> {
  const owner = console_(account);
  const make = async (
    name: keyof typeof LABELS,
    namespace: string,
    access: Client_Access,
    updateKeys: string[] = [],
  ) => {
    const client = create(ClientSchema, { label: LABELS[name], namespace, access, updateKeys });
    const made = await owner.createClient({ client, requestId: crypto.randomUUID() });
    keys[name] = made.apiKey;
    return made.name;
  };
  await make('write', APP, Client_Access.READ_WRITE);
  await make('read', APP, Client_Access.READ_ONLY);
  await make('append', ARCHIVE, Client_Access.APPEND, ['latest.json', 'pointers/*']);
  await owner.deleteClient({ name: await make('gone', 'sample-gone', Client_Access.READ_WRITE) });
}

/** An app's own cleanup, which the owner allows in the console: its old copy goes to the trash. */
async function retireCopy(account: Cloud): Promise<void> {
  await console_(account).updateNamespace({
    namespace: create(NamespaceSchema, { name: `namespaces/${APP}`, tier: Namespace_Tier.B, cleanupEnabled: true }),
    updateMask: { paths: ['cleanup_enabled'] },
  });
  const pointer = await written(put(account, keys.write, POINTER));
  const old = await written(put(account, keys.write, RETIRED));
  const plan = {
    format: 'storage-cleanup-v1',
    manifest_id: PLAN,
    namespace: APP,
    created_at: new Date(account.now).toISOString().replace(/\.\d{3}Z$/u, 'Z'),
    roots: [{ namespace: APP, key: pointer.key, revision: pointer.revision }],
    entries: [old],
  };
  await written(put(account, keys.write, { key: `.storage-cleanup/${PLAN}.json`, bytes: text(JSON.stringify(plan)) }));
  const trashed = async () => (await batchState(account)).includes(CleanupBatch_State.TRASHED);
  await account.until('the cleanup', trashed, 10 * 60_000);
}

const COUNTED_ON = 'counts of what was written after the backup, by every app; works() reads the tiers and switches';
const included = chosen('REBUILD_ONLY');
const kv = included('kv-store');
const host = included('newsletter');
const MIRROR = 'Local mirror progress starts afresh when the fixed client reports its next backup.';
/** The day a row counts, UTC. */
const dayOf = ({ day }: Readonly<Record<string, unknown>>) => String(day);

export const storage: AppRebuild = {
  name: 'storage',
  namespace: 'storage-copies',
  bucket: 'STORAGE_BACKUPS',
  omitSamples: true,
  lost: (_, copied) => ({
    ...(kv ? { 'StorageState kv:kv_copy': MIRROR } : {}),
    ...(host ? { 'StorageState kv:vps_copy': MIRROR } : {}),
    ...(kv || host
      ? { STORAGE_BACKUPS: 'Local mirrors of the fixed clients. Their own drills recover the data from Dropbox.' }
      : {}),
    'StorageState clients': 'Client IDs still link usage to namespaces. Every copied authorization is disabled.',
    'StorageState kv:code_backup':
      'The new account starts counting committed code backups when its fixed client is installed.',
    'StorageState kv:kv_backup':
      'The new account starts counting committed KV backups when its fixed client is installed.',
    'StorageState kv:vps_backup':
      'The new account starts counting committed host backups when its fixed client is installed.',
    'StorageState metadata':
      'secrets of the lost account, which no backup holds (the Dropbox grant the owner makes again, the key that signs ' +
      'listing pages), and what was known of that connection; the quota comes back',
    'StorageState namespaces': COUNTED_ON,
    // The new account counts a day that began after the copy anew, and may come to the same totals.
    'StorageState namespace_days': { why: COUNTED_ON, rows: (row) => dayOf(row) > utcDay(copied) },
    // The day of the copy itself was counted on after it. An earlier one may have grown: a backup begun before midnight
    // and ended after it is written on two days, and the next plan adds it all to the day in its name. A day that only a
    // plan put down (`counted` 0) may have come after the copy as a whole; the new account's next plan lists it again.
    'StorageState write_days': {
      why: COUNTED_ON,
      columns: ['bytes', 'last_time', 'objects'],
      rows: (row) => dayOf(row) >= utcDay(copied) || Number(row['counted']) === 0,
      came: (row) => Number(row['objects']) + Number(row['failures']) > 0,
    },
    'StorageState kv:copy_retention': 'when each namespace is planned next: anew, once a drill here proved a copy',
    'StorageState kv:own_restore_drill': 'when its own restore was drilled last: drilled anew',
  }),
  async fill(account) {
    const owner = console_(account);
    await createKeys(account);
    await owner.updateQuota({
      quota: create(QuotaSchema, { name: 'quota', limitBytes: LIMIT }),
      updateMask: { paths: ['limit_bytes'] },
    });
    await written(put(account, keys.write, NOTE));
    await written(put(account, keys.write, BLOB));
    await owner.updateNamespace({
      namespace: create(NamespaceSchema, { name: `namespaces/${ARCHIVE}`, tier: Namespace_Tier.A }),
      updateMask: { paths: ['tier'] },
    });
    const first = await written(put(account, keys.append, { key: 'latest.json', bytes: text('{"n":1}') }));
    await written(put(account, keys.append, { key: 'latest.json', bytes: text('{"n":2}') }, first.revision));
    expect((await batch(account, keys.append, [{ key: 'parts/1', bytes: text('one') }, BLOB])).status).toBeLessThan(
      300,
    );
    // Calls that do not go through are counted too: an ordinary conflict, a refusal and a broken body.
    expect((await put(account, keys.write, NOTE)).status).toBe(409);
    expect((await put(account, keys.read, { key: 'x', bytes: text('x') })).status).toBe(403);
    expect((await machine(account, keys.read, 'stat', { method: 'POST', body: '{' })).status).toBe(400);
    await retireCopy(account);
    await owner.startObjectScan({ name: 'objectScan' });
    const scanned = async () => (await overview(account)).objectScan?.state === ObjectScan_State.SUCCEEDED;
    await account.until('the object scan', scanned, 10 * 60_000);
  },
  async beforeSnapshot(account) {
    // No other application data may be hidden among the two local backup mirrors.
    const files = (await account.files('storage', 'STORAGE_BACKUPS')).filter(({ key }) => !BACKUP_FILES.test(key));
    expect(files.every(({ key }) => key.startsWith('kv-copies/') || key.startsWith('vps-copies/'))).toBe(true);
    expect(files.some(({ key }) => key.startsWith('kv-copies/'))).toBe(kv);
    expect(files.some(({ key }) => key.startsWith('vps-copies/'))).toBe(host);
    // A credential revoked after the copy was made is not a grant on the next account.
    const owner = console_(account);
    const current = (await overview(account)).clients.find(({ label }) => label === LABELS.write);
    if (!current) throw new Error('missing synthetic writer');
    await owner.deleteClient({ name: current.name });
  },
  restored: async (account) => {
    const { modes, signals } = await statusOf(account, 'storage');
    if (modes['maintenance'] !== false || signals.some(({ code }) => code === 'provider_not_connected')) return false;
    return (await overview(account)).quota?.limitBytes === LIMIT;
  },
  async works(account) {
    const { settings, clients, quota, cleanupBatches, usage, recentFailures } = await overview(account);
    expect(settings?.connected).toBe(true);
    expect(usage.some((item) => item.namespace === APP && item.objectCount > 0)).toBe(true);
    expect(recentFailures.some((item) => item.namespace === APP)).toBe(true);
    expect(clients).toHaveLength(0);
    expect(quota?.limitBytes).toBe(LIMIT);
    const tierOf = (name: string) => quota?.namespaces.find((row) => row.name === `namespaces/${name}`);
    expect(tierOf(ARCHIVE)).toMatchObject({ tier: Namespace_Tier.A });
    expect(tierOf(APP)).toMatchObject({ tier: Namespace_Tier.B, cleanupEnabled: true });
    expect(cleanupBatches).toContainEqual(
      expect.objectContaining({ manifestId: PLAN, state: CleanupBatch_State.TRASHED, movedCount: 1 }),
    );
    for (const key of Object.values(keys))
      expect((await machine(account, key, 'content?key=notes/first.txt')).status).toBe(401);
  },
  async afterSnapshot(account) {
    // The owner issues new keys after the comparison. The restored service enforces each permission.
    await createKeys(account);
    const { clients } = await overview(account);
    expect(clients.map(({ label }) => label).sort()).toEqual([LABELS.write, LABELS.read, LABELS.append].sort());
    expect(clients.find(({ label }) => label === LABELS.append)?.updateKeys).toEqual(['latest.json', 'pointers/*']);
    await account.advance(11_000);
    await readBack(account, keys.write, NOTE);
    await readBack(account, keys.read, BLOB);
    await written(put(account, keys.write, { key: 'notes/after.txt', bytes: text('written on the new account') }));
    expect((await put(account, keys.read, { key: 'x', bytes: text('x') })).status).toBe(403);
    const pointer = await machine(account, keys.append, 'stat', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: '{"key":"latest.json"}',
    });
    const { revision } = (await pointer.json()) as Written;
    await written(put(account, keys.append, { key: 'latest.json', bytes: text('{"n":3}') }, revision));
    expect((await machine(account, keys.gone, `content?key=${NOTE.key}`)).status).toBe(401);
  },
};
