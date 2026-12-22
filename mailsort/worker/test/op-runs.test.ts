/**
 * Mailsort's ops.catalog.v1 (src/op-runs.ts) and its Ops entrypoint (src/ops.ts) in Node: mailsort/app.toml's
 * `[[operations]]` (tools/service-catalog) against the operation table the code runs and the capabilities its status
 * names; backup_now's refusals in their order; the ledger's idempotency, daily cap, retention, bounds and a job's end,
 * on real SQLite behind the SqlStorage surface Store uses; backup_now's queue in the backup state (src/backup.ts); and the
 * entrypoint's strict input and error codes. test/runtime/ops.test.ts runs backup_now through a real service binding in
 * workerd, and test/backup.test.ts the manual job itself. Synthetic values only.
 */
import { readFileSync } from 'node:fs';
import { DatabaseSync, type SQLInputValue } from 'node:sqlite';
import { OpRunSchema } from '@ziyixi/proto/ops/catalog/v1/op_catalog_pb';
import type * as catalog from '@ziyixi/proto/ops/catalog/v1/op_catalog_wire';
import { parseRunId, parseRunOpInput } from '@ziyixi/ops-kit';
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

import {
  backupFacts,
  backupSchedule,
  dropManual,
  manualFacts,
  manualProgress,
  queueManual,
  type BackupState,
  type Kv,
} from '../src/backup.ts';
import type { Env } from '../src/env.ts';
import {
  backupNowRefusal,
  InvalidInput,
  LedgerFull,
  MAX_REFUSED,
  MAX_RUNS,
  modeRefusal,
  OPERATION_TABLE,
  OPERATIONS,
  OpRunStore,
  RECENT_BACKUP_MS,
  REFUSED_RETENTION_MS,
  RUN_RETENTION_MS,
  type BackupNowFacts,
} from '../src/op-runs.ts';
import { Ops } from '../src/ops.ts';
import { MAILSORT_CAPABILITIES } from '../src/ops-status.ts';
import type { OpRunOutcome } from '../src/state.ts';
import { Store } from '../src/store.ts';

const NOW = Date.parse('2026-11-28T12:00:00.000Z');
const HOUR = 3_600_000;
const DAY = 24 * HOUR;
const iso = (time: number) => new Date(time).toISOString();
const FACTS: BackupNowFacts = { configured: true, empty: false, active: false, lastComplete: NOW - 2 * DAY };

/** A file next to this test (the Workers URL type is not Node's, so paths are strings). */
const path = (relative: string): string => decodeURIComponent(new URL(relative, import.meta.url).pathname);

/** A migrated Store on real SQLite, and a transaction over the same database (a savepoint). */
function database(): { store: Store; transact: <T>(fn: () => T) => T; db: DatabaseSync } {
  const db = new DatabaseSync(':memory:');
  const sql = {
    exec(query: string, ...params: SQLInputValue[]) {
      const statement = db.prepare(query);
      if (statement.columns().length > 0) {
        const rows = statement.all(...params).map((row) => ({ ...row }));
        return { toArray: () => rows, rowsRead: rows.length, rowsWritten: 0 };
      }
      const { changes } = statement.run(...params);
      return { toArray: () => [], rowsRead: 0, rowsWritten: Number(changes) };
    },
  } as unknown as SqlStorage;
  const store = new Store(sql);
  store.migrate();
  let savepoint = 0;
  const transact = <T>(fn: () => T): T => {
    const name = `op_runs_test_${String(++savepoint)}`;
    db.exec(`SAVEPOINT ${name}`);
    try {
      const result = fn();
      db.exec(`RELEASE ${name}`);
      return result;
    } catch (error) {
      db.exec(`ROLLBACK TO ${name}`);
      db.exec(`RELEASE ${name}`);
      throw error;
    }
  };
  return { store, transact, db };
}

/** The object's key-value storage: values are copied in and out, as Durable Object storage does. */
class MemoryKv implements Kv {
  readonly values = new Map<string, unknown>();
  // eslint-disable-next-line @typescript-eslint/no-unnecessary-type-parameters -- SyncKvStorage's own signature
  get<T>(key: string): T | undefined {
    return structuredClone(this.values.get(key)) as T | undefined;
  }
  put(key: string, value: unknown): void {
    this.values.set(key, structuredClone(value));
  }
  delete(key: string): boolean {
    return this.values.delete(key);
  }
}

