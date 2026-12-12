/**
 * GuardOwner (see gate-base.ts for the layers of Guardrails): the owner's item read and decisions (`/ops-owner` and
 * Home), and `/ops-owner`'s commands: tightening, the undo of a change in effect and an owner's question.
 */

import { GuardRound, EXPECT_UNTIMED_MS, isObject, itemRef } from './gate-round.ts';
import {
  type GuardCode,
  type Refused,
  type Outcome,
  type ItemRef,
  type OwnerDecision,
  type DecideInput,
  type CommandInput,
  type OwnerItemView,
  type ProofInput,
  type AuditCall,
  type Deciding,
  type Approve,
  type ApprovalChecked,
  type ApprovedRun,
  refused,
  options,
  hoursBound,
  securityClass,
  approvalHomeOnly,
} from './gate-base.ts';
import type { AuditRef } from '../items/audit.ts';
import { decide, type ItemEvent } from '../items/machine.ts';
import {
  checkNote,
  isId,
  isSelftest,
  isSource,
  ITEMS_MAX,
  NO_EVIDENCE,
  parseItemId,
  type Item,
  type PlanOption,
  type Via,
} from '../items/schema.ts';
import type { OpsPolicy, PolicyRule } from '../ops-policy.ts';
import { hashProof, type PasskeyPurpose } from '../passkeys.ts';
import { HOUR_MS, MINUTE_MS } from '../time.ts';
import { commandCapHit, ownerCapHit, type OwnerClass } from './caps.ts';
import { cappedUntil, parseCommand, type OwnerCommand } from './command.ts';
import { fingerprintHolds, hoursOf, optionOf } from './fingerprint.ts';
import { inEffect } from './ledger.ts';
import {
  appOfSource,
  HOME_APP,
  HOME_SOURCE,
  isHomeOnly,
  lookupOp,
  OWNER_QUESTION,
  ruleOf,
  runtimeOps,
  targetOf,
} from './rules.ts';
import { SWITCH_ORDER, type SwitchValue } from './switches.ts';
import { isSecret, newId, newSecret, sha256 } from './tokens.ts';
import { capDayStart } from './windows.ts';

/** Operations that run only after a green verification of their object. */
const VERIFIED_OPS: ReadonlySet<string> = new Set(['storage:cleanup_by_manifest']);

/** Whether an owner's decision is well formed: one of the kinds, and an approval's plan id, fingerprint and token. */
function decisionValid(decision: OwnerDecision | null): decision is OwnerDecision {
  return (
    decision !== null &&
    ['approve', 'reject', 'shelve', 'close', 'owner_done'].includes(decision.kind) &&
    (decision.kind !== 'approve' ||
      (isId(decision.plan_id) &&
        typeof decision.fingerprint === 'string' &&
        (decision.token === undefined || isSecret(decision.token))))
  );
}

export async function proofInput(proof: string | undefined): Promise<ProofInput> {
  return proof === undefined ? null : { hash: await hashProof(proof) };
}

/** A request's hash for its id (idempotency.ts): its fields, keys sorted, without the id. */
export async function digestOf(value: unknown): Promise<string> {
  const sorted = (entry: unknown): unknown => {
    if (Array.isArray(entry)) return entry.map(sorted);
    if (typeof entry !== 'object' || entry === null) return entry;
    return Object.fromEntries(
      Object.entries(entry)
        .sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0))
        .map(([key, inner]) => [key, sorted(inner)]),
    );
  };
  return sha256(JSON.stringify(sorted(value)));
}

/** Why `/ops-owner`'s switch (`command`) refuses a decision: it takes `allow`, or `read_only` on the self-test item. */
function ownerSwitchDenied(command: SwitchValue, before: Item | null): GuardCode | null {
  const selftest = command === 'read_only' && before !== null && isSelftest(before);
  if (command !== 'allow' && !selftest) return command === 'off' ? 'switch_off' : 'switch_read_only';
  return null;
}

