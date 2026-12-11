/**
 * The Router's admission rule against contracts/model-budget-v1: on every case Lean exports (ordinary and reserved
 * calls, around each cap and in-flight limit) `admit` must answer as the contract does. budget.json must also name
 * exactly the callers the Router admits, so no caller runs without a cap; //model-router:budget_gate_test checks the caps
 * add up to the total.
 */
import { readFileSync } from 'node:fs';
import { URL } from 'node:url';
import { expect, it } from 'vitest';
import { admit, BUDGET_CALLERS, callerBudget, PROVIDER_STOP_MICROUSD, ROUTER_CALLERS } from '../src/budget.ts';

interface BudgetCase {
  kind: 'call' | 'reserved';
  cap: number;
  inflight_limit: number;
  spent: number;
  inflight: number;
  reservation?: number;
  admit: boolean;
}

const cases = JSON.parse(
  readFileSync(new URL('../../../contracts/model-budget-v1/cases.json', import.meta.url), 'utf8'),
) as { contract: string; unit: string; cases: BudgetCase[] };

it('answers every exported case as the contract does', () => {
  expect(cases).toMatchObject({ contract: 'model-budget-v1', unit: 'microusd' });
  expect(cases.cases.some((item) => item.kind === 'reserved')).toBe(true);
  const wrong = cases.cases.filter((item) => {
    const verdict = admit(
      item.cap,
      item.inflight_limit,
      item.spent,
      item.inflight,
      item.kind === 'reserved' ? item.reservation : undefined,
    );
    return (verdict === 'admit') !== item.admit;
  });
  expect(wrong).toEqual([]);
});

it('tells a spent caller apart from a busy one', () => {
  expect(admit(10, 1, 10, 0)).toBe('CALLER_SPEND_LIMIT');
  expect(admit(10, 1, 9, 1)).toBe('CALLER_INFLIGHT_LIMIT');
  expect(admit(10, 1, 9, 5, 2)).toBe('CALLER_SPEND_LIMIT');
});

it('has a budget for exactly the callers the Router admits', () => {
  expect([...BUDGET_CALLERS].sort()).toEqual([...ROUTER_CALLERS].sort());
  for (const app of BUDGET_CALLERS) {
    const own = callerBudget(app);
    expect(own.capMicrousd, app).toBeGreaterThan(0);
    expect(own.inflight, app).toBeGreaterThan(0);
  }
  expect(callerBudget('not-a-caller')).toMatchObject({ capMicrousd: 0, inflight: 0 });
  expect(Object.values(PROVIDER_STOP_MICROUSD).every((stop) => stop > 0)).toBe(true);
});
