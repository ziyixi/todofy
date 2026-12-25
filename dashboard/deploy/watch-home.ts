#!/usr/bin/env node
/**
 * Wakes the Claude repair run when Home itself stopped, the one error Home cannot report. Every finished round of Home
 * writes a row into its D1 (../worker/src/round-stamp.ts); the hourly Settings workflow runs this on main, and once the
 * row is STOPPED_MS old it starts the same task as Home does (../worker/src/guardrails/wake-call.ts), at most once in
 * AGAIN_MS while Home stays down. The task's id stands in the compiled private policy.
 *
 *   CLOUDFLARE_API_TOKEN=... REPAIR_WAKE_TOKEN=... node dashboard/deploy/watch-home.ts --policy <file>
 *
 * It prints one of its own codes, never an id, a token or a provider's text. A round that is late fails nothing here:
 * the job stays green, so Home does not find an error of GitHub's when it is back. A wake that was refused fails it.
 */
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { parseArgs } from 'node:util';
import { SettingsError, withDatabase, type Query } from '../../tools/settings/d1-settings.mts';
import { isWakeTask, isWakeToken, wakeRepair, type WakeFetch } from '../worker/src/guardrails/wake-call.ts';
import { ROUND_ROW } from '../worker/src/round-stamp.ts';

/** Four rounds of half an hour. */
export const STOPPED_MS = 2 * 60 * 60_000;
export const AGAIN_MS = 6 * 60 * 60_000;
/** The row that says when this last woke the repair run. */
export const WOKEN_ROW = 'home_round_woken';
/** What the run reads beside its own prompt (private/ops/prompts/fix-run.md). */
const TEXT = 'home_down: Home has finished no round for over two hours, so nothing else reports errors now.';

const READ = 'SELECT name, updated_ms FROM settings WHERE name IN (?1, ?2)';
const WRITE = `INSERT INTO settings (name, body, revision, updated_ms) VALUES (?1, ?2, '', ?3)
  ON CONFLICT (name) DO UPDATE SET body = excluded.body, updated_ms = excluded.updated_ms`;

export type Outcome = 'alive' | 'no_round_yet' | 'waits' | 'woken' | 'uncertain';

/** The task the compiled policy names, or null without one. */
export function wakeTask(policy: string): string | null {
  const parsed = JSON.parse(policy) as { policy?: { fix_run?: { wake_task?: unknown } } };
  const task = parsed.policy?.fix_run?.wake_task;
  return isWakeTask(task) ? task : null;
}

/** Reads Home's last round and wakes the repair run when it is too old; throws a refused wake's code. */
export async function watchHome(
  query: Query,
  wake: { readonly task: string | null; readonly token: string | undefined; readonly fetcher?: WakeFetch },
  now = Date.now(),
): Promise<Outcome> {
  const rows = await query(READ, [ROUND_ROW, WOKEN_ROW]);
  const at = (name: string): number | null => {
    // No rows at all when the table is missing.
    const row = Array.isArray(rows) ? rows.find((found) => found.name === name) : undefined;
    return row === undefined ? null : Number(row.updated_ms);
  };
  const [round, woken] = [at(ROUND_ROW), at(WOKEN_ROW)];
  // A new account, or a release from before the row.
  if (round === null) return 'no_round_yet';
  if (now - round < STOPPED_MS) return 'alive';
  // One wake a while for as long as Home is down; the time of an earlier stop counts no more.
  if (woken !== null && woken > round && now - woken < AGAIN_MS) return 'waits';
  if (wake.task === null || !isWakeToken(wake.token)) throw new SettingsError('HOME_WATCH_WAKE_NOT_CONFIGURED');
  const code = await wakeRepair(wake.task, wake.token, TEXT, wake.fetcher);
  if (code !== 'ok' && code !== 'uncertain') throw new SettingsError(`HOME_WATCH_${code.toUpperCase()}`);
  await query(WRITE, [WOKEN_ROW, new Date(now).toISOString(), String(now)]);
  return code === 'ok' ? 'woken' : 'uncertain';
}

if (import.meta.main) {
  const { values } = parseArgs({ options: { policy: { type: 'string' } } });
  withDatabase(resolve(import.meta.dirname, '../wrangler.toml'), async (query) => {
    const task = wakeTask(readFileSync(values.policy ?? '', 'utf8'));
    const outcome = await watchHome(query, { task, token: process.env.REPAIR_WAKE_TOKEN });
    console.log(`HOME_WATCH ${outcome}`);
    if (outcome !== 'alive' && outcome !== 'no_round_yet')
      console.log('::warning::Home has finished no round for over two hours; the repair run knows.');
  });
}
