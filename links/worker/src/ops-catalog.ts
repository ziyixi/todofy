/**
 * ops.catalog.v1 for the links app (proto/ops/catalog/v1/op_catalog.proto): the operation runs Home starts and reads on
 * the `Ops` entrypoint (ops.ts), capability `op_catalog`. The ledger, the strict input reading and the refusal order are
 * @ziyixi/ops-kit's, and the job that carries a run is @ziyixi/backup-kit's; this module holds the app's one operation.
 *
 * `backup_now` (no target, no until) runs the daily backup's job at once, marked manual (../../docs/backup.md). Redirects
 * and owner edits go on meanwhile. Codes, timestamps, counts and the run's own identifiers only. The ledger is the
 * LinksBackup object's SQLite (`op_runs`): not D1, so never in a backup, and a restore into a new database keeps it.
 */
import {
  type BackupNowFacts,
  backupNowFactsRefusal,
  durableSql,
  type JobHost,
  jobOpHost,
  OP_RUNS_SCHEMA,
  type OperationFacts,
  OpLedger,
} from '@ziyixi/ops-kit';

/**
 * The operations the links app runs, as links/app.toml `[[operations]]` declares them (docs/service-catalog.md
 * "Operations"; test/ops-catalog.test.ts compares the two); any other op is refused with `unknown_op`.
 */
// prettier-ignore
export const OPERATION_TABLE = {
  // BEGIN service-catalog operation-table
  backup_now: { tier: 'T1', undo: 'idempotent', target: null, untilMaxHours: null, perUtcDay: 1, via: null },
  // END service-catalog operation-table
} as const satisfies Readonly<Record<string, OperationFacts>>;

/** The run ledger in the object's SQLite; a job end that names no catalog code is recorded as `backup_failed`. */
export function linksLedger(
  storage: Pick<DurableObjectStorage, 'sql' | 'transactionSync'>,
  backup: JobHost<BackupNowFacts>,
): OpLedger {
  for (const statement of OP_RUNS_SCHEMA) storage.sql.exec(statement);
  return new OpLedger({
    sql: durableSql(storage.sql),
    transact: (fn) => storage.transactionSync(fn),
    failureCode: 'backup_failed',
    hosts: {
      backup_now: jobOpHost(backup, backupNowFactsRefusal(OPERATION_TABLE.backup_now.perUtcDay)),
    },
  });
}
