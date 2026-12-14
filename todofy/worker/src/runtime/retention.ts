/**
 * Daily cleanup of expired rows, one bounded batch per table per call.
 */
import { DAY } from '../core/backoff.ts';
import * as sql from '../core/sql/retention.ts';
import { integer, type Env } from '../env.ts';

export const REPORT_DAYS = 90;
export const OWNER_ACTION_DAYS = 180;
export const AUTH_FAILURE_DAYS = 30;
export const BATCH = 100;
export const AUTO_DISMISS_HOURS = 72;

function dayString(timestampSeconds: number): string {
  return new Date(timestampSeconds * 1000).toISOString().slice(0, 10);
}

function failureHour(timestampSeconds: number): string {
  return new Date(timestampSeconds * 1000).toISOString().slice(0, 13);
}

/** One sweep of at most six bounded writes; true if a table still has expired rows. */
export async function tickRetention(db: D1Database, env: Env, now: number): Promise<boolean> {
  const batches: [string, string | number, number][] = [
    [sql.EXPIRE_REPORTS.sql, dayString(now - REPORT_DAYS * DAY), BATCH],
    [sql.EXPIRE_OWNER_ACTIONS.sql, now - OWNER_ACTION_DAYS * DAY, BATCH],
    [sql.EXPIRE_AUTH_FAILURES.sql, failureHour(now - AUTH_FAILURE_DAYS * DAY), BATCH],
    [sql.EXPIRE_LEGACY_TEXT.sql, now, BATCH],
  ];
  const legacyDays = integer(env, 'LEGACY_TEXT_RETENTION_DAYS', 0);
  if (legacyDays > 0) {
    batches.push([sql.EXPIRE_LEGACY_TEXT_OLD.sql, now - legacyDays * DAY, BATCH]);
  }
  const statements = batches.map(([query, cutoff, size]) => db.prepare(query).bind(cutoff, size));
  statements.push(db.prepare(sql.AUTO_DISMISS.sql).bind(now, now - AUTO_DISMISS_HOURS * 3600, BATCH));
  const results = await db.batch(statements);
  const dismissed = results.pop();
  const deleted = results.map((result) => result.meta.changes);
  const dismissedCount = dismissed?.meta.changes ?? 0;
  console.log(JSON.stringify({ retention_deleted: deleted, mail_dismissed: dismissedCount }));
  return dismissedCount >= BATCH || deleted.some((count, index) => count >= (batches[index]?.[2] ?? BATCH));
}
