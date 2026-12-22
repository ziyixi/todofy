/**
 * The `ops_brief` builder (src/items/brief.ts): when the assistant speaks (the matrix of reasons for a full and a light
 * read, under a synthetic policy's thresholds and lists, and without a policy), what it lists and leaves out (security
 * items by their rule or their name, rule ids), its bounds, and its JSON within 16 KiB for the largest input.
 */
import { describe, expect, it } from 'vitest';
import type { ActivityRow } from '../src/items/audit.ts';
import {
  ACTIVITY_MAX,
  BRIEF_MAX_BYTES,
  buildBrief,
  CHANGES_MAX,
  FIXES_MAX,
  isSecurityCode,
  NEEDS_OWNER_MAX,
  NEW_CRITICAL_MAX,
  SPEAK_REASONS,
  WINDOW_MAX_MS,
  type BriefInput,
  type BriefPolicy,
  type FixEvent,
  type SpeakReason,
} from '../src/items/brief.ts';
import type { Item } from '../src/items/schema.ts';
import { CHANGES_ENTRIES_MAX, type InfraChangeEntry, type InfraChangesView } from '../src/infra-changes.ts';
import { DAY, item, NOW, option, plan, text } from './items-fixture.ts';

const MINUTE = 60_000;
const HOUR = 3_600_000;
const SINCE = NOW - 11 * HOUR;
/** A synthetic owner's question's object: the request id it was asked with. */
const QUESTION = '00000000-0000-4000-8000-000000000009';

/** A synthetic policy: Home's tick stale after 70 minutes, the brief unread after 19 hours, its own light list, and a
 * rule that makes Home's synthetic `synthetic_drift` a security item, a code without security words. */
const POLICY: BriefPolicy = {
  home_tick_stale_ms: 70 * MINUTE,
  brief_unread_ms: 19 * HOUR,
  speak: { full: SPEAK_REASONS, light: ['new_critical', 'agent_missing', 'fix_failed'] },
  security: (source, code) => (source === 'dashboard' && code === 'synthetic_drift') || isSecurityCode(code),
};
/** Without a policy (ops-policy.ts briefPolicy): Home's own tick threshold, and every item of the security class. */
const NO_POLICY: BriefPolicy = {
  home_tick_stale_ms: 80 * MINUTE,
  brief_unread_ms: null,
  speak: null,
  security: () => true,
};

function input(overrides: Partial<BriefInput> = {}): BriefInput {
  return {
    now: NOW,
    mode: 'full',
    policy: POLICY,
    since: SINCE,
    items: [],
    activity: [],
    activity_counts: {},
    changes: [],
    health: {
      last_round: { result: 'ok', at: NOW - HOUR },
      round_running: false,
      agent_stopped: false,
      agent_missing: false,
      last_tick_at: NOW - 10 * 60_000,
      last_read_at: NOW - 11 * HOUR,
      renewal_due: [],
    },
    headline: { usage: { row: 'do_requests', days_left: 30 }, backups_overdue: 0, private: [] },
    ...overrides,
  };
}
/** The brief of `input` with `overrides`. */
const briefOf = (overrides: Partial<BriefInput> = {}): ReturnType<typeof buildBrief> => buildBrief(input(overrides));
const health = (overrides: Partial<BriefInput['health']>): BriefInput['health'] => ({
  ...input().health,
  ...overrides,
});
const headline = (overrides: Partial<BriefInput['headline']>): BriefInput['headline'] => ({
  ...input().headline,
  ...overrides,
});
const waiting = (overrides: Partial<Item> = {}): Item =>
  item({ state: 'needs_owner', plan: plan(), opened_at: SINCE - DAY, ...overrides });
const critical = (overrides: Partial<Item> = {}): Item =>
  item({ severity: 'critical', state: 'new', opened_at: SINCE + HOUR, ...overrides });
const iso = (at: number): string => new Date(at).toISOString();
/** The numbers 1 to `length`, each made into something. */
const upTo = <T>(length: number, make: (n: number) => T): T[] => Array.from({ length }, (_unused, n) => make(n + 1));
const NOTHING = { level: 'none', reasons: [] };
const EMPTY = { items: [], omitted: 0, security: { count: 0, details: 'home_only' } };
const SECURITY = { app: 'dashboard', code: 'synthetic_drift' };
/** A synthetic merge `n` minutes before NOW that changed the workflows. */
function merge(n: number, overrides: Partial<InfraChangeEntry> = {}): InfraChangeEntry {
  return {
    at: iso(NOW - n * MINUTE),
    commit: n.toString(16).padStart(40, 'a'),
    pull_request: 100 + n,
    areas: ['workflows'],
    more_areas: [],
    ...overrides,
  };
}
const merges = (entries: InfraChangeEntry[], overrides: Partial<InfraChangesView> = {}): InfraChangesView => ({
  status: 'ok',
  entries,
  omitted: 0,
  truncated: false,
  ...overrides,
});
function row(n: number, overrides: Partial<ActivityRow> = {}): ActivityRow {
  return {
    at: NOW - n * 60_000,
    via: 'ops',
    item: n,
    app: 'mail-hero',
    code: 'backup_stale',
    op: 'start',
    result: 'ok',
    verify: null,
    ...overrides,
  };
}

