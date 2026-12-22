/**
 * When the inbox opens an item (src/items/project.ts, the policy's `debounce` in src/ops-policy.ts): a condition without
 * an open item opens it only once later ticks saw it too, a refresh never counts, a blip that is gone by the next tick
 * never opens one, a condition that keeps coming back within the window does, a closed item's recovered condition
 * returns the same way, an item set aside for one failed job opens again when another job fails, and HomeState's ticks
 * count. Synthetic statuses and synthetic policies only (items-fixture.ts, the policy fixture).
 */
import guardNormal from '../../../contracts/ops-v1/fixtures/GuardState/normal.json';
import mailHeroDegraded from '../../../contracts/ops-v1/fixtures/OpsStatus/mail-hero-degraded.json';
import { afterEach, describe, expect, it, vi } from 'vitest';
import type { Env } from '../src/env.ts';
import { OUT_OF_WINDOW_CODE } from '../src/guardrails/conditions.ts';
import { INCIDENTS_KEY } from '../src/guardrails/switches.ts';
import { projectItems, type InboxCondition } from '../src/items/project.ts';
import type { InboxPolicy } from '../src/items/schema.ts';
import { ItemStore, SIGHTINGS_KEY, SIGHTINGS_MAX, type Sighting } from '../src/items/store.ts';
import {
  inboxPolicy,
  OPS_POLICY_ERROR,
  parseOpsPolicy,
  POLICY_MISSING,
  splitOpsPolicy,
  type OpsPolicy,
} from '../src/ops-policy.ts';
import { REGISTRY } from '../src/registry.ts';
import { HomeState } from '../src/state.ts';
import { closeStores, homeStore, type SqliteStore } from './backup-fixture.ts';
import { bounds, NOW, plan } from './items-fixture.ts';
import { at, edited, POLICY_RAW, type Json, type JsonObject } from './ops-policy-fixture.ts';

afterEach(() => {
  closeStores();
  vi.unstubAllGlobals();
});

const MINUTE = 60_000;
const HOUR = 60 * MINUTE;
const TICK = 30 * MINUTE;
const iso = (at: number): string => new Date(at).toISOString();

/** An inbox under `policy` (synthetic bounds that wait `checks` ticks within six hours by default). */
function inbox(policy: Partial<InboxPolicy> = {}): { store: SqliteStore; items: ItemStore } {
  const store = homeStore();
  const readRows = <T extends Record<string, SqlStorageValue>>(query: string, ...values: SqlStorageValue[]): T[] =>
    store.storage.sql.exec<T>(query, ...values).toArray();
  const full = bounds({ openAfter: () => 1, sighting_window_ms: 6 * HOUR, ...policy });
  return { store, items: new ItemStore(store.storage, readRows, () => full) };
}

function condition(code: string, overrides: Partial<InboxCondition> = {}): InboxCondition {
  return { source: 'mail-hero', code, severity: 'warning', since: null, metrics: {}, ...overrides };
}

/** Fleet's failed CronJobs, each named by its `job_<alias>` metric with or without the reason. */
const failed = (...jobs: string[]): InboxCondition =>
  condition('workload_job_failed', {
    source: 'fleet',
    metrics: { count: jobs.length, ...Object.fromEntries(jobs.map((job) => [`job_${job}`, 1])) },
  });

/** A tick (or, with `tick` false, a refresh) seeing `present`; anything absent has recovered. */
const see = (items: ItemStore, present: InboxCondition[], at: number, tick = true) =>
  projectItems(items, present, at, () => true, { tick });

