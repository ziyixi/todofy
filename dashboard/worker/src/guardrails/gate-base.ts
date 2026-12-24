/**
 * The guardrails' types and the base of Guardrails (gate.ts): its stores and the checks every write shares. Guardrails
 * is split by layer, each class over the one before: GuardBase (this file), GuardRound (gate-round.ts: `/ops`, the
 * round and the fix runs), GuardOwner (gate-owner.ts: `/ops-owner`'s decisions and commands) and Guardrails (gate.ts:
 * Home's pages, its self-test item and what Home reads). gate.ts re-exports what other modules import.
 */

import { recordAudit, type AuditRef, type ReadRows } from '../items/audit.ts';
import type { ItemEvent, Refusal } from '../items/machine.ts';
import { isSelftest, type FixPlan, type Item, type PlanOption, type Scalar, type Via } from '../items/schema.ts';
import type { ItemStorage, ItemStore } from '../items/store.ts';
import { isSecurityCode, type ActiveChange, type HealthFacts } from '../items/brief.ts';
import { securityOf, type Disposition, type OpsPolicy, type PolicyRule, type PolicyState } from '../ops-policy.ts';
import type { RegistryDef } from '../registry-types.ts';
import type { FixSplits } from '../fix-splits.ts';
import type { FixScope } from '../repo-layout.ts';
import type { PasskeyProofs, PasskeyPurpose, ProofRefusal } from '../passkeys.ts';
import { DAY_MS } from '../time.ts';
import { agentCapHit, type OwnerClass } from './caps.ts';
import { hoursOf } from './fingerprint.ts';
import type { MergedScopeEnv, ScopeFetch } from './fix-grant.ts';
import { Requests } from './idempotency.ts';
import { Ledger, type LedgerRow } from './ledger.ts';
import { Leases } from './lease.ts';
import {
  appOfSource,
  attemptsAllowed,
  isHomeOnly,
  lookupOp,
  opAppOf,
  OWNER_QUESTION,
  ruleOf,
  runtimeOps,
  sourceOf,
  targetOf,
  touchesGuarded,
  type Offered,
} from './rules.ts';
import { HOME_PATH, type GuardRefusal, type RunState } from './schema.ts';
import { Suggestions, type Suggestion } from './suggestions.ts';
import {
  Switches,
  type DocStore,
  type IncidentName,
  type IncidentsDoc,
  type StoredSwitch,
  type SwitchName,
  type SwitchValue,
} from './switches.ts';
import { DecisionTokens, newId } from './tokens.ts';
import { CLEARED, observedAfter, runVerdict, type RunVerdict, type VerifySpec } from './verify.ts';
import type { FixWake } from './wake.ts';
import { capDayStart } from './windows.ts';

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

export interface LeaseRef {
  readonly lease_id: string;
  readonly token: string;
}

export type CheckinInput =
  | { readonly action: 'start' }
  | (LeaseRef & { readonly action: 'end'; readonly outcome: string; readonly suggestions?: readonly string[] });

export interface RunInput extends LeaseRef {
  readonly item_id: string;
  readonly etag: string;
  readonly rule_id: string;
  readonly op_id: string;
  /** A T2 proposal's fix plan, its options without ids (fingerprint.ts sealPlan); the recommendation is the rule's. */
  readonly plan?: unknown;
}

export type AgentEvent =
  | { readonly kind: 'start' }
  | { readonly kind: 'fixed' }
  | { readonly kind: 'harmless'; readonly reason: string }
  | { readonly kind: 'escalate'; readonly plan: unknown }
  | { readonly kind: 'verified' }
  | { readonly kind: 'verify_failed' };

export interface UpdateInput extends LeaseRef {
  readonly item_id: string;
  readonly etag: string;
  readonly rule_id?: string;
  readonly event: AgentEvent;
}

