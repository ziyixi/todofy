/**
 * Home's own operations (dashboard/app.toml `[[operations]]`, docs/service-catalog.md "Operations"): the declarations
 * equal the table Home's code runs (src/op-queue.ts HOME_OPERATIONS, run by HomeState: src/state.ts), and the registry
 * the catalog generated from them (REGISTRY.operations, method `home` on Home's own entry). tools/service-catalog names
 * this file as the dashboard's `operations_test`.
 */
import { readFileSync } from 'node:fs';
import { URL as NodeURL } from 'node:url';
import { describe, expect, it } from 'vitest';
import { HOME_OPERATIONS, homeOperationCalls, isHomeOperation, type HomeOperation } from '../src/op-queue.ts';
import { REGISTRY } from '../src/registry.ts';

const MANIFEST = readFileSync(new NodeURL('../../app.toml', import.meta.url), 'utf8');

/** The facts each `[[operations]]` block of the manifest states on a line of its own (cost, a table, is left out). */
function declarations(text: string): Record<string, unknown>[] {
  return text
    .split(/^\[\[operations\]\]$/m)
    .slice(1)
    .map((block) => {
      const fields: Record<string, unknown> = {};
      for (const line of (block.split(/^\[/m)[0] ?? '').split('\n')) {
        const match = /^([a-z_]+) = (.+)$/.exec(line.trim());
        if (match === null || match[1] === undefined || match[2] === undefined || match[1] === 'cost') continue;
        fields[match[1]] = JSON.parse(match[2]) as unknown;
      }
      return fields;
    });
}

describe("Home's own operations", () => {
  it('are named by the manifest as its test', () => {
    expect(/^operations_test = "(.+)"$/m.exec(MANIFEST)?.[1]).toBe('dashboard/worker/test/home-operations.test.ts');
  });

  it("are declared in app.toml exactly as Home's code runs them", () => {
    const declared = declarations(MANIFEST);
    expect(declared.map((entry) => entry.id)).toEqual(Object.keys(HOME_OPERATIONS));
    for (const entry of declared) {
      const id = entry.id as HomeOperation;
      const facts = HOME_OPERATIONS[id];
      expect(
        {
          method: entry.method,
          tier: entry.tier,
          undo: entry.undo,
          until_max_hours: entry.until_max_hours ?? null,
          target: entry.target ?? null,
          per_utc_day: entry.per_utc_day ?? null,
          via: entry.via ?? null,
        },
        id,
      ).toEqual({ method: 'home', ...facts });
    }
  });

  it('reach Home as the registry the catalog generated: method home on its own entry, and nowhere else', () => {
    const home = REGISTRY.entries.find((entry) => entry.status.type === 'self');
    expect(home?.id).toBe('home');
    const operations = REGISTRY.operations.filter((operation) => operation.method === 'home');
    expect(operations.map((operation) => [operation.entry, operation.id])).toEqual(
      Object.keys(HOME_OPERATIONS).map((id) => ['home', id]),
    );
    for (const operation of operations) {
      expect(isHomeOperation(operation.id)).toBe(true);
      const facts = HOME_OPERATIONS[operation.id as HomeOperation];
      expect(
        {
          tier: operation.tier,
          undo: operation.undo,
          until_max_hours: operation.until_max_hours,
          target: operation.target,
          per_utc_day: operation.per_utc_day,
          via: operation.via,
        },
        operation.id,
      ).toEqual(facts);
      // A T1 operation states its model spend; only the canary's calls a model (Todofy's summary of the synthetic mail).
      if (operation.tier === 'T1')
        expect(operation.cost.model_microusd, operation.id).toBe(operation.id === 'canary_run' ? 100_000 : 0);
      expect(operation.expected_signals, operation.id).toEqual([]);
    }
    expect(
      REGISTRY.operations.filter((operation) => operation.entry === 'home' && operation.method !== 'home'),
    ).toEqual([]);
    expect(isHomeOperation('toString')).toBe(false);
  });

  it("bound their own calls: a refresh's are an owner refresh's, the others' a few, a verification's none", () => {
    expect(homeOperationCalls('canary_run')).toBe(3);
    expect(homeOperationCalls('website_sync')).toBe(1);
    expect(homeOperationCalls('switch_quota_plan')).toBe(
      REGISTRY.entries.filter((entry) => entry.status.type === 'ops_v1' && entry.status.guard).length,
    );
    expect(homeOperationCalls('usage_window')).toBe(0);
    // Its start only records the run; its R2 reads are the Alarm's own steps (src/backup-verify.ts).
    expect(homeOperationCalls('backup_verify')).toBe(0);
  });
});
