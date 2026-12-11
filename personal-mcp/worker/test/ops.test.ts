/**
 * Personal MCP's ops.catalog.v1 (src/op-runs.ts), its guard (src/guard.ts) and its Ops entrypoint (src/ops.ts) in Node:
 * personal-mcp/app.toml's `[[operations]]` (tools/service-catalog) against the operation table the code runs, the
 * guard's `shed` and the capabilities guard and op_catalog; backup_now's refusals in their order; the ledger's
 * idempotency, daily cap, retention, bounds and a job's end; the guard's input, bound, idempotency, expiry and status;
 * and the entrypoint's strict input and error codes. test/runtime/ops.test.ts runs backup_now and the guard through a
 * real service binding in workerd, and test/events.test.ts the Alarm's checks while shed. Synthetic values only.
 */
import { readFileSync } from 'node:fs';
import { DatabaseSync } from 'node:sqlite';
import { URL as NodeURL } from 'node:url';
import { OpRunSchema } from '@ziyixi/proto/ops/catalog/v1/op_catalog_pb';
import type * as catalog from '@ziyixi/proto/ops/catalog/v1/op_catalog_wire';
import { GuardStateSchema, OpsStatusSchema } from '@ziyixi/proto/ops/v1/ops_pb';
import type * as wire from '@ziyixi/proto/ops/v1/ops_wire';
import { fromWire } from '@ziyixi/proto/wire-json';
import { parse } from 'smol-toml';
import { describe, expect, it, vi } from 'vitest';

vi.mock('cloudflare:workers', () => ({
  WorkerEntrypoint: class {
    env: unknown;
    constructor(_ctx?: unknown, env?: unknown) {
      this.env = env;
    }
  },
}));

import type { Env } from '../src/env.ts';
import {
  backupNowRefusal,
  MAX_REFUSED,
  MAX_RUNS,
  OPERATION_TABLE,
  OPERATIONS,
  OpRunStore,
  RECENT_BACKUP_MS,
  REFUSED_RETENTION_MS,
  RUN_RETENTION_MS,
  type BackupNowFacts,
} from '../src/op-runs.ts';
import { buildOpsStatus, Ops, PERSONAL_MCP_CAPABILITIES } from '../src/ops.ts';
import { DRILL_KEY, GUARD_KEY, STATE_KEYS } from '../src/backup.ts';
import {
  activeShed,
  applyGuard,
  checkSpacing,
  DEFERRED_JOBS,
  readGuardInput,
  SHED_CHECK_SPACING_MS,
  type GuardKv,
  type Shed,
} from '../src/guard.ts';
import { OPS_LIMITS } from '../../../contracts/ops-v1/ops-v1.ts';

const NOW = Date.parse('2026-11-28T12:00:00.000Z');
const HOUR = 3_600_000;
const DAY = 24 * HOUR;
const iso = (time: number) => new Date(time).toISOString();
const FACTS: BackupNowFacts = { configured: true, empty: false, active: false, lastComplete: NOW - 2 * DAY };

/** An answer read back strictly with the contract's rules, as Home reads it. */
function valid(run: catalog.OpRun): catalog.OpRun {
  fromWire(OpRunSchema, run as never, { strict: true });
  return run;
}

/** A ledger on node:sqlite whose backup_now facts and job the test sets. */
function ledger(facts: Partial<BackupNowFacts> = {}) {
  const database = new DatabaseSync(':memory:');
  const sql = {
    exec(query: string, ...bindings: unknown[]) {
      const statement = database.prepare(query);
      const rows =
        statement.columns().length === 0
          ? (statement.run(...(bindings as never[])), [])
          : statement.all(...(bindings as never[]));
      return { toArray: () => rows, one: () => rows[0] };
    },
  } as unknown as SqlStorage;
  let savepoint = 0;
  const transactionSync = <T>(closure: () => T): T => {
    const name = `ops_test_${String(++savepoint)}`;
    database.exec(`SAVEPOINT ${name}`);
    try {
      const result = closure();
      database.exec(`RELEASE ${name}`);
      return result;
    } catch (error) {
      database.exec(`ROLLBACK TO ${name}`);
      database.exec(`RELEASE ${name}`);
      throw error;
    }
  };
  const host = {
    facts: { ...FACTS, ...facts },
    started: [] as string[],
    progress: 'queued' as 'queued' | 'running' | null,
  };
  const store = new OpRunStore(
    { sql, transactionSync },
    {
      facts: () => host.facts,
      start: (runId) => {
        host.started.push(runId);
        host.facts = { ...host.facts, active: true };
      },
      progress: () => host.progress,
    },
  );
  const ids = () =>
    (database.prepare('SELECT run_id FROM op_runs ORDER BY run_id').all() as { run_id: string }[]).map(
      (row) => row.run_id,
    );
  return { store, host, database, ids };
}
const input = (runId: string, extra: Record<string, unknown> = {}) => ({
  run_id: runId,
  op: 'backup_now',
  target: null,
  until: null,
  reason: 'backup_stale',
  via: 'agent',
  ...extra,
});

