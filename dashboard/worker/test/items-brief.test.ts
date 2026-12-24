/**
 * The `ops_brief` builder (src/items/brief.ts): which errors cost the owner something now, what it asks them, what was
 * repaired, what it only counts, its health and headline facts, the merges, and its bounds, within 16 KiB of JSON for
 * the largest input. Synthetic items and cards only.
 */
import { describe, expect, it } from 'vitest';
import { CHANGES_ENTRIES_MAX, type InfraChangeEntry, type InfraChangesView } from '../src/infra-changes.ts';
import {
  ASKS_MAX,
  BRIEF_MAX_BYTES,
  BROKEN_MAX,
  buildBrief,
  CHANGES_MAX,
  LIST_MAX,
  REPAIRED_MAX,
  WINDOW_MAX_MS,
  type BriefInput,
} from '../src/items/brief.ts';
import { ASK_KINDS, NO_EVIDENCE, type AskKind, type Item, type Report } from '../src/items/schema.ts';
import { card, DAY, item, NOW, report, text } from './items-fixture.ts';
import { HOUR, MINUTE } from './items-store-fixture.ts';

const SINCE = NOW - 11 * HOUR;
/** `endpoint_blocked` costs the owner something now, `backup_stale` later, and `login_expired` waits for their step. */
const CARDS = [
  card(),
  card({ code: 'endpoint_blocked', name: '合成：投递被拒', loss: 'now', loss_text: '合成：新邮件到不了' }),
  card({ code: 'login_expired', name: '合成：登录过期', repair: 'owner', owner_step: '合成：重新登录一次' }),
];

function input(overrides: Partial<BriefInput> = {}): BriefInput {
  return {
    now: NOW,
    mode: 'full',
    since: SINCE,
    cards: CARDS,
    items: [],
    reported: [],
    op_repairs: [],
    changes: [],
    health: {
      repairs_stopped: false,
      repair_seen_at: NOW - HOUR,
      repair_unanswered: false,
      last_tick_at: NOW - 10 * MINUTE,
      last_read_at: SINCE,
      renewal_due: [],
    },
    headline: { usage: { row: 'do_requests', days_left: 30 }, backups_overdue: 0, private: [] },
    infra_changes: merges([]),
    ...overrides,
  };
}
const briefOf = (overrides: Partial<BriefInput> = {}): ReturnType<typeof buildBrief> => buildBrief(input(overrides));
const iso = (at: number): string => new Date(at).toISOString();
/** The numbers 1 to `length`, each made into something. */
const upTo = <T>(length: number, make: (n: number) => T): T[] => Array.from({ length }, (_unused, n) => make(n + 1));
const ids = (list: { items: readonly { id: string }[] }): string[] => list.items.map((entry) => entry.id);

const blocked = (overrides: Partial<Item> = {}): Item =>
  item({ code: 'endpoint_blocked', handler: 'claude', ...overrides });
const login = (overrides: Partial<Item> = {}): Item => item({ code: 'login_expired', handler: 'owner', ...overrides });
/** An item the repair run asked the owner about. */
const asked = (ask: AskKind, overrides: Partial<Item> = {}): Item =>
  item({ handler: 'owner', report: report({ result: 'ask', ask, step: text('Synthetic: may it?') }), ...overrides });
/** The owner's own question: no condition, no card. */
const question = (overrides: Partial<Item> = {}): Item =>
  item({
    app: 'dashboard',
    code: 'owner_question',
    object: '00000000-0000-4000-8000-000000000009',
    severity: 'info',
    active: false,
    evidence: NO_EVIDENCE,
    ...overrides,
  });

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
function merges(entries: InfraChangeEntry[], overrides: Partial<InfraChangesView> = {}): InfraChangesView {
  return { status: 'ok', entries, omitted: 0, truncated: false, ...overrides };
}

