/**
 * The incident inbox's tables and closed values (docs/design.md §11): `ops_items` holds one row per incident identity
 * (app + signal code + object) and `ops_audit` one row per write. Every value a caller can put into them is checked
 * here: codes, numbers, timestamps and ids by ops-v1's formats (proto/ops/v1/ops.proto); the agent's fix plan, whose
 * text fields are bounded and marked agent_authored; and the owner's note relayed by the assistant. The checks are
 * strict: an unknown key, a wrong type or a value over its bound refuses the whole value.
 */
import { file_ops_v1_ops, OpsReportItemSchema } from '@ziyixi/proto/ops/v1/ops_pb';
import { fieldRules, formatMatches } from '@ziyixi/proto/wire-json';
import type { OpsSeverity } from '../api-types.ts';

/** The states of the inbox's diagram (machine.ts has its edges). */
export const ITEM_STATES = [
  'new',
  'in_progress',
  'fixed_pending_verify',
  'closed',
  'harmless',
  'needs_owner',
  'approved_pending_fix',
  'shelved',
] as const;
export type ItemState = (typeof ITEM_STATES)[number];
/** The states in which an item is still open (closed, harmless and shelved are not): the brief's, and an explaining item's. */
export const OPEN_STATES: readonly ItemState[] = [
  'new',
  'in_progress',
  'fixed_pending_verify',
  'needs_owner',
  'approved_pending_fix',
];
/** The connection a write came through: the agent's `/ops`, the assistant's `/ops-owner`, or Home's pages. */
export const VIAS = ['ops', 'ops_owner', 'home'] as const;
export type Via = (typeof VIAS)[number];
/** What a fix plan's option asks for. */
export const PLAN_TYPES = ['runtime_op', 'code_change', 'owner_only'] as const;
export type PlanType = (typeof PLAN_TYPES)[number];

/** Rows `ops_items` keeps; at capacity a recovered item closed before the attempt window makes room (store.ts). */
export const ITEMS_MAX = 1024;
/** Attempts an item keeps at most, whatever the policy's window. */
export const ATTEMPTS_KEPT = 16;
/** Home's synthetic self-test items (source `dashboard`): while the policy is a draft, the only ones an approval may be decided on. */
export const SELFTEST_CODE = 'ops_selftest';
/** Bounds of the fix plan's text fields, in characters (code points). */
export const CONCLUSION_MAX = 160;
export const ROOT_CAUSE_MAX = 2000;
export const CONSEQUENCE_MAX = 500;
export const SUMMARY_MAX = 500;
export const ALTERNATIVES_MAX = 2;
/** The files a code change may name, and each one's length. */
export const SCOPE_MAX = 16;
export const SCOPE_PATH_MAX = 160;
/** The owner's note relayed by the assistant. */
export const NOTE_MAX = 500;
/** As an ops-v1 report item's metrics; params, times, ids and codes have the same kind of bound. */
export const METRICS_MAX = fieldRules(OpsReportItemSchema.field.metrics).maxItems;
export const LIST_MAX = 12;
/** Expected signals one operation's item may name. */
export const EXPECTS_MAX = 8;

/** The items' table: its AUTOINCREMENT sequence is what a restore moves on (restore.ts). */
export const ITEMS_TABLE = 'ops_items';
const STATES_SQL = ITEM_STATES.map((state) => `'${state}'`).join(',');
const VIAS_SQL = VIAS.map((via) => `'${via}'`).join(',');
/** The audit rows of Home's passkeys (../passkeys.ts PASSKEY_EVENTS), as SQL: a partial index's condition. */
export const PASSKEY_AUDIT_OPS = "op IN ('passkey_registered', 'passkey_removed', 'passkey_proof')";