describe('the speak reasons', () => {
  it('name no threshold: the policy holds the values, and the names are public', () => {
    expect(SPEAK_REASONS.filter((reason) => /\d/.test(reason))).toEqual([]);
  });
});

describe('when the assistant speaks', () => {
  /** Several reasons at once. */
  const several: Partial<BriefInput> = {
    items: [waiting(), critical({ number: 2 })],
    activity_counts: { fix_merged: 1 },
    health: health({ agent_missing: true }),
  };
  const usage = (days_left: number) => ({ headline: headline({ usage: { row: 'do_requests', days_left } }) });
  const round = (at: number) => ({ health: health({ last_round: { result: 'lease_expired', at } }) });
  const change = (until: number | null) => ({
    changes: [{ id: 'c-1', app: 'watch', op: 'pause_checks', until, undo: 'resume_checks' }],
  });
  // An owner's question has no condition of its own (never active, an object of its own): it still waits for the owner.
  const question = waiting({ code: 'owner_question', object: QUESTION, severity: 'info', active: false });
  const risen = { opened_at: SINCE - DAY, critical_at: SINCE + HOUR };

  // [case, input, full reasons, light reasons]: each read reports the reasons its synthetic list names.
  it.each<[string, Partial<BriefInput>, SpeakReason[], SpeakReason[]]>([
    ['an item needs the owner', { items: [waiting()] }, ['owner_action_open'], []],
    [
      'one item needs the owner, another one recovered',
      { items: [waiting(), waiting({ number: 2, active: false })] },
      ['owner_action_open'],
      [],
    ],
    ["an owner's question needs the owner", { items: [question] }, ['owner_action_open'], []],
    ['a critical item opened in the window', { items: [critical()] }, ['new_critical'], ['new_critical']],
    ['a critical security item opened in it', { items: [critical(SECURITY)] }, ['new_critical'], ['new_critical']],
    [
      'a critical item fixed and waiting for verification',
      { items: [critical({ state: 'fixed_pending_verify' })] },
      ['new_critical'],
      ['new_critical'],
    ],
    [
      'a warning opened before the window turned critical in it',
      { items: [critical(risen)] },
      ['new_critical'],
      ['new_critical'],
    ],
    [
      "an operation's expectation of a critical item ended",
      { items: [critical({ linked_to: 4, linked_until: NOW })] },
      ['new_critical'],
      ['new_critical'],
    ],
    ['a fix merged', { activity_counts: { fix_merged: 1 } }, ['fix_merged'], []],
    ['a fix failed', { activity_counts: { fix_failed: 1 } }, ['fix_failed'], ['fix_failed']],
    ["the agent's last round failed", round(NOW - HOUR), ['agent_round_failed'], []],
    ['the agent is missing', { health: health({ agent_missing: true }) }, ['agent_missing'], ['agent_missing']],
    ["Home's tick stopped", { health: health({ last_tick_at: NOW - 70 * MINUTE - 1 }) }, ['home_tick_stale'], []],
    ["Home's tick never ran", { health: health({ last_tick_at: null }) }, ['home_tick_stale'], []],
    ['a connection needs renewal', { health: health({ renewal_due: ['ops_owner'] }) }, ['connection_renewal_due'], []],
    ['a backup is overdue', { headline: headline({ backups_overdue: 1 }) }, ['backup_overdue'], []],
    ['a quota runs out within a week', usage(7), ['exhaustion_soon'], []],
    [
      "the brief went unread longer than the policy's threshold",
      { health: health({ last_read_at: NOW - 19 * HOUR - 1 }) },
      ['brief_unread_long'],
      [],
    ],
    ['a change holds until the owner restores it', change(null), ['change_until_restored'], []],
    [
      'several at once',
      several,
      ['owner_action_open', 'new_critical', 'fix_merged', 'agent_missing'],
      ['new_critical', 'agent_missing'],
    ],
  ])('%s', (_name, overrides, full, light) => {
    expect(briefOf({ ...overrides, mode: 'full' }).speak).toEqual({ level: 'report', reasons: full });
    expect(briefOf({ ...overrides, mode: 'light' }).speak).toEqual(
      light.length === 0 ? NOTHING : { level: 'critical', reasons: light },
    );
  });

  it.each<[string, Partial<BriefInput>]>([
    ['nothing happened', {}],
    [
      'the agent only did its routine work',
      { activity: [row(1), row(2, { op: 'fixed' })], activity_counts: { start: 1, fixed: 1, harmless: 2 } },
    ],
    ['the item is shelved', { items: [waiting({ state: 'shelved', shelved_until: NOW + DAY })] }],
    // A condition that went away by itself leaves the item only for Home to close, a security one too, with a policy
    // or without (state-tick.ts recoveredClosable): nothing for the owner to do.
    ['an item needs the owner but its condition recovered', { items: [waiting({ active: false })] }],
    ['a critical item opened in the window recovered', { items: [critical({ active: false })] }],
    ['a critical security item recovered', { items: [critical({ ...SECURITY, active: false })] }],
    ['a critical item recovered, without a policy', { items: [critical({ active: false })], policy: NO_POLICY }],
    ['a warning turned critical, then recovered', { items: [critical({ ...risen, active: false })] }],
    ['a critical item opened before the window', { items: [critical({ opened_at: SINCE - 1 })] }],
    [
      'a warning turned critical before the window',
      { items: [critical({ opened_at: SINCE - DAY, critical_at: SINCE - 1 })] },
    ],
    [
      'a critical item harmless, shelved or closed',
      { items: (['harmless', 'shelved', 'closed'] as const).map((state, n) => critical({ number: n + 1, state })) },
    ],
    ['a warning opened in the window', { items: [critical({ severity: 'warning' })] }],
    [
      "a critical item an operation's expected signal opened",
      { items: [critical({ linked_to: 4, linked_until: NOW + 1 })] },
    ],
    ['a round failed before the window', round(SINCE - 1)],
    ["Home's tick is late within the policy's threshold", { health: health({ last_tick_at: NOW - 70 * MINUTE }) }],
    ['a quota runs out later', usage(8)],
    ['the brief was never read', { health: health({ last_read_at: null }) }],
    ['a change expires by itself', change(NOW + HOUR)],
    ['a CI or infrastructure merge came before the window', { infra_changes: merges([merge(12 * 60)]) }],
    ['reads of the merges failed lately', { infra_changes: merges([], { status: 'unavailable' }) }],
  ])('says nothing when %s', (_name, overrides) => {
    expect(briefOf({ ...overrides, mode: 'full' }).speak).toEqual(NOTHING);
    expect(briefOf({ ...overrides, mode: 'light' }).speak).toEqual(NOTHING);
  });

  it("speaks only for the reasons the policy lists, in the brief's order", () => {
    const listed = {
      ...POLICY,
      speak: { full: ['agent_missing', 'owner_action_open'] as SpeakReason[], light: ['fix_merged'] as SpeakReason[] },
    };
    expect(briefOf({ ...several, policy: listed }).speak).toEqual({
      level: 'report',
      reasons: ['owner_action_open', 'agent_missing'],
    });
    expect(briefOf({ ...several, policy: listed, mode: 'light' }).speak).toEqual({
      level: 'critical',
      reasons: ['fix_merged'],
    });
  });

  it("without a policy: a full read for every reason, a light one only for a new critical item; Home's own tick threshold; no unread reason", () => {
    const late: Partial<BriefInput> = {
      ...several,
      health: health({ agent_missing: true, last_tick_at: NOW - 80 * MINUTE - 1, last_read_at: NOW - 30 * DAY }),
    };
    expect(briefOf({ ...late, policy: NO_POLICY }).speak).toEqual({
      level: 'report',
      reasons: ['owner_action_open', 'new_critical', 'fix_merged', 'agent_missing', 'home_tick_stale'],
    });
    expect(briefOf({ ...late, policy: NO_POLICY, mode: 'light' }).speak).toEqual({
      level: 'critical',
      reasons: ['new_critical'],
    });
    expect(briefOf({ policy: NO_POLICY, health: health({ last_tick_at: NOW - 80 * MINUTE }) }).speak.reasons).toEqual(
      [],
    );
  });
});