describe('what is broken', () => {
  it('is each error that costs the owner something now, the oldest first, with who has it and whether it is repaired', () => {
    const items = [
      blocked({ number: 1, opened_at: NOW - HOUR, handler: 'home', state: 'in_progress' }),
      blocked({ number: 2, state: 'fixed_pending_verify' }),
      // This one costs something later.
      item({ number: 3, handler: 'claude' }),
    ];
    const brief = briefOf({ items });
    const entry = { app: 'mail-hero', title: '合成：投递被拒', loss_text: '合成：新邮件到不了' };
    expect(brief.broken).toEqual({
      items: [
        { id: 'M-2', ...entry, handler: 'claude', repaired: true, opened_at: iso(NOW - DAY) },
        { id: 'M-1', ...entry, handler: 'home', repaired: false, opened_at: iso(NOW - HOUR) },
      ],
      omitted: 0,
    });
    expect(brief.others).toBe(1);
  });

  it('is none of those that recovered, ended, were set aside, or an operation was expected to cause', () => {
    const items = [
      blocked({ number: 1, active: false }),
      blocked({ number: 2, state: 'closed' }),
      blocked({ number: 3, state: 'harmless' }),
      blocked({ number: 4, state: 'shelved' }),
      blocked({ number: 5, linked_to: 9, linked_until: NOW + 1 }),
    ];
    expect(briefOf({ items })).toMatchObject({ broken: { items: [] }, others: 0 });
    // The expectation is over and the error is still there.
    expect(ids(briefOf({ items: [blocked({ linked_to: 9, linked_until: NOW })] }).broken)).toEqual(['M-1']);
  });

  it('only counts an error without a card: nobody wrote what it costs', () => {
    const brief = briefOf({ items: [item({ code: 'brand_new', handler: 'claude' })] });
    expect(brief).toMatchObject({ broken: { items: [] }, asks: { items: [] }, others: 1 });
  });
});

describe('what it asks the owner', () => {
  it("is the card's step, or the repair run's question with its words marked, the oldest first", () => {
    const brief = briefOf({ items: [asked('money', { number: 1 }), login({ number: 2 })] });
    expect(brief.asks).toEqual({
      items: [
        {
          ...{ id: 'M-2', etag: 'i1-a', app: 'mail-hero', title: '合成：登录过期', kind: 'step' },
          ...{ step: '合成：重新登录一次', summary: null, home_path: null, asked_at: iso(NOW - DAY) },
        },
        {
          ...{ id: 'M-1', etag: 'i1-a', app: 'mail-hero', title: '合成：备份过期', kind: 'money' },
          ...{ step: 'Synthetic: may it?', summary: report().summary, home_path: null, asked_at: iso(NOW - HOUR) },
        },
      ],
      omitted: 0,
    });
    // Asked about, neither is one of the others.
    expect(brief.others).toBe(0);
  });

  it('names the page on Home for a yes only the passkey gives', () => {
    const items = ASK_KINDS.map((ask, n) => asked(ask, { number: n + 1 }));
    expect(briefOf({ items }).asks.items.map((entry) => [entry.kind, entry.home_path])).toEqual([
      ['money', null],
      ['access', '/#/items/M-2'],
      ['delete', '/#/items/M-3'],
      ['login', null],
      ['step', null],
    ]);
  });

  it('is about an error that costs something now too, and about a question of theirs that has no condition', () => {
    const both = briefOf({ items: [asked('access', { code: 'endpoint_blocked' })] });
    expect([ids(both.broken), ids(both.asks), both.others]).toEqual([['M-1'], ['M-1'], 0]);
    const own = question({
      handler: 'owner',
      report: report({ result: 'ask', ask: 'step', step: text('Synthetic?') }),
    });
    expect(briefOf({ items: [own] }).asks.items).toMatchObject([{ id: 'M-1', title: null, step: 'Synthetic?' }]);
  });

  it('asks nothing more once the owner took the step or answered, the error went away, or another has it', () => {
    const answer = { yes: true, at: NOW, via: 'ops_owner' } as const;
    const items = [
      login({ number: 1, state: 'fixed_pending_verify' }),
      login({ number: 2, active: false }),
      login({ number: 3, state: 'shelved', handler: null }),
      asked('money', { number: 4, handler: 'claude', report: report({ result: 'ask', ask: 'money', answer }) }),
      question({ number: 5, handler: 'claude' }),
    ];
    const brief = briefOf({ items });
    expect(brief.asks).toEqual({ items: [], omitted: 0 });
    // Still open and present: the step taken, and the answered one the repair run goes on with.
    expect(brief.others).toBe(2);
  });
});

describe('what was repaired', () => {
  it("is what the repair run merged or explained in the window and what Home's operations made go away, the latest first", () => {
    const at = (minutes: number) => NOW - minutes * MINUTE;
    const told = (number: number, overrides: Partial<Report>, more: Partial<Item> = {}) =>
      item({ number, report: report(overrides), ...more });
    const reported = [
      told(1, { at: at(50), pull_request: 7 }, { state: 'closed', active: false }),
      told(2, { at: at(40), result: 'explained' }, { state: 'harmless' }),
      told(3, { at: at(30), result: 'failed' }),
      told(4, { at: at(30), result: 'ask', ask: 'money' }),
      told(5, { at: SINCE - 1 }),
    ];
    const op_repairs = [
      { item: blocked({ number: 6, active: false }), at: at(45) },
      // It did not help, it ended before the window, or the repair run finished the work.
      { item: blocked({ number: 7 }), at: at(10) },
      { item: blocked({ number: 8, active: false }), at: SINCE - 1 },
      { item: item({ number: 1, active: false }), at: at(60) },
    ];
    const summary = report().summary;
    const backup = { app: 'mail-hero', title: '合成：备份过期' };
    expect(briefOf({ reported, op_repairs }).repaired).toEqual({
      items: [
        { id: 'M-2', ...backup, gone: false, how: 'explained', summary, pull_request: null, at: iso(at(40)) },
        {
          ...{ id: 'M-6', app: 'mail-hero', title: '合成：投递被拒', gone: true },
          ...{ how: 'op', summary: null, pull_request: null, at: iso(at(45)) },
        },
        { id: 'M-1', ...backup, gone: true, how: 'merged', summary, pull_request: 7, at: iso(at(50)) },
      ],
      omitted: 0,
    });
  });
});

