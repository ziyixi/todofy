/**
 * The inbox of a release before the errors' cards (src/items/move.ts), in both ways it reaches today's code: HomeState
 * starts on its store, and a restore fills an empty store from its backup (schema 8). Its tables are written here as
 * that release declared them. Synthetic rows only.
 */
import { MANIFEST } from '@ziyixi/backup-kit';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { RETIRED_TABLES } from '../src/guardrails/schema.ts';
import { ITEM_STATES, RETIRED_ITEM_COLUMNS, type Item } from '../src/items/schema.ts';
import { homeBackup, ITEM_NUMBER_GAP, restoreState, restoreStep } from '../src/restore.ts';
import {
  backupJob,
  closeStores,
  dump,
  homeStore,
  json,
  MemoryBucket,
  type Manifest,
  type SqliteStore,
} from './backup-fixture.ts';
import { home } from './home-fixture.ts';
import { DAY, NOW } from './items-fixture.ts';
import { inbox, TICK } from './items-store-fixture.ts';
import { POLICY_RAW } from './ops-policy-fixture.ts';

const OLD_ITEMS = `CREATE TABLE ops_items (
  number INTEGER PRIMARY KEY AUTOINCREMENT, app TEXT NOT NULL, code TEXT NOT NULL, object TEXT NOT NULL,
  severity TEXT NOT NULL CHECK (severity IN ('info','warning','critical')),
  state TEXT NOT NULL CHECK (state IN ('new','in_progress','fixed_pending_verify','closed','harmless','needs_owner','approved_pending_fix','shelved')),
  etag TEXT NOT NULL, signature TEXT NOT NULL, active INTEGER NOT NULL CHECK (active IN (0,1)),
  first_seen INTEGER NOT NULL, opened_at INTEGER NOT NULL, critical_at INTEGER, last_seen INTEGER NOT NULL,
  state_at INTEGER NOT NULL, attempts TEXT NOT NULL, harmless_until INTEGER, shelved_until INTEGER, reason TEXT,
  evidence TEXT NOT NULL CHECK (length(evidence) <= 4096), plan TEXT CHECK (length(plan) <= 16384), approved TEXT,
  owner_note TEXT CHECK (length(owner_note) <= 2048), expects TEXT, linked_to INTEGER, linked_until INTEGER,
  UNIQUE (app, code, object))`;
const OLD_ROUNDS = `CREATE TABLE ops_rounds (
  lease_id TEXT PRIMARY KEY, token_hash TEXT NOT NULL, slot INTEGER NOT NULL, started_at INTEGER NOT NULL,
  expires_at INTEGER NOT NULL, ended_at INTEGER, outcome TEXT NOT NULL)`;
const OLD_TOKENS = `CREATE TABLE ops_tokens (
  hash TEXT PRIMARY KEY, item INTEGER NOT NULL, etag TEXT NOT NULL, issued_at INTEGER NOT NULL,
  expires_at INTEGER NOT NULL, used_at INTEGER)`;

const OPENED = NOW - 3 * DAY;
const NOTE = { text: 'Synthetic: wait for the weekend.', at: OPENED, relayed: true };
const PLAN = JSON.stringify({ conclusion: { text: 'Synthetic.', agent_authored: true } });
/** The old items by number, from M-1: their state then, and what else they held. */
const OLD: readonly [string, string, Record<string, string | number>?][] = [
  ['backup_stale', 'new'],
  ['endpoint_blocked', 'needs_owner', { plan: PLAN, owner_note: JSON.stringify(NOTE) }],
  ['delivery_failed', 'approved_pending_fix', { plan: PLAN, approved: '{"plan_id":"p-1"}' }],
  ['second_copy_stale', 'in_progress'],
  ['parse_failed', 'fixed_pending_verify', { plan: PLAN }],
  ['queue_stuck', 'closed', { active: 0, reason: 'recovered' }],
  ['capacity_90', 'harmless', { harmless_until: NOW + DAY, reason: 'expected' }],
  ['endpoint_paused', 'shelved', { shelved_until: NOW + 2 * DAY, plan: PLAN }],
  ['ops_selftest', 'needs_owner', { app: 'dashboard', plan: PLAN }],
  ['owner_question', 'needs_owner', { app: 'dashboard', object: '00000000-0000-4000-8000-000000000004', active: 0 }],
];

function insert(store: SqliteStore, table: string, row: Record<string, string | number | null>): void {
  const names = Object.keys(row);
  store.database
    .prepare(`INSERT INTO ${table} (${names.join(', ')}) VALUES (${names.map(() => '?').join(', ')})`)
    .run(...Object.values(row));
}

