/**
 * The Router's admission rule against contracts/model-budget-v1: on every case Lean exports (ordinary and reserved
 * calls, around each cap and in-flight limit) `admit` must answer as the contract does. budget.json must also name
 * exactly the callers the Router admits, so no caller runs without a cap; //model-router:budget_gate_test checks the caps
 * add up to the total. The contract's two premises the Router checks on its own settles (a call within its caller's
 * per_call_usd, a batch within its reservation) are recorded and reported as the Ops status reads them.
 */
import { readFileSync } from 'node:fs';
import { DatabaseSync } from 'node:sqlite';
import { URL } from 'node:url';
import { expect, it } from 'vitest';
import {
  admit,
  BATCH_BREACH_MS,
  BUDGET_CALLERS,
  budgetMonth,
  callerBudget,
  callOverBound,
  capWindowStart,
  premiseReport,
  providerStop,
  ROUTER_CALLERS,
  SPEND_PROVIDERS,
  type PremiseBreach,
} from '../src/budget.ts';
import { PREMISE_BREACH_UPSERT, PREMISE_BREACHES_SELECT } from '../src/store.ts';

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
) as { contract: string; statement: string; unit: string; cases: BudgetCase[]; traces: unknown[] };

it('answers every exported case as the contract does', () => {
  expect(cases).toMatchObject({ contract: 'model-budget-v1', unit: 'microusd' });
  expect(cases.statement).toMatch(/^[0-9a-f]{64}$/);
  expect(cases.cases.some((item) => item.kind === 'reserved')).toBe(true);
  expect(cases.traces.length).toBeGreaterThanOrEqual(100);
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

const declared = JSON.parse(readFileSync(new URL('../src/budget.json', import.meta.url), 'utf8')) as {
  providers: Record<string, number>;
  callers: Record<string, { cap_usd: number; yield_anthropic_usd?: number; counted_from?: string }>;
  months?: Record<
    string,
    { providers?: Record<string, number>; callers?: Record<string, { cap_usd?: number; yield_anthropic_usd?: number }> }
  >;
};

it('has a budget for exactly the callers the Router admits', () => {
  const now = Date.UTC(2026, 11, 20);
  expect([...BUDGET_CALLERS].sort()).toEqual([...ROUTER_CALLERS].sort());
  for (const app of BUDGET_CALLERS) {
    const own = callerBudget(app, now);
    expect(own.capMicrousd, app).toBeGreaterThan(0);
    expect(own.inflight, app).toBeGreaterThan(0);
  }
  expect(callerBudget('not-a-caller', now)).toMatchObject({ capMicrousd: 0, inflight: 0 });
  expect(SPEND_PROVIDERS.every((provider) => providerStop(provider, now) > 0)).toBe(true);
});

it("takes a month's own amounts in that UTC month only, and the base ones in every other", () => {
  for (const [month, own] of Object.entries(declared.months ?? {})) {
    expect(month).toMatch(/^\d{4}-\d{2}$/);
    const [year, index] = month.split('-').map(Number) as [number, number];
    const first = Date.UTC(year, index - 1, 1);
    const last = Date.UTC(year, index, 1) - 1;
    expect([budgetMonth(first), budgetMonth(last)]).toEqual([month, month]);
    for (const [at, inMonth] of [
      [first - 1, false],
      [first, true],
      [last, true],
      [last + 1, false],
    ] as const) {
      for (const provider of SPEND_PROVIDERS) {
        const usd = (inMonth ? own.providers?.[provider] : undefined) ?? declared.providers[provider];
        expect(providerStop(provider, at), `${month} ${provider} at ${at}`).toBe(Math.round((usd ?? 0) * 1_000_000));
      }
      for (const app of BUDGET_CALLERS) {
        const base = declared.callers[app];
        const mine = inMonth ? own.callers?.[app] : undefined;
        const budget = callerBudget(app, at);
        expect(budget.capMicrousd, `${month} ${app}`).toBe(
          Math.round((mine?.cap_usd ?? base?.cap_usd ?? 0) * 1_000_000),
        );
        const level = mine?.yield_anthropic_usd ?? base?.yield_anthropic_usd;
        expect(budget.yieldAnthropicMicrousd, `${month} ${app}`).toBe(
          level === undefined ? null : Math.round(level * 1_000_000),
        );
      }
    }
  }
});

it("counts a caller's spend from its counted_from in that month and from each later month's start", () => {
  for (const app of BUDGET_CALLERS) {
    const from = declared.callers[app]?.counted_from;
    if (from === undefined) {
      expect(capWindowStart(app, Date.UTC(2026, 11, 20))).toBe(Date.UTC(2026, 11, 1));
      continue;
    }
    const at = Date.parse(from);
    const date = new Date(at);
    const nextMonth = Date.UTC(date.getUTCFullYear(), date.getUTCMonth() + 1, 1);
    expect(capWindowStart(app, at)).toBe(at);
    expect(capWindowStart(app, nextMonth - 1)).toBe(at);
    expect(capWindowStart(app, nextMonth)).toBe(nextMonth);
    expect(capWindowStart(app, Date.UTC(date.getUTCFullYear() + 1, 5, 15))).toBe(
      Date.UTC(date.getUTCFullYear() + 1, 5, 1),
    );
  }
  expect(capWindowStart('no-such-caller', Date.UTC(2026, 11, 20))).toBe(Date.UTC(2026, 11, 1));
});

it("records a settled call above its caller's per_call_usd, and only that", () => {
  const now = Date.UTC(2026, 11, 20);
  const bound = callerBudget('mailsort', now).perCallMicrousd;
  expect(bound).toBe(50_000);
  expect(callOverBound('mailsort', bound, now)).toBeNull();
  expect(callOverBound('mailsort', bound + 1, now)).toBe(bound);
  // A caller budget.json does not name never starts a call; if one settled anyway, any cost breaks its zero bound.
  expect(callOverBound('not-a-caller', 1, now)).toBe(0);
});

it('reports a call breach while the bound is still below it, a batch breach for a week', () => {
  const now = Date.UTC(2026, 11, 11, 12);
  const breach = (app: string, kind: PremiseBreach['kind'], maxMicrousd: number, lastMs: number, count = 1) => ({
    app,
    kind,
    count,
    maxMicrousd,
    lastMs,
  });
  expect(premiseReport([], now)).toEqual({ calls: 0, batches: 0 });
  expect(premiseReport([breach('mailsort', 'call', 60_000, now - 20 * 86_400_000, 3)], now)).toEqual({
    calls: 3,
    batches: 0,
  });
  // Raising mailsort's per_call_usd to $0.06 or more clears it: the largest recorded estimate fits again.
  expect(premiseReport([breach('mailsort', 'call', 50_000, now)], now)).toEqual({ calls: 0, batches: 0 });
  expect(premiseReport([breach('private-jobs', 'batch', 900_000, now - BATCH_BREACH_MS + 1, 2)], now)).toEqual({
    calls: 0,
    batches: 2,
  });
  expect(premiseReport([breach('private-jobs', 'batch', 900_000, now - BATCH_BREACH_MS)], now)).toEqual({
    calls: 0,
    batches: 0,
  });
});

it("keeps one breach row per month, caller and kind, and reads the month's and the last week's batches", () => {
  const db = new DatabaseSync(':memory:');
  db.exec(readFileSync(new URL('../../migrations/0009_budget_premise_breaches.sql', import.meta.url), 'utf8'));
  const now = Date.UTC(2026, 11, 3, 12);
  const upsert = db.prepare(PREMISE_BREACH_UPSERT);
  upsert.run('2026-12', 'mailsort', 'call', 70_000, 50_000, now - 3_600_000);
  upsert.run('2026-12', 'mailsort', 'call', 60_000, 50_000, now);
  // A batch is booked in the month it started; one that settled above its reservation days later still shows.
  upsert.run('2026-11', 'private-jobs', 'batch', 900_000, 800_000, now - 2 * 86_400_000);
  upsert.run('2026-11', 'console', 'call', 600_000, 500_000, now - 3 * 86_400_000);
  upsert.run('2026-10', 'private-jobs', 'batch', 900_000, 800_000, now - 40 * 86_400_000);
  const rows = db.prepare(PREMISE_BREACHES_SELECT).all('2026-12', now - BATCH_BREACH_MS);
  expect(rows).toEqual([
    { app: 'private-jobs', kind: 'batch', count: 1, max_microusd: 900_000, last_ms: now - 2 * 86_400_000 },
    { app: 'mailsort', kind: 'call', count: 2, max_microusd: 70_000, last_ms: now },
  ]);
  const breaches = rows.map((row) => ({
    app: row.app as string,
    kind: row.kind as PremiseBreach['kind'],
    count: row.count as number,
    maxMicrousd: row.max_microusd as number,
    lastMs: row.last_ms as number,
  }));
  expect(premiseReport(breaches, now)).toEqual({ calls: 2, batches: 1 });
  db.close();
});
