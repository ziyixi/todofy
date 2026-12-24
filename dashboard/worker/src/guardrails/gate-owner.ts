/**
 * GuardOwner (see gate-base.ts for the layers of Guardrails): the owner's item read and decisions (`/ops-owner` and
 * Home), and `/ops-owner`'s commands: tightening, the undo of a change in effect and an owner's question.
 */

import type { AuditRef } from '../items/audit.ts';
import { decide, type ItemEvent } from '../items/machine.ts';
import {
  checkNote,
  HOME_ASKS,
  isId,
  isSource,
  ITEMS_MAX,
  NO_EVIDENCE,
  OPEN_STATES,
  openAsk,
  parseItemId,
  type Item,
  type Via,
} from '../items/schema.ts';
import type { OpsPolicy } from '../ops-policy.ts';
import { hashProof, type ProofDecision } from '../passkeys.ts';
import { HOUR_MS } from '../time.ts';
import { capHit, ownerCapHit, type OwnerClass } from './caps.ts';
import { cappedUntil, parseCommand, type OwnerCommand } from './command.ts';
import {
  isObject,
  itemRef,
  refused,
  type AuditCall,
  type CommandInput,
  type DecideInput,
  type ItemDetail,
  type ItemRef,
  type Outcome,
  type OwnerDecision,
  type ProofInput,
} from './gate-base.ts';
import { GuardRepair } from './gate-repair.ts';
import { appOfSource, HOME_APP, HOME_SOURCE, isHomeOnly, lookupOp, OWNER_QUESTION } from './rules.ts';
import { SWITCH_ORDER } from './switches.ts';
import { newId, sha256 } from './tokens.ts';
import { capDayStart } from './windows.ts';