/** A ledger whose backup_now facts, job and lost code the test sets. */
function ledger(facts: Partial<BackupNowFacts> = {}) {
  const { store, transact, db } = database();
  const host = {
    facts: { ...FACTS, ...facts },
    started: [] as string[],
    progress: 'queued' as 'queued' | 'running' | null,
    lost: 'run_lost',
    ceiling: 'live' as 'off' | 'shadow' | 'live',
    mode: 'shadow' as 'off' | 'shadow' | 'live',
    modeWrites: 0,
  };
  const runs = new OpRunStore(store, transact, {
    facts: () => host.facts,
    start: (runId) => {
      host.started.push(runId);
      host.facts = { ...host.facts, active: true };
    },
    progress: () => host.progress,
    lost: () => host.lost,
    ceiling: () => host.ceiling,
    setMode: (mode) => {
      if (host.mode === mode) return false;
      host.mode = mode;
      host.modeWrites += 1;
      return true;
    },
  });
  const ids = () =>
    (db.prepare('SELECT run_id FROM op_runs ORDER BY run_id').all() as { run_id: string }[]).map((row) => row.run_id);
  return { runs, host, db, ids, store };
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

/** An answer read back strictly with the contract's rules, as Home reads it. */
function valid(run: catalog.OpRun): catalog.OpRun {
  fromWire(OpRunSchema, run as never, { strict: true });
  return run;
}

describe('the operations mailsort/app.toml declares', () => {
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
    readonly expected_signals?: unknown[];
  }
  const manifest = parse(readFileSync(path('../../app.toml'), 'utf8')) as unknown as {
    operations_test: string;
    operations: Declared[];
    entries: { status: { guard: boolean } }[];
  };

  it('are the ones this code runs, with the facts it enforces, and the capabilities its status names', () => {
    expect(manifest.operations_test).toBe('mailsort/worker/test/op-runs.test.ts');
    // No guard (the entry's status has guard = false, and setGuard refuses a shed): every operation is a run.
    expect(manifest.entries.map((entry) => entry.status.guard)).toEqual([false]);
    expect(manifest.operations.filter((op) => op.method === 'set_guard')).toEqual([]);
    expect(manifest.operations.filter((op) => op.method === 'run_op').map((op) => op.id)).toEqual([...OPERATIONS]);
    expect([...MAILSORT_CAPABILITIES]).toEqual(['op_catalog']);
    for (const op of manifest.operations) {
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
      // No signal of its own: the modes of the status say which mode is in force.
      expect(op.expected_signals, op.id).toBeUndefined();
    }
    const costs = Object.fromEntries(manifest.operations.map((op) => [op.id, op.cost]));
    // The backup reads the object and writes its own bucket: no outside source, no model.
    expect(costs.backup_now).toEqual({ source_requests: 0, model_microusd: 0 });
    // A mode run writes the owner's settings row and nothing else; what the pipeline does next is bounded by its own limits.
    expect(costs.mode_off).toEqual({ source_requests: 0, storage_requests: 0, model_microusd: 0 });
    expect(costs.mode_live).toEqual({ source_requests: 0, storage_requests: 0, model_microusd: 0 });
    // Both take no target and no until; mode_off from whoever asks, mode_live (labels written to Gmail) only from the
    // owner on Home, and never above the deployment's ceiling.
    for (const op of ['mode_off', 'mode_live']) {
      expect(modeRefusal({ op, via: 'owner_home', target: 'synthetic-target' }, 'live'), op).toBe('invalid_argument');
      expect(modeRefusal({ op, via: 'owner_home', until: iso(NOW + HOUR) }, 'live'), op).toBe('invalid_argument');
      expect(modeRefusal({ op, via: 'owner_home' }, 'live'), op).toBeNull();
      for (const via of ['home', 'agent', 'owner_mcp', 'owner_home']) {
        const run = valid(ledger().runs.run(input('op-2026-11-28-0000aaab', { op, via }), NOW));
        expect([run.state, run.code], `${op} ${via}`).toEqual(
          op === 'mode_off' || via === 'owner_home' ? ['succeeded', null] : ['refused', 'owner_home_only'],
        );
      }
    }
    expect(modeRefusal({ op: 'mode_live', via: 'owner_home' }, 'shadow')).toBe('mode_limited');
    expect(modeRefusal({ op: 'mode_live', via: 'owner_home' }, 'off')).toBe('mode_limited');
    expect(modeRefusal({ op: 'mode_off', via: 'agent' }, 'off')).toBeNull();
    // The caller is read first, before the input's arguments and the ceiling.
    expect(modeRefusal({ op: 'mode_live', via: 'agent', target: 'synthetic-target' }, 'off')).toBe('owner_home_only');
    expect(modeRefusal({ op: 'mode_live', via: 'owner_mcp', until: iso(NOW + HOUR) }, 'shadow')).toBe(
      'owner_home_only',
    );
  });
});

