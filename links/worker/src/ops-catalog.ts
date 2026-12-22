/**
 * ops.catalog.v1 for the links app (proto/ops/catalog/v1/op_catalog.proto): the operations Home starts and reads on the
 * `Ops` entrypoint (ops.ts), capability `op_catalog`. `backup_now` (no target, no until) runs the daily backup's job at
 * once, marked manual (../../docs/backup.md); redirects and owner edits go on meanwhile. The LinksBackup object's
 * `d1StoreHost` runs it and keeps the ledger of its runs.
 */
import type { OperationFacts } from '@ziyixi/ops-kit';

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
