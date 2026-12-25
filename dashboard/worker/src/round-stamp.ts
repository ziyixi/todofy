/**
 * When Home last finished a round, written where others can read it: Home cannot say itself that it stopped. The Worker's
 * cron handler and a check on GitHub wake the repair run once the row is old (home-down.ts). This module imports nothing,
 * so the check on GitHub runs without Home's dependencies.
 */

/** The row of Home's D1 table `settings` that a finished round writes; `updated_ms` is its time. */
export const ROUND_ROW = 'home_round';

const STAMP = `INSERT INTO settings (name, body, revision, updated_ms) VALUES (?, ?, ?, ?)
  ON CONFLICT (name) DO UPDATE SET body = excluded.body, revision = excluded.revision, updated_ms = excluded.updated_ms`;

/** Writes the end of a round at `now` by the release `build`; false when the database did not take it. */
export async function stampRound(db: D1Database | undefined, build: string, now: number): Promise<boolean> {
  if (db === undefined) return false;
  try {
    await db.prepare(STAMP).bind(ROUND_ROW, new Date(now).toISOString(), build, now).run();
    return true;
  } catch {
    // The next round writes it; two hours without one count as stopped.
    return false;
  }
}
