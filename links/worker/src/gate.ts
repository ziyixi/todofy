/**
 * Before every call of the owner API: the database may be used unless it is empty and waits for its backup, or a restore
 * runs (../../docs/backup.md). It asks D1 once per isolate, and the backup's object only about an empty database. A short
 * link never comes here: a redirect stays one D1 read, and an empty database has none to give.
 */
import { d1Gate } from '@ziyixi/backup-kit';
import { dependency, linksError } from './api.ts';
import { backupObject, type Env } from './env.ts';

const gate = d1Gate();

export async function checkRestored(env: Env): Promise<void> {
  const object = backupObject(env);
  if (object !== null && !(await dependency(() => gate(env.DB, () => object.serves()))))
    throw linksError('RESTORE_RUNNING');
}
