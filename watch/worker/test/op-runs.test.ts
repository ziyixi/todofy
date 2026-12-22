/**
 * Watch's ops.catalog.v1 (src/op-runs.ts) in Node: watch/app.toml's
 * `[[operations]]` (tools/service-catalog) against the operation table the code runs and the capabilities its status
 * names; pause_checks in the shared ledger (@ziyixi/ops-kit, tested there with backup_now), on real SQLite behind the
 * SqlStorage surface Store uses. test/runtime/ops.test.ts runs both through a real service binding in workerd.
 * Synthetic values only.
 */
import { readFileSync } from 'node:fs';
import { DatabaseSync } from 'node:sqlite';
import { OpLedger } from '@ziyixi/ops-kit';
import { OpRunSchema } from '@ziyixi/proto/ops/catalog/v1/op_catalog_pb';
import type * as catalog from '@ziyixi/proto/ops/catalog/v1/op_catalog_wire';
import { fromWire } from '@ziyixi/proto/wire-json';
import { parse } from 'smol-toml';
import { describe, expect, it } from 'vitest';

import { activePause, OPERATION_TABLE, pauseHosts, pauseRefusal } from '../src/op-runs.ts';
import { WATCH_CAPABILITIES } from '../src/ops-status.ts';
import { Store } from '../src/store.ts';
import { sqlStorage } from './sqlite.ts';

const NOW = Date.parse('2026-11-28T12:00:00.000Z');
const HOUR = 3_600_000;
const iso = (time: number) => new Date(time).toISOString();

/** A file next to this test (the Workers URL type is not Node's, so paths are strings). */
const path = (relative: string): string => decodeURIComponent(new URL(relative, import.meta.url).pathname);

/** The run ledger over Watch's own operation, on a migrated Store. */
function ledger() {
  const store = new Store(sqlStorage(new DatabaseSync(':memory:')));
  store.migrate();
  const runs = new OpLedger({
    sql: store,
    transact: (fn) => fn(),
    failureCode: 'backup_failed',
    hosts: pauseHosts(store),
  });
  return { runs, store };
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
    expect(manifest.operations.filter((op) => op.method === 'run_op').map((op) => op.id)).toEqual(
      Object.keys(OPERATION_TABLE),
    );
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
    const { runs, store } = ledger();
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
