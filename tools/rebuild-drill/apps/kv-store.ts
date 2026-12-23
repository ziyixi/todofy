/** The KV store on the VPS: its own copy in Storage, and the init container that fetches it back. */
import { createHash } from 'node:crypto';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { createHttpClient } from '@ziyixi/proto/http-client';
import { KvStoreService } from '@ziyixi/proto/kvstore/v1/kvstore_pb';
import { expect } from 'vitest';
import { succeeded, type ProcessService } from '../../service-kit/testing/src/process.ts';
import { AHEAD_MS } from '../../service-kit/testing/src/time-of-day.ts';
import type { AppRebuild } from '../src/account.ts';
import type { Cloud } from '../src/cloud.ts';
import { rowText, type Tables } from '../src/state.ts';
import { derivedKey, program, REPORT_KEYS } from '../src/vps.ts';

const NAMESPACES = ['default', 'private-archive'] as const;
type Namespace = (typeof NAMESPACES)[number];
const BACKUP = ['job', 'kv-store-backup', '--now'];
const FLUSH = ['job', 'kv-store-flush', '--now'];
/** Over the store's limit for a value in the database, so it becomes a file. */
const LARGE = 300_000;

interface Machine {
  readonly service: ProcessService;
  readonly reportKey: string;
}
let machine: Machine | undefined;
const running = (): Machine => {
  if (machine === undefined) throw new Error('there is no VPS');
  return machine;
};

/** The pod's environment, as platform/k3s/kv-store/kv-store.yaml sets it. */
async function newMachine(account: Cloud, reportKey: string): Promise<Machine> {
  const service = await program('kv-store', {
    FLEET_REPORT_HMAC_KEY: reportKey,
    KV_BACKUP_KEY: '',
    KV_DERIVED_NAMESPACES: NAMESPACES.join(','),
    KV_MAX_LOCAL_BLOB_MB: '1',
    KV_STORAGE_ORIGIN: account.origin,
    KV_TOKEN_POLICY_JSON: '',
  });
  return { service, reportKey };
}

const token = (namespace: Namespace): string =>
  `kv_${derivedKey(running().reportKey, `todofy kv-store bearer v1:${namespace}`).toString('hex')}`;
const headers = (namespace: Namespace) => ({ authorization: `Bearer ${token(namespace)}` });
const store = (namespace: Namespace) =>
  createHttpClient(KvStoreService, ({ url, httpMethod, body }) =>
    fetch(running().service.url(url), {
      method: httpMethod,
      headers: { ...headers(namespace), 'content-type': 'application/json' },
      ...(body === undefined ? {} : { body }),
    }),
  );

const sha256 = (bytes: Uint8Array): string => createHash('sha256').update(bytes).digest('hex');
const large = (name: string): Buffer => Buffer.alloc(LARGE, `${name} 大文件 `);
const base64 = (value: string | Uint8Array): string => Buffer.from(value).toString('base64');
const blob = (namespace: Namespace, digest: string, init: RequestInit = {}): Promise<Response> =>
  fetch(running().service.url(`/api/kv/v1/blobs/${digest}`), {
    ...init,
    headers: {
      ...headers(namespace),
      ...(init.body === undefined ? {} : { 'content-type': 'application/octet-stream' }),
    },
  });

async function upload(namespace: Namespace, bytes: Uint8Array): Promise<string> {
  const digest = sha256(bytes);
  const answer = await blob(namespace, digest, { method: 'PUT', body: bytes as BodyInit });
  if (!answer.ok) throw new Error(`the blob was not taken: ${String(answer.status)} ${await answer.text()}`);
  return digest;
}

const NAMED = 'SELECT blob_sha256 FROM kv_entries WHERE blob_sha256 IS NOT NULL';
/** Uploaded, and named by no entry when the machine ends: its caller had not come to that. */
const STAGED = large('staged');

