/**
 * Synthetic inbox values for the items tests (src/items/): an item in any state, plan options and complete plans, and the
 * ops policy's bounds (values of their own, never the private policy's).
 */
import {
  itemId,
  NO_EVIDENCE,
  type FixPlan,
  type InboxPolicy,
  type Item,
  type PlanOption,
  type PlanType,
} from '../src/items/schema.ts';

export const NOW = Date.parse('2026-11-28T12:00:00Z');
export const DAY = 86_400_000;

/** The synthetic harmless rule: Mail Hero's codes, 11 days. */
export const HARMLESS_RULE = 'R-mail-hero-42';
export const HARMLESS_DAYS = 11;

/** Synthetic policy bounds: items kept 190 days, audit rows 210, a 9-day attempt window, shelving up to 6 days. */
export function bounds(overrides: Partial<InboxPolicy> = {}): InboxPolicy {
  return {
    status: 'approved',
    closed_item_ms: 190 * DAY,
    audit_ms: 210 * DAY,
    attempt_window_ms: 9 * DAY,
    shelve_max_ms: 6 * DAY,
    harmlessMs: (ruleId, target) =>
      ruleId === HARMLESS_RULE && target.app === 'mail-hero' ? HARMLESS_DAYS * DAY : null,
    openAfter: () => 0,
    sighting_window_ms: 0,
    ...overrides,
  };
}

export const text = (value: string) => ({ text: value, agent_authored: true as const });

/** An option of `type` with id `p-<n>` and a fingerprint of 16 hex digits from `n`. */
export function option(type: PlanType, n: number, overrides: Partial<PlanOption> = {}): PlanOption {
  return {
    type,
    op: type === 'runtime_op' ? 'backup_now' : '',
    target: 'mail-hero',
    params: type === 'runtime_op' ? { hours: 2, mode: 'pause', force: false } : {},
    scope: type === 'code_change' ? ['synthetic/app/step.ts', 'synthetic/app/step.test.ts'] : [],
    summary: text(
      type === 'owner_only' ? 'Reconnect the synthetic provider in its console.' : 'Run the synthetic fix.',
    ),
    plan_id: `p-${String(n)}`,
    version: 1,
    fingerprint: n.toString(16).padStart(16, '0'),
    ...overrides,
  };
}

/** A complete plan: a runtime operation, with a code change and an owner-only step as alternatives. */
export function plan(overrides: Partial<FixPlan> = {}): FixPlan {
  return {
    conclusion: text('合成：备份超过三天没有完成，恢复点变旧。'),
    root_cause: text(
      'Synthetic: the last three jobs failed at the upload step.\nEvidence: backup_failed since the first failure.',
    ),
    recommendation: option('runtime_op', 1),
    alternatives: [option('code_change', 2), option('owner_only', 3)],
    consequence: text('Without a fix the newest restore point keeps ageing.'),
    ...overrides,
  };
}

export function item(overrides: Partial<Item> = {}): Item {
  const number = overrides.number ?? 1;
  return {
    number,
    id: itemId(number),
    app: 'mail-hero',
    code: 'backup_stale',
    object: '',
    severity: 'critical',
    state: 'new',
    etag: 'i1-a',
    signature: '["critical",null,[],null]',
    active: true,
    first_seen: NOW - DAY,
    opened_at: NOW - DAY,
    critical_at: null,
    last_seen: NOW,
    state_at: NOW - DAY,
    attempts: [],
    harmless_until: null,
    shelved_until: null,
    reason: null,
    evidence: NO_EVIDENCE,
    plan: null,
    approved: null,
    owner_note: null,
    expects: [],
    linked_to: null,
    linked_until: null,
    ...overrides,
  };
}
