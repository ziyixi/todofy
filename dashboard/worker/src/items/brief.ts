/**
 * The `ops_brief` payload (docs/design.md §11): what Duet reads, a full report or a light check, built from the inbox,
 * a window of the audit and facts its caller collects. Pure and read-only: the read itself records only its time
 * (store.ts briefRead). Its `speak` says whether Duet says anything at all:
 *
 * - light: `critical` for the reasons the policy's light list names (an item that opened or became critical in the
 *   window and is still open and critical, not one an operation's expected signal opened, is `new_critical`); else
 *   `none`.
 * - full: `report` for the reasons the policy's full list names (any unshelved item that needs the owner is
 *   `owner_action_open`); `none` when the agent only did its own routine work.
 *
 * An item whose condition recovered and that Home closes by itself (schema.ts awaitsClose: not of the security class) is
 * neither: it only waits for that close (project.ts), so the brief never lists it as needing the owner or as new and
 * critical, and speaks for none of them. A recovered security item stays the owner's and counts as before.
 *
 * The thresholds, the speak lists and the security class are the ops policy's (BriefPolicy, ../ops-policy.ts
 * briefPolicy); the public code holds none of them. The brief enters claude.ai's conversation history, so it carries no
 * security detail: no rule ids, leases, margins of the guardrails or exact grant times, and an item of the security
 * class (by its rule, or by its code's name when no rule covers it: Access, credentials, tokens, auth gaps) appears only
 * as a count with a pointer to Home. Its JSON is bounded to BRIEF_MAX_BYTES: the caller's facts are kept only in their closed
 * formats (codes, ids, finite numbers; anything else is left out), and the oldest activity, then the last changes, then
 * the least urgent items needing the owner give way, counted, until it fits.
 */
import { iso, isoOrNull, DAY_MS } from '../time.ts';
import type { ActivityRow } from './audit.ts';
import {
  awaitsClose,
  conditionRecovered,
  isCode,
  isId,
  isSource,
  itemId,
  OPEN_STATES,
  type AgentText,
  type Item,
  type PlanType,
  type Via,
} from './schema.ts';
import { CHANGES_AREAS, CHANGES_ENTRIES_MAX, NO_CHANGES_VIEW, type InfraChangesView } from '../infra-changes.ts';
import { EXPLAINED_REASONS, type ExplainedReason } from './machine.ts';

export type BriefMode = 'full' | 'light';
export type SpeakLevel = 'none' | 'critical' | 'report';
/** The closed list of reasons, in the order the brief lists them. */
export const SPEAK_REASONS = [
  'owner_action_open',
  'new_critical',
  'fix_merged',
  'fix_failed',
  'agent_round_failed',
  'agent_missing',
  'home_tick_stale',
  'connection_renewal_due',
  'backup_overdue',
  'exhaustion_soon',
  'brief_unread_long',
  'change_until_restored',
] as const;
export type SpeakReason = (typeof SPEAK_REASONS)[number];

export const BRIEF_MAX_BYTES = 16 * 1024;
export const NEEDS_OWNER_MAX = 20;
export const NEW_CRITICAL_MAX = 20;
export const ACTIVITY_MAX = 50;
export const CHANGES_MAX = 20;
/** What the fix runs did: at most this many entries, newest first. */
export const FIXES_MAX = 20;
/** Activity counts, headlines and connections due for renewal: at most this many each. */
export const LIST_MAX = 32;
/** A window reaches back at most this far. */
export const WINDOW_MAX_MS = 7 * DAY_MS;
/** The tightest usage row running out within this many days is reported. */
export const EXHAUSTION_SOON_DAYS = 7;