describe('mode_off and mode_live', () => {
  it("set the owner's mode at once, changed or not, and mode_live never above the ceiling", () => {
    const { runs, host } = ledger();
    const off = valid(runs.run(input('op-2026-11-28-0000a001', { op: 'mode_off', reason: 'gmail_auth_failed' }), NOW));
    expect(off).toEqual({
      run_id: 'op-2026-11-28-0000a001',
      op: 'mode_off',
      state: 'succeeded',
      code: null,
      started_at: iso(NOW),
      finished_at: iso(NOW),
      effect_until: null,
      counters: { changed: 1 },
    });
    expect([host.mode, host.modeWrites, host.started]).toEqual(['off', 1, []]);
    expect(
      runs.run(input('op-2026-11-28-0000a001', { op: 'mode_off', reason: 'gmail_auth_failed' }), NOW + 1000),
    ).toEqual(off);
    expect(host.modeWrites, 'idempotent per run_id').toBe(1);
    expect(valid(runs.run(input('op-2026-11-28-0000a002', { op: 'mode_off' }), NOW)).counters).toEqual({ changed: 0 });
    host.ceiling = 'shadow';
    const limited = valid(runs.run(input('op-2026-11-28-0000a003', { op: 'mode_live', via: 'owner_home' }), NOW));
    expect([limited.state, limited.code, host.mode]).toEqual(['refused', 'mode_limited', 'off']);
    host.ceiling = 'live';
    // Another caller's mode_live is refused and writes nothing.
    const agent = valid(runs.run(input('op-2026-11-28-0000a006', { op: 'mode_live' }), NOW));
    expect([agent.state, agent.code, host.mode, host.modeWrites]).toEqual(['refused', 'owner_home_only', 'off', 1]);
    const live = valid(runs.run(input('op-2026-11-28-0000a004', { op: 'mode_live', via: 'owner_home' }), NOW));
    expect([live.state, live.counters, host.mode]).toEqual(['succeeded', { changed: 1 }, 'live']);
    for (let i = 0; i < 6; i++)
      expect(
        runs.run(
          input(
            `op-2026-11-28-0000a1${String(i).padStart(2, '0')}`,
            i % 2 ? { op: 'mode_live', via: 'owner_home' } : { op: 'mode_off' },
          ),
          NOW + i,
        ).state,
        'no daily limit',
      ).toBe('succeeded');
    // A backup_now of the same day is not busy for them.
    expect(valid(runs.run(input('op-2026-11-28-0000a005'), NOW)).state).toBe('queued');
  });
});

describe('backup_now', () => {
  it('refuses in its order: an argument, the bucket, an empty store, the daily cap, a job, a recent backup', () => {
    const { perUtcDay } = OPERATION_TABLE.backup_now;
    expect(backupNowRefusal({ target: 'synthetic-target' }, { ...FACTS, configured: false }, 9, NOW)).toBe(
      'invalid_argument',
    );
    expect(backupNowRefusal({ until: iso(NOW + HOUR) }, FACTS, 0, NOW)).toBe('invalid_argument');
    expect(backupNowRefusal({}, { ...FACTS, configured: false, empty: true }, perUtcDay, NOW)).toBe(
      'backup_unconfigured',
    );
    expect(backupNowRefusal({}, { ...FACTS, empty: true, active: true }, perUtcDay, NOW)).toBe('store_empty');
    expect(backupNowRefusal({}, { ...FACTS, active: true }, perUtcDay, NOW)).toBe('daily_cap');
    expect(backupNowRefusal({}, { ...FACTS, active: true, lastComplete: NOW }, perUtcDay - 1, NOW)).toBe('busy');
    expect(backupNowRefusal({}, { ...FACTS, lastComplete: NOW - RECENT_BACKUP_MS + 1 }, 0, NOW)).toBe('recent_backup');
    expect(backupNowRefusal({}, { ...FACTS, lastComplete: NOW - RECENT_BACKUP_MS }, 0, NOW)).toBeNull();
    expect(backupNowRefusal({}, { ...FACTS, lastComplete: null }, 0, NOW)).toBeNull();
  });

  it('takes any caller and answers in the contract', () => {
    for (const via of ['home', 'agent', 'owner_mcp', 'owner_home']) {
      expect(valid(ledger().runs.run(input('op-2026-11-28-0000aaaa', { via }), NOW)).state, via).toBe('queued');
    }
  });
});