/** What SubscriptionStore.status() answers for an idle store, with `guard` the shed in force. */
function storeStatus(guard: Shed | null = null): NonNullable<Parameters<typeof buildOpsStatus>[0]> {
  return {
    stage: 'work_memory',
    build_sha: 'synthetic',
    subscriptions: 0,
    deliveries: {},
    last_delivery: null,
    sources: [],
    work: { open: 0, waiting: 0, pending_reports: 0 },
    last_tool_at: null,
    last_subscription_at: null,
    last_subscription_request: null,
    backup: null,
    restore: null,
    drill: null,
    verify: null,
    meaning: 'synthetic',
    second_copy: { status: 'not_configured', copied_at: null, backup_at: null, code: null, since: null },
    guard,
  };
}

/** The store's key-value storage as the guard uses it: values are copied in and out, as Durable Object storage does. */
class MemoryKv implements GuardKv {
  readonly map = new Map<string, unknown>();
  // eslint-disable-next-line @typescript-eslint/no-unnecessary-type-parameters -- SyncKvStorage's own signature
  get<T>(key: string): T | undefined {
    return structuredClone(this.map.get(key)) as T | undefined;
  }
  put(key: string, value: unknown): void {
    this.map.set(key, structuredClone(value));
  }
  delete(key: string): boolean {
    return this.map.delete(key);
  }
}
const kv = () => new MemoryKv();

describe('the operations app.toml declares', () => {
  interface Declared {
    readonly id: string;
    readonly method: string;
    readonly tier: string;
    readonly undo: string;
    readonly until_max_hours?: number;
    readonly target?: string;
    readonly per_utc_day?: number;
    readonly via?: readonly string[];
    readonly cost?: Record<string, number>;
  }
  const manifest = parse(readFileSync(new NodeURL('../../app.toml', import.meta.url), 'utf8')) as unknown as {
    operations_test: string;
    operations: Declared[];
  };

  it('are exactly the ones this code runs, with the facts it enforces (capabilities guard and op_catalog)', () => {
    expect(manifest.operations_test).toBe('personal-mcp/worker/test/ops.test.ts');
    // The guard is ops-v1's setGuard (capability guard); every other operation is a run of this code's table.
    expect(manifest.operations.map((op) => [op.id, op.method])).toEqual([
      ['shed', 'set_guard'],
      ...OPERATIONS.map((id) => [id, 'run_op']),
    ]);
    // Home calls setGuard only on an app whose status has guard, and runOp only on one whose status has op_catalog.
    expect(PERSONAL_MCP_CAPABILITIES).toEqual(['guard', 'op_catalog']);
    const [shed, ...runs] = manifest.operations;
    // The guard ends by itself within ops-v1's bound, from anyone, any number of times; it spends nothing.
    expect(shed).toMatchObject({
      tier: 'T1',
      undo: 'expires',
      until_max_hours: OPS_LIMITS.guardMaxAheadSeconds / 3600,
      cost: { source_requests: 0, storage_requests: 0, model_microusd: 0 },
    });
    expect(shed?.target ?? shed?.per_utc_day ?? shed?.via).toBeUndefined();
    for (const op of runs) {
      expect(
        {
          tier: op.tier,
          undo: op.undo,
          target: op.target ?? null,
          untilMaxHours: op.until_max_hours ?? null,
          perUtcDay: op.per_utc_day ?? null,
          via: op.via ?? null,
        },
        op.id,
      ).toEqual(OPERATION_TABLE[op.id as keyof typeof OPERATION_TABLE]);
      // The backup reads the store and writes its own bucket: no outside source, no model.
      expect(op.cost, op.id).toEqual({ source_requests: 0, model_microusd: 0 });
    }
  });
});

