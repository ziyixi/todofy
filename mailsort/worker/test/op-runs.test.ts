/**
 * Mailsort's operations (src/op-runs.ts) and its Ops entrypoint (src/ops.ts) in Node: mailsort/app.toml's `[[operations]]`
 * (tools/service-catalog) against the operation table the code runs and the capabilities its status names; and
 * the entrypoint's strict input and error codes. The run ledger is @ziyixi/ops-kit's, tested there;
 * test/runtime/ops.test.ts runs backup_now through a real service binding in workerd. Synthetic values only.
 */
import { readFileSync } from 'node:fs';
import type * as catalog from '@ziyixi/proto/ops/catalog/v1/op_catalog_wire';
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
import { OPERATION_TABLE } from '../src/op-runs.ts';
import { Ops } from '../src/ops.ts';
import { MAILSORT_CAPABILITIES } from '../src/ops-status.ts';
import type { OpRunOutcome } from '../src/state.ts';

const NOW = Date.parse('2026-11-28T12:00:00.000Z');
const iso = (time: number) => new Date(time).toISOString();

/** A file next to this test (the Workers URL type is not Node's, so paths are strings). */
const path = (relative: string): string => decodeURIComponent(new URL(relative, import.meta.url).pathname);

const input = (runId: string) => ({
  run_id: runId,
  op: 'backup_now',
  target: null,
  until: null,
  reason: 'backup_stale',
  via: 'agent',
});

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
  };

  it('are the ones this code runs, with the facts it enforces, and the capabilities its status names', () => {
    expect(manifest.operations_test).toBe('mailsort/worker/test/op-runs.test.ts');
    // Every operation is a run of this code's table.
    expect(manifest.operations.map((op) => [op.id, op.method])).toEqual(
      Object.keys(OPERATION_TABLE).map((id) => [id, 'run_op']),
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
      // No signal of its own.
      expect(op.expected_signals, op.id).toBeUndefined();
    }
    const costs = Object.fromEntries(manifest.operations.map((op) => [op.id, op.cost]));
    // The backup reads the object and writes its own bucket: no outside source, no model.
    expect(costs.backup_now).toEqual({ source_requests: 0, model_microusd: 0 });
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
