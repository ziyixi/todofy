/**
 * Settings the Worker reads at run time from D1 (`settings`, migration 0010) instead of carrying them in its bundle, so
 * a value changes without a release: the Settings workflow writes the row when model-router/settings/ changes on main.
 * Each isolate keeps what it read for SETTINGS_TTL_MS. A row that cannot be read, or that budget.ts refuses, leaves the
 * last good value in force; an isolate that has none refuses the call.
 */
import { parseBudget, type Budget } from './budget.ts';
import { Code, RpcError } from './errors.ts';

export const SETTINGS_TTL_MS = 30_000;
export const SETTINGS_SELECT = 'SELECT body FROM settings WHERE name = ?';

/** Each database's budget as last read, and when that read was made. */
const read = new WeakMap<D1Database, { budget: Budget; atMs: number }>();

/** The budget in force. */
export async function currentBudget(db: D1Database, now = Date.now()): Promise<Budget> {
  const last = read.get(db);
  if (last && now - last.atMs < SETTINGS_TTL_MS) return last.budget;
  let budget: Budget;
  try {
    const body = await db.prepare(SETTINGS_SELECT).bind('budget').first<string>('body');
    budget = parseBudget(JSON.parse(body ?? 'null'));
  } catch {
    if (!last) throw new RpcError(Code.UNAVAILABLE, 'MODEL_STORAGE_UNAVAILABLE', 'The model budget could not be read.');
    budget = last.budget;
  }
  read.set(db, { budget, atMs: now });
  return budget;
}