async function firstDay(): Promise<void> {
  const [files, archive] = [store('default'), store('private-archive')];
  await files.batchPut({
    entries: [
      { key: 'notes/unicode', valueBase64: base64('价格 №1 🙂 "引号"\n\u0000 end'), ftsText: '价格 synthetic price' },
      { key: 'notes/empty', valueBase64: '' },
      { key: 'notes/rewritten', valueBase64: base64('first text'), ftsText: 'abandoned wording' },
      { key: 'notes/deleted', valueBase64: base64('gone tomorrow'), ftsText: 'abandoned wording' },
      { key: 'files/large', valueBase64: base64(large('one')), ftsText: 'one large file' },
      { key: 'files/deleted', valueBase64: base64(large('gone')) },
      { key: 'files/shrinks', valueBase64: base64(large('shrinks')) },
      ...Array.from({ length: 100 }, (_, index) => ({ key: `many/${String(index)}`, valueBase64: base64('x') })),
    ],
  });
  const shared = await upload('private-archive', large('one'));
  await archive.batchPut({
    entries: [
      { key: 'notes/unicode', valueBase64: base64('same key, other namespace'), ftsText: 'other namespace' },
      { key: 'files/shared', blobSha256: shared, ftsText: 'shared bytes' },
    ],
  });
  await upload('default', STAGED);
}

/** After the daily copy, so an hourly one takes it. */
async function secondDay(): Promise<void> {
  const files = store('default');
  await files.batchPut({
    entries: [
      { key: 'notes/rewritten', valueBase64: base64('second text'), ftsText: 'current wording 当前' },
      { key: 'files/shrinks', valueBase64: base64('small') },
      { key: 'files/new', valueBase64: base64(large('two')) },
    ],
  });
  await files.batchDelete({ keys: ['notes/deleted', 'files/deleted'] });
}

/** The large values as a caller reads them: from the disk or, once the disk dropped them, from Storage. */
async function readBlobs(rows: readonly Record<string, unknown>[]): Promise<string[]> {
  const read = [];
  for (const { namespace, key, blob_sha256: digest } of rows) {
    const answer = await blob(namespace as Namespace, String(digest));
    const bytes = new Uint8Array(await answer.arrayBuffer());
    read.push(rowText({ namespace, key, status: answer.status, sha256: sha256(bytes) }));
  }
  return read;
}

async function tables(): Promise<Tables> {
  const database = new DatabaseSync(join(running().service.dataDir, 'kv.db'), { readOnly: true });
  const all = (query: string) => database.prepare(query).all() as Record<string, unknown>[];
  try {
    const found: Tables = new Map([
      ['kv_entries', all('SELECT * FROM kv_entries').map(rowText)],
      ['kv_fts', all('SELECT * FROM kv_fts').map(rowText)],
      ['kv_blobs', all(`SELECT sha256, size_bytes FROM kv_blobs WHERE sha256 IN (${NAMED})`).map(rowText)],
      ['kv_blobs on this disk', all('SELECT * FROM kv_blobs').map(rowText)],
      ['kv_namespace_blobs', all(`SELECT * FROM kv_namespace_blobs WHERE sha256 IN (${NAMED})`).map(rowText)],
      ['blobs no entry names', all(`SELECT sha256 FROM kv_blobs WHERE sha256 NOT IN (${NAMED})`).map(rowText)],
      ['kv_changelog', all('SELECT * FROM kv_changelog').map(rowText)],
      ['kv_meta', all('SELECT * FROM kv_meta').map(rowText)],
      ['blobs/', await readBlobs(all('SELECT * FROM kv_entries WHERE blob_sha256 IS NOT NULL'))],
    ]);
    const names = all("SELECT name FROM sqlite_schema WHERE type = 'table'").map(({ name }) => String(name));
    for (const name of names)
      if (!/^(?:sqlite_|kv_fts_)/u.test(name) && !found.has(name))
        found.set(name, all(`SELECT * FROM "${name}"`).map(rowText));
    return found;
  } finally {
    database.close();
  }
}