/** A store as that release left it. */
function oldStore(): SqliteStore {
  const store = homeStore();
  store.database.exec('DROP TABLE ops_items');
  for (const table of [OLD_ITEMS, OLD_ROUNDS, OLD_TOKENS]) store.database.exec(table);
  OLD.forEach(([code, state, held], n) => {
    insert(store, 'ops_items', {
      ...{
        app: 'mail-hero',
        code,
        object: '',
        severity: 'warning',
        state,
        etag: `i1-${String(n + 1)}`,
        signature: '[]',
      },
      ...{ active: 1, first_seen: OPENED, opened_at: OPENED, last_seen: NOW, state_at: OPENED, attempts: '[1]' },
      evidence: '{"codes":[],"metrics":{"count":2},"times":{},"ids":{}}',
      ...held,
    });
  });
  const until = { taken_at: OPENED, expires_at: NOW + DAY };
  insert(store, 'ops_fix_locks', { item: 4, lock_id: 'f-1', token_hash: 'x', ...until, approval: 'a', ci_failures: 0 });
  const round = { slot: 1, started_at: OPENED, expires_at: OPENED + 1, ended_at: OPENED, outcome: 'ok' };
  insert(store, 'ops_rounds', { lease_id: 'lease-1', token_hash: 'x', ...round });
  insert(store, 'ops_tokens', { hash: 'x', item: 2, etag: 'i1-2', issued_at: OPENED, expires_at: OPENED + 1 });
  for (const key of ['ops_incidents', 'ops_suggestions', 'repo_layout', 'kept'])
    insert(store, 'state', { key, doc: '{}', updated_at: OPENED });
  return store;
}

const itemsOf = (store: SqliteStore): Item[] => inbox(undefined, store).items.list({ states: ITEM_STATES, limit: 99 });
const tablesOf = (store: SqliteStore) =>
  store.database
    .prepare("SELECT name FROM sqlite_schema WHERE type = 'table'")
    .all()
    .map((row) => row.name);

const columnsOf = (store: SqliteStore): string[] =>
  store.database
    .prepare("SELECT name FROM pragma_table_info('ops_items')")
    .all()
    .map((row) => String(row.name));

/** What must be true of the old items once they are today's, started anew at `at`. */
function expectMoved(store: SqliteStore, at: number): void {
  const items = itemsOf(store);
  // The guardrails' self-test is gone; what waited for the owner, an approval or a fix run starts anew.
  expect(items.map((item) => [item.number, item.state, item.state_at])).toEqual([
    [1, 'new', OPENED],
    [2, 'new', at],
    [3, 'new', at],
    [4, 'new', at],
    [5, 'fixed_pending_verify', OPENED],
    [6, 'closed', OPENED],
    [7, 'harmless', OPENED],
    [8, 'shelved', OPENED],
    [10, 'new', at],
  ]);
  for (const item of items)
    expect(item, item.id).toMatchObject({
      ...{ handler: null, cause: null, retry_at: null, report: null, first_seen: OPENED, opened_at: OPENED },
      openings: [OPENED],
      evidence: { metrics: { count: 2 } },
    });
  // Verdicts, set-asides and the owner's words stay.
  const byNumber = new Map(items.map((item) => [item.number, item]));
  expect(byNumber.get(2)?.owner_note).toEqual(NOTE);
  expect(byNumber.get(6)?.reason).toBe('recovered');
  expect(byNumber.get(7)?.harmless_until).toBe(NOW + DAY);
  expect(byNumber.get(8)?.shelved_until).toBe(NOW + 2 * DAY);
  const { ops_items: rows = [], ops_fix_locks: locks, state = [] } = dump(store.database);
  expect(locks).toEqual([]);
  expect(JSON.stringify(rows)).not.toContain('conclusion');
  expect(JSON.stringify(rows)).not.toContain('plan_id');
  const keys = JSON.stringify(state);
  for (const key of ['ops_incidents', 'ops_suggestions', 'repo_layout']) expect(keys).not.toContain(key);
  expect(keys).toContain('kept');
  expect(tablesOf(store).filter((name) => RETIRED_TABLES.includes(String(name)))).toEqual([]);
  expect(columnsOf(store).filter((name) => RETIRED_ITEM_COLUMNS.includes(name))).toEqual([]);
}