/** HomeState's inbox tables (state-store.ts SCHEMA), created at every start; the backup copies them (backup.ts). */
export const ITEM_SCHEMA = [
  // `number` is the item's M-<number>: AUTOINCREMENT never hands one out twice (a restore moves past the backup's too).
  `CREATE TABLE IF NOT EXISTS ${ITEMS_TABLE} (
    number INTEGER PRIMARY KEY AUTOINCREMENT,
    app TEXT NOT NULL,
    code TEXT NOT NULL,
    object TEXT NOT NULL,
    severity TEXT NOT NULL CHECK (severity IN ('info','warning','critical')),
    state TEXT NOT NULL CHECK (state IN (${STATES_SQL})),
    etag TEXT NOT NULL,
    signature TEXT NOT NULL,
    active INTEGER NOT NULL CHECK (active IN (0,1)),
    first_seen INTEGER NOT NULL,
    opened_at INTEGER NOT NULL,
    critical_at INTEGER,
    last_seen INTEGER NOT NULL,
    state_at INTEGER NOT NULL,
    attempts TEXT NOT NULL,
    harmless_until INTEGER,
    shelved_until INTEGER,
    reason TEXT,
    evidence TEXT NOT NULL CHECK (length(evidence) <= 4096),
    plan TEXT CHECK (length(plan) <= 16384),
    approved TEXT,
    owner_note TEXT CHECK (length(owner_note) <= 2048),
    expects TEXT,
    linked_to INTEGER,
    linked_until INTEGER,
    UNIQUE (app, code, object)
  )`,
  'CREATE INDEX IF NOT EXISTS ops_items_by_state ON ops_items (state, state_at)',
  'CREATE INDEX IF NOT EXISTS ops_items_active ON ops_items (number) WHERE active = 1',
  'CREATE INDEX IF NOT EXISTS ops_items_expecting ON ops_items (number) WHERE expects IS NOT NULL',
  `CREATE TABLE IF NOT EXISTS ops_audit (
    at INTEGER NOT NULL,
    via TEXT NOT NULL CHECK (via IN (${VIAS_SQL})),
    lease_id TEXT,
    request_id TEXT,
    item INTEGER,
    rule_id TEXT,
    op TEXT NOT NULL,
    params TEXT NOT NULL CHECK (length(params) <= 2048),
    result TEXT NOT NULL,
    verify TEXT,
    CHECK (lease_id IS NOT NULL OR request_id IS NOT NULL)
  )`,
  'CREATE INDEX IF NOT EXISTS ops_audit_by_at ON ops_audit (at)',
  'CREATE INDEX IF NOT EXISTS ops_audit_by_item ON ops_audit (item, at)',
  // The passkeys' few rows, which Home's pages list (../ops-home.ts): a query names exactly PASSKEY_AUDIT_OPS to use it.
  `CREATE INDEX IF NOT EXISTS ops_audit_passkeys ON ops_audit (at) WHERE ${PASSKEY_AUDIT_OPS}`,
];

// ---- values ------------------------------------------------------------------------------------------------

/** Text the agent wrote: data for every reader, never an instruction. */
export interface AgentText {
  readonly text: string;
  readonly agent_authored: true;
}
/** A bounded scalar: a number, a boolean, or a code or id. */
export type Scalar = number | boolean | string;
/**
 * One option of a fix plan. `op` is a catalog operation for runtime_op, '' otherwise; `target` the app it concerns;
 * `scope` the repository files a code change may touch (at least one), none for the other kinds.
 */
