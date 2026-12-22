/**
 * Home's reader of OPS_POLICY (docs/design.md §13): the ops agent's policy as the private generator compiles it, the
 * only place the guardrails' schedules, caps, thresholds and lists live. Nothing here holds a policy value: the values
 * come from the row the Settings workflow writes (settings.ts), or from the release's secrets while there is none.
 *
 * Cloudflare caps every Worker variable, secrets included, at 5 KB, so the release compresses the compiled text
 * (gzip, then base64: encodeOpsPolicy) and splits that into the ordered secrets OPS_POLICY_CHUNK_NAMES of at most
 * OPS_POLICY_CHUNK_BYTES each (splitOpsPolicy), always all of them, the unused ones a single space (a deploy's secrets
 * file only adds or replaces); Home joins them again (joinOpsPolicy) and expands them (decodeOpsPolicy). A joined text
 * that starts with `{` is the compiled text itself, as releases wrote it before they compressed it, and is read as such.
 * The text is one compact JSON object with sorted keys (`ops`, `policy`, optional `prompts`,
 * `reserved_apps`, `rules`, `sha256`, `status`, `version`) and `sha256` over the rest, exactly as the generator serializes it, at most OPS_POLICY_MAX_BYTES, so a
 * missing, stale or reordered part fails its hash. Home reads it strictly:
 * the text must be that serialization of what it parses (no other spacing, key order, escape or duplicate key), the
 * hash must match, every object is closed (an unknown field refuses the policy) and every value has its format and a
 * generic sanity bound, a rule's lists the bound the agent's view of a rule has in dashboard.ops.v1 (so that Home can
 * answer every rule it takes). The design's own limits are the generator's to enforce. Then the policy must agree with the
 * registry (crossCheck). Any refusal is the fixed OPS_POLICY_INVALID; no value is ever logged or returned.
 *
 * What Home does with it: the effective switch values (effectiveAgentMode, effectiveCommandSwitch), the rule that
 * applies to an item (applicableRule) and the scheduled loop that takes it (loopOf), the inbox's time bounds, harmless
 * validity and debounce (inboxPolicy), the brief's thresholds, speak lists and security class (briefPolicy), and the
 * inbox item a missing or invalid policy opens (policyConditions).
 */
import { DispositionSchema, RulePlanSchema, RuleSchema } from '@ziyixi/proto/dashboard/ops/v1/ops_agent_pb';
import type { OpsReportItem } from '@ziyixi/proto/ops/v1/ops_wire';
import { fieldRules } from '@ziyixi/proto/wire-json';
import { isSecurityCode, SPEAK_REASONS, type BriefPolicy, type SpeakReason } from './items/brief.ts';
import {
  isCode,
  isId,
  isSource,
  isText,
  PLAN_TYPES,
  type InboxPolicy,
  type Item,
  type PlanType,
} from './items/schema.ts';
import { REGISTRY } from './registry.ts';
import type { RegistryDef } from './registry-types.ts';
import { DAY_MS, HOUR_MS, MINUTE_MS } from './time.ts';

export const OPS_POLICY_ERROR = 'OPS_POLICY_INVALID';
/** One part's bound, in UTF-8 bytes: below Cloudflare's 5 KB per variable however its KB is counted. */
export const OPS_POLICY_CHUNK_BYTES = 4096;
/** The secrets the compiled policy is split into, in order (24 of the Worker's variables). */
export const OPS_POLICY_CHUNK_NAMES = [
  'OPS_POLICY_00',
  'OPS_POLICY_01',
  'OPS_POLICY_02',
  'OPS_POLICY_03',
  'OPS_POLICY_04',
  'OPS_POLICY_05',
  'OPS_POLICY_06',
  'OPS_POLICY_07',
  'OPS_POLICY_08',
  'OPS_POLICY_09',
  'OPS_POLICY_10',
  'OPS_POLICY_11',
  'OPS_POLICY_12',
  'OPS_POLICY_13',
  'OPS_POLICY_14',
  'OPS_POLICY_15',
  'OPS_POLICY_16',
  'OPS_POLICY_17',
  'OPS_POLICY_18',
  'OPS_POLICY_19',
  'OPS_POLICY_20',
  'OPS_POLICY_21',
  'OPS_POLICY_22',
  'OPS_POLICY_23',
] as const;
export type OpsPolicyChunkName = (typeof OPS_POLICY_CHUNK_NAMES)[number];
/** The policy's secrets as the Worker gets them. */
export type OpsPolicySecrets = { readonly [K in OpsPolicyChunkName]?: string };
/** An unused part: one space, since a deploy cannot remove a secret it leaves out. */
export const OPS_POLICY_UNUSED = ' ';
/** The bound of the deployed text, all its parts together: 96 KiB of base64, about 72 KiB of gzip. */
export const OPS_POLICY_ENCODED_MAX_BYTES = OPS_POLICY_CHUNK_BYTES * OPS_POLICY_CHUNK_NAMES.length;
/**
 * Home's bound of the compiled text (the generator's is the same 256 KiB), which decodeOpsPolicy never expands past.
 * The policy's JSON compresses about fourfold, so the parts are the tighter bound in practice.
 */
export const OPS_POLICY_MAX_BYTES = 256 * 1024;
/** The inbox item of a missing or invalid policy (source `dashboard`). */
export const POLICY_INVALID_CODE = 'ops_policy_invalid';

/** Generic sanity bounds, far above any value the design allows: they keep arithmetic and lists finite, nothing more. */
const INT_MAX = 100_000;
const LIST_MAX = 512;
const TEXT_MAX = 512;

/** A list of a rule that the agent reads (ops-calls.ts ruleOf): its `max_items` in dashboard.ops.v1, within LIST_MAX. */
function wireMax(field: Parameters<typeof fieldRules>[0]): number {
  const max = fieldRules(field).maxItems;
  if (max <= 0) throw new Error(`${field.parent.typeName}.${field.name} has no max_items`);
  return Math.min(max, LIST_MAX);
}

const RULE_LISTS = {
  signals: wireMax(RuleSchema.field.signals),
  conditions: wireMax(RuleSchema.field.conditions),
  explained_by: wireMax(RuleSchema.field.explainedBy),
  explained_by_others: wireMax(RuleSchema.field.explainedByOthers),
  expected_signals: wireMax(DispositionSchema.field.expectedSignals),
  criteria: wireMax(DispositionSchema.field.criteria),
  ops: wireMax(RulePlanSchema.field.ops),
} as const;

export type Tier = 'T1' | 'T2';
export type Undo = 'expires' | 'idempotent' | 'manual';
export type ConditionOp = 'eq' | 'ne' | 'lt' | 'le' | 'gt' | 'ge';
export type AgentMode = 'off' | 'read_only' | 'allow_t1';
export type CommandSwitch = 'off' | 'read_only' | 'allow';

export interface OpRef {
  readonly app: string;
  readonly op: string;
}
export interface SignalRef {
  readonly source: string;
  readonly code: string;
}

