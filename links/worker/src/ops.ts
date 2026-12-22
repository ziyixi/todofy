/**
 * Ops (contracts/ops-v1): Home's view of the links app through its service binding, never a public route.
 * One D1 read of at most one row shows the database answers, and state.json gives the daily backup's facts
 * (ops-status.ts builds the answer); each call also arms the backup's Alarm (backup-alarm.ts). A read that does not
 * answer in STATUS_READ_MS counts as failed, so Home hears what is wrong before it stops waiting. There is no guard.
 * With capability `op_catalog` the same entrypoint answers ops.catalog.v1 (proto/ops/catalog/v1): runOp and getOpRun,
 * answered by the LinksBackup object's run ledger (ops-catalog.ts), which runs backup_now.
 */
import { opsEntrypoint } from '@ziyixi/ops-kit/entrypoint';
import type * as wire from '@ziyixi/proto/ops/v1/ops_wire';
import { within } from '@ziyixi/worker-kit/dependency';
import { armBackup, backupObject, type LinksBackup } from './backup-alarm.ts';
import { backupFacts, UNREADABLE_BACKUP } from './backup-runner.ts';
import { type Env, publicHost } from './env.ts';
import { STATUS_READ_MS } from './limits.ts';
import { linksStatus } from './ops-status.ts';

/** What a read answers, or `failed` when it fails or takes longer than STATUS_READ_MS. */
const read = <T, F>(what: string, call: Promise<T>, failed: F): Promise<T | F> =>
  within(what, STATUS_READ_MS, call).catch(() => failed);

async function status(env: Env): Promise<wire.OpsStatus> {
  const now = Date.now();
  const object = backupObject(env);
  // The bucket not answering is a failed backup; D1 not answering is the app down. The second copy (second-copy.ts) is
  // read only with its binding: an object that does not answer reports none.
  const [backup, database, copy] = await Promise.all([
    read('R2', backupFacts(env), UNREADABLE_BACKUP),
    read(
      'D1',
      env.DB.prepare('SELECT key FROM links LIMIT 1')
        .all()
        .then(() => true),
      false,
    ),
    env.BACKUP_COPIES && object ? read('LinksBackup', object.secondCopy(), null) : null,
  ]);
  // Arms the backup's Alarm (a lost one comes back at Home's next tick), at once while there is no backup state yet.
  // Not arming leaves the answer as it is: the next call tries again.
  await read('LinksBackup', armBackup(env, backup?.status === 'never'), undefined);
  return linksStatus({ now, host: publicHost(env), database, backup, copy });
}

/** The object that keeps the run ledger. */
function ledger(env: Env): DurableObjectStub<LinksBackup> {
  const object = backupObject(env);
  if (!object) throw new Error('unavailable');
  return object;
}

export const Ops = opsEntrypoint<Env>({
  status,
  runs: {
    runOp: (env, input) => ledger(env).runOp(input),
    getOpRun: (env, runId) => ledger(env).getOpRun(runId),
  },
});
