/**
 * The incident inbox's tables and closed values (docs/design.md §11): `ops_items` holds one row per incident identity
 * (app + signal code + object) and `ops_audit` one row per write. Every value a caller can put into them is checked
 * here: codes, numbers, timestamps and ids by ops-v1's formats (proto/ops/v1/ops.proto); the repair run's report, whose
 * text fields are bounded and marked agent_authored; and the owner's note relayed by the assistant. The checks are
 * strict: an unknown key, a wrong type or a value over its bound refuses the whole value.
 */
import { file_ops_v1_ops, OpsReportItemSchema } from '@ziyixi/proto/ops/v1/ops_pb';
import { fieldRules, formatMatches } from '@ziyixi/proto/wire-json';
import type { OpsSeverity } from '../api-types.ts';
import { DAY_MS } from '../time.ts';

/** The states of the inbox's diagram (machine.ts has its edges). */
export const ITEM_STATES = ['new', 'in_progress', 'fixed_pending_verify', 'closed', 'harmless', 'shelved'] as const;
export type ItemState = (typeof ITEM_STATES)[number];
/** The states in which an item is still open (closed, harmless and shelved are not). */
export const OPEN_STATES: readonly ItemState[] = ['new', 'in_progress', 'fixed_pending_verify'];
/** Who has an open item now: Home's own operation, the repair run, or the owner. */
export const HANDLERS = ['home', 'claude', 'owner'] as const;
export type Handler = (typeof HANDLERS)[number];
/** The connection a write came through: the repair run's `/ops`, the assistant's `/ops-owner`, or Home's pages. */
export const VIAS = ['ops', 'ops_owner', 'home'] as const;
export type Via = (typeof VIAS)[number];
/** What a repair run may ask the owner for; everything else it does itself. */
export const ASK_KINDS = ['money', 'access', 'delete', 'login', 'step'] as const;
export type AskKind = (typeof ASK_KINDS)[number];
/** The asks that are a question (yes or no); the others are a step the owner takes, or says is done. */
export const QUESTIONS: readonly AskKind[] = ['money', 'access', 'delete'];
/** The asks only Home takes a yes for, with the owner's passkey: wider access, and data that is gone afterwards. */
export const HOME_ASKS: readonly AskKind[] = ['access', 'delete'];

/** Rows `ops_items` keeps; at capacity a recovered item closed before the recurrence window makes room (store.ts). */
export const ITEMS_MAX = 1024;
/** Openings within this are recurrences; an item keeps the newest OPENINGS_KEPT of them. */
export const RECUR_WINDOW_MS = 30 * DAY_MS;
export const OPENINGS_KEPT = 16;
/** So many openings within RECUR_WINDOW_MS make an error one to find the root cause of, whatever its card says. */
export const RECURS = 3;
/** Bounds of a report's texts, in characters (code points). */
export const SUMMARY_MAX = 1000;
export const STEP_MAX = 200;
/** The owner's note relayed by the assistant. */
export const NOTE_MAX = 500;
/** As an ops-v1 report item's metrics; params, times, ids and codes have the same kind of bound. */
export const METRICS_MAX = fieldRules(OpsReportItemSchema.field.metrics).maxItems;
export const LIST_MAX = 12;
/** Expected signals one operation's item may name. */
export const EXPECTS_MAX = 8;

/** The items' table: its AUTOINCREMENT sequence is what a restore moves on (restore.ts). */
export const ITEMS_TABLE = 'ops_items';
/** States of releases before the cards: a backup may hold rows in them, which restartItems (move.ts) maps after its restore. */
const RETIRED_STATES = ['needs_owner', 'approved_pending_fix'];
const STATES_SQL = [...ITEM_STATES, ...RETIRED_STATES].map((state) => `'${state}'`).join(',');
const VIAS_SQL = VIAS.map((via) => `'${via}'`).join(',');
/** The audit rows of Home's passkeys (../passkeys.ts PASSKEY_EVENTS), as SQL: a partial index's condition. */
export const PASSKEY_AUDIT_OPS = "op IN ('passkey_registered', 'passkey_removed', 'passkey_proof')";

