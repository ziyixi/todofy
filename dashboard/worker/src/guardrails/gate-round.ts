/**
 * GuardRound (see gate-base.ts for the layers of Guardrails): `/ops`, the ops agent's round (ops_checkin, ops_run,
 * ops_item_update, ops_item_get), Home's own approval of code changes, and the fix runs' list and reports.
 */

import {
  GuardBase,
  type GuardCode,
  type Outcome,
  type ItemRef,
  type CheckinInput,
  type RunInput,
  type AgentEvent,
  type UpdateInput,
  type FixReportInput,
  type FixAssignment,
  type ItemSignal,
  type FixHandout,
  type ExplainAssignment,
  type AgentRunView,
  type AgentItemView,
  type AuditCall,
  type RunAsk,
  type RunDisposition,
  type RunTaken,
  type RunBounds,
  type UpdateAsk,
  type UpdateStep,
  type FixFailure,
  refused,
  options,
  securityClass,
  approvalHomeOnly,
} from './gate-base.ts';
import type { AuditRef } from '../items/audit.ts';
import { decide, EXPLAINED_REASONS, type ItemEvent } from '../items/machine.ts';
import {
  conditionRecovered,
  fixOutlived,
  isCode,
  isId,
  isSelftest,
  parseItemId,
  SELFTEST_CODE,
  type FixPlan,
  type Item,
  type Via,
} from '../items/schema.ts';
import { reopenJoined } from '../items/project.ts';
import type { ItemOutcome } from '../items/store.ts';
import { ownerOnly, type OpsPolicy, type PolicyRule } from '../ops-policy.ts';
import { actionsFixScope, fixScopeOf, privateFixScope, scopeKnown, storedLayout } from '../repo-layout.ts';
import { DAY_MS, HOUR_MS, MINUTE_MS } from '../time.ts';
import { recentOutOfWindow } from './conditions.ts';
import { optionOf, sealPlan } from './fingerprint.ts';
import { issueFixGrants, verifyMergedCommitScope } from './fix-grant.ts';
import { EXPLAIN_LOCK, ROUND_EXPIRED, ROUND_RUNNING, ROUNDS_PER_SLOT, type FixLock } from './lease.ts';
import {
  attemptsAllowed,
  citesRule,
  HOME_SOURCE,
  isHomeOnly,
  lookupOp,
  opAppOf,
  OWNER_QUESTION,
  ruleOf,
  sourceOf,
  targetOf,
  type Offered,
} from './rules.ts';
import { parseSuggestions } from './suggestions.ts';
import { isSecret, newId, newSecret, sha256 } from './tokens.ts';
import { capDayStart, slotAt, slotsBetween } from './windows.ts';

/** The runs of an item the agent's view lists. */
export const ITEM_RUNS_MAX = 4;

/**
 * An approval's fix-run handouts that may end without a report before it is void and the item returns to the owner:
 * one to retry a run that died, then the owner decides (a run that merged and never reported must not take it in
 * every window).
 */
export const FIX_UNREPORTED_MAX = 2;

/**
 * At most this many items waiting for the owner go to one fix-run handout to be explained, each at most once per
 * EXPLAIN_EVERY_MS: an item the run could not explain stays the owner's until the next day's look.
 */
export const EXPLAIN_MAX = 8;
export const EXPLAIN_EVERY_MS = DAY_MS;
/** The brief's outlook of the fix runs names at most this many items (the brief lists at most 20 waiting). */
const OUTLOOK_MAX = 50;

/** An accepted operation's expected signals hold this long when it has no timed end. */
export const EXPECT_UNTIMED_MS = DAY_MS;

/** Whether a fix report's fields are well formed (its item id aside). */
function fixReportValid(input: FixReportInput): boolean {
  return (
    isId(input.lock_id) &&
    isSecret(input.token) &&
    typeof input.etag === 'string' &&
    ['merged', 'ci_failed', 'failed', 'explained'].includes(input.result) &&
    (input.commit === undefined || isId(input.commit)) &&
    (input.pull_request === undefined || (Number.isSafeInteger(input.pull_request) && input.pull_request > 0)) &&
    (input.result !== 'explained' ||
      (typeof input.reason === 'string' &&
        (EXPLAINED_REASONS as readonly string[]).includes(input.reason) &&
        typeof input.days === 'number' &&
        Number.isSafeInteger(input.days) &&
        input.days >= 1))
  );
}

/**
 * Whether a report's lock (its `approval`) does not fit its item: an explanation lock only explains an item that waits
 * for the owner, never one of the security class; a fix's lock only reports on its approved item.
 */
function lockMisused(approval: string | undefined, policy: OpsPolicy, item: Item, input: FixReportInput): boolean {
  const explaining = approval === EXPLAIN_LOCK;
  if (explaining !== (item.state === 'needs_owner')) return true;
  return explaining && (input.result !== 'explained' || securityClass(policy, item));
}

/**
 * Whether `item` changed state since its handout of `lock`. That, not its etag, is what a report must find unchanged: a
 * decision moves the state, while a tick whose signal's own count moved during the run only takes a new etag, which the
 * run cannot read (ops_fix_list skips a locked item).
 */
const movedSince = (lock: FixLock | null, item: Item): boolean => lock === null || item.state_at > lock.taken_at;

/** A T1 run's end: the rule's hours (else the operation's bound) within the bound, for an operation that expires. */
function runUntil(what: RunDisposition, op: Offered, now: number): number | null {
  const hours = what.hours ?? op.def.until_max_hours;
  return op.def.undo === 'expires' && hours !== null
    ? now + Math.min(hours, op.def.until_max_hours ?? hours) * HOUR_MS
    : null;
}

/** Whether a call's argument is an object at all: JSON-parsed arguments may be null or a scalar anywhere. */
export const isObject = (value: unknown): value is Record<string, unknown> =>
  typeof value === 'object' && value !== null;

export function itemRef(item: Item): ItemRef {
  return { id: item.id, etag: item.etag, state: item.state };
}