export interface FixReportInput {
  readonly lock_id: string;
  readonly token: string;
  readonly item_id: string;
  readonly etag: string;
  readonly result: 'merged' | 'ci_failed' | 'failed' | 'explained';
  /** The new diagnosis when the fix gives up (always for `failed`, for `ci_failed` at the policy's last one). */
  readonly plan?: unknown;
  /** The merged commit (an id): the audit's `fix_merged` row records it. */
  readonly commit?: string;
  /** For `explained`: why no change of the run's own is needed (items/machine.ts EXPLAINED_REASONS). */
  readonly reason?: string;
  /** For `explained`: the days the item stays set aside, at most the policy's shelving maximum. */
  readonly days?: number;
  /** The pull request that merged the fix, or that explains the item. */
  readonly pull_request?: number;
}

export type OwnerDecision =
  | { readonly kind: 'approve'; readonly plan_id: string; readonly fingerprint: string; readonly token?: string }
  | { readonly kind: 'reject'; readonly note?: string }
  | { readonly kind: 'shelve'; readonly until: number }
  | { readonly kind: 'close'; readonly reason: string }
  | { readonly kind: 'owner_done' };

export interface DecideInput {
  readonly request_id: string;
  readonly item_id: string;
  readonly etag: string;
  readonly decision: OwnerDecision;
  /** Home's approval: the owner's passkey proof (VerifyPasskeyAssertion) for exactly it; no other write carries one. */
  readonly proof?: string;
}

/** Home's switch to `value`; up takes the owner's passkey proof for exactly it. */
export interface SwitchInput {
  readonly request_id: string;
  readonly setting: unknown;
  readonly value: unknown;
  readonly proof?: string;
}

