// The newest snapshot's second copy without workerd (src/second-copy.ts): a snapshot manifest as the shared
// copy reads it (object files first, each to its path under objects/ and copied once, then the other files under the
// snapshot's prefix), the newest snapshot the runner completed, and what Ops reports (counters and the two warnings,
// nothing when not configured), read back strictly with the contract's rules, and the copy's rolling retention against
// an in-memory namespace. native-second-copy-runtime.test.mjs runs the copy in workerd. Synthetic manifests only.
import test from 'node:test';
import assert from 'node:assert/strict';
import * as ops from '@ziyixi/proto/ops/v1/ops_pb';
import { fromWire } from '@ziyixi/proto/wire-json';
import { contentHashOf, COPY_KEY } from '@ziyixi/backup-copy';
import { MemoryKv } from '@ziyixi/backup-copy/testing';
import { buildStatus } from '../src/ops-core.ts';
import {
  copyObjects,
  cutSeq,
  KEEP_SNAPSHOTS,
  LINEAGE_HOLD_MS,
  MAX_CLEANUP_BYTES,
  MAX_RETIRED,
  NEWEST_KEY,
  newestSnapshot,
  OBJECTS_ROOT,
  plan,
  recordNewest,
  RETENTION_INTERVAL_MS,
  RETENTION_KEY,
  RETENTION_RETRY_MS,
  retentionDue,
  retentionHold,
  retentionId,
  runRetention,
  SECOND_COPY_STALE_MS,
  secondCopyFacts,
  sharedObjects,
  SNAPSHOT_PAGES,
} from '../src/second-copy.ts';

const PREFIX = 'snapshots-v2/2026-11-28/00000000-0000-4000-8000-000000000001/';
const OBJECT_A = `objects/${'a'.repeat(64)}.bin`;
const OBJECT_B = `objects/${'b'.repeat(64)}.bin`;
const manifest = (files, extra = {}) =>
  JSON.stringify({ version: 2, format: 'mailhero.native-backup.v2', encrypted: false, ...extra, files });
const FILES = [
  { path: 'control.json', bytes: 10, sha256: '0'.repeat(64), kind: 'control' },
  { path: 'database/messages/0.json', bytes: 20, sha256: '0'.repeat(64), kind: 'database' },
  { path: OBJECT_A, bytes: 30, sha256: '0'.repeat(64), kind: 'object', object_key: 'raw/synthetic.eml' },
  { path: OBJECT_B, bytes: 0, sha256: '0'.repeat(64), kind: 'object', object_key: 'payload/synthetic.json' },
  { path: 'source-manifest.json', bytes: 40, sha256: '0'.repeat(64), kind: 'source_manifest' },
];

test("a snapshot's object files come first, each to its path under objects/ and shared; then its other files", () => {
  assert.equal(OBJECTS_ROOT, 'objects/');
  assert.deepEqual(copyObjects(manifest(FILES), PREFIX), [
    { key: PREFIX + OBJECT_A, target: OBJECT_A, bytes: 30, shared: true },
    { key: PREFIX + OBJECT_B, target: OBJECT_B, bytes: 0, shared: true },
    { key: PREFIX + 'control.json', bytes: 10 },
    { key: PREFIX + 'database/messages/0.json', bytes: 20 },
    { key: PREFIX + 'source-manifest.json', bytes: 40 },
  ]);
  // A mail file whose bytes the bucket keeps for every snapshot is read there, and is the same file in the namespace.
  const hash = 'c'.repeat(64),
    [object] = copyObjects(manifest([{ ...FILES[2], sha256: hash, shared: true }]), PREFIX);
  assert.deepEqual(object, { key: `content/${hash}.bin`, target: OBJECT_A, bytes: 30, shared: true });
  assert.deepEqual([...sharedObjects(manifest(FILES))].sort(), [OBJECT_A, OBJECT_B]);
  for (const text of [
    'not json',
    JSON.stringify({ version: 2, format: 'other', files: [] }),
    JSON.stringify({ version: 1, format: 'mailhero.native-backup.v2', files: [] }),
    manifest('no'),
    manifest([null]),
    manifest([{ path: 'control.json', bytes: -1, kind: 'control' }]),
    manifest([{ path: 'objects/x.bin', bytes: 1, kind: 'object' }]),
    manifest([{ path: `../${OBJECT_A}`, bytes: 1, kind: 'object' }]),
    manifest([{ path: OBJECT_A, bytes: 1, kind: 'object' }]),
    manifest([{ path: OBJECT_A, bytes: 1, kind: 'object', sha256: '../secret', shared: true }]),
  ])
    assert.equal(copyObjects(text, PREFIX), 'manifest_invalid', text);
  assert.deepEqual([...sharedObjects('not json')], []);
});

