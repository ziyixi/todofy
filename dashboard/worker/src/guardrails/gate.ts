/**
 * Home's server-side guardrails (docs/design.md §14): every write on the inbox, by Home itself, by the repair run
 * (`/ops`) and by the owner through the assistant (`/ops-owner`) or Home's pages, goes through here, and nothing it
 * decides comes from a call's arguments but bounded ids, codes and the texts of a report or a note. The connection
 * (`via`) is the caller's binding's, never an argument a role could claim. Each write runs in one SQLite transaction with
 * its audit row, a refused one included (one whose arguments are malformed writes nothing: `invalid_input`).
 *
 * - Home itself (gate-repair.ts `repair`, after each projection) gives every open item its handler by its error's card,
 *   runs the card's operation, and judges what was repaired. Its operations run under the agent switch, the policy's
 *   caps of the day and the opposite-operation block.
 * - `/ops` (the repair run): ops_fix_list hands out the items it has, each locked for it, and ops_fix_report says how
 *   each repair ended. It runs no operation, closes nothing and approves nothing.
 * - `/ops-owner` (the assistant): writes need the MCP command switch `allow` (lowering a switch works at `read_only` too)
 *   and a request id (idempotency.ts), and count towards the owner's caps. The owner's word on an item is that a step is
 *   done, an answer, a note, a shelve or a close; what widens access, deletes data or hides an error that costs something
 *   now is refused with Home's path. ops_command takes only tightening (command.ts).
 * - Home's pages (`home`, the owner behind Access, CSRF checked by the owner API): the same decisions, those the
 *   assistant may not pass on with the owner's passkey proof for exactly them (../passkeys.ts), spent last, after every
 *   other check passed; a switch down at once and up only with a proof (setSwitch); a change undone with a proof
 *   (undoChange: only the guard's shed has an undo, and undoing it relaxes); a batch of Storage's trash restored with one.
 *   Home's writes take request ids and count towards none of the owner's caps. purposeOpen tells the passkeys whether
 *   such an action could take a proof now, so that no proof is asked for one that could not.
 *
 * A request only Home may make lowers the command switch when the policy says so (switches.ts). Nothing here calls an
 * app: an accepted run waits `queued` in the ledger for the operation queue (../op-queue.ts), which runs it from
 * HomeState's Alarm.
 */

import type { AuditRef } from '../items/audit.ts';
import type { ActiveChange } from '../items/brief.ts';
import { isId, ITEMS_MAX, type Via } from '../items/schema.ts';
import type { PolicyState } from '../ops-policy.ts';
import { isStorageBatch, type PasskeyPurpose } from '../passkeys.ts';
import {
  isObject,
  refused,
  type AuditCall,
  type HomeChange,
  type HomeFacts,
  type Outcome,
  type ProofInput,
  type SwitchInput,
  type SwitchView,
  type UndoInput,
} from './gate-base.ts';
import { digestOf, GuardOwner, proofInput } from './gate-owner.ts';
import { effectEnd, type LedgerRow } from './ledger.ts';
import { HOME_SOURCE, lookupOp, sourceOf } from './rules.ts';
import { isSwitchName, isSwitchValue, SWITCH_ORDER, type SwitchName, type SwitchValue } from './switches.ts';
import { newId } from './tokens.ts';

export type {
  CommandInput,
  DecideInput,
  GuardCode,
  GuardDeps,
  HomeChange,
  HomeFacts,
  ItemDetail,
  ItemRef,
  Outcome,
  OwnerDecision,
  Refused,
  RunView,
  SwitchInput,
  SwitchView,
  UndoInput,
} from './gate-base.ts';
export { ITEM_RUNS_MAX } from './gate-base.ts';
export { TICKETS_MAX, type FixReportInput, type Ticket } from './gate-repair.ts';

export class Guardrails extends GuardOwner {
  // ---- Home's pages ---------------------------------------------------------------------------------------

  /**
   * Whether the Home action `purpose` names could take the owner's passkey proof now (../passkeys.ts asks before it
   * issues a challenge): a switch going up, a batch of Storage's trash while its restore is offered, a change in effect
   * Home can undo, a decision on an item that takes one. Any other purpose is not the guardrails' to judge (true).
   */
  purposeOpen(purpose: PasskeyPurpose, now: number): boolean {
    switch (purpose.kind) {
      case 'switch':
        return (
          isSwitchName(purpose.setting) &&
          isSwitchValue(purpose.setting, purpose.value) &&
          this.raising(purpose.setting, purpose.value, this.state())
        );
      case 'restore_trash':
        return this.restoreOffered();
      case 'undo': {
        const change = this.ledger.get(purpose.change);
        return change !== null && this.ledger.holds(change, now) && this.undoable(change);
      }
      case 'decide':
        return this.decisionOpen(purpose.item, purpose.decision, now);
      default:
        return true;
    }
  }

  /** What Home's pages read of the guardrails: the switches and the changes in effect. */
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
      changes,
    };
  }

  private switchView(name: SwitchName, state: PolicyState): SwitchView {
    return {
      name,
      value: this.switches.effective(name, state),
      stored: this.switches.stored()[name] ?? null,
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
   * Home's switch: down at once (as far as `value`, never above the value stored); up only with the owner's passkey proof
   * for exactly that switch and value. A repeated request id answers its first result.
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

  /** Whether the owner may ask for this one operation on Home, on no item. */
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
          kind: 'run',
          app: 'storage',
          op,
          tier: 'T2',
          undo: 'manual',
          target: batch,
          until: null,
          params: {},
          undo_of: null,
        });
        this.audit(call, { run_id }, 'ok');
        outcome = { ok: true, run_id };
      }
      this.requests.remember(request_id, digest, 'exempt', outcome, now);
      return outcome;
    });
  }

  // ---- what Home reads of them ----------------------------------------------------------------------------

  /**
   * The brief's facts of the guardrails: the changes in effect (a switch Home or a connection lowered among them), and
   * whether the switch keeps Home and the repair run from repairing.
   */
  briefFacts(now: number): { readonly changes: ActiveChange[]; readonly repairs_stopped: boolean } {
    const changes = this.ledger.inEffect(now, ITEMS_MAX).map((row): ActiveChange => ({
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
    return { changes, repairs_stopped: this.switches.effective('agent_mode', this.state()) !== 'allow_t1' };
  }
}
