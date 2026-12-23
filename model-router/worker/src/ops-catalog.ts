/**
 * ops.catalog.v1 for Model Router (proto/ops/catalog/v1/op_catalog.proto, contracts/ops-v1): the operations Home starts
 * and reads on the `Ops` entrypoint (ops.ts), capability `op_catalog`. RouterEngine's `backupHost` (engine.ts) runs them
 * and keeps the ledger of their runs in its SQLite (`op_runs`): not D1, so never in a backup, and a restore into a new
 * D1 and body bucket leaves it as it was.
 *
 * `backup_now` (no target, no until) is the daily backup's job for this run, marked manual. Inference goes on meanwhile;
 * a call that still runs is left for the next backup.
 *
 * `pause_background_callers` (T2, no target, an until within its untilMaxHours) refuses every new inference of the
 * non-interactive callers (BACKGROUND_CALLERS: the apps' bindings and the machine credentials; and the private callers)
 * until `until` (contracts/ops-v1 IMPLEMENTATION.md §1), with a retryable `UNAVAILABLE`; the owner's console goes on, and
 * so do calls already running and the closing of a conversation. A run whose until is after now sets the pause in place
 * of the one in force (the last writer wins), one whose until is at or before now ends it (counter `ended`); either
 * reads `succeeded` at once, a pausing one with `effect_until`. It is refused with `invalid_argument` (a target, or no
 * until), `until_too_far` (more than untilMaxHours ahead) and `maintenance` (an end too: the pause then ends by itself).
 * Kept free of `cloudflare:workers` so Node tests import it directly.
 */
import type { BackupStorage } from '@ziyixi/backup-kit';
import {
  activePause,
  applyPause,
  type OperationFacts,
  type OpHost,
  type PauseKeys,
  type PauseMeta,
  pauseRefusal,
  untilEffect,
} from '@ziyixi/ops-kit';

/** The operations Model Router runs (test/ops-catalog.test.ts compares them with app.toml); any other is `unknown_op`. */
// prettier-ignore
export const OPERATION_TABLE = {
  // BEGIN service-catalog operation-table
  backup_now: { tier: 'T1', undo: 'idempotent', target: null, untilMaxHours: null, perUtcDay: 1, via: null },
  pause_background_callers: { tier: 'T2', undo: 'expires', target: null, untilMaxHours: 24, perUtcDay: null, via: null },
  // END service-catalog operation-table
} as const satisfies Readonly<Record<string, OperationFacts>>;
/** What this release supports (contracts/ops-v1 `capabilities`): operation runs, no guard. */
export const MODEL_ROUTER_CAPABILITIES = ['op_catalog'] as const;
/**
 * The callers pause_background_callers holds on the engine object: every one it serves but the owner's console. The
 * private callers' stateless route is held too: each isolate reads the pause from the object at most once a minute
 * (engine.ts handlePrivateInference), so a pause reaches it within that minute.
 */
export const BACKGROUND_CALLERS: readonly string[] = ['mailsort', 'todofy', 'books', 'newsletter', 'flows'];

/** pause_background_callers' pause while it is in force: its end and when it began (epoch ms). */
export interface CallerPause {
  readonly until: number;
  readonly since: number;
}
const PAUSE: PauseKeys = { run: 'pause_run', until: 'pause_until', since: 'pause_since' };

type Kv = Pick<BackupStorage['kv'], 'get' | 'put' | 'delete'>;
const metaOf = (kv: Kv): PauseMeta => ({
  getMeta: (key) => kv.get<string>(key) ?? null,
  setMeta: (key, value) => {
    kv.put(key, value);
  },
  deleteMeta: (...keys) => {
    for (const key of keys) kv.delete(key);
  },
});

/** The pause in force at `now`, or null. */
export const callerPause = (kv: Kv, now: number): CallerPause | null => activePause(metaOf(kv), PAUSE, now);

/** What runs pause_background_callers, over the object's KV. */
export const pauseHost = (kv: Kv, maintenance: () => boolean): OpHost => ({
  refusal: (request, _started, now) =>
    pauseRefusal(request, OPERATION_TABLE.pause_background_callers.untilMaxHours, now) ??
    (maintenance() ? 'maintenance' : null),
  start: (request, now) => applyPause(metaOf(kv), PAUSE, request.runId, Date.parse(request.until ?? ''), now),
  effectUntil: untilEffect,
});