/** The item's signal as Home last looked, which a fix run judges by beside the plan's words. */
function signalOf({ app, code, opened_at, active, last_seen, evidence }: Item): ItemSignal {
  return { app, code, opened_at, active, last_seen, evidence };
}

/** Whether `rule`'s disposition runs or proposes `op`. */
function namesOp(rule: PolicyRule | null, op: string): boolean {
  const what = rule?.disposition;
  return (what?.kind === 't1_op' || what?.kind === 't2_proposal') && what.op === op;
}

/** The `<target>:<op>` keys of `plan`'s runtime options. */
function planOps(plan: FixPlan): Set<string> {
  return new Set(
    options(plan)
      .filter((option) => option.type === 'runtime_op')
      .map((option) => `${option.target}:${option.op}`),
  );
}

export abstract class GuardRound extends GuardBase {
  // ---- /ops: the round ------------------------------------------------------------------------------------

  /** ops_checkin: starts a round inside an ops-round window, or ends the caller's. */
  async checkin(
    via: Via,
    input: CheckinInput,
    now: number,
  ): Promise<Outcome<{ lease_id: string; token?: string; expires_at?: number }>> {
    if (via !== 'ops') return refused('connection_not_allowed');
    const action: unknown = isObject(input) ? input.action : undefined;
    if (action !== 'start' && action !== 'end') return refused('invalid_input');
    if (input.action === 'end') {
      // A round ends `ok` or with its own failure code, never as running or expired (Home's own states).
      if (
        !isId(input.lease_id) ||
        !isSecret(input.token) ||
        !isCode(input.outcome) ||
        input.outcome === ROUND_RUNNING ||
        input.outcome === ROUND_EXPIRED
      ) {
        return refused('invalid_input');
      }
      // What the round saw but may not change itself: kept for the next fix run, counted (never written) in the audit.
      const suggestions = parseSuggestions(input.suggestions);
      if (suggestions === null) return refused('invalid_input');
      const hash = await sha256(input.token);
      return this.storage.transactionSync(() => {
        const call: AuditCall = { ref: { via, lease_id: input.lease_id }, item: null, op: 'checkin_end', now };
        const held = this.leases.check(input.lease_id, hash, now);
        if (held !== 'ok') return this.refuse(call, held);
        this.leases.end(input.lease_id, input.outcome, now);
        this.suggestions.add(suggestions, now);
        const counted = suggestions.length > 0 ? { suggestions: suggestions.length } : {};
        this.audit(call, { outcome: input.outcome, ...counted }, 'ok');
        return { ok: true, lease_id: input.lease_id };
      });
    }
    const token = newSecret();
    const hash = await sha256(token);
    const leaseId = newId('l');
    return this.storage.transactionSync(() => {
      const call: AuditCall = { ref: { via, lease_id: leaseId }, item: null, op: 'checkin_start', now };
      const state = this.state();
      const policy = state.policy;
      if (policy === null) return this.refuse(call, 'agent_off');
      this.leases.expire(now);
      const slot = slotAt(policy.policy.windows.ops_round, policy.policy.time_zone, now);
      if (slot === null) {
        // A lone check-in outside the windows (a late or repeated scheduled run) is only refused and audited; a second
        // within the span opens the incident and lowers the agent mode when the policy's triggers name it.
        if (recentOutOfWindow(this.readRows, now) > 0) {
          this.switches.incident('out_of_window', now);
          this.switches.trigger('agent_mode', 'out_of_window', state, now);
        }
        return this.refuse(call, 'out_of_window');
      }
      if (this.switches.effective('agent_mode', state) === 'off') return this.refuse(call, 'agent_off');
      if (this.leases.holder(now) !== null) return this.refuse(call, 'lease_held');
      if (this.leases.checkIns(slot.at) >= ROUNDS_PER_SLOT) return this.refuse(call, 'slot_used');
      const round = this.leases.start(policy.policy, leaseId, hash, slot.at, now);
      this.audit(call, {}, 'ok');
      return { ok: true, lease_id: leaseId, token, expires_at: round.expires_at };
    });
  }

  /**
   * ops_run: the T1 operation of the item's `t1_op` rule (the item then waits for its verification), or the T2
   * proposal of its `t2_proposal` rule with the plan (the item then needs the owner).
   */
  async run(
    via: Via,
    input: RunInput,
    now: number,
  ): Promise<Outcome<{ item: ItemRef; run_id: string; kind: 'run' | 'proposal' }>> {
    if (via !== 'ops') return refused('connection_not_allowed');
    if (!isObject(input)) return refused('invalid_input');
    const number = parseItemId(input.item_id);
    if (
      number === null ||
      !isId(input.lease_id) ||
      !isSecret(input.token) ||
      !isId(input.rule_id) ||
      !isCode(input.op_id) ||
      typeof input.etag !== 'string'
    ) {
      return refused('invalid_input');
    }
    const hash = await sha256(input.token);
    const policy = this.validPolicy();
    // The audit names an operation of the catalog, or Home's own `op_unknown`: never a code only the caller chose.
    const audited = policy?.ops.some((entry) => entry.op === input.op_id) === true ? input.op_id : 'op_unknown';
    const before = this.inbox.get(number);
    const rule = policy === null || before === null ? null : ruleOf(policy, before, this.inbox.openCodes(before));
    const proposal = rule?.disposition.kind === 't2_proposal' && rule.disposition.op === input.op_id ? rule : null;
    const sealed =
      proposal === null || before === null || policy === null || input.plan === undefined
        ? null
        : await sealPlan(this.proposalDraft(policy, proposal, input.plan), before);
    const ask: RunAsk = { input, number, before, rule, sealed };
    return this.storage.transactionSync(() => {
      const call: AuditCall = {
        ref: { via, lease_id: input.lease_id, rule_id: input.rule_id },
        item: number,
        op: audited,
        now,
      };
      const denied = this.agentWrite(input, hash, now, before !== null && isSelftest(before));
      if (denied !== null) return this.refuse(call, denied);
      if (policy === null) return this.refuse(call, 'agent_off');
      const taken = this.runTaken(policy, ask, now);
      if (typeof taken === 'string') return this.refuse(call, taken);
      const bounds = this.runBounds(policy, ask, taken, now);
      if (typeof bounds === 'string') return this.refuse(call, bounds);
      const { item, rule, app, op } = taken;
      const { target, kind, until, allowed } = bounds;
      const runId = newId('op');
      this.ledger.record({
        run_id: runId,
        at: now,
        via,
        lease_id: input.lease_id,
        request_id: null,
        item: item.number,
        rule_id: rule.id,
        kind,
        app,
        op: input.op_id,
        tier: op.policy.tier,
        undo: op.def.undo,
        target,
        until,
        params: until === null ? {} : { until },
        undo_of: null,
        state: kind === 'run' ? 'queued' : 'proposed',
        baseline: item.evidence.metrics,
      });
      this.audit(call, { run_id: runId, ...(until === null ? {} : { until }) }, 'ok');
      this.inbox.recordAttempt(item.number, now);
      let current = item;
      if (current.state === 'new') {
        const started = this.inbox.step(current, { kind: 'start' }, call.ref, now);
        if (!started.ok) throw new Error('guard_inconsistent');
        current = started.item;
      }
      const event: ItemEvent = kind === 'run' ? { kind: 'fixed' } : { kind: 'escalate', plan: sealed };
      const moved = this.inbox.step(current, event, call.ref, now, { runtime_ops: allowed });
      // The checks above are the machine's own: a refusal here is a bug, and undoes the run's records too.
      if (!moved.ok) throw new Error('guard_inconsistent');
      if (kind === 'run') this.expect(moved.item, op, rule, { until: until ?? now + EXPECT_UNTIMED_MS, runId }, now);
      return { ok: true, item: itemRef(moved.item), run_id: runId, kind };
    });
  }