/** An operation the policy lets the agent or the owner use. `planned`: no app declares it yet (not offered until one does). */
export interface PolicyOp {
  readonly app: string;
  readonly op: string;
  readonly tier: Tier;
  readonly undo: Undo;
  /** Present exactly for an operation that expires. */
  readonly until_max_hours: number | null;
  readonly agent_per_day: number;
  readonly effects: readonly string[];
  readonly expected_signals: readonly SignalRef[];
  readonly planned: boolean;
}

export interface PolicyPlan {
  readonly plan: PlanType;
  readonly hint: string;
  /** The T2 operations of the rule's app a `runtime_op` plan may recommend; empty for the other kinds. */
  readonly ops: readonly string[];
}

export type Disposition =
  | {
      readonly kind: 't1_op';
      readonly op: string;
      /** The app whose operation runs: the rule's own (null) or Home's. */
      readonly op_app: string | null;
      readonly hours: number | null;
      readonly verify: { readonly expect: 'cleared' | 'decreased'; readonly metric: string | null };
      readonly expected_signals: readonly SignalRef[];
      readonly max_attempts: number;
      readonly then: PolicyPlan;
    }
  | {
      readonly kind: 't2_proposal';
      readonly op: string;
      readonly op_app: string | null;
      readonly hours: number | null;
      readonly max_attempts: number;
      readonly hint: string;
    }
  | {
      readonly kind: 'harmless';
      readonly criteria: readonly string[];
      readonly validity_days: number;
      /** The scheduled loop of the owner's project that takes its items (loopOf); null: none. */
      readonly handler: string | null;
    }
  | ({ readonly kind: 'needs_owner' } & PolicyPlan);

export interface PolicyCondition {
  readonly metric: string;
  readonly op: ConditionOp;
  readonly value: number;
}

/** A disposition rule: for an item of `source` (`*`: any app's) and one of `signals`, what the agent may do. */
export interface PolicyRule {
  readonly id: string;
  readonly app: string;
  readonly source: string;
  readonly security: boolean;
  readonly signals: readonly string[];
  /** Empty: unconditional. */
  readonly conditions: readonly PolicyCondition[];
  /** The open items one of which must be there: the codes of the item's own source, and other sources' items. */
  readonly explained_by: readonly string[];
  readonly explained_by_others: readonly SignalRef[];
  readonly disposition: Disposition;
}

/** A source's codes (`*`: any public registry app's, after an app's own) that open after `checks` of their own. */
export interface DebounceCodes {
  readonly source: string;
  readonly codes: readonly string[];
  readonly checks: number;
}

/**
 * When the inbox opens an item (items/project.ts): once `checks` ticks after the first saw its condition again, the
 * sightings adding up while each comes within `window_hours` of the one before; `codes` give some codes another number.
 */
export interface Debounce {
  readonly checks: number;
  readonly window_hours: number;
  readonly codes: readonly DebounceCodes[];
}

export interface CheckInWindow {
  readonly at: readonly string[];
  readonly open_before_minutes: number;
  readonly close_after_minutes: number;
}

/** The policy section: every field the generator writes, by name (their meaning: the private policy's README). */
export interface PolicySection {
  readonly time_zone: string;
  readonly cap_day: 'local' | 'utc';
  readonly windows: {
    readonly ops_round: CheckInWindow;
    readonly fix_run: CheckInWindow;
    readonly duet_full: { readonly at: readonly string[] };
    readonly duet_light: { readonly at: readonly string[] };
  };
  readonly lease: { readonly max_minutes: number };
  readonly fix_run: {
    readonly item_lock_max_minutes: number;
    readonly merges_per_day: number;
    readonly ci_failures_max: number;
    /**
     * Whether Home approves an agent's code change itself (guardrails/gate-round.ts autoApprove): a plan whose recommendation
     * is a code change, on an item not of the security class, goes straight to the fix runs, at most the attempts' count
     * per item within their window. Absent: false, every approval is the owner's.
     */
    readonly auto_approve: boolean;
  };
  readonly health: {
    readonly agent_missing_after_missed_rounds: number;
    readonly brief_unread_after_hours: number;
    readonly home_tick_stale_after_minutes: number;
    readonly renewal_after_days: number;
    /** How long a connection's grant lasts, in days; absent (an older policy): no connection is judged. */
    readonly grant_days?: number;
    /** When each connection was last granted (epoch ms, the date's UTC midnight); one left out is not judged. */
    readonly connections_granted: Readonly<Partial<Record<ConnectionName, number>>>;
  };
  readonly owner_caps: {
    readonly total: number;
    readonly approve_t2: number;
    readonly approve_code_fix: number;
    readonly close_or_shelve: number;
  };
  readonly agent_caps: {
    readonly ops_per_round: number;
    readonly ops_per_app_per_day: number;
    readonly t1_per_day: number;
  };
  readonly shelve_max_days: number;
  readonly decision_token_minutes: number;
  readonly attempts: { readonly window_days: number; readonly max_per_item_rule: number };
  readonly opposite_op_block_hours: number;
  readonly ops_command: { readonly pause_max_hours: number; readonly ops: readonly OpRef[] };
  readonly harmless_validity_days: number;
  /** Absent (an older policy): null, and every item opens at its condition's first sighting. */
  readonly debounce: Debounce | null;
  readonly retention: { readonly audit_days: number; readonly closed_item_days: number };
  readonly defaults: { readonly agent_mode: 'off' | 'read_only'; readonly mcp_command: 'off' | 'read_only' };
  readonly auto_read_only: { readonly agent_mode: readonly string[]; readonly mcp_command: readonly string[] };
  readonly home_only: {
    readonly changes: readonly string[];
    readonly effects: readonly string[];
    readonly ops: readonly OpRef[];
    readonly guarded_paths: readonly string[];
  };
  readonly speak: { readonly light: readonly SpeakReason[]; readonly full: readonly SpeakReason[] };
}

/**
 * The scheduled runs' instructions as the private policy compiled them from its prompts: Home serves the round's in
 * ReadOverview and the assistant's in ReadBrief, so a new prompt reaches the runs with a release and no one pastes it.
 */
export interface OpsPrompts {
  readonly ops_round: string;
  readonly duet_full: string;
  readonly duet_light: string;
}

/** A prompt's bound in code points (the wire format Instructions). */
export const PROMPT_MAX = 6000;

export interface OpsPolicy {
  readonly version: 1;
  /** `approved` only once the owner approved all of the private documents. */
  readonly status: 'draft' | 'approved';
  readonly sha256: string;
  readonly policy: PolicySection;
  readonly ops: readonly PolicyOp[];
  /** In table order: the first matching rule applies. */
  readonly rules: readonly PolicyRule[];
  /**
   * The private apps that report to Home through its narrow report entrypoint (ops-report.ts), by the name their own
   * binding gives: no operation or rule names one, and none is an app Home reaches over an Ops binding.
   */
  readonly reserved_apps: readonly string[];
  /** The scheduled runs' instructions; null when the policy carries none. */
  readonly prompts: OpsPrompts | null;
}

/** What Home has: no secret, a refused one, or a parsed policy and its status. */
export type PolicyState =
  | { readonly status: 'missing' | 'invalid'; readonly policy: null }
  | { readonly status: 'draft' | 'approved'; readonly policy: OpsPolicy };