describe('the run ledger', () => {
  it('answers a repeated run_id with its run, and another input with run_id_reused, leaving the run as it was', () => {
    const { runs, host } = ledger();
    const first = valid(runs.run(input('op-2026-11-28-0000aaaa'), NOW));
    expect(first).toEqual({
      run_id: 'op-2026-11-28-0000aaaa',
      op: 'backup_now',
      state: 'queued',
      code: null,
      started_at: iso(NOW),
      finished_at: null,
      effect_until: null,
      counters: {},
    });
    expect(runs.run(input('op-2026-11-28-0000aaaa'), NOW + 1000)).toEqual(first);
    expect(host.started).toEqual(['op-2026-11-28-0000aaaa']);
    const reused = valid(runs.run(input('op-2026-11-28-0000aaaa', { reason: 'backup_failed' }), NOW + 2000));
    expect(reused).toMatchObject({ state: 'refused', code: 'run_id_reused' });
    host.progress = 'running';
    expect(runs.read('op-2026-11-28-0000aaaa', NOW + 3000)?.state).toBe('running');
    expect(runs.read('op-2026-11-28-0000ffff', NOW)).toBeNull();
  });

  it('counts a failed run toward the daily cap, never a refused one; a new UTC day starts again', () => {
    const { runs, host } = ledger({ lastComplete: null });
    // A refusal first (a job runs): it does not take today's run.
    host.facts = { ...host.facts, active: true };
    expect(runs.run(input('op-2026-11-28-00000001'), NOW).code).toBe('busy');
    host.facts = { ...host.facts, active: false };
    expect(runs.run(input('op-2026-11-28-00000002'), NOW + 1000).state).toBe('queued');
    runs.finish(
      { runId: 'op-2026-11-28-00000002', succeeded: false, code: 'synthetic_outage', counters: {} },
      NOW + 60_000,
    );
    expect(runs.read('op-2026-11-28-00000002', NOW + 61_000)).toMatchObject({
      state: 'failed',
      code: 'synthetic_outage',
      finished_at: iso(NOW + 60_000),
    });
    host.facts = { ...host.facts, active: false };
    expect(runs.run(input('op-2026-11-28-00000003'), NOW + 2 * HOUR).code).toBe('daily_cap');
    // 00:00 UTC the next day.
    expect(runs.run(input('op-2026-11-29-00000004'), Date.parse('2026-11-29T00:00:00Z')).state).toBe('queued');
  });

  it('records a job end once, with its counters; a code that is not one becomes backup_failed', () => {
    const { runs } = ledger();
    runs.run(input('op-2026-11-28-0000aaaa'), NOW);
    runs.finish(
      { runId: 'op-2026-11-28-0000aaaa', succeeded: true, code: null, counters: { rows: 12, parts: 3, bytes: 4096 } },
      NOW + 5000,
    );
    runs.finish({ runId: 'op-2026-11-28-0000aaaa', succeeded: false, code: 'later', counters: {} }, NOW + 9000);
    expect(valid(runs.read('op-2026-11-28-0000aaaa', NOW + 10_000) ?? ({} as catalog.OpRun))).toEqual({
      run_id: 'op-2026-11-28-0000aaaa',
      op: 'backup_now',
      state: 'succeeded',
      code: null,
      started_at: iso(NOW),
      finished_at: iso(NOW + 5000),
      effect_until: null,
      counters: { rows: 12, parts: 3, bytes: 4096 },
    });
    const other = ledger();
    other.runs.run(input('op-2026-11-28-0000bbbb'), NOW);
    other.runs.finish({ runId: 'op-2026-11-28-0000bbbb', succeeded: false, code: 'Not A Code', counters: {} }, NOW + 1);
    expect(other.runs.read('op-2026-11-28-0000bbbb', NOW + 2)?.code).toBe('backup_failed');
  });

  it('records a run whose job is gone as failed: run_lost, or backup_unconfigured without the bucket', () => {
    const { runs, host } = ledger();
    runs.run(input('op-2026-11-28-0000aaaa'), NOW);
    host.progress = null;
    expect(runs.read('op-2026-11-28-0000aaaa', NOW + 1000)).toMatchObject({
      state: 'failed',
      code: 'run_lost',
      finished_at: iso(NOW + 1000),
    });
    // Recorded: a later read answers the same.
    host.progress = 'running';
    expect(runs.read('op-2026-11-28-0000aaaa', NOW + 2000)).toMatchObject({
      state: 'failed',
      code: 'run_lost',
      finished_at: iso(NOW + 1000),
    });
    const unbound = ledger();
    unbound.runs.run(input('op-2026-11-28-0000bbbb'), NOW);
    unbound.host.progress = null;
    unbound.host.lost = 'backup_unconfigured';
    expect(unbound.runs.read('op-2026-11-28-0000bbbb', NOW + 1000)).toMatchObject({
      state: 'failed',
      code: 'backup_unconfigured',
    });
  });

  it('keeps a refused run a day and a started one 30 days, a lost one settled before it goes', () => {
    const { runs, host, ids } = ledger({ lastComplete: null });
    host.facts = { ...host.facts, active: true };
    runs.run(input('op-2026-11-27-0000aaaa'), NOW - DAY);
    const start = (runId: string, at: number) => {
      host.facts = { ...host.facts, active: false };
      expect(runs.run(input(runId), at).state, runId).toBe('queued');
    };
    start('op-2026-10-28-0000bbbb', NOW - RUN_RETENTION_MS - DAY);
    runs.finish(
      { runId: 'op-2026-10-28-0000bbbb', succeeded: true, code: null, counters: {} },
      NOW - RUN_RETENTION_MS - DAY + 1000,
    );
    // A run whose job is gone and that nothing read since (a restore of its own backup): settled, then pruned.
    start('op-2026-10-29-0000cccc', NOW - RUN_RETENTION_MS - HOUR);
    start('op-2026-11-20-0000dddd', NOW - 8 * DAY);
    expect(ids()).toHaveLength(4);
    host.progress = null;
    host.facts = { ...host.facts, active: true };
    // The next run prunes: the refusal older than a day, the runs started more than 30 days ago.
    runs.run(input('op-2026-11-28-0000eeee'), NOW + REFUSED_RETENTION_MS - DAY + 1);
    expect(ids()).toEqual(['op-2026-11-20-0000dddd', 'op-2026-11-28-0000eeee']);
  });

  it('bounds refused runs apart from started ones: a full ledger answers unavailable for that kind only', () => {
    const { runs, host, db } = ledger();
    host.facts = { ...host.facts, active: true };
    db.exec(`WITH RECURSIVE n(i) AS (SELECT 1 UNION ALL SELECT i + 1 FROM n WHERE i < ${String(MAX_REFUSED)})
      INSERT INTO op_runs (run_id, input, op, day, started_at, outcome, code, finished_at)
      SELECT printf('op-2026-11-28-%08d', i), '{}', 'backup_now', '2026-11-28', ${String(NOW)}, 'refused', 'busy', ${String(NOW)} FROM n`);
    expect(() => runs.run(input('op-2026-11-28-ffffffff'), NOW + 1000)).toThrow(LedgerFull);
    // A run that may start still does.
    host.facts = { ...host.facts, active: false };
    expect(runs.run(input('op-2026-11-28-fffffffe'), NOW + 2000).state).toBe('queued');
  });

  it('bounds started runs apart from refused ones: a full ledger answers unavailable for a run that may start only', () => {
    const { runs, host, db } = ledger();
    // Ended runs of earlier UTC days within the window, so the daily cap does not refuse the new one first.
    db.exec(`WITH RECURSIVE n(i) AS (SELECT 1 UNION ALL SELECT i + 1 FROM n WHERE i < ${String(MAX_RUNS)})
      INSERT INTO op_runs (run_id, input, op, day, started_at, outcome, code, finished_at, counters)
      SELECT printf('op-2026-11-27-%08d', i), '{}', 'backup_now', '2026-11-27', ${String(NOW - DAY)}, 'succeeded', NULL, ${String(NOW - DAY)}, '{}' FROM n`);
    const rows = () => (db.prepare('SELECT count(*) AS n FROM op_runs').get() as { n: number }).n;
    expect(() => runs.run(input('op-2026-11-28-ffffffff'), NOW + 1000)).toThrow(LedgerFull);
    expect(host.started).toEqual([]);
    expect(rows()).toBe(MAX_RUNS);
    // A refused run is still recorded.
    host.facts = { ...host.facts, active: true };
    expect(valid(runs.run(input('op-2026-11-28-fffffffe'), NOW + 2000))).toMatchObject({
      state: 'refused',
      code: 'busy',
    });
    expect(rows()).toBe(MAX_RUNS + 1);
  });

  it('refuses an operation it does not run with unknown_op, and an input the contract refuses with InvalidInput', () => {
    const { runs, host } = ledger();
    expect([...OPERATIONS]).toEqual(['backup_now', 'mode_off', 'mode_live']);
    // An operation this code does not run, and the guard, which is never a run.
    for (const [i, op] of ['synthetic_unknown', 'shed'].entries()) {
      expect(valid(runs.run(input(`op-2026-11-28-0000000${String(i)}`, { op }), NOW)), op).toMatchObject({
        state: 'refused',
        code: 'unknown_op',
      });
    }
    expect(host.started).toEqual([]);
    for (const bad of [
      input('x'),
      input('op-2026-11-28-0000aaaa', { op: 'Backup Now' }),
      input('op-2026-11-28-0000aaaa', { via: 'cron' }),
      { ...input('op-2026-11-28-0000aaaa'), extra: 1 },
      null,
    ]) {
      expect(() => runs.run(bad, NOW), JSON.stringify(bad)).toThrow(InvalidInput);
    }
    expect(() => parseRunId('UPPER')).toThrow(InvalidInput);
    expect(parseRunId('op-2026-11-28-0000aaaa')).toBe('op-2026-11-28-0000aaaa');
    expect(parseRunOpInput(input('op-2026-11-28-0000aaaa')).op).toBe('backup_now');
  });
});

