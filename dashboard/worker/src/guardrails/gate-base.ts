/**
 * The guardrails' types and the base of Guardrails (gate.ts): its stores and the checks every write shares. Guardrails
 * is split by layer, each class over the one before: GuardBase (this file), GuardRepair (gate-repair.ts: what Home does
 * by an error's card, and `/ops`), GuardOwner (gate-owner.ts: `/ops-owner`'s decisions and commands) and Guardrails
 * (gate.ts: Home's pages and what Home reads). gate.ts re-exports what other modules import.
 */

import { recordAudit, type AuditRef, type ReadRows } from '../items/audit.ts';
import { cardOf, keyOf, type Cards } from '../items/cards.ts';
import type { Refusal } from '../items/machine.ts';
import { ITEMS_MAX, OPEN_STATES, parseItemId, type Item, type Scalar } from '../items/schema.ts';
import type { ItemStorage, ItemStore } from '../items/store.ts';
import type { ActiveChange } from '../items/brief.ts';
import type { OpsPolicy, PolicyState } from '../ops-policy.ts';
import type { RegistryDef } from '../registry-types.ts';
import { repairRoot } from '../repair-root.ts';
import type { SignalCard } from '../signal-cards.ts';
import type { PasskeyProofs, PasskeyPurpose, ProofRefusal } from '../passkeys.ts';
import type { MergedScopeEnv, ScopeFetch } from './fix-grant.ts';
import { Requests } from './idempotency.ts';
import { Ledger, type LedgerRow } from './ledger.ts';
import { Leases } from './lease.ts';
import { sourceOf, type Offered } from './rules.ts';
import { HOME_PATH, type GuardRefusal, type RunState } from './schema.ts';
import { Switches, type DocStore, type StoredSwitch, type SwitchName, type SwitchValue } from './switches.ts';
import { observedAfter, runVerdict, type RunVerdict } from './verify.ts';
import type { FixWake } from './wake.ts';

export type GuardCode = GuardRefusal | Refusal | ProofRefusal | 'item_not_found' | 'item_changed';

export interface Refused {
  readonly ok: false;
  readonly code: GuardCode;
  /** Where on Home the owner can do it instead (a relative path), for what only Home takes. */
  readonly home_path?: string;
}

export type Outcome<T extends object = object> = ({ readonly ok: true } & T) | Refused;

/** An item as a write answers it: what the next write must carry. */
export interface ItemRef {
  readonly id: string;
  readonly etag: string;
  readonly state: Item['state'];
}

/** The owner's word on an item: a step is done, a question's answer, a note, set it aside, or close it. */
export type OwnerDecision =
  | { readonly kind: 'owner_done' }
  | { readonly kind: 'answer'; readonly yes: boolean }
  | { readonly kind: 'note'; readonly note: string }
  | { readonly kind: 'shelve'; readonly until: number }
  | { readonly kind: 'close'; readonly reason: string };

export interface DecideInput {
  readonly request_id: string;
  readonly item_id: string;
  readonly etag: string;
  readonly decision: OwnerDecision;
  /** The owner's passkey proof on Home for exactly this decision, where it takes one (gate-owner.ts proofDecision). */
  readonly proof?: string;
}

/** Home's switch to `value`; up takes the owner's passkey proof for exactly it. */
export interface SwitchInput {
  readonly request_id: string;
  readonly setting: unknown;
  readonly value: unknown;
  readonly proof?: string;
}

/** Home's undo of a change in effect, with the owner's passkey proof for exactly it. */
export interface UndoInput {
  readonly request_id: string;
  readonly change_id: unknown;
  readonly proof?: string;
}

export interface CommandInput {
  readonly request_id: string;
  readonly command: unknown;
}

/** One of an item's operations: how the queue (../op-queue.ts) left it, and whether it helped (verify.ts). */
export interface RunView {
  readonly run_id: string;
  /** The app it ran in, as an item source (Home's own: `dashboard`). */
  readonly app: string;
  readonly op: string;
  readonly state: RunState;
  readonly code: string | null;
  readonly at: number;
  readonly finished_at: number | null;
  readonly effect_until: number | null;
  readonly counters: Readonly<Record<string, number>>;
  readonly verify: RunVerdict;
}

/** An item with what its error's card says of it, the open items that follow from it, and its newest operations. */
export interface ItemDetail {
  readonly item: Item;
  readonly card: SignalCard | null;
  readonly joined: readonly Item[];
  readonly runs: readonly RunView[];
  /** Where a change for it most likely belongs (repair-root.ts); null: no app's. */
  readonly root: string | null;
}

