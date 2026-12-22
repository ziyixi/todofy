/**
 * Watch's ops.catalog.v1 (src/op-runs.ts) in Node: watch/app.toml's
 * `[[operations]]` (tools/service-catalog) against the operation table the code runs and the capabilities its status
 * names; pause_checks and a job's end in the shared ledger, on real SQLite behind the SqlStorage surface Store uses; and
 * backup_now's queue in the backup state (src/backup.ts). test/runtime/ops.test.ts runs both through a real service
 * binding in workerd. Synthetic values only.
 */
import { readFileSync } from 'node:fs';
import { DatabaseSync, type SQLInputValue } from 'node:sqlite';
import { OpRunSchema } from '@ziyixi/proto/ops/catalog/v1/op_catalog_pb';
import type * as catalog from '@ziyixi/proto/ops/catalog/v1/op_catalog_wire';
import { fromWire } from '@ziyixi/proto/wire-json';
import { parse } from 'smol-toml';
import { describe, expect, it } from 'vitest';

import {
  backupDue,
  backupFacts,
  backupRunning,
  dropManual,
  manualFacts,
  manualProgress,
  queueManual,
} from '../src/backup.ts';
import {
  activePause,
  OPERATION_TABLE,
  OPERATIONS,
  OpRunStore,
  pauseRefusal,
  type BackupNowFacts,
} from '../src/op-runs.ts';
import { WATCH_CAPABILITIES } from '../src/ops-status.ts';
import { Store } from '../src/store.ts';

const NOW = Date.parse('2026-11-28T12:00:00.000Z');
const HOUR = 3_600_000;
const DAY = 24 * HOUR;
const iso = (time: number) => new Date(time).toISOString();
const FACTS: BackupNowFacts = { configured: true, empty: false, active: false, lastComplete: NOW - 2 * DAY };

/** A file next to this test (the Workers URL type is not Node's, so paths are strings). */
const path = (relative: string): string => decodeURIComponent(new URL(relative, import.meta.url).pathname);

/** A migrated Store on real SQLite, and a transaction over the same database (a savepoint). */
function database(): { store: Store; transact: <T>(fn: () => T) => T } {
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
  return { store, transact };
}

