/**
 * ops.catalog.v1, Tasks' side, in Node: tasks/app.toml's `[[operations]]` (tools/service-catalog) against the operation
 * table the code runs. The ledger's rules are packages/ops-kit's and the operations packages/backup-kit's;
 * test/runtime/ops-catalog.test.ts runs both through the entrypoint.
 */
import { readFileSync } from 'node:fs';
import { URL as NodeURL } from 'node:url';
import { parse } from 'smol-toml';
import { describe, expect, it } from 'vitest';
import { CAPABILITIES, OPERATION_TABLE } from '../src/op-runs.ts';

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
  }
  const manifest = parse(readFileSync(new NodeURL('../../app.toml', import.meta.url), 'utf8')) as unknown as {
    operations_test: string;
    operations: Declared[];
    entries: { status: { type: string; guard?: boolean } }[];
  };

  it('are exactly the ones this code runs, with the facts it holds, and no guard', () => {
    expect(manifest.operations_test).toBe('tasks/worker/test/op-runs.test.ts');
    expect(manifest.operations.map((op) => [op.id, op.method])).toEqual(
      Object.keys(OPERATION_TABLE).map((id) => [id, 'run_op']),
    );
    expect(CAPABILITIES, 'Home calls only an app whose status has op_catalog').toContain('op_catalog');
    expect(manifest.entries.map((entry) => entry.status)).toMatchObject([{ type: 'ops_v1', guard: false }]);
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
    }
  });
});
