/**
 * ops.catalog.v1 for mailsort (proto/ops/catalog/v1/op_catalog.proto, contracts/ops-v1): the operations Home starts and
 * reads on the `Ops` entrypoint (ops.ts), capability `op_catalog`. The object's `backupHost` (state.ts) runs them and
 * keeps the ledger of their runs in its SQLite (`op_runs`), which the daily backup holds like every table: codes,
 * timestamps, counts and the run's own identifiers only, never a subject, a sender, an address or a label name.
 *
 * `backup_now` (no target, no until) is the daily backup's job for this run, marked manual. While a job copies the store
 * (a minute or so) the pipeline waits: no Gmail sync, no model request and no label write; the owner's edits go on.
 *
 * `mode_off` and `mode_live` (T2, no target, no until: undone by hand, the owner's settings or the other operation) set
 * the owner's mode (settings.ts), exactly as the owner's UpdateSettings of `mode` does; the mode in force stays the
 * lower of it and the deployment's MAILSORT_MODE ceiling (contracts/ops-v1 IMPLEMENTATION.md §1). `mode_off` stops the
 * pipeline (no Gmail read or write, no model request), from any caller. `mode_live` lets the pipeline write labels to
 * Gmail, an outside system, so only the owner starts it on Home: any other caller is refused with `owner_home_only`
 * (before any other refusal, as Storage refuses its cleanup), and it is refused with `mode_limited` while the ceiling is
 * below live, so it never asks for more than the deployment allows. Either reads `succeeded` at once with counter
 * `changed` (0 when the mode was already that one) and is refused with `invalid_argument` for a target or an until.
 * Kept free of `cloudflare:workers` so Node tests import it directly.
 */
import { viaRefusal, type OperationFacts, type OpHost, type RunOpInput } from '@ziyixi/ops-kit';

/** A mailsort mode (env.ts ModeName), named here so the operations need none of the pipeline's modules. */
type ModeName = 'off' | 'shadow' | 'live';

/**
 * The operations MailsortState runs over ops.catalog.v1, as mailsort/app.toml `[[operations]]` declares them
 * (test/op-runs.test.ts compares the two); any other op is refused with `unknown_op`.
 */
// prettier-ignore
export const OPERATION_TABLE = {
  // BEGIN service-catalog operation-table
  backup_now: { tier: 'T1', undo: 'idempotent', target: null, untilMaxHours: null, perUtcDay: 1, via: null },
  mode_off: { tier: 'T2', undo: 'manual', target: null, untilMaxHours: null, perUtcDay: null, via: null },
  mode_live: { tier: 'T2', undo: 'manual', target: null, untilMaxHours: null, perUtcDay: null, via: ['owner_home'] },
  // END service-catalog operation-table
} as const satisfies Readonly<Record<string, OperationFacts>>;
/** The owner's mode each mode operation sets. */
export const MODE_OPERATIONS: Readonly<Record<string, ModeName>> = { mode_off: 'off', mode_live: 'live' };

/**
 * Pure: why a mode operation may not start now (a refusal code), or null. `ceiling` is the deployment's MAILSORT_MODE.
 * The caller first: an operation that names its callers (mode_live: `owner_home` only) refuses any other.
 */
export function modeRefusal(
  input: Pick<RunOpInput, 'op' | 'target' | 'until' | 'via'>,
  ceiling: ModeName,
): string | null {
  const facts: OperationFacts | undefined = (OPERATION_TABLE as Readonly<Record<string, OperationFacts>>)[input.op];
  const caller = viaRefusal(facts, input.via);
  if (caller !== null) return caller;
  if (input.target !== undefined || input.until !== undefined) return 'invalid_argument';
  if (MODE_OPERATIONS[input.op] === 'live' && ceiling !== 'live') return 'mode_limited';
  return null;
}

/** MailsortState's side of the mode operations. */
export interface ModeHost {
  /** The deployment's MAILSORT_MODE ceiling (env.ts modeCeiling). */
  ceiling(): ModeName;
  /** Sets the owner's mode as UpdateSettings does (settings.ts, a new etag), inside the ledger's transaction; whether it
   * changed (false when it was already `mode`). */
  setMode(mode: ModeName, now: number): boolean;
}

/** What runs the mode operations: a run that finds its mode already set changes nothing. */
export function modeHosts(host: ModeHost): Record<string, OpHost> {
  return Object.fromEntries(
    Object.entries(MODE_OPERATIONS).map(([op, mode]) => [
      op,
      {
        refusal: (request) => modeRefusal(request, host.ceiling()),
        start: (_request, now) => ({ changed: host.setMode(mode, now) ? 1 : 0 }),
      },
    ]),
  );
}
