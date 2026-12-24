/**
 * Personal MCP's operations (src/op-runs.ts), its guard (src/guard.ts) and its Ops entrypoint (src/ops.ts) in Node:
 * personal-mcp/app.toml's `[[operations]]` (tools/service-catalog) against the operation table the code runs, the
 * guard's `shed` and the capabilities guard and op_catalog; the guard's input, bound, idempotency and expiry; what the
 * status says of the connection, the guard and the restore drill; and that a store error is `unavailable`. The run
 * ledger, the refusals and the backup's own words are @ziyixi/ops-kit's and @ziyixi/backup-kit's, tested there;
 * test/runtime/ops.test.ts runs the operations and the guard through a real service binding in workerd, and
 * test/events.test.ts the Alarm's checks while shed. Synthetic values only.
 */
import { readFileSync } from 'node:fs';
import { URL as NodeURL } from 'node:url';
import { GuardStateSchema, OpsStatusSchema } from '@ziyixi/proto/ops/v1/ops_pb';
import type * as wire from '@ziyixi/proto/ops/v1/ops_wire';
import { fromWire } from '@ziyixi/proto/wire-json';
import { parse } from 'smol-toml';
import { describe, expect, it, vi } from 'vitest';

vi.mock('cloudflare:workers', () => ({
  WorkerEntrypoint: class {
    ctx: unknown;
    env: unknown;
    constructor(ctx: unknown, env: unknown) {
      this.ctx = ctx;
      this.env = env;
    }
  },
}));

import type { Env } from '../src/env.ts';
import { OPERATION_TABLE } from '../src/op-runs.ts';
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
const iso = (time: number) => new Date(time).toISOString();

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
    restoring: false,
    unrestored: null,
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
      ...Object.keys(OPERATION_TABLE).map((id) => [id, 'run_op']),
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

/** The entrypoint over a stand-in for the store. */
function ops(stub: Record<string, () => Promise<unknown>>) {
  const env = { SUBSCRIPTIONS: { idFromName: () => ({}), get: () => stub } };
  return new Ops({} as ExecutionContext, env as unknown as Env);
}

it('says how the connection does: its counters, a rejected subscription and the sources it could not check', () => {
  const failed = { ...storeStatus(), subscriptions: 2, deliveries: { pending: 1, accepted: 4, failed: 0 } };
  const status = buildOpsStatus(
    {
      ...failed,
      last_delivery: {
        event_id: 'evt-1',
        state: 'accepted',
        attempts: 1,
        accepted_at: NOW + 500,
        error_code: null,
        event_at: iso(NOW),
      },
      sources: [
        { name: 'task.changed', checked_at: NOW - 1000, error_code: 'source_unavailable' },
        { name: 'mail.ready', checked_at: NOW, error_code: 'cursor_reset_required' },
      ],
      work: { open: 1, waiting: 0, pending_reports: 0 },
      last_tool_at: NOW - 2000,
      last_subscription_at: NOW - 3000,
      last_subscription_request: {
        method: 'events/subscribe',
        phase: 'rejected',
        rpc_code: -32015,
        reason: 'challenge_failed',
      },
    },
    NOW,
  );
  expect(status).toMatchObject({
    health: 'degraded',
    capabilities: ['guard', 'op_catalog'],
    counters: {
      active_subscriptions: 2,
      pending_deliveries: 1,
      accepted_deliveries: 4,
      failed_deliveries: 0,
      last_tool_at_ms: NOW - 2000,
      last_subscription_at_ms: NOW - 3000,
      last_source_check_at_ms: NOW,
      last_event_at_ms: NOW,
      last_delivery_at_ms: NOW + 500,
    },
    signals: [
      { code: 'source_unavailable', severity: 'critical', metrics: { count: 2 } },
      { code: 'subscription_rejected', severity: 'critical', metrics: { rpc_code: -32015 } },
    ],
  });
});

it('is down, with no capability, while the store does not answer, whose own error never leaves it', async () => {
  const broken = () => Promise.reject(new Error('SQLITE_ERROR: synthetic'));
  const entrypoint = ops({ getOpsStatus: broken, setGuard: broken });
  expect(await entrypoint.status()).toMatchObject({
    health: 'down',
    capabilities: [],
    signals: [{ code: 'status_unavailable', severity: 'critical' }],
  });
  await expect(entrypoint.setGuard({ level: 'normal', reason: 'owner_clear', until: null })).rejects.toThrow(
    /^unavailable$/,
  );
  await expect(entrypoint.setGuard(undefined as never)).rejects.toThrow(/^invalid_input$/);
});
