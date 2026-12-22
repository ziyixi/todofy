/**
 * The table `settings` of the service's own database: the published versions, which the Settings workflow writes, and
 * beside each, as `<id>:accepted`, the last one the service took.
 */
import type { Kept, Published } from './setting.ts';

/** What the table is reached through: D1's own shape. */
export interface SettingsDatabase {
  prepare(statement: string): {
    bind(...values: (string | number)[]): {
      first(): Promise<Record<string, unknown> | null>;
      run(): Promise<unknown>;
    };
  };
}

const READ = 'SELECT body, revision, updated_ms FROM settings WHERE name = ?';
// Every start of the service writes what it took; only another text writes a row.
const KEEP = `INSERT INTO settings (name, body, revision, updated_ms) VALUES (?, ?, ?, ?)
  ON CONFLICT (name) DO UPDATE SET body = excluded.body, revision = excluded.revision, updated_ms = excluded.updated_ms
  WHERE body <> excluded.body`;

/** Reads one setting's row. */
export async function settingsTable(database: SettingsDatabase, id: string): Promise<Published | null> {
  const row = await database.prepare(READ).bind(id).first();
  return row && { body: String(row.body), revision: String(row.revision), publishedMs: Number(row.updated_ms) };
}

/** Keeps the version in use beside the published one, for a service without storage of its own that outlives a start. */
export function keptInTable(database: SettingsDatabase, id: string): Kept {
  const name = `${id}:accepted`;
  return {
    get: async () => (await settingsTable(database, name)) ?? undefined,
    put: async ({ body, revision, publishedMs }) => {
      await database.prepare(KEEP).bind(name, body, revision, publishedMs).run();
    },
  };
}