/** Home's clearing of one of the guardrails' incidents, with the owner's passkey proof for exactly it. */
export interface ClearInput {
  readonly request_id: string;
  readonly incident: unknown;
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

export interface SelftestInput {
  readonly request_id: string;
  /** One of selftest.ts SELFTEST_SCENARIOS. */
  readonly scenario: unknown;
  /** The agent's round (its lease and token); the owner's reset has none. */
  readonly lease_id?: string;
  readonly token?: string;
}

/**
 * An item's signal as Home last looked, beside its plan: the plan's words may describe an earlier cause, or a condition
 * that is gone (`active` false, its evidence's `recovered` time says since when).
 */
export type ItemSignal = Pick<Item, 'app' | 'code' | 'opened_at' | 'active' | 'last_seen' | 'evidence'>;

/** A fix plan handed to a fix run, with the item's lock: the approved option and the files it may touch. */
export interface FixAssignment {
  readonly item: ItemRef;
  readonly signal: ItemSignal;
  readonly approved: Pick<PlanOption, 'plan_id' | 'version' | 'fingerprint' | 'summary' | 'scope'>;
  readonly conclusion: FixPlan['conclusion'];
  readonly root_cause: FixPlan['root_cause'];
  readonly lock: { readonly lock_id: string; readonly token: string; readonly expires_at: number };
  readonly public_grant?: string;
  readonly private_grant?: string;
}
/**
 * One item waiting for the owner that a fix run may only explain (ops_fix_report `explained`): Home may not approve its
 * change itself, so the run never changes code for it.
 */
export interface ExplainAssignment {
  readonly item: ItemRef;
  readonly signal: ItemSignal;
  readonly app: string;
  readonly code: string;
  /** When the item opened (or opened again): a run compares it with the merges and branches of that time. */
  readonly opened_at: number;
  readonly conclusion: FixPlan['conclusion'];
  readonly root_cause: FixPlan['root_cause'];
  /** What the plan recommends, which Home may not approve itself. */
  readonly recommendation: PlanOption['summary'];
  readonly lock: { readonly lock_id: string; readonly token: string; readonly expires_at: number };
}

/** ops_fix_list's handout: the fixes, the items to explain, and the rounds' suggestions no run took yet (absent: none). */
export interface FixHandout {
  readonly fixes: FixAssignment[];
  readonly explain: ExplainAssignment[];
  readonly suggestions?: Suggestion[];
}

/**
 * The owner's view of an item (`/ops-owner`'s ops_item_get): every item in full, the security class's too (`security`:
 * only Home decides it, so each of its options is `home_only` and it takes no token), with the agent's view beside.
 */
export interface OwnerItemView {
  readonly id: string;
  readonly security: boolean;
  readonly etag: string;
  readonly app: string;
  readonly code: string;
  readonly severity: Item['severity'];
  readonly state: Item['state'];
  readonly plan: FixPlan | null;
  readonly owner_note: Item['owner_note'];
  /** The options the owner may approve; `home_only`: only on Home. */
  readonly approvable: readonly {
    readonly plan_id: string;
    readonly fingerprint: string;
    readonly home_only: boolean;
  }[];
  readonly token: { readonly token: string; readonly expires_at: number } | null;
  /** The item as the agent reads it: its evidence, the rule that applies, the attempts it leaves and its newest runs. */
  readonly detail: AgentItemView;
}

/** One of an item's runs as the agent reads it: how the queue (../op-queue.ts) left it, and its verification (verify.ts). */
export interface AgentRunView {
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

/** The agent's view of an item (`/ops`'s ops_item_get): its evidence, the rule that applies and the owner's note. */
export interface AgentItemView {
  readonly item: Item;
  readonly rule: PolicyRule | null;
  /** The automatic attempts left under the rule within the attempt window. */
  readonly attempts_left: number;
  /** Its newest runs (ITEM_RUNS_MAX), newest first. */
  readonly runs: readonly AgentRunView[];
  /** What a code change for it may name and Home still approve itself (repo-layout.ts fixScopeOf); null: unknown. */
  readonly fix_scope: FixScope | null;
}

/**
 * Home's view of an item (its pages): the whole item, the security class's too, its newest runs with their
 * verification, and for each plan option whether the owner may approve it now and with which passkey purpose.
 */
export interface HomeItemView {
  readonly item: Item;
  readonly security: boolean;
  readonly runs: readonly AgentRunView[];
  /** The options the owner may approve now (none outside needs_owner, never an owner-only one); `home_only`: purpose `home_op`. */
  readonly approvable: readonly {
    readonly plan_id: string;
    readonly fingerprint: string;
    readonly home_only: boolean;
  }[];
  /** The open incidents Home's own item stands for (clearIncident): none for any other item. */
  readonly incidents: readonly IncidentName[];
}

/** A switch as Home's pages show it: the value in effect, the one stored and why, and what keeps it from going up. */
export interface SwitchView {
  readonly name: SwitchName;
  readonly value: SwitchValue;
  readonly stored: StoredSwitch | null;
  readonly blocked_by: readonly IncidentName[];
}

/** A change in effect as Home's pages show it: `undoable` when Home can undo it now (undoChange). */
export interface HomeChange extends ActiveChange {
  readonly undoable: boolean;
}

/** What Home's pages read of the guardrails: the switches, the open incidents, the changes in effect and the agent's health. */
export interface HomeFacts {
  readonly switches: readonly SwitchView[];
  readonly incidents: IncidentsDoc;
  readonly changes: readonly HomeChange[];
  readonly health: Pick<HealthFacts, 'last_round' | 'round_running' | 'agent_stopped' | 'agent_missing'>;
}

export interface GuardDeps {
  readonly storage: ItemStorage;
  readonly readRows: ReadRows;
  readonly docs: DocStore;
  readonly inbox: ItemStore;
  /** HomeState's loaded policy state. */
  readonly policy: () => PolicyState;
  readonly registry: RegistryDef;
  /** The private registration entries' app directories (`private/<dir>`) by entry id (../private-catalog.ts). */
  readonly fixRoots?: Readonly<Record<string, string>>;
  /** The splits in force of the private apps' directories (../fix-splits.ts), for a private item's scope. */
  readonly fixSplits?: () => FixSplits;
  /** The owner's passkey proofs (../passkeys.ts Passkeys); without them every proof is unknown. */
  readonly proofs?: PasskeyProofs;
  /** Optional 64-hex Ed25519 seed (OPS_FIX_GRANT_KEY) used to sign Ops-Fix-Grant trailers. */
  readonly fixGrantKey?: string | undefined;
  /** The wakes of the fix runs (wake.ts); absent: only the policy's windows let one take work. */
  readonly wake?: FixWake;
  /** Optional public GitHub config used for post-merge commit scope verification. */
  readonly mergedScopeEnv?: MergedScopeEnv | undefined;
  /** Optional fetch override for post-merge commit scope verification (tests). */
  readonly scopeFetch?: ScopeFetch | undefined;
}

const NO_WAKES: FixWake = { open: () => false, seen: () => undefined };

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

/** What ops_run read before its transaction: the call, the item as it was, the rule that applied, the plan sealed. */
export interface RunAsk {
  readonly input: RunInput;
  readonly number: number;
  readonly before: Item | null;
  readonly rule: PolicyRule | null;
  readonly sealed: FixPlan | null;
}

/** An agent rule's disposition that ops_run takes: its T1 operation or its T2 proposal. */
export type RunDisposition = Extract<Disposition, { kind: 't1_op' | 't2_proposal' }>;

/**
 * ops_run's operation and item once they pass (runTaken, in its transaction, the round's write checked): an operation
 * of the catalog (one outside it is a T3 request, never the agent's), the item unchanged, and the rule that applies
 * naming it. A Home-only operation the rule does not name is a request only Home may make, of any app's.
 */
export interface RunTaken {
  readonly item: Item;
  readonly rule: PolicyRule;
  readonly what: RunDisposition;
  readonly app: string;
  readonly op: Offered;
}

/**
 * ops_run's run once its bounds pass (runBounds): the item's state, the target, the rule's attempts, the caps, an
 * opposite operation, a proposal's plan (the machine's own judgement of it, before anything is written) and a pause in
 * force. Its target, kind, end and the runtime operations the rule allows.
 */
export interface RunBounds {
  readonly target: string | null;
  readonly kind: 'run' | 'proposal';
  readonly until: number | null;
  readonly allowed: Set<string>;
}

/** An agent's take of `op` on `item` in round (or lock) `leaseId`, as the caps and attempts count it. */
interface Take {
  readonly item: Item;
  readonly op: Offered;
  readonly leaseId: string;
}

/** ops_item_update's event on the item as the transaction read it, the rule that applies and the plan sealed. */
export interface UpdateAsk {
  readonly input: UpdateInput;
  readonly event: AgentEvent;
  readonly item: Item;
  readonly rule: PolicyRule | null;
  readonly sealed: FixPlan | null;
}

/**
 * The machine's event of an agent's update (updateStep), and the rule's proposal it carries (null: none). An owner's
 * question is diagnosed, never judged harmless, and any other cited rule must be the one that applies; only an approved
 * runtime operation, which Home ran, is fixed this way (the agent's own runs are ops_run's); a verification waits for
 * the item's last run to end and for Home to read its condition again (verify.ts). An escalation's plan is sealed,
 * within the rule's bounds, and when it is the rule's proposal, one the caps allow.
 */
export interface UpdateStep {
  readonly machine: ItemEvent;
  readonly proposal: Offered | null;
}

/**
 * A fix run's report of failure (fixFailed), its item and new plan: failed with a new plan, or at the policy's last CI
 * failure, which voids the approval whatever the report carries (a run that only gives up needs its plan). Without a
 * new diagnosis Home takes, a capped item returns to the owner with the plan it had: its runtime operations were
 * checked when it was written, and an approval checks them against the rule again. A merge (the item waits for its
 * verification) or an explanation (the inbox bounds its time by the policy's shelving maximum, items/machine.ts) is
 * fixEnded's. Either way the lock is released.
 */
export interface FixFailure {
  readonly input: FixReportInput;
  readonly item: Item;
  readonly sealed: FixPlan | null;
  readonly failures: number;
}

/** The end of a run's expected signals, and the run (expect). */
interface Expecting {
  readonly until: number;
  readonly runId: string;
}

/**
 * An owner's decision as decide read it before its transaction. In it (decided): `/ops-owner`'s switch, the item
 * unchanged, a security item Home's for every decision (`/ops-owner` reads it in full, its etag too, so one that names
 * it is refused with Home's path and the switch kept), the owner's caps, and a critical condition still present; then a rejection (with the
 * owner's relayed note), shelving, close or "done" (on Home a close or shelving takes the passkey), or an approval.
 */
export interface Deciding {
  readonly via: Via;
  readonly number: number;
  readonly etag: string;
  readonly decision: OwnerDecision;
  readonly before: Item | null;
  readonly holds: boolean;
  readonly tokenHash: string | null;
  readonly proof: ProofInput;
  readonly kind: OwnerClass;
}

/** An owner's approval. */
export type Approve = Extract<OwnerDecision, { kind: 'approve' }>;

/**
 * An approval past its checks (approvalChecked): Home-only options stay Home's; every approval on Home takes the
 * owner's passkey (spent last, approved), `/ops-owner`'s its one-time token. The approval, its run and the run's audit record the rule the option is checked against
 * (docs/design.md §14, Approval). On Home the passkey's proof is for exactly this option: the item, the option's id and
 * fingerprint, and whether only Home takes it; what the inbox would refuse is refused before the proof is spent.
 */
export interface ApprovalChecked {
  readonly ok: true;
  readonly option: PlanOption;
  readonly rule: PolicyRule | null;
  readonly approval: AuditCall;
  readonly run: ApprovedRun | null;
}

/**
 * An approval's run of a runtime operation (approvedRun): one the rule allows on a target the item names, verified when
 * it must be, with no opposite operation, its end within the rule's bound and no pause in force it would shorten.
 */
export interface ApprovedRun {
  readonly offered: Offered;
  readonly target: string | null;
  readonly until: number | null;
}

export const refused = (code: GuardCode, home = false): Refused =>
  home ? { ok: false, code, home_path: HOME_PATH } : { ok: false, code };

export function options(plan: FixPlan | null): PlanOption[] {
  return plan === null ? [] : [plan.recommendation, ...plan.alternatives];
}

/** How a `verify` of `run`'s rule judges it (a rule without one, an owner's approval's: `cleared`). */
export function verifyOf(policy: OpsPolicy, run: LedgerRow): VerifySpec {
  const what = policy.rules.find((rule) => rule.id === run.rule_id)?.disposition;
  return what?.kind === 't1_op' ? what.verify : CLEARED;
}

/**
 * Whether `item` is of the security class: by its rules (any marked `security`), by its code's name where none covers
 * it; without a valid policy every item is (its rules are unknown, so nothing shows more than the policy let it).
 */
export function securityClass(policy: OpsPolicy | null, item: Item): boolean {
  return policy === null || (securityOf(policy, item.app, item.code) ?? isSecurityCode(item.code));
}

/**
 * Whether approving `option` of `item` is Home's only: a Home-only operation, any operation of an owner's question, or
 * a code change that touches a guarded path (or names no file, which a checked plan never does).
 */
export function approvalHomeOnly(policy: OpsPolicy | null, item: Item, option: PlanOption): boolean {
  if (option.type === 'code_change')
    return policy === null || option.scope.length === 0 || touchesGuarded(policy, option.scope);
  if (option.type !== 'runtime_op') return false;
  return item.code === OWNER_QUESTION || policy === null || isHomeOnly(policy, appOfSource(option.target), option.op);
}

/**
 * The most hours `app`'s `op` may run for under `rule`: its bound, within a `t2_proposal` rule's own hours for the
 * rule's operation (ops_run's proposal takes them; any plan naming that operation and its approval keep within them).
 */
export function hoursBound(rule: PolicyRule | null, app: string, op: string, bound: number | null): number | null {
  const what = rule?.disposition;
  if (
    rule === null ||
    bound === null ||
    what?.kind !== 't2_proposal' ||
    what.op !== op ||
    opAppOf(rule) !== app ||
    what.hours === null
  )
    return bound;
  return Math.min(what.hours, bound);
}

export abstract class GuardBase {
  protected readonly storage: ItemStorage;

