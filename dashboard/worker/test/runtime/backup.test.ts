/**
 * HomeState's backup (src/backup.ts) and restore (src/restore.ts) through the real Worker in workerd, with its bucket
 * bound: a tick arms the Alarm, which backs every table up to the local bucket on the wall clock; GetBackupStatus reports
 * it; a restore into a store with rows is refused; an empty Home (another environment, as after a disaster) whose bucket
 * holds the backup's objects restores them by itself, refuses every other call until it is done, verifies every table,
 * moves its attention sequence and its item numbers past the backup's and backs itself up at once; a backup of a release
 * before the errors' cards restores too, its open items started anew; its monthly drill
 * restores the newest backup into the scratch object, which empties itself; and an object the Worker does not route to
 * keeps its Alarm off. Ticks and owner requests keep their pinned instants (flows.ts); only the Alarm runs on the wall
 * clock, so these tests wait for it. Synthetic data only.
 */
import { createHash } from 'node:crypto';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { gunzipSync, gzipSync } from 'node:zlib';
import type { ReadHomeResponse } from '@ziyixi/proto/dashboard/mcp/v1/home_service_wire';
import { BackupStatusSchema } from '@ziyixi/proto/common/backup/v1/backup_pb';
import type { BackupStatus } from '@ziyixi/proto/common/backup/v1/backup_wire';
import type { OpsStatus } from '@ziyixi/proto/ops/v1/ops_wire';
import { parseStatus } from '@ziyixi/proto/rpc-status';
import type { Miniflare } from 'miniflare';
import { afterEach, expect, it } from 'vitest';
import { expectWire } from '../wire-conformance.ts';
import { answerProbes, NOW, PATHS, startFlows, type FlowHarness } from './flows.ts';
import { fixture } from './harness.ts';

const STATUS = '/api/v1/backupStatus';
const RESTORE = '/api/v1/backupStatus:restoreBackup';
const HOUR = 3_600_000;
// The backup's layout and the restore's gap, pinned here (src/backup.ts, src/restore.ts run in workerd, not in this
// Node suite): bump the schema version with any change of the tables below, or of the ones a backup leaves out.
const FORMAT = 'home-backup-v1';
const SCHEMA_VERSION = 9;
const LATEST = 'latest.json';
const MANIFEST = 'manifest.json';
const ATTENTION_SEQUENCE_GAP = 1_000_000;
const ITEM_NUMBER_GAP = 10_000;
// The restore drill's scratch object (@ziyixi/backup-kit drill.ts DRILL_OBJECT).
const DRILL_OBJECT = 'restore-drill-own';
const harnesses: FlowHarness[] = [];
const folders: string[] = [];
afterEach(async () => {
  await Promise.all(harnesses.splice(0).map((harness) => harness.dispose()));
  await Promise.all(folders.splice(0).map((folder) => rm(folder, { recursive: true, force: true })));
});

interface Manifest {
  format: string;
  schema_version: number;
  created_at: string;
  tables: {
    name: string;
    columns: string[];
    rows: number;
    sequence: number | null;
    parts: { key: string; rows: number; sha256: string }[];
  }[];
  excluded: { tables: string[] };
}

/** The bucket of HomeState's binding, as Miniflare gives it to the test. */
type Bucket = Awaited<ReturnType<Miniflare['getR2Bucket']>>;

async function start(persist?: string): Promise<{ home: FlowHarness; bucket: Bucket }> {
  const home = await startFlows({ backups: true, ...(persist === undefined ? {} : { persist }) });
  harnesses.push(home);
  answerProbes(home);
  return { home, bucket: await home.mf.getR2Bucket('BACKUPS', 'home') };
}

/**
 * A Home that is not new: the rows of the ticks up to `at`, from before its bucket was bound. It has no backup yet, so
 * its next tick arms the Alarm for one.
 */
