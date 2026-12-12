/**
 * Home's server-side guardrails (docs/design.md §14, DESIGN 4.2 #2 to #9 and #11): every write of the ops agent
 * (`/ops`) and of the owner through Duet (`/ops-owner`) on the inbox goes through here, and nothing it decides comes
 * from a call's arguments but bounded ids and codes. The connection (`via`) is the caller's binding's, never an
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
 * `/ops-owner` (Duet): writes need the MCP command switch `allow` (lowering a switch works at `read_only` too) and a
 * request id (idempotency.ts), and count towards the owner's caps. An approval names the option's id and fingerprint
 * and spends a one-time token from the owner's item read; Home computes the fingerprint again against the item's
 * condition, waits until the round that wrote the plan is past its lease maximum (writerEnded), and refuses what only
 * Home takes (a Home-only operation, an owner's question's operation, a code change that touches a guarded path, a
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
import { recordAudit, type AuditRef, type ReadRows } from '../items/audit.ts';
import { decide, EXPLAINED_REASONS, type ItemEvent, type Refusal } from '../items/machine.ts';
import {
  checkNote,
  conditionRecovered,
  isCode,
  isId,
  isSelftest,
  isSource,
  ITEMS_MAX,
  NO_EVIDENCE,
  parseItemId,
  SELFTEST_CODE,
  type FixPlan,
  type Item,
  type PlanOption,
  type Scalar,
  type Via,
} from '../items/schema.ts';
import { newEtag, type ItemOutcome, type ItemStorage, type ItemStore } from '../items/store.ts';
import { isSecurityCode, type ActiveChange, type HealthFacts } from '../items/brief.ts';
import { securityOf, type OpsPolicy, type PolicyRule, type PolicyState } from '../ops-policy.ts';
import type { RegistryDef } from '../registry-types.ts';
import { hashProof, type PasskeyProofs, type PasskeyPurpose, type ProofRefusal } from '../passkeys.ts';
import { DAY_MS, HOUR_MS, MINUTE_MS } from '../time.ts';
import { agentCapHit, commandCapHit, ownerCapHit, type OwnerClass } from './caps.ts';
import { cappedUntil, parseCommand, type OwnerCommand } from './command.ts';
import { agentMissing, CAP_EXHAUSTED_CODE, OUT_OF_WINDOW_CODE, recentOutOfWindow } from './conditions.ts';
import { fingerprintHolds, hoursOf, optionOf, sealPlan } from './fingerprint.ts';
import { Requests } from './idempotency.ts';
import { effectEnd, inEffect, Ledger, type LedgerRow } from './ledger.ts';
import { Leases, ROUND_EXPIRED, ROUND_RUNNING, ROUNDS_PER_SLOT } from './lease.ts';
import {
  appOfSource,
  attemptsAllowed,
  citesRule,
  HOME_APP,
  HOME_SOURCE,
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
import { isSelftestScenario, selftestEvidence, type SelftestScenario } from './selftest.ts';
import {
  INCIDENT_NAMES,
  isIncidentName,
  isSwitchName,
  isSwitchValue,
  SWITCH_ORDER,
  Switches,
  type DocStore,
  type IncidentName,
  type IncidentsDoc,
  type StoredSwitch,
  type SwitchName,
  type SwitchValue,
} from './switches.ts';
import { DecisionTokens, isSecret, newId, newSecret, sha256 } from './tokens.ts';
import { CLEARED, observedAfter, runVerdict, type RunVerdict, type VerifySpec } from './verify.ts';
import { capDayStart, slotAt } from './windows.ts';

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
  { readonly action: 'start' } | (LeaseRef & { readonly action: 'end'; readonly outcome: string });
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

/** A fix plan handed to a fix run, with the item's lock: the approved option and the files it may touch. */
export interface FixAssignment {
  readonly item: ItemRef;
  readonly approved: Pick<PlanOption, 'plan_id' | 'version' | 'fingerprint' | 'summary' | 'scope'>;
  readonly conclusion: FixPlan['conclusion'];
  readonly root_cause: FixPlan['root_cause'];
  readonly lock: { readonly lock_id: string; readonly token: string; readonly expires_at: number };
}
/**
 * One item waiting for the owner that a fix run may only explain (ops_fix_report `explained`): Home may not approve its
 * change itself, so the run never changes code for it.
 */
export interface ExplainAssignment {
  readonly item: ItemRef;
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
}

/** The runs of an item the agent's view lists. */
export const ITEM_RUNS_MAX = 4;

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

/** Whether the latest verification of what a cleanup would delete is green; none exists yet. */
export type Verification = (app: string, op: string, target: string | null) => 'green' | 'red' | 'missing';
const NO_VERIFICATION: Verification = () => 'missing';
/** Operations that run only after a green verification of their object. */
const VERIFIED_OPS: ReadonlySet<string> = new Set(['storage:cleanup_by_manifest']);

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
/** An explanation lock's `approval` (lease.ts takeLock): it approves nothing, so no fix's CI failures carry over to it. */
const EXPLAIN_LOCK = 'explain';

/** An accepted operation's expected signals hold this long when it has no timed end. */
export const EXPECT_UNTIMED_MS = DAY_MS;

export interface GuardDeps {
  readonly storage: ItemStorage;
  readonly readRows: ReadRows;
  readonly docs: DocStore;
  readonly inbox: ItemStore;
  /** HomeState's loaded policy state. */
  readonly policy: () => PolicyState;
  readonly registry: RegistryDef;
  readonly verification?: Verification;
  /** The owner's passkey proofs (../passkeys.ts Passkeys); without them every proof is unknown. */
  readonly proofs?: PasskeyProofs;
}

const NO_PROOFS: PasskeyProofs = { consumeProof: () => 'proof_unknown' };

/** The code of Home's own item each incident opens (guardrails/conditions.ts); Home's pages link the incident to it. */
export const INCIDENT_ITEM: Readonly<Record<IncidentName, string>> = {
  out_of_window: OUT_OF_WINDOW_CODE,
  agent_cap: CAP_EXHAUSTED_CODE,
  owner_cap: CAP_EXHAUSTED_CODE,
};

/** A Home write's proof as its caller hashed it before the transaction: none given, or its hash (null: not a proof at all). */
type ProofInput = { readonly hash: string | null } | null;

async function proofInput(proof: string | undefined): Promise<ProofInput> {
  return proof === undefined ? null : { hash: await hashProof(proof) };
}

const refused = (code: GuardCode, home = false): Refused =>
  home ? { ok: false, code, home_path: HOME_PATH } : { ok: false, code };

/** Whether a call's argument is an object at all: JSON-parsed arguments may be null or a scalar anywhere. */
const isObject = (value: unknown): value is Record<string, unknown> => typeof value === 'object' && value !== null;

function itemRef(item: Item): ItemRef {
  return { id: item.id, etag: item.etag, state: item.state };
}