export const POLICY_MISSING: PolicyState = { status: 'missing', policy: null };
export const POLICY_INVALID: PolicyState = { status: 'invalid', policy: null };

// ---- the canonical serialization -------------------------------------------------------------------------------

function refuse(): never {
  throw new Error(OPS_POLICY_ERROR);
}

function need(valid: boolean): asserts valid {
  if (!valid) refuse();
}

/** Python's repr of a finite non-integral double: its shortest digits, fixed between 1e-4 and 1e16, else `d.ddde±XX`. */
function pythonFloat(value: number): string {
  const sign = value < 0 ? '-' : '';
  const [mantissa = '', power] = String(Math.abs(value)).split('e');
  const [whole = '', fraction = ''] = mantissa.split('.');
  const all = whole + fraction;
  const lead = all.search(/[1-9]/);
  const digits = all.slice(lead).replace(/0+$/, '');
  const exponent = (power === undefined ? 0 : Number(power)) + whole.length - 1 - lead;
  if (exponent >= -4 && exponent < 16) {
    if (exponent < 0) return `${sign}0.${'0'.repeat(-exponent - 1)}${digits}`;
    const point = exponent + 1;
    return `${sign}${digits.slice(0, point).padEnd(point, '0')}.${digits.slice(point) || '0'}`;
  }
  const rest = digits.slice(1);
  return `${sign}${digits[0] ?? ''}${rest === '' ? '' : `.${rest}`}e${exponent < 0 ? '-' : '+'}${String(Math.abs(exponent)).padStart(2, '0')}`;
}

/**
 * The generator's serialization of a JSON value (Python's json.dumps with sorted keys, compact separators and
 * ensure_ascii off): strings as JSON.stringify writes them, which for the formats the parser accepts is the same.
 * An integral number past the safe range has no exact form here and is refused; so is an integral float (`3.0`),
 * which JSON.parse cannot tell from `3`.
 */
export function canonicalJson(value: unknown): string {
  if (value === null || typeof value === 'boolean' || typeof value === 'string') return JSON.stringify(value);
  if (typeof value === 'number') {
    need(Number.isFinite(value));
    if (Number.isInteger(value)) {
      need(Number.isSafeInteger(value));
      return String(value);
    }
    return pythonFloat(value);
  }
  if (Array.isArray(value)) return `[${value.map(canonicalJson).join(',')}]`;
  need(typeof value === 'object');
  const object = value as Record<string, unknown>;
  return `{${Object.keys(object)
    .sort()
    .map((key) => `${JSON.stringify(key)}:${canonicalJson(object[key])}`)
    .join(',')}}`;
}

async function sha256Hex(text: string): Promise<string> {
  const digest = await crypto.subtle.digest('SHA-256', new TextEncoder().encode(text));
  return Array.from(new Uint8Array(digest), (byte) => byte.toString(16).padStart(2, '0')).join('');
}

// ---- closed shapes ---------------------------------------------------------------------------------------------

type Fields = Record<string, unknown>;

/** A plain object with exactly `required` and at most `optional` besides. */
function closed(value: unknown, required: readonly string[], optional: readonly string[] = []): Fields {
  need(typeof value === 'object' && value !== null && !Array.isArray(value));
  const object = value as Fields;
  need(required.every((key) => Object.hasOwn(object, key)));
  need(Object.keys(object).every((key) => required.includes(key) || optional.includes(key)));
  return object;
}

function list<T>(value: unknown, read: (entry: unknown) => T, min = 0, unique = false, max = LIST_MAX): T[] {
  need(Array.isArray(value) && value.length >= min && value.length <= max);
  const entries = value.map(read);
  if (unique) need(new Set(value.map((entry) => canonicalJson(entry))).size === value.length);
  return entries;
}

function integer(value: unknown, min = 0): number {
  need(typeof value === 'number' && Number.isSafeInteger(value) && value >= min && value <= INT_MAX);
  return value;
}

function oneOf<T extends string>(value: unknown, names: readonly T[]): T {
  need(typeof value === 'string' && (names as readonly string[]).includes(value));
  return value as T;
}

function code(value: unknown): string {
  need(isCode(value));
  return value;
}

/** An app or an ops-v1 source (`dashboard`, `cloudflare`). */
function app(value: unknown): string {
  need(isSource(value));
  return value;
}

/** Printable ASCII. */
function text(value: unknown): string {
  need(typeof value === 'string' && value.length >= 1 && value.length <= TEXT_MAX && /^[ -~]+$/.test(value));
  return value;
}

const codes = (value: unknown, min = 0, max = LIST_MAX): string[] => list(value, code, min, true, max);
const hhmm = (value: unknown): string => {
  need(typeof value === 'string' && /^([01][0-9]|2[0-3]):[0-5][0-9]$/.test(value));
  return value;
};

function timeZone(value: unknown): string {
  need(
    typeof value === 'string' && /^[A-Za-z][A-Za-z0-9_+-]*(\/[A-Za-z0-9_+-]+){0,3}$/.test(value) && value.length <= 64,
  );
  try {
    new Intl.DateTimeFormat('en-US', { timeZone: value }).resolvedOptions();
  } catch {
    refuse();
  }
  return value;
}

function opRef(value: unknown): OpRef {
  const object = closed(value, ['app', 'op']);
  return { app: app(object.app), op: code(object.op) };
}

function signalRef(value: unknown): SignalRef {
  const object = closed(value, ['source', 'code']);
  return { source: app(object.source), code: code(object.code) };
}

function checkInWindow(value: unknown): CheckInWindow {
  const object = closed(value, ['at', 'open_before_minutes', 'close_after_minutes']);
  return {
    at: list(object.at, hhmm, 1, true),
    open_before_minutes: integer(object.open_before_minutes),
    close_after_minutes: integer(object.close_after_minutes, 1),
  };
}

function readSlots(value: unknown): { at: string[] } {
  return { at: list(closed(value, ['at']).at, hhmm, 1, true) };
}

/** Each named field an integer of at least `min`. */
function integers<K extends string>(
  value: unknown,
  names: readonly K[],
  min: Partial<Record<K, number>> = {},
): Record<K, number> {
  const object = closed(value, names);
  return Object.fromEntries(names.map((name) => [name, integer(object[name], min[name] ?? 0)])) as Record<K, number>;
}

/** The connections whose grants the policy may date (personal-mcp's main and its two operations connections). */
export const CONNECTION_NAMES = ['main', 'ops', 'ops_owner'] as const;
export type ConnectionName = (typeof CONNECTION_NAMES)[number];
const GRANT_DATE = /^(20[0-9]{2})-(0[1-9]|1[0-2])-(0[1-9]|[12][0-9]|3[01])$/;

/** A `YYYY-MM-DD` date as its UTC midnight; a date that does not exist is refused. */
function grantDate(value: unknown): number {
  need(typeof value === 'string' && GRANT_DATE.test(value));
  const at = Date.parse(`${value}T00:00:00Z`);
  need(Number.isFinite(at) && new Date(at).toISOString().slice(0, 10) === value);
  return at;
}