/** What the brief reads of the ops policy (../ops-policy.ts briefPolicy: its values, or Home's fallbacks without one). */
export interface BriefPolicy {
  /** Home's tick older than this is `home_tick_stale`. */
  readonly home_tick_stale_ms: number;
  /** A brief unread this long is `brief_unread_long`; null: not judged. */
  readonly brief_unread_ms: number | null;
  /** The reasons each read speaks for; null: a full read every reason, a light one only `new_critical`. */
  readonly speak: Readonly<Record<BriefMode, readonly SpeakReason[]>> | null;
  /** Whether a source's signal code is of the security class. */
  readonly security: (source: string, code: string) => boolean;
}

/** A change an operation or the owner made that is still in effect; `until` null holds until the owner restores it. */
export interface ActiveChange {
  readonly id: string;
  readonly app: string;
  readonly op: string;
  readonly until: number | null;
  readonly undo: string;
}

export interface HealthFacts {
  /** The last finished round of the agent: `ok`, `expired` or its failure code (the brief shows ROUND_RESULTS only). */
  readonly last_round: { readonly result: string; readonly at: number } | null;
  readonly round_running: boolean;
  readonly agent_stopped: boolean;
  readonly agent_missing: boolean;
  readonly last_tick_at: number | null;
  /** The brief's previous read (store.ts briefRead), before this one. */
  readonly last_read_at: number | null;
  /** Connections whose grant needs renewing, by name. */
  readonly renewal_due: readonly string[];
}

/** Null: no source reports it yet (shown as not connected). */
export interface HeadlineFacts {
  readonly usage: { readonly row: string; readonly days_left: number } | null;
  readonly backups_overdue: number | null;
  readonly private: readonly { readonly code: string; readonly value: number }[] | null;
}

export interface BriefInput {
  readonly now: number;
  readonly mode: BriefMode;
  readonly policy: BriefPolicy;
  /** The window's start: the caller's default or the asked `since`; clamped to WINDOW_MAX_MS. */
  readonly since: number;
  /** Every item but the closed ones (store.ts open). */
  readonly items: readonly Item[];
  /** The newest audit rows of the window, newest first (more than ACTIVITY_MAX marks it truncated). */
  readonly activity: readonly ActivityRow[];
  /**
   * The window's audit rows on items of the security class that the caller left out of `activity` (so that the others
   * fill it); absent: none left out. The brief counts them with those it leaves out itself.
   */
  readonly activity_security?: number;
  /** The window's successful audit rows by operation or event. */
  readonly activity_counts: Readonly<Record<string, number>>;
  /** The window's refused audit rows by their code (but the security class's, counted in `activity_security`); absent: none. */
  readonly activity_refused?: Readonly<Record<string, number>>;
  readonly changes: readonly ActiveChange[];
  readonly health: HealthFacts;
  readonly headline: HeadlineFacts;
  /** Home's self-test item, named apart (its caller leaves it out of `items` and `activity`); absent: none. */
  readonly selftest?: { readonly id: string; readonly state: Item['state'] } | null;
  /** The window's CI and infrastructure merges on main (../infra-changes.ts changesView); absent: not connected. */
  readonly infra_changes?: InfraChangesView;
  /**
   * The window's approvals by the policy and fix-run reports, newest first (more than FIXES_MAX: some left out), with the
   * codes and numbers their audit rows keep; absent: none.
   */
  readonly fix_events?: readonly FixEvent[];
}

/** One audit row of the fix runs' work as the caller reads it (../ops-calls.ts fixEvents). */
export interface FixEvent {
  readonly at: number;
  readonly item: number;
  readonly app: string;
  readonly code: string;
  readonly op: 'auto_approve' | 'fix_merged' | 'fix_explained' | 'fix_failed';
  readonly reason: string | null;
  readonly pull_request: number | null;
}

export type FixOutcome = 'queued' | 'merged' | 'explained' | 'failed';

export interface FixEntry {
  readonly at: string;
  readonly id: string;
  readonly app: string;
  readonly code: string;
  readonly outcome: FixOutcome;
  readonly reason: ExplainedReason | null;
  readonly pull_request: number | null;
}

