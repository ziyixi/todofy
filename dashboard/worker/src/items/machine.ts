/**
 * The incident inbox's state machine, the diagram of docs/design.md §11 edge for edge: an item changes state only by
 * an event of EDGES, from that edge's state, by that edge's actor. Anything else is refused with a code and changes
 * nothing. Moving to needs_owner takes a complete fix plan: never only a report. The agent works through `/ops`; the
 * owner through the assistant's `/ops-owner` or Home's pages; Home itself (actor `system`, never a connection) opens a
 * closed or harmless item again when its condition changes, returns a shelved item when the shelving ends (or its
 * condition turns critical) and closes an item whose condition recovered and stayed away (project.ts: nobody has to
 * close a problem that went away by itself). Pure: `decide` answers the changes and the store writes them (store.ts).
 * The bounds come from the ops policy (`context`): without one, a harmless verdict, a shelving and an approval are
 * refused (`policy_unavailable`); while it is a draft an approval is decided only on Home's self-test items
 * (`policy_draft`).
 */
import {
  checkNote,
  checkPlan,
  isCode,
  isSelftest,
  type Approval,
  type FixPlan,
  type InboxPolicy,
  type Item,
  type ItemState,
  type OwnerNote,
  type PlanOption,
  type Via,
} from './schema.ts';

export type Actor = 'agent' | 'owner' | 'system';

/** An event's payload as a caller sends it; `decide` checks it. */
export type ItemEvent =
  | { readonly kind: 'start' }
  | { readonly kind: 'fixed' }
  | { readonly kind: 'harmless'; readonly reason: string }
  | { readonly kind: 'escalate'; readonly plan: unknown }
  | { readonly kind: 'verified' }
  | { readonly kind: 'verify_failed' }
  | { readonly kind: 'approve'; readonly plan_id: string; readonly fingerprint: string }
  | { readonly kind: 'fix_merged'; readonly commit?: string; readonly pull_request?: number }
  | { readonly kind: 'fix_failed'; readonly plan: unknown }
  | { readonly kind: 'auto_approve' }
  | {
      readonly kind: 'fix_explained';
      readonly reason: string;
      readonly until: number;
      readonly pull_request?: number;
    }
  | { readonly kind: 'owner_done' }
  | { readonly kind: 'reject'; readonly note?: string }
  | { readonly kind: 'shelve'; readonly until: number }
  | { readonly kind: 'close'; readonly reason: string }
  /** `risen`: the shelved condition became critical, or another job failed, which ends the shelving before its time. */
  | { readonly kind: 'unshelve'; readonly risen?: true }
  // `joined`: another job failed than those the item's plan was about (project.ts jobJoined), so the plan goes too.
  | { readonly kind: 'reopen'; readonly joined?: boolean }
  | { readonly kind: 'recovered' };
export type EventKind = ItemEvent['kind'];

export interface Edge {
  readonly event: EventKind;
  readonly from: ItemState;
  readonly to: ItemState;
  readonly actor: Actor;
}

