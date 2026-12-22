/**
 * ops.catalog.v1, the links app's side, in Node: links/app.toml's `[[operations]]` (tools/service-catalog) against the
 * operation table the code runs and the capability its status reports.
 * The ledger's rules are packages/ops-kit's; test/runtime/ops-catalog.test.ts runs backup_now through the entrypoint.
 */
import { readFileSync } from 'node:fs';
import { URL as NodeURL } from 'node:url';
import { parse } from 'smol-toml';
import { describe, expect, it } from 'vitest';
import { OPERATION_TABLE } from '../src/ops-catalog.ts';
import { LINKS_CAPABILITIES } from '../src/ops-status.ts';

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
    entries: { status: { type: string; guard: boolean } }[];
  };

  it('are exactly the ones this code runs, with the facts it enforces (capability op_catalog, no guard)', () => {
    expect(manifest.operations_test, 'the catalog names this test').toBe('links/worker/test/ops-catalog.test.ts');
    const runs = manifest.operations.filter((op) => op.method === 'run_op');
    expect(runs.map((op) => op.id)).toEqual(Object.keys(OPERATION_TABLE));
    expect(LINKS_CAPABILITIES, 'Home calls only an app whose status has op_catalog').toContain('op_catalog');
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
      // T1 without an approval: it calls no model and no outside source.
      expect(op.cost, op.id).toEqual({ source_requests: 0, model_microusd: 0 });
    }
    // No guard: no shed, and the entry Home reaches says so.
    expect(manifest.operations.filter((op) => op.method === 'set_guard')).toEqual([]);
    expect(LINKS_CAPABILITIES).not.toContain('guard');
    expect(manifest.entries.map((entry) => entry.status)).toMatchObject([{ type: 'ops_v1', guard: false }]);
  });
});