export interface PlanOption {
  readonly type: PlanType;
  readonly op: string;
  readonly target: string;
  readonly params: Readonly<Record<string, Scalar>>;
  readonly scope: readonly string[];
  readonly summary: AgentText;
  readonly plan_id: string;
  readonly version: number;
  readonly fingerprint: string;
}
/** What every item that needs the owner carries: never only a report, always a concrete proposal. */
export interface FixPlan {
  readonly conclusion: AgentText;
  readonly root_cause: AgentText;
  readonly recommendation: PlanOption;
  readonly alternatives: readonly PlanOption[];
  readonly consequence: AgentText;
}
/** Codes, numbers, timestamps and ids only. */
export interface Evidence {
  readonly codes: readonly string[];
  readonly metrics: Readonly<Record<string, number>>;
  readonly times: Readonly<Record<string, string>>;
  readonly ids: Readonly<Record<string, string>>;
}
/** The owner's words as the assistant relayed them: they guide a diagnosis and never widen what may run. */
export interface OwnerNote {
  readonly text: string;
  readonly at: number;
  readonly relayed: true;
}
/** The option the owner approved, as it was then. */
export interface Approval {
  readonly plan_id: string;
  readonly version: number;
  readonly fingerprint: string;
  readonly type: Exclude<PlanType, 'owner_only'>;
  readonly at: number;
  /** `policy`: Home approved it by the policy's fix_run.auto_approve (../guardrails/gate.ts); absent: the owner did. */
  readonly by?: 'policy';
}
/**
 * A signal an operation on an item is expected to cause, until when (store.ts expect), and the run it belongs to: its
 * time follows the run's end (store.ts retime, ../op-queue.ts).
 */
export interface Expectation {
  readonly app: string;
  readonly code: string;
  readonly until: number;
  readonly run_id?: string;
}

export interface Item {
  readonly number: number;
  /** `M-<number>`: what the owner says ("批 M-17"). */
  readonly id: string;
  readonly app: string;
  readonly code: string;
  /** The plan or resource the condition is about, never a single run's id; '' for an app-wide condition. */
  readonly object: string;
  readonly severity: OpsSeverity;
  readonly state: ItemState;
  readonly etag: string;
  /** The condition's meaningful identity (project.ts): a change opens a closed or harmless item again. */
  readonly signature: string;
  /** Whether the condition is present: set when it is, cleared only with fresh evidence that it recovered. */
  readonly active: boolean;
  readonly first_seen: number;
  /** The item's creation, or its last reopen. */
  readonly opened_at: number;
  /** When its severity became critical (at its creation or later); null while it is not critical. */
  readonly critical_at: number | null;
  readonly last_seen: number;
  /** When the item entered its state. */
  readonly state_at: number;
  /** Automatic attempts within the policy's attempt window, oldest first. */
  readonly attempts: readonly number[];
  readonly harmless_until: number | null;
  readonly shelved_until: number | null;
  /** The reason code of the last harmless verdict or close. */
  readonly reason: string | null;
  readonly evidence: Evidence;
  readonly plan: FixPlan | null;
  readonly approved: Approval | null;
  readonly owner_note: OwnerNote | null;
  readonly expects: readonly Expectation[];
  /** The item of the operation whose expected signal this is, while the expectation held. */
  readonly linked_to: number | null;
  readonly linked_until: number | null;
}

export const NO_EVIDENCE: Evidence = { codes: [], metrics: {}, times: {}, ids: {} };

/**
 * What the inbox reads of the ops policy (../ops-policy.ts inboxPolicy): its time bounds, its rules'
 * harmless validity and when a condition opens its item. The public code holds none of these values. Without a valid
 * policy the store has none (null): it then deletes no row, records no attempt or expectation, decides no harmless
 * verdict, shelving or approval, and opens every item at its condition's first sighting.
 */