  protected readonly readRows: ReadRows;

  protected readonly docs: DocStore;

  protected readonly inbox: ItemStore;

  protected readonly state: () => PolicyState;

  protected readonly registry: RegistryDef;
  protected readonly fixRoots: Readonly<Record<string, string>>;
  protected readonly fixSplits: () => FixSplits;

  private readonly proofs: PasskeyProofs;

  protected readonly fixGrantKey?: string | undefined;

  protected readonly wake: FixWake;

  protected readonly mergedScopeEnv?: MergedScopeEnv | undefined;

  protected readonly scopeFetch?: ScopeFetch | undefined;

  readonly leases: Leases;

  readonly ledger: Ledger;

  readonly tokens: DecisionTokens;

  readonly requests: Requests;

  readonly switches: Switches;

  readonly suggestions: Suggestions;

  constructor(deps: GuardDeps) {
    this.storage = deps.storage;
    this.readRows = deps.readRows;
    this.docs = deps.docs;
    this.inbox = deps.inbox;
    this.state = deps.policy;
    this.registry = deps.registry;
    this.fixRoots = deps.fixRoots ?? {};
    this.fixSplits = deps.fixSplits ?? (() => ({}));
    this.proofs = deps.proofs ?? NO_PROOFS;
    this.fixGrantKey = deps.fixGrantKey;
    this.wake = deps.wake ?? NO_WAKES;
    this.mergedScopeEnv = deps.mergedScopeEnv;
    this.scopeFetch = deps.scopeFetch;
    this.leases = new Leases(deps.storage.sql, deps.readRows);
    this.ledger = new Ledger(deps.storage.sql, deps.readRows, deps.registry);
    this.tokens = new DecisionTokens(deps.storage.sql, deps.readRows);
    this.requests = new Requests(deps.storage.sql, deps.readRows);
    this.switches = new Switches(deps.docs);
    this.suggestions = new Suggestions(deps.docs);
  }

