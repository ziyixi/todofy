/**
 * Whether an operation helped (docs/design.md §15), judged on the item's condition as Home read it after the run ended,
 * never right after the run: operations run from the Alarm (../op-queue.ts), and an item's condition changes only when
 * Home reads its source again. So a verdict waits for a tick after the run's end, and for an app's item (an ops_v1
 * entry) for a read of that app's status after it too: a successful one, or for a condition Home judges from the read
 * itself (READ_CODES: an unreachable app) any read.
 *
 * `passed`: the condition is gone; `failed`: it is still there; `run_failed`: the run failed, was refused or lost;
 * `pending`: not ended, or not read again since.
 */
import type { MetaDoc, StatusDoc } from '../docs.ts';
import type { Item } from '../items/schema.ts';
import type { RegistryDef } from '../registry-types.ts';
import type { LedgerRow } from './ledger.ts';
import type { DocStore } from './switches.ts';

export type RunVerdict = 'pending' | 'passed' | 'failed' | 'run_failed';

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

/** The verdict of `run` on `item`; `observed`: whether Home read the item's condition after the run ended. */
export function runVerdict(run: Pick<LedgerRow, 'state'>, item: Pick<Item, 'active'>, observed: boolean): RunVerdict {
  if (run.state === 'failed' || run.state === 'refused' || run.state === 'lost') return 'run_failed';
  if (run.state !== 'succeeded' || !observed) return 'pending';
  return item.active ? 'failed' : 'passed';
}