export interface NeedsOwnerEntry {
  readonly id: string;
  readonly app: string;
  readonly severity: Item['severity'];
  readonly conclusion: AgentText;
  readonly recommendation: PlanType;
  /** The options the owner may approve (not the owner-only ones). */
  readonly actions: readonly { readonly plan_id: string; readonly fingerprint: string }[];
  readonly age_seconds: number;
}

export interface CriticalItemEntry {
  readonly id: string;
  readonly app: string;
  readonly code: string;
  readonly state: (typeof OPEN_STATES)[number];
  readonly age_seconds: number;
}

export interface ActivityEntry {
  readonly at: string;
  readonly via: Via;
  readonly item: string | null;
  readonly op: string;
  readonly result: string;
  readonly verify: string | null;
}

export interface Brief {
  readonly generated_at: string;
  readonly mode: BriefMode;
  readonly window: { readonly since: string; readonly until: string };
  readonly speak: { readonly level: SpeakLevel; readonly reasons: readonly SpeakReason[] };
  readonly needs_owner: {
    readonly items: readonly NeedsOwnerEntry[];
    readonly omitted: number;
    /** Security items needing the owner: details only on Home. */
    readonly security: { readonly count: number; readonly details: 'home_only' };
  };
  /** Open critical items that opened or became critical in the window (what triggered `new_critical`). */
  readonly new_critical: {
    readonly items: readonly CriticalItemEntry[];
    readonly omitted: number;
    /** Security items in this window: details only on Home. */
    readonly security: { readonly count: number; readonly details: 'home_only' };
  };
  readonly activity: {
    readonly entries: readonly ActivityEntry[];
    readonly counts: Readonly<Record<string, number>>;
    /** Refused writes by their code: their rows are Home's only. */
    readonly refused: Readonly<Record<string, number>>;
    readonly security: number;
    readonly truncated: boolean;
  };
  readonly changes: { readonly entries: readonly ChangeEntry[]; readonly omitted: number };
  readonly health: {
    readonly last_round: { readonly result: string; readonly at: string } | null;
    readonly round_running: boolean;
    readonly agent: 'normal' | 'stopped';
    readonly last_tick_at: string | null;
    readonly brief_read_at: string | null;
    readonly renewal_due: readonly string[];
  };
  /** The private apps' numbers are a list, empty when none reported (`not_connected` names it then). */
  readonly headline: Omit<HeadlineFacts, 'private'> & {
    readonly private: readonly { readonly code: string; readonly value: number }[];
    readonly not_connected: readonly string[];
  };
  readonly selftest: { readonly id: string; readonly state: Item['state'] } | null;
  /** The window's merges to main that changed CI or infrastructure, newest first: information, never a warning. */
  readonly infra_changes: InfraChangesView;
  /** What the fix runs did in the window, newest first, and the code changes waiting for one now (never security items'). */
  readonly fixes: { readonly entries: readonly FixEntry[]; readonly omitted: number; readonly waiting: number };
}

export interface ChangeEntry {
  readonly id: string;
  readonly app: string;
  readonly op: string;
  readonly until: string | null;
  readonly undo: string;
}

/** Codes of the security class by their words (Access, credentials, tokens, permissions, auth gaps): for a code no rule covers. */
const SECURITY = new RegExp(
  `(^|_)(${[
    'access',
    'auth',
    'oauth',
    'jwt',
    'sso',
    'credential',
    'credentials',
    'token',
    'tokens',
    'secret',
    'secrets',
    'passkey',
    'webauthn',
    'cert',
    'certificate',
    'unauthorized',
    'unauthenticated',
    'forbidden',
    'permission',
    'permissions',
    '401',
    '403',
    'api_key',
    'apikey',
    'reauth',
    'login',
    'password',
    'passwords',
    'mfa',
    '2fa',
    'totp',
  ].join('|')})(_|$)`,
);