describe('the operation table', () => {
  it('is what the code does: no target, no until, once a UTC day, from whoever asks', () => {
    const { perUtcDay } = OPERATION_TABLE.backup_now;
    expect(backupNowRefusal({ target: 'synthetic-target' }, FACTS, 0, NOW)).toBe('invalid_argument');
    expect(backupNowRefusal({ until: iso(NOW + HOUR) }, FACTS, 0, NOW)).toBe('invalid_argument');
    expect(backupNowRefusal({}, FACTS, perUtcDay - 1, NOW)).toBeNull();
    expect(backupNowRefusal({}, FACTS, perUtcDay, NOW)).toBe('daily_cap');
    for (const via of ['home', 'agent', 'owner_mcp', 'owner_home']) {
      expect(valid(ledger().store.run(input('op-2026-11-28-0000aaaa', { via }), NOW)).state, via).toBe('queued');
    }
  });

  it('names guard and op_catalog in a status the store answered, and nothing in the stand-in', () => {
    const answered = buildOpsStatus(storeStatus(), NOW);
    expect(answered.capabilities).toEqual(['guard', 'op_catalog']);
    expect(buildOpsStatus(undefined, NOW).capabilities).toEqual([]);
  });
});

describe('backup_now refusals', () => {
  it('come in order: the input, the bucket, an empty store, the day, a running job, then a recent backup', () => {
    const everything = { configured: false, empty: true, active: true, lastComplete: NOW };
    expect(backupNowRefusal({ target: 'x1' }, everything, 1, NOW)).toBe('invalid_argument');
    expect(backupNowRefusal({}, everything, 1, NOW)).toBe('backup_unconfigured');
    expect(backupNowRefusal({}, { ...everything, configured: true }, 1, NOW)).toBe('store_empty');
    expect(backupNowRefusal({}, { ...everything, configured: true, empty: false }, 1, NOW)).toBe('daily_cap');
    expect(backupNowRefusal({}, { ...everything, configured: true, empty: false }, 0, NOW)).toBe('busy');
    expect(backupNowRefusal({}, { ...FACTS, lastComplete: NOW - RECENT_BACKUP_MS + 1 }, 0, NOW)).toBe('recent_backup');
    expect(backupNowRefusal({}, { ...FACTS, lastComplete: NOW - RECENT_BACKUP_MS }, 0, NOW)).toBeNull();
    expect(backupNowRefusal({}, { ...FACTS, lastComplete: null }, 0, NOW)).toBeNull();
  });
});