/**
 * HomeState's inbox tables (state-store.ts SCHEMA), created at every start; the backup copies them (backup.ts).
 * `attempts`, `plan` and `approved` are of releases before the cards: nothing reads them, but a restore needs every
 * column a backup names.
 */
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
    handler TEXT,
    cause TEXT,
    openings TEXT NOT NULL DEFAULT '[]',
    retry_at INTEGER,
    report TEXT CHECK (length(report) <= 8192),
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
/** How a repair ended, in the words of the run that did it. */
export const REPORT_RESULTS = ['merged', 'explained', 'failed', 'ask'] as const;
export type ReportResult = (typeof REPORT_RESULTS)[number];
/** The last report on an item since it opened: what was found and done, or what only the owner can do. */
export interface Report {
  readonly at: number;
  readonly result: ReportResult;
  readonly summary: AgentText;
  readonly pull_request?: number;
  /** For `ask`: what kind of thing it is, and the smallest step or the question, answered with yes or no. */
  readonly ask?: AskKind;
  readonly step?: AgentText;
  /** The owner's answer to it; without one, nothing is done (the default is no). */
  readonly answer?: { readonly yes: boolean; readonly at: number; readonly via: Exclude<Via, 'ops'> };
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
  /** `M-<number>`: what the owner says ("M-17 先放着"). */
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
  readonly harmless_until: number | null;
  readonly shelved_until: number | null;
  /** The reason code of the last harmless verdict or close. */
  readonly reason: string | null;
  readonly evidence: Evidence;
  readonly owner_note: OwnerNote | null;
  /** Who has it now; null for one that ended, is set aside or belongs to its cause. */
  readonly handler: Handler | null;
  /** The present error it follows from (`<source>/<code>`, its card's `caused_by`): that one is repaired, not this. */
  readonly cause: string | null;
  /** When it opened within RECUR_WINDOW_MS, oldest first. */
  readonly openings: readonly number[];
  /** The repair run does not get it before then: its last try failed or never came back. */
  readonly retry_at: number | null;
  readonly report: Report | null;
  readonly expects: readonly Expectation[];
  /** The item of the operation whose expected signal this is, while the expectation held. */
  readonly linked_to: number | null;
  readonly linked_until: number | null;
}

export const NO_EVIDENCE: Evidence = { codes: [], metrics: {}, times: {}, ids: {} };

/**
 * What the inbox reads of the ops policy (../ops-policy.ts inboxPolicy): how long it keeps rows and how far ahead
 * one may be set aside. Without a valid policy the store has none (null): it then deletes no row and sets none aside.
 */
export interface InboxPolicy {
  /** Closed and harmless items whose condition recovered are kept this long (the Alarm prunes them); no stored future time is further away. */
  readonly closed_item_ms: number;
  /** Audit rows are kept this long. */
  readonly audit_ms: number;
  /** The furthest ahead an item may be set aside. */
  readonly shelve_max_ms: number;
}

/**
 * Whether `item`'s condition has recovered: the projection saw it go away (project.ts, `active` false) on an item that
 * has a condition of its own (object '': an owner's question has none, so it is never "present" and never recovers).
 */
export function conditionRecovered(item: Pick<Item, 'active' | 'object'>): boolean {
  return !item.active && item.object === '';
}

/** Whether `item` opened often enough lately that its root cause is the thing to find. */
export function recurs(item: Pick<Item, 'openings'>, now: number): boolean {
  return item.openings.filter((at) => at > now - RECUR_WINDOW_MS).length >= RECURS;
}

/** The open question to the owner a report asked, or null: none, or answered. */
export function openAsk(item: Pick<Item, 'report'>): Report | null {
  return item.report?.result === 'ask' && item.report.answer === undefined ? item.report : null;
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

/** Words of the repair run as Home keeps them, or null when they are not 1 to `max` characters of plain text. */
export function agentText(text: unknown, max: number, multiline = false): AgentText | null {
  return isText(text, max, multiline) ? { text, agent_authored: true } : null;
}

/** Bounded scalars by Code keys: an operation's parameters, an audit row's. */
export function checkParams(value: unknown): Record<string, Scalar> | null {
  return codeMap(value, METRICS_MAX, isScalar);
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