  private runTaken(policy: OpsPolicy, { input, number, before, rule }: RunAsk, now: number): GuardCode | RunTaken {
    if (!policy.ops.some((op) => op.op === input.op_id)) {
      this.forbidden('agent_mode', now);
      return 'op_unknown';
    }
    const item = this.inbox.get(number);
    if (item === null) return 'item_not_found';
    if (item.etag !== input.etag || before?.etag !== item.etag) return 'item_changed';
    if (!namesOp(rule, input.op_id) && policy.policy.home_only.ops.some((entry) => entry.op === input.op_id)) {
      this.forbidden('agent_mode', now);
      return 'home_only';
    }
    if (item.code === OWNER_QUESTION) return 'owner_question';
    if (rule === null || !citesRule(rule, input.rule_id)) return 'rule_mismatch';
    const what = rule.disposition;
    if ((what.kind !== 't1_op' && what.kind !== 't2_proposal') || what.op !== input.op_id) return 'rule_mismatch';
    const app = opAppOf(rule);
    const found = lookupOp(policy, this.registry, app, input.op_id);
    if (!found.ok) return found.code;
    if (what.kind === 't1_op' && isHomeOnly(policy, app, input.op_id)) {
      this.forbidden('agent_mode', now);
      return 'home_only';
    }
    return { item, rule, what, app, op: found.op };
  }

  private runBounds(policy: OpsPolicy, ask: RunAsk, taken: RunTaken, now: number): GuardCode | RunBounds {
    const { item, rule, what, app, op } = taken;
    const { input, sealed } = ask;
    if (item.state !== 'new' && item.state !== 'in_progress') return 'invalid_transition';
    const target = targetOf(op.def, item);
    if (target === undefined) return 'target_missing';
    const window = policy.policy.attempts.window_days * DAY_MS;
    if (this.ledger.attempts(item.number, rule.id, now - window) >= attemptsAllowed(policy, rule))
      return 'attempts_exhausted';
    const kind = what.kind === 't1_op' ? 'run' : 'proposal';
    if (this.capHit(policy, { item, op, leaseId: input.lease_id }, kind, now)) return 'cap_exhausted';
    if (
      kind === 'run' &&
      this.ledger.reversedAt(app, input.op_id, target, now - policy.policy.opposite_op_block_hours * HOUR_MS) !== null
    )
      return 'opposite_op';
    if (kind === 'proposal' && sealed === null) return 'plan_incomplete';
    if (kind === 'proposal' && sealed !== null && !this.planBounded(policy, sealed, rule)) return 'plan_out_of_bounds';
    const allowed = this.allowedOps(policy, item);
    if (kind === 'proposal') {
      const dry = decide({ ...item, state: 'in_progress' }, { kind: 'escalate', plan: sealed }, 'agent', now, {
        policy: this.inbox.policy(),
        runtime_ops: allowed,
      });
      if (!dry.ok) return dry.code;
    }
    const until = kind === 'run' ? runUntil(what, op, now) : null;
    if (this.shortensPause(op, target, until, now)) return 'pause_in_force';
    return { target, kind, until, allowed };
  }

  /** A proposal's draft: the agent's text, with the recommendation's operation, target and parameters the rule's (and no files). */
  private proposalDraft(policy: OpsPolicy, rule: PolicyRule, plan: unknown): unknown {
    const what = rule.disposition;
    if (what.kind !== 't2_proposal' || typeof plan !== 'object' || plan === null) return null;
    const draft = plan as Record<string, unknown>;
    const recommendation = draft.recommendation;
    if (typeof recommendation !== 'object' || recommendation === null) return null;
    const app = opAppOf(rule);
    const found = lookupOp(policy, this.registry, app, what.op);
    const bound = found.ok ? found.op.def.until_max_hours : null;
    const params = bound === null ? {} : { hours: Math.min(what.hours ?? bound, bound) };
    return {
      ...draft,
      recommendation: { ...recommendation, type: 'runtime_op', op: what.op, target: sourceOf(app), params, scope: [] },
    };
  }

