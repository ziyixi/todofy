/**
 * The daily backup's second copy, run by the coordinator's alarm loop via `@ziyixi/backup-copy`.
 *
 * State is stored in `second_copy_state` in DO SQLite (matching the legacy Python table so an
 * existing production Durable Object carries over its copy state seamlessly across deploy).
 */
import {
  COPY_KEY,
  copyDue,
  copyFacts,
  familyParts,
  manifestJson,
  runCopy,
  type CopyDeps,
  type CopyFacts,
  type CopyKv,
  type CopyState,
  type Newest,
} from '@ziyixi/backup-copy';
import { BACKUP_FORMAT } from '../core/backup.ts';
import { BACKUP_STALE, NOT_CONFIGURED_COPY } from '../core/ops.ts';
import type { Env } from '../env.ts';
import { lastComplete } from './backup.ts';

export const DO_SCHEMA = [
  'CREATE TABLE IF NOT EXISTS second_copy_state (id INTEGER PRIMARY KEY CHECK (id = 1), doc TEXT NOT NULL)',
] as const;

export const STALE_MS = BACKUP_STALE * 1000;

function isConfigured(env: Env): boolean {
  return env.BACKUP_COPIES !== undefined && env.BACKUPS !== undefined;
}

function sqlCopyKv(store: SqlStorage): CopyKv {
  return {
    // eslint-disable-next-line @typescript-eslint/no-unnecessary-type-parameters -- matches CopyKv interface
    get<T = unknown>(key: string): T | undefined {
      if (key !== COPY_KEY) return undefined;
      const rows = store.exec('SELECT doc FROM second_copy_state WHERE id = 1').toArray();
      const first = rows[0];
      if (first === undefined || typeof first['doc'] !== 'string') return undefined;
      try {
        const raw: unknown = JSON.parse(first['doc']);
        if (typeof raw !== 'object' || raw === null) return undefined;
        const parsed = raw as Partial<CopyState>;
        if (typeof parsed.since !== 'number') return undefined;
        if (parsed.job && typeof (parsed.job as { skipped?: unknown }).skipped !== 'number') {
          (parsed.job as { skipped: number }).skipped = 0;
        }
        return parsed as T;
      } catch {
        return undefined;
      }
    },
    put(key: string, value: unknown): void {
      if (key !== COPY_KEY) return;
      store.exec(
        'INSERT INTO second_copy_state (id, doc) VALUES (1, ?) ON CONFLICT (id) DO UPDATE SET doc = excluded.doc',
        JSON.stringify(value),
      );
    },
  };
}

function newestBackup(store: SqlStorage): Newest | null {
  const complete = lastComplete(store);
  return complete === null ? null : { prefix: complete[0], backup_at: complete[1] * 1000 };
}

function makeDeps(env: Env, store: SqlStorage): CopyDeps {
  return {
    copies: env.BACKUP_COPIES,
    source: {
      bucket: env.BACKUPS,
      objects: (text, prefix) => {
        const parsed = manifestJson(text, BACKUP_FORMAT);
        return parsed === null ? 'manifest_invalid' : familyParts(parsed['tables'], prefix);
      },
    },
    kv: sqlCopyKv(store),
    newest: newestBackup(store),
  };
}

export function secondCopyDueMs(env: Env, store: SqlStorage): number {
  if (!isConfigured(env)) return Number.POSITIVE_INFINITY;
  return copyDue(makeDeps(env, store), false);
}

export function secondCopyFacts(env: Env, store: SqlStorage): CopyFacts {
  if (!isConfigured(env)) return NOT_CONFIGURED_COPY;
  return copyFacts(makeDeps(env, store));
}

export async function runSecondCopy(env: Env, store: SqlStorage, now: number): Promise<number> {
  if (!isConfigured(env)) return Number.POSITIVE_INFINITY;
  return await runCopy(makeDeps(env, store), now, false);
}