test('the newest snapshot is the one the runner completed, recorded once', () => {
  const kv = new MemoryKv();
  assert.equal(newestSnapshot(kv), null);
  assert.equal(recordNewest(kv, null), false);
  assert.equal(
    recordNewest(kv, { key: 'snapshots-v2/2026-11-28/x/manifest.json', verified_at: '2026-11-28T04:20:00Z' }),
    false,
  );
  assert.equal(recordNewest(kv, { key: PREFIX + 'manifest.json', verified_at: 'not a time' }), false);
  assert.equal(kv.values.size, 0);
  assert.equal(recordNewest(kv, { key: PREFIX + 'manifest.json', verified_at: '2026-11-28T04:20:00.000Z' }), true);
  assert.deepEqual(newestSnapshot(kv), { prefix: PREFIX, backup_at: Date.parse('2026-11-28T04:20:00.000Z') });
  assert.equal(recordNewest(kv, { key: PREFIX + 'manifest.json', verified_at: '2026-11-28T04:20:00.000Z' }), false);
  assert.ok(kv.values.has(NEWEST_KEY));
});

const NOW = Date.parse('2026-11-29T12:00:00.000Z');
const iso = (offset) => new Date(NOW + offset).toISOString();
const HOUR = 3_600_000;
const env = {
  MAINTENANCE_MODE: 'false',
  FORCE_SEND_PAUSED: 'false',
  INGEST_DAILY_MESSAGE_LIMIT: '300',
  INGEST_DAILY_BYTE_LIMIT: '268435456',
  PUBLIC_HOST: 'mail.example.org',
};
const statusEnv = env;
const coordinator = {
  jobs_pending: 0,
  jobs_failed: 0,
  backup_active: false,
  capacity: { used_bytes: 1000, limit_bytes: 5 * 1024 ** 3 },
  ingest_today: { messages: 4, bytes: 4096 },
  guard: { level: 'normal', reason: null, until: null, set_at: null, deferred: [] },
};
const snapshot = {
  logical_bytes: 900,
  logical_limit_bytes: 5 * 1024 ** 3,
  last_backup_at: iso(-HOUR),
  created_at: iso(-100 * HOUR),
  oldest_pending_at: null,
  parse_failed: 0,
  delivery_failed: 0,
  policy_error: 0,
  current_blocked: 0,
  current_auto_recheck: 0,
  current_paused: 0,
  blocked_waiting: 0,
  blocked_permanent_waiting: 0,
  paused_waiting: 0,
  send_paused: 0,
  forwarding: 1,
};
const status = (copy) => {
  const value = buildStatus({
    time: NOW,
    env,
    coordinator: { ...coordinator, ...(copy === undefined ? {} : { second_copy: copy }) },
    snapshot,
    active: [],
  });
  fromWire(ops.OpsStatusSchema, value, { strict: true });
  return value;
};
const secondCopy = (value) => ({
  counters: Object.fromEntries(Object.entries(value.counters).filter(([name]) => name.startsWith('second_copy'))),
  signals: value.signals
    .filter((signal) => signal.code.startsWith('second_copy'))
    .map((signal) => [signal.severity, signal.code, signal.metrics]),
});

test('Ops: the counters once a copy completed, second_copy_failed with its code, second_copy_stale after 36 hours', () => {
  const kv = new MemoryKv();
  assert.deepEqual(secondCopyFacts({ BACKUP_STORE: {} }, kv).status, 'not_configured');
  // Without the binding, or before the coordinator answers the facts, nothing is reported.
  assert.deepEqual(secondCopy(status(undefined)), { counters: {}, signals: [] });
  assert.deepEqual(secondCopy(status(secondCopyFacts({}, kv))), { counters: {}, signals: [] });
  const copied = {
    status: 'ok',
    copied_at: NOW - HOUR,
    backup_at: NOW - 2 * HOUR,
    code: null,
    since: NOW - 100 * HOUR,
  };
  assert.deepEqual(secondCopy(status(copied)), {
    counters: { second_copy_at_ms: NOW - HOUR, second_copy_backup_at_ms: NOW - 2 * HOUR },
    signals: [],
  });
  assert.equal(status(copied).health, 'ok');
  assert.deepEqual(secondCopy(status({ ...copied, status: 'failed', code: 'storage_error' })).signals, [
    ['warning', 'second_copy_failed', { storage_error: 1 }],
  ]);
  const old = { ...copied, backup_at: NOW - SECOND_COPY_STALE_MS - 1000 };
  assert.deepEqual(secondCopy(status(old)).signals, [
    ['warning', 'second_copy_stale', { age_seconds: SECOND_COPY_STALE_MS / 1000 + 1, has_copy: 1 }],
  ]);
  assert.equal(status(old).health, 'degraded');
  const none = {
    status: 'waiting',
    copied_at: null,
    backup_at: null,
    code: null,
    since: NOW - SECOND_COPY_STALE_MS - 1,
  };
  assert.deepEqual(secondCopy(status(none)), {
    counters: {},
    signals: [['warning', 'second_copy_stale', { has_copy: 0 }]],
  });
  assert.equal(SECOND_COPY_STALE_MS, 36 * HOUR, "backup_stale's own bound (alerts.ts)");
});

