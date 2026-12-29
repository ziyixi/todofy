import type { ShellAppsSource } from '@ziyixi/ui-shell/inject';
import type { BackupObjects } from '@ziyixi/backup-copy';
import type { TaskJobs } from './jobs.ts';

export interface Env {
  DB: D1Database;
  /** The scheduled jobs' object (jobs.ts): the GTD day, the weekly review and the daily backup. */
  JOBS: DurableObjectNamespace<TaskJobs>;
  /** The daily backup's private bucket (backup.ts); without it there is no backup. */
  BACKUPS?: R2Bucket;
  /** Storage's BackupObjects, props {app: tasks, namespace: tasks-copies}: the backup's second copy (jobs.ts). */
  BACKUP_COPIES?: BackupObjects;
  ASSETS: Fetcher;
  /** Home's ShellApps entrypoint: the private apps' rows of the app switcher, for the page this Worker serves. */
  SHELL?: ShellAppsSource;
  /** Todofy's Mail entry (todofy.mail.v1), read-write. */
  MAIL?: Fetcher;
  PUBLIC_HOST: string;
  TIME_ZONE?: string;
  ACCESS_ISSUER?: string;
  ACCESS_AUDIENCE?: string;
  ACCESS_OWNER?: string;
  ACCESS_OWNER_ALIASES?: string;
  /** The Tasks Mac app's Access service token client ID (comma-separated, at most 8); unset admits none. */
  ACCESS_SERVICE_TOKENS?: string;
  /** The owner's agent (packages/edge-auth SPEC.md §5.4). */
  ACCESS_AGENT_TOKENS?: string;
  DEV_AUTH_BYPASS?: string;
  BUILD_SHA?: string;
  /** The code tree the release's web bundle is stamped with; x-tasks-build answers it (http.ts). */
  BUILD_TREE?: string;
}
/** The one jobs object (jobs.ts). */
export const jobsObject = (env: Env): DurableObjectStub<TaskJobs> => env.JOBS.get(env.JOBS.idFromName('jobs-v1'));
export function accountZone(env: Env): string {
  return env.TIME_ZONE || 'UTC';
}