async function startUsed(at: number): Promise<{ home: FlowHarness; bucket: Bucket }> {
  const folder = await mkdtemp(join(tmpdir(), 'home-backup-'));
  folders.push(folder);
  const before = await startFlows({ persist: folder });
  answerProbes(before);
  // A degraded app: the first tick records attention occurrences, and its error stood its card's half hour at the second.
  await before.answer('mail-hero', 'status', {
    value: (await fixture('OpsStatus/mail-hero-degraded.json')) as OpsStatus,
  });
  await before.tick(at - HOUR / 2);
  await before.tick(at);
  await before.dispose();
  return start(folder);
}

async function backupStatus(home: FlowHarness): Promise<BackupStatus> {
  const response = await home.fetch(STATUS);
  expect(response.status).toBe(200);
  return JSON.parse(expectWire(BackupStatusSchema, await response.text())) as BackupStatus;
}

/** Waits, on the wall clock the Alarm runs on, until the backup status satisfies `ready`. */
async function until(home: FlowHarness, ready: (status: BackupStatus) => boolean): Promise<BackupStatus> {
  for (let attempt = 0; attempt < 150; attempt++) {
    const status = await backupStatus(home);
    if (ready(status)) return status;
    await new Promise((resolve) => setTimeout(resolve, 200));
  }
  throw new Error('the Alarm did not get there');
}

async function reason(response: Response): Promise<string | undefined> {
  return parseStatus(response.status, await response.json())?.reason;
}

async function json(bucket: Bucket, key: string): Promise<unknown> {
  const object = await bucket.get(key);
  if (!object) throw new Error(`Missing ${key}`);
  return object.json();
}

/** A backup's rows by table, every part checked against its SHA-256 and row count. */
async function backupRows(
  bucket: Bucket,
  prefix: string,
): Promise<{ manifest: Manifest; rows: Record<string, unknown[][]> }> {
  const manifest = (await json(bucket, `${prefix}${MANIFEST}`)) as Manifest;
  const rows: Record<string, unknown[][]> = {};
  for (const table of manifest.tables) {
    rows[table.name] = [];
    for (const part of table.parts) {
      const object = await bucket.get(part.key);
      if (!object) throw new Error(`Missing ${part.key}`);
      const data = new Uint8Array(await object.arrayBuffer());
      expect(createHash('sha256').update(data).digest('hex'), part.key).toBe(part.sha256);
      expect(object.customMetadata?.sha256).toBe(part.sha256);
      const lines = gunzipSync(data).toString('utf8').split('\n').filter(Boolean);
      expect(lines).toHaveLength(part.rows);
      rows[table.name]?.push(...lines.map((line) => JSON.parse(line) as unknown[]));
    }
    expect(rows[table.name]?.length, table.name).toBe(table.rows);
  }
  return { manifest, rows };
}

/** Copies every object of `from` to `to` with its metadata, but `skip`. */
async function copyObjects(from: Bucket, to: Bucket, skip: string): Promise<void> {
  for (const { key } of (await from.list()).objects) {
    const object = await from.get(key);
    if (!object || key === skip) continue;
    await to.put(key, await object.arrayBuffer(), { customMetadata: object.customMetadata ?? {} });
  }
}

/** Copies the object `key` of `from` to `to` with its metadata. */
async function copyObject(from: Bucket, to: Bucket, key: string): Promise<void> {
  const object = await from.get(key);
  if (!object) throw new Error('missing part');
  await to.put(key, await object.arrayBuffer(), { customMetadata: object.customMetadata ?? {} });
}

/** A backup's rows of `name` as objects by column. */
function records({ manifest, rows }: Awaited<ReturnType<typeof backupRows>>, name: string): Record<string, unknown>[] {
  const columns = manifest.tables.find((table) => table.name === name)?.columns ?? [];
  return (rows[name] ?? []).map((row) => Object.fromEntries(columns.map((column, index) => [column, row[index]])));
}

