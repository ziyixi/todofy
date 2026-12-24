/**
 * The inbox's storage (src/items/store.ts, audit.ts) on HomeState's real schema in node:sqlite (backup-fixture.ts):
 * transitions with their audit rows, the lists its readers page through, the expected signals of an operation, the
 * capacity and the retention, what a missing policy leaves undone, and the brief's read time. Synthetic values only.
 */
import { afterEach, describe, expect, it } from 'vitest';
import { recordAudit, type AuditRef } from '../src/items/audit.ts';
import type { ItemEvent } from '../src/items/machine.ts';
import { ITEMS_MAX, OPEN_STATES, RECUR_WINDOW_MS, type Item } from '../src/items/schema.ts';
import type { ItemStore } from '../src/items/store.ts';
import { closeStores, type SqliteStore } from './backup-fixture.ts';
import { bounds, DAY, NOW, report } from './items-fixture.ts';
import { AGENT, condition, counts, HOUR, inbox, itemOf, opened, OWNER, see } from './items-store-fixture.ts';

afterEach(closeStores);

const COMMIT = 'c'.repeat(40);
const refused = (code: string) => ({ ok: false, code });
const rowCount = (store: SqliteStore, table: string): unknown =>
  store.database.prepare(`SELECT count(*) AS n FROM ${table}`).get()?.n;

/** `event` on `item` as it is stored, which is taken: the item then. */
function moved(items: ItemStore, item: Item, event: ItemEvent, at: number, ref = AGENT): Item {
  const result = items.transition(item.number, item.etag, event, ref, at);
  if (!result.ok) throw new Error(result.code);
  return result.item;
}