describe('what the brief lists', () => {
  it('lists the items needing the owner by urgency, with their approvable options, security ones in full and marked', () => {
    const items = [
      waiting({ number: 7, severity: 'warning', opened_at: NOW - 2 * HOUR }),
      waiting({ number: 9, severity: 'critical' }),
      waiting({ number: 3, code: 'access_token_expiring' }),
      waiting({ number: 2, severity: 'warning', state: 'in_progress' }),
    ];
    // The next fix run takes M-9 and M-7 (and would take M-3, but a security item stays the owner's on Home).
    const fix_runs = { next_at: NOW + 3 * HOUR, takes: [3, 7, 9] };
    const listed = (id: string, age: number, overrides: object) => ({
      id,
      app: 'mail-hero',
      code: 'backup_stale',
      severity: 'critical',
      conclusion: plan().conclusion,
      recommendation: 'runtime_op',
      actions: [
        { plan_id: 'p-1', fingerprint: '0000000000000001' },
        { plan_id: 'p-2', fingerprint: '0000000000000002' },
      ],
      age_seconds: age / 1000,
      security: false,
      opened_at: iso(NOW - age),
      ...overrides,
    });
    const taken = { handler: 'fix_run', next_fix_run_at: iso(NOW + 3 * HOUR) };
    expect(briefOf({ items, fix_runs }).needs_owner).toEqual({
      ...EMPTY,
      items: [
        listed('M-3', 35 * HOUR, { code: 'access_token_expiring', security: true, handler: 'owner' }),
        listed('M-9', 35 * HOUR, taken),
        listed('M-7', 2 * HOUR, { severity: 'warning', ...taken }),
      ],
    });
  });

  it("leaves an item to the owner when no fix run takes it, none is scheduled, or its step is only the owner's", () => {
    const ownerStep = plan();
    const ownerOnly = { ...ownerStep, recommendation: { ...ownerStep.recommendation, type: 'owner_only' as const } };
    const items = [waiting({ number: 1 }), waiting({ number: 2 }), waiting({ number: 3, plan: ownerOnly })];
    const handlers = (fix_runs?: { next_at: number | null; takes: number[] }) =>
      briefOf({ items, ...(fix_runs === undefined ? {} : { fix_runs }) }).needs_owner.items.map((entry) => [
        entry.id,
        entry.handler,
        entry.next_fix_run_at ?? null,
      ]);
    const next = iso(NOW + HOUR);
    expect(handlers({ next_at: NOW + HOUR, takes: [1, 3] })).toEqual([
      ['M-1', 'fix_run', next],
      ['M-2', 'owner', null],
      ['M-3', 'owner', null],
    ]);
    expect(handlers({ next_at: null, takes: [1, 2, 3] }).map((entry) => entry[1])).toEqual(['owner', 'owner', 'owner']);
    expect(handlers().map((entry) => entry[1])).toEqual(['owner', 'owner', 'owner']);
  });

  it('lists open new_critical items even before needs_owner, security ones in full and marked', () => {
    const rows = [
      [10, 'todofy', 'queue_stuck', 'in_progress', NOW - (SINCE - DAY), false],
      [11, 'dashboard', 'access_token_expiring', 'new', 20 * MINUTE, true],
      [12, 'watch', 'http_status', 'new', 30 * MINUTE, false],
      [13, 'dashboard', 'synthetic_drift', 'fixed_pending_verify', 10 * MINUTE, true],
      [17, 'links', 'backup_stale', 'approved_pending_fix', 15 * MINUTE, false],
    ] as const;
    const items = [
      ...rows
        .map(([number, app, code, state, age]) =>
          // M-10 opened before the window and turned critical in it.
          critical({ number, app, code, state, opened_at: NOW - age, critical_at: number === 10 ? NOW - HOUR : null }),
        )
        .reverse(),
      // Excluded: opened before window without rising to critical in window, or shelved, or linked expected signal.
      critical({ number: 14, opened_at: SINCE - 1 }),
      critical({ number: 15, state: 'shelved', opened_at: NOW - 10 * MINUTE }),
      critical({ number: 16, linked_to: 4, linked_until: NOW + 1 }),
    ];
    const light = briefOf({ mode: 'light', items });
    expect(light.speak).toEqual({ level: 'critical', reasons: ['new_critical'] });
    expect(light.needs_owner).toEqual(EMPTY);
    expect(light.new_critical).toEqual({
      ...EMPTY,
      items: rows.map(([number, app, code, state, age, security]) => ({
        id: `M-${String(number)}`,
        app,
        code,
        state,
        age_seconds: age / 1000,
        security,
      })),
    });
    // Without a policy every new_critical item is listed, each marked as of the security class.
    const noPolicy = briefOf({ mode: 'light', policy: NO_POLICY, items });
    expect(noPolicy.new_critical).toMatchObject({
      ...EMPTY,
      items: rows.map(([number]) => ({ id: `M-${String(number)}`, security: true })),
    });
    // Caps at NEW_CRITICAL_MAX and counts omitted items.
    const many = briefOf({ mode: 'light', items: upTo(NEW_CRITICAL_MAX + 4, (number) => critical({ number })) });
    expect(many.new_critical.items).toHaveLength(NEW_CRITICAL_MAX);
    expect(many.new_critical.omitted).toBe(4);
  });

  it('leaves out the items whose condition recovered, wherever they wait: Home closes them, a security one too', () => {
    const opened = { severity: 'critical', opened_at: SINCE + HOUR } as const;
    // Only wait for Home to close them.
    const recovered = [
      waiting({ number: 2, code: 'synthetic_freeze_failed', ...opened, active: false }),
      waiting({ number: 4, ...SECURITY, active: false }),
      critical({ number: 6, code: 'synthetic_source_down', state: 'in_progress', active: false }),
    ];
    const items = [
      ...recovered,
      waiting({ number: 3, code: 'synthetic_overdue', ...opened }),
      waiting({ number: 5, code: 'owner_question', object: QUESTION, severity: 'info', active: false }),
    ];
    const full = briefOf({ items });
    expect(full.speak).toEqual({ level: 'report', reasons: ['owner_action_open', 'new_critical'] });
    // The live critical item and the owner's question; Home closes the recovered security item like the others.
    expect(full.needs_owner).toMatchObject({ ...EMPTY, items: [{ id: 'M-3' }, { id: 'M-5' }] });
    expect(full.new_critical.items.map((entry) => entry.id)).toEqual(['M-3']);
    expect(briefOf({ mode: 'light', items }).speak).toEqual({ level: 'critical', reasons: ['new_critical'] });
    // Without a valid policy Home closes none of them, yet what went away by itself still asks nothing of the owner.
    for (const policy of [POLICY, NO_POLICY])
      expect(briefOf({ items: recovered, policy })).toMatchObject({
        speak: NOTHING,
        needs_owner: EMPTY,
        new_critical: EMPTY,
      });
  });

  it("takes the security class from the item's rule, from the code's name where no rule covers it, and for every item without a policy", () => {
    const items = [waiting({ number: 4, ...SECURITY }), waiting({ number: 5, code: 'synthetic_slow' })];
    const marked = (policy: BriefPolicy) =>
      briefOf({ items, policy }).needs_owner.items.map((entry) => [entry.id, entry.security]);
    expect(marked(POLICY)).toEqual([
      ['M-4', true],
      ['M-5', false],
    ]);
    expect(marked(NO_POLICY)).toEqual([
      ['M-4', true],
      ['M-5', true],
    ]);
    // Every write in the window is listed, a security item's too.
    const rows = [row(1, SECURITY), row(2)];
    expect(briefOf({ activity: rows }).activity).toMatchObject({
      security: 0,
      entries: [{ item: 'M-1' }, { item: 'M-2' }],
    });
  });

  it(`lists at most ${String(NEEDS_OWNER_MAX)} items, ${String(ACTIVITY_MAX)} activity rows and ${String(CHANGES_MAX)} changes, with what it left out`, () => {
    const brief = briefOf({
      items: upTo(25, (number) => waiting({ number })),
      activity: upTo(60, (n) => row(n)),
      changes: upTo(23, (n) => ({
        id: `c-${String(n)}`,
        app: 'watch',
        op: 'pause_checks',
        until: NOW + HOUR,
        undo: 'resume_checks',
      })),
    });
    expect(brief.needs_owner.items.map((entry) => entry.id)).toEqual(upTo(20, (n) => `M-${String(n)}`));
    expect(brief.needs_owner.omitted).toBe(5);
    // With 20 items in full the oldest activity rows give way first to keep the bound (fit).
    expect(brief.activity.entries.length).toBeLessThanOrEqual(ACTIVITY_MAX);
    expect(brief.activity.truncated).toBe(true);
    expect(brief.changes).toMatchObject({ omitted: 3 });
    expect(brief.changes.entries).toHaveLength(CHANGES_MAX);
    const activity = briefOf({ activity: upTo(60, (n) => row(n)) }).activity;
    expect(activity.entries).toHaveLength(ACTIVITY_MAX);
    expect(activity.truncated).toBe(true);
  });

  it("lists the window's activity without leases or rule ids, a security item's too, and keeps the counts", () => {
    const brief = briefOf({
      activity: [
        row(1, { verify: 'passed', op: 'verified' }),
        row(2, { code: 'credential_rotation_due' }),
        row(3, { item: null, app: null, code: null, op: 'backup_now' }),
        row(12 * 60),
      ],
      activity_counts: { verified: 1, start: 1, backup_now: 1 },
      activity_refused: { lease_invalid: 3, cap_exhausted: 1, 'Not a code': 2 },
    });
    const entry = (n: number, overrides: object) => ({
      at: iso(NOW - n * MINUTE),
      via: 'ops',
      item: `M-${String(n)}`,
      op: 'start',
      result: 'ok',
      verify: null,
      ...overrides,
    });
    expect(brief.activity).toEqual({
      entries: [
        entry(1, { op: 'verified', verify: 'passed' }),
        entry(2, {}),
        entry(3, { item: null, op: 'backup_now' }),
      ],
      counts: { verified: 1, start: 1, backup_now: 1 },
      refused: { lease_invalid: 3, cap_exhausted: 1 },
      security: 0,
      truncated: false,
    });
  });

  it('reports health and headline facts, and what has no source yet', () => {
    const brief = briefOf({
      health: health({ agent_stopped: true, round_running: true, renewal_due: ['ops'] }),
      headline: { usage: null, backups_overdue: 2, private: null },
    });
    expect(brief.health).toEqual({
      last_round: { result: 'ok', at: iso(NOW - HOUR) },
      round_running: true,
      agent: 'stopped',
      last_tick_at: iso(NOW - 600_000),
      brief_read_at: iso(SINCE),
      renewal_due: ['ops'],
    });
    expect(brief.headline).toEqual({
      usage: null,
      backups_overdue: 2,
      private: [],
      not_connected: ['usage', 'private'],
    });
    expect(briefOf().headline.not_connected).toEqual([]);
  });

  it("shows the last round as ok, expired or failed, a failed one with the agent's own failure code beside", () => {
    const shown = (result: string) =>
      briefOf({ health: health({ last_round: { result, at: NOW - HOUR } }) }).health.last_round;
    const at = iso(NOW - HOUR);
    expect([shown('ok'), shown('expired'), shown('synthetic_failure')]).toEqual([
      { result: 'ok', at },
      { result: 'expired', at },
      { result: 'failed', at, code: 'synthetic_failure' },
    ]);
    // A failure still speaks.
    expect(
      briefOf({ health: health({ last_round: { result: 'owner_said_approve', at: NOW - HOUR } }) }).speak.reasons,
    ).toContain('agent_round_failed');
  });

  it('keeps its window within a week, and reads nothing but its input', () => {
    expect(briefOf({ since: NOW - 30 * DAY }).window).toEqual({
      since: iso(NOW - WINDOW_MAX_MS),
      until: iso(NOW),
    });
    expect(briefOf({ since: NOW + HOUR }).window.since).toBe(iso(NOW));
    expect(briefOf({ since: Number.NaN }).window.since).toBe(iso(NOW - WINDOW_MAX_MS));
    const frozen = input({
      items: Object.freeze([waiting({ number: 2, severity: 'warning' }), waiting({ number: 1 })]),
      activity: Object.freeze([row(1)]),
    });
    expect(() => buildBrief(frozen)).not.toThrow();
    expect(buildBrief(frozen)).toEqual(buildBrief(frozen));
  });

  it('classes codes about Access, credentials, tokens and auth gaps as security', () => {
    for (const code of [
      'access_policy_drift',
      'mcp_auth_gap',
      'token_expiring',
      'credential_rotation_due',
      'oauth_grant_due',
      'ops_owner_secret_missing',
      'dropbox_permission',
      'backup_unauthorized',
      'codex_http_401',
      'claude_403',
      'invalid_api_key',
      'github_permission_denied',
      'login_failed',
      'mfa_disabled',
      'password_expired',
      'sso_session_ended',
      'upstream_forbidden',
    ]) {
      expect(isSecurityCode(code), code).toBe(true);
    }
    for (const code of [
      'backup_stale',
      'app_unreachable',
      'tokenizer_drift',
      'accessible_view',
      'do_requests_high',
      'http_500',
      'r2_keys_high',
      'logins_view',
    ]) {
      expect(isSecurityCode(code), code).toBe(false);
    }
  });
});