/** The health thresholds, and the connections' grant length and dates (optional: an older policy has neither). */
function health(value: unknown): PolicySection['health'] {
  const names = [
    'agent_missing_after_missed_rounds',
    'brief_unread_after_hours',
    'home_tick_stale_after_minutes',
    'renewal_after_days',
  ] as const;
  const object = closed(value, names, ['grant_days', 'connections_granted']);
  const granted =
    object.connections_granted === undefined ? {} : closed(object.connections_granted, [], CONNECTION_NAMES);
  return {
    ...integers(Object.fromEntries(names.map((name) => [name, object[name]])), names, {
      agent_missing_after_missed_rounds: 1,
      brief_unread_after_hours: 1,
      home_tick_stale_after_minutes: 1,
      renewal_after_days: 1,
    }),
    ...(object.grant_days === undefined ? {} : { grant_days: integer(object.grant_days, 1) }),
    connections_granted: Object.fromEntries(
      CONNECTION_NAMES.filter((name) => granted[name] !== undefined).map((name) => [name, grantDate(granted[name])]),
    ),
  };
}

/** The fix runs' limits, and whether Home approves an agent's code change itself (optional, false when absent). */
function fixRun(value: unknown): PolicySection['fix_run'] {
  const object = closed(value, ['item_lock_max_minutes', 'merges_per_day', 'ci_failures_max'], ['auto_approve']);
  const auto = object.auto_approve ?? false;
  need(typeof auto === 'boolean');
  return {
    item_lock_max_minutes: integer(object.item_lock_max_minutes, 1),
    merges_per_day: integer(object.merges_per_day),
    ci_failures_max: integer(object.ci_failures_max, 1),
    auto_approve: auto,
  };
}

function debounceCodes(value: unknown): DebounceCodes {
  const object = closed(value, ['source', 'codes', 'checks']);
  return {
    source: object.source === '*' ? '*' : app(object.source),
    codes: codes(object.codes, 1),
    checks: integer(object.checks),
  };
}

/** When items open (optional): a default number of ticks, its window, and other numbers for some codes, each code once. */
function debounce(value: unknown): Debounce {
  const object = closed(value, ['checks', 'window_hours'], ['codes']);
  const entries = object.codes === undefined ? [] : list(object.codes, debounceCodes, 1);
  const keys = entries.flatMap((entry) => entry.codes.map((name) => `${entry.source}:${name}`));
  need(new Set(keys).size === keys.length);
  return { checks: integer(object.checks), window_hours: integer(object.window_hours, 1), codes: entries };
}

const SWITCH_DEFAULTS = ['off', 'read_only'] as const;
const GUARDED_PATH = /^[A-Za-z0-9_.*-]+(\/[A-Za-z0-9_.*-]+)*$/;

function section(value: unknown): PolicySection {
  const object = closed(
    value,
    [
      'time_zone',
      'cap_day',
      'windows',
      'lease',
      'fix_run',
      'health',
      'owner_caps',
      'agent_caps',
      'shelve_max_days',
      'decision_token_minutes',
      'attempts',
      'opposite_op_block_hours',
      'ops_command',
      'harmless_validity_days',
      'retention',
      'defaults',
      'auto_read_only',
      'home_only',
      'speak',
    ],
    ['debounce'],
  );
  const windows = closed(object.windows, ['ops_round', 'fix_run', 'duet_full', 'duet_light']);
  const command = closed(object.ops_command, ['pause_max_hours', 'ops']);
  const defaults = closed(object.defaults, ['agent_mode', 'mcp_command']);
  const triggers = closed(object.auto_read_only, ['agent_mode', 'mcp_command']);
  const homeOnly = closed(object.home_only, ['changes', 'effects', 'ops', 'guarded_paths']);
  const speak = closed(object.speak, ['light', 'full']);
  const reasons = (entries: unknown): SpeakReason[] => list(entries, (entry) => oneOf(entry, SPEAK_REASONS), 1, true);
  return {
    time_zone: timeZone(object.time_zone),
    cap_day: oneOf(object.cap_day, ['local', 'utc'] as const),
    windows: {
      ops_round: checkInWindow(windows.ops_round),
      fix_run: checkInWindow(windows.fix_run),
      duet_full: readSlots(windows.duet_full),
      duet_light: readSlots(windows.duet_light),
    },
    lease: integers(object.lease, ['max_minutes'], { max_minutes: 1 }),
    fix_run: fixRun(object.fix_run),
    health: health(object.health),
    owner_caps: integers(object.owner_caps, ['total', 'approve_t2', 'approve_code_fix', 'close_or_shelve']),
    agent_caps: integers(object.agent_caps, ['ops_per_round', 'ops_per_app_per_day', 't1_per_day']),
    shelve_max_days: integer(object.shelve_max_days, 1),
    decision_token_minutes: integer(object.decision_token_minutes, 1),
    attempts: integers(object.attempts, ['window_days', 'max_per_item_rule'], { window_days: 1 }),
    opposite_op_block_hours: integer(object.opposite_op_block_hours, 1),
    ops_command: { pause_max_hours: integer(command.pause_max_hours, 1), ops: list(command.ops, opRef, 0, true) },
    harmless_validity_days: integer(object.harmless_validity_days, 1),
    debounce: object.debounce === undefined ? null : debounce(object.debounce),
    retention: integers(object.retention, ['audit_days', 'closed_item_days'], { audit_days: 1, closed_item_days: 1 }),
    // A default never lets the agent or the owner's commands act: raising a switch is the owner's, on Home.
    defaults: {
      agent_mode: oneOf(defaults.agent_mode, SWITCH_DEFAULTS),
      mcp_command: oneOf(defaults.mcp_command, SWITCH_DEFAULTS),
    },
    auto_read_only: { agent_mode: codes(triggers.agent_mode), mcp_command: codes(triggers.mcp_command) },
    home_only: {
      changes: codes(homeOnly.changes),
      effects: codes(homeOnly.effects),
      ops: list(homeOnly.ops, opRef, 0, true),
      guarded_paths: list(
        homeOnly.guarded_paths,
        (entry) => {
          need(typeof entry === 'string' && entry.length <= 256 && GUARDED_PATH.test(entry));
          return entry;
        },
        0,
        true,
      ),
    },
    speak: { light: reasons(speak.light), full: reasons(speak.full) },
  };
}

function operation(value: unknown): PolicyOp {
  const object = closed(
    value,
    ['app', 'op', 'tier', 'undo', 'agent_per_day', 'effects'],
    ['until_max_hours', 'expected_signals', 'planned'],
  );
  const undo = oneOf(object.undo, ['expires', 'idempotent', 'manual'] as const);
  // A timed bound exactly for an operation that ends by itself.
  need(Object.hasOwn(object, 'until_max_hours') === (undo === 'expires'));
  need(object.planned === undefined || object.planned === true);
  return {
    app: app(object.app),
    op: code(object.op),
    tier: oneOf(object.tier, ['T1', 'T2'] as const),
    undo,
    until_max_hours: object.until_max_hours === undefined ? null : integer(object.until_max_hours, 1),
    agent_per_day: integer(object.agent_per_day),
    effects: codes(object.effects),
    expected_signals: object.expected_signals === undefined ? [] : list(object.expected_signals, signalRef, 1, true),
    planned: object.planned === true,
  };
}