describe('transitions and their audit', () => {
  it('writes each change with a new etag and its audit row; a refusal changes nothing and is audited', () => {
    const { store, items } = inbox();
    const first = opened(items, 'backup_stale', NOW);
    expect(first).toMatchObject({
      number: 1,
      id: 'M-1',
      state: 'new',
      active: true,
      first_seen: NOW,
      opened_at: NOW,
      openings: [NOW],
      handler: null,
      cause: null,
      retry_at: null,
      report: null,
    });
    const taken = moved(items, first, { kind: 'take' }, NOW + 1);
    expect(taken).toMatchObject({ state: 'in_progress', state_at: NOW + 1 });
    expect(taken.etag).not.toBe(first.etag);
    expect(items.get(1)).toEqual(taken);
    // An older etag, an unknown item, the owner doing the run's step, and a report without a word.
    const merged = { kind: 'fix_merged', commit: COMMIT, pull_request: 433, summary: 'Synthetic fix.' } as const;
    const refusals: [Item, ItemEvent, AuditRef, string][] = [
      [first, merged, AGENT, 'item_changed'],
      [{ ...first, number: 9 }, merged, AGENT, 'item_not_found'],
      [taken, merged, OWNER, 'actor_not_allowed'],
      [taken, { ...merged, summary: '' }, AGENT, 'invalid_input'],
    ];
    for (const [target, event, ref, code] of refusals)
      expect(items.transition(target.number, target.etag, event, ref, NOW + 2), code).toEqual(refused(code));
    expect(items.get(1)).toEqual(taken);
    const ask = { kind: 'ask', ask: 'money', step: 'Pay for the synthetic plan?', summary: 'Out of space.' } as const;
    const asked = moved(items, taken, ask, NOW + 3);
    expect(asked.report).toMatchObject({ result: 'ask', ask: 'money', at: NOW + 3 });
    const answered = moved(items, asked, { kind: 'answer', yes: true, via: 'ops_owner' }, NOW + 4, OWNER);
    const again = moved(items, answered, { kind: 'take' }, NOW + 5);
    const fixed = moved(items, again, merged, NOW + 6);
    expect(items.get(1)).toEqual(fixed);
    // Home's own step goes by the same rows, as the connection it names.
    const home: AuditRef = { via: 'home', request_id: 'h-1' };
    expect(items.systemStep(fixed, { kind: 'verify_failed' }, home, NOW + 7)).toMatchObject({
      ok: true,
      item: { state: 'new', report: { result: 'merged', pull_request: 433 } },
    });
    const run = { via: 'ops', lease_id: 'lease-1', request_id: null };
    const owner = { via: 'ops_owner', lease_id: null, request_id: OWNER.request_id };
    const commit = `{"commit":"${COMMIT}","pull_request":433}`;
    const audited: [number, object, string, string, { item?: number; params?: string; verify?: string }?][] = [
      [1, run, 'take', 'ok'],
      [2, run, 'fix_merged', 'item_changed', { params: commit }],
      [2, run, 'fix_merged', 'item_not_found', { item: 9, params: commit }],
      [2, owner, 'fix_merged', 'actor_not_allowed', { params: commit }],
      [2, run, 'fix_merged', 'invalid_input', { params: commit }],
      [3, run, 'ask', 'ok', { params: '{"ask":"money"}' }],
      [4, owner, 'answer', 'ok', { params: '{"yes":true}' }],
      [5, run, 'take', 'ok'],
      [6, run, 'fix_merged', 'ok', { params: commit }],
      [7, { via: 'home', lease_id: null, request_id: 'h-1' }, 'verify_failed', 'ok', { verify: 'failed' }],
    ];
    // Codes, numbers and ids only: no row holds a word of a report.
    expect(store.database.prepare('SELECT * FROM ops_audit ORDER BY rowid').all()).toEqual(
      audited.map(([after, via, op, result, rest]) => ({
        at: NOW + after,
        ...via,
        item: 1,
        rule_id: null,
        op,
        params: '{}',
        result,
        verify: null,
        ...rest,
      })),
    );
  });

  it('audits the bounds a decision sets, and leaves out a value outside its format', () => {
    const { store, items } = inbox();
    const until = NOW + DAY;
    const events: [string, ItemEvent, AuditRef, object][] = [
      [
        'in_progress',
        { kind: 'fix_explained', reason: 'transient', until, summary: 'Synthetic.' },
        AGENT,
        { reason: 'transient', until },
      ],
      ['in_progress', { kind: 'fix_explained', reason: 'Not a code', until: 0.5, summary: 'Synthetic.' }, AGENT, {}],
      [
        'in_progress',
        { kind: 'fix_failed', retry_at: until, summary: 'Synthetic.', pull_request: 7 },
        AGENT,
        { pull_request: 7 },
      ],
      ['new', { kind: 'shelve', until }, OWNER, { until }],
      ['new', { kind: 'close', reason: 'not_worth_fixing' }, OWNER, { reason: 'not_worth_fixing' }],
      ['new', { kind: 'close', reason: 'Free words' }, OWNER, {}],
      ['new', { kind: 'note', note: 'Synthetic words.' }, OWNER, {}],
    ];
    const item = opened(items, 'backup_stale', NOW);
    for (const [state, event, ref] of events)
      items.transition(1, items.update(item, { state: state as Item['state'], etag: 'i1-x' }).etag, event, ref, NOW);
    expect(
      store.database
        .prepare('SELECT params FROM ops_audit ORDER BY rowid')
        .all()
        .map((row) => JSON.parse(String(row.params)) as unknown),
    ).toEqual(events.map(([, , , params]) => params));
  });

  it("rolls a step back with its caller's transaction, its audit row too", () => {
    const { store, items } = inbox();
    const item = opened(items, 'backup_stale', NOW);
    expect(() =>
      items.transaction(() => {
        expect(items.step(item, { kind: 'take' }, AGENT, NOW)).toMatchObject({ ok: true });
        throw new Error('synthetic failure');
      }),
    ).toThrow('synthetic failure');
    expect(items.get(1)).toEqual(item);
    expect(rowCount(store, 'ops_audit')).toBe(0);
  });

  it('writes nothing for a reference or an event kind outside the audit schema', () => {
    const { store, items } = inbox();
    const item = opened(items, 'backup_stale', NOW);
    const inputs: [object, string][] = [
      [{ via: 'ops' }, 'take'],
      [{ via: 'cli', lease_id: 'lease-1' }, 'take'],
      [{ via: 'ops', lease_id: 'has spaces' }, 'take'],
      [{ via: 'ops', lease_id: 'l', rule_id: 'r 1' }, 'take'],
      [AGENT, 'Explode now'],
      [AGENT, 'explode'],
    ];
    for (const [ref, kind] of inputs)
      expect(
        items.transition(1, item.etag, { kind } as unknown as ItemEvent, ref as AuditRef, NOW),
        JSON.stringify([ref, kind]),
      ).toEqual(refused('invalid_input'));
    expect(rowCount(store, 'ops_audit')).toBe(0);
    expect(items.get(1)).toEqual(item);
    // A caller's own row outside the schema is a bug, not a refusal.
    const row = { at: NOW, ref: AGENT, item: 1, op: 'fix_lock', params: {}, result: 'ok', verify: null };
    for (const wrong of [{ op: 'Free words' }, { params: { note: 'two words' } }, { result: '' }, { item: 0.5 }]) {
      const write = () => {
        recordAudit(store.storage.sql, { ...row, ...wrong });
      };
      expect(write, JSON.stringify(wrong)).toThrow('invalid_audit');
    }
    expect(rowCount(store, 'ops_audit')).toBe(0);
  });
});

