/**
 * How a settings value reaches its app: one row of the app's own D1 table `settings` (name, body, revision, updated_ms),
 * which the Worker reads at run time, so a value changes without a release. An app's push script checks its value and
 * calls `run`; the Settings workflow (.github/workflows/settings.yml) starts the scripts. The row is read first, written
 * when it differs and read back. Output names the setting and what happened, never a value or the provider's text.
 */
import { appendFileSync, readFileSync } from 'node:fs';

const READ = 'SELECT body FROM settings WHERE name = ?1';
const WRITE = `INSERT INTO settings (name, body, revision, updated_ms) VALUES (?1, ?2, ?3, ?4)
  ON CONFLICT (name) DO UPDATE SET body = excluded.body, revision = excluded.revision, updated_ms = excluded.updated_ms`;

export class SettingsError extends Error {}
/** MISSING_TABLE: the release that creates the table has not run yet. */
export const MISSING_TABLE = Symbol('missing table');
/** One statement on the app's database: its rows. */
export type Query = (sql: string, params: string[]) => Promise<Record<string, unknown>[] | typeof MISSING_TABLE>;

export interface Setting {
  name: string;
  body: string;
  /** The commit the body comes from. */
  revision: string;
}

/** The row for `body` at `revision`, which must be a full commit id. */
export function setting(name: string, body: string, revision: string): Setting {
  if (!/^[0-9a-f]{40}$/.test(revision)) throw new SettingsError('SETTINGS_REVISION_INVALID');
  return { name, body, revision };
}

/** Whether the release that production runs reads the row; an app that keeps its own fallback needs no such check. */
export type Readable = (row: Setting) => Promise<boolean>;

/** Brings one row to its setting: `waiting` while the table does not exist yet, or production cannot read the row. */
export async function push(
  query: Query,
  row: Setting,
  readable: Readable = () => Promise.resolve(true),
  now = Date.now(),
): Promise<'waiting' | 'unchanged' | 'written'> {
  const read = async () => {
    const rows = await query(READ, [row.name]);
    return rows === MISSING_TABLE ? rows : rows[0]?.body;
  };
  const current = await read();
  if (current === MISSING_TABLE) return 'waiting';
  if (current === row.body) return 'unchanged';
  if (!(await readable(row))) return 'waiting';
  await query(WRITE, [row.name, row.body, row.revision, String(now)]);
  if ((await read()) !== row.body) throw new SettingsError('SETTINGS_READ_BACK_DIFFERS');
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

/**
 * A script's whole run on the database that the Worker configuration at `wrangler` names: a failure prints only this
 * module's own codes, since another's text may name a value.
 */
export function withDatabase(wrangler: string, work: (query: Query) => Promise<void>): void {
  const started = async (): Promise<void> => {
    const token = process.env.CLOUDFLARE_API_TOKEN;
    if (!token) throw new SettingsError('SETTINGS_CREDENTIAL_MISSING');
    await work(d1Query(readFileSync(wrangler, 'utf8'), token));
  };
  started().catch((error: unknown) => {
    console.error(error instanceof SettingsError ? error.message : 'SETTINGS_REQUEST_FAILED');
    process.exitCode = 1;
  });
}

/** A push script's whole run: writes the row `read` returns and reports it. */
export function run(wrangler: string, read: () => Setting, readable?: Readable): void {
  withDatabase(wrangler, async (query) => {
    const row = read();
    const outcome = await push(query, row, readable);
    console.log(`SETTINGS_PUSH ${row.name} ${outcome}`);
    if (outcome === 'waiting')
      console.log(
        '::notice::The release that reads this setting is not live yet; Deploy state starts this again when it is.',
      );
    const summary = process.env.GITHUB_STEP_SUMMARY;
    if (summary) appendFileSync(summary, `\`${row.name}\`: ${outcome}\n`);
  });
}