  /** ops_item_update: one event of the inbox's machine by the agent, with the rule's checks. */
  async update(via: Via, input: UpdateInput, now: number): Promise<Outcome<{ item: ItemRef }>> {
    if (via !== 'ops') return refused('connection_not_allowed');
    if (!isObject(input)) return refused('invalid_input');
    const number = parseItemId(input.item_id);
    const event: AgentEvent | null = isObject(input.event) ? input.event : null;
    const kinds = ['start', 'fixed', 'harmless', 'escalate', 'verified', 'verify_failed'];
    if (
      number === null ||
      !isId(input.lease_id) ||
      !isSecret(input.token) ||
      typeof input.etag !== 'string' ||
      event === null ||
      !kinds.includes(event.kind) ||
      (input.rule_id !== undefined && !isId(input.rule_id))
    ) {
      return refused('invalid_input');
    }
    const hash = await sha256(input.token);
    const before = this.inbox.get(number);
    const sealed = event.kind === 'escalate' && before !== null ? await sealPlan(event.plan, before) : null;
    const ref: AuditRef = {
      via,
      lease_id: input.lease_id,
      ...(input.rule_id === undefined ? {} : { rule_id: input.rule_id }),
    };
    return this.storage.transactionSync(() => {
      const call: AuditCall = { ref, item: number, op: event.kind, now };
      const denied = this.agentWrite(input, hash, now, before !== null && isSelftest(before));
      if (denied !== null) return this.refuse(call, denied);
      const policy = this.validPolicy();
      if (policy === null) return this.refuse(call, 'agent_off');
      const item = this.inbox.get(number);
      if (item === null) return this.refuse(call, 'item_not_found');
      if (item.etag !== input.etag || before?.etag !== item.etag) return this.refuse(call, 'item_changed');
      const rule = ruleOf(policy, item, this.inbox.openCodes(item));
      const step = this.updateStep(policy, { input, event, item, rule, sealed }, now);
      if (typeof step === 'string') return this.refuse(call, step);
      const { machine, proposal } = step;
      const outcome = this.inbox.step(item, machine, ref, now, {
        runtime_ops: this.allowedOps(policy, item),
      });
      if (!outcome.ok) return refused(outcome.code);
      if (rule !== null && proposal !== null)
        this.recordProposal({ item, op: proposal, leaseId: input.lease_id }, rule, now);
      const after = machine.kind === 'escalate' ? this.autoApprove(policy, outcome.item, now) : outcome.item;
      return { ok: true, item: itemRef(after) };
    });
  }

  private updateStep(policy: OpsPolicy, ask: UpdateAsk, now: number): GuardCode | UpdateStep {
    const { input, event, item, rule } = ask;
    if (item.code === OWNER_QUESTION && event.kind === 'harmless') return 'owner_question';
    if (
      (input.rule_id !== undefined || event.kind === 'harmless' || event.kind === 'escalate') &&
      !citesRule(rule, input.rule_id)
    )
      return 'rule_mismatch';
    if (event.kind === 'fixed' && item.approved?.type !== 'runtime_op') return 'no_run';
    const last =
      item.state === 'fixed_pending_verify' && (event.kind === 'verified' || event.kind === 'verify_failed')
        ? this.ledger.runsOf(item.number, 1)[0]
        : undefined;
    if (last !== undefined && this.verdict(policy, last, item) === 'pending') return 'verify_pending';
    switch (event.kind) {
      case 'escalate':
        return this.escalation(policy, ask, now);
      case 'harmless':
        return { machine: { kind: 'harmless', reason: event.reason }, proposal: null };
      default:
        return { machine: { kind: event.kind }, proposal: null };
    }
  }

  private escalation(policy: OpsPolicy, { input, item, rule, sealed }: UpdateAsk, now: number): GuardCode | UpdateStep {
    if (sealed === null) return 'plan_incomplete';
    if (!this.planBounded(policy, sealed, rule)) return 'plan_out_of_bounds';
    const proposal = this.proposalOp(policy, rule, sealed);
    const denied =
      rule === null || proposal === null
        ? null
        : this.proposalDenied(policy, { item, op: proposal, leaseId: input.lease_id }, rule, now);
    if (denied !== null) return denied;
    return { machine: { kind: 'escalate', plan: sealed }, proposal };
  }

  // ---- Home's own approval of code changes -------------------------------------------------------------------

  /**
   * Home approves `item`'s code change itself when the policy's fix_run.auto_approve says so: the recommendation of its
   * plan, only a code change that touches no guarded path and names only code the repository has (repo-layout.ts
   * scopeKnown), on an item in needs_owner that is neither of the security class nor Home's self-test nor one its rule
   * leaves to the owner (ops-policy.ts ownerOnly: a fix run may still explain it) nor one a scheduled loop takes (its
   * rule names the loop, loopOf: a round that escalates it anyway leaves it to the owner), while the agent may act, and
   * at most the attempts' count of such approvals per item within their window (a fix that keeps failing comes back to
   * the owner). The fix runs then take it like an owner's approval: in their windows, within the day's merges and the
   * CI-failure limit, and only inside the plan's scope (private/ops/prompts/fix-run.md, whose gates CI enforces).
   * Returns the item as it is afterwards; the caller's transaction holds it.
   */
  private autoApprove(policy: OpsPolicy, item: Item, now: number): Item {
    if (!policy.policy.fix_run.auto_approve || item.state !== 'needs_owner' || item.plan === null) return item;
    const option = item.plan.recommendation;
    if (option.type !== 'code_change' || isSelftest(item) || securityClass(policy, item)) return item;
    if (approvalHomeOnly(policy, item, option)) return item;
    // A scope that names no code the repository has (an entry's id, say) is no change a fix run could land.
    const layout = storedLayout(this.docs.doc('repo_layout'));
    if (!scopeKnown(layout, option.scope, Object.values(this.fixRoots), now)) return item;
    if (this.switches.effective('agent_mode', this.state()) !== 'allow_t1') return item;
    const since = now - policy.policy.attempts.window_days * DAY_MS;
    if (this.autoApprovals(item.number, since) >= policy.policy.attempts.max_per_item_rule) return item;
    const rule = ruleOf(policy, item, this.inbox.openCodes(item));
    if (ownerOnly(rule) || (rule?.disposition.kind === 'harmless' && rule.disposition.handler !== null)) return item;
    const ref: AuditRef = { via: 'home', lease_id: newId('a'), ...(rule === null ? {} : { rule_id: rule.id }) };
    const outcome = this.inbox.systemStep(item, { kind: 'auto_approve' }, ref, now);
    return outcome.ok ? outcome.item : item;
  }