/** Every edge of the diagram, and nothing else. */
export const EDGES: readonly Edge[] = [
  { event: 'start', from: 'new', to: 'in_progress', actor: 'agent' },
  { event: 'fixed', from: 'in_progress', to: 'fixed_pending_verify', actor: 'agent' },
  // With a reason, the cited harmless rule's validity and the signature it was judged on (a change opens the item again).
  { event: 'harmless', from: 'in_progress', to: 'harmless', actor: 'agent' },
  { event: 'escalate', from: 'in_progress', to: 'needs_owner', actor: 'agent' },
  // Only once Home saw the condition recover; a failed verification voids the approval used (one approval, one run).
  { event: 'verified', from: 'fixed_pending_verify', to: 'closed', actor: 'agent' },
  { event: 'verify_failed', from: 'fixed_pending_verify', to: 'in_progress', actor: 'agent' },
  // The approved option decides: a runtime operation runs and the agent verifies it, a code change waits for the fix run.
  { event: 'approve', from: 'needs_owner', to: 'in_progress', actor: 'owner' },
  { event: 'approve', from: 'needs_owner', to: 'approved_pending_fix', actor: 'owner' },
  // Home approves the agent's code change itself when the policy says so (../guardrails/gate-round.ts autoApprove).
  { event: 'auto_approve', from: 'needs_owner', to: 'approved_pending_fix', actor: 'system' },
  { event: 'fix_merged', from: 'approved_pending_fix', to: 'fixed_pending_verify', actor: 'agent' },
  // A fix run that cannot pass CI writes its new diagnosis back; the old approval is void.
  { event: 'fix_failed', from: 'approved_pending_fix', to: 'needs_owner', actor: 'agent' },
  // A fix run that finds no change of its own is needed (work in progress causes it, a project thread takes it, it went
  // away, or it is intended) sets the item aside until its time; a condition still present then opens it again.
  { event: 'fix_explained', from: 'approved_pending_fix', to: 'harmless', actor: 'agent' },
  // The same for an item that waits for the owner because Home may not approve its change itself (a guarded path, an
  // owner-only rule): a fix run that only explains it holds an explanation lock (../guardrails/gate-round.ts fixList).
  { event: 'fix_explained', from: 'needs_owner', to: 'harmless', actor: 'agent' },
  { event: 'owner_done', from: 'needs_owner', to: 'fixed_pending_verify', actor: 'owner' },
  // The agent tries another plan or drives the item to closed; the owner's note guides it.
  { event: 'reject', from: 'needs_owner', to: 'in_progress', actor: 'owner' },
  { event: 'shelve', from: 'needs_owner', to: 'shelved', actor: 'owner' },
  { event: 'close', from: 'needs_owner', to: 'closed', actor: 'owner' },
  { event: 'unshelve', from: 'shelved', to: 'needs_owner', actor: 'system' },
  { event: 'reopen', from: 'closed', to: 'new', actor: 'system' },
  { event: 'reopen', from: 'harmless', to: 'new', actor: 'system' },
  // A condition that recovered and stayed away closes its item, whoever held it: its return opens the item again.
  { event: 'recovered', from: 'new', to: 'closed', actor: 'system' },
  { event: 'recovered', from: 'in_progress', to: 'closed', actor: 'system' },
  { event: 'recovered', from: 'needs_owner', to: 'closed', actor: 'system' },
  { event: 'recovered', from: 'fixed_pending_verify', to: 'closed', actor: 'system' },
  // Its approval then goes unused: a fix for a problem that is gone would take the place of one that is not.
  { event: 'recovered', from: 'approved_pending_fix', to: 'closed', actor: 'system' },
];

/** Why a fix run found no change of its own is needed (`fix_explained`). */
export const EXPLAINED_REASONS = ['dev_change', 'handed_off', 'transient', 'expected'] as const;
export type ExplainedReason = (typeof EXPLAINED_REASONS)[number];

/** The reason Home writes when it closes an item whose condition recovered (`recovered`). */
export const RECOVERED_REASON = 'recovered';
/** The events EDGES knows; any other kind is `invalid_input`. */
export const EVENT_KINDS: readonly EventKind[] = Array.from(new Set(EDGES.map((edge) => edge.event)));

/** Why an event changed nothing (`item_not_found`, `item_changed` and `invalid_input` for a reference come from the store). */
export type Refusal =
  | 'invalid_transition'
  | 'actor_not_allowed'
  | 'invalid_input'
  | 'plan_incomplete'
  | 'plan_not_found'
  | 'plan_changed'
  | 'not_approvable'
  | 'target_mismatch'
  | 'op_not_allowed'
  | 'condition_present'
  | 'rule_mismatch'
  | 'policy_unavailable'
  | 'policy_draft';

/** The fields an event sets; every other field keeps its value. */
export interface ItemChanges {
  readonly state: ItemState;
  readonly state_at: number;
  readonly opened_at?: number;
  readonly plan?: FixPlan | null;
  readonly approved?: Approval | null;
  readonly harmless_until?: number | null;
  readonly shelved_until?: number | null;
  readonly reason?: string | null;
  readonly owner_note?: OwnerNote;
}

export type Decision =
  { readonly ok: true; readonly changes: ItemChanges } | { readonly ok: false; readonly code: Refusal };

/**
 * What an event is judged by besides the item: the ops policy's bounds (null without a valid one), the rule it cites,
 * for a harmless verdict the codes of the open items of the item's own source (none when not given), and for a fix
 * plan the runtime operations it may recommend (`<app>:<op>`, the guardrails' from the rule that applies to the item:
 * ../guardrails/rules.ts). Without that list a runtime operation must act on the item's own app.
 */
export interface DecideContext {
  readonly policy: InboxPolicy | null;
  readonly rule_id?: string;
  readonly open_codes?: ReadonlySet<string>;
  readonly runtime_ops?: ReadonlySet<string>;
}

