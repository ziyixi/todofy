/**
 * When Tasks' jobs run (the jobs object, jobs.ts, wakes for them): the day's GTD counts (gtd.ts), from 06:00 local
 * time, once a day. It is idempotent and decided from D1 (the day's row). A failed run is retried 10 minutes later.
 * Tasks no longer creates a weekly review task (owner, 2026-12-07); Plan's weekly review checklist still opens on
 * demand and reads GetWeeklyReview (review.ts).
 */
import { addDays, localDate, zonedInstant } from '@ziyixi/task-dates';
import type { Job } from '@ziyixi/worker-jobs';
import { accountZone, type Env } from './env.ts';
import { storage } from './errors.ts';
import { collectDay } from './gtd.ts';

/** Tasks' `[[jobs]]` (app.toml), which `python3 tools/service-catalog/catalog.py` writes here; ../../../docs/jobs.md. */
// prettier-ignore
export const JOBS = {
  // BEGIN service-catalog jobs
  'tasks-backup': { id: 'tasks-backup', schedule: '0 10 * * *', timeZone: 'Etc/UTC', catchUp: 'latest', timeoutMinutes: 120, giveUpHours: 24 },
  // END service-catalog jobs
} as const satisfies Readonly<Record<string, Job>>;

/** Local hour: the day's counts from COLLECT_HOUR. */
export const COLLECT_HOUR = 6;
export const RETRY_MS = 10 * 60_000;

/** The instant of a local hour of a day; an hour a DST change skips is the next one. */
export function atLocal(day: string, hour: number, zone: string): number {
  const wall = (value: number) => `${day}T${String(value).padStart(2, '0')}:00:00`;
  try {
    return Date.parse(zonedInstant(wall(hour), zone));
  } catch {
    return Date.parse(zonedInstant(wall(hour + 1), zone));
  }
}
/** Runs the jobs due at `now` and answers when the next one is due. */
export async function runJobs(env: Env, now: number): Promise<number> {
  const zone = accountZone(env);
  const today = localDate(now, zone);
  const counted = await storage(() =>
    env.DB.prepare("SELECT 1 FROM gtd_days WHERE day=? AND scope='all'").bind(today).first(),
  );

  let collect = atLocal(today, COLLECT_HOUR, zone);
  if (counted) collect = atLocal(addDays(today, 1), COLLECT_HOUR, zone);
  else if (now >= collect) {
    try {
      await collectDay(env, now);
      collect = atLocal(addDays(today, 1), COLLECT_HOUR, zone);
    } catch {
      collect = now + RETRY_MS;
    }
  }

  return collect;
}