  /** Item `item`'s approvals by the policy at or after `since`. */
  private autoApprovals(item: number, since: number): number {
    return (
      this.readRows<{ n: number }>(
        "SELECT count(*) AS n FROM ops_audit WHERE item = ? AND op = 'auto_approve' AND result = 'ok' AND at >= ?",
        item,
        since,
      )[0]?.n ?? 0
    );
  }

  /** Every item in needs_owner that Home would approve itself now (autoApprove), approved; in the caller's transaction. */
  private autoApproveWaiting(policy: OpsPolicy, now: number): void {
    if (!policy.policy.fix_run.auto_approve) return;
    const rows = this.readRows<{ number: number }>(
      "SELECT number FROM ops_items WHERE state = 'needs_owner' ORDER BY state_at, number",
    );
    for (const row of rows) {
      const item = this.inbox.get(row.number);
      if (item !== null) this.autoApprove(policy, item, now);
    }
  }

  // ---- /ops: the fix runs ------------------------------------------------------------------------------------

  /**
   * ops_fix_list: inside a fix-run window, with the agent mode `allow_t1`, the approved code changes not locked, at
   * most the day's merges left (handoutsUsed), each locked for the policy's lock maximum. A run Home woke itself
   * (wake.ts) needs no window. An approval whose handouts
   * ended without a report FIX_UNREPORTED_MAX times is void instead: the item returns to the owner with its plan, so a
   * run that merges and never reports cannot take the same approval in every window. Never Home's self-test item: its
   * code change is synthetic (approved under its read-only exception), and it stays approved until its next reset. Nor
   * a fix whose condition went away (fixOutlived): Home closes that item, and the day's merges go to problems still there.
   * With them, the items waiting for the owner a run may only explain (explainable, explainLocks), and the rounds'
   * suggestions no run took yet (suggestions.ts), which the run passes to the owner's Claude project.
   */
  async fixList(via: Via, now: number): Promise<Outcome<FixHandout>> {
    if (via !== 'ops') return refused('connection_not_allowed');
    const policy = this.validPolicy();
    // The code changes Home approves itself join the queue first: those written before the policy said so, or while the
    // agent might not act (within autoApprove's count per item).
    if (policy !== null && this.fixRunsNow(policy, now))
      this.storage.transactionSync(() => {
        this.autoApproveWaiting(policy, now);
      });
    const waiting = policy === null ? [] : this.approvedFixes();
    const owners = policy === null ? [] : this.explainable(now);
    const secrets = await Promise.all(
      [...waiting, ...owners].map(async () => {
        const token = newSecret();
        return { token, hash: await sha256(token), lock_id: newId('f') };
      }),
    );
    const outcome = this.storage.transactionSync(() => {
      const call: AuditCall = {
        ref: { via, lease_id: secrets[0]?.lock_id ?? newId('f') },
        item: null,
        op: 'fix_list',
        now,
      };
      if (policy === null) return this.refuse(call, 'agent_off');
      const mode = this.switches.effective('agent_mode', this.state());
      if (mode !== 'allow_t1') return this.refuse(call, mode === 'off' ? 'agent_off' : 'agent_read_only');
      if (!this.fixRunsNow(policy, now)) return this.refuse(call, 'out_of_window');
      this.wake.seen(now);
      const locked = this.leases.locked(now);
      let left = policy.policy.fix_run.merges_per_day - this.handoutsUsed(capDayStart(policy.policy, now), now);
      const fixes: FixAssignment[] = [];
      for (const [index, number] of waiting.entries()) {
        const item = this.inbox.get(number);
        const secret = secrets[index];
        if (
          left <= 0 ||
          item === null ||
          secret === undefined ||
          locked.has(number) ||
          item.state !== 'approved_pending_fix' ||
          item.plan === null ||
          item.approved === null ||
          fixOutlived(item, securityClass(policy, item))
        )
          continue;
        const unreported = this.unreported(number, item.approved.at, now);
        if (unreported >= FIX_UNREPORTED_MAX) {
          // Void: back to the owner with the plan it had (its runtime operations were checked when it was written).
          const voidRef: AuditRef = { via, lease_id: newId('f') };
          const back = this.inbox.step(item, { kind: 'fix_failed', plan: item.plan }, voidRef, now, {
            runtime_ops: planOps(item.plan),
          });
          if (!back.ok) throw new Error('guard_inconsistent');
          this.audit({ ref: voidRef, item: number, op: 'fix_lock', now }, { count: unreported }, 'reports_missing');
          continue;
        }
        const approved = optionOf(item, item.approved.plan_id);
        if (approved === undefined) continue;
        const until = now + policy.policy.fix_run.item_lock_max_minutes * MINUTE_MS;
        this.leases.takeLock(number, secret, item.approved.fingerprint, now, until);
        this.audit({ ref: { via, lease_id: secret.lock_id }, item: number, op: 'fix_lock', now }, { until }, 'ok');
        fixes.push({
          item: itemRef(item),
          signal: signalOf(item),
          approved: {
            plan_id: approved.plan_id,
            version: approved.version,
            fingerprint: approved.fingerprint,
            summary: approved.summary,
            scope: approved.scope,
          },
          conclusion: item.plan.conclusion,
          root_cause: item.plan.root_cause,
          lock: { lock_id: secret.lock_id, token: secret.token, expires_at: until },
        });
        left--;
      }
      const explain = this.explainLocks(policy, owners, secrets.slice(waiting.length), now);
      // The rounds' suggestions go out once, with the first handout that can take them.
      const suggestions = this.suggestions.handOut(now);
      return { ok: true as const, fixes, explain, ...(suggestions.length > 0 ? { suggestions } : {}) };
    });
    if (!outcome.ok || this.fixGrantKey === undefined || outcome.fixes.length === 0) return outcome;
    const signed = await Promise.all(
      outcome.fixes.map(async (fix) => ({
        ...fix,
        ...(await issueFixGrants(this.fixGrantKey, {
          itemId: fix.item.id,
          planId: fix.approved.plan_id,
          fingerprint: fix.approved.fingerprint,
          scope: fix.approved.scope,
          now,
          lockExpiresAt: fix.lock.expires_at,
        })),
      })),
    );
    return { ...outcome, fixes: signed };
  }

