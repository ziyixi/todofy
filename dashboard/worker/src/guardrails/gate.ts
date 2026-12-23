/**
 * Home's server-side guardrails (docs/design.md §14, DESIGN 4.2 #2 to #9 and #11): every write of the ops agent
 * (`/ops`) and of the owner through the assistant (`/ops-owner`) on the inbox goes through here, and nothing it decides
 * comes from a call's arguments but bounded ids and codes. The connection (`via`) is the caller's binding's, never an
 * argument a role could claim. Each write runs in one SQLite transaction with its audit row, a refused one included
 * (one whose arguments are malformed, a missing or non-object one included, writes nothing: `invalid_input`).
 *
 * `/ops` (the agent): ops_checkin starts and ends a round under the lease (lease.ts); every other write carries the
 * lease and needs the agent mode `allow_t1`. ops_run runs the T1 operation of the rule that applies to the item, on the
 * item's own object, or submits the T2 proposal of a `t2_proposal` rule with its fix plan, within the attempts per item
 * and rule, the caps and the opposite-operation block. ops_item_update takes the inbox's events (items/machine.ts) with
 * the rule's checks; a fix plan's ids, versions and fingerprints are Home's (fingerprint.ts). The fix runs' tools lock
 * approved items in the fix-run window and report under the lock.
 *
 * `/ops-owner` (the assistant): writes need the MCP command switch `allow` (lowering a switch works at `read_only` too)
 * and a request id (idempotency.ts), and count towards the owner's caps. An approval names the option's id and
 * fingerprint and spends a one-time token from the owner's item read; Home computes the fingerprint again against the
 * item's condition, waits until the round that wrote the plan is past its lease maximum (writerEnded), and refuses what
 * only Home takes (a Home-only operation, an owner's question's operation, a code change that touches a guarded path, a
 * security item) with Home's path. ops_command takes only tightening (command.ts). Its item read shows every item in
 * full, the security class's too, with the agent's view of it: the owner sees all, only Home decides a security item.
 *
 * Home's pages (`home`, the owner behind Access, CSRF checked by the owner API): every decision on any item, an
 * approval with the owner's passkey proof for exactly it (`approve`, or `home_op` for what only Home takes:
 * ../passkeys.ts) spent last, after every other check passed, and so the close or shelve of an item of the security
 * class or of a critical one whose condition is present (`decide`); a switch down at once and up only with a proof and
 * while no incident that lowered it is open (setSwitch); an incident cleared with a proof (clearIncident); a change
 * undone with a proof (undoChange: only the guard's shed has an undo, and undoing it relaxes). Home's writes take
 * request ids and count towards none of the owner's caps. purposeOpen tells the passkeys whether such an action could
 * take a proof now, so that no proof is asked for one that could not.
 *
 * Home's self-test item (selftest.ts) is the exception to the switches: the agent writes it at the agent mode
 * `read_only` and the owner at the command switch `read_only` (neither at `off`), and `ops_selftest` creates or resets
 * it from either connection (the agent's under its round's lease, the owner's with a request id).
 *
 * A request only Home or the owner may make, a cap used up and an `/ops` check-in outside its windows lower the
 * switch concerned when the policy says so, and open Home's own items (switches.ts, conditions). Nothing here calls an
 * app: an accepted run waits `queued` in the ledger for the operation queue (../op-queue.ts), which runs it from
 * HomeState's Alarm; the agent's view of an item lists its runs with their verification (verify.ts), and a verification
 * waits until Home read the item's condition again after its run (`verify_pending`).
 */