  // ---- shared ----------------------------------------------------------------------------------------------

  protected audit({ ref, item, op, now }: AuditCall, params: Readonly<Record<string, Scalar>>, result: string): void {
    recordAudit(this.storage.sql, { at: now, ref, item, op, params, result, verify: null });
  }

  /** Records a refusal of the call and answers it. */
  protected refuse(call: AuditCall, code: GuardCode, home = false): Refused {
    this.audit(call, {}, code);
    return refused(code, home);
  }

  /** A request only Home (or the owner, for a T3) may make, through `name`'s connection: lowers it when the policy says so. */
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

  /** A cap used up through `name`'s connection: lowers it when the policy says so, and opens Home's item. */
  protected exhausted(name: SwitchName, now: number): void {
    this.switches.trigger(name, 'cap_exhausted', this.state(), now);
    this.switches.incident(name === 'agent_mode' ? 'agent_cap' : 'owner_cap', now);
  }

  /**
   * The agent's write check: a running lease of the caller's, and the agent mode `allow_t1` (`read_only` too on Home's
   * self-test item).
   */
  protected agentWrite(lease: LeaseRef, tokenHash: string, now: number, selftest: boolean): GuardCode | null {
    const held = this.leases.check(lease.lease_id, tokenHash, now);
    if (held !== 'ok') return held;
    const mode = this.switches.effective('agent_mode', this.state());
    return mode === 'allow_t1' || (selftest && mode === 'read_only')
      ? null
      : mode === 'off'
        ? 'agent_off'
        : 'agent_read_only';
  }