  /** Whether a fix run may take work at `now`: in the policy's window, or because Home woke it (wake.ts). */
  private fixRunsNow(policy: OpsPolicy, now: number): boolean {
    const slot = slotAt(policy.policy.windows.fix_run, policy.policy.time_zone, now);
    return slot !== null || this.wake.open(now);
  }

  /** The approved code changes, oldest first; never Home's self-test item. */
  private approvedFixes(): number[] {
    return this.readRows<{ number: number }>(
      "SELECT number FROM ops_items WHERE state = 'approved_pending_fix' AND NOT (app = ? AND code = ?) ORDER BY state_at, number",
      HOME_SOURCE,
      SELFTEST_CODE,
    ).map((row) => row.number);
  }

  /**
   * The approved code changes ops_fix_list would hand to a run that called at `now`, whatever the window: what Home
   * wakes one for (wake.ts). None while the day's merges are used up; a run that holds an approval takes
   * the rest before it ends. Nor an item whose lock still holds, an explanation's too: the list would skip it. Null
   * while no run may start at all: the agent may not act, or another run works.
   */
  repairsWaiting(now: number): number | null {
    const policy = this.validPolicy();
    if (policy === null || this.switches.effective('agent_mode', this.state()) !== 'allow_t1') return null;
    if (this.leases.fixing(now)) return null;
    const locked = this.leases.locked(now);
    const left = policy.policy.fix_run.merges_per_day - this.handoutsUsed(capDayStart(policy.policy, now), now);
    const waiting = this.approvedFixes().filter((number) => {
      const item = this.inbox.get(number);
      return (
        !locked.has(number) && item !== null && item.plan !== null && !fixOutlived(item, securityClass(policy, item))
      );
    });
    return Math.max(0, Math.min(left, waiting.length));
  }

  /**
   * The items in needs_owner a fix run may look at to explain, oldest first: neither Home's self-test nor an owner's
   * question, their condition still present (the brief lists them), and not looked at within EXPLAIN_EVERY_MS. Whether
   * each is of the security class or locked is judged in the handout's transaction (explainLocks).
   */
  private explainable(now: number, limit = EXPLAIN_MAX * 2): number[] {
    return this.readRows<{ number: number }>(
      `SELECT i.number FROM ops_items i WHERE i.state = 'needs_owner' AND NOT (i.app = ? AND i.code = ?) AND i.code != ?
      AND NOT EXISTS (SELECT 1 FROM ops_audit a WHERE a.item = i.number AND a.op = 'explain_lock' AND a.result = 'ok' AND a.at > ?)
      ORDER BY i.state_at, i.number LIMIT ?`,
      HOME_SOURCE,
      SELFTEST_CODE,
      OWNER_QUESTION,
      now - EXPLAIN_EVERY_MS,
      limit,
    ).map((row) => row.number);
  }

  /**
   * The brief's outlook of the fix runs (items/brief.ts handlerOf), read only: when the next fix-run window opens (null
   * without a valid policy) and the items waiting for the owner its handout takes to look at, as explainLocks would
   * lock them (explainable, with a plan, not of the security class), at most OUTLOOK_MAX.
   */
  fixRunOutlook(now: number): { next_at: number | null; takes: number[] } {
    const policy = this.validPolicy();
    if (policy === null) return { next_at: null, takes: [] };
    const window = policy.policy.windows.fix_run;
    const next = slotsBetween(window, policy.policy.time_zone, now, now + 2 * DAY_MS)[0];
    const takes = this.explainable(now, OUTLOOK_MAX).filter((number) => {
      const item = this.inbox.get(number);
      return item !== null && item.plan !== null && !securityClass(policy, item);
    });
    return { next_at: next?.at ?? null, takes };
  }

  /**
   * Locks at most EXPLAIN_MAX of `numbers` (explainable) for a fix run to explain, with the policy's lock maximum; an
   * explanation takes none of the day's merges (handoutsUsed) and never voids an approval (it holds none). In the
   * caller's transaction.
   */
  private explainLocks(
    policy: OpsPolicy,
    numbers: readonly number[],
    secrets: readonly { token: string; hash: string; lock_id: string }[],
    now: number,
  ): ExplainAssignment[] {
    const locked = this.leases.locked(now);
    const out: ExplainAssignment[] = [];
    for (const [index, number] of numbers.entries()) {
      const item = this.inbox.get(number);
      const secret = secrets[index];
      if (
        out.length >= EXPLAIN_MAX ||
        item === null ||
        secret === undefined ||
        locked.has(number) ||
        item.state !== 'needs_owner' ||
        item.plan === null ||
        conditionRecovered(item) ||
        securityClass(policy, item)
      )
        continue;
      const until = now + policy.policy.fix_run.item_lock_max_minutes * MINUTE_MS;
      this.leases.takeLock(number, secret, EXPLAIN_LOCK, now, until);
      this.audit(
        { ref: { via: 'ops', lease_id: secret.lock_id }, item: number, op: 'explain_lock', now },
        { until },
        'ok',
      );
      out.push({
        item: itemRef(item),
        signal: signalOf(item),
        app: item.app,
        code: item.code,
        opened_at: item.opened_at,
        conclusion: item.plan.conclusion,
        root_cause: item.plan.root_cause,
        recommendation: item.plan.recommendation.summary,
        lock: { lock_id: secret.lock_id, token: secret.token, expires_at: until },
      });
    }
    return out;
  }

