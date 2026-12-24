/**
 * Home's reader of the ops policy (docs/design.md §13): what Home and the repair run may do by themselves, as the
 * private generator compiles it, the only place the guardrails' caps, thresholds and lists live. What Home does with
 * an error is on the error's card (signal-cards.ts), not here. Nothing here holds a policy value: the values come from
 * the row the Settings workflow writes (settings.ts).
 *
 * The text is one compact JSON object with sorted keys (`ops`, `policy`, optional `prompts`, `reserved_apps`,
 * `sha256`, `status`, `version`) and `sha256` over the rest, exactly as the generator serializes it, at most
 * OPS_POLICY_MAX_BYTES, so a damaged text fails its hash. Home reads it strictly: the text must be that serialization of
 * what it parses (no other spacing, key order, escape or duplicate key), the hash must match, every object is closed (an
 * unknown field refuses the policy) and every value has its format and a generic sanity bound. The design's own limits
 * are the generator's to enforce. Then the policy must agree with the registry (crossCheck). Any refusal is the fixed
 * OPS_POLICY_INVALID; no value is ever logged or returned. Fields of the releases before the cards (the RETIRED lists:
 * rules, windows, rounds, approvals) are taken and ignored until the generator writes them no more.
 *
 * What Home does with it: the effective switch values (effectiveAgentMode, effectiveCommandSwitch), the inbox's time
 * bounds (inboxPolicy), and the inbox item a missing or invalid policy opens
 * (policyConditions).
 */
import type { OpsReportItem } from '@ziyixi/proto/ops/v1/ops_wire';
import { isCode, isSource, isText, type InboxPolicy } from './items/schema.ts';
import type { RegistryDef } from './registry-types.ts';
import { DAY_MS } from './time.ts';

export const OPS_POLICY_ERROR = 'OPS_POLICY_INVALID';
/** Home's bound of the compiled text (the generator's is the same 256 KiB). */
export const OPS_POLICY_MAX_BYTES = 256 * 1024;
/** The inbox item of a missing or invalid policy (source `dashboard`). */
export const POLICY_INVALID_CODE = 'ops_policy_invalid';

/** Generic sanity bounds, far above any value the design allows: they keep arithmetic and lists finite, nothing more. */
const INT_MAX = 100_000;
const LIST_MAX = 512;

export type Tier = 'T1' | 'T2';
export type Undo = 'expires' | 'idempotent' | 'manual';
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

/** The policy section: every field the generator writes, by name (their meaning: the private policy's README). */
export interface PolicySection {
  readonly time_zone: string;
  readonly cap_day: 'local' | 'utc';
  readonly fix_run: {
    readonly item_lock_max_minutes: number;
    readonly merges_per_day: number;
    /** The owner's scheduled task Home starts when a repair waits (guardrails/wake.ts); absent: Home wakes no run. */
    readonly wake_task?: string;
  };
  readonly health: {
    readonly brief_unread_after_hours: number;
    readonly home_tick_stale_after_minutes: number;
    readonly renewal_after_days: number;
    /** How long a connection's grant lasts, in days; absent (an older policy): no connection is judged. */
    readonly grant_days?: number;
    /** When each connection was last granted (epoch ms, the date's UTC midnight); one left out is not judged. */
    readonly connections_granted: Readonly<Partial<Record<ConnectionName, number>>>;
  };
  readonly owner_caps: { readonly total: number; readonly close_or_shelve: number };
  readonly agent_caps: { readonly ops_per_app_per_day: number; readonly t1_per_day: number };
  readonly shelve_max_days: number;
  readonly opposite_op_block_hours: number;
  readonly ops_command: { readonly pause_max_hours: number; readonly ops: readonly OpRef[] };
  readonly retention: { readonly audit_days: number; readonly closed_item_days: number };
  readonly defaults: { readonly agent_mode: 'off' | 'read_only'; readonly mcp_command: 'off' | 'read_only' };
  readonly auto_read_only: { readonly agent_mode: readonly string[]; readonly mcp_command: readonly string[] };
  readonly home_only: {
    readonly ops: readonly OpRef[];
    readonly guarded_paths: readonly string[];
  };
}

/**
 * The assistant's instructions for the daily report as the private policy compiled them: Home serves them in ReadBrief,
 * so a new prompt reaches the assistant with a release and no one pastes it.
 */