/**
 * The last round's result as the brief shows it: Home's own `ok` and `expired`, and `failed` for any code the agent
 * ended its round with, which stays on Home: the agent names that code, and the brief carries no agent words but its
 * plans' marked texts.
 */
export const ROUND_RESULTS = ['ok', 'expired', 'failed'] as const;

function roundResult(result: string): (typeof ROUND_RESULTS)[number] {
  return result === 'ok' || result === 'expired' ? result : 'failed';
}

export function isSecurityCode(code: string): boolean {
  return SECURITY.test(code);
}

const RANK: Readonly<Record<Item['severity'], number>> = { critical: 0, warning: 1, info: 2 };

function needsOwner(item: Item, now: number): NeedsOwnerEntry | null {
  const plan = item.plan;
  if (plan === null) return null;
  return {
    id: item.id,
    app: item.app,
    severity: item.severity,
    conclusion: plan.conclusion,
    recommendation: plan.recommendation.type,
    actions: [plan.recommendation, ...plan.alternatives]
      .filter((option) => option.type !== 'owner_only')
      .map((option) => ({ plan_id: option.plan_id, fingerprint: option.fingerprint })),
    age_seconds: Math.max(Math.floor((now - item.opened_at) / 1000), 0),
  };
}

/** Whether `item` only waits for Home to close it (schema.ts awaitsClose), by the policy's security class. */
function closing(policy: BriefPolicy, item: Item): boolean {
  return awaitsClose(item, policy.security(item.app, item.code));
}

/**
 * An item that waits for the owner: one in needs_owner (not shelved) whose condition is still present. One that recovered
 * either only waits for Home to close it, or is of the security class and stays on Home's pages for the owner, but is no
 * reason to speak: what went away by itself needs nothing of the owner now.
 */
function ownerAction(item: Item): boolean {
  return item.state === 'needs_owner' && !conditionRecovered(item);
}

/** A critical item new in the window and still open, but not one that only waits for Home to close it (it went away by itself). */
function isNewCritical(policy: BriefPolicy, item: Item, since: number, now: number): boolean {
  return (
    item.severity === 'critical' &&
    OPEN_STATES.includes(item.state) &&
    !closing(policy, item) &&
    Math.max(item.opened_at, item.critical_at ?? 0) >= since &&
    !(item.linked_until !== null && item.linked_until > now)
  );
}

function reasons(input: BriefInput, since: number): SpeakReason[] {
  const { now, items, headline, policy } = input;
  const found = new Set<SpeakReason>();
  if (items.some((item) => ownerAction(item))) found.add('owner_action_open');
  // New in the window: opened (or reopened) there, or risen to critical there.
  if (items.some((item) => isNewCritical(policy, item, since, now))) found.add('new_critical');
  if ((input.activity_counts.fix_merged ?? 0) > 0) found.add('fix_merged');
  if ((input.activity_counts.fix_failed ?? 0) > 0) found.add('fix_failed');
  healthReasons(input, since, found);
  if ((headline.backups_overdue ?? 0) > 0) found.add('backup_overdue');
  if (headline.usage !== null && headline.usage.days_left <= EXHAUSTION_SOON_DAYS) found.add('exhaustion_soon');
  if (input.changes.some((change) => change.until === null)) found.add('change_until_restored');
  return SPEAK_REASONS.filter((reason) => found.has(reason));
}

/** Adds to `found` the reasons the agent's and Home's health give: rounds, ticks, connection renewals, unread briefs. */
function healthReasons(input: BriefInput, since: number, found: Set<SpeakReason>): void {
  const { now, health } = input;
  if (health.last_round !== null && health.last_round.result !== 'ok' && health.last_round.at >= since)
    found.add('agent_round_failed');
  if (health.agent_missing) found.add('agent_missing');
  if (health.last_tick_at === null || now - health.last_tick_at > input.policy.home_tick_stale_ms)
    found.add('home_tick_stale');
  if (health.renewal_due.length > 0) found.add('connection_renewal_due');
  const unread = input.policy.brief_unread_ms;
  if (unread !== null && health.last_read_at !== null && now - health.last_read_at > unread)
    found.add('brief_unread_long');
}

