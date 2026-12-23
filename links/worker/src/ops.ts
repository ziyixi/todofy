/**
 * Ops (contracts/ops-v1): Home's view of the links app through its service binding, never a public route.
 * One D1 read of at most one row shows the database answers, and the LinksBackup object (backup-object.ts) gives the
 * daily backup's facts, arming its Alarm as it does (ops-status.ts builds the answer). A read that does not answer in
 * STATUS_READ_MS counts as failed, so Home hears what is wrong before it stops waiting. There is no guard.
 * With capability `op_catalog` the same entrypoint answers ops.catalog.v1 (proto/ops/catalog/v1): runOp and getOpRun,
 * answered by the object's run ledger, which runs backup_now (ops-catalog.ts).
 */
import type { StoreReport } from '@ziyixi/backup-kit/store';
import { opsEntrypoint } from '@ziyixi/ops-kit/entrypoint';
import type * as wire from '@ziyixi/proto/ops/v1/ops_wire';
import { within } from '@ziyixi/worker-kit/dependency';
import type { LinksBackup } from './backup-object.ts';
import { backupObject, type Env, publicHost } from './env.ts';
import { STATUS_READ_MS } from './limits.ts';
import { linksStatus } from './ops-status.ts';

/** What a read answers, or `failed` when it fails or takes longer than STATUS_READ_MS. */
const read = <T, F>(what: string, call: Promise<T>, failed: F): Promise<T | F> =>
  within(what, STATUS_READ_MS, call).catch(() => failed);

/** An object that does not answer is a failed backup: no step can run either. */
const SILENT: StoreReport = {
  backup: { status: 'failed', last_backup_at: null, last_key: '', since: null },
  verify: null,
  copy: null,
  restoring: false,
  unrestored: null,
};

async function status(env: Env): Promise<wire.OpsStatus> {
  const object = backupObject(env);
  const [report, database] = await Promise.all([
    object ? read('LinksBackup', object.report(), SILENT) : null,
    read(
      'D1',
      env.DB.prepare('SELECT key FROM links LIMIT 1')
        .all()
        .then(() => true),
      false,
    ),
  ]);
  return linksStatus({ now: Date.now(), host: publicHost(env), database, report });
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