export interface InboxPolicy {
  /** `draft` until the owner approved the policy: approvals are then decided only on Home's self-test items (isSelftest). */
  readonly status: 'draft' | 'approved';
  /** Closed and harmless items whose condition recovered are kept this long (the Alarm prunes them); no stored future time is further away. */
  readonly closed_item_ms: number;
  /** Audit rows are kept this long. */
  readonly audit_ms: number;
  /** Automatic attempts count within this rolling window, across a close and a reopen. */
  readonly attempt_window_ms: number;
  /** The furthest ahead the owner may shelve an item. */
  readonly shelve_max_ms: number;
  /**
   * How long a harmless verdict by rule `ruleId` holds on `item`; null unless that rule is the one that applies to the
   * item and is harmless. The rule that applies is the first of the item's signal whose conditions all hold on the item's
   * metrics (a missing metric fails) and, when it names explaining items, one of them is in `open`: the other open items
   * (OPEN_STATES), as store.ts openCodes names them.
   */
  harmlessMs(
    ruleId: string | undefined,
    item: Pick<Item, 'app' | 'code' | 'evidence'>,
    open: ReadonlySet<string>,
  ): number | null;
  /**
   * How many ticks after the first must see a condition of `source` and `code` again before the projection opens its
   * item, or opens again a closed item whose condition had recovered (0: at its first sighting; project.ts).
   */
  openAfter(source: string, code: string): number;
  /** A condition's sightings at ticks add up while each comes within this of the one before (project.ts). */
  readonly sighting_window_ms: number;
}

/** Whether `item` is one of Home's own self-test items: its code on Home's own source, never an app's signal of that code. */
export function isSelftest(item: Pick<Item, 'app' | 'code'>): boolean {
  return item.app === 'dashboard' && item.code === SELFTEST_CODE;
}

/**
 * Whether `item`'s condition has recovered: the projection saw it go away (project.ts, `active` false) on an item that
 * has a condition of its own (object '', as store.ts recoveredOpen reads it: an owner's question has none, so it is never
 * "present" and never recovers).
 */
export function conditionRecovered(item: Pick<Item, 'active' | 'object'>): boolean {
  return !item.active && item.object === '';
}

/**
 * Whether `item`'s approved fix is no longer wanted: its condition recovered before a fix run took it, so none is handed
 * it any more and Home closes it like the others (../state-tick.ts recoveredClosable). Never a `security` item's: the
 * owner approved closing a gap, and a signal that went quiet does not show that the gap is closed.
 */
export function fixOutlived(item: Pick<Item, 'state' | 'active' | 'object'>, security: boolean): boolean {
  return item.state === 'approved_pending_fix' && conditionRecovered(item) && !security;
}

/**
 * Whether `item` only waits for Home to close it: its condition recovered and Home has a valid policy (`policy`), without
 * which it closes nothing (../state-tick.ts recoveredClosable); of the security class or not, Home closes it by itself
 * (only a security item's approved fix still waits for its fix run: fixOutlived).
 * Nothing counts an item that awaits its close as waiting for the owner: GetOpsInbox lists it after the others
 * (../ops-home.ts), and the brief neither lists nor speaks for any recovered item (brief.ts).
 */
export function awaitsClose(item: Pick<Item, 'active' | 'object'>, policy: boolean): boolean {
  return conditionRecovered(item) && policy;
}

export function itemId(number: number): string {
  return `M-${String(number)}`;
}

/** The number of `M-<number>`, or null. */
export function parseItemId(id: string): number | null {
  const match = /^M-([1-9][0-9]{0,9})$/.exec(id);
  const number = match === null ? NaN : Number(match[1]);
  return Number.isSafeInteger(number) ? number : null;
}

// ---- checks ------------------------------------------------------------------------------------------------

/** An ops-v1 `Code` (`[a-z][a-z0-9_]{0,47}`): signal codes, metric names, reasons. */
export function isCode(value: unknown): value is string {
  return typeof value === 'string' && formatMatches(file_ops_v1_ops, 'Code', value);
}
/** An ops-v1 `Source`: an app, `dashboard` or `cloudflare`. */
export function isSource(value: unknown): value is string {
  return typeof value === 'string' && formatMatches(file_ops_v1_ops, 'Source', value);
}
/** An id: ops-v1's `RunId` format (plan, record, lease and request ids, fingerprints). */
export function isId(value: unknown): value is string {
  return typeof value === 'string' && formatMatches(file_ops_v1_ops, 'RunId', value);
}
export function isTimestampText(value: unknown): value is string {
  return typeof value === 'string' && formatMatches(file_ops_v1_ops, 'Timestamp', value);
}
const FINGERPRINT = /^[0-9a-f]{16,64}$/;

