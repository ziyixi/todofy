#!/usr/bin/env node
/**
 * Looks at Home from outside and wakes the Claude repair run when it stopped (../worker/src/home-down.ts). Home's own cron
 * handler does the same half-hourly; this is for a Worker that does not run at all. The Settings workflow runs it on main
 * whenever it runs.
 *
 *   CLOUDFLARE_API_TOKEN=... REPAIR_WAKE_TOKEN=... node dashboard/deploy/watch-home.ts
 *
 * It prints one of its own codes, never an id, a token or a provider's text. A round that is late fails nothing here:
 * the job stays green, so Home does not find an error of GitHub's when it is back. A wake that could not be sent (refused,
 * or no task or token) fails it.
 */
import { resolve } from 'node:path';
import { SettingsError, withDatabase, type Query } from '../../tools/settings/d1-settings.mts';
import type { WakeFetch } from '../worker/src/guardrails/wake-call.ts';
import { wakeWhenStopped, type HomeDown } from '../worker/src/home-down.ts';

/** What Home's settings rows say; throws the code of a wake that could not be sent. */
export async function watchHome(
  query: Query,
  token: string | undefined,
  now = Date.now(),
  fetcher?: WakeFetch,
): Promise<HomeDown> {
  const rows = async (sql: string, params: string[]) => {
    const found = await query(sql, params);
    return Array.isArray(found) ? found : [];
  };
  const outcome = await wakeWhenStopped(rows, token, now, fetcher);
  if (outcome.startsWith('wake_')) throw new SettingsError(`HOME_WATCH_${outcome.toUpperCase()}`);
  return outcome;
}

if (import.meta.main)
  withDatabase(resolve(import.meta.dirname, '../wrangler.toml'), async (query) => {
    const outcome = await watchHome(query, process.env.REPAIR_WAKE_TOKEN);
    console.log(`HOME_WATCH ${outcome}`);
    if (outcome !== 'alive' && outcome !== 'no_round_yet')
      console.log('::warning::Home has finished no round for two hours; the repair run knows.');
  });