export interface OpsPrompts {
  readonly brief: string;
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
  /**
   * The private apps that report to Home through its narrow report entrypoint (ops-report.ts), by the name their own
   * binding gives: no operation names one, and none is an app Home reaches over an Ops binding.
   */
  readonly reserved_apps: readonly string[];
  /** The assistant's instructions; null when the policy carries none. */
  readonly prompts: OpsPrompts | null;
}

/** What Home has: no policy, only a refused one, or a parsed policy and its status. */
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

const codes = (value: unknown, min = 0, max = LIST_MAX): string[] => list(value, code, min, true, max);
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

/** Each named field an integer of at least `min`; those of `retired` are taken and dropped. */
function integers<K extends string>(
  value: unknown,
  names: readonly K[],
  min: Partial<Record<K, number>> = {},
  retired: readonly string[] = [],
): Record<K, number> {
  const object = closed(value, names, retired);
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
  const names = ['brief_unread_after_hours', 'home_tick_stale_after_minutes', 'renewal_after_days'] as const;
  const object = closed(value, names, ['grant_days', 'connections_granted', 'agent_missing_after_missed_rounds']);
  const granted =
    object.connections_granted === undefined ? {} : closed(object.connections_granted, [], CONNECTION_NAMES);
  return {
    ...integers(Object.fromEntries(names.map((name) => [name, object[name]])), names, {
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

/** A scheduled task's id, which goes into the wake's URL as it stands. */
const WAKE_TASK = /^trig_[A-Za-z0-9]{8,64}$/;

/** The repair runs' limits, and the scheduled task Home starts for one (optional). */
function fixRun(value: unknown): PolicySection['fix_run'] {
  const object = closed(
    value,
    ['item_lock_max_minutes', 'merges_per_day'],
    ['wake_task', 'ci_failures_max', 'auto_approve'],
  );
  const task = object.wake_task;
  need(task === undefined || (typeof task === 'string' && WAKE_TASK.test(task)));
  return {
    item_lock_max_minutes: integer(object.item_lock_max_minutes, 1),
    merges_per_day: integer(object.merges_per_day),
    ...(task === undefined ? {} : { wake_task: task }),
  };
}

const SWITCH_DEFAULTS = ['off', 'read_only'] as const;
/** Fields of the policy section from before the cards. */
const RETIRED_FIELDS = [
  'windows',
  'lease',
  'decision_token_minutes',
  'attempts',
  'harmless_validity_days',
  'debounce',
  'speak',
];
const GUARDED_PATH = /^[A-Za-z0-9_.*-]+(\/[A-Za-z0-9_.*-]+)*$/;

function section(value: unknown): PolicySection {
  const object = closed(
    value,
    [
      'time_zone',
      'cap_day',
      'fix_run',
      'health',
      'owner_caps',
      'agent_caps',
      'shelve_max_days',
      'opposite_op_block_hours',
      'ops_command',
      'retention',
      'defaults',
      'auto_read_only',
      'home_only',
    ],
    RETIRED_FIELDS,
  );
  const command = closed(object.ops_command, ['pause_max_hours', 'ops']);
  const defaults = closed(object.defaults, ['agent_mode', 'mcp_command']);
  const triggers = closed(object.auto_read_only, ['agent_mode', 'mcp_command']);
  const homeOnly = closed(object.home_only, ['ops', 'guarded_paths'], ['changes', 'effects']);
  return {
    time_zone: timeZone(object.time_zone),
    cap_day: oneOf(object.cap_day, ['local', 'utc'] as const),
    fix_run: fixRun(object.fix_run),
    health: health(object.health),
    owner_caps: integers(object.owner_caps, ['total', 'close_or_shelve'], {}, ['approve_t2', 'approve_code_fix']),
    agent_caps: integers(object.agent_caps, ['ops_per_app_per_day', 't1_per_day'], {}, ['ops_per_round']),
    shelve_max_days: integer(object.shelve_max_days, 1),
    opposite_op_block_hours: integer(object.opposite_op_block_hours, 1),
    ops_command: { pause_max_hours: integer(command.pause_max_hours, 1), ops: list(command.ops, opRef, 0, true) },
    retention: integers(object.retention, ['audit_days', 'closed_item_days'], { audit_days: 1, closed_item_days: 1 }),
    // A default never lets the agent or the owner's commands act: raising a switch is the owner's, on Home.
    defaults: {
      agent_mode: oneOf(defaults.agent_mode, SWITCH_DEFAULTS),
      mcp_command: oneOf(defaults.mcp_command, SWITCH_DEFAULTS),
    },
    auto_read_only: { agent_mode: codes(triggers.agent_mode), mcp_command: codes(triggers.mcp_command) },
    home_only: {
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

/** The prompt is plain text of 1 to PROMPT_MAX code points, newlines allowed, no control, format or invisible character. */
function prompts(value: unknown): OpsPrompts | null {
  const object = closed(value, [], ['brief', 'ops_round', 'duet_full', 'duet_light']);
  if (object.brief === undefined) return null;
  need(isText(object.brief, PROMPT_MAX, true));
  return { brief: object.brief };
}

// ---- the cross-check -------------------------------------------------------------------------------------------

/** Home's own item sources: its own (`dashboard`) and the account's (`cloudflare`). */
const HOME_SOURCES: readonly string[] = ['dashboard', 'cloudflare'];

/**
 * Refuses a policy that disagrees with the registry or with itself. The apps declare the facts of their operations in
 * app.toml (REGISTRY.operations): a policy operation the registry declares must have its tier, undo and timed bound,
 * and `shed` is exactly ops-v1's guard (method `set_guard`); one it lacks must be marked `planned` (it stays not
 * offered until an app declares it); an operation of an app without an entry (infrastructure) can only be planned. Every
 * operation the owner's commands or the Home-only list names is one of the policy's. A reserved app is no Home source, no
 * app of an operation, and no registry entry Home reads over its Ops binding or Home itself.
 */
export function crossCheck(policy: OpsPolicy, registry: RegistryDef): void {
  const entries = new Set(registry.entries.map((entry) => entry.id));
  const known = (source: string): boolean => entries.has(source) || HOME_SOURCES.includes(source);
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
  for (const ref of [...policy.policy.ops_command.ops, ...policy.policy.home_only.ops])
    need(byKey.has(`${ref.app}:${ref.op}`));
  const named = new Set(policy.ops.map((op) => op.app));
  const reached = new Set(
    registry.entries
      .filter((entry) => entry.status.type === 'ops_v1' || entry.status.type === 'self')
      .map((entry) => entry.id),
  );
  for (const app of policy.reserved_apps) need(!HOME_SOURCES.includes(app) && !named.has(app) && !reached.has(app));
}

// ---- reading -------------------------------------------------------------------------------------------------

/** Parses and checks the compiled text against `registry` (Home's, its private registration included); throws OPS_POLICY_INVALID. */
export async function parseOpsPolicy(raw: string, registry: RegistryDef): Promise<OpsPolicy> {
  try {
    need(typeof raw === 'string' && new TextEncoder().encode(raw).byteLength <= OPS_POLICY_MAX_BYTES);
    const value: unknown = JSON.parse(raw);
    // Exactly the generator's serialization: no other spacing, order or escape, and no duplicate key.
    need(canonicalJson(value) === raw);
    const object = closed(
      value,
      ['version', 'status', 'policy', 'ops', 'reserved_apps', 'sha256'],
      ['prompts', 'rules'],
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
      reserved_apps: list(object.reserved_apps, app, 0, true),
      prompts: object.prompts === undefined ? null : prompts(object.prompts),
    };
    crossCheck(policy, registry);
    return policy;
  } catch {
    throw new Error(OPS_POLICY_ERROR);
  }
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
 * most without a valid policy. A draft does not lower it: tightening commands work.
 */
export function effectiveCommandSwitch(state: PolicyState, stored?: CommandSwitch): CommandSwitch {
  if (state.policy === null) return lower(COMMAND_SWITCHES, stored ?? 'read_only', 'read_only');
  return stored ?? state.policy.policy.defaults.mcp_command;
}

/** The inbox's bounds from a valid policy; null without one (the inbox then deletes nothing and sets nothing aside). */
export function inboxPolicy(state: PolicyState): InboxPolicy | null {
  if (state.policy === null) return null;
  const { retention, shelve_max_days } = state.policy.policy;
  return {
    closed_item_ms: retention.closed_item_days * DAY_MS,
    audit_ms: retention.audit_days * DAY_MS,
    shelve_max_ms: shelve_max_days * DAY_MS,
  };
}

/**
 * Home's own inbox conditions of its policy: a missing or invalid one is critical (Home runs no operation and hands out no
 * ticket), with `missing` 1 or 0. Never part of the digest or the strip.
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