describe('the op ledger', () => {
  it('starts a run once per run_id, answers it again for the same input and refuses another input', () => {
    const { store, host } = ledger();
    const id = 'op-2026-11-28-0001';
    expect(valid(store.run(input(id), NOW))).toEqual({
      run_id: id,
      op: 'backup_now',
      state: 'queued',
      code: null,
      started_at: '2026-11-28T12:00:00.000Z',
      finished_at: null,
      effect_until: null,
      counters: {},
    });
    expect(store.run(input(id), NOW + 1000)).toMatchObject({ state: 'queued', started_at: '2026-11-28T12:00:00.000Z' });
    expect(valid(store.run(input(id, { reason: 'owner_question' }), NOW))).toMatchObject({
      state: 'refused',
      code: 'run_id_reused',
    });
    expect(host.started).toEqual([id]);
    host.progress = 'running';
    expect(valid(store.read(id, NOW + 2000) as catalog.OpRun)).toMatchObject({ state: 'running', finished_at: null });
    // The job's end is recorded once, in the step that stores it.
    store.finishRun(
      { runId: id, succeeded: true, code: null, counters: { rows: 42, parts: 11, bytes: 5120 } },
      NOW + HOUR,
    );
    store.finishRun({ runId: id, succeeded: false, code: 'storage_error', counters: {} }, NOW + 2 * HOUR);
    host.progress = null;
    expect(valid(store.read(id, NOW + 3 * HOUR) as catalog.OpRun)).toEqual({
      run_id: id,
      op: 'backup_now',
      state: 'succeeded',
      code: null,
      started_at: '2026-11-28T12:00:00.000Z',
      finished_at: '2026-11-28T13:00:00.000Z',
      effect_until: null,
      counters: { rows: 42, parts: 11, bytes: 5120 },
    });
    expect(store.read('op-2026-11-28-9999', NOW)).toBeNull();
  });

  it('refuses an unknown operation and what backup_now refuses without starting it, and counts a failed run toward the day', () => {
    const { store, host } = ledger({ configured: false });
    expect(valid(store.run(input('op-2026-11-28-0002', { op: 'delete_everything' }), NOW))).toMatchObject({
      state: 'refused',
      code: 'unknown_op',
      finished_at: '2026-11-28T12:00:00.000Z',
    });
    expect(store.run(input('op-2026-11-28-0003'), NOW)).toMatchObject({
      state: 'refused',
      code: 'backup_unconfigured',
    });
    host.facts = { ...FACTS, empty: true };
    expect(store.run(input('op-2026-11-28-0004'), NOW)).toMatchObject({ state: 'refused', code: 'store_empty' });
    host.facts = { ...FACTS };
    // Refusals never count toward the day: this run starts, and the next one is the day's second.
    expect(store.run(input('op-2026-11-28-0005'), NOW)).toMatchObject({ state: 'queued' });
    store.finishRun(
      { runId: 'op-2026-11-28-0005', succeeded: false, code: 'storage_error', counters: { rows: 3 } },
      NOW + HOUR,
    );
    expect(valid(store.read('op-2026-11-28-0005', NOW + HOUR) as catalog.OpRun)).toMatchObject({
      state: 'failed',
      code: 'storage_error',
      counters: {},
    });
    host.facts = { ...FACTS };
    expect(store.run(input('op-2026-11-28-0006'), NOW + 2 * HOUR)).toMatchObject({
      state: 'refused',
      code: 'daily_cap',
    });
    expect(store.run(input('op-2026-11-29-0007'), NOW + DAY)).toMatchObject({ state: 'queued' });
    expect(host.started).toEqual(['op-2026-11-28-0005', 'op-2026-11-29-0007']);
    // A failure code that is not a Code is reported as backup_failed; a job gone without its end as run_lost.
    store.finishRun({ runId: 'op-2026-11-29-0007', succeeded: false, code: 'R2 failed', counters: {} }, NOW + DAY);
    expect(store.read('op-2026-11-29-0007', NOW + DAY)).toMatchObject({ state: 'failed', code: 'backup_failed' });
    host.facts = { ...FACTS };
    expect(store.run(input('op-2026-11-30-0008'), NOW + 2 * DAY)).toMatchObject({ state: 'queued' });
    host.progress = null;
    expect(valid(store.read('op-2026-11-30-0008', NOW + 2 * DAY + 5000) as catalog.OpRun)).toMatchObject({
      state: 'failed',
      code: 'run_lost',
      finished_at: iso(NOW + 2 * DAY + 5000),
    });
    expect(() => store.run({ ...input('op-2026-11-28-0009'), via: 'anyone' }, NOW)).toThrow('invalid_input');
    expect(() => store.run({ ...input('op-2026-11-28-0009'), reason: 'Free text' }, NOW)).toThrow('invalid_input');
  });

  it('forgets a refused run after a day and an ended run after 30 days, never a running one', () => {
    const { store, host, ids } = ledger({ configured: false });
    store.run(input('op-2026-11-28-0010'), NOW);
    host.facts = { ...FACTS };
    store.run(input('op-2026-11-28-0011'), NOW);
    store.finishRun(
      { runId: 'op-2026-11-28-0011', succeeded: true, code: null, counters: { rows: 1, parts: 1, bytes: 1 } },
      NOW,
    );
    host.facts = { ...FACTS };
    store.run(input('op-2026-11-29-0012'), NOW + REFUSED_RETENTION_MS + 1);
    expect(ids()).toEqual(['op-2026-11-28-0011', 'op-2026-11-29-0012']);
    host.facts = { ...FACTS, active: true };
    store.run(input('op-2026-12-29-0013'), NOW + RUN_RETENTION_MS + 1);
    // The ended run is gone; the unfinished one stays, however old.
    expect(ids()).toEqual(['op-2026-11-29-0012', 'op-2026-12-29-0013']);
    expect(store.read('op-2026-11-28-0011', NOW + RUN_RETENTION_MS + 1)).toBeNull();
  });

  it('settles an old run whose job is gone before it prunes, so a lost run goes 30 days after it started', () => {
    const { store, host, ids } = ledger();
    store.run(input('op-2026-11-28-0014'), NOW);
    // Its job is still the current one: however old, the run stays and is not settled.
    host.progress = 'running';
    expect(store.run(input('op-2026-12-28-0015'), NOW + RUN_RETENTION_MS + 1)).toMatchObject({
      state: 'refused',
      code: 'busy',
    });
    expect(ids()).toEqual(['op-2026-11-28-0014', 'op-2026-12-28-0015']);
    expect(store.read('op-2026-11-28-0014', NOW + RUN_RETENTION_MS + 1)).toMatchObject({ state: 'running' });
    // Its job is gone without its end (a restore of the backup it was making), and nothing reads it again: the next new
    // run records it lost and prunes it.
    host.progress = null;
    store.run(input('op-2026-12-28-0016'), NOW + RUN_RETENTION_MS + 2);
    expect(ids()).toEqual(['op-2026-12-28-0015', 'op-2026-12-28-0016']);
  });

  it('rejects a new run with unavailable once its kind fills the ledger, and a refusal flood never blocks a start', () => {
    const { store, host, database } = ledger();
    const insert = database.prepare(
      'INSERT INTO op_runs(run_id,input,op,day,started_at,outcome,code,finished_at) VALUES(?,?,?,?,?,?,?,?)',
    );
    for (let index = 0; index < MAX_REFUSED; index++) {
      insert.run(
        `op-flood-${String(index).padStart(6, '0')}`,
        '{}',
        'backup_now',
        '2026-11-28',
        NOW,
        'refused',
        'busy',
        NOW,
      );
    }
    host.facts = { ...FACTS, active: true };
    expect(() => store.run(input('op-2026-11-28-0020'), NOW)).toThrow('unavailable');
    host.facts = { ...FACTS };
    expect(store.run(input('op-2026-11-28-0021'), NOW)).toMatchObject({ state: 'queued' });
    for (let index = 0; index < MAX_RUNS; index++) {
      insert.run(
        `op-start-${String(index).padStart(6, '0')}`,
        '{}',
        'backup_now',
        '2026-10-01',
        NOW,
        'succeeded',
        null,
        NOW,
      );
    }
    host.facts = { ...FACTS };
    expect(() => store.run(input('op-2026-11-29-0022'), NOW + DAY)).toThrow('unavailable');
  });
});

