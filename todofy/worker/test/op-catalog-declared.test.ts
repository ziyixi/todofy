/**
 * todofy/app.toml's [[operations]] match core/op-catalog.ts OPERATION_TABLE and core/ops.ts CAPABILITIES.
 */
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { HOUR_MS } from '@ziyixi/ops-kit';
import { create } from '@ziyixi/proto/protobuf';
import { RunOpInputSchema } from '@ziyixi/proto/ops/catalog/v1/op_catalog_pb';
import { parse } from 'smol-toml';
import { expect, it } from 'vitest';
import { OPERATION_TABLE, pauseRefusal } from '../src/core/op-catalog.ts';
import { CAPABILITIES } from '../src/core/ops.ts';

interface AppManifest {
  readonly operations: readonly {
    readonly id: string;
    readonly method: string;
    readonly tier: string;
    readonly undo: string;
    readonly target?: string;
    readonly until_max_hours?: number;
    readonly per_utc_day?: number;
    readonly via?: readonly string[];
    readonly cost: {
      readonly model_microusd: number;
      readonly source_requests: number;
      readonly storage_requests?: number;
    };
    readonly expected_signals?: readonly { readonly source: string; readonly code: string }[];
  }[];
  readonly entries: readonly { readonly status: { readonly type: string; readonly guard: boolean } }[];
}

const APP = parse(readFileSync(resolve(import.meta.dirname, '../../app.toml'), 'utf8')) as unknown as AppManifest;

it('every run_op operation matches OPERATION_TABLE', () => {
  const declared = Object.fromEntries(APP.operations.filter((op) => op.method === 'run_op').map((op) => [op.id, op]));
  expect(Object.keys(declared).sort()).toEqual(Object.keys(OPERATION_TABLE).sort());
  for (const [opId, facts] of Object.entries(OPERATION_TABLE)) {
    const op = declared[opId];
    expect(op).toBeDefined();
    if (!op) continue;
    expect([op.tier, op.undo]).toEqual([facts.tier, facts.undo]);
    expect([op.target ?? null, op.until_max_hours ?? null]).toEqual([facts.target, facts.untilMaxHours]);
    expect(op.per_utc_day ?? null).toEqual(facts.perUtcDay);
    expect(op.via ?? null).toEqual(facts.via);
    expect(op.cost.model_microusd).toBe(facts.modelMicrousd);
    expect(op.cost.source_requests).toBe(0);
  }
  expect(declared['retry_stuck_events']?.expected_signals).toBeUndefined();
  const pause = declared['pause_processing'];
  expect(pause?.cost).toEqual({ source_requests: 0, storage_requests: 0, model_microusd: 0 });
  expect(pause?.expected_signals).toEqual([
    { source: 'todofy', code: 'op_paused' },
    { source: 'todofy', code: 'due_backlog' },
    { source: 'todofy', code: 'attention' },
  ]);
});

it('pause_processing enforces the declared until bound', () => {
  const now = 1_795_000_000_000;
  const bound = (OPERATION_TABLE['pause_processing']?.untilMaxHours ?? 0) * HOUR_MS;
  const req = (untilMs: number | null, target?: string) =>
    create(RunOpInputSchema, {
      runId: 'op-2026-11-28-3f9c1a2b',
      op: 'pause_processing',
      ...(target === undefined ? {} : { target }),
      ...(untilMs === null ? {} : { until: new Date(untilMs).toISOString().replace('.000Z', 'Z') }),
      reason: 'r',
      via: 'agent',
    });
  expect(pauseRefusal(req(now + bound), false, now)).toBeNull();
  expect(pauseRefusal(req(now + bound + 1000), false, now)).toBe('until_too_far');
  expect(pauseRefusal(req(null), false, now)).toBe('invalid_argument');
  expect(pauseRefusal(req(now + 1000, 'x'), false, now)).toBe('invalid_argument');
  expect(pauseRefusal(req(now - 1000), false, now)).toBeNull();
});

it('reports op_catalog capability and shed guard', () => {
  expect(CAPABILITIES).toContain('op_catalog');
  expect(APP.operations.filter((op) => op.method === 'set_guard').map((op) => op.id)).toEqual(['shed']);
  expect(APP.entries[0]?.status).toMatchObject({ type: 'ops_v1', guard: true });
});