export abstract class GuardOwner extends GuardRound {
  /**
   * `/ops-owner`'s ops_item_get: every item in full, the security class's too, with its plan, what may be approved, the
   * agent's view of it, and while the switch allows it (`read_only` on Home's self-test item) and something may be
   * approved through Duet, a one-time decision token bound to this version. Only Home decides a security item: each of
   * its options is `home_only`, and it takes no token.
   */
  async ownerItem(via: Via, itemId: string, now: number): Promise<Outcome<OwnerItemView>> {
    if (via !== 'ops_owner' && via !== 'home') return refused('connection_not_allowed');
    const number = parseItemId(itemId);
    if (number === null) return refused('invalid_input');
    const state = this.state();
    const policy = state.policy;
    const command = this.switches.effective('mcp_command', state);
    if (via === 'ops_owner' && command === 'off') return refused('switch_off');
    const token = newSecret();
    const hash = await sha256(token);
    return this.storage.transactionSync((): Outcome<OwnerItemView> => {
      const item = this.inbox.get(number);
      if (item === null) return refused('item_not_found');
      const security = securityClass(policy, item);
      const approvable =
        item.state !== 'needs_owner'
          ? []
          : options(item.plan)
              .filter((option) => option.type !== 'owner_only')
              .map((option) => ({
                plan_id: option.plan_id,
                fingerprint: option.fingerprint,
                home_only: security || approvalHomeOnly(policy, item, option),
              }));
      const issue =
        via === 'ops_owner' &&
        policy !== null &&
        !security &&
        (command === 'allow' || (command === 'read_only' && isSelftest(item))) &&
        approvable.length > 0;
      if (issue) this.tokens.issue(hash, item.number, item.etag, now, policy.policy.decision_token_minutes * MINUTE_MS);
      return {
        ok: true,
        id: item.id,
        security,
        etag: item.etag,
        app: item.app,
        code: item.code,
        severity: item.severity,
        state: item.state,
        plan: item.plan,
        owner_note: item.owner_note,
        approvable,
        token: issue ? { token, expires_at: now + policy.policy.decision_token_minutes * MINUTE_MS } : null,
        detail: this.itemView(policy, item, now),
      };
    });
  }

  /** Whether `option` is an operation that runs only after a green verification of its object, and that is not green. */
  private unverified(policy: OpsPolicy, item: Item, option: PlanOption): boolean {
    if (option.type !== 'runtime_op') return false;
    const app = appOfSource(option.target);
    if (!VERIFIED_OPS.has(`${app}:${option.op}`)) return false;
    const found = lookupOp(policy, this.registry, app, option.op);
    const target = found.ok ? targetOf(found.op.def, item) : undefined;
    return target !== undefined && this.verification(app, option.op, target) !== 'green';
  }

  // ---- /ops-owner: decisions and commands ---------------------------------------------------------------------