  /**
   * The fix-run handouts that take one of the day's merges at `now` (the cap day from `dayStart`): every one taken that
   * day but those that gave the item back to the owner (fix_failed), whether it reported or not (a merge may have landed
   * without its report), the merges reported that day by earlier ones, and earlier ones whose lock still holds.
   */
  private handoutsUsed(dayStart: number, now: number): number {
    return (
      this.readRows<{ n: number }>(
        `SELECT
        (SELECT count(*) FROM ops_audit l WHERE l.op = 'fix_lock' AND l.result = 'ok' AND l.at >= ? AND NOT EXISTS (SELECT 1 FROM ops_audit f
          WHERE f.item = l.item AND f.lease_id = l.lease_id AND f.op IN ('fix_failed','fix_explained') AND f.result = 'ok'))
      + (SELECT count(*) FROM ops_audit m WHERE m.op = 'fix_merged' AND m.result = 'ok' AND m.at >= ? AND NOT EXISTS (SELECT 1 FROM ops_audit l
          WHERE l.item = m.item AND l.lease_id = m.lease_id AND l.op = 'fix_lock' AND l.result = 'ok' AND l.at >= ?))
      + (SELECT count(*) FROM ops_fix_locks WHERE expires_at > ? AND taken_at < ? AND approval != ?) AS n`,
        dayStart,
        dayStart,
        dayStart,
        now,
        dayStart,
        EXPLAIN_LOCK,
      )[0]?.n ?? 0
    );
  }

  /** Item `item`'s handouts since its approval at `since` whose lock ended without any report. */
  private unreported(item: number, since: number, now: number): number {
    return (
      this.readRows<{ n: number }>(
        `SELECT count(*) AS n FROM ops_audit l WHERE l.item = ? AND l.op = 'fix_lock' AND l.result = 'ok' AND l.at >= ?
        AND NOT EXISTS (SELECT 1 FROM ops_audit r WHERE r.item = l.item AND r.lease_id = l.lease_id AND r.op IN ('fix_merged','ci_failed','fix_failed','fix_explained')
          AND r.result = 'ok')
        AND NOT EXISTS (SELECT 1 FROM ops_fix_locks k WHERE k.item = l.item AND k.lock_id = l.lease_id AND k.expires_at > ?)`,
        item,
        since,
        now,
      )[0]?.n ?? 0
    );
  }

  /**
   * ops_fix_report: with the lock of the item's last handout (lease.ts lastHandout: it holds, or it ended and no newer
   * one was taken) and the item still in the state it was handed out in, whatever the window or the agent mode: merged
   * (the item waits for its verification), a CI failure (at the policy's last one the item returns to the owner, the
   * approval void, with the new plan, or with the plan it had when none Home takes comes with it: `plan_kept`), or
   * failed with a new plan.
   */
  async fixReport(
    via: Via,
    input: FixReportInput,
    now: number,
  ): Promise<Outcome<{ item: ItemRef; ci_failures?: number; plan_kept?: true }>> {
    if (via !== 'ops') return refused('connection_not_allowed');
    if (!isObject(input)) return refused('invalid_input');
    const number = parseItemId(input.item_id);
    if (number === null || !fixReportValid(input)) return refused('invalid_input');
    const hash = await sha256(input.token);
    const before = this.inbox.get(number);
    const sealed = input.plan === undefined || before === null ? null : await sealPlan(input.plan, before);
    const outcome = this.storage.transactionSync(() => {
      const call: AuditCall = { ref: { via, lease_id: input.lock_id }, item: number, op: 'fix_report', now };
      const policy = this.validPolicy();
      const lock = this.leases.lock(number);
      if (!this.leases.lastHandout(number, input.lock_id, hash)) return this.refuse(call, 'lock_invalid');
      if (policy === null) return this.refuse(call, 'agent_off');
      const item = this.inbox.get(number);
      if (item === null) return this.refuse(call, 'item_not_found');
      if (lockMisused(lock?.approval, policy, item, input)) return this.refuse(call, 'lock_invalid');
      if (movedSince(lock, item) || (sealed !== null && before?.etag !== item.etag))
        return this.refuse(call, 'item_changed');
      this.wake.seen(now);
      if (input.result === 'merged' || input.result === 'explained') return this.fixEnded(call, input, item, lock);
      const failures = (lock?.ci_failures ?? 0) + (input.result === 'ci_failed' ? 1 : 0);
      if (input.result === 'ci_failed' && failures < policy.policy.fix_run.ci_failures_max) {
        this.leases.ciFailed(number);
        this.audit({ ...call, op: 'ci_failed' }, { count: failures }, 'ok');
        return { ok: true as const, item: itemRef(item), ci_failures: failures };
      }
      return this.fixFailed(call, policy, { input, item, sealed, failures });
    });
    if (outcome.ok && input.result === 'merged' && input.commit !== undefined && before !== null) {
      await this.auditMergedScope({ via, lockId: input.lock_id, number, commit: input.commit, before, now });
    }
    return outcome;
  }

  private async auditMergedScope(args: {
    readonly via: Via;
    readonly lockId: string;
    readonly number: number;
    readonly commit: string;
    readonly before: Item;
    readonly now: number;
  }): Promise<void> {
    if (this.mergedScopeEnv === undefined || args.before.approved === null) return;
    const approved = optionOf(args.before, args.before.approved.plan_id);
    const policy = this.validPolicy();
    if (approved === undefined || policy === null) return;
    const result = await verifyMergedCommitScope(
      this.mergedScopeEnv,
      args.commit,
      approved.scope,
      policy.policy.home_only.guarded_paths,
      this.scopeFetch,
    );
    if (result.status !== 'violation') return;
    this.audit(
      { ref: { via: args.via, lease_id: args.lockId }, item: args.number, op: 'fix_scope_violation', now: args.now },
      { out_of_scope: result.outOfScope, guarded: result.guarded },
      'violation',
    );
  }