describe("the window's CI and infrastructure merges", () => {
  it('lists them newest first within the window, with their pull requests and areas, and counts what it left out', () => {
    const listed = [
      merge(5, { areas: ['workflows', 'infra'] }),
      merge(30, { pull_request: null, areas: ['cluster'] }),
      merge(12 * 60),
    ];
    const brief = briefOf({ infra_changes: merges(listed, { omitted: 2, truncated: true }) });
    expect(brief.infra_changes).toEqual({ status: 'ok', entries: listed.slice(0, 2), omitted: 3, truncated: true });
  });

  it('is information only: carried in the brief, never a reason to speak, in a full read or a light one', () => {
    const infra_changes = merges([merge(5)]);
    const silent = { ...POLICY, speak: { full: [] as SpeakReason[], light: SPEAK_REASONS } };
    const brief = briefOf({ infra_changes, policy: silent });
    expect(brief.speak).toEqual(NOTHING);
    expect(brief.infra_changes.entries).toHaveLength(1);
    expect(briefOf({ infra_changes, items: [waiting()] }).speak).toEqual({
      level: 'report',
      reasons: ['owner_action_open'],
    });
    for (const policy of [silent, NO_POLICY])
      expect(briefOf({ infra_changes, mode: 'light', policy }).speak).toEqual(NOTHING);
  });

  it('says not_configured without a source, and keeps only entries in their closed formats', () => {
    expect(briefOf().infra_changes).toEqual({
      status: 'not_configured',
      entries: [],
      omitted: 0,
      truncated: false,
    });
    const bad = [
      merge(1, { commit: 'not-a-sha' }),
      merge(2, { pull_request: 0 }),
      merge(3, { areas: [] }),
      merge(4, { at: 'yesterday' }),
      merge(5),
      merge(6, { areas: [], more_areas: ['private'] }),
    ];
    const brief = briefOf({ infra_changes: merges(bad) });
    expect(brief.infra_changes.entries).toEqual([merge(5), merge(6, { areas: [], more_areas: ['private'] })]);
    expect(brief.infra_changes.omitted).toBe(4);
    const many = upTo(CHANGES_ENTRIES_MAX + 3, (n) => merge(n));
    expect(briefOf({ infra_changes: merges(many) }).infra_changes).toMatchObject({
      entries: many.slice(0, CHANGES_ENTRIES_MAX),
      omitted: 3,
    });
  });
});