const NO_CODES: ReadonlySet<string> = new Set();

/** Who writes through a connection: the agent on `/ops`, the owner on `/ops-owner` and Home's pages. */
export function actorOf(via: Via): Actor {
  return via === 'ops' ? 'agent' : 'owner';
}

const refuse = (code: Refusal): Decision => ({ ok: false, code });

/**
 * Why a plan's runtime operations may not be recommended, or null: without `allowed` each must act on `app`; with it
 * each must be one of its `<app>:<op>`: `target_mismatch` for a target that is neither `app` nor one an allowed
 * operation acts on, `op_not_allowed` otherwise.
 */
function runtimeRefusal(
  options: readonly PlanOption[],
  app: string,
  allowed: ReadonlySet<string> | undefined,
): Refusal | null {
  for (const option of options) {
    if (option.type !== 'runtime_op') continue;
    if (allowed === undefined) {
      if (option.target !== app) return 'target_mismatch';
      continue;
    }
    if (allowed.has(`${option.target}:${option.op}`)) continue;
    const known = option.target === app || [...allowed].some((key) => key.startsWith(`${option.target}:`));
    return known ? 'op_not_allowed' : 'target_mismatch';
  }
  return null;
}

/** The edge `actor`'s event of `kind` takes from the item's state, or why there is none. */
function edgeOf(item: Item, kind: EventKind, actor: Actor): Edge | Refusal {
  if (!EVENT_KINDS.includes(kind)) return 'invalid_input';
  const edges = EDGES.filter((edge) => edge.event === kind);
  if (!edges.some((edge) => edge.actor === actor)) return 'actor_not_allowed';
  return edges.find((entry) => entry.from === item.state) ?? 'invalid_transition';
}

/** The state an edge moves the item to, and when. */
interface Moved {
  readonly state: ItemState;
  readonly state_at: number;
}

/** The events about the item's plan and its fix. */
type PlanEvent = Extract<
  ItemEvent,
  { readonly kind: 'escalate' | 'fix_failed' | 'auto_approve' | 'approve' | 'reject' | 'fix_merged' | 'fix_explained' }
>;

function invalidPullRequest(pullRequest: number | undefined): boolean {
  return pullRequest !== undefined && !(Number.isSafeInteger(pullRequest) && pullRequest > 0);
}

/** An end the policy allows: after `now` and at most its shelving maximum later. */
function validUntil(until: number, now: number, policy: InboxPolicy): boolean {
  return Number.isSafeInteger(until) && until > now && until <= now + policy.shelve_max_ms;
}

/** The changes `event` by `actor` makes to `item` at `now` under `context`, or why it makes none. */
export function decide(item: Item, event: ItemEvent, actor: Actor, now: number, context: DecideContext): Decision {
  const edge = edgeOf(item, event.kind, actor);
  if (typeof edge === 'string') return refuse(edge);
  const base: Moved = { state: edge.to, state_at: now };
  switch (event.kind) {
    case 'start':
    case 'fixed':
    case 'owner_done':
      return { ok: true, changes: base };
    case 'verified':
      // A closed item whose condition persists would stay closed until its signature changed (project.ts).
      return item.active ? refuse('condition_present') : { ok: true, changes: base };
    case 'verify_failed':
      return { ok: true, changes: { ...base, approved: null } };
    case 'harmless':
      return harmless(item, event.reason, base, context);
    case 'close':
      if (!isCode(event.reason)) return refuse('invalid_input');
      return { ok: true, changes: { ...base, reason: event.reason } };
    case 'shelve':
      if (context.policy === null) return refuse('policy_unavailable');
      if (!validUntil(event.until, now, context.policy)) return refuse('invalid_input');
      return { ok: true, changes: { ...base, shelved_until: event.until } };
    case 'unshelve':
      return unshelve(item, event.risen === true, base);
    case 'reopen':
      return {
        ok: true,
        changes: {
          ...base,
          opened_at: now,
          approved: null,
          harmless_until: null,
          shelved_until: null,
          reason: null,
          ...(event.joined === true ? { plan: null } : {}),
        },
      };
    case 'recovered':
      // The plan and any approval stay on the closed item as a record, as after `verified`.
      return item.active ? refuse('condition_present') : { ok: true, changes: { ...base, reason: RECOVERED_REASON } };
    default:
      return planChanges(item, event, base, context);
  }
}