  /**
   * ops_decide, and the owner's decision on Home: approve, reject (with the owner's relayed note), shelve, close or "done"
   * on one item. Only Home's approval carries a passkey proof, which it spends after every other check passed.
   */
  async decide(via: Via, input: DecideInput, now: number): Promise<Outcome<{ item: ItemRef; run_id?: string }>> {
    if (via !== 'ops_owner' && via !== 'home') return refused('connection_not_allowed');
    if (!isObject(input)) return refused('invalid_input');
    if (input.proof !== undefined && (via !== 'home' || typeof input.proof !== 'string'))
      return refused('invalid_input');
    const number = parseItemId(input.item_id);
    const decision: OwnerDecision | null = isObject(input.decision) ? input.decision : null;
    if (number === null || !isId(input.request_id) || typeof input.etag !== 'string' || !decisionValid(decision))
      return refused('invalid_input');
    const digest = await digestOf({ tool: 'decide', item_id: input.item_id, etag: input.etag, decision });
    const tokenHash = decision.kind === 'approve' && decision.token !== undefined ? await sha256(decision.token) : null;
    // The proof is not part of the request's digest: a repeat of the same request with another proof answers the first result.
    const proof = await proofInput(input.proof);
    const before = this.inbox.get(number);
    const chosen = decision.kind === 'approve' && before !== null ? optionOf(before, decision.plan_id) : undefined;
    const holds = chosen === undefined || before === null ? false : await fingerprintHolds(chosen, before);
    const ref: AuditRef = { via, request_id: input.request_id };
    return this.storage.transactionSync(() => {
      const replay = this.requests.replay(input.request_id, digest);
      if (replay.kind === 'replay') return replay.result as Outcome<{ item: ItemRef; run_id?: string }>;
      if (replay.kind === 'conflict') return refused('request_conflict');
      // Home's own writes count towards none of the owner's caps (they are `/ops-owner`'s).
      const kind: OwnerClass =
        via === 'home'
          ? 'exempt'
          : decision.kind === 'approve'
            ? chosen?.type === 'code_change'
              ? 'approve_code_fix'
              : 'approve_t2'
            : decision.kind === 'close' || decision.kind === 'shelve'
              ? 'close_or_shelve'
              : 'other';
      const call: AuditCall = { ref, item: number, op: decision.kind, now };
      const deciding: Deciding = { via, number, etag: input.etag, decision, before, holds, tokenHash, proof, kind };
      const outcome = this.decided(call, deciding);
      this.requests.remember(input.request_id, digest, kind, outcome, now);
      return outcome;
    });
  }

  private decided(call: AuditCall, d: Deciding): Outcome<{ item: ItemRef; run_id?: string }> {
    const { via, decision, before } = d;
    const { now } = call;
    const state = this.state();
    const policy = state.policy;
    if (via === 'ops_owner') {
      const denied = ownerSwitchDenied(this.switches.effective('mcp_command', state), before);
      if (denied !== null) return this.refuse(call, denied);
    }
    if (policy === null) return this.refuse(call, 'policy_unavailable');
    const item = this.inbox.get(d.number);
    if (item === null) return this.refuse(call, 'item_not_found');
    if (item.etag !== d.etag || before?.etag !== item.etag) return this.refuse(call, 'item_changed');
    // A security item is Home's for every decision. The owner reads it in full through Duet (ownerItem), its etag too,
    // so a decision that names it is the owner asking in the wrong place: refused with Home's path, the switch kept.
    if (via === 'ops_owner' && securityClass(policy, item)) return this.refuse(call, 'security_home_only', true);
    if (via === 'ops_owner' && ownerCapHit(policy, this.requests.counts(capDayStart(policy.policy, now)), d.kind)) {
      this.exhausted('mcp_command', now);
      return this.refuse(call, 'cap_exhausted');
    }
    if (decision.kind === 'close' && via === 'ops_owner' && item.severity === 'critical' && item.active) {
      return this.refuse(call, 'condition_present');
    }
    if (decision.kind !== 'approve') return this.otherDecided(call, d, decision, item);
    return this.approved(call, d, decision, policy, item);
  }

  private otherDecided(
    call: AuditCall,
    { via, proof }: Deciding,
    decision: Exclude<OwnerDecision, Approve>,
    item: Item,
  ): Outcome<{ item: ItemRef }> {
    const event: ItemEvent =
      decision.kind === 'reject'
        ? decision.note === undefined
          ? { kind: 'reject' }
          : { kind: 'reject', note: decision.note }
        : decision.kind === 'shelve'
          ? { kind: 'shelve', until: decision.until }
          : decision.kind === 'close'
            ? { kind: 'close', reason: decision.reason }
            : { kind: 'owner_done' };
    if (via === 'home' && (event.kind === 'close' || event.kind === 'shelve')) {
      const denied = this.decideDenied(item, event, proof, call.now);
      if (denied !== null) return this.refuse(call, denied);
    }
    const outcome = this.inbox.step(item, event, call.ref, call.now);
    return outcome.ok ? { ok: true, item: itemRef(outcome.item) } : refused(outcome.code);
  }