/**
 * The reasons `mode`'s list names (without a policy: all of them for a full read, a new critical item for a light one).
 * CI and infrastructure merges are information the brief carries but never a reason to speak: the owner's own
 * development makes them every day.
 */
function speak(policy: BriefPolicy, mode: BriefMode, all: readonly SpeakReason[]): Brief['speak'] {
  const named: readonly SpeakReason[] = policy.speak?.[mode] ?? (mode === 'light' ? ['new_critical'] : SPEAK_REASONS);
  const listed = all.filter((reason) => named.includes(reason));
  if (mode === 'light') return { level: listed.length === 0 ? 'none' : 'critical', reasons: listed };
  return { level: listed.length === 0 ? 'none' : 'report', reasons: listed };
}

const OUTCOMES: Readonly<Record<FixEvent['op'], FixOutcome>> = {
  auto_approve: 'queued',
  fix_merged: 'merged',
  fix_explained: 'explained',
  fix_failed: 'failed',
};

/** The fix runs' entries in their closed formats only (another row is left out), never a security item's. */
function fixEntries(policy: BriefPolicy, events: readonly FixEvent[], since: number): FixEntry[] {
  return events.flatMap((event) => {
    const outcome = Object.hasOwn(OUTCOMES, event.op) ? OUTCOMES[event.op] : undefined;
    const reason = (EXPLAINED_REASONS as readonly string[]).includes(event.reason ?? '')
      ? (event.reason as ExplainedReason)
      : null;
    const valid =
      outcome !== undefined &&
      event.at >= since &&
      Number.isSafeInteger(event.at) &&
      Number.isSafeInteger(event.item) &&
      event.item > 0 &&
      isSource(event.app) &&
      isCode(event.code) &&
      !policy.security(event.app, event.code) &&
      isPullRequest(event.pull_request);
    if (!valid) return [];
    return [
      {
        at: iso(event.at),
        id: itemId(event.item),
        app: event.app,
        code: event.code,
        outcome,
        reason: outcome === 'explained' ? reason : null,
        pull_request: event.pull_request,
      },
    ];
  });
}

const bytes = (brief: Brief): number => new TextEncoder().encode(JSON.stringify(brief)).byteLength;
const isPullRequest = (value: number | null): boolean => value === null || (Number.isSafeInteger(value) && value > 0);

/**
 * Within BRIEF_MAX_BYTES: the oldest activity goes first, then the oldest fix-run entries, then the last changes, then
 * the oldest CI and infrastructure merges, then the least urgent items needing the owner.
 */
function fit(brief: Brief): Brief {
  let out = brief;
  while (bytes(out) > BRIEF_MAX_BYTES) {
    const { activity, changes, fixes, infra_changes: merges, needs_owner: waiting, new_critical: critical } = out;
    if (activity.entries.length > 0)
      out = { ...out, activity: { ...activity, entries: activity.entries.slice(0, -1), truncated: true } };
    else if (fixes.entries.length > 0)
      out = { ...out, fixes: { ...fixes, entries: fixes.entries.slice(0, -1), omitted: fixes.omitted + 1 } };
    else if (changes.entries.length > 0)
      out = { ...out, changes: { entries: changes.entries.slice(0, -1), omitted: changes.omitted + 1 } };
    else if (merges.entries.length > 0)
      out = { ...out, infra_changes: { ...merges, entries: merges.entries.slice(0, -1), omitted: merges.omitted + 1 } };
    else if (waiting.items.length > 0)
      out = { ...out, needs_owner: { ...waiting, items: waiting.items.slice(0, -1), omitted: waiting.omitted + 1 } };
    else if (critical.items.length > 0)
      out = {
        ...out,
        new_critical: { ...critical, items: critical.items.slice(0, -1), omitted: critical.omitted + 1 },
      };
    else break;
  }
  return out;
}

