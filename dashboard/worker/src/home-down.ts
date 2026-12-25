/**
 * Wakes the owner's repair run when Home itself stopped, the one error Home cannot report: every finished round writes a
 * row (round-stamp.ts), and once that is STOPPED_MS old the same task starts as Home starts for a repair
 * (guardrails/wake-call.ts), at most once in AGAIN_MS while Home stays down. Two sides look, and share the row that says
 * when the run was last woken:
 *
 * - The Worker's cron handler (index.ts) after every round, so in the first half hour that counts. It runs outside the
 *   HomeState object, which may be what stopped.
 * - The Settings workflow on GitHub (../../deploy/watch-home.ts), for a Worker or a cron trigger that is down too. GitHub
 *   starts it hours late.
 *
 * It asks Home nothing and takes the task's id from the settings row of the ops policy. This module and the two it imports
 * import nothing else, so the check on GitHub runs them without Home's dependencies.
 */
import { isWakeTask, isWakeToken, wakeRepair, type WakeCode, type WakeFetch } from './guardrails/wake-call.ts';
import { ROUND_ROW } from './round-stamp.ts';

/** Four rounds of half an hour. */
export const STOPPED_MS = 2 * 60 * 60_000;
export const AGAIN_MS = 6 * 60 * 60_000;
/** The row that says when this last woke the repair run. */
export const WOKEN_ROW = 'home_round_woken';
const POLICY_ROW = 'ops_policy';
/** What the run reads beside its own prompt (private/ops/prompts/fix-run.md). */
const TEXT = 'home_down: Home has finished no round for two hours, so nothing else reports errors now.';

const READ = 'SELECT name, body, updated_ms FROM settings WHERE name IN (?1, ?2, ?3)';
const WRITE = `INSERT INTO settings (name, body, revision, updated_ms) VALUES (?1, ?2, '', ?3)
  ON CONFLICT (name) DO UPDATE SET body = excluded.body, updated_ms = excluded.updated_ms`;

/** One statement on Home's D1: its rows, none while the table is missing. */
export type SettingsQuery = (sql: string, params: string[]) => Promise<readonly Record<string, unknown>[]>;

/**
 * `alive`, `no_round_yet` (a new account), `waits` (woken lately), `woken`, `uncertain` (no clear answer, so a run may have
 * started). The others woke nobody: `wake_not_configured` (the policy names no task, or the token is missing or cannot be
 * one, which shows while Home is well too) and `wake_http_<status>` (refused).
 */
export type HomeDown = 'alive' | 'no_round_yet' | 'waits' | 'woken' | 'wake_not_configured' | Exclude<WakeCode, 'ok'>;

/** The task the compiled policy names, or null without one. */
export function wakeTask(policy: unknown): string | null {
  try {
    const parsed = JSON.parse(String(policy)) as { policy?: { fix_run?: { wake_task?: unknown } } } | null;
    const task = parsed?.policy?.fix_run?.wake_task;
    return isWakeTask(task) ? task : null;
  } catch {
    return null;
  }
}

/** Reads Home's last round and wakes the repair run when it is too old. */
export async function wakeWhenStopped(
  query: SettingsQuery,
  token: string | undefined,
  now: number,
  fetcher?: WakeFetch,
): Promise<HomeDown> {
  const rows = await query(READ, [ROUND_ROW, WOKEN_ROW, POLICY_ROW]);
  const row = (name: string) => rows.find((found) => found.name === name);
  const at = (name: string): number | null => (row(name) === undefined ? null : Number(row(name)?.updated_ms));
  const task = wakeTask(row(POLICY_ROW)?.body);
  // Seen before it is needed: a policy without a task means that nobody is to be woken.
  if (task !== null && !isWakeToken(token)) return 'wake_not_configured';
  const [round, woken] = [at(ROUND_ROW), at(WOKEN_ROW)];
  // A new account, or a release from before the row.
  if (round === null) return 'no_round_yet';
  if (now - round < STOPPED_MS) return 'alive';
  // One wake a while for as long as Home is down; the time of an earlier stop counts no more.
  if (woken !== null && woken > round && now - woken < AGAIN_MS) return 'waits';
  if (task === null || !isWakeToken(token)) return 'wake_not_configured';
  const code = await wakeRepair(task, token, TEXT, fetcher);
  if (code !== 'ok' && code !== 'uncertain') return code;
  await query(WRITE, [WOKEN_ROW, new Date(now).toISOString(), String(now)]);
  return code === 'ok' ? 'woken' : 'uncertain';
}