describe('the projection', () => {
  it('opens a new condition once the next tick saw it too, first seen at its first sighting; a refresh never counts', () => {
    const { items } = inbox();
    const blocked = condition('endpoint_blocked', { severity: 'critical' });
    expect(see(items, [blocked], NOW)).toMatchObject({ created: 0, held: 1 });
    expect(items.find('mail-hero', 'endpoint_blocked')).toBeNull();
    expect(items.sightings()).toEqual([
      { app: 'mail-hero', code: 'endpoint_blocked', first: NOW, last: NOW, ticks: 1 },
    ]);
    // A refresh reads what the tick read: it neither counts nor opens, however late it comes.
    expect(see(items, [blocked], NOW + TICK - 1, false)).toMatchObject({ created: 0, held: 1 });
    expect(items.sightings()).toEqual([
      { app: 'mail-hero', code: 'endpoint_blocked', first: NOW, last: NOW, ticks: 1 },
    ]);
    // The same tick again (a retry) counts once.
    expect(see(items, [blocked], NOW)).toMatchObject({ created: 0, held: 1 });
    expect(see(items, [blocked], NOW + TICK)).toMatchObject({ created: 1, held: 0 });
    expect(items.find('mail-hero', 'endpoint_blocked')).toMatchObject({
      state: 'new',
      first_seen: NOW,
      opened_at: NOW + TICK,
      critical_at: NOW + TICK,
    });
    expect(items.sightings()).toEqual([]);
    // Its open item is seen again like any other.
    expect(see(items, [blocked], NOW + 2 * TICK)).toMatchObject({ created: 0, reopened: 0, held: 0 });
  });

  it('never opens a blip; one that comes back within the window opens, one that comes back later starts over', () => {
    const { store, items } = inbox();
    const flaky = condition('delivery_failed');
    see(items, [flaky], NOW);
    see(items, [], NOW + TICK);
    see(items, [], NOW + 2 * TICK);
    expect(items.find('mail-hero', 'delivery_failed')).toBeNull();
    // Back within six hours of its last sighting: the two sightings add up.
    expect(see(items, [flaky], NOW + 3 * TICK)).toMatchObject({ created: 1 });
    expect(items.find('mail-hero', 'delivery_failed')?.first_seen).toBe(NOW);
    // Another code seen once, then back only after the window: it waits again, and its old sighting is gone.
    const late = condition('parse_failed');
    see(items, [late], NOW);
    expect(see(items, [late], NOW + 6 * HOUR + 1)).toMatchObject({ created: 0, held: 1 });
    expect(items.sightings()).toEqual([
      { app: 'mail-hero', code: 'parse_failed', first: NOW + 6 * HOUR + 1, last: NOW + 6 * HOUR + 1, ticks: 1 },
    ]);
    // Past the window without a sighting, the document goes.
    see(items, [], NOW + 13 * HOUR);
    expect(store.database.prepare('SELECT key FROM state WHERE key = ?').get(SIGHTINGS_KEY)).toBeUndefined();
  });

  it("waits each code's own number of ticks, and opens at once for none or without a policy", () => {
    const { items } = inbox({ openAfter: (_source, code) => (code === 'backup_stale' ? 2 : 0) });
    const slow = condition('backup_stale');
    const fast = condition('capacity_70');
    expect(see(items, [slow, fast], NOW)).toMatchObject({ created: 1, held: 1 });
    expect(see(items, [slow, fast], NOW + TICK)).toMatchObject({ created: 0, held: 1 });
    expect(see(items, [slow, fast], NOW + 2 * TICK)).toMatchObject({ created: 1, held: 0 });
    expect(items.find('mail-hero', 'backup_stale')?.first_seen).toBe(NOW);
    const store = homeStore();
    const readRows = <T extends Record<string, SqlStorageValue>>(query: string, ...values: SqlStorageValue[]): T[] =>
      store.storage.sql.exec<T>(query, ...values).toArray();
    const unbound = new ItemStore(store.storage, readRows, () => null);
    expect(see(unbound, [slow], NOW, false)).toMatchObject({ created: 1, held: 0 });
  });

  it("holds the return of a closed item's recovered condition the same way, but not a change while it persists", () => {
    let checks = 0;
    const { items } = inbox({ openAfter: () => checks });
    const blocked = condition('endpoint_blocked');
    see(items, [blocked], NOW);
    const item = items.find('mail-hero', 'endpoint_blocked');
    if (item === null) throw new Error('missing synthetic item');
    items.update(item, { state: 'closed', state_at: NOW, reason: 'recovered' });
    checks = 1;
    see(items, [], NOW + TICK);
    expect(items.get(item.number)).toMatchObject({ state: 'closed', active: false });
    // Back for one tick: the closed item stays closed and as it was.
    expect(see(items, [blocked], NOW + 2 * TICK)).toMatchObject({ reopened: 0, held: 1 });
    expect(items.get(item.number)).toMatchObject({ state: 'closed', active: false, last_seen: NOW });
    expect(see(items, [blocked], NOW + 3 * TICK)).toMatchObject({ reopened: 1, held: 0 });
    expect(items.get(item.number)).toMatchObject({
      state: 'new',
      active: true,
      first_seen: NOW,
      opened_at: NOW + 3 * TICK,
    });
    // Closed while it persists: a changed signature opens it again at once.
    const open = items.get(item.number);
    if (open === null) throw new Error('missing synthetic item');
    items.update(open, { state: 'closed', state_at: NOW + 3 * TICK });
    expect(see(items, [{ ...blocked, severity: 'critical' }], NOW + 4 * TICK)).toMatchObject({ reopened: 1 });
  });

  it.each(['harmless', 'closed'] as const)(
    'opens a %s item of one failed job again when another job fails, not when one recovers',
    (state) => {
      const { items } = inbox({ openAfter: () => 0 });
      see(items, [failed('sample_drill_error')], NOW);
      const aside = () => {
        const item = items.get(1);
        if (item === null) throw new Error('missing synthetic item');
        return items.update(item, { state, state_at: NOW, harmless_until: NOW + 30 * 24 * HOUR, plan: plan() });
      };
      const { etag } = aside();
      // The same job, whatever its last run says of why it ended.
      for (const name of ['sample_drill', 'sample_drill_oom_killed', 'sample_drill_deadline_exceeded'])
        expect(see(items, [failed(name)], NOW + TICK), name).toMatchObject({ reopened: 0 });
      expect(items.get(1)).toMatchObject({ state, etag });
      const both = failed('sample_drill_error', 'sample_ingest_error');
      expect(see(items, [both], NOW + 2 * TICK)).toMatchObject({ reopened: 1 });
      // Open again, without the plan about the first job, and its evidence says which jobs fail and since when.
      expect(items.get(1)).toMatchObject({
        state: 'new',
        opened_at: NOW + 2 * TICK,
        harmless_until: null,
        plan: null,
        evidence: {
          metrics: { count: 2, job_sample_drill_error: 1, job_sample_ingest_error: 1 },
          times: { joined: iso(NOW + 2 * TICK) },
        },
      });
      expect(see(items, [both], NOW + 3 * TICK)).toMatchObject({ reopened: 0 });
      aside();
      // One of the two recovers: nothing new to judge. Another job in its place is new.
      expect(see(items, [failed('sample_ingest_error')], NOW + 4 * TICK)).toMatchObject({ reopened: 0 });
      expect(see(items, [failed('sample_backup_evicted')], NOW + 5 * TICK)).toMatchObject({ reopened: 1 });
    },
  );

  it('opens a verdict of before Home recorded when jobs joined once: what it covered is unknown', () => {
    const { items } = inbox({ openAfter: () => 0 });
    const ingest = failed('sample_ingest_error');
    see(items, [ingest], NOW);
    const item = items.get(1);
    if (item === null) throw new Error('missing synthetic item');
    const harmless = { state: 'harmless', state_at: NOW, harmless_until: NOW + 30 * 24 * HOUR } as const;
    // The verdict was on another job, and the evidence was refreshed after it.
    items.update(item, { ...harmless, plan: plan(), evidence: { ...item.evidence, times: {} } });
    expect(see(items, [ingest], NOW + TICK)).toMatchObject({ reopened: 1 });
    const reopened = items.get(1);
    expect(reopened).toMatchObject({ state: 'new', plan: null, evidence: { times: { joined: iso(NOW + TICK) } } });
    if (reopened === null) throw new Error('missing synthetic item');
    items.update(reopened, harmless);
    expect(see(items, [ingest], NOW + 2 * TICK)).toMatchObject({ reopened: 0 });
  });

  it('ends the shelving of an item when another job fails, not when the same one keeps failing', () => {
    const { items } = inbox({ openAfter: () => 0 });
    see(items, [failed('sample_drill_error')], NOW);
    const item = items.get(1);
    if (item === null) throw new Error('missing synthetic item');
    items.update(item, { state: 'shelved', state_at: NOW, shelved_until: NOW + 5 * 24 * HOUR, plan: plan() });
    see(items, [failed('sample_drill')], NOW + TICK);
    expect(items.get(1)).toMatchObject({ state: 'shelved' });
    see(items, [failed('sample_drill', 'sample_ingest_error')], NOW + 2 * TICK);
    expect(items.get(1)).toMatchObject({ state: 'needs_owner', state_at: NOW + 2 * TICK, shelved_until: null });
  });

  it('gives an open item a new etag when another job fails, so a verdict on what it said before is refused', () => {
    const { items } = inbox({ openAfter: () => 0 });
    see(items, [failed('sample_drill_error')], NOW);
    const read = items.get(1);
    see(items, [failed('sample_drill', 'sample_ingest')], NOW + TICK);
    expect(items.get(1)).toMatchObject({ state: 'new', opened_at: NOW, signature: read?.signature });
    expect(items.get(1)?.etag).not.toBe(read?.etag);
    // The metrics of any other code name no jobs.
    see(items, [condition('backup_stale', { metrics: { job_sample_drill: 1 } })], NOW);
    const other = items.get(2);
    see(items, [condition('backup_stale', { metrics: { job_sample_ingest: 1 } })], NOW + TICK);
    expect(items.get(2)?.etag).toBe(other?.etag);
  });

  it('keeps the newest sightings within their bound and reads a damaged document as none', () => {
    const { store, items } = inbox();
    const many = Array.from({ length: SIGHTINGS_MAX + 4 }, (_, n) => condition(`code_${String(n)}`));
    see(items, many.slice(0, 4), NOW);
    see(items, many.slice(4), NOW + TICK);
    const kept = items.sightings();
    expect(kept).toHaveLength(SIGHTINGS_MAX);
    expect(kept.every((entry: Sighting) => entry.last === NOW + TICK)).toBe(true);
    for (const doc of ['not json', '{"app":"mail-hero"}', JSON.stringify([{ app: 'mail-hero', code: 'x' }])]) {
      store.database.prepare('UPDATE state SET doc = ? WHERE key = ?').run(doc, SIGHTINGS_KEY);
      expect(items.sightings()).toEqual([]);
      expect(see(items, [condition('endpoint_blocked')], NOW + 2 * TICK)).toMatchObject({ held: 1 });
    }
  });
});