// ---- Rolling retention ----

const DAY = 24 * HOUR;
const snapshotPrefix = (day, n = 1) =>
  `snapshots-v2/2026-12-${String(day).padStart(2, '0')}/00000000-0000-4000-8000-${String(n).padStart(12, '0')}/`;
const objectPath = (name) => `objects/${name.repeat(64).slice(0, 64)}.bin`;
const encode = (text) => new TextEncoder().encode(text);

/** An in-memory BackupObjects namespace with Storage's `retire`; revisions as long as Dropbox's when `longRevisions`. */
class Namespace {
  constructor({ longRevisions = false } = {}) {
    this.objects = new Map();
    this.retired = [];
    this.proven = null;
    this.retireFaults = [];
    this.calls = { list: 0, create: 0, get: 0 };
    this.revisions = 0;
    this.longRevisions = longRevisions;
  }
  async put(key, bytes) {
    this.revisions += 1;
    const revision = this.longRevisions ? 'a'.repeat(59) + String(this.revisions % 10) : 'r' + String(this.revisions);
    this.objects.set(key, { bytes, hash: await contentHashOf(bytes), revision });
  }
  metadata(key) {
    const object = this.objects.get(key);
    return { key, revision: object.revision, size_bytes: object.bytes.byteLength, content_hash: object.hash };
  }
  async create(key, sizeBytes, contentHash, body) {
    this.calls.create += 1;
    const bytes = new Uint8Array(await new Response(body).arrayBuffer());
    assert.equal(bytes.byteLength, sizeBytes);
    assert.equal(await contentHashOf(bytes), contentHash);
    if (this.objects.has(key)) throw new Error('REVISION_CONFLICT');
    await this.put(key, bytes);
    return this.metadata(key);
  }
  async list(prefix, cursor, pageSize) {
    this.calls.list += 1;
    const keys = [...this.objects.keys()].filter((key) => key.startsWith(prefix)).sort();
    const from = cursor === '' ? 0 : Number(cursor);
    const size = Math.min(pageSize, 100);
    return {
      objects: keys.slice(from, from + size).map((key) => this.metadata(key)),
      next_cursor: from + size < keys.length ? String(from + size) : '',
    };
  }
  async get(key) {
    this.calls.get += 1;
    const object = this.objects.get(key);
    return object === undefined ? null : { metadata: this.metadata(key), body: new Response(object.bytes).body };
  }
  async provenBackup() {
    return this.proven;
  }
  async retire(manifestId) {
    const fault = this.retireFaults.shift();
    if (fault !== undefined) throw new Error(fault);
    if (this.retired.includes(manifestId)) throw new Error('MANIFEST_REUSED');
    this.retired.push(manifestId);
    return JSON.stringify({ manifest_id: manifestId });
  }
  cleanup(manifestId) {
    return JSON.parse(new TextDecoder().decode(this.objects.get(`.storage-cleanup/${manifestId}.json`).bytes));
  }
}

/** BACKUP_STORE holding the snapshots' manifests. */
class Bucket {
  constructor() {
    this.objects = new Map();
  }
  async get(key) {
    const bytes = this.objects.get(key);
    return bytes === undefined ? null : { arrayBuffer: async () => bytes.slice().buffer };
  }
}

/**
 * Complete copies of `days` (each a manifest naming its own object file and the shared one, a control file and a
 * database page, cut at the intake sequence `seq(day)`), copied the newest; in the namespace and, for the manifests,
 * in BACKUP_STORE.
 */
async function copies(days, { namespace = new Namespace(), extra = [], seq = (day) => 100 * day } = {}) {
  const bucket = new Bucket();
  const kv = new MemoryKv();
  for (const day of days) {
    const prefix = snapshotPrefix(day);
    const files = [
      { path: 'control.json', bytes: 2, sha256: '0'.repeat(64), kind: 'control' },
      { path: 'database/messages/0.json', bytes: 2, sha256: '0'.repeat(64), kind: 'database' },
      { path: objectPath(String(day % 10)), bytes: 2, sha256: '0'.repeat(64), kind: 'object' },
      { path: objectPath('f'), bytes: 2, sha256: '0'.repeat(64), kind: 'object' },
    ];
    for (const file of files) {
      const key = file.kind === 'object' ? file.path : prefix + file.path;
      if (!namespace.objects.has(key)) await namespace.put(key, encode('{}'));
    }
    const bytes = encode(manifest(files, { cut_seq: seq(day) }));
    await namespace.put(prefix + 'manifest.json', bytes);
    bucket.objects.set(prefix + 'manifest.json', bytes);
  }
  for (const key of extra) await namespace.put(key, encode('{}'));
  const newest = snapshotPrefix(Math.max(...days));
  kv.put(NEWEST_KEY, { prefix: newest, backup_at: NOW - HOUR });
  kv.put(COPY_KEY, {
    since: NOW - 100 * DAY,
    copied: { prefix: newest, backup_at: NOW - HOUR, copied_at: NOW - HOUR / 2, objects: 5 },
    failed: null,
    job: null,
  });
  return { env: { BACKUP_STORE: bucket, BACKUP_COPIES: namespace }, kv, namespace, bucket };
}