/** What the errors' cards brought to the inbox's table: a release before them has none of these columns. */
const CARD_COLUMNS = ['handler', 'cause', 'openings', 'retry_at', 'report'];
/** The ops rounds' table of the releases before the cards, with one round. */
const OLD_ROUNDS = {
  columns: ['rowid', 'lease_id', 'token_hash', 'slot', 'started_at', 'expires_at', 'ended_at', 'outcome'],
  rows: [[1, 'l-synthetic', 'a'.repeat(64), NOW - 2 * HOUR, NOW - 2 * HOUR, NOW - HOUR, NOW - 2 * HOUR, 'ok']],
};

/**
 * Writes the backup `prefix` of `from` to `to` as a release before the cards made it (schema version 8): its first item
 * waits for the owner's approval, a second one was approved, a third is the retired self-test's, and it holds an ops
 * round and the rounds' incidents.
 */
async function copyAsOld(from: Bucket, to: Bucket, prefix: string): Promise<void> {
  const { manifest, rows } = await backupRows(from, prefix);
  const items = manifest.tables.find((table) => table.name === 'ops_items');
  const [first] = records({ manifest, rows }, 'ops_items');
  if (items === undefined || first === undefined) throw new Error('no synthetic item');
  const plan = JSON.stringify({ conclusion: 'Synthetic: a plan nobody reads any more.' });
  const old = [
    { ...first, state: 'needs_owner', plan },
    { ...first, rowid: 2, number: 2, app: 'todofy', state: 'approved_pending_fix', plan, approved: '{"at":1}' },
    { ...first, rowid: 3, number: 3, app: 'dashboard', code: 'ops_selftest', state: 'in_progress' },
  ];
  const columns = items.columns.filter((column) => !CARD_COLUMNS.includes(column));
  const [top] = rows.state?.slice(-1) ?? [];
  const written = [
    ...manifest.tables.map((table) =>
      table.name === 'ops_items'
        ? {
            ...table,
            columns,
            sequence: 3,
            rows: old.map((item: Record<string, unknown>) => columns.map((c) => item[c])),
          }
        : table.name === 'state'
          ? { ...table, rows: [...(rows.state ?? []), [Number(top?.[0]) + 1, 'ops_incidents', '{}', NOW - HOUR]] }
          : { ...table, rows: rows[table.name] ?? [] },
    ),
    { name: 'ops_rounds', sequence: null, ...OLD_ROUNDS },
  ];
  const tables: Manifest['tables'] = [];
  for (const table of written) {
    const data = gzipSync(table.rows.map((row) => `${JSON.stringify(row)}\n`).join(''));
    const sha256 = createHash('sha256').update(data).digest('hex');
    const key = `${prefix}tables/${table.name}/00001.ndjson.gz`;
    await to.put(key, data, { customMetadata: { sha256 } });
    tables.push({ ...table, rows: table.rows.length, parts: [{ key, rows: table.rows.length, sha256 }] });
  }
  const excluded = { tables: ['ops_tokens', 'passkey_challenges', 'passkeys'] };
  await to.put(`${prefix}${MANIFEST}`, JSON.stringify({ ...manifest, schema_version: 8, tables, excluded }));
  await to.put(LATEST, JSON.stringify({ key: prefix }));
}

/** The attention sequence's head in a backup's `state` rows ([rowid, key, doc, updated_at]), 0 without one. */
function sequenceHead(state: unknown[][] | undefined): number {
  return Number(state?.find((row) => row[1] === 'attention_sequence')?.[2] ?? 0);
}