function plan(value: unknown, kind?: 'needs_owner'): PolicyPlan {
  const object =
    kind === undefined ? closed(value, ['plan', 'hint'], ['ops']) : closed(value, ['kind', 'plan', 'hint'], ['ops']);
  const type = oneOf(object.plan, PLAN_TYPES);
  // Only a runtime_op plan names operations.
  need(Object.hasOwn(object, 'ops') === (type === 'runtime_op'));
  return {
    plan: type,
    hint: text(object.hint),
    ops: object.ops === undefined ? [] : codes(object.ops, 1, RULE_LISTS.ops),
  };
}

const optionalInteger = (value: unknown, min: number): number | null =>
  value === undefined ? null : integer(value, min);
const optionalApp = (value: unknown): string | null => (value === undefined ? null : app(value));

function disposition(value: unknown): Disposition {
  need(typeof value === 'object' && value !== null);
  const kind = oneOf((value as Fields).kind, ['t1_op', 't2_proposal', 'harmless', 'needs_owner'] as const);
  switch (kind) {
    case 't1_op': {
      const object = closed(
        value,
        ['kind', 'op', 'verify', 'max_attempts', 'then'],
        ['op_app', 'hours', 'expected_signals'],
      );
      const verify = closed(object.verify, ['expect'], ['metric']);
      const expect = oneOf(verify.expect, ['cleared', 'decreased'] as const);
      // `decreased` names the metric that must fall; `cleared` none.
      need(Object.hasOwn(verify, 'metric') === (expect === 'decreased'));
      return {
        kind,
        op: code(object.op),
        op_app: optionalApp(object.op_app),
        hours: optionalInteger(object.hours, 1),
        verify: { expect, metric: verify.metric === undefined ? null : code(verify.metric) },
        expected_signals:
          object.expected_signals === undefined
            ? []
            : list(object.expected_signals, signalRef, 1, true, RULE_LISTS.expected_signals),
        max_attempts: integer(object.max_attempts, 1),
        then: plan(object.then),
      };
    }
    case 't2_proposal': {
      const object = closed(value, ['kind', 'op', 'max_attempts', 'hint'], ['op_app', 'hours']);
      return {
        kind,
        op: code(object.op),
        op_app: optionalApp(object.op_app),
        hours: optionalInteger(object.hours, 1),
        max_attempts: integer(object.max_attempts, 1),
        hint: text(object.hint),
      };
    }
    case 'harmless': {
      const object = closed(value, ['kind', 'criteria', 'validity_days'], ['handler']);
      return {
        kind,
        criteria: codes(object.criteria, 1, RULE_LISTS.criteria),
        validity_days: integer(object.validity_days, 1),
        handler: object.handler === undefined ? null : code(object.handler),
      };
    }
    case 'needs_owner':
      return { kind, ...plan(value, kind) };
  }
}

function condition(value: unknown): PolicyCondition {
  const object = closed(value, ['metric', 'op', 'value']);
  need(
    typeof object.value === 'number' &&
      Number.isFinite(object.value) &&
      Math.abs(object.value) <= Number.MAX_SAFE_INTEGER,
  );
  return {
    metric: code(object.metric),
    op: oneOf(object.op, ['eq', 'ne', 'lt', 'le', 'gt', 'ge'] as const),
    value: object.value,
  };
}

/** Each prompt is plain text of 1 to PROMPT_MAX code points, newlines allowed, no control, format or invisible character. */
function prompts(value: unknown): OpsPrompts {
  const object = closed(value, ['ops_round', 'duet_full', 'duet_light']);
  const text = (entry: unknown): string => {
    need(isText(entry, PROMPT_MAX, true));
    return entry;
  };
  return { ops_round: text(object.ops_round), duet_full: text(object.duet_full), duet_light: text(object.duet_light) };
}

function rule(value: unknown): PolicyRule {
  const object = closed(
    value,
    ['id', 'app', 'source', 'security', 'signals', 'disposition'],
    ['conditions', 'explained_by', 'explained_by_others'],
  );
  need(isId(object.id) && typeof object.security === 'boolean');
  const what = disposition(object.disposition);
  // Only a harmless verdict is explained by another open item (as the private generator holds): the agent's verdict on
  // one item never moves another between runnable rules, each with its own attempts.
  need((object.explained_by === undefined && object.explained_by_others === undefined) || what.kind === 'harmless');
  return {
    id: object.id,
    app: app(object.app),
    source: object.source === '*' ? '*' : app(object.source),
    security: object.security,
    signals: codes(object.signals, 1, RULE_LISTS.signals),
    conditions:
      object.conditions === undefined ? [] : list(object.conditions, condition, 1, false, RULE_LISTS.conditions),
    explained_by: object.explained_by === undefined ? [] : codes(object.explained_by, 1, RULE_LISTS.explained_by),
    explained_by_others:
      object.explained_by_others === undefined
        ? []
        : list(object.explained_by_others, signalRef, 1, true, RULE_LISTS.explained_by_others),
    disposition: what,
  };
}

// ---- the cross-check -------------------------------------------------------------------------------------------

/** Home's own item sources: its own (`dashboard`), the account's (`cloudflare`) and its rules for any app (`*`). */
const HOME_SOURCES: readonly string[] = ['dashboard', 'cloudflare', '*'];
const SIGNAL_HOME_SOURCES: readonly string[] = ['dashboard', 'cloudflare'];
/**
 * The apps the `*` rules cover: the public registry's entries. A private catalog's entries (its public probes) and a
 * reserved app's reports keep only rules of their own source, so their items reach the owner unless the private policy
 * names them: an any-app refresh would otherwise spend Home's operation cap on a private outage.
 */
const ANY_APP_SOURCES: ReadonlySet<string> = new Set(REGISTRY.entries.map((entry) => entry.id));

/** A debounce names sources as the rules do: Home's own, or a registry entry's. */
function debounceSources(debounce: Debounce | null, entries: ReadonlySet<string>): void {
  for (const entry of debounce?.codes ?? []) need(HOME_SOURCES.includes(entry.source) || entries.has(entry.source));
}

/**
 * Refuses a policy that disagrees with the registry or with itself. The apps declare the facts of their operations in
 * app.toml (REGISTRY.operations): a policy operation the registry declares must have its tier, undo and timed bound,
 * and `shed` is exactly ops-v1's guard (method `set_guard`); one it lacks must be marked `planned` (it stays not
 * offered until an app declares it). The apps and sources the rules (and the debounce's sources) name are registry
 * entries, but for Home's own sources, which only Home's rules use; an operation of an app without an entry (infrastructure) can only be planned.
 * Every operation a rule, a plan, the owner's commands or the Home-only list names is one of the policy's, a T1 rule's
 * of tier T1 and a proposal's or a runtime plan's of tier T2. A reserved app is no Home source, no app of an
 * operation or a rule, and no registry entry Home reads over its Ops binding or Home itself.
 */