function plain(value: unknown): Record<string, unknown> | null {
  return typeof value === 'object' &&
    value !== null &&
    !Array.isArray(value) &&
    Object.getPrototypeOf(value) === Object.prototype
    ? (value as Record<string, unknown>)
    : null;
}

/** The object when it has exactly `keys` (each optional key in `optional` may be absent). */
function shaped(
  value: unknown,
  keys: readonly string[],
  optional: readonly string[] = [],
): Record<string, unknown> | null {
  const object = plain(value);
  if (object === null) return null;
  const present = Object.keys(object);
  if (present.some((key) => !keys.includes(key) && !optional.includes(key))) return null;
  return keys.every((key) => Object.hasOwn(object, key)) ? object : null;
}

/** A map of Code keys to values `valid` accepts, at most `max` entries; null otherwise. */
function codeMap<T>(value: unknown, max: number, valid: (entry: unknown) => entry is T): Record<string, T> | null {
  const object = plain(value);
  if (object === null) return null;
  const entries = Object.entries(object);
  if (entries.length > max || entries.some(([key, entry]) => !isCode(key) || !valid(entry))) return null;
  return Object.fromEntries(entries) as Record<string, T>;
}

const isNumber = (value: unknown): value is number => typeof value === 'number' && Number.isFinite(value);
const isScalar = (value: unknown): value is Scalar =>
  isNumber(value) || typeof value === 'boolean' || isCode(value) || isId(value);
/**
 * Characters a reader may not see, or that change how the text around them reads: control and format characters
 * (zero-width ones, bidirectional controls and Unicode tags among them), private-use and unassigned code points, lone
 * surrogates, the line and paragraph separators, every default-ignorable code point (variation selectors, which can
 * carry any bytes after a visible character, the combining grapheme joiner, Hangul fillers), the blank Braille pattern,
 * and every space but U+0020 (widths a reader cannot tell apart).
 */
const UNSAFE =
  /[\p{Cc}\p{Cf}\p{Co}\p{Cn}\p{Cs}\p{Default_Ignorable_Code_Point}\u{2028}\u{2029}\u{2800}\u{A0}\u{1680}\u{2000}-\u{200A}\u{202F}\u{205F}\u{3000}]/u;
/** A letter or a digit: text without one reads blank, or as nothing but marks. */
const LEGIBLE = /[\p{L}\p{N}]/u;

/**
 * Plain text of 1 to `max` characters (code points) with a letter or a digit, none of them UNSAFE but, with `multiline`,
 * a newline.
 */
export function isText(value: unknown, max: number, multiline = false): value is string {
  return (
    typeof value === 'string' &&
    LEGIBLE.test(value) &&
    Array.from(value).length <= max &&
    !UNSAFE.test(multiline ? value.replaceAll('\n', '') : value)
  );
}

function agentText(value: unknown, max: number, multiline: boolean): AgentText | null {
  const object = shaped(value, ['text', 'agent_authored']);
  return object !== null && object.agent_authored === true && isText(object.text, max, multiline)
    ? { text: object.text, agent_authored: true }
    : null;
}

/** Bounded scalars by Code keys: an operation's parameters, an audit row's. */
export function checkParams(value: unknown): Record<string, Scalar> | null {
  return codeMap(value, METRICS_MAX, isScalar);
}

/** A repository-relative file path: segments of letters, digits and `_.[]-`, none of them `.` or `..`. */
const SCOPE_PATH = /^[A-Za-z0-9_.[\]-]+(\/[A-Za-z0-9_.[\]-]+)*$/;

export function isScopePath(value: unknown): value is string {
  return (
    typeof value === 'string' &&
    value.length <= SCOPE_PATH_MAX &&
    SCOPE_PATH.test(value) &&
    value.split('/').every((segment) => segment !== '.' && segment !== '..')
  );
}

