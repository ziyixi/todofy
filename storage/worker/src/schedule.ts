/**
 * StorageState's one Alarm runs several jobs (state.ts): its own backup (own-backup.ts: the daily job, the second copy
 * and, for an empty store, the way back), the object scan (which repeats by itself: scan.ts repeatDue), a manifest
 * cleanup's steps (cleanup.ts), the monthly restore drills of the copies it holds (drill.ts) and of its own backup
 * (restore.ts, `own_drill`), the second copy of the VPS's backups (vps-copy.ts), the rolling retention it plans for
 * the apps' second copies (copy-retention.ts) and, for now, a removed service's old backups (retired-copy.ts). Each job
 * keeps its own next due time; every invocation runs only the job due first, so one invocation never adds a backup
 * step's R2 calls to a scan run's 41 subrequests, and arms the Alarm for the earliest due time again. While the store
 * is shut (own-backup.ts) only the way back is ever due.
 */
export const JOBS = ['backup', 'scan', 'cleanup', 'drill', 'own_drill', 'copy', 'retention', 'retired'] as const;
export type Job = (typeof JOBS)[number];
export type Dues = Readonly<Record<Job, number>>;

/** Only the backup job, due at `at`: what a shut store runs. */
export const backupOnly = (at: number): Dues => ({
  backup: at,
  scan: Infinity,
  cleanup: Infinity,
  drill: Infinity,
  own_drill: Infinity,
  copy: Infinity,
  retention: Infinity,
  retired: Infinity,
});

/** The job to run at `now`: the one due first (a tie in JOBS order), or null when none is due yet. */
export function dueJob(dues: Dues, now: number): Job | null {
  let found: Job | null = null;
  for (const job of JOBS) if (dues[job] <= now && (found === null || dues[job] < dues[found])) found = job;
  return found;
}

/** When the Alarm fires next: the earliest due time, never before `notBefore`; null when no job is due ever. */
export function nextAlarm(dues: Dues, notBefore: number): number | null {
  const earliest = Math.min(...JOBS.map((job) => dues[job]));
  return Number.isFinite(earliest) ? Math.max(earliest, notBefore) : null;
}