const isCount = (value: number): boolean => Number.isSafeInteger(value) && value >= 0;
const isTime = (value: number | null): boolean => value === null || Number.isSafeInteger(value);

/** The headline facts in their closed formats only (an entry outside them is left out, a fact null). */
function boundedHeadline(headline: HeadlineFacts): HeadlineFacts {
  const usage = headline.usage;
  return {
    usage: usage !== null && isCode(usage.row) && Number.isFinite(usage.days_left) ? usage : null,
    backups_overdue:
      headline.backups_overdue !== null && isCount(headline.backups_overdue) ? headline.backups_overdue : null,
    private: headline.private?.filter((entry) => isCode(entry.code) && Number.isFinite(entry.value)) ?? null,
  };
}

/** The headline as the brief (and the agent's overview) shows it: bounded, the private numbers a list, what has no source named. */
export function headlineView(facts: HeadlineFacts): Brief['headline'] {
  const headline = boundedHeadline(facts);
  return {
    ...headline,
    private: headline.private?.slice(0, LIST_MAX) ?? [],
    not_connected: [
      headline.usage === null ? 'usage' : null,
      headline.backups_overdue === null ? 'backups' : null,
      headline.private === null ? 'private' : null,
    ].filter((name) => name !== null),
  };
}

/** The caller's facts in their closed formats only: an entry outside them is left out (a fact: null), so the brief stays bounded. */
function bounded(input: BriefInput): BriefInput {
  const { health } = input;
  return {
    ...input,
    activity_counts: Object.fromEntries(
      Object.entries(input.activity_counts).filter(([op, n]) => isCode(op) && isCount(n)),
    ),
    activity_refused: Object.fromEntries(
      Object.entries(input.activity_refused ?? {}).filter(([code, n]) => isCode(code) && isCount(n)),
    ),
    activity_security:
      input.activity_security !== undefined && isCount(input.activity_security) ? input.activity_security : 0,
    changes: input.changes.filter(
      (change) =>
        isId(change.id) && isSource(change.app) && isCode(change.op) && isCode(change.undo) && isTime(change.until),
    ),
    health: {
      ...health,
      last_round: health.last_round !== null && isCode(health.last_round.result) ? health.last_round : null,
      renewal_due: health.renewal_due.filter(isCode),
    },
    headline: boundedHeadline(input.headline),
    infra_changes: boundedChanges(input.infra_changes ?? NO_CHANGES_VIEW),
  };
}

const COMMIT = /^[0-9a-f]{40}$/;

/** The merges in their closed formats only (an entry outside them is left out, counted), newest first, at most CHANGES_ENTRIES_MAX. */
function boundedChanges(view: InfraChangesView): InfraChangesView {
  const entries = view.entries.filter(
    (entry) =>
      Number.isFinite(Date.parse(entry.at)) &&
      COMMIT.test(entry.commit) &&
      isPullRequest(entry.pull_request) &&
      entry.areas.length + entry.more_areas.length > 0 &&
      [...entry.areas, ...entry.more_areas].every((area) => CHANGES_AREAS.includes(area)),
  );
  const omitted =
    (isCount(view.omitted) ? view.omitted : 0) +
    view.entries.length -
    entries.length +
    Math.max(entries.length - CHANGES_ENTRIES_MAX, 0);
  return { status: view.status, entries: entries.slice(0, CHANGES_ENTRIES_MAX), omitted, truncated: view.truncated };
}