  private approved(
    call: AuditCall,
    d: Deciding,
    decision: Approve,
    policy: OpsPolicy,
    item: Item,
  ): Outcome<{ item: ItemRef; run_id?: string }> {
    const { now } = call;
    const checked = this.approvalChecked(call, d, decision, policy, item);
    if (!checked.ok) return checked;
    const { option, rule, approval, run } = checked;
    const event: ItemEvent = { kind: 'approve', plan_id: decision.plan_id, fingerprint: decision.fingerprint };
    if (d.via === 'home') {
      const dry = decide(item, event, 'owner', now, { policy: this.inbox.policy() });
      if (!dry.ok) return this.refuse(approval, dry.code);
      const purpose: PasskeyPurpose = {
        kind: approvalHomeOnly(policy, item, option) ? 'home_op' : 'approve',
        item: item.id,
        plan_id: option.plan_id,
        fingerprint: option.fingerprint,
      };
      const denied = this.proofDenied(d.proof, purpose, now);
      if (denied !== null) return this.refuse(approval, denied);
    }
    const outcome = this.inbox.step(item, event, approval.ref, now);
    if (!outcome.ok) return refused(outcome.code);
    if (run === null) return { ok: true, item: itemRef(outcome.item) };
    const runId = newId('op');
    this.ledger.record({
      run_id: runId,
      at: now,
      via: d.via,
      lease_id: null,
      request_id: call.ref.request_id ?? null,
      item: d.number,
      rule_id: rule?.id ?? null,
      kind: 'run',
      app: run.offered.policy.app,
      op: run.offered.policy.op,
      tier: run.offered.policy.tier,
      undo: run.offered.def.undo,
      target: run.target,
      until: run.until,
      params: run.until === null ? {} : { until: run.until },
      undo_of: null,
      state: 'queued',
      baseline: item.evidence.metrics,
    });
    this.audit({ ...approval, op: run.offered.policy.op }, { run_id: runId }, 'ok');
    this.expect(outcome.item, run.offered, null, { until: run.until ?? now + EXPECT_UNTIMED_MS, runId }, now);
    return { ok: true, item: itemRef(outcome.item), run_id: runId };
  }

  private approvalChecked(
    call: AuditCall,
    d: Deciding,
    decision: Approve,
    policy: OpsPolicy,
    item: Item,
  ): Refused | ApprovalChecked {
    const { now } = call;
    const option = optionOf(item, decision.plan_id);
    if (d.via === 'ops_owner' && option !== undefined && approvalHomeOnly(policy, item, option)) {
      this.forbidden('mcp_command', now);
      return this.refuse(call, 'home_only', true);
    }
    const denied = this.approvalDenied(d, policy, item, option, now);
    if (denied !== null) return this.refuse(call, denied);
    if (option === undefined) return this.refuse(call, 'plan_not_found');
    if (option.fingerprint !== decision.fingerprint || !d.holds) return this.refuse(call, 'plan_changed');
    if (!this.writerEnded(item, now)) return this.refuse(call, 'proposal_open');
    const rule = ruleOf(policy, item, this.inbox.openCodes(item));
    const approval: AuditCall = rule === null ? call : { ...call, ref: { ...call.ref, rule_id: rule.id } };
    const run = option.type === 'runtime_op' ? this.approvedRun(policy, item, option, rule, now) : null;
    if (typeof run === 'string') return this.refuse(approval, run);
    return { ok: true, option, rule, approval, run };
  }

  /** On Home a cleanup's verification, through `/ops-owner` its one-time token (spent). */
  private approvalDenied(
    d: Deciding,
    policy: OpsPolicy,
    item: Item,
    option: PlanOption | undefined,
    now: number,
  ): GuardCode | null {
    if (d.via === 'home')
      return option !== undefined && this.unverified(policy, item, option) ? 'verification_missing' : null;
    if (d.tokenHash === null) return 'token_invalid';
    const spent = this.tokens.spend(d.tokenHash, item.number, item.etag, now);
    return spent === 'ok' ? null : spent;
  }

