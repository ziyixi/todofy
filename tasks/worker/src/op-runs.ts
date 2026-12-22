/**
 * ops.catalog.v1 for Tasks (proto/ops/catalog/v1/op_catalog.proto): the operations Home starts and reads on the `Ops`
 * entrypoint (ops.ts), capability `op_catalog`. `backup_now` runs the daily backup's job at once, marked manual, and
 * `backup_verify` reads the newest complete backup back and checks it (../../docs/backup.md); neither has a target or an
 * until. The jobs object's `backupHost` (jobs.ts) runs them and keeps the ledger of their runs.
 */
import type { OperationFacts } from '@ziyixi/ops-kit';

/**
 * The operations as tasks/app.toml `[[operations]]` declares them (docs/service-catalog.md "Operations";
 * test/op-runs.test.ts compares the two); any other op is refused with `unknown_op`.
 */
// prettier-ignore
export const OPERATION_TABLE = {
  // BEGIN service-catalog operation-table
  backup_now: { tier: 'T1', undo: 'idempotent', target: null, untilMaxHours: null, perUtcDay: 1, via: null },
  backup_verify: { tier: 'T1', undo: 'idempotent', target: null, untilMaxHours: null, perUtcDay: 1, via: null },
  // END service-catalog operation-table
} as const satisfies Readonly<Record<string, OperationFacts>>;

/** What this release supports (contracts/ops-v1 `capabilities`): operation runs, no guard. */
export const CAPABILITIES = ['op_catalog'] as const;