/** A shelving's end: at its time, or before it when the condition outgrew it (`risen`). */
function unshelve(item: Item, risen: boolean, base: Moved): Decision {
  if (!risen && item.shelved_until !== null && item.shelved_until > base.state_at) return refuse('invalid_transition');
  return { ok: true, changes: { ...base, shelved_until: null } };
}

/** A harmless verdict: it holds as long as the cited rule says, and only the harmless rule that applies gives one. */
function harmless(item: Item, reason: string, base: Moved, context: DecideContext): Decision {
  if (!isCode(reason)) return refuse('invalid_input');
  if (context.policy === null) return refuse('policy_unavailable');
  const validity = context.policy.harmlessMs(context.rule_id, item, context.open_codes ?? NO_CODES);
  if (validity === null) return refuse('rule_mismatch');
  return { ok: true, changes: { ...base, reason, harmless_until: base.state_at + validity } };
}

/** The changes of an event about the item's plan or its fix (`base.state_at` is now). */
function planChanges(item: Item, event: PlanEvent, base: Moved, context: DecideContext): Decision {
  switch (event.kind) {
    case 'escalate':
    case 'fix_failed': {
      const plan = checkPlan(event.plan);
      if (plan === null) return refuse('plan_incomplete');
      // A runtime operation acts on the item's own app, or on the app the item's rule names for it; never on one the agent names.
      const refusal = runtimeRefusal([plan.recommendation, ...plan.alternatives], item.app, context.runtime_ops);
      if (refusal !== null) return refuse(refusal);
      return { ok: true, changes: { ...base, plan, approved: null } };
    }
    case 'auto_approve':
      return autoApprove(item, base, context);
    case 'approve':
      return approve(item, event, base.state_at, context);
    case 'reject': {
      if (event.note === undefined) return { ok: true, changes: { ...base, approved: null } };
      const note = checkNote(event.note, base.state_at);
      return note === null
        ? refuse('invalid_input')
        : { ok: true, changes: { ...base, approved: null, owner_note: note } };
    }
    case 'fix_merged':
      return invalidPullRequest(event.pull_request) ? refuse('invalid_input') : { ok: true, changes: base };
    case 'fix_explained':
      if (context.policy === null) return refuse('policy_unavailable');
      if (!(EXPLAINED_REASONS as readonly string[]).includes(event.reason)) return refuse('invalid_input');
      if (!validUntil(event.until, base.state_at, context.policy) || invalidPullRequest(event.pull_request))
        return refuse('invalid_input');
      return { ok: true, changes: { ...base, reason: event.reason, harmless_until: event.until } };
  }
}

/** Home's approval by the policy: only the recommendation, and only a code change (it never picks or runs anything else). */
function autoApprove(item: Item, base: Moved, context: DecideContext): Decision {
  if (context.policy === null) return refuse('policy_unavailable');
  if (context.policy.status === 'draft') return refuse('policy_draft');
  const option = item.plan?.recommendation;
  if (option === undefined) return refuse('plan_not_found');
  if (option.type !== 'code_change') return refuse('not_approvable');
  const approved: Approval = {
    plan_id: option.plan_id,
    version: option.version,
    fingerprint: option.fingerprint,
    type: option.type,
    at: base.state_at,
    by: 'policy',
  };
  return { ok: true, changes: { ...base, approved } };
}

/** The owner's approval of one of the plan's options, as it stands (its fingerprint). */
function approve(
  item: Item,
  event: Extract<ItemEvent, { readonly kind: 'approve' }>,
  now: number,
  context: DecideContext,
): Decision {
  if (context.policy === null) return refuse('policy_unavailable');
  // A draft policy is for trying the flow end to end: only Home's synthetic self-test items take an approval.
  if (context.policy.status === 'draft' && !isSelftest(item)) return refuse('policy_draft');
  const option =
    item.plan === null
      ? undefined
      : [item.plan.recommendation, ...item.plan.alternatives].find((entry) => entry.plan_id === event.plan_id);
  if (option === undefined) return refuse('plan_not_found');
  if (option.fingerprint !== event.fingerprint) return refuse('plan_changed');
  if (option.type === 'owner_only') return refuse('not_approvable');
  const to: ItemState = option.type === 'runtime_op' ? 'in_progress' : 'approved_pending_fix';
  const approved: Approval = {
    plan_id: option.plan_id,
    version: option.version,
    fingerprint: option.fingerprint,
    type: option.type,
    at: now,
  };
  return { ok: true, changes: { state: to, state_at: now, approved } };
}