/** What Kubernetes does until it succeeds: the init container, then the server. */
async function startPod(): Promise<void> {
  const { service } = running();
  succeeded(await service.run(['restore']));
  await service.restart();
}

export const kvStore: AppRebuild = {
  name: 'kv-store',
  namespace: 'kv-copies',
  async fill(account) {
    machine = await newMachine(account, REPORT_KEYS.old);
    const { service } = machine;
    await startPod();
    await firstDay();
    succeeded(await service.run(BACKUP));
    await secondDay();
    succeeded(await service.run(FLUSH));
    // Exercise lazy-fetch from Storage before Storage's daily backup and keep both live blobs (600 KB < 1 MB) cached
    // locally so the read-only pre-rebuild snapshot does not mutate Storage's usage_daily counters after backup.
    const fetched = await blob('default', sha256(large('one')));
    expect(fetched.status).toBe(200);
    await fetched.arrayBuffer();
  },
  newest(keys) {
    const manifests = keys.filter((key) => /^manifests\/.*-(?:base|delta)\.json$/u.test(key)).sort();
    const newest = manifests.at(-1);
    if (newest === undefined) return undefined;
    const time = Date.parse(newest.replace(/^manifests\/(\d{4}-\d{2}-\d{2}T\d{2})(\d{2})(\d{2})Z-.*$/u, '$1:$2:$3Z'));
    // The Go job stamped the manifest on the machine clock, before SERVICE_TEST_TIME's offset.
    return { backup: newest, time: time + AHEAD_MS };
  },
  tables,
  async early(account) {
    machine = await newMachine(account, REPORT_KEYS.fresh);
    await expect(startPod()).rejects.toThrow('the command ended with');
  },
  async restored() {
    await startPod();
    return true;
  },
  async works(account) {
    const files = store('default');
    const { items } = await files.batchGet({ keys: ['notes/unicode', 'notes/rewritten', 'files/shrinks'] });
    expect(items.map(({ valueBase64 = '' }) => Buffer.from(valueBase64, 'base64').toString())).toEqual([
      '价格 №1 🙂 "引号"\n\u0000 end',
      'second text',
      'small',
    ]);
    expect((await files.searchText({ query: 'current wording' })).hits.map(({ key }) => key)).toEqual([
      'notes/rewritten',
    ]);
    expect((await files.searchText({ query: 'abandoned' })).hits).toEqual([]);
    // Its caller goes on where it was: what the store says about the staged bytes must be true.
    const staged = { key: 'files/staged', blobSha256: sha256(STAGED) };
    const [known] = (await files.statBlobs({ sha256s: [staged.blobSha256] })).stats;
    if (known?.known !== true) await upload('default', STAGED);
    await files.batchPut({ entries: [staged, { key: 'notes/new', valueBase64: base64('written on the new VPS') }] });
    expect((await blob('default', staged.blobSha256)).status).toBe(200);
    // The copies go on from the restored one, and the next machine gets both.
    const { service } = running();
    succeeded(await service.run(FLUSH));
    await service.dispose();
    machine = await newMachine(account, REPORT_KEYS.fresh);
    await startPod();
    expect((await store('default').batchGet({ keys: ['notes/new', 'files/staged'] })).missingKeys).toEqual([]);
    succeeded(await running().service.run(BACKUP));
  },
  lost: {
    'blobs no entry names':
      'an upload its caller had not used yet, or the bytes of a value since replaced: the store says it does not know them, and whoever needs them uploads them again',
    'kv_blobs on this disk': 'which large values lie on this disk and when they were last read; they are fetched again',
    kv_changelog:
      'the writes since the last daily copy: they came back as entries, and new ones are numbered after them',
    kv_meta: 'the base the next hourly copy builds on, set anew by the restore',
  },
  async end() {
    await machine?.service.dispose();
    machine = undefined;
  },
};