function options(plan: FixPlan | null): PlanOption[] {
  return plan === null ? [] : [plan.recommendation, ...plan.alternatives];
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

/**
 * The most hours `app`'s `op` may run for under `rule`: its bound, within a `t2_proposal` rule's own hours for the
 * rule's operation (ops_run's proposal takes them; any plan naming that operation and its approval keep within them).
 */
function hoursBound(rule: PolicyRule | null, app: string, op: string, bound: number | null): number | null {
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

/** A request's hash for its id (idempotency.ts): its fields, keys sorted, without the id. */
async function digestOf(value: unknown): Promise<string> {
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

export class Guardrails {
  private readonly storage: ItemStorage;
  private readonly readRows: ReadRows;
  private readonly docs: DocStore;
  private readonly inbox: ItemStore;
  private readonly state: () => PolicyState;
  private readonly registry: RegistryDef;
  private readonly verification: Verification;
  private readonly proofs: PasskeyProofs;
  readonly leases: Leases;
  readonly ledger: Ledger;
  readonly tokens: DecisionTokens;
  readonly requests: Requests;
  readonly switches: Switches;

  constructor(deps: GuardDeps) {
    this.storage = deps.storage;
    this.readRows = deps.readRows;
    this.docs = deps.docs;
    this.inbox = deps.inbox;
    this.state = deps.policy;
    this.registry = deps.registry;
    this.verification = deps.verification ?? NO_VERIFICATION;
    this.proofs = deps.proofs ?? NO_PROOFS;
    this.leases = new Leases(deps.storage.sql, deps.readRows);
    this.ledger = new Ledger(deps.storage.sql, deps.readRows);
    this.tokens = new DecisionTokens(deps.storage.sql, deps.readRows);
    this.requests = new Requests(deps.storage.sql, deps.readRows);
    this.switches = new Switches(deps.docs);
  }

  // ---- shared ----------------------------------------------------------------------------------------------

  private audit(
    ref: AuditRef,
    item: number | null,
    op: string,
    params: Readonly<Record<string, Scalar>>,
    result: string,
    now: number,
  ): void {
    recordAudit(this.storage.sql, { at: now, ref, item, op, params, result, verify: null });
  }

  /** Records a refusal of `op` and answers it. */
  private refuse(ref: AuditRef, item: number | null, op: string, now: number, code: GuardCode, home = false): Refused {
    this.audit(ref, item, op, {}, code, now);
    return refused(code, home);
  }

  /** A request only Home (or the owner, for a T3) may make, through `name`'s connection: lowers it when the policy says so. */
  private forbidden(name: SwitchName, now: number): void {
    this.switches.trigger(name, 'forbidden_request', this.state(), now);
  }

  /**
   * Why the owner's passkey proof does not take `purpose` (null: it does, and is spent): none given is
   * `passkey_required`, one that is not a proof at all `proof_unknown`, else the proof's own check, which spends it.
   */
  private proofDenied(proof: ProofInput, purpose: PasskeyPurpose, now: number): GuardCode | null {
    if (proof === null) return 'passkey_required';
    if (proof.hash === null) return 'proof_unknown';
    const check = this.proofs.consumeProof(proof.hash, purpose, now);
    return check === 'ok' ? null : check;
  }

  /** A cap used up through `name`'s connection: lowers it when the policy says so, and opens Home's item. */
  private exhausted(name: SwitchName, now: number): void {
    this.switches.trigger(name, 'cap_exhausted', this.state(), now);
    this.switches.incident(name === 'agent_mode' ? 'agent_cap' : 'owner_cap', now);
  }

  /**
   * The agent's write check: a running lease of the caller's, and the agent mode `allow_t1` (`read_only` too on Home's
   * self-test item).
   */
  private agentWrite(lease: LeaseRef, tokenHash: string, now: number, selftest: boolean): GuardCode | null {
    const held = this.leases.check(lease.lease_id, tokenHash, now);
    if (held !== 'ok') return held;
    const mode = this.switches.effective('agent_mode', this.state());
    return mode === 'allow_t1' || (selftest && mode === 'read_only')
      ? null
      : mode === 'off'
        ? 'agent_off'
        : 'agent_read_only';
  }

  private validPolicy(): OpsPolicy | null {
    return this.state().policy;
  }

  private dayStart(policy: OpsPolicy, now: number): number {
    return capDayStart(policy.policy, now);
  }

  /** The `<target>:<op>` keys a plan for `item` may recommend now. */
  private allowedOps(policy: OpsPolicy, item: Item): Set<string> {
    return runtimeOps(policy, this.registry, item, ruleOf(policy, item, this.inbox.openCodes(item)));
  }

  /**
   * Checks a sealed plan's runtime options against what the rule allows and their bounds: only `hours` for an
   * operation that expires, within its bound (hoursBound: the item's `rule`'s own for its proposal's operation); no
   * parameters for any other option.
   */
  private planBounded(policy: OpsPolicy, plan: FixPlan, rule: PolicyRule | null): boolean {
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
  private proposalOp(policy: OpsPolicy, rule: PolicyRule | null, plan: FixPlan): Offered | null {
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

  /** Why a proposal of `op` on `item` under `rule` in round (or lock) `leaseId` is refused, as ops_run's: its attempts, the round's cap. */
  private proposalDenied(
    policy: OpsPolicy,
    item: Item,
    rule: PolicyRule,
    op: Offered,
    leaseId: string,
    now: number,
  ): GuardCode | null {
    if (targetOf(op.def, item) === undefined) return 'target_missing';
    if (
      this.ledger.attempts(item.number, rule.id, now - policy.policy.attempts.window_days * DAY_MS) >=
      attemptsAllowed(policy, rule)
    )
      return 'attempts_exhausted';
    return this.capHit(policy, item, op, 'proposal', leaseId, now) ? 'cap_exhausted' : null;
  }

  /**
   * Whether the agent's `kind` of `op` on `item` in round (or lock) `leaseId` passes a cap; a used-up cap lowers the agent
   * mode and opens Home's item. Home's self-test item's take only their operation's own day (a proposal none), and
   * never lower a switch: they touch nothing real (selftest.ts).
   */
  private capHit(
    policy: OpsPolicy,
    item: Item,
    op: Offered,
    kind: 'run' | 'proposal',
    leaseId: string,
    now: number,
  ): boolean {
    const counts = this.ledger.counts(this.dayStart(policy, now), leaseId, op.policy.app, op.policy.op);
    if (isSelftest(item)) return kind === 'run' && counts.op >= op.policy.agent_per_day;
    if (agentCapHit(policy, counts, op.policy, kind) === null) return false;
    this.exhausted('agent_mode', now);
    return true;
  }

  /** Records a proposal of `op` on `item` under `rule` (an attempt, the round's), as ops_run does. */
  private recordProposal(item: Item, rule: PolicyRule, op: Offered, leaseId: string, now: number): void {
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
  private expect(item: Item, op: Offered, rule: PolicyRule | null, until: number, now: number, runId: string): void {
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
  private shortensPause(op: Offered, target: string | null, until: number | null, now: number): boolean {
    if (until === null || op.def.method === 'set_guard' || op.def.method === 'home') return false;
    const end = this.ledger.pauseEnd(op.policy.app, op.policy.op, target, now);
    return end !== null && end > until;
  }

  /** How a `verify` of `run`'s rule judges it (a rule without one, an owner's approval's: `cleared`). */
  private verifyOf(policy: OpsPolicy, run: LedgerRow): VerifySpec {
    const what = policy.rules.find((rule) => rule.id === run.rule_id)?.disposition;
    return what?.kind === 't1_op' ? what.verify : CLEARED;
  }

  /** `run`'s verdict on `item` (verify.ts): its rule's verify, on the condition as Home read it after the run ended. */
  private verdict(policy: OpsPolicy, run: LedgerRow, item: Item): RunVerdict {
    return runVerdict(
      run,
      item,
      this.verifyOf(policy, run),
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
  private writerEnded(item: Item, now: number): boolean {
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
      const hash = await sha256(input.token);
      return this.storage.transactionSync(() => {
        const ref: AuditRef = { via, lease_id: input.lease_id };
        const held = this.leases.check(input.lease_id, hash, now);
        if (held !== 'ok') return this.refuse(ref, null, 'checkin_end', now, held);
        this.leases.end(input.lease_id, input.outcome, now);
        this.audit(ref, null, 'checkin_end', { outcome: input.outcome }, 'ok', now);
        return { ok: true, lease_id: input.lease_id };
      });
    }
    const token = newSecret();
    const hash = await sha256(token);
    const leaseId = newId('l');
    return this.storage.transactionSync(() => {
      const ref: AuditRef = { via, lease_id: leaseId };
      const state = this.state();
      const policy = state.policy;
      if (policy === null) return this.refuse(ref, null, 'checkin_start', now, 'agent_off');
      this.leases.expire(now);
      const slot = this.leases.slot(policy.policy, now);
      if (slot === null) {
        // A lone check-in outside the windows (a late or repeated scheduled run) is only refused and audited; a second
        // within the span opens the incident and lowers the agent mode when the policy's triggers name it.
        if (recentOutOfWindow(this.readRows, now) > 0) {
          this.switches.incident('out_of_window', now);
          this.switches.trigger('agent_mode', 'out_of_window', state, now);
        }
        return this.refuse(ref, null, 'checkin_start', now, 'out_of_window');
      }
      if (this.switches.effective('agent_mode', state) === 'off')
        return this.refuse(ref, null, 'checkin_start', now, 'agent_off');
      if (this.leases.holder(now) !== null) return this.refuse(ref, null, 'checkin_start', now, 'lease_held');
      if (this.leases.checkIns(slot.at) >= ROUNDS_PER_SLOT)
        return this.refuse(ref, null, 'checkin_start', now, 'slot_used');
      const round = this.leases.start(policy.policy, leaseId, hash, slot.at, now);
      this.audit(ref, null, 'checkin_start', {}, 'ok', now);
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
    const ref: AuditRef = { via, lease_id: input.lease_id, rule_id: input.rule_id };
    return this.storage.transactionSync(() => {
      const denied = this.agentWrite(input, hash, now, before !== null && isSelftest(before));
      if (denied !== null) return this.refuse(ref, number, audited, now, denied);
      if (policy === null) return this.refuse(ref, number, audited, now, 'agent_off');
      // An operation outside the catalog is a T3 request: never the agent's.
      if (!policy.ops.some((op) => op.op === input.op_id)) {
        this.forbidden('agent_mode', now);
        return this.refuse(ref, number, audited, now, 'op_unknown');
      }
      const item = this.inbox.get(number);
      if (item === null) return this.refuse(ref, number, audited, now, 'item_not_found');
      if (item.etag !== input.etag || before?.etag !== item.etag)
        return this.refuse(ref, number, audited, now, 'item_changed');
      // A Home-only operation the rule that applies does not name is a request only Home may make, of any app's.
      if (!namesOp(rule, input.op_id) && policy.policy.home_only.ops.some((entry) => entry.op === input.op_id)) {
        this.forbidden('agent_mode', now);
        return this.refuse(ref, number, audited, now, 'home_only');
      }
      if (item.code === OWNER_QUESTION) return this.refuse(ref, number, audited, now, 'owner_question');
      if (rule === null || !citesRule(rule, input.rule_id))
        return this.refuse(ref, number, audited, now, 'rule_mismatch');
      const what = rule.disposition;
      if ((what.kind !== 't1_op' && what.kind !== 't2_proposal') || what.op !== input.op_id)
        return this.refuse(ref, number, audited, now, 'rule_mismatch');
      const app = opAppOf(rule);
      const found = lookupOp(policy, this.registry, app, input.op_id);
      if (!found.ok) return this.refuse(ref, number, audited, now, found.code);
      const op = found.op;
      if (what.kind === 't1_op' && isHomeOnly(policy, app, input.op_id)) {
        this.forbidden('agent_mode', now);
        return this.refuse(ref, number, audited, now, 'home_only');
      }
      if (item.state !== 'new' && item.state !== 'in_progress')
        return this.refuse(ref, number, audited, now, 'invalid_transition');
      const target = targetOf(op.def, item);
      if (target === undefined) return this.refuse(ref, number, audited, now, 'target_missing');
      const window = policy.policy.attempts.window_days * DAY_MS;
      if (this.ledger.attempts(item.number, rule.id, now - window) >= attemptsAllowed(policy, rule)) {
        return this.refuse(ref, number, audited, now, 'attempts_exhausted');
      }
      const kind = what.kind === 't1_op' ? 'run' : 'proposal';
      if (this.capHit(policy, item, op, kind, input.lease_id, now))
        return this.refuse(ref, number, audited, now, 'cap_exhausted');
      if (
        kind === 'run' &&
        this.ledger.reversedAt(app, input.op_id, target, now - policy.policy.opposite_op_block_hours * HOUR_MS) !== null
      ) {
        return this.refuse(ref, number, audited, now, 'opposite_op');
      }
      if (kind === 'proposal' && sealed === null) return this.refuse(ref, number, audited, now, 'plan_incomplete');
      if (kind === 'proposal' && sealed !== null && !this.planBounded(policy, sealed, rule))
        return this.refuse(ref, number, audited, now, 'invalid_input');
      const allowed = this.allowedOps(policy, item);
      if (kind === 'proposal') {
        // The machine's own judgement of the plan (its runtime operations among the rule's), before anything is written.
        const dry = decide({ ...item, state: 'in_progress' }, { kind: 'escalate', plan: sealed }, 'agent', now, {
          policy: this.inbox.policy(),
          runtime_ops: allowed,
        });
        if (!dry.ok) return this.refuse(ref, number, audited, now, dry.code);
      }
      const hours = what.hours ?? op.def.until_max_hours;
      // A proposal's run, and its end, come with the owner's approval.
      const until =
        kind === 'run' && op.def.undo === 'expires' && hours !== null
          ? now + Math.min(hours, op.def.until_max_hours ?? hours) * HOUR_MS
          : null;
      if (this.shortensPause(op, target, until, now)) return this.refuse(ref, number, audited, now, 'pause_in_force');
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
      this.audit(ref, item.number, input.op_id, { run_id: runId, ...(until === null ? {} : { until }) }, 'ok', now);
      this.inbox.recordAttempt(item.number, now);
      let current = item;
      if (current.state === 'new') {
        const started = this.inbox.step(current.number, current.etag, { kind: 'start' }, ref, now);
        if (!started.ok) throw new Error('guard_inconsistent');
        current = started.item;
      }
      const event: ItemEvent = kind === 'run' ? { kind: 'fixed' } : { kind: 'escalate', plan: sealed };
      const moved = this.inbox.step(current.number, current.etag, event, ref, now, { runtime_ops: allowed });
      // The checks above are the machine's own: a refusal here is a bug, and undoes the run's records too.
      if (!moved.ok) throw new Error('guard_inconsistent');
      if (kind === 'run') this.expect(moved.item, op, rule, until ?? now + EXPECT_UNTIMED_MS, now, runId);
      return { ok: true, item: itemRef(moved.item), run_id: runId, kind };
    });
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
      const denied = this.agentWrite(input, hash, now, before !== null && isSelftest(before));
      if (denied !== null) return this.refuse(ref, number, event.kind, now, denied);
      const policy = this.validPolicy();
      if (policy === null) return this.refuse(ref, number, event.kind, now, 'agent_off');
      const item = this.inbox.get(number);
      if (item === null) return this.refuse(ref, number, event.kind, now, 'item_not_found');
      if (item.etag !== input.etag || before?.etag !== item.etag)
        return this.refuse(ref, number, event.kind, now, 'item_changed');
      const rule = ruleOf(policy, item, this.inbox.openCodes(item));
      // An owner's question is diagnosed, never judged harmless; any other cited rule must be the one that applies.
      if (item.code === OWNER_QUESTION && event.kind === 'harmless')
        return this.refuse(ref, number, event.kind, now, 'owner_question');
      if (input.rule_id !== undefined || event.kind === 'harmless' || event.kind === 'escalate') {
        if (!citesRule(rule, input.rule_id)) return this.refuse(ref, number, event.kind, now, 'rule_mismatch');
      }
      // Only an approved runtime operation, which Home ran, is fixed this way; the agent's own runs are ops_run's.
      if (event.kind === 'fixed' && item.approved?.type !== 'runtime_op')
        return this.refuse(ref, number, event.kind, now, 'no_run');
      // A verification waits for the item's last run to end and for Home to read its condition again (verify.ts).
      const last =
        item.state === 'fixed_pending_verify' && (event.kind === 'verified' || event.kind === 'verify_failed')
          ? this.ledger.runsOf(item.number, 1)[0]
          : undefined;
      if (last !== undefined && this.verdict(policy, last, item) === 'pending')
        return this.refuse(ref, number, event.kind, now, 'verify_pending');
      let machine: ItemEvent;
      let proposal: Offered | null = null;
      switch (event.kind) {
        case 'escalate': {
          if (sealed === null) return this.refuse(ref, number, event.kind, now, 'plan_incomplete');
          if (!this.planBounded(policy, sealed, rule))
            return this.refuse(ref, number, event.kind, now, 'invalid_input');
          proposal = this.proposalOp(policy, rule, sealed);
          const denied =
            rule === null || proposal === null
              ? null
              : this.proposalDenied(policy, item, rule, proposal, input.lease_id, now);
          if (denied !== null) return this.refuse(ref, number, event.kind, now, denied);
          machine = { kind: 'escalate', plan: sealed };
          break;
        }
        case 'harmless':
          machine = { kind: 'harmless', reason: event.reason };
          break;
        default:
          machine = { kind: event.kind };
      }
      const outcome = this.inbox.step(number, item.etag, machine, ref, now, {
        runtime_ops: this.allowedOps(policy, item),
      });
      if (!outcome.ok) return refused(outcome.code);
      if (rule !== null && proposal !== null) this.recordProposal(item, rule, proposal, input.lease_id, now);
      const after = machine.kind === 'escalate' ? this.autoApprove(policy, outcome.item, now) : outcome.item;
      return { ok: true, item: itemRef(after) };
    });
  }

  // ---- Home's own approval of code changes -------------------------------------------------------------------

  /**
   * Home approves `item`'s code change itself when the policy's fix_run.auto_approve says so: the recommendation of its
   * plan, only a code change that touches no guarded path, on an item in needs_owner that is neither of the security
   * class nor Home's self-test, while the agent may act, and at most the attempts' count of such approvals per item
   * within their window (a fix that keeps failing comes back to the owner). The fix runs then take it like an owner's approval: in their windows, within the day's merges and the CI-failure limit, and
   * only inside the plan's scope (private/ops/prompts/fix-run.md, whose gates CI enforces). Returns the item as it is
   * afterwards; the caller's transaction holds it.
   */
  private autoApprove(policy: OpsPolicy, item: Item, now: number): Item {
    if (!policy.policy.fix_run.auto_approve || item.state !== 'needs_owner' || item.plan === null) return item;
    const option = item.plan.recommendation;
    if (option.type !== 'code_change' || isSelftest(item) || this.security(policy, item)) return item;
    if (this.approvalHomeOnly(policy, item, option)) return item;
    if (this.switches.effective('agent_mode', this.state()) !== 'allow_t1') return item;
    const since = now - policy.policy.attempts.window_days * DAY_MS;
    if (this.autoApprovals(item.number, since) >= policy.policy.attempts.max_per_item_rule) return item;
    const rule = ruleOf(policy, item, this.inbox.openCodes(item));
    const ref: AuditRef = { via: 'home', lease_id: newId('a'), ...(rule === null ? {} : { rule_id: rule.id }) };
    const outcome = this.inbox.systemStep(item.number, item.etag, { kind: 'auto_approve' }, ref, now);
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
   * most the day's merges left (handoutsUsed), each locked for the policy's lock maximum. An approval whose handouts
   * ended without a report FIX_UNREPORTED_MAX times is void instead: the item returns to the owner with its plan, so a
   * run that merges and never reports cannot take the same approval in every window. Never Home's self-test item: its
   * code change is synthetic (approved under its read-only exception), and it stays approved until its next reset.
   * With them, the items waiting for the owner a run may only explain (explainable, explainLocks).
   */
  async fixList(via: Via, now: number): Promise<Outcome<{ fixes: FixAssignment[]; explain: ExplainAssignment[] }>> {
    if (via !== 'ops') return refused('connection_not_allowed');
    const policy = this.validPolicy();
    // The code changes Home approves itself join the queue first: those written before the policy said so, and those a
    // fix run gave back with a new plan (within autoApprove's count per item).
    if (policy !== null && slotAt(policy.policy.windows.fix_run, policy.policy.time_zone, now) !== null)
      this.storage.transactionSync(() => {
        this.autoApproveWaiting(policy, now);
      });
    const waiting =
      policy === null
        ? []
        : this.readRows<{ number: number }>(
            "SELECT number FROM ops_items WHERE state = 'approved_pending_fix' AND NOT (app = ? AND code = ?) ORDER BY state_at, number",
            HOME_SOURCE,
            SELFTEST_CODE,
          ).map((row) => row.number);
    const owners = policy === null ? [] : this.explainable(now);
    const secrets = await Promise.all(
      [...waiting, ...owners].map(async () => {
        const token = newSecret();
        return { token, hash: await sha256(token), lock_id: newId('f') };
      }),
    );
    return this.storage.transactionSync(() => {
      const ref: AuditRef = { via, lease_id: secrets[0]?.lock_id ?? newId('f') };
      if (policy === null) return this.refuse(ref, null, 'fix_list', now, 'agent_off');
      const mode = this.switches.effective('agent_mode', this.state());
      if (mode !== 'allow_t1')
        return this.refuse(ref, null, 'fix_list', now, mode === 'off' ? 'agent_off' : 'agent_read_only');
      if (slotAt(policy.policy.windows.fix_run, policy.policy.time_zone, now) === null)
        return this.refuse(ref, null, 'fix_list', now, 'out_of_window');
      const locked = this.leases.locked(now);
      let left = policy.policy.fix_run.merges_per_day - this.handoutsUsed(this.dayStart(policy, now), now);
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
          item.approved === null
        )
          continue;
        const unreported = this.unreported(number, item.approved.at, now);
        if (unreported >= FIX_UNREPORTED_MAX) {
          // Void: back to the owner with the plan it had (its runtime operations were checked when it was written).
          const voidRef: AuditRef = { via, lease_id: newId('f') };
          const back = this.inbox.step(number, item.etag, { kind: 'fix_failed', plan: item.plan }, voidRef, now, {
            runtime_ops: planOps(item.plan),
          });
          if (!back.ok) throw new Error('guard_inconsistent');
          this.audit(voidRef, number, 'fix_lock', { count: unreported }, 'reports_missing', now);
          continue;
        }
        const approved = optionOf(item, item.approved.plan_id);
        if (approved === undefined) continue;
        const until = now + policy.policy.fix_run.item_lock_max_minutes * MINUTE_MS;
        this.leases.takeLock(number, secret.lock_id, secret.hash, item.approved.fingerprint, now, until);
        this.audit({ via, lease_id: secret.lock_id }, number, 'fix_lock', { until }, 'ok', now);
        fixes.push({
          item: itemRef(item),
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
      return { ok: true, fixes, explain };
    });
  }

  /**
   * The items in needs_owner a fix run may look at to explain, oldest first: neither Home's self-test nor an owner's
   * question, their condition still present (the brief lists them), and not looked at within EXPLAIN_EVERY_MS. Whether
   * each is of the security class or locked is judged in the handout's transaction (explainLocks).
   */
  private explainable(now: number): number[] {
    return this.readRows<{ number: number }>(
      `SELECT i.number FROM ops_items i WHERE i.state = 'needs_owner' AND NOT (i.app = ? AND i.code = ?) AND i.code != ?
      AND NOT EXISTS (SELECT 1 FROM ops_audit a WHERE a.item = i.number AND a.op = 'explain_lock' AND a.result = 'ok' AND a.at > ?)
      ORDER BY i.state_at, i.number LIMIT ?`,
      HOME_SOURCE,
      SELFTEST_CODE,
      OWNER_QUESTION,
      now - EXPLAIN_EVERY_MS,
      EXPLAIN_MAX * 2,
    ).map((row) => row.number);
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
        this.security(policy, item)
      )
        continue;
      const until = now + policy.policy.fix_run.item_lock_max_minutes * MINUTE_MS;
      this.leases.takeLock(number, secret.lock_id, secret.hash, EXPLAIN_LOCK, now, until);
      this.audit({ via: 'ops', lease_id: secret.lock_id }, number, 'explain_lock', { until }, 'ok', now);
      out.push({
        item: itemRef(item),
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
          WHERE f.item = l.item AND f.lease_id = l.lease_id AND f.op = 'fix_failed' AND f.result = 'ok'))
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
        AND NOT EXISTS (SELECT 1 FROM ops_audit r WHERE r.item = l.item AND r.lease_id = l.lease_id AND r.op IN ('fix_merged','ci_failed','fix_failed')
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
   * one was taken), whatever the window or the agent mode: merged (the item waits for its verification), a CI failure
   * (at the policy's last one the item returns to the owner, the approval void, with the new plan, or with the plan it
   * had when none Home takes comes with it: `plan_kept`), or failed with a new plan.
   */
  async fixReport(
    via: Via,
    input: FixReportInput,
    now: number,
  ): Promise<Outcome<{ item: ItemRef; ci_failures?: number; plan_kept?: true }>> {
    if (via !== 'ops') return refused('connection_not_allowed');
    if (!isObject(input)) return refused('invalid_input');
    const number = parseItemId(input.item_id);
    if (
      number === null ||
      !isId(input.lock_id) ||
      !isSecret(input.token) ||
      typeof input.etag !== 'string' ||
      !['merged', 'ci_failed', 'failed', 'explained'].includes(input.result) ||
      (input.commit !== undefined && !isId(input.commit)) ||
      (input.pull_request !== undefined && !(Number.isSafeInteger(input.pull_request) && input.pull_request > 0)) ||
      (input.result === 'explained' &&
        (typeof input.reason !== 'string' ||
          !(EXPLAINED_REASONS as readonly string[]).includes(input.reason) ||
          typeof input.days !== 'number' ||
          !Number.isSafeInteger(input.days) ||
          input.days < 1))
    ) {
      return refused('invalid_input');
    }
    const hash = await sha256(input.token);
    const before = this.inbox.get(number);
    const sealed = input.plan === undefined || before === null ? null : await sealPlan(input.plan, before);
    const ref: AuditRef = { via, lease_id: input.lock_id };
    return this.storage.transactionSync(() => {
      const policy = this.validPolicy();
      if (!this.leases.lastHandout(number, input.lock_id, hash))
        return this.refuse(ref, number, 'fix_report', now, 'lock_invalid');
      if (policy === null) return this.refuse(ref, number, 'fix_report', now, 'agent_off');
      const item = this.inbox.get(number);
      if (item === null) return this.refuse(ref, number, 'fix_report', now, 'item_not_found');
      if (item.etag !== input.etag || before?.etag !== item.etag)
        return this.refuse(ref, number, 'fix_report', now, 'item_changed');
      // An explanation lock only explains an item that waits for the owner, never one of the security class; a fix's lock
      // only reports on its approved item.
      const explaining = this.leases.lock(number)?.approval === EXPLAIN_LOCK;
      if (explaining !== (item.state === 'needs_owner') || (explaining && input.result !== 'explained'))
        return this.refuse(ref, number, 'fix_report', now, 'lock_invalid');
      if (explaining && this.security(policy, item)) return this.refuse(ref, number, 'fix_report', now, 'lock_invalid');
      const pullRequest = input.pull_request === undefined ? {} : { pull_request: input.pull_request };
      if (input.result === 'merged') {
        const merged = this.inbox.step(
          number,
          item.etag,
          { kind: 'fix_merged', ...(input.commit === undefined ? {} : { commit: input.commit }), ...pullRequest },
          ref,
          now,
        );
        if (merged.ok) this.leases.release(number);
        return merged.ok ? { ok: true, item: itemRef(merged.item) } : refused(merged.code);
      }
      if (input.result === 'explained') {
        // The inbox bounds the time by the policy's shelving maximum (items/machine.ts).
        const explained = this.inbox.step(
          number,
          item.etag,
          {
            kind: 'fix_explained',
            reason: input.reason ?? '',
            until: now + (input.days ?? 0) * DAY_MS,
            ...pullRequest,
          },
          ref,
          now,
        );
        if (explained.ok) this.leases.release(number);
        return explained.ok ? { ok: true, item: itemRef(explained.item) } : refused(explained.code);
      }
      const failures = (this.leases.lock(number)?.ci_failures ?? 0) + (input.result === 'ci_failed' ? 1 : 0);
      if (input.result === 'ci_failed' && failures < policy.policy.fix_run.ci_failures_max) {
        this.leases.ciFailed(number);
        this.audit(ref, number, 'ci_failed', { count: failures }, 'ok', now);
        return { ok: true, item: itemRef(item), ci_failures: failures };
      }
      // The policy's last CI failure voids the approval whatever the report carries; a run that only gives up needs its plan.
      const capped = input.result === 'ci_failed';
      const rule = ruleOf(policy, item, this.inbox.openCodes(item));
      const proposal = sealed === null ? null : this.proposalOp(policy, rule, sealed);
      const unplanned: GuardCode | null =
        sealed === null
          ? 'plan_incomplete'
          : !this.planBounded(policy, sealed, rule)
            ? 'invalid_input'
            : rule === null || proposal === null
              ? null
              : this.proposalDenied(policy, item, rule, proposal, input.lock_id, now);
      if (unplanned !== null && !capped) return this.refuse(ref, number, 'fix_failed', now, unplanned);
      let failed: ItemOutcome | null = null;
      if (sealed !== null && unplanned === null) {
        failed = this.inbox.step(number, item.etag, { kind: 'fix_failed', plan: sealed }, ref, now, {
          runtime_ops: this.allowedOps(policy, item),
        });
        if (failed.ok && rule !== null && proposal !== null)
          this.recordProposal(item, rule, proposal, input.lock_id, now);
      } else {
        this.audit(ref, number, 'fix_failed', {}, unplanned ?? 'plan_incomplete', now);
      }
      let kept = false;
      if (capped && failed?.ok !== true && item.plan !== null) {
        // Without a new diagnosis Home takes, the item returns to the owner with the plan it had: its runtime operations
        // were checked when it was written, and an approval checks them against the rule again.
        failed = this.inbox.step(number, item.etag, { kind: 'fix_failed', plan: item.plan }, ref, now, {
          runtime_ops: planOps(item.plan),
        });
        kept = failed.ok;
      }
      if (failed === null) return refused(unplanned ?? 'plan_incomplete');
      if (!failed.ok) return refused(failed.code);
      this.leases.release(number);
      if (capped) this.audit(ref, number, 'ci_failed', { count: failures }, 'ok', now);
      return {
        ok: true,
        item: itemRef(failed.item),
        ci_failures: failures,
        ...(kept ? { plan_kept: true as const } : {}),
      };
    });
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
   * An item as the agent reads it: the item, the rule that applies (none without a valid policy), the attempts it leaves
   * and its newest runs with their verification. The owner's read carries the same beside its plan.
   */
  private itemView(policy: OpsPolicy | null, item: Item, now: number): AgentItemView {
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
      verify:
        policy === null
          ? runVerdict(
              run,
              item,
              CLEARED,
              observedAfter(this.docs, this.registry, item.app, item.code, run.finished_at ?? run.at),
            )
          : this.verdict(policy, run, item),
    }));
    return {
      item,
      rule,
      attempts_left: policy === null || rule === null ? 0 : Math.max(attemptsAllowed(policy, rule) - used, 0),
      runs,
    };
  }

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
      const security = this.security(policy, item);
      const approvable =
        item.state !== 'needs_owner'
          ? []
          : options(item.plan)
              .filter((option) => option.type !== 'owner_only')
              .map((option) => ({
                plan_id: option.plan_id,
                fingerprint: option.fingerprint,
                home_only: security || this.approvalHomeOnly(policy, item, option),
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

  /**
   * Whether `item` is of the security class: by its rules (any marked `security`), by its code's name where none covers
   * it; without a valid policy every item is (its rules are unknown, so nothing shows more than the policy let it).
   */
  private security(policy: OpsPolicy | null, item: Item): boolean {
    return policy === null || (securityOf(policy, item.app, item.code) ?? isSecurityCode(item.code));
  }

  /**
   * Whether approving `option` of `item` is Home's only: a Home-only operation, any operation of an owner's question, or
   * a code change that touches a guarded path (or names no file, which a checked plan never does).
   */
  private approvalHomeOnly(policy: OpsPolicy | null, item: Item, option: PlanOption): boolean {
    if (option.type === 'code_change')
      return policy === null || option.scope.length === 0 || touchesGuarded(policy, option.scope);
    if (option.type !== 'runtime_op') return false;
    return item.code === OWNER_QUESTION || policy === null || isHomeOnly(policy, appOfSource(option.target), option.op);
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
    const kinds = ['approve', 'reject', 'shelve', 'close', 'owner_done'];
    if (
      number === null ||
      !isId(input.request_id) ||
      typeof input.etag !== 'string' ||
      decision === null ||
      !kinds.includes(decision.kind)
    ) {
      return refused('invalid_input');
    }
    if (
      decision.kind === 'approve' &&
      (!isId(decision.plan_id) ||
        typeof decision.fingerprint !== 'string' ||
        (decision.token !== undefined && !isSecret(decision.token)))
    )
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
      const outcome = this.decided(via, ref, number, input.etag, decision, before, holds, tokenHash, proof, kind, now);
      this.requests.remember(input.request_id, digest, kind, outcome.ok, outcome, now);
      return outcome;
    });
  }

  private decided(
    via: Via,
    ref: AuditRef,
    number: number,
    etag: string,
    decision: OwnerDecision,
    before: Item | null,
    holds: boolean,
    tokenHash: string | null,
    proof: ProofInput,
    kind: OwnerClass,
    now: number,
  ): Outcome<{ item: ItemRef; run_id?: string }> {
    const op = decision.kind;
    const state = this.state();
    const policy = state.policy;
    if (via === 'ops_owner') {
      const command = this.switches.effective('mcp_command', state);
      const selftest = command === 'read_only' && before !== null && isSelftest(before);
      if (command !== 'allow' && !selftest)
        return this.refuse(ref, number, op, now, command === 'off' ? 'switch_off' : 'switch_read_only');
    }
    if (policy === null) return this.refuse(ref, number, op, now, 'policy_unavailable');
    const item = this.inbox.get(number);
    if (item === null) return this.refuse(ref, number, op, now, 'item_not_found');
    if (item.etag !== etag || before?.etag !== item.etag) return this.refuse(ref, number, op, now, 'item_changed');
    // A security item is Home's for every decision. The owner reads it in full through Duet (ownerItem), its etag too,
    // so a decision that names it is the owner asking in the wrong place: refused with Home's path, the switch kept.
    if (via === 'ops_owner' && this.security(policy, item)) {
      return this.refuse(ref, number, op, now, 'security_home_only', true);
    }
    if (via === 'ops_owner' && ownerCapHit(policy, this.requests.counts(this.dayStart(policy, now)), kind)) {
      this.exhausted('mcp_command', now);
      return this.refuse(ref, number, op, now, 'cap_exhausted');
    }
    if (decision.kind === 'close' && via === 'ops_owner' && item.severity === 'critical' && item.active) {
      return this.refuse(ref, number, op, now, 'condition_present');
    }
    if (decision.kind !== 'approve') {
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
        const denied = this.decideDenied(item, event, proof, now);
        if (denied !== null) return this.refuse(ref, number, op, now, denied);
      }
      const outcome = this.inbox.step(number, item.etag, event, ref, now);
      return outcome.ok ? { ok: true, item: itemRef(outcome.item) } : refused(outcome.code);
    }
    const option = optionOf(item, decision.plan_id);
    if (via === 'ops_owner' && option !== undefined && this.approvalHomeOnly(policy, item, option)) {
      this.forbidden('mcp_command', now);
      return this.refuse(ref, number, op, now, 'home_only', true);
    }
    // Every approval on Home takes the owner's passkey (below, spent last); `/ops-owner`'s its one-time token. A cleanup's
    // verification is checked before either.
    if (via === 'home') {
      if (option !== undefined && this.unverified(policy, item, option))
        return this.refuse(ref, number, op, now, 'verification_missing');
    } else {
      if (tokenHash === null) return this.refuse(ref, number, op, now, 'token_invalid');
      const spent = this.tokens.spend(tokenHash, item.number, item.etag, now);
      if (spent !== 'ok') return this.refuse(ref, number, op, now, spent);
    }
    if (option === undefined) return this.refuse(ref, number, op, now, 'plan_not_found');
    if (option.fingerprint !== decision.fingerprint || !holds) return this.refuse(ref, number, op, now, 'plan_changed');
    if (!this.writerEnded(item, now)) return this.refuse(ref, number, op, now, 'proposal_open');
    // The approval, its run and the run's audit record the rule the option is checked against (docs/design.md §14, Approval).
    const rule = ruleOf(policy, item, this.inbox.openCodes(item));
    const approval: AuditRef = rule === null ? ref : { ...ref, rule_id: rule.id };
    let run: { offered: Offered; target: string | null; until: number | null } | null = null;
    if (option.type === 'runtime_op') {
      const app = appOfSource(option.target);
      const found = lookupOp(policy, this.registry, app, option.op);
      if (!found.ok) return this.refuse(approval, number, op, now, found.code);
      if (!runtimeOps(policy, this.registry, item, rule).has(`${option.target}:${option.op}`))
        return this.refuse(approval, number, op, now, 'rule_mismatch');
      const target = targetOf(found.op.def, item);
      if (target === undefined) return this.refuse(approval, number, op, now, 'target_missing');
      if (VERIFIED_OPS.has(`${app}:${option.op}`) && this.verification(app, option.op, target) !== 'green') {
        return this.refuse(approval, number, op, now, 'verification_missing');
      }
      if (
        this.ledger.reversedAt(app, option.op, target, now - policy.policy.opposite_op_block_hours * HOUR_MS) !== null
      ) {
        return this.refuse(approval, number, op, now, 'opposite_op');
      }
      const hours = hoursOf(option.params);
      const bound = hoursBound(rule, app, option.op, found.op.def.until_max_hours);
      const until =
        found.op.def.undo === 'expires' && bound !== null
          ? now + Math.min(typeof hours === 'number' ? hours : bound, bound) * HOUR_MS
          : null;
      if (this.shortensPause(found.op, target, until, now))
        return this.refuse(approval, number, op, now, 'pause_in_force');
      run = { offered: found.op, target, until };
    }
    // The passkey's proof is for exactly this option: the item, the option's id and fingerprint, and whether only Home takes it.
    // What the inbox would refuse is refused before the proof is spent.
    if (via === 'home') {
      const dry = decide(
        item,
        { kind: 'approve', plan_id: decision.plan_id, fingerprint: decision.fingerprint },
        'owner',
        now,
        { policy: this.inbox.policy() },
      );
      if (!dry.ok) return this.refuse(approval, number, op, now, dry.code);
      const purpose: PasskeyPurpose = {
        kind: this.approvalHomeOnly(policy, item, option) ? 'home_op' : 'approve',
        item: item.id,
        plan_id: option.plan_id,
        fingerprint: option.fingerprint,
      };
      const denied = this.proofDenied(proof, purpose, now);
      if (denied !== null) return this.refuse(approval, number, op, now, denied);
    }
    const outcome = this.inbox.step(
      number,
      item.etag,
      { kind: 'approve', plan_id: decision.plan_id, fingerprint: decision.fingerprint },
      approval,
      now,
    );
    if (!outcome.ok) return refused(outcome.code);
    if (run === null) return { ok: true, item: itemRef(outcome.item) };
    const runId = newId('op');
    this.ledger.record({
      run_id: runId,
      at: now,
      via,
      lease_id: null,
      request_id: ref.request_id ?? null,
      item: number,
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
    this.audit(approval, number, run.offered.policy.op, { run_id: runId }, 'ok', now);
    this.expect(outcome.item, run.offered, null, run.until ?? now + EXPECT_UNTIMED_MS, now, runId);
    return { ok: true, item: itemRef(outcome.item), run_id: runId };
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
      this.requests.remember(input.request_id, digest, kind, outcome.ok, outcome, now);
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
    const level = this.switches.effective('mcp_command', state);
    // Lowering a switch only stops things: it works while the switch is read-only too.
    if (level === 'off' || (level === 'read_only' && command.kind !== 'switch')) {
      return this.refuse(ref, null, op, now, level === 'off' ? 'switch_off' : 'switch_read_only');
    }
    if (command.kind === 'switch') {
      const order = SWITCH_ORDER[command.switch];
      if (order.indexOf(command.to) > order.indexOf(this.switches.effective(command.switch, state))) {
        this.forbidden('mcp_command', now);
        return this.refuse(ref, null, op, now, 'home_only', true);
      }
      // Stored whenever it differs from the stored value, even at the value in effect: one the policy caps for now must not come back later.
      this.switches.lower(command.switch, command.to, state, 'ops_owner', 'command', now);
      this.audit(ref, null, op, { [command.switch]: command.to }, 'ok', now);
      return { ok: true, applied: command.switch };
    }
    if (policy === null) return this.refuse(ref, null, op, now, 'policy_unavailable');
    if (ownerCapHit(policy, this.requests.counts(this.dayStart(policy, now)), kind)) {
      this.exhausted('mcp_command', now);
      return this.refuse(ref, null, op, now, 'cap_exhausted');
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
    const app = appOfSource(command.app);
    const listed = policy.ops.find((entry) => entry.app === app && entry.op === command.op);
    if (listed === undefined) {
      this.forbidden('mcp_command', now);
      return this.refuse(ref, null, 'op_unknown', now, 'op_unknown');
    }
    if (isHomeOnly(policy, app, command.op)) {
      this.forbidden('mcp_command', now);
      return this.refuse(ref, null, command.op, now, 'home_only', true);
    }
    if (!policy.policy.ops_command.ops.some((entry) => entry.app === app && entry.op === command.op))
      return this.refuse(ref, null, command.op, now, 'not_whitelisted');
    const found = lookupOp(policy, this.registry, app, command.op);
    if (!found.ok) return this.refuse(ref, null, command.op, now, 'not_yet_available');
    const { def } = found.op;
    if (def.undo !== 'expires' || def.until_max_hours === null)
      return this.refuse(ref, null, command.op, now, 'not_whitelisted');
    if (def.target !== null) return this.refuse(ref, null, command.op, now, 'target_missing');
    const until = cappedUntil(
      command.until,
      Math.min(def.until_max_hours, policy.policy.ops_command.pause_max_hours),
      now,
    );
    if (until === null) return this.refuse(ref, null, command.op, now, 'invalid_input');
    if (commandCapHit(policy, this.ledger.counts(this.dayStart(policy, now), null, app, command.op), found.op.policy)) {
      this.exhausted('mcp_command', now);
      return this.refuse(ref, null, command.op, now, 'cap_exhausted');
    }
    if (this.ledger.reversedAt(app, command.op, null, now - policy.policy.opposite_op_block_hours * HOUR_MS) !== null) {
      return this.refuse(ref, null, command.op, now, 'opposite_op');
    }
    if (this.shortensPause(found.op, null, until, now))
      return this.refuse(ref, null, command.op, now, 'pause_in_force');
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
    this.audit(ref, null, command.op, { run_id: runId, until }, 'ok', now);
    return { ok: true, applied: command.op, until, run_id: runId };
  }

  /** The undo of a change in effect: through `/ops-owner`'s ops_command, or on Home (undoChange), which also undoes Home's own. */
  private undo(
    ref: AuditRef,
    requestId: string,
    changeId: string,
    now: number,
    proof: ProofInput,
  ): Outcome<{ applied: string; run_id: string }> {
    const change = this.ledger.get(changeId);
    if (change === null || !inEffect(change, now)) return this.refuse(ref, null, 'undo', now, 'change_not_found');
    // A change made on Home is undone on Home.
    if (change.via === 'home' && ref.via !== 'home') {
      this.forbidden('mcp_command', now);
      return this.refuse(ref, null, 'undo', now, 'home_only', true);
    }
    // Only the guard's shed has an undo the queue can run (its override removed); ops.catalog.v1 has none yet.
    const def = this.registry.operations.find(
      (operation) => operation.entry === change.app && operation.id === change.op,
    );
    if (def?.method !== 'set_guard') return this.refuse(ref, null, 'undo', now, 'not_yet_available');
    // Undoing the shed relaxes the guard: on Home it takes the owner's passkey proof for exactly this change, spent last.
    if (ref.via === 'home') {
      const denied = this.proofDenied(proof, { kind: 'undo', change: change.run_id }, now);
      if (denied !== null) return this.refuse(ref, null, 'undo', now, denied);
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
    this.audit(ref, change.item, 'undo', { run_id: runId, undo_of: change.run_id }, 'ok', now);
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
    if (!known || !isSource(command.app) || note === null)
      return this.refuse(ref, null, OWNER_QUESTION, now, 'invalid_input');
    if (this.inbox.count() >= ITEMS_MAX && !this.inbox.evict(now))
      return this.refuse(ref, null, OWNER_QUESTION, now, 'not_available');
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
    this.audit(ref, item.number, OWNER_QUESTION, {}, 'ok', now);
    return { ok: true, applied: OWNER_QUESTION, item: itemRef(item) };
  }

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
        policy === null ? CLEARED : this.verifyOf(policy, run),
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
      security: this.security(policy, item),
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
        home_only: this.approvalHomeOnly(policy, item, option),
      }));
  }

  /** Whether `item` is of the security class: only Home decides it (Duet and Home both show it in full). */
  isSecurity(item: Item): boolean {
    return this.security(this.validPolicy(), item);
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
      case 'undo': {
        const change = this.ledger.get(purpose.change);
        return change !== null && inEffect(change, now) && this.undoable(change);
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
      this.requests.remember(input.request_id, digest, 'exempt', outcome.ok, outcome, now);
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
    if (this.raising(name, value, state)) {
      if (this.switches.blocking(name).length > 0) return this.refuse(ref, null, 'switch', now, 'incident_open');
      const denied = this.proofDenied(proof, { kind: 'switch', setting: name, value }, now);
      if (denied !== null) return this.refuse(ref, null, 'switch', now, denied);
      this.switches.raise(name, value, 'home', 'owner', now);
    } else {
      this.switches.lower(name, value, state, 'home', 'owner', now);
    }
    this.audit(ref, null, 'switch', { [name]: value }, 'ok', now);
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
      const item = this.inbox.find(HOME_SOURCE, INCIDENT_ITEM[incident])?.number ?? null;
      let outcome: Outcome<{ incident: IncidentName }>;
      if (this.switches.incidents()[incident] === undefined)
        outcome = this.refuse(ref, item, 'clear_incident', now, 'incident_not_found');
      else {
        const denied = this.proofDenied(proof, { kind: 'clear_incident', incident }, now);
        if (denied !== null) outcome = this.refuse(ref, item, 'clear_incident', now, denied);
        else {
          this.switches.clearIncident(incident, now);
          this.audit(ref, item, 'clear_incident', { incident }, 'ok', now);
          outcome = { ok: true, incident };
        }
      }
      this.requests.remember(input.request_id, digest, 'exempt', outcome.ok, outcome, now);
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
          ? this.refuse(ref, null, 'undo', now, 'policy_unavailable')
          : this.undo(ref, input.request_id, changeId, now, proof);
      this.requests.remember(input.request_id, digest, 'exempt', outcome.ok, outcome, now);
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
    const existing = (): number | null => this.inbox.find(HOME_SOURCE, SELFTEST_CODE)?.number ?? null;
    if (via === 'ops') {
      const { lease_id: leaseId, token } = input;
      if (!isId(leaseId) || !isSecret(token)) return refused('invalid_input');
      const hash = await sha256(token);
      const ref: AuditRef = { via, lease_id: leaseId, request_id: input.request_id };
      return this.storage.transactionSync(() => {
        const denied = this.agentWrite({ lease_id: leaseId, token }, hash, now, true);
        if (denied !== null) return this.refuse(ref, existing(), 'selftest', now, denied);
        if (this.validPolicy() === null) return this.refuse(ref, existing(), 'selftest', now, 'agent_off');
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
          ? this.refuse(ref, existing(), 'selftest', now, 'policy_unavailable')
          : this.switches.effective('mcp_command', state) === 'off'
            ? this.refuse(ref, existing(), 'selftest', now, 'switch_off')
            : this.resetSelftest(ref, scenario, now);
      this.requests.remember(input.request_id, digest, 'exempt', outcome.ok, outcome, now);
      return outcome;
    });
  }

  /** The reset of ops_selftest, its connection's checks passed (in the caller's transaction). */
  private resetSelftest(ref: AuditRef, scenario: SelftestScenario, now: number): Outcome<{ item: ItemRef }> {
    const evidence = selftestEvidence(scenario);
    const signature = JSON.stringify([SELFTEST_CODE, scenario, now]);
    let item = this.inbox.find(HOME_SOURCE, SELFTEST_CODE);
    if (item === null) {
      if (this.inbox.count() >= ITEMS_MAX && !this.inbox.evict(now))
        return this.refuse(ref, null, 'selftest', now, 'not_available');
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
    this.audit(ref, item.number, 'selftest', { scenario }, 'ok', now);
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