describe('the lists', () => {
  /** Six items, by number: two apps, one in each state. */
  function listed(): ItemStore {
    const { items } = inbox();
    const states = ['new', 'in_progress', 'fixed_pending_verify', 'closed', 'harmless', 'shelved'] as const;
    states.forEach((state, n) => {
      const source = n % 2 === 0 ? 'mail-hero' : 'watch';
      see(items, NOW, [condition(`code_${String(n)}`, { source })], { gone: false });
      items.update(itemOf(items, `code_${String(n)}`, source), { state, state_at: NOW + n });
    });
    return items;
  }
  const numbers = (found: readonly Item[]) => found.map((item) => item.number);

  it('page by number: the open ones, or those in the asked states, of an app or several', () => {
    const items = listed();
    expect(numbers(items.list({ limit: 9 }))).toEqual([1, 2, 3]);
    expect(numbers(items.list({ limit: 9, state: 'shelved' }))).toEqual([6]);
    expect(numbers(items.list({ limit: 9, states: ['closed', 'new'] }))).toEqual([1, 4]);
    expect(items.list({ limit: 9, states: [] })).toEqual([]);
    expect(numbers(items.list({ limit: 9, app: 'watch' }))).toEqual([2]);
    expect(numbers(items.list({ limit: 9, apps: ['mail-hero', 'links'] }))).toEqual([1, 3]);
    // One more than the page is read, so the caller knows whether another follows.
    expect(numbers(items.list({ limit: 1 }))).toEqual([1, 2]);
    expect(numbers(items.list({ limit: 1, after: 2 }))).toEqual([3]);
    expect(numbers(items.open())).toEqual([1, 2, 3, 5, 6]);
    expect(items.stateCounts()).toEqual({ new: 1, in_progress: 1, fixed_pending_verify: 1, harmless: 1, shelved: 1 });
  });

  it('page the ended ones by when they ended, the last first', () => {
    const items = listed();
    const close = (number: number, state_at: number) => {
      const item = items.get(number);
      if (item !== null) items.update(item, { state: 'closed', state_at });
    };
    close(1, NOW + 50);
    close(2, NOW + 50);
    close(3, NOW + 20);
    expect(numbers(items.ended({ state: 'closed', limit: 9 }))).toEqual([2, 1, 3, 4]);
    expect(numbers(items.ended({ state: 'harmless', limit: 9 }))).toEqual([5]);
    expect(numbers(items.ended({ state: 'closed', apps: ['mail-hero'], limit: 9 }))).toEqual([1, 3]);
    const before = { number: 2, state_at: NOW + 50 };
    expect(numbers(items.ended({ state: 'closed', before, limit: 1 }))).toEqual([1, 3]);
  });

  it("read an app's items in any state, the newest first, and how many it has", () => {
    const { items: mine, total } = listed().ofApp('mail-hero', 2);
    expect([numbers(mine), total]).toEqual([[5, 3], 3]);
  });

  it('find what was reported, and what an event moved, since a time', () => {
    const items = listed();
    const told = (number: number, at: number) => {
      const item = items.get(number);
      if (item !== null) items.update(item, { report: report({ at }) });
    };
    told(1, NOW - 1);
    told(4, NOW);
    told(6, NOW + 5);
    expect(numbers(items.reportedSince(NOW))).toEqual([4, 6]);
    const second = items.get(2) as Item;
    const failed = items.systemStep(second, { kind: 'op_done' }, AGENT, NOW - 1);
    if (!failed.ok) throw new Error(failed.code);
    items.update(second, { state: 'in_progress' });
    items.systemStep(failed.item, { kind: 'op_done' }, AGENT, NOW + 3);
    // Refused: the item is not in progress.
    items.systemStep(items.get(1) as Item, { kind: 'op_done' }, AGENT, NOW + 4);
    expect(items.eventsSince('op_done', NOW)).toEqual([{ item: 2, at: NOW + 3 }]);
    expect(items.eventsSince('op_done', NOW + 4)).toEqual([]);
  });
});