describe("backup_now's queue in the backup state", () => {
  const scheduledState = (fields: Partial<BackupState> = {}): BackupState => ({
    since: NOW - 10 * DAY,
    next_run: NOW + HOUR,
    failed_jobs: 1,
    status: 'failed',
    last_backup_at: NOW - 2 * DAY,
    last_key: 'backups/2026-11-26T114100Z/',
    error_code: 'storage_error',
    job: null,
    ...fields,
  });

  it('waits for the next step without holding anything up, is due at once, and is busy for a second run', () => {
    const { store } = database();
    const kv = new MemoryKv();
    const bucket = {} as R2Bucket;
    // No state yet (and nothing of the owner's): the first scheduled job starts at the next alarm.
    expect(manualFacts(bucket, kv, store, NOW)).toEqual({
      configured: true,
      empty: true,
      active: true,
      lastComplete: null,
    });
    expect(manualFacts(undefined, kv, store, NOW).configured).toBe(false);
    store.run(`INSERT INTO retired_labels (id, retire_time) VALUES ('old-label', ?)`, NOW);
    kv.put('backup', scheduledState());
    expect(manualFacts(bucket, kv, store, NOW)).toEqual({
      configured: true,
      empty: false,
      active: false,
      lastComplete: NOW - 2 * DAY,
    });
    // The scheduled job is due: busy (the next alarm starts it).
    expect(manualFacts(bucket, kv, store, NOW + HOUR).active).toBe(true);
    expect(backupSchedule(bucket, kv)).toEqual({ running: false, due: NOW + HOUR });
    queueManual(kv, 'op-2026-11-28-0000aaaa');
    expect(manualProgress(kv, 'op-2026-11-28-0000aaaa')).toBe('queued');
    expect(manualProgress(kv, 'op-2026-11-28-0000bbbb')).toBeNull();
    // Queued: no job runs yet (the pipeline goes on); the next step is due at once and starts it.
    expect(backupSchedule(bucket, kv)).toEqual({ running: false, due: 0 });
    expect(manualFacts(bucket, kv, store, NOW).active).toBe(true);
    expect(() => {
      queueManual(kv, 'op-2026-11-28-0000bbbb');
    }).toThrow('backup_busy');
    // The failed job stays failed while one waits (backup_failed clears only on a success).
    expect(backupFacts(bucket, kv)?.status).toBe('failed');
    dropManual(kv, 'op-2026-11-28-0000bbbb');
    expect(manualProgress(kv, 'op-2026-11-28-0000aaaa')).toBe('queued');
    dropManual(kv, 'op-2026-11-28-0000aaaa');
    expect(manualProgress(kv, 'op-2026-11-28-0000aaaa')).toBeNull();
    expect(backupSchedule(bucket, kv)).toEqual({ running: false, due: NOW + HOUR });
    // The schedule's own fields are left as they were.
    expect(kv.get<BackupState>('backup')).toMatchObject({ next_run: NOW + HOUR, failed_jobs: 1, manual: null });
  });

  it('reads a running job as running, and after a failed job as failed until one succeeds', () => {
    const kv = new MemoryKv();
    const bucket = {} as R2Bucket;
    const job = {
      manual: 'op-2026-11-28-0000aaaa',
      prefix: 'backups/2026-11-28T120000Z/',
      started_at: NOW,
      next_step: NOW + 1000,
      planned: true,
      schema_version: 13,
      errors: 0,
      cursors: [],
    };
    kv.put('backup', scheduledState({ job }));
    expect(manualProgress(kv, 'op-2026-11-28-0000aaaa')).toBe('running');
    expect(backupFacts(bucket, kv)?.status).toBe('failed');
    expect(backupSchedule(bucket, kv)).toEqual({ running: true, due: NOW + 1000 });
    kv.put('backup', scheduledState({ status: 'ok', error_code: '', job }));
    expect(backupFacts(bucket, kv)?.status).toBe('running');
    expect(backupFacts(undefined, kv)).toBeNull();
  });
});