describe('the guard', () => {
  const shed = (until: number, reason = 'do_requests_high'): wire.SetGuardInput => ({
    level: 'shed',
    reason,
    until: iso(until),
  });
  /** An answer read back strictly with the contract's rules, as Home reads it. */
  const guardValid = (state: wire.GuardState) => {
    fromWire(GuardStateSchema, state as never, { strict: true });
    return state;
  };

  it('reads setGuard strictly: a shed with a code and an until, or normal without one', () => {
    expect(readGuardInput(shed(NOW + 9 * HOUR))).toEqual({
      level: 'shed',
      reason: 'do_requests_high',
      until: NOW + 9 * HOUR,
    });
    expect(readGuardInput({ level: 'normal', reason: 'owner_clear', until: null })).toEqual({ level: 'normal' });
    for (const bad of [
      { level: 'shed', reason: 'do_requests_high', until: null },
      { level: 'shed', reason: 'Free text', until: iso(NOW + HOUR) },
      { level: 'normal', reason: 'owner_clear', until: iso(NOW + HOUR) },
      { level: 'paused', reason: 'x1', until: null },
      null,
      'shed',
    ]) {
      expect(() => readGuardInput(bad), JSON.stringify(bad)).toThrow(/^invalid_input$/);
    }
  });

  it('accepts an until after the clock and at most 36 hours ahead, and refuses any other', () => {
    const store = kv();
    const bound = NOW + OPS_LIMITS.guardMaxAheadSeconds * 1000;
    expect(guardValid(applyGuard(store, readGuardInput(shed(bound)), NOW))).toEqual({
      level: 'shed',
      reason: 'do_requests_high',
      until: iso(bound).replace('.000Z', 'Z'),
      set_at: '2026-11-28T12:00:00Z',
      deferred: [...DEFERRED_JOBS],
    });
    for (const until of [NOW, NOW - HOUR, bound + 1000]) {
      const before = structuredClone(store.map.get(GUARD_KEY));
      expect(() => applyGuard(store, readGuardInput(shed(until)), NOW), iso(until)).toThrow(/^invalid_input$/);
      expect(store.map.get(GUARD_KEY), 'a refused shed writes nothing').toEqual(before);
    }
  });

  it('keeps the same shed with its set_at, replaces another, ends with normal, and reads normal once its until has come', () => {
    const store = kv();
    const first = applyGuard(store, readGuardInput(shed(NOW + 9 * HOUR)), NOW);
    expect(applyGuard(store, readGuardInput(shed(NOW + 9 * HOUR)), NOW + 7000)).toEqual(first);
    expect(applyGuard(store, readGuardInput(shed(NOW + 9 * HOUR, 'owner_shed')), NOW + 8000)).toMatchObject({
      reason: 'owner_shed',
      set_at: '2026-11-28T12:00:08Z',
    });
    expect(guardValid(applyGuard(store, { level: 'normal' }, NOW + 9000))).toEqual({
      level: 'normal',
      reason: null,
      until: null,
      set_at: null,
      deferred: [],
    });
    expect(store.map.has(GUARD_KEY)).toBe(false);
    applyGuard(store, readGuardInput(shed(NOW + 9 * HOUR)), NOW);
    expect(activeShed(store, NOW + 9 * HOUR - 1)).toMatchObject({ until: NOW + 9 * HOUR });
    expect(activeShed(store, NOW + 9 * HOUR)).toBeNull();
    // An unreadable value reads normal, the safe default.
    store.map.set(GUARD_KEY, { reason: 'do_requests_high', until: 'later', set_at: NOW });
    expect(activeShed(store, NOW)).toBeNull();
  });

  it('spaces the checks out only while it lasts, never below their own spacing, and stays out of backups', () => {
    const store = kv();
    expect(checkSpacing(store, NOW, 60_000)).toBe(60_000);
    applyGuard(store, readGuardInput(shed(NOW + 9 * HOUR)), NOW);
    expect(checkSpacing(store, NOW, 60_000)).toBe(SHED_CHECK_SPACING_MS);
    expect(checkSpacing(store, NOW, 2 * SHED_CHECK_SPACING_MS)).toBe(2 * SHED_CHECK_SPACING_MS);
    expect(checkSpacing(store, NOW + 9 * HOUR, 60_000)).toBe(60_000);
    expect(STATE_KEYS).toContain(GUARD_KEY);
  });

  it('is in the status while it lasts, with the info signal guard_shed, and leaves the app ok', () => {
    const until = NOW + 9 * HOUR + 500;
    const status = buildOpsStatus(storeStatus({ reason: 'do_requests_high', until, set_at: NOW - 1500 }), NOW);
    fromWire(OpsStatusSchema, status as never, { strict: true });
    expect(status.health).toBe('ok');
    expect(status.guard).toEqual({
      level: 'shed',
      reason: 'do_requests_high',
      until: iso(until),
      set_at: '2026-11-28T11:59:58Z',
      deferred: ['source_checks', 'work_watch_checks'],
    });
    expect(status.signals).toEqual([{ code: 'guard_shed', severity: 'info', metrics: { seconds_left: 9 * 3600 + 1 } }]);
    const normal = buildOpsStatus(storeStatus(), NOW);
    expect(normal.guard).toEqual({ level: 'normal', reason: null, until: null, set_at: null, deferred: [] });
    expect(normal.signals).toEqual([]);
  });
});