it('backs HomeState up from its Alarm and restores the newest backup into an empty Home, which then backs itself up', async () => {
  const source = await startUsed(NOW - HOUR);
  // Nothing before a tick: the Alarm is armed by the first tick after the release that bound the bucket.
  expect(await backupStatus(source.home)).toEqual({
    name: 'backupStatus',
    state: 'never',
    second_copy: { state: 'not_configured' },
  });
  await source.home.tick(NOW - HOUR);
  const backed = await until(source.home, (status) => status.state === 'succeeded');
  const last = backed.last_backup ?? '';
  expect(last).toMatch(/^backups\/\d{4}-\d{2}-\d{2}T\d{6}Z\/$/);
  expect(await json(source.bucket, LATEST)).toEqual({ key: last });
  const { manifest, rows } = await backupRows(source.bucket, last);
  expect(manifest).toMatchObject({
    format: FORMAT,
    schema_version: SCHEMA_VERSION,
    excluded: { tables: ['ops_rounds', 'ops_tokens', 'passkey_challenges', 'passkeys'] },
  });
  // HomeState's tables, all of them.
  expect(manifest.tables.map((table) => [table.name, table.columns])).toEqual([
    [
      'attention_occurrences',
      ['rowid', 'key', 'name', 'source', 'code', 'target', 'signature', 'etag', 'dismissed_at', 'occurrence_seq'],
    ],
    [
      'canary_runs',
      [
        'rowid',
        'run_id',
        'kind',
        'day',
        'phase',
        'outcome',
        'stage',
        'code',
        'event_id',
        'created_at',
        'queued_at',
        'delivered_at',
        'completed_at',
        'finished_at',
        'deadline_at',
        'doc',
        'canary_id',
      ],
    ],
    ['guard_applied', ['rowid', 'app', 'input', 'state', 'last_call_at', 'last_error', 'consecutive_failures']],
    ['item_since', ['rowid', 'key', 'since']],
    [
      'ops_audit',
      ['rowid', 'at', 'via', 'lease_id', 'request_id', 'item', 'rule_id', 'op', 'params', 'result', 'verify'],
    ],
    ['ops_fix_locks', ['rowid', 'item', 'lock_id', 'token_hash', 'taken_at', 'expires_at', 'approval', 'ci_failures']],
    [
      'ops_items',
      [
        'rowid',
        'number',
        'app',
        'code',
        'object',
        'severity',
        'state',
        'etag',
        'signature',
        'active',
        'first_seen',
        'opened_at',
        'critical_at',
        'last_seen',
        'state_at',
        'attempts',
        'harmless_until',
        'shelved_until',
        'reason',
        'evidence',
        'plan',
        'approved',
        'owner_note',
        'expects',
        'linked_to',
        'linked_until',
        'handler',
        'cause',
        'openings',
        'retry_at',
        'report',
      ],
    ],
    ['ops_requests', ['rowid', 'request_id', 'at', 'digest', 'class', 'ok', 'result']],
    [
      'ops_runs',
      [
        'rowid',
        'run_id',
        'at',
        'via',
        'lease_id',
        'request_id',
        'item',
        'rule_id',
        'kind',
        'app',
        'op',
        'tier',
        'undo',
        'target',
        'until',
        'params',
        'undo_of',
        'undone_at',
        'state',
        'baseline',
        'next_at',
        'calls',
        'sends',
        'code',
        'started_at',
        'finished_at',
        'effect_until',
        'counters',
      ],
    ],
    ['state', ['rowid', 'key', 'doc', 'updated_at']],
    ['status_days', ['rowid', 'day', 'doc']],
    ['usage_days', ['rowid', 'quota', 'day', 'used', 'read_at', 'doc']],
    ['usage_windows', ['rowid', 'id', 'quota', 'starts_at', 'ends_at', 'extra', 'via', 'run_id', 'created_at']],
    ['website_sync_requests', ['rowid', 'request_id', 'at', 'answer']],
  ]);
  const head = sequenceHead(rows.state);
  expect(head).toBeGreaterThan(0);
  // The ticks opened the degraded app's error as the inbox's first item.
  const items = manifest.tables.find((table) => table.name === 'ops_items');
  expect(items?.rows).toBeGreaterThan(0);
  expect(items?.sequence).toBe(items?.rows);
  // A store with rows is never a restore's target.
  const refused = await source.home.post(RESTORE, { backup: '' });
  expect(refused.status).toBe(400);
  expect(await reason(refused)).toBe('STORE_NOT_EMPTY');

  // A new, empty Home whose bucket holds the backup's objects, but one part: its restore starts by itself and stops there.
  const target = await start();
  const missing = manifest.tables.find((table) => table.name === 'state')?.parts[0]?.key ?? '';
  await copyObjects(source.bucket, target.bucket, missing);
  await target.home.tick(NOW - HOUR);
  const stopped = await until(target.home, (status) => status.restore?.error_code === 'part_missing');
  expect(stopped.restore).toMatchObject({ backup: last, state: 'running' });
  expect(stopped.restore?.end_time).toBeUndefined();
  // Until it is done every other call is refused (the private read too: test/restore.test.ts), and a tick only asks the
  // apps for their status, which wakes one that is new as well.
  for (const path of [PATHS.home, PATHS.ops])
    expect(await reason(await target.home.fetch(path))).toBe('RESTORE_RUNNING');
  expect(await reason(await target.home.post(PATHS.refreshHome, {}))).toBe('RESTORE_RUNNING');
  expect(await reason(await target.home.post(RESTORE, { backup: 'backups/2020-01-01T000000Z/' }))).toBe(
    'RESTORE_RUNNING',
  );
  await target.home.called();
  await target.home.tick(NOW);
  expect(await target.home.called()).toEqual(['mail-hero.status', 'todofy.status']);

  // The part is back; the owner's call resumes at once.
  await copyObject(source.bucket, target.bucket, missing);
  const resumed = await target.home.post(RESTORE, { backup: '' });
  expect(resumed.status).toBe(200);
  const running = JSON.parse(expectWire(BackupStatusSchema, await resumed.text())) as BackupStatus;
  expect(running.restore).toMatchObject({ backup: last, state: 'running' });
  const done = await until(target.home, (status) => status.restore?.state === 'succeeded');
  expect(done.restore?.error_code).toBeUndefined();
  expect(done.restore?.loaded_part_count).toBe(done.restore?.part_count);
  // The wire profile leaves a count of 0 out.
  expect(done.restore?.tables).toEqual(
    manifest.tables.map((table) =>
      table.rows === 0
        ? { table: table.name }
        : { table: table.name, expected_row_count: table.rows, restored_row_count: table.rows },
    ),
  );

  // The restored Home backs itself up at once: the same rows, but its attention sequence moved past the backup's.
  const again = await until(target.home, (status) => status.state === 'succeeded');
  const restored = await backupRows(target.bucket, again.last_backup ?? '');
  expect(sequenceHead(restored.rows.state)).toBe(head + ATTENTION_SEQUENCE_GAP);
  const others = (state: unknown[][] | undefined) => state?.filter((row) => row[1] !== 'attention_sequence');
  expect({ ...restored.rows, state: others(restored.rows.state) }).toEqual({ ...rows, state: others(rows.state) });
  // And its item numbers past the backup's by their gap, in workerd's SQLite too.
  expect(restored.manifest.tables.find((table) => table.name === 'ops_items')?.sequence).toBe(
    (items?.sequence ?? 0) + ITEM_NUMBER_GAP,
  );
  // A cursor the lost Home may have handed out after its backup is behind the restored head, never ahead of it.
  const namespace = await target.home.mf.getDurableObjectNamespace('HOME', 'home');
  const stub = namespace.get(namespace.idFromName('home-v1')) as unknown as {
    readHome(after: number, at: number): Promise<ReadHomeResponse>;
  };
  const read = await stub.readHome(head + 5, NOW);
  expect(read.head_seq).toBeGreaterThanOrEqual(head + ATTENTION_SEQUENCE_GAP);
  for (const occurrence of read.attention) expect(occurrence.occurrence_seq).toBeGreaterThan(head + 5);
  expect((await target.home.view('home')).status).toBe(200);
}, 120_000);