/** Watch's ledger, whose backup_now may start and whose job stays queued. */
function ledger() {
  const { store, transact } = database();
  const started: string[] = [];
  const runs = new OpRunStore(store, transact, {
    facts: () => FACTS,
    start: (runId) => {
      started.push(runId);
    },
    progress: () => 'queued',
    lost: () => 'run_lost',
  });
  return { runs, started, store };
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

describe('the operations watch/app.toml declares', () => {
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
  const manifest = parse(readFileSync(path('../../app.toml'), 'utf8')) as unknown as {
    operations_test: string;
    operations: Declared[];
  };

  it('are the ones this code runs, with the facts it enforces, and the capabilities its status names', () => {
    expect(manifest.operations_test).toBe('watch/worker/test/op-runs.test.ts');
    // The guard is ops-v1's setGuard (capability guard); every other operation is a run of this code's table.
    expect(manifest.operations.filter((op) => op.method === 'set_guard').map((op) => op.id)).toEqual(['shed']);
    expect(manifest.operations.filter((op) => op.method === 'run_op').map((op) => op.id)).toEqual([...OPERATIONS]);
    expect([...WATCH_CAPABILITIES]).toEqual(['guard', 'op_catalog']);
    for (const op of manifest.operations.filter((declared) => declared.method === 'run_op')) {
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
    }
    // The backup reads the object and writes its own buckets: no outside source, no model. The pause writes three meta
    // rows of the object and nothing else.
    const costs = Object.fromEntries(manifest.operations.map((op) => [op.id, op.cost]));
    expect(costs.backup_now).toEqual({ source_requests: 0, model_microusd: 0 });
    expect(costs.pause_checks).toEqual({ source_requests: 0, storage_requests: 0, model_microusd: 0 });
    // pause_checks takes always an until within its bound, never a target, from whoever asks, with no daily limit.
    const bound = OPERATION_TABLE.pause_checks.untilMaxHours * HOUR;
    expect(pauseRefusal({ until: iso(NOW + bound) }, NOW)).toBeNull();
    expect(pauseRefusal({ until: iso(NOW + bound + 1000) }, NOW)).toBe('until_too_far');
    expect(pauseRefusal({}, NOW)).toBe('invalid_argument');
    expect(pauseRefusal({ target: 'synthetic-target', until: iso(NOW + HOUR) }, NOW)).toBe('invalid_argument');
    for (const via of ['home', 'agent', 'owner_mcp', 'owner_home']) {
      expect(valid(ledger().runs.run(pauseInput('op-2026-11-28-0000bbbb', NOW + HOUR, { via }), NOW)).state, via).toBe(
        'succeeded',
      );
    }
    const many = ledger();
    for (let i = 0; i < 12; i++)
      expect(
        many.runs.run(pauseInput(`op-2026-11-28-0000c${String(i).padStart(3, '0')}`, NOW + HOUR), NOW + i).state,
      ).toBe('succeeded');
  });
});

const pauseInput = (runId: string, until: number | null, extra: Record<string, unknown> = {}) =>
  input(runId, { op: 'pause_checks', until: until === null ? null : iso(until), reason: 'watches_broken', ...extra });

describe('pause_checks', () => {
  it('pauses until its until, a later run replacing it, and an until at or before now ends it', () => {
    const { runs, store, started } = ledger();
    expect(activePause(store, NOW)).toBeNull();
    const paused = valid(runs.run(pauseInput('op-2026-11-28-0000d001', NOW + 2 * HOUR), NOW));
    expect(paused).toEqual({
      run_id: 'op-2026-11-28-0000d001',
      op: 'pause_checks',
      state: 'succeeded',
      code: null,
      started_at: iso(NOW),
      finished_at: iso(NOW),
      effect_until: iso(NOW + 2 * HOUR),
      counters: {},
    });
    expect(activePause(store, NOW + HOUR)).toEqual({ until: NOW + 2 * HOUR, since: NOW });
    expect(started).toEqual([]);
    expect(runs.run(pauseInput('op-2026-11-28-0000d001', NOW + 2 * HOUR), NOW + 1000)).toEqual(paused);
    expect(runs.run(pauseInput('op-2026-11-28-0000d001', NOW + 3 * HOUR), NOW + 1000).code).toBe('run_id_reused');
    // A later run replaces it (later here), keeping its beginning; the earlier run keeps the end it set.
    const later = valid(runs.run(pauseInput('op-2026-11-28-0000d002', NOW + 5 * HOUR), NOW + HOUR));
    expect(later.effect_until).toBe(iso(NOW + 5 * HOUR));
    expect(activePause(store, NOW + 3 * HOUR)).toEqual({ until: NOW + 5 * HOUR, since: NOW });
    expect(runs.read('op-2026-11-28-0000d001', NOW + 3 * HOUR)?.effect_until).toBe(iso(NOW + 2 * HOUR));
    const end = valid(runs.run(pauseInput('op-2026-11-28-0000d003', NOW + 3 * HOUR), NOW + 3 * HOUR));
    expect([end.state, end.effect_until, end.counters]).toEqual(['succeeded', null, { ended: 1 }]);
    expect(activePause(store, NOW + 3 * HOUR)).toBeNull();
    expect(runs.run(pauseInput('op-2026-11-28-0000d004', NOW), NOW + 3 * HOUR).counters).toEqual({ ended: 0 });
    // Refused runs change no pause.
    runs.run(pauseInput('op-2026-11-28-0000d005', NOW + 4 * HOUR), NOW + 3 * HOUR);
    for (const [runId, until, extra, code] of [
      ['op-2026-11-28-0000d006', null, {}, 'invalid_argument'],
      ['op-2026-11-28-0000d007', NOW + 4 * HOUR, { target: 'synthetic-target' }, 'invalid_argument'],
      ['op-2026-11-28-0000d008', NOW + 28 * HOUR, {}, 'until_too_far'],
    ] as const) {
      const refused = valid(runs.run(pauseInput(runId, until, extra), NOW + 3 * HOUR));
      expect([refused.state, refused.code, refused.effect_until], code).toEqual(['refused', code, null]);
      expect(activePause(store, NOW + 3 * HOUR)).toEqual({ until: NOW + 4 * HOUR, since: NOW + 3 * HOUR });
    }
  });

  it("holds every scheduled check but the owner's, and its end needs no caller", () => {
    const { runs, store } = ledger();
    expect(store.dueWatches(NOW, 10, null, true)).toEqual([]);
    runs.run(pauseInput('op-2026-11-28-0000e001', NOW + HOUR), NOW);
    expect(activePause(store, NOW + HOUR - 1)).not.toBeNull();
    expect(activePause(store, NOW + HOUR)).toBeNull();
    expect(OPERATION_TABLE.pause_checks.untilMaxHours).toBe(24);
  });
});

// The ledger's own rules (idempotency, refusal order, caps, retention, bounds) are packages/ops-kit's tests.
describe('the run ledger', () => {
  it('records a job end once, with its counters; a code that is not one becomes backup_failed', () => {
    const { runs } = ledger();
    runs.run(input('op-2026-11-28-0000aaaa'), NOW);
    runs.finish(
      {
        runId: 'op-2026-11-28-0000aaaa',
        succeeded: true,
        code: null,
        counters: { rows: 12, parts: 3, bytes: 4096, evidence_objects: 2, evidence_missing: 0 },
      },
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
      counters: { rows: 12, parts: 3, bytes: 4096, evidence_objects: 2, evidence_missing: 0 },
    });
    const other = ledger();
    other.runs.run(input('op-2026-11-28-0000bbbb'), NOW);
    other.runs.finish({ runId: 'op-2026-11-28-0000bbbb', succeeded: false, code: 'Not A Code', counters: {} }, NOW + 1);
    expect(other.runs.read('op-2026-11-28-0000bbbb', NOW + 2)?.code).toBe('backup_failed');
  });
});