  private fixEnded(
    call: AuditCall,
    input: FixReportInput,
    item: Item,
    lock: FixLock | null,
  ): Outcome<{ item: ItemRef }> {
    const pullRequest = input.pull_request === undefined ? {} : { pull_request: input.pull_request };
    const event: ItemEvent =
      input.result === 'merged'
        ? { kind: 'fix_merged', ...(input.commit === undefined ? {} : { commit: input.commit }), ...pullRequest }
        : {
            kind: 'fix_explained',
            reason: input.reason ?? '',
            until: call.now + (input.days ?? 0) * DAY_MS,
            ...pullRequest,
          };
    const moved = this.inbox.step(item, event, call.ref, call.now);
    if (!moved.ok) return refused(moved.code);
    this.leases.release(item.number);
    const explained = event.kind === 'fix_explained' && lock !== null;
    return {
      ok: true,
      item: itemRef(explained ? reopenJoined(this.inbox, moved.item, lock.taken_at, call.now) : moved.item),
    };
  }

  private fixFailed(
    call: AuditCall,
    policy: OpsPolicy,
    { input, item, sealed, failures }: FixFailure,
  ): Outcome<{ item: ItemRef; ci_failures?: number; plan_kept?: true }> {
    const { ref, now } = call;
    const capped = input.result === 'ci_failed';
    const { rule, proposal, unplanned } = this.newPlan(policy, item, sealed, input.lock_id, now);
    if (unplanned !== null && !capped) return this.refuse({ ...call, op: 'fix_failed' }, unplanned);
    let failed: ItemOutcome | null = null;
    if (sealed !== null && unplanned === null) {
      failed = this.inbox.step(item, { kind: 'fix_failed', plan: sealed }, ref, now, {
        runtime_ops: this.allowedOps(policy, item),
      });
      if (failed.ok && rule !== null && proposal !== null)
        this.recordProposal({ item, op: proposal, leaseId: input.lock_id }, rule, now);
    } else {
      this.audit({ ...call, op: 'fix_failed' }, {}, unplanned ?? 'plan_incomplete');
    }
    let kept = false;
    if (capped && failed?.ok !== true && item.plan !== null) {
      failed = this.inbox.step(item, { kind: 'fix_failed', plan: item.plan }, ref, now, {
        runtime_ops: planOps(item.plan),
      });
      kept = failed.ok;
    }
    if (failed === null) return refused(unplanned ?? 'plan_incomplete');
    if (!failed.ok) return refused(failed.code);
    this.leases.release(item.number);
    if (capped) this.audit({ ...call, op: 'ci_failed' }, { count: failures }, 'ok');
    return {
      ok: true,
      // A new plan is taken up at once, within autoApprove's count per item: its approval wakes the next run (wake.ts).
      item: itemRef(this.autoApprove(policy, failed.item, now)),
      ci_failures: failures,
      ...(kept ? { plan_kept: true as const } : {}),
    };
  }

  /** A fix run's new plan: its rule and proposal, and why Home does not take it (null: it does). */
  private newPlan(
    policy: OpsPolicy,
    item: Item,
    sealed: FixPlan | null,
    lockId: string,
    now: number,
  ): { rule: PolicyRule | null; proposal: Offered | null; unplanned: GuardCode | null } {
    const rule = ruleOf(policy, item, this.inbox.openCodes(item));
    const proposal = sealed === null ? null : this.proposalOp(policy, rule, sealed);
    const unplanned: GuardCode | null =
      sealed === null
        ? 'plan_incomplete'
        : !this.planBounded(policy, sealed, rule)
          ? 'plan_out_of_bounds'
          : rule === null || proposal === null
            ? null
            : this.proposalDenied(policy, { item, op: proposal, leaseId: lockId }, rule, now);
    return { rule, proposal, unplanned };
  }

  // ---- reads that carry the guardrails ------------------------------------------------------------------------

  /** `/ops`'s ops_item_get: the item, the rule that applies and the attempts it leaves. */
  agentItem(via: Via, itemId: string, now: number): Outcome<AgentItemView> {
    if (via !== 'ops') return refused('connection_not_allowed');
    const number = parseItemId(itemId);
    const policy = this.validPolicy();
    if (number === null) return refused('invalid_input');
    if (policy === null) return refused('agent_off');
    const item = this.inbox.get(number);
    if (item === null) return refused('item_not_found');
    return { ok: true, ...this.itemView(policy, item, now) };
  }

  /**
   * An item as the agent reads it: the item, the rule that applies (none without a valid policy), the attempts it leaves,
   * its newest runs with their verification and the paths of its app a code change may name and Home still approve
   * itself (repo-layout.ts). The owner's read carries the same beside its plan (gate-owner.ts).
   */
  protected itemView(policy: OpsPolicy | null, item: Item, now: number): AgentItemView {
    const rule = policy === null ? null : ruleOf(policy, item, this.inbox.openCodes(item));
    const used =
      policy === null || rule === null
        ? 0
        : this.ledger.attempts(item.number, rule.id, now - policy.policy.attempts.window_days * DAY_MS);
    const runs = this.ledger.runsOf(item.number, ITEM_RUNS_MAX).map((run): AgentRunView => ({
      run_id: run.run_id,
      app: sourceOf(run.app),
      op: run.op,
      state: run.state,
      code: run.code,
      at: run.at,
      finished_at: run.finished_at,
      effect_until: run.effect_until,
      counters: run.counters,
      verify: this.verdict(policy, run, item),
    }));
    const root = this.fixRoots[item.app];
    // Home's own Actions items name the workflow: their cause is wherever the failed run's log points.
    const actions = item.app === HOME_SOURCE ? actionsFixScope(item.code) : null;
    return {
      item,
      rule,
      attempts_left: policy === null || rule === null ? 0 : Math.max(attemptsAllowed(policy, rule) - used, 0),
      runs,
      fix_scope:
        actions ??
        (root === undefined
          ? fixScopeOf(policy, storedLayout(this.docs.doc('repo_layout')), item.app, now)
          : privateFixScope(policy, root, this.fixSplits()[root])),
    };
  }
}
