/**
 * ops.catalog.v1 for mailsort (proto/ops/catalog/v1/op_catalog.proto, contracts/ops-v1): the operations Home starts and
 * reads on the `Ops` entrypoint (ops.ts), capability `op_catalog`. The object's `backupHost` (state.ts) runs them and
 * keeps the ledger of their runs in its SQLite (`op_runs`), which the daily backup holds like every table: codes,
 * timestamps, counts and the run's own identifiers only, never a subject, a sender, an address or a label name.
 *
 * `backup_now` (no target, no until) is the daily backup's job for this run, marked manual. While a job copies the store
 * (a minute or so) the pipeline waits: no Gmail sync, no model request and no label write; the owner's edits go on.
 * Kept free of `cloudflare:workers` so Node tests import it directly.
 */
import type { OperationFacts } from '@ziyixi/ops-kit';

/**
 * The operations MailsortState runs over ops.catalog.v1, as mailsort/app.toml `[[operations]]` declares them
 * (test/op-runs.test.ts compares the two); any other op is refused with `unknown_op`.
 */
// prettier-ignore
export const OPERATION_TABLE = {
  // BEGIN service-catalog operation-table
  backup_now: { tier: 'T1', undo: 'idempotent', target: null, untilMaxHours: null, perUtcDay: 1, via: null },
  // END service-catalog operation-table
} as const satisfies Readonly<Record<string, OperationFacts>>;
