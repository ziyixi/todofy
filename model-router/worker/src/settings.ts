/**
 * The cycle budget, which the Worker reads at run time from D1 (`settings`, migrations 0010 and 0011) instead of carrying it in
 * its bundle: the Settings workflow writes the row when model-router/settings/ changes on main, so a value changes
 * without a release. A budget the Worker cannot read or refuses leaves the last one it accepted in force
 * (@ziyixi/settings-kit), which the table keeps too, for the next isolate; only a Worker that never accepted one refuses
 * the call.
 */
import { keptInTable, PushedSetting, settingsTable } from '@ziyixi/settings-kit';
import { parseBudget, type Budget } from './budget.ts';
import { Code, RpcError } from './errors.ts';

export const SETTINGS_TTL_MS = 30_000;

/** Each database's budget. */
const budgets = new WeakMap<D1Database, PushedSetting<Budget>>();

/** The budget as this isolate holds it. */
export function budgetSetting(db: D1Database): PushedSetting<Budget> {
  let budget = budgets.get(db);
  if (!budget) {
    budget = new PushedSetting({
      id: 'budget',
      parse: (body) => parseBudget(JSON.parse(body)),
      read: () => settingsTable(db, 'budget'),
      ttlMs: SETTINGS_TTL_MS,
      kept: keptInTable(db, 'budget'),
    });
    budgets.set(db, budget);
  }
  return budget;
}

/** The budget in force. */
export async function currentBudget(db: D1Database, now = Date.now()): Promise<Budget> {
  const budget = await budgetSetting(db).current(now);
  if (budget) return budget;
  throw new RpcError(Code.UNAVAILABLE, 'MODEL_STORAGE_UNAVAILABLE', 'The model budget could not be read.');
}
