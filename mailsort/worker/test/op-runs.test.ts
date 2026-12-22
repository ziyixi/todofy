/**
 * Mailsort's operations (src/op-runs.ts) and its Ops entrypoint (src/ops.ts) in Node: mailsort/app.toml's `[[operations]]`
 * (tools/service-catalog) against the operation table the code runs and the capabilities its status names; the mode
 * operations over the shared run ledger (@ziyixi/ops-kit, tested there with backup_now); and the entrypoint's strict input
 * and error codes. test/runtime/ops.test.ts runs them through a real service binding in workerd. Synthetic values only.
 */
import { readFileSync } from 'node:fs';
import { DatabaseSync, type SQLInputValue } from 'node:sqlite';
import { OpRunSchema } from '@ziyixi/proto/ops/catalog/v1/op_catalog_pb';
import type * as catalog from '@ziyixi/proto/ops/catalog/v1/op_catalog_wire';
import { OpLedger } from '@ziyixi/ops-kit';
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
import { modeHosts, modeRefusal, OPERATION_TABLE } from '../src/op-runs.ts';
import { Ops } from '../src/ops.ts';
import { MAILSORT_CAPABILITIES } from '../src/ops-status.ts';
import type { OpRunOutcome } from '../src/state.ts';
import { Store } from '../src/store.ts';

const NOW = Date.parse('2026-11-28T12:00:00.000Z');
const HOUR = 3_600_000;
const iso = (time: number) => new Date(time).toISOString();

/** A file next to this test (the Workers URL type is not Node's, so paths are strings). */
const path = (relative: string): string => decodeURIComponent(new URL(relative, import.meta.url).pathname);

/** A migrated Store on real SQLite. */
function database(): Store {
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
  return store;
}

/** The run ledger over the mode operations, whose mode and ceiling the test sets. */
function ledger() {
  const host = {
    ceiling: 'live' as 'off' | 'shadow' | 'live',
    mode: 'shadow' as 'off' | 'shadow' | 'live',
    modeWrites: 0,
  };
  const runs = new OpLedger({
    sql: database(),
    transact: (fn) => fn(),
    failureCode: 'backup_failed',
    hosts: modeHosts({
      ceiling: () => host.ceiling,
      setMode: (mode) => {
        if (host.mode === mode) return false;
        host.mode = mode;
        host.modeWrites += 1;
        return true;
      },
    }),
  });
  return { runs, host };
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
    readonly effect_mode?: string;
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
    expect(manifest.operations.filter((op) => op.method === 'run_op').map((op) => op.id)).toEqual(
      Object.keys(OPERATION_TABLE),
    );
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
    // The mode by which Home sees that the owner or mode_live put mode_off back; live is how the app normally runs.
    expect(
      manifest.operations.flatMap((op) => (op.effect_mode === undefined ? [] : [[op.id, op.effect_mode]])),
    ).toEqual([['mode_off', 'sorting_off']]);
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
    expect([host.mode, host.modeWrites]).toEqual(['off', 1]);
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