/** Steps due from `now` until none is: answers the codes logged. */
async function runDue(env, kv, now = NOW, limit = 20) {
  for (let step = 0; step < limit && retentionDue(env, kv, false) <= now; step += 1) await runRetention(env, kv, now);
  return kv.get(RETENTION_KEY);
}

test('retention keeps the newest seven complete snapshots and retires what is older, in key order', () => {
  const listed = (key) => ({ key, revision: 'r1', size_bytes: 1, content_hash: '0'.repeat(64) });
  const days = [1, 2, 3, 4, 5, 6, 7, 8, 9];
  const files = days.flatMap((day) => [
    listed(snapshotPrefix(day) + 'manifest.json'),
    listed(snapshotPrefix(day) + 'control.json'),
  ]);
  files.push(
    listed(snapshotPrefix(1, 2) + 'control.json'),
    listed(snapshotPrefix(30, 3) + 'control.json'),
    listed(objectPath('a')),
  );
  const { kept, retired } = plan(files);
  assert.equal(KEEP_SNAPSHOTS, 7);
  assert.deepEqual(
    kept.map((file) => file.key),
    [9, 8, 7, 6, 5, 4, 3].map((day) => snapshotPrefix(day) + 'manifest.json'),
  );
  // Older snapshots, complete or not, are retired whole; an incomplete newer one and the object files are not.
  assert.deepEqual(
    retired.map((file) => file.key),
    [
      snapshotPrefix(1) + 'control.json',
      snapshotPrefix(1) + 'manifest.json',
      snapshotPrefix(1, 2) + 'control.json',
      snapshotPrefix(2) + 'control.json',
      snapshotPrefix(2) + 'manifest.json',
    ],
  );
  assert.deepEqual(
    plan(files.filter((file) => !file.key.includes('2026-12-01') && !file.key.includes('2026-12-02'))).retired,
    [],
  );
  assert.equal(retentionId(Date.parse('2026-12-10T03:50:12.345Z')), 'retention-20261210t035012z');
  assert.match(retentionId(NOW), /^[a-z0-9][a-z0-9-]{7,63}$/, "Storage's manifest id");
});

test('retention keeps the oldest kept day whole: a name orders snapshots by day, not within one', () => {
  const listed = (key) => ({ key, revision: 'r1', size_bytes: 1, content_hash: '0'.repeat(64) });
  // Day 3 has two snapshots; which is newer its name does not say. Seven by count would cut between them.
  const prefixes = [3, 4, 5, 6, 7, 8, 9]
    .map((day) => snapshotPrefix(day))
    .concat(snapshotPrefix(3, 2), snapshotPrefix(2));
  const { kept, retired } = plan(prefixes.map((prefix) => listed(prefix + 'manifest.json')));
  assert.equal(kept.length, 8);
  assert.ok(kept.some((file) => file.key.startsWith(snapshotPrefix(3, 1))));
  assert.ok(kept.some((file) => file.key.startsWith(snapshotPrefix(3, 2))));
  assert.deepEqual(
    retired.map((file) => file.key),
    [snapshotPrefix(2) + 'manifest.json'],
  );
});

test('a retention job retires old snapshots and the object files no kept one names, through one cleanup manifest', async () => {
  const { env, kv, namespace } = await copies([1, 2, 3, 4, 5, 6, 7, 8, 9], {
    extra: [snapshotPrefix(0, 9) + 'control.json'],
  });
  assert.equal(retentionDue(env, kv, false), 0);
  assert.equal(retentionDue(env, kv, true), Infinity, 'held while a snapshot runs');
  const state = await runDue(env, kv);
  assert.equal(state.job, null);
  assert.deepEqual(state.last, { at: NOW, code: 'retired', manifest_id: retentionId(NOW), entries: 9 });
  assert.equal(state.next_at, NOW + RETENTION_INTERVAL_MS);
  assert.equal(state.objects_pending, false);
  assert.deepEqual(namespace.retired, [retentionId(NOW)]);
  const cleanup = namespace.cleanup(retentionId(NOW));
  assert.deepEqual(Object.keys(cleanup), ['format', 'manifest_id', 'namespace', 'created_at', 'roots', 'entries']);
  assert.equal(cleanup.format, 'storage-cleanup-v1');
  assert.equal(cleanup.namespace, 'mail-hero-copies');
  assert.equal(cleanup.created_at, new Date(NOW).toISOString());
  assert.deepEqual(
    cleanup.roots,
    [9, 8, 7, 6, 5, 4, 3].map((day) => ({
      namespace: 'mail-hero-copies',
      key: snapshotPrefix(day) + 'manifest.json',
      revision: namespace.metadata(snapshotPrefix(day) + 'manifest.json').revision,
    })),
  );
  // The days' own object files are named by their day's last digit: 1 and 2 are no kept snapshot's; the shared one is.
  assert.deepEqual(
    cleanup.entries,
    [
      snapshotPrefix(0, 9) + 'control.json',
      ...[1, 2].flatMap((day) =>
        ['control.json', 'database/messages/0.json', 'manifest.json'].map((path) => snapshotPrefix(day) + path),
      ),
      objectPath('1'),
      objectPath('2'),
    ].map((key) => namespace.metadata(key)),
  );
  // Nothing more until the next day, and then nothing to retire.
  assert.equal(retentionDue(env, kv, false), NOW + RETENTION_INTERVAL_MS);
});