describe('its facts', () => {
  it('are the health of Home and the repairs, with times or none', () => {
    const { health } = input();
    expect(briefOf({ health: { ...health, renewal_due: ['ops', 'Not a code'] } }).health).toEqual({
      agent: 'normal',
      last_tick_at: iso(NOW - 10 * MINUTE),
      brief_read_at: iso(SINCE),
      renewal_due: ['ops'],
      repair_seen_at: iso(NOW - HOUR),
      repair_unanswered: false,
    });
    const none = { last_tick_at: null, last_read_at: null, repair_seen_at: null };
    expect(
      briefOf({ health: { ...health, ...none, repairs_stopped: true, repair_unanswered: true } }).health,
    ).toMatchObject({
      ...{ agent: 'stopped', last_tick_at: null, brief_read_at: null, repair_seen_at: null, repair_unanswered: true },
    });
  });

  it('are the headline, with what has no source named', () => {
    expect(briefOf().headline).toEqual({
      ...{ usage: { row: 'do_requests', days_left: 30 }, backups_overdue: 0, private: [], not_connected: [] },
    });
    expect(briefOf({ headline: { usage: null, backups_overdue: 2, private: null } }).headline).toEqual({
      ...{ usage: null, backups_overdue: 2, private: [], not_connected: ['usage', 'private'] },
    });
  });

  it('are the changes in effect, each with its undo, only in their closed formats', () => {
    const change = { id: 'c-1', app: 'watch', op: 'pause_checks', until: null, undo: 'resume_checks' };
    const wrong = [{ id: 'not an id' }, { app: 'Mail Hero' }, { op: 'Pause checks' }, { undo: '' }, { until: 0.5 }];
    const changes = [
      change,
      { ...change, id: 'c-2', until: NOW + HOUR },
      ...wrong.map((one) => ({ ...change, ...one })),
    ];
    expect(briefOf({ changes }).changes).toEqual({
      entries: [change, { ...change, id: 'c-2', until: iso(NOW + HOUR) }],
      omitted: 0,
    });
  });

  it('are of a window of at most a week, up to now', () => {
    const window = (since: number) => briefOf({ since }).window;
    expect(window(SINCE)).toEqual({ since: iso(SINCE), until: iso(NOW) });
    expect(window(NOW - 30 * DAY).since).toBe(iso(NOW - WINDOW_MAX_MS));
    expect(window(NOW + HOUR).since).toBe(iso(NOW));
    expect(window(Number.NaN).since).toBe(iso(NOW - WINDOW_MAX_MS));
  });
});

describe("the window's CI and infrastructure merges", () => {
  it('are listed newest first with their pull requests and areas, and what it left out is counted', () => {
    const listed = [
      merge(5, { areas: ['workflows', 'infra'] }),
      merge(30, { pull_request: null, areas: ['cluster'] }),
      merge(12 * 60),
    ];
    const brief = briefOf({ infra_changes: merges(listed, { omitted: 2, truncated: true }) });
    expect(brief.infra_changes).toEqual({ status: 'ok', entries: listed.slice(0, 2), omitted: 3, truncated: true });
  });

  it('are kept only in their closed formats, up to their bound', () => {
    const bad = [
      merge(1, { commit: 'not-a-sha' }),
      merge(2, { pull_request: 0 }),
      merge(3, { areas: [] }),
      merge(4, { at: 'yesterday' }),
      merge(5),
      merge(6, { areas: [], more_areas: ['private'] }),
    ];
    expect(briefOf({ infra_changes: merges(bad) }).infra_changes).toMatchObject({
      entries: [merge(5), merge(6, { areas: [], more_areas: ['private'] })],
      omitted: 4,
    });
    const many = upTo(CHANGES_ENTRIES_MAX + 3, (n) => merge(n));
    expect(briefOf({ infra_changes: merges(many) }).infra_changes).toMatchObject({
      entries: many.slice(0, CHANGES_ENTRIES_MAX),
      omitted: 3,
    });
  });
});

