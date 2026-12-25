/**
 * The Router's admission rule against contracts/model-budget-v1: on every case Lean exports (ordinary and reserved
 * calls, around each cap and in-flight limit) `admit` must answer as the contract does. The budget's reader is checked on
 * a synthetic budget (settings.test.ts reads the committed one). The contract's two premises the Router checks on its own settles (a call within its caller's
 * per_call_usd, a batch within its reservation) are recorded and reported as the Ops status reads them.
 */
import { readFileSync } from 'node:fs';
import { DatabaseSync } from 'node:sqlite';
import { URL } from 'node:url';
import { expect, it } from 'vitest';
import {
  admit,
  BATCH_BREACH_MS,
  budgetCallers,
  budgetCycle,
  callerBudget,
  callOverBound,
  capWindowStart,
  cycleTotal,
  parseBudget,
  premiseReport,
  providerStop,
  SPEND_PROVIDERS,
  TOTAL_CEILING_USD,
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

const declared = {
  cycle: { total_usd: 100, day: 23, time: '16:00', utc_offset: '-08:00' },
  providers: { anthropic: 60, openai: 30, gemini: 5 },
  callers: {
    console: { cap_usd: 2, inflight: 2, per_call_usd: 0.5 },
    mailsort: { cap_usd: 5, inflight: 4, per_call_usd: 0.05 },
    'private-jobs': { cap_usd: 40, inflight: 2, per_call_usd: 0.5, yield_anthropic_usd: 50 },
  },
  cycles: {
    '2026-12-23': {
      total_usd: 120,
      providers: { anthropic: 90 },
      callers: { 'private-jobs': { cap_usd: 60, yield_anthropic_usd: 80 }, console: { cap_usd: 3 } },
    },
  },
};
const budget = parseBudget(declared);

const cycleOf = (now: string, cycle: object = declared.cycle) => {
  const { name, startMs, endMs } = budgetCycle(parseBudget({ ...declared, cycle, cycles: {} }), Date.parse(now));
  return [name, new Date(startMs).toISOString(), new Date(endMs).toISOString()];
};

it('starts a cycle at the declared day and time, on a clock without daylight saving time', () => {
  const december = ['2026-12-23', '2026-12-24T00:00:00.000Z', '2027-01-24T00:00:00.000Z'];
  expect(cycleOf('2026-12-24T00:00:00Z')).toEqual(december);
  expect(cycleOf('2027-01-23T23:59:59.999Z')).toEqual(december);
  expect(cycleOf('2026-12-23T23:59:59.999Z')).toEqual([
    '2026-11-23',
    '2026-11-24T00:00:00.000Z',
    '2026-12-24T00:00:00.000Z',
  ]);
  // 16:00 at UTC−8 is 17:00 on a California wall clock in summer; the cycle keeps its instant.
  expect(cycleOf('2027-07-01T00:00:00Z')).toEqual([
    '2027-06-23',
    '2027-06-24T00:00:00.000Z',
    '2027-07-24T00:00:00.000Z',
  ]);
  // The start is a setting: another day, time and side of UTC.
  const other = { total_usd: 100, day: 1, time: '09:30', utc_offset: '+05:30' };
  expect(cycleOf('2027-03-01T03:59:59Z', other)).toEqual([
    '2027-02-01',
    '2027-02-01T04:00:00.000Z',
    '2027-03-01T04:00:00.000Z',
  ]);
});

it("takes a cycle's own amounts in that cycle only, and the base ones in every other", () => {
  const first = Date.UTC(2026, 11, 24);
  const last = Date.UTC(2027, 0, 24) - 1;
  for (const [at, own] of [
    [first - 1, false],
    [first, true],
    [last, true],
    [last + 1, false],
  ] as const) {
    expect(cycleTotal(budget, at)).toBe(own ? 120_000_000 : 100_000_000);
    expect(SPEND_PROVIDERS.map((provider) => providerStop(budget, provider, at))).toEqual([
      own ? 90_000_000 : 60_000_000,
      30_000_000,
      5_000_000,
    ]);
    expect(callerBudget(budget, 'private-jobs', at)).toEqual({
      capMicrousd: own ? 60_000_000 : 40_000_000,
      inflight: 2,
      perCallMicrousd: 500_000,
      yieldAnthropicMicrousd: own ? 80_000_000 : 50_000_000,
      countedFromMs: null,
    });
    expect(callerBudget(budget, 'console', at).capMicrousd).toBe(own ? 3_000_000 : 2_000_000);
    expect(callerBudget(budget, 'mailsort', at).capMicrousd).toBe(5_000_000);
  }
  expect(budgetCallers(budget)).toEqual(['console', 'mailsort', 'private-jobs']);
  expect(callerBudget(budget, 'not-a-caller', first)).toMatchObject({ capMicrousd: 0, inflight: 0 });
});

it('refuses a budget it cannot read, one above the ceiling, and bounds above their total', () => {
  const console = declared.callers.console;
  const raised = declared.cycles['2026-12-23'];
  const cycle = (changes: object) => ({ ...declared, cycle: { ...declared.cycle, ...changes } });
  const refused: [unknown, RegExp][] = [
    [null, /not an object/],
    [{ ...declared, providers: { anthropic: 1, openai: 1 } }, /providers.gemini: not an amount/],
    [{ ...declared, callers: { console: { ...console, cap_usd: '2' } } }, /console.cap_usd: not an amount/],
    [{ ...declared, callers: { console: { ...console, inflight: 1.5 } } }, /console.inflight: not a count/],
    [{ ...declared, callers: { console: { ...console, counted_from: 'soon' } } }, /not an instant/],
    [cycle({ total_usd: undefined }), /cycle.total_usd: not an amount/],
    [cycle({ total_usd: TOTAL_CEILING_USD + 1 }), /above the ceiling/],
    [cycle({ total_usd: 47 }), /bounds exceed the total/],
    [cycle({ day: 29 }), /not a day that every month has/],
    [cycle({ day: 0 }), /not a day that every month has/],
    [cycle({ time: '24:00' }), /cycle.time: not HH:MM/],
    [cycle({ utc_offset: 'PST' }), /cycle.utc_offset: not/],
    [cycle({ utc_offset: '-8' }), /cycle.utc_offset: not HH:MM/],
    [cycle({ time: '16:30' }), /not start on a whole hour/],
    [{ ...declared, cycles: { '2026-12-23': { ...raised, total_usd: 60 } } }, /2026-12-23: .*bounds/],
    // A name no cycle has would never apply.
    [{ ...declared, cycles: { '2026-12-24': raised } }, /2026-12-24: no cycle starts/],
    [{ ...declared, cycles: { '2026-12': raised } }, /2026-12: no cycle starts/],
    [{ ...declared, cycles: { '2026-13-23': raised } }, /2026-13-23: no cycle starts/],
  ];
  for (const [value, reason] of refused) expect(() => parseBudget(value)).toThrow(reason);
  // The settings may be ahead of the running Worker: a key it does not know changes nothing it does.
  const ahead = parseBudget({ ...declared, later: 1, callers: { ...declared.callers, later: console } });
  expect(callerBudget(ahead, 'mailsort', 0)).toEqual(callerBudget(budget, 'mailsort', 0));
});

it('reads a budget of calendar months as cycles from the 1st, until the settings hold the new shape', () => {
  const { cycle: _cycle, cycles: _cycles, ...amounts } = declared;
  const from = '2026-12-11T13:21:00Z';
  const callers = { ...amounts.callers, mailsort: { ...amounts.callers.mailsort, counted_from: from } };
  const months = { '2026-12': declared.cycles['2026-12-23'] };
  const old = parseBudget({ ...amounts, callers, total_usd: 100, months });
  const december = budgetCycle(old, Date.UTC(2026, 11, 20));
  const january = budgetCycle(old, Date.UTC(2027, 0, 1));
  expect(december).toEqual({ name: '2026-12-01', startMs: Date.UTC(2026, 11, 1), endMs: january.startMs });
  expect(january.startMs).toBe(Date.UTC(2027, 0, 1));
  expect([december, january].map(({ startMs }) => cycleTotal(old, startMs))).toEqual([120_000_000, 100_000_000]);
  // A caller's counted_from holds in that month only.
  expect(capWindowStart(old, 'mailsort', december)).toBe(Date.parse(from));
  expect(capWindowStart(old, 'mailsort', january)).toBe(january.startMs);
  for (const app of ['console', 'no-such-caller']) expect(capWindowStart(old, app, december)).toBe(december.startMs);
});

it("records a settled call above its caller's per_call_usd, and only that", () => {
  const now = Date.UTC(2026, 11, 20);
  const bound = callerBudget(budget, 'mailsort', now).perCallMicrousd;
  expect(bound).toBe(50_000);
  expect(callOverBound(budget, 'mailsort', bound, now)).toBeNull();
  expect(callOverBound(budget, 'mailsort', bound + 1, now)).toBe(bound);
  // A caller the budget does not name never starts a call; if one settled anyway, any cost breaks its zero bound.
  expect(callOverBound(budget, 'not-a-caller', 1, now)).toBe(0);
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
  expect(premiseReport(budget, [], now)).toEqual({ calls: 0, batches: 0 });
  expect(premiseReport(budget, [breach('mailsort', 'call', 60_000, now - 20 * 86_400_000, 3)], now)).toEqual({
    calls: 3,
    batches: 0,
  });
  // Raising mailsort's per_call_usd to $0.06 or more clears it: the largest recorded estimate fits again.
  expect(premiseReport(budget, [breach('mailsort', 'call', 50_000, now)], now)).toEqual({ calls: 0, batches: 0 });
  expect(premiseReport(budget, [breach('private-jobs', 'batch', 900_000, now - BATCH_BREACH_MS + 1, 2)], now)).toEqual({
    calls: 0,
    batches: 2,
  });
  expect(premiseReport(budget, [breach('private-jobs', 'batch', 900_000, now - BATCH_BREACH_MS)], now)).toEqual({
    calls: 0,
    batches: 0,
  });
});

it("keeps one breach row per cycle, caller and kind, and reads the cycle's and the last week's batches", () => {
  const db = new DatabaseSync(':memory:');
  db.exec(readFileSync(new URL('../../migrations/0009_budget_premise_breaches.sql', import.meta.url), 'utf8'));
  const now = Date.UTC(2026, 11, 3, 12);
  const upsert = db.prepare(PREMISE_BREACH_UPSERT);
  upsert.run('2026-11-23', 'mailsort', 'call', 70_000, 50_000, now - 3_600_000);
  upsert.run('2026-11-23', 'mailsort', 'call', 60_000, 50_000, now);
  // A batch is booked in the cycle it started in; one that settled above its reservation days later still shows.
  upsert.run('2026-10-23', 'private-jobs', 'batch', 900_000, 800_000, now - 2 * 86_400_000);
  upsert.run('2026-10-23', 'console', 'call', 600_000, 500_000, now - 3 * 86_400_000);
  upsert.run('2026-09-23', 'private-jobs', 'batch', 900_000, 800_000, now - 40 * 86_400_000);
  const rows = db.prepare(PREMISE_BREACHES_SELECT).all('2026-11-23', now - BATCH_BREACH_MS);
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
  expect(premiseReport(budget, breaches, now)).toEqual({ calls: 2, batches: 1 });
  db.close();
});