/** An option's scope: distinct file paths, at most SCOPE_MAX; absent is none. */
function checkScope(value: unknown): string[] | null {
  if (value === undefined) return [];
  if (!Array.isArray(value) || value.length > SCOPE_MAX || !value.every(isScopePath)) return null;
  return new Set(value).size === value.length ? [...value] : null;
}

function checkOption(value: unknown): PlanOption | null {
  const object = shaped(
    value,
    ['type', 'op', 'target', 'params', 'summary', 'plan_id', 'version', 'fingerprint'],
    ['scope'],
  );
  if (object === null) return null;
  const { type, op, target, plan_id, version, fingerprint } = object;
  const params = checkParams(object.params);
  const summary = agentText(object.summary, SUMMARY_MAX, true);
  const scope = checkScope(object.scope);
  if (
    !PLAN_TYPES.includes(type as PlanType) ||
    params === null ||
    summary === null ||
    scope === null ||
    !isSource(target) ||
    !isId(plan_id)
  )
    return null;
  if (
    typeof fingerprint !== 'string' ||
    !FINGERPRINT.test(fingerprint) ||
    !Number.isSafeInteger(version) ||
    (version as number) < 1
  )
    return null;
  // A runtime operation names its catalog operation; the other kinds name none.
  if (type === 'runtime_op' ? !isCode(op) : op !== '') return null;
  // A code change names the files it touches, and only a code change names any.
  if ((type === 'code_change') !== scope.length > 0) return null;
  return {
    type: type as PlanType,
    op: op as string,
    target,
    params,
    scope,
    summary,
    plan_id,
    version: version as number,
    fingerprint,
  };
}

/** A complete fix plan, or null: every field present and in its bounds, every option's id distinct. */
export function checkPlan(value: unknown): FixPlan | null {
  const object = shaped(value, ['conclusion', 'root_cause', 'recommendation', 'alternatives', 'consequence']);
  if (object === null || !Array.isArray(object.alternatives) || object.alternatives.length > ALTERNATIVES_MAX)
    return null;
  const conclusion = agentText(object.conclusion, CONCLUSION_MAX, false);
  const rootCause = agentText(object.root_cause, ROOT_CAUSE_MAX, true);
  const consequence = agentText(object.consequence, CONSEQUENCE_MAX, true);
  const recommendation = checkOption(object.recommendation);
  const alternatives = (object.alternatives as unknown[]).map(checkOption);
  if (conclusion === null || rootCause === null || consequence === null || recommendation === null) return null;
  if (alternatives.some((option) => option === null)) return null;
  const options = [recommendation, ...(alternatives as PlanOption[])];
  if (new Set(options.map((option) => option.plan_id)).size !== options.length) return null;
  if (new Set(options.map((option) => option.fingerprint)).size !== options.length) return null;
  return { conclusion, root_cause: rootCause, recommendation, alternatives: alternatives as PlanOption[], consequence };
}

/** Evidence of the closed schema, or null. */
export function checkEvidence(value: unknown): Evidence | null {
  const object = shaped(value, ['codes', 'metrics', 'times', 'ids']);
  if (object === null || !Array.isArray(object.codes) || object.codes.length > LIST_MAX || !object.codes.every(isCode))
    return null;
  const metrics = codeMap(object.metrics, METRICS_MAX, isNumber);
  const times = codeMap(object.times, LIST_MAX, isTimestampText);
  const ids = codeMap(object.ids, LIST_MAX, isId);
  return metrics === null || times === null || ids === null ? null : { codes: object.codes, metrics, times, ids };
}

/** The owner's relayed words as a note, or null when they are not 1 to NOTE_MAX characters of plain text. */
export function checkNote(text: unknown, at: number): OwnerNote | null {
  return isText(text, NOTE_MAX, true) ? { text, at, relayed: true } : null;
}