test('an older proven snapshot remains a cleanup root with its shared objects after local rotation', async () => {
  const { env, kv, namespace, bucket } = await copies([1, 2, 3, 4, 5, 6, 7, 8, 9]);
  namespace.proven = snapshotPrefix(1);
  bucket.objects.delete(namespace.proven + 'manifest.json');
  const state = await runDue(env, kv);
  assert.equal(state.last.code, 'retired');
  assert.equal(state.objects_pending, false);
  const cleanup = namespace.cleanup(retentionId(NOW));
  assert.deepEqual(
    cleanup.roots.map((r) => r.key),
    [9, 8, 7, 6, 5, 4, 3, 1].map((day) => snapshotPrefix(day) + 'manifest.json'),
  );
  assert.deepEqual(
    cleanup.entries.map((e) => e.key),
    [
      snapshotPrefix(2) + 'control.json',
      snapshotPrefix(2) + 'database/messages/0.json',
      snapshotPrefix(2) + 'manifest.json',
      objectPath('2'),
    ],
  );
});

test('a new drill invalidates an in-flight plan and a missing pin prevents retirement', async () => {
  const { env, kv, namespace } = await copies([1, 2, 3, 4, 5, 6, 7, 8, 9]);
  await runRetention(env, kv, NOW);
  assert.ok(kv.get(RETENTION_KEY).job);
  namespace.proven = snapshotPrefix(1);
  await runRetention(env, kv, NOW);
  assert.equal(kv.get(RETENTION_KEY).job, null);
  namespace.proven = snapshotPrefix(10);
  assert.equal((await runDue(env, kv)).last.code, 'proven_missing');
  assert.deepEqual(namespace.retired, []);
});

test('a tied cutoff never pushes an unprotected manifest through the eight-root bound', async () => {
  const { env, kv, namespace } = await copies([1, 2, 3, 4, 5, 6, 7, 8, 9], {
    extra: [snapshotPrefix(3, 2) + 'manifest.json'],
  });
  namespace.proven = snapshotPrefix(1);
  assert.equal((await runDue(env, kv)).last.code, 'too_many_roots');
  assert.deepEqual(namespace.retired, []);
});

test('a changed readback of the pinned manifest cannot retire shared objects', async () => {
  const { env, kv, namespace, bucket } = await copies([1, 2, 3, 4, 5, 6, 7, 8, 9]);
  namespace.proven = snapshotPrefix(1);
  const key = namespace.proven + 'manifest.json';
  bucket.objects.delete(key);
  await runRetention(env, kv, NOW);
  namespace.objects.get(key).bytes = encode('{}');
  assert.equal((await runDue(env, kv)).objects_pending, true);
  assert.ok(namespace.cleanup(retentionId(NOW)).entries.every((e) => e.key.startsWith(snapshotPrefix(2))));
});

test('retention waits for the copy, and drops a job a copy overtook', async () => {
  const { env, kv, namespace } = await copies([1, 2, 3, 4, 5, 6, 7, 8, 9]);
  assert.equal(
    retentionDue({ BACKUP_STORE: env.BACKUP_STORE, BACKUP_COPIES: { list() {}, create() {}, stat() {} } }, kv, false),
    Infinity,
    "without Storage's retire",
  );
  assert.equal(retentionDue({ BACKUP_COPIES: namespace }, kv, false), Infinity);
  const copy = kv.get(COPY_KEY);
  kv.put(COPY_KEY, { ...copy, job: { prefix: snapshotPrefix(10) } });
  assert.equal(retentionDue(env, kv, false), Infinity, 'while a copy runs');
  kv.put(COPY_KEY, {
    ...copy,
    failed: { prefix: snapshotPrefix(10), code: 'storage_error', at: NOW, jobs: 1, offset: 0 },
  });
  assert.equal(retentionDue(env, kv, false), Infinity, 'while the last copy failed');
  kv.put(COPY_KEY, copy);
  kv.put(NEWEST_KEY, { prefix: snapshotPrefix(10), backup_at: NOW });
  assert.equal(retentionDue(env, kv, false), Infinity, 'while the newest snapshot waits for its copy');
  kv.put(NEWEST_KEY, { prefix: snapshotPrefix(9), backup_at: NOW - HOUR });
  await runRetention(env, kv, NOW);
  assert.equal(kv.get(RETENTION_KEY).job.copied, snapshotPrefix(9));
  // A newer snapshot was copied meanwhile: the job is dropped before it lists anything more, and planned again.
  await copies([10], { namespace });
  kv.put(NEWEST_KEY, { prefix: snapshotPrefix(10), backup_at: NOW });
  kv.put(COPY_KEY, { ...copy, copied: { ...copy.copied, prefix: snapshotPrefix(10) } });
  const lists = namespace.calls.list;
  await runRetention(env, kv, NOW);
  assert.equal(kv.get(RETENTION_KEY).job, null);
  assert.equal(namespace.calls.list, lists);
  assert.equal(namespace.calls.create, 0);
});

