/**
 * Personal MCP's operations (src/op-runs.ts) and its Ops entrypoint (src/ops.ts) in Node: personal-mcp/app.toml's
 * `[[operations]]` (tools/service-catalog) against the operation table the code runs and the capability op_catalog; what
 * the status says of the connection and the restore drill; and that a store error is `unavailable`. The run ledger, the
 * refusals and the backup's own words are @ziyixi/ops-kit's and @ziyixi/backup-kit's, tested there;
 * test/runtime/ops.test.ts runs the operations through a real service binding in workerd. Synthetic values only.
 */
import { readFileSync } from 'node:fs';
import { URL as NodeURL } from 'node:url';
import { OpsStatusSchema } from '@ziyixi/proto/ops/v1/ops_pb';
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
import { DRILL_KEY, STATE_KEYS } from '../src/backup.ts';

const NOW = Date.parse('2026-11-28T12:00:00.000Z');
const HOUR = 3_600_000;
const iso = (time: number) => new Date(time).toISOString();

/** What SubscriptionStore.status() answers for an idle store. */
function storeStatus(): NonNullable<Parameters<typeof buildOpsStatus>[0]> {
  return {
    stage: 'work_memory',
    build_sha: 'synthetic',
    subscriptions: 0,
    deliveries: {},
    last_delivery: null,
    sources: [],
    work: { open: 0, waiting: 0, pending_reports: 0 },
    last_tool_at: null,
    last_older_protocol_at: null,
    last_refused_request: null,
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
  };
}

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

  it('are exactly the ones this code runs, with the facts it enforces (capability op_catalog)', () => {
    expect(manifest.operations_test).toBe('personal-mcp/worker/test/ops.test.ts');
    // Every operation is a run of this code's table.
    expect(manifest.operations.map((op) => [op.id, op.method])).toEqual(
      Object.keys(OPERATION_TABLE).map((id) => [id, 'run_op']),
    );
    // Home calls runOp only on an app whose status has op_catalog.
    expect(PERSONAL_MCP_CAPABILITIES).toEqual(['op_catalog']);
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
      // The backup reads the store and writes its own bucket: no outside source, no model.
      expect(op.cost, op.id).toEqual({ source_requests: 0, model_microusd: 0 });
    }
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
      { code: 'restore_drill_failed', metrics: { part_missing: 1, age_hours: 1 } },
      { code: 'restore_drill_stale', metrics: { has_passed: 0 } },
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
    capabilities: ['op_catalog'],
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
      { code: 'source_unavailable', metrics: { count: 2 } },
      { code: 'subscription_rejected', metrics: { rpc_code: -32015 } },
    ],
  });
});

it('is down, with no capability, while the store does not answer, whose own error never leaves it', async () => {
  const broken = () => Promise.reject(new Error('SQLITE_ERROR: synthetic'));
  const entrypoint = ops({ getOpsStatus: broken, runOp: broken });
  expect(await entrypoint.status()).toMatchObject({
    health: 'down',
    capabilities: [],
    signals: [{ code: 'status_unavailable' }],
  });
  const input = {
    run_id: 'op-2026-11-28-0000aaaa',
    op: 'backup_now',
    target: null,
    until: null,
    reason: 'synthetic',
    via: 'agent',
  } as const;
  await expect(entrypoint.runOp(input)).rejects.toThrow(/^unavailable$/);
  await expect(entrypoint.runOp(undefined as never)).rejects.toThrow(/^invalid_input$/);
});