  protected validPolicy(): OpsPolicy | null {
    return this.state().policy;
  }

  /** The `<target>:<op>` keys a plan for `item` may recommend now. */
  protected allowedOps(policy: OpsPolicy, item: Item): Set<string> {
    return runtimeOps(policy, this.registry, item, ruleOf(policy, item, this.inbox.openCodes(item)));
  }

  /**
   * Checks a sealed plan's runtime options against what the rule allows and their bounds: only `hours` for an
   * operation that expires, within its bound (hoursBound: the item's `rule`'s own for its proposal's operation); no
   * parameters for any other option.
   */
  protected planBounded(policy: OpsPolicy, plan: FixPlan, rule: PolicyRule | null): boolean {
    return options(plan).every((option) => {
      const hours = hoursOf(option.params);
      if (option.type !== 'runtime_op') return hours === null;
      if (hours === 'invalid') return false;
      const app = appOfSource(option.target);
      const found = lookupOp(policy, this.registry, app, option.op);
      if (!found.ok) return hours === null;
      const bound = hoursBound(rule, app, option.op, found.op.def.until_max_hours);
      return hours === null || (bound !== null && hours <= bound);
    });
  }

  /**
   * The operation of the item's `t2_proposal` rule that a plan names, or null: such a plan is the rule's proposal,
   * whichever write carries it (ops_run, ops_item_update's escalate, a fix run's new plan), so it is bounded and counted
   * as one (proposalDenied, recordProposal).
   */
  protected proposalOp(policy: OpsPolicy, rule: PolicyRule | null, plan: FixPlan): Offered | null {
    const what = rule?.disposition;
    if (rule === null || what?.kind !== 't2_proposal') return null;
    const app = opAppOf(rule);
    if (
      !options(plan).some(
        (option) => option.type === 'runtime_op' && option.op === what.op && option.target === sourceOf(app),
      )
    )
      return null;
    const found = lookupOp(policy, this.registry, app, what.op);
    return found.ok ? found.op : null;
  }

