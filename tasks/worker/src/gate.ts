/**
 * Before every call that reads or writes tasks: D1 may be used unless it is empty and waits for its backup, or a restore
 * runs (../../docs/backup.md). It asks D1 once per isolate, and the jobs object only about an empty database.
 */
import { d1Gate } from '@ziyixi/backup-kit';
import { TASKS_RESTORE } from './backup.ts';
import { jobsObject, type Env } from './env.ts';
import { restoring, storage } from './errors.ts';

const gate = d1Gate(TASKS_RESTORE.seeds);

export async function checkRestored(env: Env): Promise<void> {
  if (!(await storage(() => gate(env.DB, () => jobsObject(env).serves())))) restoring();
}