  private approvedRun(
    policy: OpsPolicy,
    item: Item,
    option: PlanOption,
    rule: PolicyRule | null,
    now: number,
  ): GuardCode | ApprovedRun {
    const app = appOfSource(option.target);
    const found = lookupOp(policy, this.registry, app, option.op);
    if (!found.ok) return found.code;
    if (!runtimeOps(policy, this.registry, item, rule).has(`${option.target}:${option.op}`)) return 'rule_mismatch';
    const target = targetOf(found.op.def, item);
    if (target === undefined) return 'target_missing';
    if (VERIFIED_OPS.has(`${app}:${option.op}`) && this.verification(app, option.op, target) !== 'green')
      return 'verification_missing';
    if (this.ledger.reversedAt(app, option.op, target, now - policy.policy.opposite_op_block_hours * HOUR_MS) !== null)
      return 'opposite_op';
    const hours = hoursOf(option.params);
    const bound = hoursBound(rule, app, option.op, found.op.def.until_max_hours);
    const until =
      found.op.def.undo === 'expires' && bound !== null
        ? now + Math.min(typeof hours === 'number' ? hours : bound, bound) * HOUR_MS
        : null;
    if (this.shortensPause(found.op, target, until, now)) return 'pause_in_force';
    return { offered: found.op, target, until };
  }

  /** ops_command: the owner's tightening commands (command.ts). */
  async command(
    via: Via,
    input: CommandInput,
    now: number,
  ): Promise<Outcome<{ applied: string; until?: number | null; item?: ItemRef; run_id?: string }>> {
    if (via !== 'ops_owner') return refused('connection_not_allowed');
    if (!isObject(input)) return refused('invalid_input');
    const command = parseCommand(input.command);
    if (command === null || !isId(input.request_id)) return refused('invalid_input');
    const digest = await digestOf({ tool: 'command', command });
    const ref: AuditRef = { via, request_id: input.request_id };
    return this.storage.transactionSync(() => {
      const replay = this.requests.replay(input.request_id, digest);
      if (replay.kind === 'replay') return replay.result as Outcome<{ applied: string }>;
      if (replay.kind === 'conflict') return refused('request_conflict');
      const kind: OwnerClass = command.kind === 'switch' ? 'exempt' : 'other';
      const outcome = this.commanded(ref, input.request_id, command, kind, now);
      this.requests.remember(input.request_id, digest, kind, outcome, now);
      return outcome;
    });
  }

  private commanded(
    ref: AuditRef,
    requestId: string,
    command: OwnerCommand,
    kind: OwnerClass,
    now: number,
  ): Outcome<{ applied: string; until?: number | null; item?: ItemRef; run_id?: string }> {
    const state = this.state();
    const policy = state.policy;
    // The audit names an operation of the catalog, or Home's own `op_unknown`: never a code only the caller chose.
    const op =
      command.kind !== 'tighten'
        ? command.kind
        : policy?.ops.some((entry) => entry.app === appOfSource(command.app) && entry.op === command.op) === true
          ? command.op
          : 'op_unknown';
    const call: AuditCall = { ref, item: null, op, now };
    const level = this.switches.effective('mcp_command', state);
    // Lowering a switch only stops things: it works while the switch is read-only too.
    if (level === 'off' || (level === 'read_only' && command.kind !== 'switch')) {
      return this.refuse(call, level === 'off' ? 'switch_off' : 'switch_read_only');
    }
    if (command.kind === 'switch') {
      const order = SWITCH_ORDER[command.switch];
      if (order.indexOf(command.to) > order.indexOf(this.switches.effective(command.switch, state))) {
        this.forbidden('mcp_command', now);
        return this.refuse(call, 'home_only', true);
      }
      // Stored whenever it differs from the stored value, even at the value in effect: one the policy caps for now must not come back later.
      this.switches.lower(command.switch, command.to, state, { via: 'ops_owner', reason: 'command' }, now);
      this.audit(call, { [command.switch]: command.to }, 'ok');
      return { ok: true, applied: command.switch };
    }
    if (policy === null) return this.refuse(call, 'policy_unavailable');
    if (ownerCapHit(policy, this.requests.counts(capDayStart(policy.policy, now)), kind)) {
      this.exhausted('mcp_command', now);
      return this.refuse(call, 'cap_exhausted');
    }
    switch (command.kind) {
      case 'usage_window':
        // Home's own operation of that name, tightened like any other (its window: usage-history.ts).
        return this.tighten(
          ref,
          requestId,
          policy,
          { kind: 'tighten', app: HOME_SOURCE, op: 'usage_window', until: command.until },
          now,
        );
      case 'owner_question':
        return this.ownerQuestion(ref, requestId, command, now);
      case 'undo':
        return this.undo(ref, requestId, command.change_id, now, null);
      case 'tighten':
        return this.tighten(ref, requestId, policy, command, now);
    }
  }