it('restores a backup of a release before the cards: its open items start anew, without its rounds', async () => {
  const source = await startUsed(NOW - HOUR);
  await source.home.tick(NOW - HOUR);
  const backed = await until(source.home, (status) => status.state === 'succeeded');
  const target = await start();
  await copyAsOld(source.bucket, target.bucket, backed.last_backup ?? '');
  await target.home.tick(NOW - HOUR);
  const done = await until(target.home, (status) => status.restore?.state === 'succeeded');
  expect(done.restore?.tables?.map((table) => table.table)).not.toContain('ops_rounds');
  // The restored Home's own first backup shows what it holds.
  const again = await until(target.home, (status) => status.state === 'succeeded');
  const restored = await backupRows(target.bucket, again.last_backup ?? '');
  expect(restored.manifest.schema_version).toBe(SCHEMA_VERSION);
  expect(restored.manifest.tables.map((table) => table.name)).not.toContain('ops_rounds');
  const items = records(restored, 'ops_items');
  expect(items.map((item) => [item.number, item.app, item.state])).toEqual([
    [1, 'mail-hero', 'new'],
    [2, 'todofy', 'new'],
  ]);
  for (const item of items)
    expect(item).toMatchObject({
      plan: null,
      approved: null,
      handler: null,
      report: null,
      openings: JSON.stringify([item.opened_at]),
    });
  expect(restored.manifest.tables.find((table) => table.name === 'ops_items')?.sequence).toBe(3 + ITEM_NUMBER_GAP);
  expect(records(restored, 'state').map((doc) => doc.key)).not.toContain('ops_incidents');
  // The next tick decides by the cards who has an open item.
  await target.home.tick(NOW);
  const inbox = (await (await target.home.fetch('/api/v1/opsInbox')).json()) as { items: { name: string }[] };
  expect(inbox.items).toMatchObject([
    { name: 'opsItems/M-1', state: 'new', handler: 'claude' },
    { name: 'opsItems/M-2', state: 'new', handler: 'claude' },
  ]);
}, 120_000);

