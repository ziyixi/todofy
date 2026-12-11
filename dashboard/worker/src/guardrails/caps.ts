/**
 * The caps (docs/design.md §14, DESIGN 4.2 #5): how many operations the agent's round, an app's day and the day's T1
 * runs take, how often the agent runs one operation a day (its `agent_per_day`), and the owner's daily writes through
 * `/ops-owner` (a total and three classes within it). The day is the policy's cap day (windows.ts capDayStart). A
 * whitelisted T1 the owner runs by command counts towards the app's and the day's T1 caps too. Pure: the counts come
 * from the ledger (ledger.ts) and the request ids (idempotency.ts).
 */
import type { OpsPolicy, PolicyOp } from '../ops-policy.ts';
import type { DayCounts } from './ledger.ts';

/** A cap of the agent's that a run or a proposal would pass. */
export type AgentCap = 'ops_per_round' | 'ops_per_app_per_day' | 't1_per_day' | 'agent_per_day';

/** The class of an `/ops-owner` write for its caps: `exempt` (lowering a switch) counts towards none. */
export const OWNER_CLASSES = ['approve_t2', 'approve_code_fix', 'close_or_shelve', 'other', 'exempt'] as const;
export type OwnerClass = (typeof OWNER_CLASSES)[number];
export type OwnerCounts = Readonly<Record<OwnerClass, number>>;

/**
 * The cap the agent's `kind` of `op` would pass with `counts` so far, or null: a proposal counts only towards its
 * round's, a run towards every one.
 */
export function agentCapHit(
  policy: OpsPolicy,
  counts: DayCounts,
  op: PolicyOp,
  kind: 'run' | 'proposal',
): AgentCap | null {
  const caps = policy.policy.agent_caps;
  if (counts.round >= caps.ops_per_round) return 'ops_per_round';
  if (kind === 'proposal') return null;
  if (counts.app >= caps.ops_per_app_per_day) return 'ops_per_app_per_day';
  if (op.tier === 'T1' && counts.t1 >= caps.t1_per_day) return 't1_per_day';
  return counts.op >= op.agent_per_day ? 'agent_per_day' : null;
}

/** Whether the owner's command run of `op` would pass the app's or the day's T1 cap. */
export function commandCapHit(policy: OpsPolicy, counts: DayCounts, op: PolicyOp): boolean {
  const caps = policy.policy.agent_caps;
  return counts.app >= caps.ops_per_app_per_day || (op.tier === 'T1' && counts.t1 >= caps.t1_per_day);
}

/** Whether one more `/ops-owner` write of `kind` would pass the owner's total or its class's cap. */
export function ownerCapHit(policy: OpsPolicy, counts: OwnerCounts, kind: OwnerClass): boolean {
  if (kind === 'exempt') return false;
  const caps = policy.policy.owner_caps;
  const total = counts.approve_t2 + counts.approve_code_fix + counts.close_or_shelve + counts.other;
  if (total >= caps.total) return true;
  switch (kind) {
    case 'approve_t2':
      return counts.approve_t2 >= caps.approve_t2;
    case 'approve_code_fix':
      return counts.approve_code_fix >= caps.approve_code_fix;
    case 'close_or_shelve':
      return counts.close_or_shelve >= caps.close_or_shelve;
    case 'other':
      return false;
  }
}