  private tighten(
    ref: AuditRef,
    requestId: string,
    policy: OpsPolicy,
    command: Extract<OwnerCommand, { kind: 'tighten' }>,
    now: number,
  ): Outcome<{ applied: string; until: number | null; run_id: string }> {
    const call: AuditCall = { ref, item: null, op: command.op, now };
    const app = appOfSource(command.app);
    const listed = policy.ops.find((entry) => entry.app === app && entry.op === command.op);
    if (listed === undefined) {
      this.forbidden('mcp_command', now);
      return this.refuse({ ...call, op: 'op_unknown' }, 'op_unknown');
    }
    if (isHomeOnly(policy, app, command.op)) {
      this.forbidden('mcp_command', now);
      return this.refuse(call, 'home_only', true);
    }
    if (!policy.policy.ops_command.ops.some((entry) => entry.app === app && entry.op === command.op))
      return this.refuse(call, 'not_whitelisted');
    const found = lookupOp(policy, this.registry, app, command.op);
    if (!found.ok) return this.refuse(call, 'not_yet_available');
    const { def } = found.op;
    if (def.undo !== 'expires' || def.until_max_hours === null) return this.refuse(call, 'not_whitelisted');
    if (def.target !== null) return this.refuse(call, 'target_missing');
    const until = cappedUntil(
      command.until,
      Math.min(def.until_max_hours, policy.policy.ops_command.pause_max_hours),
      now,
    );
    if (until === null) return this.refuse(call, 'invalid_input');
    if (
      commandCapHit(policy, this.ledger.counts(capDayStart(policy.policy, now), null, app, command.op), found.op.policy)
    ) {
      this.exhausted('mcp_command', now);
      return this.refuse(call, 'cap_exhausted');
    }
    if (this.ledger.reversedAt(app, command.op, null, now - policy.policy.opposite_op_block_hours * HOUR_MS) !== null) {
      return this.refuse(call, 'opposite_op');
    }
    if (this.shortensPause(found.op, null, until, now)) return this.refuse(call, 'pause_in_force');
    const runId = newId('op');
    this.ledger.record({
      run_id: runId,
      at: now,
      via: 'ops_owner',
      lease_id: null,
      request_id: requestId,
      item: null,
      rule_id: null,
      kind: 'run',
      app,
      op: command.op,
      tier: found.op.policy.tier,
      undo: def.undo,
      target: null,
      until,
      params: { until },
      undo_of: null,
      state: 'queued',
    });
    this.audit(call, { run_id: runId, until }, 'ok');
    return { ok: true, applied: command.op, until, run_id: runId };
  }