/** The policy fixture with `debounce` as its policy's section, parsed. */
const debounced = async (debounce: Json): Promise<OpsPolicy> =>
  parseOpsPolicy(
    await edited((value) => {
      at(value, 'policy').debounce = debounce;
    }),
    REGISTRY,
  );

describe("the policy's debounce", () => {
  it('opens every item at once under a policy without one, and without a valid policy', async () => {
    const policy = await parseOpsPolicy(POLICY_RAW, REGISTRY);
    expect(policy.policy.debounce).toBeNull();
    const plain = inboxPolicy({ status: 'approved', policy });
    expect(plain?.openAfter('mail-hero', 'synthetic_backup_late')).toBe(0);
    expect(plain?.sighting_window_ms).toBe(0);
    expect(inboxPolicy(POLICY_MISSING)).toBeNull();
  });

  it("waits the default, or a code's own number: its source's first, then any app's for a public registry app", async () => {
    const codes = [
      { source: '*', codes: ['status_unavailable', 'synthetic_backup_late'], checks: 3 },
      { source: 'mail-hero', codes: ['synthetic_backup_late'], checks: 2 },
      { source: 'dashboard', codes: [OUT_OF_WINDOW_CODE], checks: 0 },
    ];
    const policy = await debounced({ checks: 1, window_hours: 6, codes });
    expect(policy.policy.debounce).toEqual({ checks: 1, window_hours: 6, codes });
    const read = inboxPolicy({ status: 'approved', policy });
    expect(read?.sighting_window_ms).toBe(6 * HOUR);
    const cases: [string, string, number][] = [
      ['mail-hero', 'synthetic_backup_late', 2],
      ['watch', 'synthetic_backup_late', 3],
      ['watch', 'status_unavailable', 3],
      ['mail-hero', 'endpoint_blocked', 1],
      ['dashboard', OUT_OF_WINDOW_CODE, 0],
      // Home's own sources and an app outside the public registry never take an any-app number.
      ['dashboard', 'status_unavailable', 1],
      ['cloudflare', 'status_unavailable', 1],
      ['synthetic-private', 'status_unavailable', 1],
    ];
    for (const [source, code, checks] of cases) expect(read?.openAfter(source, code), `${source}:${code}`).toBe(checks);
    const plain = await debounced({ checks: 2, window_hours: 1 });
    expect(plain.policy.debounce?.codes).toEqual([]);
    expect(inboxPolicy({ status: 'draft', policy: plain })?.openAfter('watch', 'status_unavailable')).toBe(2);
  });

  it('refuses another shape, a window of no hours, a code twice for a source, or a source no rule could name', async () => {
    const entry = (source: string, names: string[], checks: Json = 1): JsonObject => ({ source, codes: names, checks });
    const base = { checks: 1, window_hours: 6 };
    for (const debounce of [
      null,
      [],
      { checks: 1 },
      { window_hours: 6 },
      { checks: 1, window_hours: 0 },
      { checks: -1, window_hours: 6 },
      { checks: 1.5, window_hours: 6 },
      { checks: '1', window_hours: 6 },
      { ...base, other: 1 },
      { ...base, codes: [] },
      { ...base, codes: [entry('mail-hero', [])] },
      { ...base, codes: [entry('mail-hero', ['Bad-Code'])] },
      { ...base, codes: [entry('mail-hero', ['a', 'a'])] },
      { ...base, codes: [entry('mail-hero', ['a']), entry('mail-hero', ['b', 'a'], 2)] },
      { ...base, codes: [entry('mail-hero', ['a'], -1)] },
      { ...base, codes: [{ ...entry('mail-hero', ['a']), other: 1 }] },
      { ...base, codes: [entry('synthetic-unknown', ['a'])] },
    ]) {
      await expect(debounced(debounce), JSON.stringify(debounce)).rejects.toThrow(new Error(OPS_POLICY_ERROR));
    }
    // The same code under two sources is two numbers.
    const two = await debounced({ ...base, codes: [entry('mail-hero', ['a']), entry('watch', ['a'], 2)] });
    expect(inboxPolicy({ status: 'draft', policy: two })?.openAfter('watch', 'a')).toBe(2);
  });
});