export function buildBrief(facts: BriefInput): Brief {
  const input = bounded(facts);
  const { now, health } = input;
  const since = Number.isFinite(input.since)
    ? Math.min(Math.max(input.since, now - WINDOW_MAX_MS), now)
    : now - WINDOW_MAX_MS;
  const waiting = input.items
    .filter((item) => ownerAction(item))
    .sort((a, b) => RANK[a.severity] - RANK[b.severity] || a.number - b.number);
  const security = input.policy.security;
  const listed = waiting.filter((item) => !security(item.app, item.code));
  const shown = listed.flatMap((item) => needsOwner(item, now) ?? []);
  const critical = input.items
    .filter((item) => isNewCritical(input.policy, item, since, now))
    .sort((a, b) => a.number - b.number);
  const criticalListed = critical.filter((item) => !security(item.app, item.code));
  const criticalShown: CriticalItemEntry[] = criticalListed.map((item) => ({
    id: item.id,
    app: item.app,
    code: item.code,
    state: item.state,
    age_seconds: Math.max(Math.floor((now - item.opened_at) / 1000), 0),
  }));
  const activity = input.activity.filter((row) => row.at >= since);
  const visible = activity.filter((row) => row.app === null || row.code === null || !security(row.app, row.code));
  const changes = input.changes.map((change) => ({
    id: change.id,
    app: change.app,
    op: change.op,
    until: isoOrNull(change.until),
    undo: change.undo,
  }));
  const merges = input.infra_changes ?? NO_CHANGES_VIEW;
  const merged = merges.entries.filter((entry) => Date.parse(entry.at) >= since);
  const fixes = fixEntries(input.policy, input.fix_events ?? [], since);
  return fit({
    generated_at: iso(now),
    mode: input.mode,
    window: { since: iso(since), until: iso(now) },
    speak: speak(input.policy, input.mode, reasons(input, since)),
    needs_owner: {
      items: shown.slice(0, NEEDS_OWNER_MAX),
      omitted: Math.max(shown.length - NEEDS_OWNER_MAX, 0),
      security: { count: waiting.length - listed.length, details: 'home_only' },
    },
    new_critical: {
      items: criticalShown.slice(0, NEW_CRITICAL_MAX),
      omitted: Math.max(criticalShown.length - NEW_CRITICAL_MAX, 0),
      security: { count: critical.length - criticalListed.length, details: 'home_only' },
    },
    activity: {
      entries: visible.slice(0, ACTIVITY_MAX).map((row) => ({
        at: iso(row.at),
        via: row.via,
        item: row.item === null ? null : itemId(row.item),
        op: row.op,
        result: row.result,
        verify: row.verify,
      })),
      counts: Object.fromEntries(Object.entries(input.activity_counts).slice(0, LIST_MAX)),
      refused: Object.fromEntries(Object.entries(input.activity_refused ?? {}).slice(0, LIST_MAX)),
      security: (input.activity_security ?? 0) + activity.length - visible.length,
      truncated: visible.length > ACTIVITY_MAX,
    },
    changes: { entries: changes.slice(0, CHANGES_MAX), omitted: Math.max(changes.length - CHANGES_MAX, 0) },
    health: {
      last_round:
        health.last_round === null
          ? null
          : { result: roundResult(health.last_round.result), at: iso(health.last_round.at) },
      round_running: health.round_running,
      agent: health.agent_stopped ? 'stopped' : 'normal',
      last_tick_at: isoOrNull(health.last_tick_at),
      brief_read_at: isoOrNull(health.last_read_at),
      renewal_due: health.renewal_due.slice(0, LIST_MAX),
    },
    headline: headlineView(input.headline),
    selftest: input.selftest ?? null,
    infra_changes: { ...merges, entries: merged, omitted: merges.omitted + merges.entries.length - merged.length },
    fixes: {
      entries: fixes.slice(0, FIXES_MAX),
      omitted: Math.max(fixes.length - FIXES_MAX, 0),
      waiting: input.items.filter(
        (item) => item.state === 'approved_pending_fix' && !input.policy.security(item.app, item.code),
      ).length,
    },
  });
}
