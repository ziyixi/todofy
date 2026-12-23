/**
 * ops.catalog.v1, Model Router's side, in Node: model-router/app.toml's `[[operations]]` (tools/service-catalog) against
 * the operation table the code runs and the capability its status reports, and pause_background_callers over the object's
 * KV. The ledger's rules are packages/ops-kit's and backup_now's packages/backup-kit's; test/runtime/ops-catalog.test.ts
 * runs both through the entrypoint.
 */
import { readFileSync } from 'node:fs';
import { URL as NodeURL } from 'node:url';
import type { OpHost } from '@ziyixi/ops-kit';
import { parse } from 'smol-toml';
import { describe, expect, it } from 'vitest';
import {
  BACKGROUND_CALLERS,
  callerPause,
  MODEL_ROUTER_CAPABILITIES,
  OPERATION_TABLE,
  pauseHost,
} from '../src/ops-catalog.ts';

const NOW = Date.parse('2026-10-14T09:30:00.000Z');
const HOUR = 3_600_000;
const iso = (offset: number) => new Date(NOW + offset).toISOString();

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
    readonly expected_signals?: unknown[];
  }
  const manifest = parse(readFileSync(new NodeURL('../../app.toml', import.meta.url), 'utf8')) as unknown as {
    operations_test: string;
    operations: Declared[];
    entries: { status: { type: string; guard: boolean } }[];
  };

  it('are exactly the ones this code runs, with the facts it enforces (capability op_catalog, no guard)', () => {
    expect(manifest.operations_test, 'the catalog names this test').toBe(
      'model-router/worker/test/ops-catalog.test.ts',
    );
    const runs = manifest.operations.filter((op) => op.method === 'run_op');
    expect(runs.map((op) => op.id)).toEqual(Object.keys(OPERATION_TABLE));
    expect(MODEL_ROUTER_CAPABILITIES, 'Home calls only an app whose status has op_catalog').toContain('op_catalog');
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
    }
    // backup_now, T1 without an approval: it calls no model and no outside source; no signal of its own.
    const [backup, pause] = runs;
    expect(backup?.cost).toEqual({ source_requests: 0, model_microusd: 0 });
    expect(backup?.expected_signals).toBeUndefined();
    // pause_background_callers writes three values of the object and calls nothing; its pause is the status's signal.
    expect(pause?.cost).toEqual({ source_requests: 0, storage_requests: 0, model_microusd: 0 });
    expect(pause?.expected_signals).toEqual([{ source: 'model-router', code: 'op_paused' }]);
    // No guard: no shed, and the entry Home reaches says so.
    expect(manifest.operations.filter((op) => op.method === 'set_guard')).toEqual([]);
    expect(MODEL_ROUTER_CAPABILITIES).not.toContain('guard');
    expect(manifest.entries.map((entry) => entry.status)).toMatchObject([{ type: 'ops_v1', guard: false }]);
  });
});

describe('pause_background_callers', () => {
  function object() {
    const values = new Map<string, unknown>();
    const kv = {
      get: (key: string) => values.get(key),
      put: (key: string, value: unknown) => {
        values.set(key, value);
      },
      delete: (key: string) => values.delete(key),
    } as Parameters<typeof pauseHost>[0];
    const state = { maintenance: false };
    return { kv, state, host: pauseHost(kv, () => state.maintenance) };
  }
  const request = (runId: string, fields: { until?: string; target?: string }) =>
    ({ runId, op: 'pause_background_callers', reason: 'model_spend_high', ...fields }) as unknown as Parameters<
      OpHost['start']
    >[0];

  it('pauses until its until, a later run replacing it, and an until at or before now ends it', () => {
    const { kv, host } = object();
    expect(callerPause(kv, NOW)).toBeNull();
    host.start(request('op-1', { until: iso(2 * HOUR) }), NOW);
    expect(callerPause(kv, NOW + HOUR)).toEqual({ until: NOW + 2 * HOUR, since: NOW });
    host.start(request('op-2', { until: iso(5 * HOUR) }), NOW + HOUR);
    expect(callerPause(kv, NOW + 3 * HOUR), 'still the one that began at NOW').toEqual({
      until: NOW + 5 * HOUR,
      since: NOW,
    });
    expect(callerPause(kv, NOW + 5 * HOUR), 'it ends by itself').toBeNull();
    host.start(request('op-3', { until: iso(3 * HOUR) }), NOW + 3 * HOUR);
    expect(callerPause(kv, NOW + 3 * HOUR)).toBeNull();
  });

  it('refuses a target, a missing or too late until, and maintenance', () => {
    const { host, state } = object();
    const bound = OPERATION_TABLE.pause_background_callers.untilMaxHours * HOUR;
    const refusal = (fields: Parameters<typeof request>[1]) => host.refusal(request('op-1', fields), 0, NOW);
    expect(refusal({ until: iso(bound) })).toBeNull();
    expect(refusal({ until: iso(bound + 1000) })).toBe('until_too_far');
    expect(refusal({})).toBe('invalid_argument');
    expect(refusal({ target: 'requests', until: iso(HOUR) })).toBe('invalid_argument');
    state.maintenance = true;
    expect(refusal({ until: iso(0) }), 'an end too').toBe('maintenance');
  });

  it("holds the apps' callers and never the owner's console", () => {
    expect(BACKGROUND_CALLERS).toEqual(['mailsort', 'todofy', 'books', 'newsletter', 'flows']);
  });
});
