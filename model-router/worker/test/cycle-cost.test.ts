/** A cycle's spend per provider (src/store.ts cycleCost) on node:sqlite: exact totals, each read from its partial index. */
import { readdirSync, readFileSync } from 'node:fs';
import { DatabaseSync } from 'node:sqlite';
import { URL } from 'node:url';
import { expect, it, onTestFinished } from 'vitest';
import { limitedCostSql, Store } from '../src/store.ts';

const MIGRATIONS = new URL('../../migrations/', import.meta.url);
const files = readdirSync(MIGRATIONS)
  .filter((name) => name.endsWith('.sql'))
  .sort();

/** The D1 surface cycleCost reads, with the migrations applied. */
function database() {
  const sql = new DatabaseSync(':memory:');
  for (const name of files) sql.exec(readFileSync(new URL(name, MIGRATIONS), 'utf8'));
  onTestFinished(() => {
    sql.close();
  });
  const prepare = (query: string) => {
    let values: number[] = [];
    const statement = {
      bind(...bindings: number[]) {
        values = bindings;
        return statement;
      },
      first: (column: string) => Promise.resolve(sql.prepare(query).get(...values)?.[column] ?? null),
    };
    return statement;
  };
  return { sql, prepare };
}

it("adds up each provider's cycle exactly, from its partial index", async () => {
  const db = database();
  const cycle = { name: '2026-10-23', startMs: Date.UTC(2026, 9, 24), endMs: Date.UTC(2026, 10, 24) };
  const inside = Date.UTC(2026, 10, 15);
  const before = cycle.startMs - 1;
  const insert = db.sql.prepare('INSERT INTO requests VALUES (?,?,?,?,?,?,?,?,?,?)');
  const seed = (id: string, model: string, started: number, cost: number) => {
    const record = JSON.stringify({ generation: { usage: { estimated_cost_microusd: cost } } });
    insert.run(id, 'newsletter', model, 'succeeded', started, started, `requests/newsletter/${id}.json`, 0, '', record);
  };
  for (let i = 0; i < 40; i += 1) seed(`claude-${String(i)}`, 'claude-haiku-5-5', inside + i, 50_000);
  seed('claude-before', 'claude-sonnet-5-5', before, 777);
  seed('gemini', 'gemini-3.5-flash', inside + 50, 888);
  seed('openai-before', 'openai/gpt-6.1-sol', before, 999);
  seed('openai-1', 'openai/gpt-6.1-sol', inside + 100, 1200);
  seed('openai-2', 'openai/gpt-6-astra', cycle.startMs, 3400);
  seed('openai-next', 'openai/gpt-6-astra', cycle.endMs, 5600);

  const store = new Store({ DB: db } as never);
  for (const [provider, models, index, expected] of [
    ['openai', "model GLOB 'openai/*'", 'requests_openai_started', 4600],
    ['anthropic', "model GLOB 'claude-*'", 'requests_claude_started', 2_000_000],
    ['gemini', "model GLOB 'gemini-*'", 'requests_gemini_started', 888],
  ] as const) {
    expect(await store.cycleCost(provider, cycle), provider).toBe(expected);
    expect(await store.cycleCallerCost('newsletter', provider, cycle), provider).toBe(expected);
    const plan = db.sql.prepare(`EXPLAIN QUERY PLAN ${limitedCostSql(models)}`).all(cycle.startMs, cycle.endMs);
    expect(plan.map((step) => String(step.detail)).join('\n'), provider).toContain(index);
  }
  expect(await store.cycleCallerTotal('newsletter', cycle)).toBe(2_005_488);
  expect(await store.cycleCallerTotal('other', cycle)).toBe(0);
});