describe('the expected signals of an operation', () => {
  it("are kept as its run's own, their time following the run's end", () => {
    const { items } = inbox();
    opened(items, 'backup_stale', NOW);
    const signals = [
      { app: 'mail-hero', code: 'backup_active' },
      { app: 'dashboard', code: 'guard_shed' },
    ];
    expect(items.expect(1, signals, NOW + DAY, NOW, 'op-1')).toBe(true);
    expect(items.get(1)?.expects).toEqual(signals.map((signal) => ({ ...signal, until: NOW + DAY, run_id: 'op-1' })));
    // Another run's end changes nothing; this run's moves both, within the retention; one that never started removes them.
    const etag = items.get(1)?.etag;
    const retimed = (run: string, end: number | null) => {
      items.retime(1, run, end, NOW);
      return items.get(1)?.expects.map((entry) => entry.until);
    };
    expect(retimed('op-2', NOW + 60_000)).toEqual([NOW + DAY, NOW + DAY]);
    expect(retimed('op-1', NOW + HOUR)).toEqual([NOW + HOUR, NOW + HOUR]);
    expect(retimed('op-1', NOW + 400 * DAY)).toEqual([NOW + 190 * DAY, NOW + 190 * DAY]);
    expect(retimed('op-1', null)).toEqual([]);
    expect(items.get(1)?.etag).toBe(etag);
    // A run id outside the closed format is refused.
    expect(items.expect(1, [{ app: 'mail-hero', code: 'backup_active' }], NOW + DAY, NOW, 'not an id')).toBe(false);
  });

  it("link the item they open to that operation's item, while the expectation holds", () => {
    const { items } = inbox();
    const operation = opened(items, 'backup_stale', NOW);
    expect(items.expect(1, [{ app: 'mail-hero', code: 'delivery_paused' }], NOW + HOUR, NOW)).toBe(true);
    expect(items.get(1)?.etag).toBe(operation.etag);
    expect(opened(items, 'delivery_paused', NOW + 60_000)).toMatchObject({ linked_to: 1, linked_until: NOW + HOUR });
    // Past its time the expectation is dropped, and the next item is not linked.
    see(items, NOW + HOUR, ['delivery_paused', 'jobs_stuck'], { gone: false });
    expect(items.get(1)?.expects).toEqual([]);
    expect(itemOf(items, 'jobs_stuck')).toMatchObject({ linked_to: null, linked_until: null });
  });

  it('are taken only within their bounds, on an item that is not closed', () => {
    const { items } = inbox();
    opened(items, 'backup_stale', NOW);
    items.update(opened(items, 'delivery_paused', NOW), { state: 'closed' });
    const one = [{ app: 'mail-hero', code: 'x' }];
    const nine = Array.from({ length: 9 }, (_unused, n) => ({ app: 'mail-hero', code: `c${String(n)}` }));
    const outside: [number, { app: string; code: string }[], number][] = [
      [2, one, NOW + HOUR],
      [9, one, NOW + HOUR],
      [1, [], NOW + HOUR],
      [1, nine, NOW + HOUR],
      [1, [{ app: 'Mail Hero', code: 'x' }], NOW + HOUR],
      [1, one, NOW],
      [1, one, NOW + bounds().closed_item_ms + 1],
    ];
    for (const [number, signals, until] of outside)
      expect(items.expect(number, signals, until, NOW), JSON.stringify([number, signals, until])).toBe(false);
  });
});