describe('its size', () => {
  const change = (n: number) => ({
    ...{ id: `c-${String(n)}`, app: 'watch', op: 'pause_checks', until: null, undo: 'resume_checks' },
  });

  it('keeps each list within its bound and counts the rest', () => {
    const short = report({ summary: text('Synthetic.') });
    const brief = briefOf({
      items: [
        ...upTo(BROKEN_MAX + 1, (number) => blocked({ number })),
        ...upTo(ASKS_MAX + 2, (n) => login({ number: 100 + n })),
      ],
    });
    expect(brief.broken).toMatchObject({ omitted: 1 });
    expect(brief.broken.items).toHaveLength(BROKEN_MAX);
    expect(brief.asks).toMatchObject({ omitted: 2 });
    expect(brief.asks.items).toHaveLength(ASKS_MAX);
    // One left out of its list is not one of the others.
    expect(brief.others).toBe(0);
    const facts = briefOf({
      reported: upTo(REPAIRED_MAX + 3, (number) => item({ number, report: short })),
      changes: upTo(CHANGES_MAX + 4, change),
      health: { ...input().health, renewal_due: upTo(LIST_MAX + 1, (n) => `connection_${String(n)}`) },
    });
    expect([facts.repaired.items.length, facts.repaired.omitted]).toEqual([REPAIRED_MAX, 3]);
    expect([facts.changes.entries.length, facts.changes.omitted]).toEqual([CHANGES_MAX, 4]);
    expect(facts.health.renewal_due).toHaveLength(LIST_MAX);
  });

  it(`stays within ${String(BRIEF_MAX_BYTES)} bytes of JSON: the oldest repairs give way first, what is broken last`, () => {
    const size = (brief: object) => new TextEncoder().encode(JSON.stringify(brief)).byteLength;
    const summary = text('备'.repeat(1000));
    const step = text('备'.repeat(200));
    const broken = upTo(BROKEN_MAX, (number) => blocked({ number }));
    const asks = upTo(ASKS_MAX, (n) =>
      asked('access', {
        number: 100 + n,
        report: report({ at: SINCE + n, result: 'ask', ask: 'access', summary, step }),
      }),
    );
    const reported = upTo(REPAIRED_MAX, (n) => item({ number: 200 + n, report: report({ at: NOW - n, summary }) }));
    const some = briefOf({ items: broken, reported });
    expect(size(some)).toBeLessThanOrEqual(BRIEF_MAX_BYTES);
    expect(some.broken.items).toHaveLength(BROKEN_MAX);
    // The latest repairs are the ones kept.
    expect(ids(some.repaired)).toEqual(upTo(some.repaired.items.length, (n) => `M-${String(200 + n)}`));
    expect(some.repaired.items.length).toBeGreaterThan(0);
    expect(some.repaired.items.length + some.repaired.omitted).toBe(REPAIRED_MAX);
    const all = briefOf({
      items: [...broken, ...asks],
      reported,
      changes: upTo(CHANGES_MAX, change),
      infra_changes: merges(upTo(CHANGES_ENTRIES_MAX, (n) => merge(n))),
    });
    expect(size(all)).toBeLessThanOrEqual(BRIEF_MAX_BYTES);
    expect(all.broken.items).toHaveLength(BROKEN_MAX);
    // The first asks stay, and everything before them in the order went.
    expect(ids(all.asks)).toEqual(upTo(all.asks.items.length, (n) => `M-${String(100 + n)}`));
    expect(all.asks.items.length).toBeGreaterThan(0);
    expect(all.asks.items.length + all.asks.omitted).toBe(ASKS_MAX);
    expect(all).toMatchObject({
      repaired: { items: [], omitted: REPAIRED_MAX },
      changes: { entries: [], omitted: CHANGES_MAX },
      infra_changes: { entries: [], omitted: CHANGES_ENTRIES_MAX },
    });
  });

  it('holds for facts of any length: those outside their closed formats are left out', () => {
    const long = 'x'.repeat(20_000);
    const brief = briefOf({
      changes: [{ ...change(1), op: long }],
      health: { ...input().health, renewal_due: [long] },
      headline: { usage: { row: long, days_left: 1 }, backups_overdue: -1, private: [{ code: long, value: 1 }] },
      infra_changes: merges([merge(1, { commit: long })]),
    });
    expect(JSON.stringify(brief)).not.toContain('xxxx');
    expect(brief.headline).toEqual({
      ...{ usage: null, backups_overdue: null, private: [], not_connected: ['usage', 'backups'] },
    });
  });
});