  /** Why a proposal (`take`) under `rule` is refused, as ops_run's: its attempts, the round's cap. */
  protected proposalDenied(policy: OpsPolicy, take: Take, rule: PolicyRule, now: number): GuardCode | null {
    const { item, op } = take;
    if (targetOf(op.def, item) === undefined) return 'target_missing';
    if (
      this.ledger.attempts(item.number, rule.id, now - policy.policy.attempts.window_days * DAY_MS) >=
      attemptsAllowed(policy, rule)
    )
      return 'attempts_exhausted';
    return this.capHit(policy, take, 'proposal', now) ? 'cap_exhausted' : null;
  }

  /**
   * Whether the agent's `kind` of `op` on `item` in round (or lock) `leaseId` passes a cap; a used-up cap lowers the agent
   * mode and opens Home's item. Home's self-test item's take only their operation's own day (a proposal none), and
   * never lower a switch: they touch nothing real (selftest.ts).
   */
  protected capHit(policy: OpsPolicy, { item, op, leaseId }: Take, kind: 'run' | 'proposal', now: number): boolean {
    const counts = this.ledger.counts(capDayStart(policy.policy, now), leaseId, op.policy.app, op.policy.op);
    if (isSelftest(item)) return kind === 'run' && counts.op >= op.policy.agent_per_day;
    if (agentCapHit(policy, counts, op.policy, kind) === null) return false;
    this.exhausted('agent_mode', now);
    return true;
  }

  /** Records a proposal (`take`) under `rule` (an attempt, the round's), as ops_run does. */
  protected recordProposal({ item, op, leaseId }: Take, rule: PolicyRule, now: number): void {
    this.ledger.record({
      run_id: newId('op'),
      at: now,
      via: 'ops',
      lease_id: leaseId,
      request_id: null,
      item: item.number,
      rule_id: rule.id,
      kind: 'proposal',
      app: op.policy.app,
      op: op.policy.op,
      tier: op.policy.tier,
      undo: op.def.undo,
      target: targetOf(op.def, item) ?? null,
      until: null,
      params: {},
      undo_of: null,
      state: 'proposed',
      baseline: item.evidence.metrics,
    });
    this.inbox.recordAttempt(item.number, now);
  }