describe('its size', () => {
  it(`stays within ${String(BRIEF_MAX_BYTES)} bytes of JSON for the largest input, leaving out the least urgent parts first`, () => {
    const id = (prefix: string, n: number) => `${prefix}-${String(n)}-${'x'.repeat(60)}`.slice(0, 64);
    const longPlan = plan({
      conclusion: text('备'.repeat(160)),
      recommendation: option('runtime_op', 1, { plan_id: id('p', 1), fingerprint: 'a'.repeat(64) }),
      alternatives: [
        option('code_change', 2, { plan_id: id('p', 2), fingerprint: 'b'.repeat(64) }),
        option('runtime_op', 3, { plan_id: id('p', 3), fingerprint: 'c'.repeat(64) }),
      ],
    });
    const largest = input({
      items: Array.from({ length: 40 }, (_unused, n) =>
        waiting({ number: 1_000_000 + n, app: 'notion-publish', plan: longPlan }),
      ),
      activity: Array.from({ length: 80 }, (_unused, n) =>
        row(n + 1, {
          item: 1_000_000 + n,
          op: 'approve_and_run_the_longest_operation_code_here',
          result: 'refused_by_the_longest_result_code_there_is',
        }),
      ),
      activity_counts: Object.fromEntries(
        Array.from({ length: 40 }, (_unused, n) => [`operation_code_${'z'.repeat(30)}_${String(n)}`, 1_000_000]),
      ),
      activity_refused: Object.fromEntries(
        Array.from({ length: 40 }, (_unused, n) => [`refusal_code_${'z'.repeat(30)}_${String(n)}`, 1_000_000]),
      ),
      changes: Array.from({ length: 30 }, (_unused, n) => ({
        id: id('c', n),
        app: 'codex-gateway',
        op: 'pause_the_longest_operation_code',
        until: null,
        undo: 'resume_the_longest_operation_code',
      })),
      health: health({ renewal_due: Array.from({ length: 40 }, (_unused, n) => `connection_${String(n)}`) }),
      headline: {
        usage: { row: 'workers_ai_neurons', days_left: 1 },
        backups_overdue: 12,
        private: Array.from({ length: 40 }, (_unused, n) => ({ code: `headline_${String(n)}`, value: 1e15 })),
      },
      infra_changes: merges(
        Array.from({ length: CHANGES_ENTRIES_MAX }, (_unused, n) =>
          merge(n + 1, { areas: ['workflows', 'actions', 'infra', 'cluster'] }),
        ),
        { omitted: 1_000_000 },
      ),
    });
    const brief = buildBrief({
      ...largest,
      policy: { ...POLICY, loop: () => 'synthetic_loop_with_the_longest_code_name' },
      items: [
        ...largest.items,
        ...Array.from({ length: 30 }, (_unused, n) =>
          item({ number: 2_000_000 + n, app: 'notion-publish', state: 'harmless', harmless_until: NOW + DAY }),
        ),
      ],
    });
    const size = new TextEncoder().encode(JSON.stringify(brief)).byteLength;
    expect(size).toBeLessThanOrEqual(BRIEF_MAX_BYTES);
    // The activity went first, then the changes, then the merges, then the items loops take, then the items needing the
    // owner beyond the first ones.
    expect(brief.activity).toMatchObject({ entries: [], truncated: true });
    expect(brief.changes.entries).toEqual([]);
    expect(brief.changes.omitted).toBe(30);
    expect(brief.infra_changes).toMatchObject({ entries: [], omitted: 1_000_000 + CHANGES_ENTRIES_MAX });
    expect(brief.handed_off).toEqual({ items: [], omitted: 30 });
    expect(brief.needs_owner.items.length).toBeGreaterThan(0);
    expect(brief.needs_owner.items.length + brief.needs_owner.omitted).toBe(40);
    expect(brief.speak.reasons).toContain('owner_action_open');
    // Facts outside their closed formats are left out, whatever their length: the bound holds for any input.
    const long = 'x'.repeat(20_000);
    const unbounded = briefOf({
      activity_counts: { [long]: 1, start: 2, bad_count: -1 },
      changes: [
        { id: long, app: 'watch', op: 'pause_checks', until: null, undo: 'resume_checks' },
        { id: 'c-1', app: 'watch', op: long, until: null, undo: 'resume_checks' },
      ],
      health: health({ last_round: { result: long, at: NOW - HOUR }, renewal_due: [long, 'ops'] }),
      headline: {
        usage: { row: long, days_left: 1 },
        backups_overdue: 1,
        private: [
          { code: long, value: 1 },
          { code: 'quant_ready', value: 2 },
        ],
      },
    });
    expect(new TextEncoder().encode(JSON.stringify(unbounded)).byteLength).toBeLessThan(BRIEF_MAX_BYTES / 4);
    expect(JSON.stringify(unbounded)).not.toContain('xxxx');
    expect(unbounded.activity.counts).toEqual({ start: 2 });
    expect(unbounded.changes).toEqual({ entries: [], omitted: 0 });
    expect(unbounded.health).toMatchObject({ last_round: null, renewal_due: ['ops'] });
    expect(unbounded.headline).toEqual({
      usage: null,
      backups_overdue: 1,
      private: [{ code: 'quant_ready', value: 2 }],
      not_connected: ['usage'],
    });
    expect(unbounded.speak.reasons).toEqual(['connection_renewal_due', 'backup_overdue']);
    // An ordinary brief is not cut.
    const ordinary = briefOf({ items: [waiting()], activity: [row(1)] });
    expect(new TextEncoder().encode(JSON.stringify(ordinary)).byteLength).toBeLessThan(BRIEF_MAX_BYTES / 4);
    expect(ordinary.activity.truncated).toBe(false);
  });
});