/** A switch as Home's pages show it: the value in effect, and the one stored and why. */
export interface SwitchView {
  readonly name: SwitchName;
  readonly value: SwitchValue;
  readonly stored: StoredSwitch | null;
}

/** A change in effect as Home's pages show it: `undoable` when Home can undo it now (undoChange). */
export interface HomeChange extends ActiveChange {
  readonly undoable: boolean;
}

/** What Home's pages read of the guardrails: the switches and the changes in effect. */
export interface HomeFacts {
  readonly switches: readonly SwitchView[];
  readonly changes: readonly HomeChange[];
}

export interface GuardDeps {
  readonly storage: ItemStorage;
  readonly readRows: ReadRows;
  readonly docs: DocStore;
  readonly inbox: ItemStore;
  /** HomeState's loaded policy state. */
  readonly policy: () => PolicyState;
  /** The registry in force (the private apps' cards join it with the settings). */
  readonly registry: () => RegistryDef;
  /** The private registration entries' app directories (`private/<dir>`) by entry id (../private-catalog.ts). */
  readonly fixRoots?: Readonly<Record<string, string>>;
  /** The owner's passkey proofs (../passkeys.ts Passkeys); without them every proof is unknown. */
  readonly proofs?: PasskeyProofs;
  /** Optional 64-hex Ed25519 seed (OPS_FIX_GRANT_KEY) used to sign Ops-Fix-Grant trailers. */
  readonly fixGrantKey?: string | undefined;
  /** The wakes of the repair runs (wake.ts); absent: only their own schedule starts one. */
  readonly wake?: FixWake;
  /** Optional public GitHub config used for post-merge commit scope verification. */
  readonly mergedScopeEnv?: MergedScopeEnv | undefined;
  /** Optional fetch override for post-merge commit scope verification (tests). */
  readonly scopeFetch?: ScopeFetch | undefined;
}

const NO_WAKES: FixWake = { seen: () => undefined };

const NO_PROOFS: PasskeyProofs = { consumeProof: () => 'proof_unknown' };

/** A Home write's proof as its caller hashed it before the transaction: none given, or its hash (null: not a proof at all). */
export type ProofInput = { readonly hash: string | null } | null;

/** A guarded call as its audit rows record it: the caller's reference, the item it names (null: none), its operation and time. */
export interface AuditCall {
  readonly ref: AuditRef;
  readonly item: number | null;
  readonly op: string;
  readonly now: number;
}

/** The end of a run's expected signals, and the run (expect). */
interface Expecting {
  readonly until: number;
  readonly runId: string;
}

/** The newest operations an item's reads carry. */
export const ITEM_RUNS_MAX = 4;

export const refused = (code: GuardCode, home = false): Refused =>
  home ? { ok: false, code, home_path: HOME_PATH } : { ok: false, code };

export const itemRef = (item: Item): ItemRef => ({ id: item.id, etag: item.etag, state: item.state });

export const isObject = (value: unknown): boolean =>
  typeof value === 'object' && value !== null && !Array.isArray(value);

export abstract class GuardBase {
  protected readonly storage: ItemStorage;

  protected readonly readRows: ReadRows;

  protected readonly docs: DocStore;

  protected readonly inbox: ItemStore;

  protected readonly state: () => PolicyState;

  private readonly registryNow: () => RegistryDef;

  private readonly fixRoots: Readonly<Record<string, string>>;

  private readonly proofs: PasskeyProofs;

  protected readonly fixGrantKey?: string | undefined;

  protected readonly wake: FixWake;

  protected readonly mergedScopeEnv?: MergedScopeEnv | undefined;

  protected readonly scopeFetch?: ScopeFetch | undefined;

  readonly leases: Leases;

  readonly ledger: Ledger;

  readonly requests: Requests;

  readonly switches: Switches;

  constructor(deps: GuardDeps) {
    this.storage = deps.storage;
    this.readRows = deps.readRows;
    this.docs = deps.docs;
    this.inbox = deps.inbox;
    this.state = deps.policy;
    this.registryNow = deps.registry;
    this.fixRoots = deps.fixRoots ?? {};
    this.proofs = deps.proofs ?? NO_PROOFS;
    this.fixGrantKey = deps.fixGrantKey;
    this.wake = deps.wake ?? NO_WAKES;
    this.mergedScopeEnv = deps.mergedScopeEnv;
    this.scopeFetch = deps.scopeFetch;
    this.leases = new Leases(deps.storage.sql, deps.readRows);
    this.ledger = new Ledger(deps.storage.sql, deps.readRows, deps.registry());
    this.requests = new Requests(deps.storage.sql, deps.readRows);
    this.switches = new Switches(deps.docs);
  }