describe('the restore drill', () => {
  it('is in the status: its age once one passed, the warnings restore_drill_failed and restore_drill_stale, and stays out of backups', () => {
    const day = 24 * HOUR;
    const passed = NOW - 5 * HOUR;
    const backup = 'backups/2026-11-27T052300Z/';
    const ok = buildOpsStatus(
      {
        ...storeStatus(),
        drill: {
          since: NOW - 40 * day,
          running: null,
          last_passed_at: passed,
          last: { started_at: passed - 60_000, finished_at: passed, backup, code: '', rows: 12 },
        },
      },
      NOW,
    );
    fromWire(OpsStatusSchema, ok as never, { strict: true });
    expect(ok.health).toBe('ok');
    expect(ok.counters).toMatchObject({ restore_drill_age_hours: 5 });
    expect(ok.signals).toEqual([]);
    const failed = buildOpsStatus(
      {
        ...storeStatus(),
        drill: {
          since: NOW - 36 * day,
          running: null,
          last_passed_at: null,
          last: { started_at: NOW - HOUR, finished_at: NOW - HOUR, backup, code: 'part_missing', rows: 0 },
        },
      },
      NOW,
    );
    fromWire(OpsStatusSchema, failed as never, { strict: true });
    expect(failed.health).toBe('degraded');
    expect(failed.counters).not.toHaveProperty('restore_drill_age_hours');
    expect(failed.signals).toEqual([
      { code: 'restore_drill_failed', severity: 'warning', metrics: { part_missing: 1, age_hours: 1 } },
      { code: 'restore_drill_stale', severity: 'warning', metrics: { has_passed: 0 } },
    ]);
    expect(STATE_KEYS).toContain(DRILL_KEY);
  });
});