describe("backup_now's queue in the backup state", () => {
  it('waits for the next step without blocking a write, is due at once, and is busy for a second run', () => {
    const { store } = database();
    // No state yet: the first scheduled job starts at the next alarm.
    expect(manualFacts(store, true, NOW)).toMatchObject({
      configured: true,
      empty: true,
      active: true,
      lastComplete: null,
    });
    store.setMeta(
      'backup',
      JSON.stringify({
        since: NOW - DAY,
        next_run: NOW + HOUR,
        failed_jobs: 0,
        status: 'failed',
        last_backup_at: NOW - 2 * DAY,
        last_key: 'backups/2026-11-26T112300Z/',
        error_code: 'storage_error',
        job: null,
      }),
    );
    expect(manualFacts(store, true, NOW)).toMatchObject({ active: false, lastComplete: NOW - 2 * DAY });
    // The scheduled job is due: busy (the next alarm starts it).
    expect(manualFacts(store, true, NOW + HOUR).active).toBe(true);
    queueManual(store, 'op-2026-11-28-0000aaaa', NOW);
    expect(manualProgress(store, 'op-2026-11-28-0000aaaa')).toBe('queued');
    expect(manualProgress(store, 'op-2026-11-28-0000bbbb')).toBeNull();
    expect(backupRunning(store)).toBe(false);
    expect(backupDue(store, NOW)).toBe(NOW);
    expect(manualFacts(store, true, NOW).active).toBe(true);
    expect(() => {
      queueManual(store, 'op-2026-11-28-0000bbbb', NOW);
    }).toThrow('backup_busy');
    // The failed job stays failed while one waits (backup_failed clears only on a success).
    expect(backupFacts(store).status).toBe('failed');
    dropManual(store, 'op-2026-11-28-0000bbbb');
    expect(manualProgress(store, 'op-2026-11-28-0000aaaa')).toBe('queued');
    dropManual(store, 'op-2026-11-28-0000aaaa');
    expect(manualProgress(store, 'op-2026-11-28-0000aaaa')).toBeNull();
    expect(backupDue(store, NOW)).toBe(NOW + HOUR);
  });
});
