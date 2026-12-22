/**
 * ops.catalog.v1 for Personal MCP (proto/ops/catalog/v1/op_catalog.proto): the operations Home starts and reads on the
 * `Ops` entrypoint (ops.ts), capability `op_catalog`. `backup_now` runs the daily backup's job at once, marked manual, and
 * `backup_verify` reads the newest complete backup back and checks it (../../docs/backup.md); neither has a target or an
 * until. The store's `backupHost` (store.ts) runs them and keeps the ledger of their runs in the store's own SQLite
 * (`op_runs`), which the daily backup holds like every table (backup.ts; a refused run is no data there).
 */
import type { OperationFacts } from '@ziyixi/ops-kit';

/** The operations as personal-mcp/app.toml `[[operations]]` declares them (test/ops.test.ts compares the two); any other
 * op is refused with `unknown_op`. */
// prettier-ignore
export const OPERATION_TABLE = {
  // BEGIN service-catalog operation-table
  backup_now: { tier: 'T1', undo: 'idempotent', target: null, untilMaxHours: null, perUtcDay: 1, via: null },
  backup_verify: { tier: 'T1', undo: 'idempotent', target: null, untilMaxHours: null, perUtcDay: 1, via: null },
  // END service-catalog operation-table
} as const satisfies Readonly<Record<string, OperationFacts>>;
