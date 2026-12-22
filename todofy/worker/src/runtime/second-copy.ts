/**
 * The daily backup's second copy, run by the coordinator's alarm loop via `@ziyixi/backup-copy`: where its state lies
 * (`second_copy_state` in the object's SQLite) and how a backup's manifest names its files.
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
  type Newest,
} from '@ziyixi/backup-copy';
import { BACKUP_FORMAT } from '../core/backup.ts';
import type { Env } from '../env.ts';
import { lastComplete } from './backup.ts';

export const DO_SCHEMA = [
  'CREATE TABLE IF NOT EXISTS second_copy_state (id INTEGER PRIMARY KEY CHECK (id = 1), doc TEXT NOT NULL)',
] as const;

/** The copy's state in its one row; Todofy uses no other key of the package. */
function sqlCopyKv(store: SqlStorage): CopyKv {
  return {
    // eslint-disable-next-line @typescript-eslint/no-unnecessary-type-parameters -- matches CopyKv interface
    get<T = unknown>(key: string): T | undefined {
      if (key !== COPY_KEY) return undefined;
      const row = store.exec<{ doc: string }>('SELECT doc FROM second_copy_state WHERE id = 1').toArray()[0];
      return row === undefined ? undefined : (JSON.parse(row.doc) as T);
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

function deps(env: Env, store: SqlStorage): CopyDeps {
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

export const secondCopyDueMs = (env: Env, store: SqlStorage): number => copyDue(deps(env, store));
export const secondCopyFacts = (env: Env, store: SqlStorage): CopyFacts => copyFacts(deps(env, store));
export const runSecondCopy = (env: Env, store: SqlStorage, now: number): Promise<number> =>
  runCopy(deps(env, store), now);