export function crossCheck(policy: OpsPolicy, registry: RegistryDef): void {
  const entries = new Set(registry.entries.map((entry) => entry.id));
  const home = registry.entries.find((entry) => entry.status.type === 'self')?.id;
  need(home !== undefined);
  const known = (source: string): boolean => entries.has(source) || SIGNAL_HOME_SOURCES.includes(source);
  const byKey = new Map<string, PolicyOp>();
  for (const op of policy.ops) {
    const key = `${op.app}:${op.op}`;
    need(!byKey.has(key));
    byKey.set(key, op);
    need(op.expected_signals.every((signal) => known(signal.source)));
    const declared = registry.operations.find((entry) => entry.entry === op.app && entry.id === op.op);
    if (declared === undefined) {
      need(op.planned);
      continue;
    }
    need(
      entries.has(op.app) &&
        declared.tier === op.tier &&
        declared.undo === op.undo &&
        declared.until_max_hours === op.until_max_hours,
    );
    need((declared.method === 'set_guard') === (op.op === 'shed'));
  }
  const operationOf = (app: string, op: string): PolicyOp => byKey.get(`${app}:${op}`) ?? refuse();
  for (const ref of [...policy.policy.ops_command.ops, ...policy.policy.home_only.ops]) operationOf(ref.app, ref.op);
  const runtimeOps = (target: PolicyPlan, app: string): void => {
    for (const name of target.ops) need(operationOf(app, name).tier === 'T2');
  };
  const ids = new Set<string>();
  for (const entry of policy.rules) {
    need(!ids.has(entry.id));
    ids.add(entry.id);
    need(entries.has(entry.app));
    need(HOME_SOURCES.includes(entry.source) ? entry.app === home : entries.has(entry.source));
    // The rule's own source has its own list: named among the others it would never match (items/store.ts openCodes).
    need(entry.explained_by_others.every(({ source }) => known(source) && source !== entry.source));
    const { disposition: what } = entry;
    if (what.kind === 't1_op' || what.kind === 't2_proposal') {
      const target = operationOf(what.op_app ?? entry.app, what.op);
      need(target.tier === (what.kind === 't1_op' ? 'T1' : 'T2'));
    }
    if (what.kind === 't1_op') {
      need(what.expected_signals.every((signal) => known(signal.source)));
      runtimeOps(what.then, entry.app);
    }
    if (what.kind === 'needs_owner') runtimeOps(what, entry.app);
  }
  debounceSources(policy.policy.debounce, entries);
  const named = new Set([
    ...policy.ops.map((op) => op.app),
    ...policy.rules.flatMap((entry) => [entry.app, entry.source]),
  ]);
  const reached = new Set(
    registry.entries
      .filter((entry) => entry.status.type === 'ops_v1' || entry.status.type === 'self')
      .map((entry) => entry.id),
  );
  for (const app of policy.reserved_apps) need(!HOME_SOURCES.includes(app) && !named.has(app) && !reached.has(app));
}

// ---- reading -------------------------------------------------------------------------------------------------

/** Parses and checks OPS_POLICY against `registry` (Home's, its private registration included); throws OPS_POLICY_INVALID. */
export async function parseOpsPolicy(raw: string, registry: RegistryDef): Promise<OpsPolicy> {
  try {
    need(typeof raw === 'string' && new TextEncoder().encode(raw).byteLength <= OPS_POLICY_MAX_BYTES);
    const value: unknown = JSON.parse(raw);
    // Exactly the generator's serialization: no other spacing, order or escape, and no duplicate key.
    need(canonicalJson(value) === raw);
    const object = closed(
      value,
      ['version', 'status', 'policy', 'ops', 'rules', 'reserved_apps', 'sha256'],
      ['prompts'],
    );
    need(object.version === 1 && typeof object.sha256 === 'string' && /^[0-9a-f]{64}$/.test(object.sha256));
    const content = { ...object };
    delete content.sha256;
    need((await sha256Hex(canonicalJson(content))) === object.sha256);
    const policy: OpsPolicy = {
      version: 1,
      status: oneOf(object.status, ['draft', 'approved'] as const),
      sha256: object.sha256,
      policy: section(object.policy),
      ops: list(object.ops, operation, 1),
      rules: list(object.rules, rule, 1),
      reserved_apps: list(object.reserved_apps, app, 0, true),
      prompts: object.prompts === undefined ? null : prompts(object.prompts),
    };
    crossCheck(policy, registry);
    return policy;
  } catch {
    throw new Error(OPS_POLICY_ERROR);
  }
}

/** A code point's UTF-8 size. */
const utf8Size = (point: number): number => (point < 0x80 ? 1 : point < 0x800 ? 2 : point < 0x10000 ? 3 : 4);

/** Base64 of gzip's output, padded, nothing else: the form encodeOpsPolicy writes. */
const ENCODED = /^(?:[A-Za-z0-9+/]{4})*(?:[A-Za-z0-9+/]{2}==|[A-Za-z0-9+/]{3}=)?$/;
/** Bytes per String.fromCharCode call while encoding, well below any engine's argument limit. */
const BASE64_STEP = 0x2000;

/** All of a stream's bytes, refusing more than `max`. */
async function bounded(stream: ReadableStream<Uint8Array>, max: number): Promise<Uint8Array> {
  const reader = stream.getReader();
  const chunks: Uint8Array[] = [];
  let size = 0;
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    size += value.byteLength;
    if (size > max) {
      await reader.cancel();
      refuse();
    }
    chunks.push(value);
  }
  const out = new Uint8Array(size);
  let at = 0;
  for (const chunk of chunks) {
    out.set(chunk, at);
    at += chunk.byteLength;
  }
  return out;
}

/**
 * The compiled text as the release deploys it: its UTF-8 gzipped, in base64 (about a quarter of its size, the JSON's
 * keys and words repeating). Throws OPS_POLICY_INVALID for an empty text or one over OPS_POLICY_MAX_BYTES.
 */
export async function encodeOpsPolicy(raw: string): Promise<string> {
  const text = new TextEncoder().encode(raw);
  need(text.byteLength >= 1 && text.byteLength <= OPS_POLICY_MAX_BYTES);
  const zipped = new Blob([text]).stream().pipeThrough(new CompressionStream('gzip'));
  const bytes = await bounded(zipped, OPS_POLICY_MAX_BYTES);
  let binary = '';
  for (let at = 0; at < bytes.byteLength; at += BASE64_STEP)
    binary += String.fromCharCode(...bytes.subarray(at, at + BASE64_STEP));
  return btoa(binary);
}

/**
 * The compiled text from what joinOpsPolicy returns: base64 of gzip expanded, never past OPS_POLICY_MAX_BYTES, or a
 * text that starts with `{` as it is (the form releases deployed before they compressed). Throws OPS_POLICY_INVALID
 * for anything else; the text itself is then still parseOpsPolicy's to check.
 */
