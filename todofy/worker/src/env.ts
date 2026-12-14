/** Typed access to Worker bindings, vars and secrets for `todofy-core`. */
import type { BackupObjects } from '@ziyixi/backup-copy';
import type { ModelBinding } from '@ziyixi/model-router-client';

export interface NotesArchiveBinding {
  archiveDocument(request: Record<string, unknown>): Promise<unknown>;
}

export interface Env {
  readonly DB: D1Database;
  readonly BACKUPS?: R2Bucket;
  readonly METRICS?: AnalyticsEngineDataset;
  readonly MODEL_ROUTER?: ModelBinding;
  readonly BACKUP_COPIES?: BackupObjects;
  readonly NOTES_ARCHIVE?: NotesArchiveBinding;
  readonly [key: string]: unknown;
}

export const DEFAULT_SOURCE_ID = 'mail-hero-personal';

export function variable(env: Env, name: string, fallback = ''): string {
  const value = env[name];
  if (value === undefined || value === null) return fallback;
  if (typeof value === 'string') return value.trim();
  if (typeof value === 'number' || typeof value === 'boolean') return String(value).trim();
  return fallback;
}

export function flag(env: Env, name: string): boolean {
  return variable(env, name) === 'true';
}

export function integer(env: Env, name: string, fallback: number): number {
  const value = variable(env, name);
  return /^[0-9]+$/.test(value) ? Number(value) : fallback;
}

export function sourceId(env: Env): string {
  return variable(env, 'MAIL_SOURCE_ID', DEFAULT_SOURCE_ID);
}

export function reportDefaultTop(env: Env): number {
  const value = integer(env, 'REPORT_DEFAULT_TOP', 10);
  return value >= 1 && value <= 10 ? value : 10;
}