import { GuardOwner, proofInput, digestOf } from './gate-owner.ts';
import {
  type Outcome,
  type ItemRef,
  type SwitchInput,
  type ClearInput,
  type UndoInput,
  type SelftestInput,
  type AgentRunView,
  type HomeItemView,
  type SwitchView,
  type HomeChange,
  type HomeFacts,
  type ProofInput,
  type AuditCall,
  refused,
  options,
  securityClass,
  approvalHomeOnly,
  verifyOf,
} from './gate-base.ts';
import { ITEM_RUNS_MAX, isObject, itemRef } from './gate-round.ts';
import type { AuditRef } from '../items/audit.ts';
import { isId, isSelftest, ITEMS_MAX, parseItemId, SELFTEST_CODE, type Item, type Via } from '../items/schema.ts';
import { newEtag } from '../items/store.ts';
import type { ActiveChange, HealthFacts } from '../items/brief.ts';
import type { PolicyState } from '../ops-policy.ts';
import { isStorageBatch, type PasskeyPurpose } from '../passkeys.ts';
import { agentMissing, CAP_EXHAUSTED_CODE, OUT_OF_WINDOW_CODE } from './conditions.ts';
import { effectEnd, type LedgerRow } from './ledger.ts';
import { HOME_SOURCE, lookupOp, sourceOf } from './rules.ts';
import { isSelftestScenario, selftestEvidence, type SelftestScenario } from './selftest.ts';
import {
  INCIDENT_NAMES,
  isIncidentName,
  isSwitchName,
  isSwitchValue,
  SWITCH_ORDER,
  type IncidentName,
  type SwitchName,
  type SwitchValue,
} from './switches.ts';
import { isSecret, newId, sha256 } from './tokens.ts';
import { CLEARED, observedAfter, runVerdict } from './verify.ts';

export type {
  AgentEvent,
  AgentItemView,
  AgentRunView,
  CheckinInput,
  ClearInput,
  CommandInput,
  DecideInput,
  ExplainAssignment,
  FixAssignment,
  FixHandout,
  FixReportInput,
  GuardCode,
  GuardDeps,
  HomeChange,
  HomeFacts,
  HomeItemView,
  ItemRef,
  ItemSignal,
  LeaseRef,
  Outcome,
  OwnerDecision,
  OwnerItemView,
  Refused,
  RunInput,
  SelftestInput,
  SwitchInput,
  SwitchView,
  UndoInput,
  UpdateInput,
} from './gate-base.ts';
export { EXPECT_UNTIMED_MS, EXPLAIN_EVERY_MS, EXPLAIN_MAX, FIX_UNREPORTED_MAX, ITEM_RUNS_MAX } from './gate-round.ts';

/** The code of Home's own item each incident opens (guardrails/conditions.ts); Home's pages link the incident to it. */
export const INCIDENT_ITEM: Readonly<Record<IncidentName, string>> = {
  out_of_window: OUT_OF_WINDOW_CODE,
  agent_cap: CAP_EXHAUSTED_CODE,
  owner_cap: CAP_EXHAUSTED_CODE,
};

export class Guardrails extends GuardOwner {
  // ---- Home's pages ---------------------------------------------------------------------------------------