test('Storage busy: the same manifest is asked again within the hour; a lost answer counts as retired', async () => {
  const { env, kv, namespace } = await copies([1, 2, 3, 4, 5, 6, 7, 8]);
  namespace.retireFaults.push('BUSY');
  let state = await runDue(env, kv);
  assert.equal(state.last.code, 'busy');
  assert.equal(state.next_at, NOW + RETENTION_RETRY_MS);
  assert.equal(state.job.manifest_id, retentionId(NOW));
  assert.equal(namespace.calls.create, 1);
  // The ask lands but its answer is lost; the next ask finds it started.
  namespace.retireFaults.push('UNAVAILABLE');
  state = await runDue(env, kv, NOW + RETENTION_RETRY_MS);
  assert.equal(state.last.code, 'unavailable');
  namespace.retired.push(state.job.manifest_id);
  state = await runDue(env, kv, NOW + 2 * RETENTION_RETRY_MS);
  assert.deepEqual(state.last, {
    at: NOW + 2 * RETENTION_RETRY_MS,
    code: 'retired',
    manifest_id: retentionId(NOW),
    entries: 4,
  });
  assert.equal(namespace.calls.create, 1, 'one manifest');
});

test('without every kept manifest in BACKUP_STORE only snapshots are retired, and object files are checked on a later day', async () => {
  const { env, kv, namespace, bucket } = await copies([1, 2, 3, 4, 5, 6, 7, 8]);
  const kept = bucket.objects.get(snapshotPrefix(5) + 'manifest.json');
  bucket.objects.delete(snapshotPrefix(5) + 'manifest.json');
  let state = await runDue(env, kv);
  assert.equal(state.last.code, 'retired');
  assert.equal(state.objects_pending, true);
  assert.deepEqual(
    namespace.cleanup(retentionId(NOW)).entries.map((entry) => entry.key),
    ['control.json', 'database/messages/0.json', 'manifest.json'].map((path) => snapshotPrefix(1) + path),
  );
  // The next day nothing older is left, but the object files are still to check.
  for (const entry of namespace.cleanup(retentionId(NOW)).entries) namespace.objects.delete(entry.key);
  bucket.objects.set(snapshotPrefix(5) + 'manifest.json', kept);
  state = await runDue(env, kv, NOW + DAY);
  assert.equal(state.last.code, 'retired');
  assert.equal(state.objects_pending, false);
  assert.deepEqual(
    namespace.cleanup(retentionId(NOW + DAY)).entries.map((entry) => entry.key),
    [objectPath('1')],
  );
  state = await runDue(env, kv, NOW + 2 * DAY);
  assert.equal(state.last.code, 'nothing');
  assert.deepEqual(namespace.retired, [retentionId(NOW), retentionId(NOW + DAY)]);
});

test('a manifest holds at most what Storage takes, and the rest follows within the hour', async () => {
  const namespace = new Namespace({ longRevisions: true });
  const extra = Array.from(
    { length: 1100 },
    (_, n) => snapshotPrefix(0, n) + `database/messages/${String(n).padStart(40, '0')}.json`,
  );
  const { env, kv } = await copies([1, 2, 3, 4, 5, 6, 7, 8], { namespace, extra });
  const state = await runDue(env, kv);
  assert.equal(state.last.code, 'retired');
  assert.equal(state.next_at, NOW + RETENTION_RETRY_MS);
  assert.equal(state.objects_pending, true);
  const manifest = namespace.objects.get(`.storage-cleanup/${retentionId(NOW)}.json`);
  assert.ok(manifest.bytes.byteLength <= MAX_CLEANUP_BYTES);
  const entries = namespace.cleanup(retentionId(NOW)).entries;
  assert.ok(entries.length < MAX_RETIRED && entries.length > 0, String(entries.length));
  assert.deepEqual(
    entries,
    extra
      .slice()
      .sort()
      .slice(0, entries.length)
      .map((key) => namespace.metadata(key)),
  );
});