  /** Records expected signals of `op` (and the rule's) on `item` until `until`, as run `runId`'s (their time follows its end). */
  protected expect(item: Item, op: Offered, rule: PolicyRule | null, { until, runId }: Expecting, now: number): void {
    const own = rule?.disposition.kind === 't1_op' ? rule.disposition.expected_signals : [];
    const signals = [...op.def.expected_signals, ...own].map((signal) => ({ app: signal.source, code: signal.code }));
    const unique = [...new Map(signals.map((signal) => [`${signal.app}:${signal.code}`, signal])).values()];
    if (unique.length > 0) this.inbox.expect(item.number, unique, until, now, runId);
  }

  /**
   * Whether a run of `op`'s timed operation on `target` ending at `until` would end its pause in force sooner (docs/design.md
   * §12): the app takes the newest run's end in place of the pause, so a sooner one loosens it, which only an undo of Home's
   * may. A shed is the queue's to refuse (override_active); Home's own operations hold no pause another run replaces.
   */
  protected shortensPause(op: Offered, target: string | null, until: number | null, now: number): boolean {
    if (until === null || op.def.method === 'set_guard' || op.def.method === 'home') return false;
    const end = this.ledger.pauseEnd(op.policy.app, op.policy.op, target, now);
    return end !== null && end > until;
  }

  /**
   * `run`'s verdict on `item` (verify.ts): its rule's verify (`cleared` without a valid policy), on the condition as Home
   * read it after the run ended.
   */
  protected verdict(policy: OpsPolicy | null, run: LedgerRow, item: Item): RunVerdict {
    return runVerdict(
      run,
      item,
      policy === null ? CLEARED : verifyOf(policy, run),
      observedAfter(this.docs, this.registry, item.app, item.code, run.finished_at ?? run.at),
    );
  }

  /** The lease or lock that wrote the item's current plan (the audit's last plan write), or null. */
  private planWriter(item: number): string | null {
    return (
      this.readRows<{ lease_id: string | null }>(
        `SELECT lease_id FROM ops_audit WHERE item = ? AND op IN ('escalate','fix_failed') AND result = 'ok'
      ORDER BY at DESC, rowid DESC LIMIT 1`,
        item,
      )[0]?.lease_id ?? null
    );
  }

  /**
   * Whether the plan's writer is over by `now` (docs/design.md §14, Approval): the round that wrote it is past its lease
   * maximum, however early it ended, and no round holds the lease; a fix run's lock is past the end it was taken with,
   * however early it was released. Home cannot tell sessions apart, so neither ending a round nor checking in another
   * lets the session that proposed approve before then.
   */
  protected writerEnded(item: Item, now: number): boolean {
    const writer = this.planWriter(item.number);
    if (writer === null) return true;
    if (this.leases.holder(now) !== null) return false;
    const round = this.leases.get(writer);
    if (round !== null) return round.expires_at <= now;
    const lock = this.leases.lock(item.number);
    const until = lock?.lock_id === writer ? lock.expires_at : this.lockUntil(item.number, writer);
    return until === null || until <= now;
  }

  /** The end lock `lockId` on item `item` was taken with (its `fix_lock` audit row), or null. */
  private lockUntil(item: number, lockId: string): number | null {
    const params = this.readRows<{ params: string }>(
      "SELECT params FROM ops_audit WHERE item = ? AND lease_id = ? AND op = 'fix_lock' AND result = 'ok' LIMIT 1",
      item,
      lockId,
    )[0]?.params;
    const until: unknown = params === undefined ? undefined : (JSON.parse(params) as Record<string, unknown>).until;
    return typeof until === 'number' ? until : null;
  }
}