  // ---- shared ----------------------------------------------------------------------------------------------

  protected get registry(): RegistryDef {
    return this.registryNow();
  }

  protected get cards(): Cards {
    return this.registry.signals;
  }

  protected cardOf(item: Pick<Item, 'app' | 'code'>): SignalCard | undefined {
    return cardOf(this.cards, item.app, item.code);
  }

  protected audit({ ref, item, op, now }: AuditCall, params: Readonly<Record<string, Scalar>>, result: string): void {
    recordAudit(this.storage.sql, { at: now, ref, item, op, params, result, verify: null });
  }

  /** Records a refusal of the call and answers it. */
  protected refuse(call: AuditCall, code: GuardCode, home = false): Refused {
    this.audit(call, {}, code);
    return refused(code, home);
  }

  /** A request only Home may make, through `name`'s connection: lowers its switch when the policy says so. */
  protected forbidden(name: SwitchName, now: number): void {
    this.switches.trigger(name, 'forbidden_request', this.state(), now);
  }

  /**
   * Why the owner's passkey proof does not take `purpose` (null: it does, and is spent): none given is
   * `passkey_required`, one that is not a proof at all `proof_unknown`, else the proof's own check, which spends it.
   */
  protected proofDenied(proof: ProofInput, purpose: PasskeyPurpose, now: number): GuardCode | null {
    if (proof === null) return 'passkey_required';
    if (proof.hash === null) return 'proof_unknown';
    const check = this.proofs.consumeProof(proof.hash, purpose, now);
    return check === 'ok' ? null : check;
  }

  protected validPolicy(): OpsPolicy | null {
    return this.state().policy;
  }

  /** The open items (or those in `states`), by number. */
  protected items(states: readonly Item['state'][] = OPEN_STATES): Item[] {
    return this.inbox.list({ states, limit: ITEMS_MAX });
  }

  /** The open items that follow from `item`: they go when it does. */
  protected joinedTo(item: Pick<Item, 'app' | 'code'>): Item[] {
    return this.items().filter((other) => other.cause === keyOf(item.app, item.code));
  }

  /** Records the expected signals of `op` on `item` until `until`, as run `runId`'s (their time follows its end). */
  protected expect(item: Item, op: Offered, { until, runId }: Expecting, now: number): void {
    const signals = op.def.expected_signals.map((signal) => ({ app: signal.source, code: signal.code }));
    if (signals.length > 0) this.inbox.expect(item.number, signals, until, now, runId);
  }

  /**
   * Whether a run of `op`'s timed operation on `target` ending at `until` would end its pause in force sooner (docs/design.md
   * §12): the app takes the newest run's end in place of the pause, so a sooner one loosens it; a pause in force ends
   * at its own time, as only a shed has an undo. A shed is the queue's to refuse (override_active); Home's own
   * operations hold no pause another run replaces.
   */
  protected shortensPause(op: Offered, target: string | null, until: number | null, now: number): boolean {
    if (until === null || op.def.method === 'set_guard' || op.def.method === 'home') return false;
    const end = this.ledger.pauseEnd(op.policy.app, op.policy.op, target, now);
    return end !== null && end > until;
  }

  /** Whether `run` helped `item`: its condition is gone, as Home read it after the run ended (verify.ts). */
  protected verdict(run: LedgerRow, item: Item): RunVerdict {
    return runVerdict(
      run,
      item,
      observedAfter(this.docs, this.registry, item.app, item.code, run.finished_at ?? run.at),
    );
  }

  /** The item's newest operations, newest first. */
  protected runsOf(item: Item): RunView[] {
    return this.ledger.runsOf(item.number, ITEM_RUNS_MAX).map((run) => ({
      run_id: run.run_id,
      app: sourceOf(run.app),
      op: run.op,
      state: run.state,
      code: run.code,
      at: run.at,
      finished_at: run.finished_at,
      effect_until: run.effect_until,
      counters: run.counters,
      verify: this.verdict(run, item),
    }));
  }

  /** The item in full, as every connection and Home's pages read it. */
  itemDetail(itemId: string): Outcome<ItemDetail> {
    const number = parseItemId(itemId);
    if (number === null) return refused('invalid_input');
    const item = this.inbox.get(number);
    if (item === null) return refused('item_not_found');
    return {
      ok: true,
      item,
      card: this.cardOf(item) ?? null,
      joined: this.joinedTo(item),
      runs: this.runsOf(item),
      root: repairRoot(item, this.fixRoots),
    };
  }
}