describe('capacity and retention', () => {
  it('makes room at ITEMS_MAX with the oldest recovered closed item, and waits when there is none', () => {
    const { store, items } = inbox();
    const insert = store.database
      .prepare(`INSERT INTO ops_items (app, code, object, severity, state, etag, signature, active, first_seen, opened_at,
      last_seen, state_at, attempts, evidence) VALUES ('watch', ?, '', 'warning', ?, 'i1', '[]', ?, 0, 0, 0, ?, '[]', '{"codes":[],"metrics":{},"times":{},"ids":{}}')`);
    // The oldest closed one is still present: it stays. The next oldest recovered closed one makes room.
    insert.run('closed_present', 'closed', 1, 1);
    insert.run('closed_recovered', 'closed', 0, 2);
    // Closed within the recurrence window: its openings would be lost, so it stays.
    insert.run('closed_recently', 'closed', 0, NOW - RECUR_WINDOW_MS + 1);
    for (let n = 3; n < ITEMS_MAX; n++) insert.run(`open_${String(n)}`, 'new', 1, 3);
    const seen = (at: number, code: string) => see(items, at, [code], { gone: false });
    expect(seen(NOW, 'first_new')).toEqual(counts({ created: 1 }));
    expect(items.find('watch', 'closed_recovered')).toBeNull();
    expect(items.find('watch', 'closed_present')).not.toBeNull();
    expect(items.count()).toBe(ITEMS_MAX);
    expect(seen(NOW, 'second_new')).toEqual(counts({ unavailable: 1 }));
    expect(items.find('mail-hero', 'second_new')).toBeNull();
    expect(items.find('watch', 'closed_recently')).not.toBeNull();
    // Once it closed a full window ago, it makes room.
    expect(seen(NOW + 1, 'second_new')).toEqual(counts({ created: 1 }));
    expect(items.find('watch', 'closed_recently')).toBeNull();
  });

  it("prunes recovered closed and harmless items and audit rows after the policy's retentions, and keeps the rest", () => {
    const { store, items } = inbox();
    const [long, short] = [{ state_at: NOW - 191 * DAY }, { state_at: NOW - 189 * DAY }];
    const cases: [string, Partial<Item>][] = [
      ['closed_old', { state: 'closed', ...long, active: false }],
      ['closed_present', { state: 'closed', ...long }],
      ['harmless_old', { state: 'harmless', ...long, active: false }],
      ['closed_new', { state: 'closed', ...short, active: false }],
      ['shelved_old', { state: 'shelved', ...long, active: false }],
      ...OPEN_STATES.map((state): [string, Partial<Item>] => [`old_${state}`, { state, ...long, active: false }]),
    ];
    for (const [code, fields] of cases) items.update(opened(items, code, NOW - 220 * DAY), fields);
    // Audit rows have their own retention (210 days here).
    for (const days of [211, 209, 195]) items.transition(1, 'stale', { kind: 'take' }, AGENT, NOW - days * DAY);
    items.prune(NOW);
    const left = store.database.prepare('SELECT code FROM ops_items ORDER BY number').all();
    expect(left.map((row) => row.code)).toEqual([
      'closed_present',
      'closed_new',
      'shelved_old',
      'old_new',
      'old_in_progress',
      'old_fixed_pending_verify',
    ]);
    expect(store.database.prepare('SELECT at FROM ops_audit ORDER BY at').all()).toEqual([
      { at: NOW - 209 * DAY },
      { at: NOW - 195 * DAY },
    ]);
  });

  it('without a valid policy deletes nothing, records no expectation, evicts nothing and sets nothing aside', () => {
    const { store, items } = inbox(null);
    const old = opened(items, 'closed_old', NOW - 400 * DAY);
    items.update(old, { state: 'closed', state_at: NOW - 400 * DAY, active: false });
    items.transition(1, 'stale', { kind: 'take' }, AGENT, NOW - 400 * DAY);
    items.prune(NOW);
    expect(rowCount(store, 'ops_items')).toBe(1);
    expect(rowCount(store, 'ops_audit')).toBe(1);
    const open = opened(items, 'backup_stale', NOW);
    expect(items.expect(open.number, [{ app: 'mail-hero', code: 'x' }], NOW + DAY, NOW)).toBe(false);
    expect(items.evict(NOW)).toBe(false);
    const shelve = { kind: 'shelve', until: NOW + DAY } as const;
    expect(items.transition(open.number, open.etag, shelve, OWNER, NOW)).toEqual(refused('policy_unavailable'));
    // A repair needs no bound of it.
    expect(moved(items, open, { kind: 'take' }, NOW)).toMatchObject({ state: 'in_progress' });
  });
});

describe('the brief read', () => {
  it('records its time and answers the previous ones, the last full read apart', () => {
    const { items } = inbox();
    expect(items.briefRead(NOW)).toEqual({ last_read_at: null, last_full_at: null });
    expect(items.briefRead(NOW + 1, 'light')).toEqual({ last_read_at: NOW, last_full_at: NOW });
    expect(items.briefRead(NOW + 2, 'light')).toEqual({ last_read_at: NOW + 1, last_full_at: NOW });
    expect(items.briefRead(NOW + 3, 'full')).toEqual({ last_read_at: NOW + 2, last_full_at: NOW });
    expect(items.briefRead(NOW + 4, 'light')).toEqual({ last_read_at: NOW + 3, last_full_at: NOW + 3 });
  });

  it("reads an earlier release's document, which kept only the last read, as no full read yet", () => {
    const { items, store } = inbox();
    store.storage.sql.exec(
      "INSERT INTO state (key, doc, updated_at) VALUES ('brief_reads', ?, ?)",
      JSON.stringify({ last_read_at: NOW }),
      NOW,
    );
    expect(items.briefRead(NOW + 1, 'light')).toEqual({ last_read_at: NOW, last_full_at: null });
    expect(items.briefRead(NOW + 2, 'light')).toEqual({ last_read_at: NOW + 1, last_full_at: null });
  });
});
