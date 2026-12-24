/**
 * The caps (docs/design.md §14): how many operations an app's day and the day's T1 runs take, how often Home runs one
 * operation by itself a day (its `agent_per_day`), and the owner's daily writes through `/ops-owner` (a total, and the
 * closes and shelves within it). The day is the policy's cap day (windows.ts capDayStart). A whitelisted T1 the owner
 * runs by command counts towards the app's and the day's T1 caps too. Pure: the counts come from the ledger (ledger.ts)
 * and the request ids (idempotency.ts).
 */
import type { OpsPolicy, PolicyOp } from '../ops-policy.ts';
import type { DayCounts } from './ledger.ts';

/** The class of an `/ops-owner` write for its caps: `exempt` (lowering a switch, a write on Home) counts towards none. */
export const OWNER_CLASSES = ['close_or_shelve', 'other', 'exempt'] as const;
export type OwnerClass = (typeof OWNER_CLASSES)[number];
export type OwnerCounts = Readonly<Record<OwnerClass, number>>;

/** Whether a run of `op` would pass the app's or the day's T1 cap. */
export function capHit(policy: OpsPolicy, counts: DayCounts, op: PolicyOp): boolean {
  const caps = policy.policy.agent_caps;
  return counts.app >= caps.ops_per_app_per_day || (op.tier === 'T1' && counts.t1 >= caps.t1_per_day);
}

/** Whether Home's own run of `op` would pass one of them, or the operation's own number a day. */
export function agentCapHit(policy: OpsPolicy, counts: DayCounts, op: PolicyOp): boolean {
  return capHit(policy, counts, op) || counts.op >= op.agent_per_day;
}

/** Whether one more `/ops-owner` write of `kind` would pass the owner's total or its class's cap. */
export function ownerCapHit(policy: OpsPolicy, counts: OwnerCounts, kind: OwnerClass): boolean {
  if (kind === 'exempt') return false;
  const caps = policy.policy.owner_caps;
  if (counts.close_or_shelve + counts.other >= caps.total) return true;
  return kind === 'close_or_shelve' && counts.close_or_shelve >= caps.close_or_shelve;
}