describe('the Ops entrypoint', () => {
  const run = {
    run_id: 'op-2026-11-28-0030',
    op: 'backup_now',
    state: 'queued',
    code: null,
    started_at: iso(NOW),
    finished_at: null,
    effect_until: null,
    counters: {},
  };
  function ops(stub: Record<string, unknown>) {
    const calls: string[] = [];
    const proxied = Object.fromEntries(
      Object.entries(stub).map(([name, method]) => [
        name,
        (...args: unknown[]) => {
          calls.push(name);
          return (method as (...values: unknown[]) => unknown)(...args);
        },
      ]),
    );
    const entrypoint = new Ops(
      {} as ExecutionContext,
      { SUBSCRIPTIONS: { idFromName: () => ({}), get: () => proxied } } as unknown as Env,
    );
    return { entrypoint, calls };
  }

  it("reads the input strictly before the store is reached, and answers the store's run", async () => {
    const { entrypoint, calls } = ops({ runOp: () => Promise.resolve(run), getOpRun: () => Promise.resolve(null) });
    await expect(entrypoint.runOp({ ...input('op-2026-11-28-0030'), via: 'anyone' } as never)).rejects.toThrow(
      'invalid_input',
    );
    await expect(entrypoint.getOpRun('Not a run')).rejects.toThrow('invalid_input');
    expect(calls).toEqual([]);
    expect(await entrypoint.runOp(input('op-2026-11-28-0030') as never)).toEqual(run);
    await expect(entrypoint.getOpRun('op-2026-11-28-0030')).rejects.toThrow('not_found');
    expect(calls).toEqual(['runOp', 'getOpRun']);
  });

  it("reads setGuard strictly before the store is reached, and answers the store's guard", async () => {
    const answer = {
      level: 'shed',
      reason: 'do_requests_high',
      until: '2026-11-28T21:00:00Z',
      set_at: '2026-11-28T12:00:00Z',
      deferred: ['source_checks', 'work_watch_checks'],
    };
    const asked: unknown[] = [];
    const { entrypoint, calls } = ops({
      setGuard: (request: unknown) => {
        asked.push(request);
        return Promise.resolve(answer);
      },
    });
    await expect(
      entrypoint.setGuard({ level: 'shed', reason: 'Free text', until: '2026-11-28T21:00:00Z' } as never),
    ).rejects.toThrow(/^invalid_input$/);
    expect(calls).toEqual([]);
    expect(
      await entrypoint.setGuard({ level: 'shed', reason: 'do_requests_high', until: '2026-11-28T21:00:00Z' }),
    ).toEqual(answer);
    expect(asked).toEqual([{ level: 'shed', reason: 'do_requests_high', until: Date.parse('2026-11-28T21:00:00Z') }]);
    const failing = ops({ setGuard: () => Promise.reject(new Error('SQLITE_ERROR: synthetic')) });
    await expect(failing.entrypoint.setGuard({ level: 'normal', reason: 'owner_clear', until: null })).rejects.toThrow(
      /^unavailable$/,
    );
    const refusing = ops({ setGuard: () => Promise.reject(new Error('invalid_input')) });
    await expect(refusing.entrypoint.setGuard({ level: 'normal', reason: 'owner_clear', until: null })).rejects.toThrow(
      /^invalid_input$/,
    );
  });

  it("rejects only with the contract's codes: a store error is unavailable, and not_found only from getOpRun", async () => {
    const { entrypoint } = ops({
      runOp: () => Promise.reject(new Error('SQLITE_ERROR: synthetic')),
      getOpRun: () => Promise.reject(new Error('unavailable')),
    });
    await expect(entrypoint.runOp(input('op-2026-11-28-0031') as never)).rejects.toThrow(/^unavailable$/);
    await expect(entrypoint.getOpRun('op-2026-11-28-0031')).rejects.toThrow(/^unavailable$/);
    const missing = ops({ runOp: () => Promise.reject(new Error('not_found')) });
    await expect(missing.entrypoint.runOp(input('op-2026-11-28-0032') as never)).rejects.toThrow(/^unavailable$/);
  });
});
