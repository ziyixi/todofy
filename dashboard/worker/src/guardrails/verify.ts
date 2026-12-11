/**
 * Whether a run did what its rule expected (docs/design.md §15; the private policy's `verify`), judged on the item's
 * condition as Home read it after the run ended, never right after the run: operations run from the Alarm
 * (../op-queue.ts), and an item's condition changes only when Home reads its source again. So a verdict waits for a tick
 * after the run's end, and for an app's item (an ops_v1 entry) for a read of that app's status after it too: a
 * successful one, or for a condition Home judges from the read itself (READ_CODES: an unreachable app) any read.
 *
 * - `cleared`: the item's condition is gone. `decreased`: it is gone, or its metric is below the item's metric when the
 *   run was accepted (the ledger's baseline). A run of an owner's approval is judged `cleared`.
 * - `run_failed`: the run failed, was refused or lost; `pending`: not ended, or not read again since.
 */
import type { MetaDoc, StatusDoc } from '../docs.ts';
import type { Item } from '../items/schema.ts';
import type { RegistryDef } from '../registry-types.ts';
import type { LedgerRow } from './ledger.ts';
import type { DocStore } from './switches.ts';

export type RunVerdict = 'pending' | 'passed' | 'failed' | 'run_failed';
export interface VerifySpec {
  readonly expect: 'cleared' | 'decreased';
  readonly metric: string | null;
}
export const CLEARED: VerifySpec = { expect: 'cleared', metric: null };

/**
 * The conditions of an app's item that Home judges from a status read itself, failed or not: never read, unreachable or
 * stale (evaluate.ts reachability) and the digest's `app_unreachable` (digest.ts). A failed read judges them again; any
 * other condition comes from the app's status, which only a successful read brings.
 */
export const READ_CODES: ReadonlySet<string> = new Set(['never_checked', 'unreachable', 'stale', 'app_unreachable']);

/**
 * Whether Home read condition `code` of an item of `source` again after `at`: a tick since, and for an app a read of
 * its status since (a successful one, or any for READ_CODES).
 */
export function observedAfter(
  docs: DocStore,
  registry: RegistryDef,
  source: string,
  code: string,
  at: number,
): boolean {
  const tick = (docs.doc('meta') as MetaDoc | null)?.last_tick_at ?? null;
  if (tick === null || tick <= at) return false;
  if (registry.entries.find((entry) => entry.id === source)?.status.type !== 'ops_v1') return true;
  const doc = docs.doc(`status:${source}`) as StatusDoc | null;
  const read = READ_CODES.has(code) ? (doc?.checked_at ?? null) : (doc?.status_at ?? null);
  return read !== null && read > at;
}

/** The verdict of `run` on `item` under `verify`; `observed`: whether Home read the item's condition after the run ended. */
export function runVerdict(
  run: Pick<LedgerRow, 'state' | 'baseline'>,
  item: Pick<Item, 'active' | 'evidence'>,
  verify: VerifySpec,
  observed: boolean,
): RunVerdict {
  if (run.state === 'failed' || run.state === 'refused' || run.state === 'lost') return 'run_failed';
  if (run.state !== 'succeeded' || !observed) return 'pending';
  if (!item.active) return 'passed';
  if (verify.expect !== 'decreased' || verify.metric === null) return 'failed';
  // Own properties only: a metric's name is a Code, and `constructor` is one.
  const metric = verify.metric;
  const before = Object.hasOwn(run.baseline, metric) ? run.baseline[metric] : undefined;
  const now = Object.hasOwn(item.evidence.metrics, metric) ? item.evidence.metrics[metric] : undefined;
  return before !== undefined && now !== undefined && now < before ? 'passed' : 'failed';
}