export async function decodeOpsPolicy(joined: string): Promise<string> {
  if (joined.startsWith('{')) return joined;
  need(joined.length > 0 && joined.length <= OPS_POLICY_ENCODED_MAX_BYTES && ENCODED.test(joined));
  const binary = atob(joined);
  const bytes = new Uint8Array(binary.length);
  for (let at = 0; at < binary.length; at++) bytes[at] = binary.charCodeAt(at);
  try {
    const expanded = new Blob([bytes]).stream().pipeThrough(new DecompressionStream('gzip'));
    return new TextDecoder('utf-8', { fatal: true, ignoreBOM: true }).decode(
      await bounded(expanded, OPS_POLICY_MAX_BYTES),
    );
  } catch {
    return refuse();
  }
}

/**
 * The deployed text (encodeOpsPolicy's) as the release writes it: every name of OPS_POLICY_CHUNK_NAMES, in order, the
 * text cut at code points into parts of at most OPS_POLICY_CHUNK_BYTES, the names left over OPS_POLICY_UNUSED. Throws
 * OPS_POLICY_INVALID for an empty text or one that needs more parts.
 */
export function splitOpsPolicy(raw: string): Record<OpsPolicyChunkName, string> {
  const parts: string[] = [];
  let part = '';
  let bytes = 0;
  for (const char of raw) {
    const size = utf8Size(char.codePointAt(0) ?? 0);
    if (bytes + size > OPS_POLICY_CHUNK_BYTES) {
      parts.push(part);
      part = '';
      bytes = 0;
    }
    part += char;
    bytes += size;
  }
  if (part !== '') parts.push(part);
  need(parts.length >= 1 && parts.length <= OPS_POLICY_CHUNK_NAMES.length);
  return Object.fromEntries(
    OPS_POLICY_CHUNK_NAMES.map((name, index) => [name, parts[index] ?? OPS_POLICY_UNUSED]),
  ) as Record<OpsPolicyChunkName, string>;
}

/**
 * The deployed text from its secrets (decodeOpsPolicy's input): the parts up to the first unused one (absent, empty or
 * OPS_POLICY_UNUSED) joined; undefined when there is none. Throws OPS_POLICY_INVALID for a part after an unused one or over
 * OPS_POLICY_CHUNK_BYTES. A part missing at the end, or a stale one, fails the text's own checks.
 */
export function joinOpsPolicy(secrets: OpsPolicySecrets): string | undefined {
  const parts: string[] = [];
  let ended = false;
  for (const name of OPS_POLICY_CHUNK_NAMES) {
    const value: unknown = secrets[name];
    if (value === undefined || value === '' || value === OPS_POLICY_UNUSED) {
      ended = true;
      continue;
    }
    need(!ended && typeof value === 'string' && new TextEncoder().encode(value).byteLength <= OPS_POLICY_CHUNK_BYTES);
    parts.push(value);
  }
  return parts.length === 0 ? undefined : parts.join('');
}

let cachedJoined: string | undefined;
let cachedRegistry: RegistryDef | undefined;
let cachedState: PolicyState | undefined;

/** Home's policy state from its secrets: missing when none is set, invalid when refused (cached per value). */
export async function loadOpsPolicy(secrets: OpsPolicySecrets, registry: RegistryDef): Promise<PolicyState> {
  let joined: string | undefined;
  try {
    joined = joinOpsPolicy(secrets);
  } catch {
    return POLICY_INVALID;
  }
  if (joined === undefined) return POLICY_MISSING;
  if (joined === cachedJoined && registry === cachedRegistry && cachedState !== undefined) return cachedState;
  let state: PolicyState;
  try {
    const policy = await parseOpsPolicy(await decodeOpsPolicy(joined), registry);
    state = { status: policy.status, policy };
  } catch {
    state = POLICY_INVALID;
  }
  cachedJoined = joined;
  cachedRegistry = registry;
  cachedState = state;
  return state;
}

// ---- what Home does with it ----------------------------------------------------------------------------------

const AGENT_MODES: readonly AgentMode[] = ['off', 'read_only', 'allow_t1'];
const COMMAND_SWITCHES: readonly CommandSwitch[] = ['off', 'read_only', 'allow'];

/** The lower of two values of an ordered switch. */
function lower<T>(order: readonly T[], a: T, b: T): T {
  return order.indexOf(a) <= order.indexOf(b) ? a : b;
}

/**
 * The agent mode in effect: the stored value (the policy's default until the owner sets one), never above what the
 * policy's state allows. Without a valid policy the agent is off; a draft policy lets it read at most.
 */
export function effectiveAgentMode(state: PolicyState, stored?: AgentMode): AgentMode {
  if (state.policy === null) return 'off';
  const value = stored ?? state.policy.policy.defaults.agent_mode;
  return lower(AGENT_MODES, value, state.status === 'draft' ? 'read_only' : 'allow_t1');
}

/**
 * The owner's command switch in effect (`/ops-owner`'s writes): the stored value or the policy's default, read-only at
 * most without a valid policy. A draft does not lower it: tightening commands work; approvals are refused by the
 * inbox (items/machine.ts `policy_draft`).
 */
export function effectiveCommandSwitch(state: PolicyState, stored?: CommandSwitch): CommandSwitch {
  if (state.policy === null) return lower(COMMAND_SWITCHES, stored ?? 'read_only', 'read_only');
  return stored ?? state.policy.policy.defaults.mcp_command;
}

/**
 * The rules an item of `source` and `code` may match, in their order: its source's own, then (a public registry app's,
 * ANY_APP_SOURCES) the `*` rules.
 */
export function rulesFor(policy: OpsPolicy, source: string, code: string): PolicyRule[] {
  const own = policy.rules.filter((entry) => entry.source === source && entry.signals.includes(code));
  if (SIGNAL_HOME_SOURCES.includes(source) || !ANY_APP_SOURCES.has(source)) return own;
  return [...own, ...policy.rules.filter((entry) => entry.source === '*' && entry.signals.includes(code))];
}

/** Whether `condition` holds on `metrics`: a metric the item does not have fails it. */
function holds(condition: PolicyCondition, metrics: Readonly<Record<string, number>>): boolean {
  const value = Object.hasOwn(metrics, condition.metric) ? metrics[condition.metric] : undefined;
  if (typeof value !== 'number' || !Number.isFinite(value)) return false;
  switch (condition.op) {
    case 'eq':
      return value === condition.value;
    case 'ne':
      return value !== condition.value;
    case 'lt':
      return value < condition.value;
    case 'le':
      return value <= condition.value;
    case 'gt':
      return value > condition.value;
    case 'ge':
      return value >= condition.value;
  }
}

/**
 * Newsletter's Notion operations (newsletter/app.toml; newsletter/docs/notion.md) read back, or hand back to the
 * consumer, writes of its Notion replica only. Home offers them, under whatever rule, only on an item that proves it
 * holds such writes alone: Fleet's `newsletter_side_effect_unknown` whose `notion` is above 0 and `delivery` 0
 * (fleet/worker/src/health.ts). An unknown delivery or packet outcome is never handled automatically
 * (newsletter/AGENTS.md): an item that reports one, or does not say, gets neither operation from any rule, and so
 * reaches the owner.
 */
export const NOTION_REPLICA_OPS = {
  app: 'newsletter',
  code: 'newsletter_side_effect_unknown',
  ops: ['newsletter_notion_reconcile', 'newsletter_notion_retry'],
} as const;