it("drills its newest backup in the scratch object with Home's own restore, which empties itself", async () => {
  const { home } = await startUsed(NOW - HOUR);
  await home.tick(NOW - HOUR);
  const backed = await until(home, (status) => status.state === 'succeeded');
  const namespace = await home.mf.getDurableObjectNamespace('HOME', 'home');
  // Its refusals (only the scratch answers the drill's calls, which answers no other) are in test/restore.test.ts: the
  // test's own stubs cannot read a rejected call.
  type Drill = {
    drillState(): Promise<{
      drill?: true;
      phase: string;
      backup: string;
      error_code: string;
      verification: { name: string; ok: boolean }[] | null;
    } | null>;
  };
  const scratch = namespace.get(namespace.idFromName(DRILL_OBJECT)) as unknown as Drill;
  // After the backup's verification, Home's Alarm starts a drill there; the scratch's own Alarm restores and verifies.
  let state = null as Awaited<ReturnType<Drill['drillState']>>;
  for (let attempt = 0; attempt < 150 && state?.phase !== 'done'; attempt++) {
    state = await scratch.drillState();
    if (state?.phase !== 'done') await new Promise((resolve) => setTimeout(resolve, 200));
  }
  expect(state).toMatchObject({ drill: true, phase: 'done', backup: backed.last_backup, error_code: '' });
  expect(state?.verification?.length).toBeGreaterThan(0);
  expect(state?.verification?.map((check) => check.ok).every(Boolean)).toBe(true);
}, 120_000);

it('keeps the Alarm of an object the Worker does not route to off', async () => {
  const { home, bucket } = await start();
  const namespace = await home.mf.getDurableObjectNamespace('HOME', 'home');
  const retired = namespace.get(namespace.idFromName('home-v0')) as unknown as {
    tick(at: number): Promise<{ ran: boolean }>;
    backupStatus(): Promise<BackupStatus>;
  };
  // Its tick arms the Alarm (nothing known of a backup yet: due at once); the Alarm finds the object retired and stops.
  expect(await retired.tick(NOW)).toEqual({ ran: false });
  for (let attempt = 0; attempt < 15; attempt++) {
    expect((await retired.backupStatus()).state).toBe('never');
    await new Promise((resolve) => setTimeout(resolve, 200));
  }
  expect((await bucket.list()).objects).toEqual([]);
}, 60_000);