test('snapshots of more files than one step lists are still retired, every one of them', async () => {
  const days = [1, 2, 3, 4, 5, 6, 7, 8, 9];
  const extra = days.flatMap((day) =>
    Array.from({ length: 600 }, (_, n) => snapshotPrefix(day) + `database/receipts/${String(n * 100)}.json`),
  );
  const { env, kv, namespace } = await copies(days, { extra });
  assert.ok(namespace.objects.size > SNAPSHOT_PAGES * 100);
  namespace.proven = snapshotPrefix(1);
  // The first step lists all it may and keeps only one file of each snapshot for the next one.
  await runRetention(env, kv, NOW);
  assert.equal(namespace.calls.list, SNAPSHOT_PAGES);
  const { listing, next_at } = kv.get(RETENTION_KEY);
  assert.equal(next_at, 0, 'due again at once');
  assert.ok(listing.found.length <= days.length);
  let now = NOW;
  for (; namespace.retired.length < 10; now += RETENTION_RETRY_MS) {
    const { last } = await runDue(env, kv, now);
    if (last.code === 'nothing') break;
    assert.equal(last.code, 'retired');
    for (const entry of namespace.cleanup(last.manifest_id).entries) namespace.objects.delete(entry.key);
  }
  const left = new Set([...namespace.objects.keys()].map((key) => key.slice(0, snapshotPrefix(1).length)));
  assert.ok(!left.has(snapshotPrefix(2)));
  for (const day of days.filter((day) => day !== 2)) assert.ok(left.has(snapshotPrefix(day)), String(day));
  assert.equal(
    [...namespace.objects.keys()].filter((key) => key.startsWith(snapshotPrefix(1))).length,
    603,
    'the proven snapshot stays whole',
  );
});

test('a copy that completes while the snapshots are listed starts the listing over', async () => {
  const extra = Array.from({ length: 4100 }, (_, n) => snapshotPrefix(5) + `database/receipts/${String(n * 100)}.json`);
  const { env, kv, namespace } = await copies([1, 2, 3, 4, 5, 6, 7, 8, 9], { extra });
  await runRetention(env, kv, NOW);
  assert.equal(kv.get(RETENTION_KEY).listing.copied, snapshotPrefix(9));
  const next = await copies([3, 4, 5, 6, 7, 8, 9, 10], { namespace });
  for (const [key, bytes] of next.bucket.objects) env.BACKUP_STORE.objects.set(key, bytes);
  kv.put(NEWEST_KEY, next.kv.get(NEWEST_KEY));
  kv.put(COPY_KEY, next.kv.get(COPY_KEY));
  assert.equal((await runDue(env, kv)).last.code, 'retired');
  assert.deepEqual(
    namespace.cleanup(retentionId(NOW)).roots.map((root) => root.key),
    [10, 9, 8, 7, 6, 5, 4].map((day) => snapshotPrefix(day) + 'manifest.json'),
  );
});

test('seven or fewer complete snapshots: nothing is retired, and nothing is written', async () => {
  const { env, kv, namespace } = await copies([3, 4, 5, 6, 7, 8, 9], {
    extra: [snapshotPrefix(1, 1) + 'control.json'],
  });
  const state = await runDue(env, kv);
  assert.equal(state.last.code, 'nothing');
  assert.equal(namespace.calls.create, 0);
  assert.deepEqual(namespace.retired, []);
});

// ---- Another lineage's snapshots ----

test("a manifest's intake sequence, read strictly", () => {
  assert.equal(cutSeq(manifest(FILES, { cut_seq: 42 })), 42);
  assert.equal(cutSeq(manifest(FILES, { cut_seq: 0 })), 0);
  for (const text of [
    'not json',
    manifest(FILES),
    manifest(FILES, { cut_seq: -1 }),
    manifest(FILES, { cut_seq: '42' }),
    manifest(FILES, { cut_seq: 1.5 }),
    JSON.stringify({ version: 1, format: 'mailhero.native-backup.v2', cut_seq: 42, files: [] }),
  ])
    assert.equal(cutSeq(text), null, text);
});