/** Whether `op` of `app` is one of NOTION_REPLICA_OPS. */
export function isNotionReplicaOp(app: string, op: string): boolean {
  return app === NOTION_REPLICA_OPS.app && (NOTION_REPLICA_OPS.ops as readonly string[]).includes(op);
}

/** Whether `item` proves it holds unknown Notion replica writes alone, the only items NOTION_REPLICA_OPS act on. */
export function notionReplicaOnly(item: Pick<Item, 'app' | 'code' | 'evidence'>): boolean {
  const { delivery, notion } = item.evidence.metrics;
  return (
    item.app === NOTION_REPLICA_OPS.app &&
    item.code === NOTION_REPLICA_OPS.code &&
    delivery === 0 &&
    notion !== undefined &&
    notion > 0
  );
}

/** Whether one of the items `entry` is explained by is in `open`, or it needs none. */
function explained(entry: PolicyRule, open: ReadonlySet<string>): boolean {
  const names = [...entry.explained_by, ...entry.explained_by_others.map(({ source, code }) => `${source}/${code}`)];
  return names.length === 0 || names.some((name) => open.has(name));
}

/** Whether `entry` names one of NOTION_REPLICA_OPS: to run, to propose, or among its plan's operations. */
function namesNotionReplicaOp(entry: PolicyRule): boolean {
  const what = entry.disposition;
  if ((what.kind === 't1_op' || what.kind === 't2_proposal') && isNotionReplicaOp(what.op_app ?? entry.app, what.op))
    return true;
  const plan = what.kind === 'needs_owner' ? what : what.kind === 't1_op' ? what.then : null;
  return plan !== null && plan.ops.some((op) => isNotionReplicaOp(entry.app, op));
}

/**
 * The rule that applies to an item (the private policy's rule semantics): the first of rulesFor whose conditions all
 * hold on the item's metrics and, when it names explaining items, one of those is in `open` (the other open items, as
 * items/store.ts openCodes names them); null when none does. A rule naming one of Newsletter's Notion operations never
 * applies to an item that does not prove it holds Notion replica writes alone (NOTION_REPLICA_OPS).
 */
export function applicableRule(
  policy: OpsPolicy,
  item: Pick<Item, 'app' | 'code' | 'evidence'>,
  open: ReadonlySet<string>,
): PolicyRule | null {
  return (
    rulesFor(policy, item.app, item.code).find(
      (entry) =>
        entry.conditions.every((condition) => holds(condition, item.evidence.metrics)) &&
        explained(entry, open) &&
        (!namesNotionReplicaOp(entry) || notionReplicaOnly(item)),
    ) ?? null
  );
}

/**
 * The scheduled loop of the owner's project that takes `item` (graph_review: the link graph's daily review): the
 * handler of the harmless rule that applies to it; null when none does. Home never approves a code change for such an
 * item itself, and the brief lists it apart (handed_off): the loop, not a fix run, works on it.
 */
export function loopOf(
  policy: OpsPolicy,
  item: Pick<Item, 'app' | 'code' | 'evidence'>,
  open: ReadonlySet<string>,
): string | null {
  const entry = applicableRule(policy, item, open);
  return entry?.disposition.kind === 'harmless' ? entry.disposition.handler : null;
}

/** The security class of a source's code by the rules that may cover it (any security rule makes it one); null: no rule. */
export function securityOf(policy: OpsPolicy, source: string, code: string): boolean | null {
  const rules = rulesFor(policy, source, code);
  return rules.length === 0 ? null : rules.some((entry) => entry.security);
}

/**
 * The ticks a condition of `source` and `code` waits for: the number its source gives the code, else (a public registry
 * app's, as rulesFor) the number `*` gives it, else the default.
 */
export function debounceChecks(debounce: Debounce, source: string, code: string): number {
  const of = (named: string): number | undefined =>
    debounce.codes.find((entry) => entry.source === named && entry.codes.includes(code))?.checks;
  const anyApp = SIGNAL_HOME_SOURCES.includes(source) || !ANY_APP_SOURCES.has(source) ? undefined : of('*');
  return of(source) ?? anyApp ?? debounce.checks;
}

/**
 * The inbox's bounds from a valid policy; null without one (the inbox then deletes, extends and approves nothing, and
 * opens every item at its condition's first sighting, as it does under a policy without `debounce`).
 */
export function inboxPolicy(state: PolicyState): InboxPolicy | null {
  const policy = state.policy;
  if (policy === null) return null;
  const { retention, attempts, shelve_max_days, debounce } = policy.policy;
  return {
    status: policy.status,
    closed_item_ms: retention.closed_item_days * DAY_MS,
    audit_ms: retention.audit_days * DAY_MS,
    attempt_window_ms: attempts.window_days * DAY_MS,
    shelve_max_ms: shelve_max_days * DAY_MS,
    harmlessMs(ruleId, item, open) {
      // Only the rule Home itself finds for the item: citing a later or a conditional one whose bound fails gives nothing.
      const entry = applicableRule(policy, item, open);
      if (entry === null || entry.id !== ruleId || entry.disposition.kind !== 'harmless') return null;
      return entry.disposition.validity_days * DAY_MS;
    },
    openAfter: (source, code) => (debounce === null ? 0 : debounceChecks(debounce, source, code)),
    sighting_window_ms: debounce === null ? 0 : debounce.window_hours * HOUR_MS,
  };
}

/**
 * The brief's thresholds, speak lists, security class and the loops that take items (loopOf). Without a valid policy:
 * Home's own tick threshold (`fallbackTickStaleMs`, the digest's tick_stale), no unread-brief reason, every reason for a
 * full read and only new critical items for a light one, every item of the security class (its rules are unknown: a
 * plan stays as hidden as the policy kept it) and no loop.
 */
export function briefPolicy(state: PolicyState, fallbackTickStaleMs: number): BriefPolicy {
  const policy = state.policy;
  if (policy === null) {
    return {
      home_tick_stale_ms: fallbackTickStaleMs,
      brief_unread_ms: null,
      speak: null,
      security: () => true,
      loop: () => null,
    };
  }
  const { health, speak } = policy.policy;
  return {
    home_tick_stale_ms: health.home_tick_stale_after_minutes * MINUTE_MS,
    brief_unread_ms: health.brief_unread_after_hours * HOUR_MS,
    speak: { full: speak.full, light: speak.light },
    security: (source, code) => securityOf(policy, source, code) ?? isSecurityCode(code),
    loop: (item, open) => loopOf(policy, item, open),
  };
}

/**
 * Home's own inbox conditions of its policy: a missing or invalid one is critical (the agent is off and nothing can be
 * approved), with `missing` 1 or 0. Never part of the digest or the strip.
 */
export function policyConditions(
  state: PolicyState,
): Pick<OpsReportItem, 'source' | 'code' | 'severity' | 'metrics'>[] {
  if (state.policy !== null) return [];
  return [
    {
      source: 'dashboard',
      code: POLICY_INVALID_CODE,
      severity: 'critical',
      metrics: { missing: state.status === 'missing' ? 1 : 0 },
    },
  ];
}
