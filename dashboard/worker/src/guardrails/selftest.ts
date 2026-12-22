/**
 * Home's self-test item (docs/design.md §16): one synthetic item of Home's own source (`dashboard`, code `ops_selftest`:
 * items/schema.ts isSelftest), so that the connections' tests reach every write path of the guardrails while the policy
 * is a draft and the agent read-only, without touching anything real. Only it is writable then: the agent's writes on
 * it pass at the agent mode `read_only` (not `off`), the owner's at the command switch `read_only` (not `off`), and the
 * inbox decides an approval under a draft policy only on it (items/machine.ts `policy_draft`).
 *
 * - `ops_selftest` (gate.ts selftest) creates it, or resets the one there is to `new` with a new etag, its runs gone
 *   from the ledger and its lock released; its metric SELFTEST_METRIC names the scenario, and the synthetic rules
 *   (SELFTEST_RULES, one per scenario, conditioned on that metric) cover only it: a T1 run, a T2 proposal, a harmless
 *   verdict, or a plan for the owner.
 * - Its operations (SELFTEST_OPS, Home's) do nothing: the operation queue ends their runs `succeeded` at its next Alarm
 *   without a call (../op-queue.ts); none is a change in effect.
 * - Its condition is Home's own and absent from every digest, so it recovers at Home's next tick (state.ts
 *   attentionResolved for `dashboard`), after which a run's verification passes.
 * - It is never pruned or evicted (items/store.ts), and the brief, the overview and the item list leave it out of
 *   every count; the brief names it only (ops-calls.ts).
 *
 * The rules and operations join the loaded policy and the guardrails' registry in memory only (withSelftest,
 * withSelftestOps): the compiled policy and its hash are unchanged, and no app sees them.
 */
import { SELFTEST_CODE, type Item } from '../items/schema.ts';
import type { OpsPolicy, PolicyOp, PolicyRule, PolicyState } from '../ops-policy.ts';
import type { OperationDef, RegistryDef } from '../registry-types.ts';
import { HOME_APP, HOME_SOURCE } from './rules.ts';

/** The scenarios a reset may ask for, in the order of their metric's value (1 to 4). */
export const SELFTEST_SCENARIOS = ['t1_op', 't2_proposal', 'harmless', 'needs_owner'] as const;
export type SelftestScenario = (typeof SELFTEST_SCENARIOS)[number];
/** The item's metric that selects its rule: the scenario's position, from 1. */
export const SELFTEST_METRIC = 'selftest_case';
/** Home's synthetic operations: a T1 run and a T2 change, both doing nothing. */
export const SELFTEST_RUN = 'selftest_run';
export const SELFTEST_CHANGE = 'selftest_change';
/** The automatic runs of the synthetic T1 operation a day: the one cap they take (none of the policy's counts them). */
const SELFTEST_RUNS_PER_DAY = 24;
/** The synthetic rules' attempts per item (within the policy's own bound). */
const SELFTEST_ATTEMPTS = 8;

const synthetic = (op: string, tier: 'T1' | 'T2'): PolicyOp => ({
  app: HOME_APP,
  op,
  tier,
  undo: 'idempotent',
  until_max_hours: null,
  agent_per_day: tier === 'T1' ? SELFTEST_RUNS_PER_DAY : 0,
  effects: [],
  expected_signals: [],
  planned: false,
});

export const SELFTEST_OPS: readonly PolicyOp[] = [synthetic(SELFTEST_RUN, 'T1'), synthetic(SELFTEST_CHANGE, 'T2')];

const rule = (n: number, disposition: PolicyRule['disposition']): PolicyRule => ({
  id: `R-selftest-${String(n)}`,
  app: HOME_APP,
  source: HOME_SOURCE,
  security: false,
  signals: [SELFTEST_CODE],
  conditions: [{ metric: SELFTEST_METRIC, op: 'eq', value: n }],
  explained_by: [],
  explained_by_others: [],
  disposition,
});

const HINT = 'Synthetic: the self-test item only.';

export const SELFTEST_RULES: readonly PolicyRule[] = [
  rule(1, {
    kind: 't1_op',
    op: SELFTEST_RUN,
    op_app: null,
    hours: null,
    verify: { expect: 'cleared', metric: null },
    expected_signals: [],
    max_attempts: SELFTEST_ATTEMPTS,
    then: { plan: 'runtime_op', hint: HINT, ops: [SELFTEST_CHANGE] },
  }),
  rule(2, {
    kind: 't2_proposal',
    op: SELFTEST_CHANGE,
    op_app: null,
    hours: null,
    max_attempts: SELFTEST_ATTEMPTS,
    hint: HINT,
  }),
  rule(3, { kind: 'harmless', criteria: ['selftest'], validity_days: 1, handler: null }),
  rule(4, { kind: 'needs_owner', plan: 'code_change', hint: HINT, ops: [] }),
];

const definition = (op: PolicyOp): OperationDef => ({
  entry: HOME_APP,
  id: op.op,
  title: '自检',
  description: '自检事项的合成操作：什么也不做，下一次 Alarm 记为成功。',
  method: 'home',
  tier: op.tier,
  undo: op.undo,
  until_max_hours: null,
  effect_mode: null,
  target: null,
  per_utc_day: null,
  via: null,
  cost: { source_requests: 0, storage_requests: 0, model_microusd: 0 },
  expected_signals: [],
});

/** Whether `app`'s `op` is one of the synthetic operations. */
export function isSelftestOp(app: string, op: string): boolean {
  return app === HOME_APP && SELFTEST_OPS.some((entry) => entry.op === op);
}

/**
 * A valid policy with the synthetic operations, and the synthetic rules before its own (they cover only an item a reset
 * wrote, by its metric, so a rule of the policy's for the self-test code never shadows a scenario); a missing or invalid
 * one as it is.
 */
export function withSelftest(state: PolicyState): PolicyState {
  if (state.policy === null) return state;
  const policy: OpsPolicy = {
    ...state.policy,
    ops: [...state.policy.ops, ...SELFTEST_OPS],
    rules: [...SELFTEST_RULES, ...state.policy.rules],
  };
  return { status: state.status, policy };
}

/** The registry with the synthetic operations declared on Home's own entry, for the guardrails' lookups only. */
export function withSelftestOps(registry: RegistryDef): RegistryDef {
  return { ...registry, operations: [...registry.operations, ...SELFTEST_OPS.map(definition)] };
}

/** The evidence of a reset to `scenario`. */
export function selftestEvidence(scenario: SelftestScenario): Item['evidence'] {
  return { codes: [], metrics: { [SELFTEST_METRIC]: SELFTEST_SCENARIOS.indexOf(scenario) + 1 }, times: {}, ids: {} };
}

export function isSelftestScenario(value: unknown): value is SelftestScenario {
  return typeof value === 'string' && (SELFTEST_SCENARIOS as readonly string[]).includes(value);
}