  /** Home's view of an item (any item, the security class's too): its runs, what may be approved and how, its incidents. */
  homeItem(itemId: string): Outcome<HomeItemView> {
    const number = parseItemId(itemId);
    if (number === null) return refused('invalid_input');
    const item = this.inbox.get(number);
    if (item === null) return refused('item_not_found');
    const policy = this.validPolicy();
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
      verify: runVerdict(
        run,
        item,
        policy === null ? CLEARED : verifyOf(policy, run),
        observedAfter(this.docs, this.registry, item.app, item.code, run.finished_at ?? run.at),
      ),
    }));
    const open = this.switches.incidents();
    const incidents =
      item.app !== HOME_SOURCE
        ? []
        : INCIDENT_NAMES.filter((name) => INCIDENT_ITEM[name] === item.code && open[name] !== undefined);
    return {
      ok: true,
      item,
      security: securityClass(policy, item),
      runs,
      approvable: this.homeApprovable(item),
      incidents,
    };
  }

  /**
   * The options of `item` the owner may approve on Home now: none outside needs_owner, never an owner-only one, and
   * under a draft policy only on Home's self-test item (as the inbox decides); `home_only`: the passkey's purpose is
   * `home_op`.
   */
  homeApprovable(item: Item): { plan_id: string; fingerprint: string; home_only: boolean }[] {
    const state = this.state();
    const policy = state.policy;
    if (item.state !== 'needs_owner' || policy === null || (state.status === 'draft' && !isSelftest(item))) return [];
    return options(item.plan)
      .filter((option) => option.type !== 'owner_only')
      .map((option) => ({
        plan_id: option.plan_id,
        fingerprint: option.fingerprint,
        home_only: approvalHomeOnly(policy, item, option),
      }));
  }

  /**
   * Whether the Home action `purpose` names could take the owner's passkey proof now (../passkeys.ts asks before it
   * issues a challenge): an option the owner may approve now with that purpose; a switch going up while no incident
   * keeps it down; an open incident; a change in effect Home can undo; an item whose close or shelve takes a proof.
   * Any other purpose is not the guardrails' to judge (true).
   */
  purposeOpen(purpose: PasskeyPurpose, now: number): boolean {
    switch (purpose.kind) {
      case 'approve':
      case 'home_op': {
        const number = parseItemId(purpose.item);
        const item = number === null ? null : this.inbox.get(number);
        return (
          item !== null &&
          this.homeApprovable(item).some(
            (option) =>
              option.plan_id === purpose.plan_id &&
              option.fingerprint === purpose.fingerprint &&
              option.home_only === (purpose.kind === 'home_op'),
          )
        );
      }
      case 'switch':
        return (
          isSwitchName(purpose.setting) &&
          isSwitchValue(purpose.setting, purpose.value) &&
          this.raising(purpose.setting, purpose.value, this.state()) &&
          this.switches.blocking(purpose.setting).length === 0
        );
      case 'clear_incident':
        return isIncidentName(purpose.incident) && this.switches.incidents()[purpose.incident] !== undefined;
      case 'restore_trash':
        return this.restoreOffered();
      case 'undo': {
        const change = this.ledger.get(purpose.change);
        return change !== null && this.ledger.holds(change, now) && this.undoable(change);
      }
      case 'decide': {
        const number = parseItemId(purpose.item);
        const item = number === null ? null : this.inbox.get(number);
        return item !== null && this.decideNeedsProof(item);
      }
      default:
        return true;
    }
  }

  /** What Home's pages read of the guardrails: the switches, the open incidents, the changes in effect and the agent's health. */
  homeFacts(now: number): HomeFacts {
    const state = this.state();
    const changes = this.ledger.inEffect(now, ITEMS_MAX).map((row): HomeChange => ({
      id: row.run_id,
      app: sourceOf(row.app),
      op: row.op,
      until: row.undo === 'expires' ? effectEnd(row) : null,
      undo: row.via === 'home' ? 'home' : row.undo,
      undoable: this.undoable(row),
    }));
    return {
      switches: (Object.keys(SWITCH_ORDER) as SwitchName[]).map((name) => this.switchView(name, state)),
      incidents: this.switches.incidents(),
      changes,
      health: this.briefFacts(now).health,
    };
  }

  private switchView(name: SwitchName, state: PolicyState): SwitchView {
    return {
      name,
      value: this.switches.effective(name, state),
      stored: this.switches.stored()[name] ?? null,
      blocked_by: this.switches.blocking(name),
    };
  }

  /** Whether the queue can run an undo of `row` (only the guard's shed has one so far). */
  private undoable(row: LedgerRow): boolean {
    return (
      this.registry.operations.find((operation) => operation.entry === row.app && operation.id === row.op)?.method ===
      'set_guard'
    );
  }

  /**
   * Home's switch: down at once (as far as `value`, never above the value stored); up only while no incident that lowers
   * it is open (`incident_open`) and with the owner's passkey proof for exactly that switch and value. A repeated request
   * id answers its first result.
   */
  async setSwitch(via: Via, input: SwitchInput, now: number): Promise<Outcome<{ switch: SwitchView }>> {
    if (via !== 'home') return refused('connection_not_allowed');
    if (
      !isObject(input) ||
      !isId(input.request_id) ||
      !isSwitchName(input.setting) ||
      !isSwitchValue(input.setting, input.value) ||
      (input.proof !== undefined && typeof input.proof !== 'string')
    )
      return refused('invalid_input');
    const name = input.setting;
    const value = input.value;
    const digest = await digestOf({ tool: 'switch', setting: name, value });
    const proof = await proofInput(input.proof);
    const ref: AuditRef = { via, request_id: input.request_id };
    return this.storage.transactionSync(() => {
      const replay = this.requests.replay(input.request_id, digest);
      if (replay.kind === 'replay') return replay.result as Outcome<{ switch: SwitchView }>;
      if (replay.kind === 'conflict') return refused('request_conflict');
      const outcome = this.switched(ref, name, value, proof, now);
      this.requests.remember(input.request_id, digest, 'exempt', outcome, now);
      return outcome;
    });
  }

  private switched(
    ref: AuditRef,
    name: SwitchName,
    value: SwitchValue,
    proof: ProofInput,
    now: number,
  ): Outcome<{ switch: SwitchView }> {
    const state = this.state();
    const call: AuditCall = { ref, item: null, op: 'switch', now };
    if (this.raising(name, value, state)) {
      if (this.switches.blocking(name).length > 0) return this.refuse(call, 'incident_open');
      const denied = this.proofDenied(proof, { kind: 'switch', setting: name, value }, now);
      if (denied !== null) return this.refuse(call, denied);
      this.switches.raise(name, value, 'home', 'owner', now);
    } else {
      this.switches.lower(name, value, state, { via: 'home', reason: 'owner' }, now);
    }
    this.audit(call, { [name]: value }, 'ok');
    return { ok: true, switch: this.switchView(name, state) };
  }

  /** Whether setting `name` to `value` raises it above the value stored (or, with none, the policy's default). */
  private raising(name: SwitchName, value: SwitchValue, state: PolicyState): boolean {
    const order = SWITCH_ORDER[name];
    const base = this.switches.stored()[name]?.value ?? state.policy?.policy.defaults[name];
    return base === undefined ? value !== 'off' : order.indexOf(value) > order.indexOf(base);
  }

  /**
   * Home's clearing of an incident (an `/ops` call outside its windows, a cap used up) with the owner's passkey proof
   * for exactly it: the switch it lowered may go up again, and its item recovers at Home's next digest.
   */
  async clearIncident(via: Via, input: ClearInput, now: number): Promise<Outcome<{ incident: IncidentName }>> {
    if (via !== 'home') return refused('connection_not_allowed');
    if (
      !isObject(input) ||
      !isId(input.request_id) ||
      !isIncidentName(input.incident) ||
      (input.proof !== undefined && typeof input.proof !== 'string')
    )
      return refused('invalid_input');
    const incident = input.incident;
    const digest = await digestOf({ tool: 'clear_incident', incident });
    const proof = await proofInput(input.proof);
    const ref: AuditRef = { via, request_id: input.request_id };
    return this.storage.transactionSync(() => {
      const replay = this.requests.replay(input.request_id, digest);
      if (replay.kind === 'replay') return replay.result as Outcome<{ incident: IncidentName }>;
      if (replay.kind === 'conflict') return refused('request_conflict');
      const call: AuditCall = {
        ref,
        item: this.inbox.find(HOME_SOURCE, INCIDENT_ITEM[incident])?.number ?? null,
        op: 'clear_incident',
        now,
      };
      let outcome: Outcome<{ incident: IncidentName }>;
      if (this.switches.incidents()[incident] === undefined) outcome = this.refuse(call, 'incident_not_found');
      else {
        const denied = this.proofDenied(proof, { kind: 'clear_incident', incident }, now);
        if (denied !== null) outcome = this.refuse(call, denied);
        else {
          this.switches.clearIncident(incident, now);
          this.audit(call, { incident }, 'ok');
          outcome = { ok: true, incident };
        }
      }
      this.requests.remember(input.request_id, digest, 'exempt', outcome, now);
      return outcome;
    });
  }

  /**
   * Home's undo of a change in effect, one made on Home too (only the guard's shed has an undo so far), with the owner's
   * passkey proof for exactly it.
   */
  async undoChange(via: Via, input: UndoInput, now: number): Promise<Outcome<{ applied: string; run_id: string }>> {
    if (via !== 'home') return refused('connection_not_allowed');
    if (
      !isObject(input) ||
      !isId(input.request_id) ||
      !isId(input.change_id) ||
      (input.proof !== undefined && typeof input.proof !== 'string')
    )
      return refused('invalid_input');
    const changeId = input.change_id;
    const digest = await digestOf({ tool: 'undo', change_id: changeId });
    // The proof is not part of the request's digest: a repeat of the same request with another proof answers the first result.
    const proof = await proofInput(input.proof);
    const ref: AuditRef = { via, request_id: input.request_id };
    return this.storage.transactionSync(() => {
      const replay = this.requests.replay(input.request_id, digest);
      if (replay.kind === 'replay') return replay.result as Outcome<{ applied: string; run_id: string }>;
      if (replay.kind === 'conflict') return refused('request_conflict');
      const outcome =
        this.validPolicy() === null
          ? this.refuse({ ref, item: null, op: 'undo', now }, 'policy_unavailable')
          : this.undo(ref, input.request_id, changeId, now, proof);
      this.requests.remember(input.request_id, digest, 'exempt', outcome, now);
      return outcome;
    });
  }

  /** The owner may request this one operation on Home even without an open incident. */
  private restoreOffered(): boolean {
    const state = this.state();
    if (state.status !== 'approved') return false;
    const offered = lookupOp(state.policy, this.registry, 'storage', 'restore_trash');
    return (
      offered.ok &&
      offered.op.def.tier === 'T2' &&
      offered.op.def.target === 'manifest' &&
      offered.op.def.via?.includes('owner_home') === true
    );
  }

  /** The run, the spent proof and the receipt for a lost answer commit together. */
  async restoreStorageBatch(
    via: Via,
    input: { readonly request_id: string; readonly batch: string; readonly proof?: string },
    now: number,
  ): Promise<Outcome<{ run_id: string }>> {
    if (via !== 'home') return refused('connection_not_allowed');
    if (
      !isObject(input) ||
      !isId(input.request_id) ||
      !isStorageBatch(input.batch) ||
      (input.proof !== undefined && typeof input.proof !== 'string')
    )
      return refused('invalid_input');
    const op = 'restore_trash';
    const { request_id, batch } = input;
    const digest = await digestOf({ tool: op, batch });
    const proof = await proofInput(input.proof);
    const call: AuditCall = { ref: { via, request_id }, op, item: null, now };
    return this.storage.transactionSync(() => {
      const replay = this.requests.replay(request_id, digest);
      if (replay.kind === 'replay') return replay.result as Outcome<{ run_id: string }>;
      if (replay.kind === 'conflict') return refused('request_conflict');
      const denied = this.restoreOffered()
        ? this.proofDenied(proof, { kind: 'restore_trash', batch }, now)
        : 'not_yet_available';
      let outcome: Outcome<{ run_id: string }>;
      if (denied !== null) outcome = this.refuse(call, denied);
      else {
        const run_id = newId('op');
        this.ledger.record({
          run_id,
          at: now,
          via,
          lease_id: null,
          request_id,
          item: null,
          rule_id: null,
          kind: 'run',
          app: 'storage',
          op,
          tier: 'T2',
          undo: 'manual',
          target: batch,
          until: null,
          params: {},
          undo_of: null,
          state: 'queued',
        });
        this.audit(call, { run_id }, 'ok');
        outcome = { ok: true, run_id };
      }
      this.requests.remember(request_id, digest, 'exempt', outcome, now);
      return outcome;
    });
  }

  // ---- Home's self-test item ---------------------------------------------------------------------------------

  /**
   * ops_selftest, from either connection while a policy is loaded and its switch is not `off`: Home's self-test item for
   * `scenario` (selftest.ts), created, or the one there is reset to `new` with a new etag, its runs gone from the ledger
   * (their caps and attempts with them: they did nothing) and its lock released. The agent's reset is a write of its
   * round, so it carries the round's lease (agentWrite, at `read_only` too). The owner's carries its request id as every
   * `/ops-owner` write does: the same id answers its first result again, with another scenario `request_conflict`, and it
   * counts towards no cap (`exempt`). A refusal is audited on the item, once there is one.
   */
  async selftest(via: Via, input: SelftestInput, now: number): Promise<Outcome<{ item: ItemRef }>> {
    if (via !== 'ops' && via !== 'ops_owner') return refused('connection_not_allowed');
    if (!isObject(input) || !isId(input.request_id) || !isSelftestScenario(input.scenario))
      return refused('invalid_input');
    const scenario = input.scenario;
    const existing = (ref: AuditRef): AuditCall => ({
      ref,
      item: this.inbox.find(HOME_SOURCE, SELFTEST_CODE)?.number ?? null,
      op: 'selftest',
      now,
    });
    if (via === 'ops') {
      const { lease_id: leaseId, token } = input;
      if (!isId(leaseId) || !isSecret(token)) return refused('invalid_input');
      const hash = await sha256(token);
      const ref: AuditRef = { via, lease_id: leaseId, request_id: input.request_id };
      return this.storage.transactionSync(() => {
        const denied = this.agentWrite({ lease_id: leaseId, token }, hash, now, true);
        if (denied !== null) return this.refuse(existing(ref), denied);
        if (this.validPolicy() === null) return this.refuse(existing(ref), 'agent_off');
        return this.resetSelftest(ref, scenario, now);
      });
    }
    if (input.lease_id !== undefined || input.token !== undefined) return refused('invalid_input');
    const digest = await digestOf({ tool: 'selftest', scenario });
    const ref: AuditRef = { via, request_id: input.request_id };
    return this.storage.transactionSync(() => {
      const replay = this.requests.replay(input.request_id, digest);
      if (replay.kind === 'replay') return replay.result as Outcome<{ item: ItemRef }>;
      if (replay.kind === 'conflict') return refused('request_conflict');
      const state = this.state();
      const outcome =
        state.policy === null
          ? this.refuse(existing(ref), 'policy_unavailable')
          : this.switches.effective('mcp_command', state) === 'off'
            ? this.refuse(existing(ref), 'switch_off')
            : this.resetSelftest(ref, scenario, now);
      this.requests.remember(input.request_id, digest, 'exempt', outcome, now);
      return outcome;
    });
  }

  /** The reset of ops_selftest, its connection's checks passed (in the caller's transaction). */
  private resetSelftest(ref: AuditRef, scenario: SelftestScenario, now: number): Outcome<{ item: ItemRef }> {
    const evidence = selftestEvidence(scenario);
    const signature = JSON.stringify([SELFTEST_CODE, scenario, now]);
    const call: AuditCall = { ref, item: null, op: 'selftest', now };
    let item = this.inbox.find(HOME_SOURCE, SELFTEST_CODE);
    if (item === null) {
      if (this.inbox.count() >= ITEMS_MAX && !this.inbox.evict(now)) return this.refuse(call, 'not_available');
      item = this.inbox.create(
        {
          app: HOME_SOURCE,
          code: SELFTEST_CODE,
          object: '',
          severity: 'info',
          signature,
          evidence,
          linked_to: null,
          linked_until: null,
        },
        now,
      );
    } else {
      this.storage.sql.exec('DELETE FROM ops_runs WHERE item = ?', item.number);
      this.leases.release(item.number);
      item = this.inbox.update(item, {
        state: 'new',
        etag: newEtag(),
        severity: 'info',
        signature,
        active: true,
        opened_at: now,
        critical_at: null,
        last_seen: now,
        state_at: now,
        attempts: [],
        harmless_until: null,
        shelved_until: null,
        reason: null,
        evidence,
        plan: null,
        approved: null,
        owner_note: null,
        expects: [],
        linked_to: null,
        linked_until: null,
      });
    }
    this.audit({ ...call, item: item.number }, { scenario }, 'ok');
    return { ok: true, item: itemRef(item) };
  }

  // ---- what Home reads of them ----------------------------------------------------------------------------

  /** The brief's facts of the guardrails: the changes in effect and the agent's health. */
  briefFacts(now: number): {
    changes: ActiveChange[];
    health: Pick<HealthFacts, 'last_round' | 'round_running' | 'agent_stopped' | 'agent_missing'>;
  } {
    const rows: LedgerRow[] = this.ledger.inEffect(now, ITEMS_MAX);
    const changes: ActiveChange[] = rows.map((row) => ({
      id: row.run_id,
      app: sourceOf(row.app),
      op: row.op,
      until: row.undo === 'expires' ? effectEnd(row) : null,
      undo: row.via === 'home' ? 'home' : row.undo,
    }));
    for (const [name, stored] of Object.entries(this.switches.stored())) {
      if (stored.via !== 'home')
        changes.push({
          id: `switch-${name}`,
          app: HOME_SOURCE,
          op: `${name}_${stored.value}`,
          until: null,
          undo: 'home',
        });
    }
    const last = this.leases.lastFinished(now);
    return {
      changes,
      health: {
        last_round: last === null ? null : { result: last.outcome, at: last.ended_at ?? last.expires_at },
        round_running: this.leases.holder(now) !== null,
        agent_stopped: this.switches.effective('agent_mode', this.state()) !== 'allow_t1',
        agent_missing: agentMissing(this.switches, this.readRows, this.state(), now),
      },
    };
  }
}
