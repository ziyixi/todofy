/**
 * Bindings, vars and secrets of the Worker "links" (../../wrangler.toml, ../../docs/design.md §7).
 */
import type { ShellAppsSource } from '@ziyixi/ui-shell/inject';
import type { BackupObjects } from '@ziyixi/backup-copy';
import { limitedD1 } from '@ziyixi/worker-kit/d1';
import type { LinksBackup } from './backup-object.ts';
import { D1_WAIT_MS } from './limits.ts';

export interface Env {
  readonly DB: D1Database;
  /** The launcher's static files (web/dist); the Worker serves its index for /_/ and /_/k/... itself. */
  readonly ASSETS: Fetcher;
  /** Home's ShellApps entrypoint: the private apps' rows of the app switcher, for the page this Worker serves. */
  readonly SHELL?: ShellAppsSource;
  /** The private bucket links-backups: the daily backup (backup.ts); none runs without it (local dev). */
  readonly BACKUPS?: R2Bucket;
  /** The LinksBackup object whose Alarm runs the backup (backup-object.ts); none runs without it (local dev). */
  readonly BACKUP_ALARM?: DurableObjectNamespace<LinksBackup>;
  /** Storage's BackupObjects, props {app: links, namespace: links-copies}: the backup's second copy (backup-object.ts). */
  readonly BACKUP_COPIES?: BackupObjects;

  // vars (committed in ../../wrangler.toml; BUILD_SHA added at deploy by deploy/deploy-vars.mjs)
  /** The links host, e.g. s.ziyixi.science: the CSRF Origin, and the one host no target may name. */
  readonly PUBLIC_HOST?: string;
  readonly ACCESS_ISSUER?: string;
  readonly ACCESS_AUDIENCE?: string;
  readonly BUILD_SHA?: string;

  // secrets
  readonly ACCESS_OWNER?: string;
  readonly ACCESS_OWNER_ALIASES?: string;

  // local development and tests only (.dev.vars, the workerd harness); never in the production config
  readonly DEV_AUTH_BYPASS?: string;
}

/** The lower-case public host, or null when it is not a plain host name. */
export function publicHost(env: Pick<Env, 'PUBLIC_HOST'>): string | null {
  const host = (env.PUBLIC_HOST ?? '').trim().toLowerCase();
  return /^[a-z0-9]([a-z0-9.-]{0,251}[a-z0-9])?$/.test(host) ? host : null;
}

/**
 * The bindings as the owner API uses them from either door: a D1 that never answers is UNAVAILABLE after D1_WAIT_MS. A
 * redirect has its own shorter limit (RESOLVE_MS), and the backup's statements the plugin's.
 */
export function withLimits(env: Env): Env {
  return { ...env, DB: limitedD1(env.DB, D1_WAIT_MS) };
}

/** The one LinksBackup object (backup-object.ts), or null when it is not bound (local dev). */
export function backupObject(env: Env): DurableObjectStub<LinksBackup> | null {
  const namespace = env.BACKUP_ALARM;
  return namespace ? namespace.get(namespace.idFromName('backup-v1')) : null;
}