/** Whether an owner's decision is well formed: one of the kinds. */
function decisionValid(decision: OwnerDecision | null): decision is OwnerDecision {
  return decision !== null && ['owner_done', 'answer', 'note', 'shelve', 'close'].includes(decision.kind);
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

export abstract class GuardOwner extends GuardRepair {
  /** `/ops-owner`'s ops_item_get: the item with its card, what follows from it, and its newest operations. */
  ownerItem(via: Via, itemId: string): Outcome<ItemDetail> {
    if (via !== 'ops_owner' && via !== 'home') return refused('connection_not_allowed');
    if (via === 'ops_owner' && this.switches.effective('mcp_command', this.state()) === 'off')
      return refused('switch_off');
    return this.itemDetail(itemId);
  }

  // ---- /ops-owner: decisions and commands ---------------------------------------------------------------------

  /**
   * ops_decide, and the owner's decision on Home, on one item: the step is done, an answer to its question, a note, set
   * it aside, or close it. Home's own takes the passkey where `proofDecision` says so, spent after every other check.
   */
  async decide(via: Via, input: DecideInput, now: number): Promise<Outcome<{ item: ItemRef }>> {
    if (via !== 'ops_owner' && via !== 'home') return refused('connection_not_allowed');
    if (!isObject(input)) return refused('invalid_input');
    if (input.proof !== undefined && (via !== 'home' || typeof input.proof !== 'string'))
      return refused('invalid_input');
    const number = parseItemId(input.item_id);
    const decision: OwnerDecision | null = isObject(input.decision) ? input.decision : null;
    if (number === null || !isId(input.request_id) || typeof input.etag !== 'string' || !decisionValid(decision))
      return refused('invalid_input');
    const digest = await digestOf({ tool: 'decide', item_id: input.item_id, etag: input.etag, decision });
    // The proof is not part of the request's digest: a repeat of the same request with another proof answers the first result.
    const proof = await proofInput(input.proof);
    const ref: AuditRef = { via, request_id: input.request_id };
    return this.storage.transactionSync(() => {
      const replay = this.requests.replay(input.request_id, digest);
      if (replay.kind === 'replay') return replay.result as Outcome<{ item: ItemRef }>;
      if (replay.kind === 'conflict') return refused('request_conflict');
      // Home's own writes count towards none of the owner's caps (they are `/ops-owner`'s).
      const kind: OwnerClass =
        via === 'home'
          ? 'exempt'
          : decision.kind === 'close' || decision.kind === 'shelve'
            ? 'close_or_shelve'
            : 'other';
      const outcome = this.decided({ ref, item: number, op: decision.kind, now }, input.etag, decision, {
        kind,
        proof,
      });
      this.requests.remember(input.request_id, digest, kind, outcome, now);
      return outcome;
    });
  }

  private decided(
    call: AuditCall & { readonly item: number },
    etag: string,
    decision: OwnerDecision,
    { kind, proof }: { readonly kind: OwnerClass; readonly proof: ProofInput },
  ): Outcome<{ item: ItemRef }> {
    const { ref, now } = call;
    const state = this.state();
    const { policy } = state;
    const assistant = ref.via === 'ops_owner';
    const command = this.switches.effective('mcp_command', state);
    if (assistant && command !== 'allow')
      return this.refuse(call, command === 'off' ? 'switch_off' : 'switch_read_only');
    if (policy === null) return this.refuse(call, 'policy_unavailable');
    const item = this.inbox.get(call.item);
    if (item === null) return this.refuse(call, 'item_not_found');
    if (item.etag !== etag) return this.refuse(call, 'item_changed');
    const via = assistant ? 'ops_owner' : 'home';
    const event: ItemEvent =
      decision.kind === 'answer' || decision.kind === 'owner_done' ? { ...decision, via } : decision;
    const proving = this.proofDecision(item, decision);
    if (proving !== null) {
      // What the inbox would refuse is refused before Home is named, and before the proof is spent.
      const dry = decide(item, event, 'owner', now, this.inbox.policy());
      if (!dry.ok) return this.refuse(call, dry.code);
      // The owner asks in the wrong place: refused with Home's path, the switch kept.
      if (assistant) return this.refuse(call, 'home_only', true);
      const denied = this.proofDenied(proof, { kind: 'decide', item: item.id, decision: proving }, now);
      if (denied !== null) return this.refuse(call, denied);
    }
    if (assistant && ownerCapHit(policy, this.requests.counts(capDayStart(policy.policy, now)), kind))
      return this.refuse(call, 'cap_exhausted');
    const outcome = this.inbox.step(item, event, ref, now);
    if (!outcome.ok) return refused(outcome.code);
    // An item put away holds no repair back: the lock of the run that had it ends with it.
    if (!OPEN_STATES.includes(outcome.item.state)) this.leases.end(call.item, now);
    this.assign(outcome.item, now);
    return { ok: true, item: itemRef(outcome.item) };
  }

  /**
   * What the owner's passkey signs for `decision` on `item`, which only Home then takes; null when it needs none: a yes
   * to wider access or to deleting data, and closing or setting aside an error that costs something now, or whose step
   * only the owner can take.
   */
  proofDecision(item: Item, decision: Pick<OwnerDecision, 'kind'> & { yes?: boolean }): ProofDecision | null {
    if (decision.kind === 'answer') {
      const asked = openAsk(item)?.ask;
      return decision.yes === true && asked !== undefined && HOME_ASKS.includes(asked) ? 'yes' : null;
    }
    if (decision.kind !== 'close' && decision.kind !== 'shelve') return null;
    const card = this.cardOf(item);
    // By the card and the question, not by who has it now: a note gives it to the repair run and changes neither.
    const theirs = card?.loss === 'now' || card?.repair === 'owner' || openAsk(item) !== null;
    return item.active && theirs ? decision.kind : null;
  }

  /** Whether `decision` on the item takes the owner's passkey, and the inbox would take it at `now`. */
  protected decisionOpen(itemId: string, decision: ProofDecision, now: number): boolean {
    const number = parseItemId(itemId);
    const item = number === null ? null : this.inbox.get(number);
    if (item === null || this.validPolicy() === null) return false;
    const events = {
      yes: { kind: 'answer', yes: true, via: 'home' },
      close: { kind: 'close', reason: 'owner' },
      shelve: { kind: 'shelve', until: now + 1 },
    } as const satisfies Readonly<Record<ProofDecision, ItemEvent>>;
    const event = events[decision];
    return this.proofDecision(item, event) === decision && decide(item, event, 'owner', now, this.inbox.policy()).ok;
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
    if (ownerCapHit(policy, this.requests.counts(capDayStart(policy.policy, now)), kind))
      return this.refuse(call, 'cap_exhausted');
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
    if (capHit(policy, this.ledger.counts(capDayStart(policy.policy, now), app, command.op), found.op.policy))
      return this.refuse(call, 'cap_exhausted');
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
      kind: 'run',
      app,
      op: command.op,
      tier: found.op.policy.tier,
      undo: def.undo,
      target: null,
      until,
      params: { until },
      undo_of: null,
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
    if (change === null || !this.ledger.holds(change, now)) return this.refuse(call, 'change_not_found');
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
      kind: 'undo',
      app: change.app,
      op: change.op,
      tier: change.tier,
      undo: change.undo,
      target: change.target,
      until: null,
      params: {},
      undo_of: change.run_id,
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
}