describe('HomeState', () => {
  function home(store: SqliteStore, policy: string): HomeState {
    const storage = {
      ...store.storage,
      getAlarm: () => Promise.resolve(null),
      setAlarm: () => Promise.resolve(),
      deleteAlarm: () => Promise.resolve(),
    } as unknown as DurableObjectStorage;
    const ctx = {
      storage,
      id: { equals: () => true },
      blockConcurrencyWhile: <T>(fn: () => Promise<T>): Promise<T> => fn(),
    } as unknown as DurableObjectState;
    const env = {
      ACCOUNT_ID: '0'.repeat(32),
      CF_ANALYTICS_TOKEN: '',
      BUILD_SHA: 'unittest',
      CANARY_ENABLED: 'false',
      HOME: { idFromName: () => ({}) },
      MAIL_HERO: { status: () => Promise.resolve(mailHeroDegraded), setGuard: () => Promise.resolve(guardNormal) },
      ...splitOpsPolicy(policy),
    } as unknown as Env;
    return new HomeState(ctx, env);
  }

  it("counts its ticks' sightings, and opens a code the policy gives no ticks at once", async () => {
    vi.stubGlobal('fetch', () =>
      Promise.resolve(new Response('<!doctype html>', { status: 200, headers: { 'content-type': 'text/html' } })),
    );
    const store = homeStore();
    store.database
      .prepare('INSERT INTO state (key, doc, updated_at) VALUES (?, ?, ?)')
      .run(INCIDENTS_KEY, JSON.stringify({ out_of_window: { first_at: NOW, last_at: NOW, count: 2 } }), NOW);
    const policy = await edited((value) => {
      at(value, 'policy').debounce = {
        checks: 1,
        window_hours: 6,
        codes: [{ source: 'dashboard', codes: [OUT_OF_WINDOW_CODE], checks: 0 }],
      };
    });
    const rows = () =>
      store.database.prepare('SELECT app, code, first_seen, opened_at FROM ops_items ORDER BY app, code').all();
    await home(store, policy).tick(NOW);
    // Home's own incident opens at once; Mail Hero's degraded status waits for the next tick.
    expect(rows()).toEqual([{ app: 'dashboard', code: OUT_OF_WINDOW_CODE, first_seen: NOW, opened_at: NOW }]);
    await home(store, policy).tick(NOW + TICK);
    expect(rows()).toEqual(
      expect.arrayContaining([
        { app: 'mail-hero', code: 'endpoint_blocked', first_seen: NOW, opened_at: NOW + TICK },
        { app: 'mail-hero', code: 'capacity_70', first_seen: NOW, opened_at: NOW + TICK },
      ]),
    );
  });
});