test("on a new account the old account's snapshots are held for 60 days while Ops warns, then retired as before", async () => {
  // Days 1 to 7 from the old account (its intake sequence far higher); 8 and 9 from the new one, which starts again.
  const { env, kv, namespace } = await copies([1, 2, 3, 4, 5, 6, 7, 8, 9], {
    seq: (day) => (day <= 7 ? 50_000 + day : day),
  });
  let state = await runDue(env, kv);
  assert.deepEqual(state.last, { at: NOW, code: 'lineage_changed' });
  assert.deepEqual(state.held, { code: 'lineage_changed', since: NOW });
  assert.equal(state.job, null);
  assert.equal(state.next_at, NOW + RETENTION_INTERVAL_MS);
  assert.deepEqual(namespace.retired, []);
  assert.equal(namespace.calls.create, 0, 'no cleanup manifest');
  assert.equal(namespace.calls.get, 1, 'the newest retired manifest only; the copied one is read from BACKUP_STORE');
  assert.deepEqual(retentionHold(env, kv, NOW), { code: 'lineage_changed', until: NOW + LINEAGE_HOLD_MS });
  assert.equal(retentionHold({ BACKUP_STORE: env.BACKUP_STORE }, kv, NOW), null, 'without the binding nothing is read');
  assert.equal(LINEAGE_HOLD_MS, 60 * DAY);
  // Ops warns with the reason and the days left, and stops once the hold ends.
  const held = (time, hold) => {
    const value = buildStatus({
      time,
      env: statusEnv,
      coordinator: { ...coordinator, second_copy_retention: hold },
      snapshot,
      active: [],
    });
    fromWire(ops.OpsStatusSchema, value, { strict: true });
    return value;
  };
  const warning = held(NOW, retentionHold(env, kv, NOW));
  assert.deepEqual(secondCopy(warning).signals, [
    ['warning', 'second_copy_retention_held', { lineage_changed: 1, hold_days_left: 60 }],
  ]);
  assert.equal(warning.health, 'degraded');
  assert.deepEqual(secondCopy(held(NOW + LINEAGE_HOLD_MS, retentionHold(env, kv, NOW))).signals, []);
  assert.deepEqual(secondCopy(held(NOW, null)).signals, []);
  // The next day the hold keeps its start.
  state = await runDue(env, kv, NOW + DAY);
  assert.deepEqual(state.held, { code: 'lineage_changed', since: NOW });
  assert.deepEqual(namespace.retired, []);
  // Once it ends, the plan retires as before: the two oldest snapshots and the object files only they name.
  state = await runDue(env, kv, NOW + LINEAGE_HOLD_MS);
  assert.equal(state.last.code, 'retired');
  assert.equal(retentionHold(env, kv, NOW + LINEAGE_HOLD_MS), null);
  assert.deepEqual(
    namespace.cleanup(retentionId(NOW + LINEAGE_HOLD_MS)).entries.map((entry) => entry.key),
    [
      ...[1, 2].flatMap((day) =>
        ['control.json', 'database/messages/0.json', 'manifest.json'].map((path) => snapshotPrefix(day) + path),
      ),
      objectPath('1'),
      objectPath('2'),
    ],
  );
  // Storage moved them; with nothing older left the hold is gone.
  for (const entry of namespace.cleanup(retentionId(NOW + LINEAGE_HOLD_MS)).entries)
    namespace.objects.delete(entry.key);
  state = await runDue(env, kv, NOW + LINEAGE_HOLD_MS + DAY);
  assert.equal(state.last.code, 'nothing');
  assert.equal(state.held, undefined);
});

test("the hold outlives the new account's first week: its own snapshots retire none of the old account's", async () => {
  // Days 1 to 7 from the old account; from the eighth on the new account's own, more than are kept: its first is the
  // newest snapshot the plan would retire.
  const { env, kv, namespace } = await copies([1, 2, 3, 4, 5, 6, 7, 8, 9, 10, 11, 12, 13, 14, 15, 16], {
    seq: (day) => (day <= 7 ? 50_000 + day : day),
  });
  const state = await runDue(env, kv);
  assert.deepEqual(state.last, { at: NOW, code: 'lineage_changed' });
  assert.deepEqual(state.held, { code: 'lineage_changed', since: NOW });
  assert.deepEqual(namespace.retired, []);
});

test('a snapshot whose lineage cannot be read is held too; the same lineage cut at a higher sequence is not', async () => {
  for (const [name, change] of [
    [
      "without Storage's get",
      ({ namespace }) => {
        namespace.get = undefined;
      },
    ],
    [
      'the copied manifest not in BACKUP_STORE',
      ({ bucket }) => bucket.objects.delete(snapshotPrefix(9) + 'manifest.json'),
    ],
    [
      'the retired manifest not read back',
      ({ namespace }) => {
        namespace.get = async () => null;
      },
    ],
  ]) {
    const setup = await copies([1, 2, 3, 4, 5, 6, 7, 8, 9]);
    change(setup);
    const state = await runDue(setup.env, setup.kv);
    assert.deepEqual(state.held, { code: 'lineage_unchecked', since: NOW }, name);
    assert.deepEqual(setup.namespace.retired, [], name);
  }
  const unread = await copies([1, 2, 3, 4, 5, 6, 7, 8, 9], { seq: (day) => (day === 2 ? undefined : 100 * day) });
  assert.equal((await runDue(unread.env, unread.kv)).last.code, 'lineage_unchecked', 'a manifest without its sequence');
  // A restored coordinator that carried its intake sequence over: its snapshots retire the old ones at once.
  const restored = await copies([1, 2, 3, 4, 5, 6, 7, 8, 9], {
    seq: (day) => (day <= 7 ? 50_000 + day : 60_000 + day),
  });
  assert.equal((await runDue(restored.env, restored.kv)).last.code, 'retired');
  assert.equal(restored.kv.get(RETENTION_KEY).held, undefined);
});
