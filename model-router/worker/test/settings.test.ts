/**
 * The committed settings as the Worker reads them (//model-router:settings_check, with the Lean gate on the budget's
 * total): its own reader accepts the file, and it names exactly the callers the Router admits, so none runs without a
 * cap. Then how the Worker reads the row: cached for a while, a bad or unreadable one leaving the last good budget.
 */
import { readFileSync } from 'node:fs';
import { DatabaseSync } from 'node:sqlite';
import { URL } from 'node:url';
import { isDeepStrictEqual } from 'node:util';
import { expect, it } from 'vitest';
import { budgetCallers, callerBudget, parseBudget, providerStop, SPEND_PROVIDERS } from '../src/budget.ts';
import { ROUTER_CALLERS } from '../src/catalog.ts';
import { currentBudget, SETTINGS_TTL_MS } from '../src/settings.ts';

const text = (path: string) => readFileSync(new URL(path, import.meta.url), 'utf8');
const committed = text('../../settings/budget.json');

it('reads the budget in force before a reader change', () => {
  const previous = process.env['ROUTER_BASE_BUDGET'] ?? committed;
  expect(() => parseBudget(JSON.parse(previous))).not.toThrow();
});

it('has a budget for exactly the callers the Router admits', () => {
  const budget = parseBudget(JSON.parse(committed));
  expect([...budgetCallers(budget)].sort()).toEqual([...ROUTER_CALLERS].sort());
  const cycles = [...budget.cycles.keys()].map((date) => Date.parse(`${date}T00:00:00Z`) + 7 * 86_400_000);
  for (const now of [Date.UTC(2000, 0, 1), ...cycles]) {
    expect(Number.isNaN(now)).toBe(false);
    for (const app of ROUTER_CALLERS) {
      expect(callerBudget(budget, app, now).capMicrousd, app).toBeGreaterThan(0);
      expect(callerBudget(budget, app, now).inflight, app).toBeGreaterThan(0);
    }
    expect(SPEND_PROVIDERS.every((provider) => providerStop(budget, provider, now) > 0)).toBe(true);
  }
});

const initial = text('../../migrations/0010_settings.sql');
const toCycles = text('../../migrations/0011_budget_cycles.sql');

it('converts only the original seed and its accepted copy, preserving every limit', () => {
  const sql = new DatabaseSync(':memory:');
  try {
    sql.exec(initial);
    const read = (name: string) => String(sql.prepare('SELECT body FROM settings WHERE name = ?').get(name)?.body);
    const original = read('budget');
    const { total_usd, providers, callers, months } = JSON.parse(original) as {
      total_usd: number;
      providers: object;
      callers: Record<string, Record<string, unknown>>;
      months: Record<string, object>;
    };
    sql.prepare("INSERT INTO settings VALUES ('budget:accepted', ?, '', 0)").run(original);
    sql.exec(toCycles);
    for (const caller of Object.values(callers)) delete caller['counted_from'];
    const converted = read('budget');
    const expected = {
      cycle: { total_usd, day: 1, time: '00:00', utc_offset: '+00:00' },
      providers,
      callers,
      cycles: Object.fromEntries(Object.entries(months).map(([month, values]) => [month + '-01', values])),
    };
    expect(isDeepStrictEqual(JSON.parse(converted), expected)).toBe(true);
    expect(read('budget:accepted') === converted).toBe(true);
    expect(() => parseBudget(JSON.parse(converted))).not.toThrow();
    sql
      .prepare("UPDATE settings SET body = ?, revision = 'published', updated_ms = 1 WHERE name = 'budget'")
      .run(original);
    sql.exec(toCycles);
    expect(read('budget') === original).toBe(true);
    expect(read('budget:accepted') === converted).toBe(true);
  } finally {
    sql.close();
  }
});

/** A migrated database behind the D1 calls settings-kit makes; `fail` makes the next reads throw. */
function database() {
  const sql = new DatabaseSync(':memory:');
  sql.exec(initial);
  sql.exec(toCycles);
  const state = { reads: 0, fail: false };
  /** The table as one isolate reaches it; another call is an isolate that starts later. */
  const connect = () =>
    ({
      prepare: (statement: string) => ({
        bind: (...values: string[]) => ({
          first: () => {
            state.reads += 1;
            if (state.fail) return Promise.reject(new Error('synthetic'));
            return Promise.resolve(sql.prepare(statement).get(...values) ?? null);
          },
          run: () => Promise.resolve(sql.prepare(statement).run(...values)),
        }),
      }),
    }) as unknown as D1Database;
  const store = (body: string) => sql.prepare("UPDATE settings SET body = ? WHERE name = 'budget'").run(body);
  const drop = () => {
    sql.exec('DELETE FROM settings');
  };
  return { db: connect(), connect, state, store, drop };
}

const small = (cap: number) =>
  JSON.stringify({
    cycle: { total_usd: 20, day: 1, time: '00:00', utc_offset: '+00:00' },
    providers: { anthropic: 10, openai: 5, gemini: 5 },
    callers: { console: { cap_usd: cap, inflight: 1, per_call_usd: 1 } },
  });
const cap = async (db: D1Database, now: number) =>
  callerBudget(await currentBudget(db, now), 'console', now).capMicrousd / 1_000_000;

it('starts from the budget the migration holds, and takes a written one once its copy is old', async () => {
  const { db, state, store } = database();
  // A caller that came after the migration has nothing until the Settings workflow's first run.
  const seeded = await currentBudget(db, 0);
  const after = ROUTER_CALLERS.filter((app) => !budgetCallers(seeded).includes(app));
  expect(after).toEqual(['books', 'flows']);
  expect(callerBudget(seeded, 'books', 0).capMicrousd).toBe(0);
  expect(callerBudget(seeded, 'flows', 0).capMicrousd).toBe(0);
  store(small(7));
  await currentBudget(db, SETTINGS_TTL_MS - 1);
  expect(state.reads).toBe(1);
  expect(await cap(db, SETTINGS_TTL_MS)).toBe(7);
  expect(state.reads).toBe(2);
});

it('keeps the last good budget over a refused, missing or unreadable one, and has none without it', async () => {
  const { db, connect, state, store, drop } = database();
  store(small(7));
  expect(await cap(db, 0)).toBe(7);
  store(small(20));
  expect(await cap(db, SETTINGS_TTL_MS)).toBe(7);
  expect(await cap(connect(), SETTINGS_TTL_MS)).toBe(7);
  state.fail = true;
  expect(await cap(db, 2 * SETTINGS_TTL_MS)).toBe(7);
  state.fail = false;
  store(small(8));
  expect(await cap(db, 3 * SETTINGS_TTL_MS)).toBe(8);
  drop();
  expect(await cap(db, 4 * SETTINGS_TTL_MS)).toBe(8);
  const fresh = database();
  fresh.drop();
  await expect(currentBudget(fresh.db, 0)).rejects.toMatchObject({ reason: 'MODEL_STORAGE_UNAVAILABLE' });
});