describe("the fix runs' work", () => {
  const event = (n: number, overrides: Partial<FixEvent> = {}): FixEvent => ({
    at: NOW - n * MINUTE,
    item: n,
    app: 'mail-hero',
    code: 'synthetic_slow',
    op: 'fix_merged',
    reason: null,
    pull_request: null,
    ...overrides,
  });

  it('lists approvals and reports newest first, the reason only of an explained one, and counts the waiting code changes', () => {
    const brief = briefOf({
      items: [
        // The items as they are now: set aside until a time, merged and waiting for its signal, approved; the rest
        // are closed.
        item({ number: 1, state: 'harmless', harmless_until: NOW + 2 * DAY }),
        item({ number: 2, state: 'fixed_pending_verify' }),
        item({ number: 7, state: 'approved_pending_fix' }),
        item({ number: 8, state: 'approved_pending_fix', ...SECURITY }),
        // Its problem went away before a fix run took it: Home closes it. A security item's still waits for its fix.
        item({ number: 9, state: 'approved_pending_fix', active: false }),
        item({ number: 10, state: 'approved_pending_fix', active: false, ...SECURITY }),
      ],
      fix_runs: { next_at: NOW + HOUR, takes: [] },
      fix_events: [
        event(1, { op: 'fix_explained', reason: 'dev_change', pull_request: 433 }),
        event(2, { pull_request: 470 }),
        event(3, { op: 'auto_approve', reason: 'dev_change' }),
        event(4, { op: 'fix_failed' }),
        // A security item's is listed like any other; one outside its closed formats and one before the window are left out.
        event(5, SECURITY),
        event(6, { op: 'explode' as FixEvent['op'] }),
        event(12 * 60),
      ],
    });
    const fix = (n: number, outcome: string, overrides: object = {}) => ({
      at: iso(NOW - n * MINUTE),
      id: `M-${String(n)}`,
      app: 'mail-hero',
      code: 'synthetic_slow',
      outcome,
      reason: null,
      pull_request: null,
      state: 'closed',
      ...overrides,
    });
    expect(brief.fixes).toEqual({
      entries: [
        fix(1, 'explained', {
          reason: 'dev_change',
          pull_request: 433,
          state: 'harmless',
          until: iso(NOW + 2 * DAY),
        }),
        fix(2, 'merged', { pull_request: 470, state: 'fixed_pending_verify' }),
        fix(3, 'queued'),
        fix(4, 'failed'),
        fix(5, 'merged', SECURITY),
      ],
      omitted: 0,
      waiting: 3,
      next_run_at: iso(NOW + HOUR),
    });
    // Nothing the fix runs did is a reason to speak by itself: a merge or a failure is, through the activity counts.
    expect(brief.speak).toEqual(NOTHING);
  });

  it('keeps at most FIXES_MAX entries and counts the rest', () => {
    const many = briefOf({ fix_events: upTo(FIXES_MAX + 3, (n) => event(n)) });
    expect(many.fixes.entries).toHaveLength(FIXES_MAX);
    expect(many.fixes.omitted).toBe(3);
    expect(briefOf().fixes).toEqual({ entries: [], omitted: 0, waiting: 0 });
  });
});
