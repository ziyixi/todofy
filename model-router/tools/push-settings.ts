#!/usr/bin/env node
/**
 * Writes model-router/settings/ into the Router's D1 (`settings`, migration 0010), where the Worker reads it within
 * SETTINGS_TTL_MS; no release follows. The Settings workflow runs it on main:
 *
 *   CLOUDFLARE_API_TOKEN=... node model-router/tools/push-settings.ts --revision <commit> [--reader <budget.ts>]
 *
 * The body is first read by the Worker's own reader (budget.ts parseBudget), so a budget the Worker would refuse is
 * never written, then compared with the row, written when they differ, and read back. `--reader` is the same module at
 * the commit production runs: a budget that it refuses waits for the release that reads it, since an isolate that starts
 * without a readable budget refuses every call. Output names the setting and what happened, never an amount or the
 * provider's text.
 */
import { appendFileSync, readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { pathToFileURL } from 'node:url';
import { parseArgs } from 'node:util';
import { parseBudget } from '../worker/src/budget.ts';

const APP = resolve(import.meta.dirname, '..');
const READ = 'SELECT body FROM settings WHERE name = ?1';
const WRITE = `INSERT INTO settings (name, body, revision, updated_ms) VALUES (?1, ?2, ?3, ?4)
  ON CONFLICT (name) DO UPDATE SET body = excluded.body, revision = excluded.revision, updated_ms = excluded.updated_ms`;

export class SettingsError extends Error {}
/** One statement on the Router's database: its rows, or MISSING_TABLE while the release that creates it has not run. */
export const MISSING_TABLE = Symbol('missing table');
export type Query = (sql: string, params: string[]) => Promise<Record<string, unknown>[] | typeof MISSING_TABLE>;

export interface Setting {
  name: string;
  body: string;
  revision: string;
}

/** The committed budget as the row's body: compact, and accepted by the Worker's reader. */
export function budgetSetting(text: string, revision: string): Setting {
  if (!/^[0-9a-f]{40}$/.test(revision)) throw new SettingsError('SETTINGS_REVISION_INVALID');
  try {
    const value: unknown = JSON.parse(text);
    parseBudget(value);
    return { name: 'budget', body: JSON.stringify(value), revision };
  } catch {
    throw new SettingsError('SETTINGS_BUDGET_REFUSED');
  }
}

/** Whether the reader module of the release that runs now accepts the body; one that cannot be loaded reads nothing. */
export async function readable(setting: Setting, reader: string): Promise<boolean> {
  try {
    const running = (await import(pathToFileURL(resolve(reader)).href)) as { parseBudget: typeof parseBudget };
    running.parseBudget(JSON.parse(setting.body));
    return true;
  } catch {
    return false;
  }
}

/** Brings one row to its setting: `waiting` while the table does not exist yet, or production cannot read the setting. */
export async function push(
  query: Query,
  setting: Setting,
  reader = '',
  now = Date.now(),
): Promise<'waiting' | 'unchanged' | 'written'> {
  const read = async () => {
    const rows = await query(READ, [setting.name]);
    return rows === MISSING_TABLE ? rows : rows[0]?.body;
  };
  const current = await read();
  if (current === MISSING_TABLE) return 'waiting';
  if (current === setting.body) return 'unchanged';
  if (reader !== '' && !(await readable(setting, reader))) return 'waiting';
  await query(WRITE, [setting.name, setting.body, setting.revision, String(now)]);
  if ((await read()) !== setting.body) throw new SettingsError('SETTINGS_READ_BACK_DIFFERS');
  return 'written';
}

function wranglerValue(config: string, key: string): string {
  const values = [...config.matchAll(new RegExp(`^${key} = "([0-9a-f-]+)"$`, 'gm'))];
  const value = values[0]?.[1];
  if (values.length !== 1 || value === undefined) throw new SettingsError('SETTINGS_TARGET_UNKNOWN');
  return value;
}

interface D1Answer {
  success?: boolean;
  errors?: { message?: string }[];
  result?: { results?: Record<string, unknown>[] }[];
}

/** Cloudflare's D1 query API on the database wrangler.toml names; a failure keeps only its HTTP status. */
export function d1Query(config: string, token: string, fetcher: typeof fetch = fetch): Query {
  const url = `https://api.cloudflare.com/client/v4/accounts/${wranglerValue(config, 'account_id')}/d1/database/${wranglerValue(config, 'database_id')}/query`;
  return async (sql, params) => {
    const response = await fetcher(url, {
      method: 'POST',
      headers: { authorization: `Bearer ${token}`, 'content-type': 'application/json' },
      body: JSON.stringify({ sql, params }),
      redirect: 'error',
      signal: AbortSignal.timeout(30_000),
    });
    const answer = (await response.json().catch(() => ({}))) as D1Answer;
    if (answer.errors?.some((error) => error.message?.includes('no such table: settings'))) return MISSING_TABLE;
    if (!response.ok || answer.success !== true)
      throw new SettingsError(`SETTINGS_PROVIDER_HTTP_${String(response.status)}`);
    return answer.result?.[0]?.results ?? [];
  };
}

async function main(): Promise<void> {
  const { values } = parseArgs({ options: { revision: { type: 'string' }, reader: { type: 'string' } } });
  const token = process.env.CLOUDFLARE_API_TOKEN;
  if (!token) throw new SettingsError('SETTINGS_CREDENTIAL_MISSING');
  const setting = budgetSetting(readFileSync(resolve(APP, 'settings/budget.json'), 'utf8'), values.revision ?? '');
  const query = d1Query(readFileSync(resolve(APP, 'wrangler.toml'), 'utf8'), token);
  const outcome = await push(query, setting, values.reader);
  console.log(`SETTINGS_PUSH ${setting.name} ${outcome} ${setting.revision}`);
  if (outcome === 'waiting')
    console.log(
      '::notice::The release that reads this setting is not live yet; Deploy state starts this again when it is.',
    );
  const summary = process.env.GITHUB_STEP_SUMMARY;
  if (summary) appendFileSync(summary, `Model Router \`${setting.name}\`: ${outcome}\n`);
}

if (import.meta.main)
  main().catch((error: unknown) => {
    // A network failure's text may name the request; only this file's own codes are printed.
    console.error(error instanceof SettingsError ? error.message : 'SETTINGS_REQUEST_FAILED');
    process.exitCode = 1;
  });