beforeEach(() => {
  vi.useFakeTimers({ now: NOW, toFake: ['Date'] });
  vi.stubGlobal('fetch', () => Promise.resolve(new Response('', { status: 503 })));
});
afterEach(() => {
  closeStores();
  vi.useRealTimers();
  vi.unstubAllGlobals();
});

it("HomeState's start moves an old store once: every open item starts anew, and the next tick hands it out by its card", async () => {
  const store = oldStore();
  const state = home(store, undefined, POLICY_RAW);
  expectMoved(store, NOW);
  await state.tick(NOW + TICK);
  const [, blocked] = itemsOf(store);
  // Mail Hero reports this one; the owner had been asked about it before.
  expect(blocked).toMatchObject({ code: 'endpoint_blocked', state: 'new', handler: 'claude' });
  if (blocked === undefined) return;
  const taken = inbox(undefined, store).items.update(blocked, { state: 'in_progress' });
  // The next start finds today's columns and leaves a repair in progress alone.
  home(store, undefined, POLICY_RAW);
  expect(itemsOf(store)[1]).toEqual(taken);
});

it('moves it again when the old release ran once more, put back over today’s', () => {
  const store = oldStore();
  home(store);
  // It keeps the columns, makes its own tables again and leaves an item in a state only it knows.
  for (const table of [OLD_ROUNDS, OLD_TOKENS]) store.database.exec(table);
  store.database.exec("UPDATE ops_items SET state = 'needs_owner' WHERE number = 1");
  store.database.exec("UPDATE ops_items SET state = 'approved_pending_fix' WHERE number = 3");
  vi.setSystemTime(NOW + DAY);
  home(store);
  const states = new Map(itemsOf(store).map((item) => [item.number, [item.state, item.state_at]]));
  expect([1, 2, 3, 5].map((number) => states.get(number))).toEqual([
    ['new', NOW + DAY],
    ['new', NOW],
    ['new', NOW + DAY],
    ['fixed_pending_verify', OPENED],
  ]);
  expect(tablesOf(store).filter((name) => RETIRED_TABLES.includes(String(name)))).toEqual([]);
});

it('a store of today is left as it is', () => {
  const store = homeStore();
  insert(store, 'ops_fix_locks', {
    ...{ item: 1, lock_id: 'f-1', token_hash: 'x', taken_at: NOW, expires_at: NOW + DAY, approval: '', ci_failures: 0 },
  });
  const before = dump(store.database);
  home(store);
  expect(dump(store.database)).toEqual(before);
});

it('a restore of its backup starts the open items anew too, and leaves the tables out that only it had', async () => {
  const source = oldStore();
  const bucket = new MemoryBucket();
  const prefix = (await backupJob(source, bucket, NOW)).at(-1)?.state?.last_key ?? '';
  // That release copied its rounds, and called its schema 8.
  const manifest = json<Manifest>(bucket, `${prefix}${MANIFEST}`);
  expect(manifest.tables.map((table) => table.name)).not.toContain('ops_rounds');
  const part = { key: `${prefix}ops_rounds-00000.ndjson.gz`, rows: 1, bytes: 64, sha256: '0'.repeat(64) };
  const columns = ['rowid', 'lease_id', 'token_hash', 'slot', 'started_at', 'expires_at', 'ended_at', 'outcome'];
  const rounds = { name: 'ops_rounds', sql: OLD_ROUNDS, columns, max_rowid: 1, sequence: null, rows: 1, bytes: 64 };
  await bucket.put(
    `${prefix}${MANIFEST}`,
    JSON.stringify({ ...manifest, schema_version: 8, tables: [...manifest.tables, { ...rounds, parts: [part] }] }),
  );
  const target = homeStore();
  const at = NOW + DAY;
  expect(await homeBackup(target.storage, { BACKUPS: bucket.bucket }).start(prefix, at)).toMatchObject({ ok: true });
  while ((await restoreStep(target.storage, bucket.bucket, at)) !== null);
  const done = restoreState(target.storage);
  expect(done).toMatchObject({ phase: 'done', error_code: '', schema_version: 8 });
  expect(done?.verification?.map((table) => table.name)).not.toContain('ops_rounds');
  expectMoved(target, at);
  expect(target.database.prepare("SELECT seq FROM sqlite_sequence WHERE name = 'ops_items'").get()).toEqual({
    seq: OLD.length + ITEM_NUMBER_GAP,
  });
  // The first start on it finds nothing left to move.
  const before = dump(target.database);
  home(target);
  expect(dump(target.database)).toEqual(before);
});