describe('the Ops entrypoint', () => {
  const RUN: catalog.OpRun = {
    run_id: 'op-2026-11-28-0000aaaa',
    op: 'backup_now',
    state: 'queued',
    code: null,
    started_at: iso(NOW),
    finished_at: null,
    effect_until: null,
    counters: {},
  };
  /** Ops over a stub of MailsortState that answers `outcome` (or throws), recording what reached it. */
  function ops(outcome: OpRunOutcome | Error): { entry: InstanceType<typeof Ops>; reached: unknown[] } {
    const reached: unknown[] = [];
    const answer = (value: unknown) => {
      reached.push(value);
      if (outcome instanceof Error) return Promise.reject(outcome);
      return Promise.resolve(outcome);
    };
    const stub = { opsRunOp: answer, opsGetOpRun: answer };
    const env = { MAILSORT: { idFromName: () => 'id', get: () => stub } } as unknown as Env;
    return { entry: new Ops({} as ExecutionContext, env), reached };
  }

  it("answers the object's run and rejects with its code", async () => {
    expect(await ops({ ok: RUN }).entry.runOp(input(RUN.run_id) as catalog.RunOpInput)).toEqual(RUN);
    expect(await ops({ ok: RUN }).entry.getOpRun(RUN.run_id)).toEqual(RUN);
    await expect(ops({ error: 'not_found' }).entry.getOpRun(RUN.run_id)).rejects.toThrow('not_found');
    await expect(ops({ error: 'unavailable' }).entry.runOp(input(RUN.run_id) as catalog.RunOpInput)).rejects.toThrow(
      'unavailable',
    );
    // The object failing (a reset, a bug): unavailable, never its message.
    await expect(
      ops(new Error('synthetic failure with text')).entry.runOp(input(RUN.run_id) as catalog.RunOpInput),
    ).rejects.toThrow(/^unavailable$/);
  });

  it('reads the input strictly before the object is reached', async () => {
    const { entry, reached } = ops({ ok: RUN });
    await expect(entry.runOp({ ...input(RUN.run_id), via: 'cron' } as unknown as catalog.RunOpInput)).rejects.toThrow(
      'invalid_input',
    );
    await expect(entry.getOpRun('NOT AN ID')).rejects.toThrow('invalid_input');
    expect(reached).toEqual([]);
  });
});