  /** The undo of a change in effect: through `/ops-owner`'s ops_command, or on Home (undoChange), which also undoes Home's own. */
  protected undo(
    ref: AuditRef,
    requestId: string,
    changeId: string,
    now: number,
    proof: ProofInput,
  ): Outcome<{ applied: string; run_id: string }> {
    const call: AuditCall = { ref, item: null, op: 'undo', now };
    const change = this.ledger.get(changeId);
    if (change === null || !inEffect(change, now)) return this.refuse(call, 'change_not_found');
    // A change made on Home is undone on Home.
    if (change.via === 'home' && ref.via !== 'home') {
      this.forbidden('mcp_command', now);
      return this.refuse(call, 'home_only', true);
    }
    // Only the guard's shed has an undo the queue can run (its override removed); ops.catalog.v1 has none yet.
    const def = this.registry.operations.find(
      (operation) => operation.entry === change.app && operation.id === change.op,
    );
    if (def?.method !== 'set_guard') return this.refuse(call, 'not_yet_available');
    // Undoing the shed relaxes the guard: on Home it takes the owner's passkey proof for exactly this change, spent last.
    if (ref.via === 'home') {
      const denied = this.proofDenied(proof, { kind: 'undo', change: change.run_id }, now);
      if (denied !== null) return this.refuse(call, denied);
    }
    const runId = newId('op');
    this.ledger.record({
      run_id: runId,
      at: now,
      via: ref.via,
      lease_id: null,
      request_id: requestId,
      item: change.item,
      rule_id: null,
      kind: 'undo',
      app: change.app,
      op: change.op,
      tier: change.tier,
      undo: change.undo,
      target: change.target,
      until: null,
      params: {},
      undo_of: change.run_id,
      state: 'queued',
    });
    this.ledger.markUndone(change.run_id, now);
    this.audit({ ...call, item: change.item }, { run_id: runId, undo_of: change.run_id }, 'ok');
    return { ok: true, applied: 'undo', run_id: runId };
  }

  private ownerQuestion(
    ref: AuditRef,
    requestId: string,
    command: Extract<OwnerCommand, { kind: 'owner_question' }>,
    now: number,
  ): Outcome<{ applied: string; item: ItemRef }> {
    const known =
      command.app === HOME_SOURCE ||
      this.registry.entries.some((entry) => entry.id === command.app && entry.id !== HOME_APP);
    const note = checkNote(command.note, now);
    const call: AuditCall = { ref, item: null, op: OWNER_QUESTION, now };
    if (!known || !isSource(command.app) || note === null) return this.refuse(call, 'invalid_input');
    if (this.inbox.count() >= ITEMS_MAX && !this.inbox.evict(now)) return this.refuse(call, 'not_available');
    const created = this.inbox.create(
      {
        app: command.app,
        code: OWNER_QUESTION,
        object: requestId,
        severity: 'info',
        signature: JSON.stringify([OWNER_QUESTION, requestId]),
        evidence: NO_EVIDENCE,
        linked_to: null,
        linked_until: null,
      },
      now,
    );
    // A question has no condition of its own: it is never "present", and its words stay with it, marked as relayed.
    const item = this.inbox.update(created, { owner_note: note, active: false });
    this.audit({ ...call, item: item.number }, {}, 'ok');
    return { ok: true, applied: OWNER_QUESTION, item: itemRef(item) };
  }

  /** Whether `item` is of the security class: only Home decides it (Duet and Home both show it in full). */
  isSecurity(item: Item): boolean {
    return securityClass(this.validPolicy(), item);
  }

  /** Whether closing or shelving `item` on Home takes the owner's passkey: one of the security class, or critical and present. */
  decideNeedsProof(item: Item): boolean {
    return this.isSecurity(item) || (item.severity === 'critical' && item.active);
  }

  /**
   * Why Home's close or shelve of `item` is refused before it steps (null: it may step): for an item that takes the
   * owner's passkey (decideNeedsProof), what the inbox would refuse, then the proof for exactly that decision, spent last.
   */
  private decideDenied(
    item: Item,
    event: Extract<ItemEvent, { kind: 'close' | 'shelve' }>,
    proof: ProofInput,
    now: number,
  ): GuardCode | null {
    if (!this.decideNeedsProof(item)) return null;
    const dry = decide(item, event, 'owner', now, { policy: this.inbox.policy() });
    if (!dry.ok) return dry.code;
    return this.proofDenied(proof, { kind: 'decide', item: item.id, decision: event.kind }, now);
  }
}
