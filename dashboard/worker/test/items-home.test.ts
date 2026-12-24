/**
 * The inbox as HomeState drives it (state-tick.ts projectInbox, state.ts alarm) with the real cards: what its ticks put
 * into it and who has that, what recovery is, a projection that fails, and the retention in its Alarm. How long an error
 * waits is items-wait.test.ts. Synthetic statuses only.
 */
import guardNormal from '../../../contracts/ops-v1/fixtures/GuardState/normal.json';
import mailHeroDegraded from '../../../contracts/ops-v1/fixtures/OpsStatus/mail-hero-degraded.json';
import newsletterOk from '../../../contracts/ops-v1/fixtures/OpsStatus/newsletter-ok.json';
import type { OpsStatus } from '@ziyixi/proto/ops/v1/ops_wire';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { OpsReportItem } from '../src/api-types.ts';
import { waitOf } from '../src/items/cards.ts';
import { RECOVERED_CLOSE_MS } from '../src/items/project.ts';
import { POLICY_INVALID_CODE } from '../src/ops-policy.ts';
import { REGISTRY } from '../src/registry.ts';
import { cardOf } from '../src/signal-cards.ts';
import { closeStores, homeStore, MemoryBucket, type SqliteStore } from './backup-fixture.ts';
import { home } from './home-fixture.ts';
import { DAY, NOW } from './items-fixture.ts';
import { AGENT, condition, HOUR, inbox, itemOf, opened, see, TICK } from './items-store-fixture.ts';
import { POLICY_RAW } from './ops-policy-fixture.ts';

// Every anonymous page probe of a tick finds a page.
beforeEach(() => {
  vi.stubGlobal('fetch', () =>
    Promise.resolve(new Response('<!doctype html>', { status: 200, headers: { 'content-type': 'text/html' } })),
  );
});
afterEach(() => {
  closeStores();
  vi.useRealTimers();
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
});

/** What is logged from now on. */
function logged(): string[] {
  const logs: string[] = [];
  vi.spyOn(console, 'log').mockImplementation((line: unknown) => {
    logs.push(String(line));
  });
  return logs;
}
const FAILED = JSON.stringify({ event: 'items', outcome: 'exception' });
const inboxOf = (store: SqliteStore) => inbox(undefined, store).items;
const rowCount = (store: SqliteStore, table: string): unknown =>
  store.database.prepare(`SELECT count(*) AS n FROM ${table}`).get()?.n;

/** Mail Hero's binding, reporting the signals of `codes`. */
const reporting = (...codes: string[]) => ({
  MAIL_HERO: {
    status: () =>
      Promise.resolve({
        ...mailHeroDegraded,
        signals: codes.map((code) => ({ code, severity: 'warning', metrics: { count: 1 } })),
      }),
    setGuard: () => Promise.resolve(guardNormal),
  },
});

describe('a tick', () => {
  it("brings the digest's items and the strip's observed reasons, each once its card's wait is over", async () => {
    // No anonymous page answers, which only the strip observes of an app without a status of its own.
    vi.stubGlobal('fetch', () => Promise.resolve(new Response('', { status: 503 })));
    const store = homeStore();
    const state = home(store, undefined, POLICY_RAW);
    const last = 4;
    for (let n = 0; n <= last; n++) await state.tick(NOW + n * TICK);
    const { doc } = store.database.prepare("SELECT doc FROM state WHERE key = 'digest'").get() as { doc: string };
    const digest = (JSON.parse(doc) as { items: OpsReportItem[] }).items;
    const due = digest.filter(({ source, code }) => {
      const wait = waitOf(cardOf(REGISTRY.signals, source, code));
      return wait !== null && wait <= last * TICK;
    });
    const named = (list: readonly { code: string; severity: string }[], app: 'app' | 'source') =>
      list.map((entry) => `${String((entry as Record<string, unknown>)[app])}/${entry.code} ${entry.severity}`).sort();
    const rows = inboxOf(store).open();
    expect(named(rows, 'app')).toEqual(expect.arrayContaining(named(due, 'source')));
    expect(due.length).toBeGreaterThan(2);
    const observed = rows.filter((row) => !digest.some(({ source, code }) => source === row.app && code === row.code));
    expect(observed).toMatchObject([{ app: 'website', code: 'http_status' }]);
    expect(rows.every((row) => row.state === 'new' && row.active)).toBe(true);
  });

  it('gives each item who its card says, and one behind its cause to nobody', async () => {
    const store = homeStore();
    const both = reporting('endpoint_blocked', 'delivery_failed');
    for (const n of [0, 1]) await home(store, undefined, POLICY_RAW, both).tick(NOW + n * TICK);
    const items = inboxOf(store);
    const who = (code: string) => {
      const { handler, cause } = itemOf(items, code);
      return { handler, cause };
    };
    expect(who('endpoint_blocked')).toEqual({ handler: 'claude', cause: null });
    expect(who('delivery_failed')).toEqual({ handler: null, cause: 'mail-hero/endpoint_blocked' });
    // The cause is repaired and this one is still there an hour later: now it is an error of its own.
    for (const n of [2, 4]) await home(store, undefined, POLICY_RAW, reporting('delivery_failed')).tick(NOW + n * TICK);
    expect(itemOf(items, 'endpoint_blocked').active).toBe(false);
    expect(who('delivery_failed').cause).toBeNull();
    expect(who('delivery_failed').handler).not.toBeNull();
  });

  it('closes what recovered once it stayed away, and opens it again when it is back', async () => {
    const store = homeStore();
    const tick = (at: number, ...codes: string[]) => home(store, undefined, POLICY_RAW, reporting(...codes)).tick(at);
    await tick(NOW, 'endpoint_blocked');
    await tick(NOW + TICK, 'endpoint_blocked');
    const recovery = NOW + 2 * TICK;
    await tick(recovery);
    const own = () => itemOf(inboxOf(store), 'endpoint_blocked');
    await tick(recovery + RECOVERED_CLOSE_MS - TICK);
    expect(own()).toMatchObject({ state: 'new', active: false });
    await tick(recovery + RECOVERED_CLOSE_MS);
    expect(own()).toMatchObject({ state: 'closed', reason: 'recovered', handler: null });
    const back = recovery + RECOVERED_CLOSE_MS + HOUR;
    await tick(back, 'endpoint_blocked');
    await tick(back + TICK, 'endpoint_blocked');
    expect(own()).toMatchObject({ state: 'new', active: true, handler: 'claude', openings: [NOW + TICK, back + TICK] });
  });

  it('opens its own critical item while the ops policy is missing or invalid; a valid one is its recovery', async () => {
    const logs = logged();
    const store = homeStore();
    const own = () => inboxOf(store).find('dashboard', POLICY_INVALID_CODE);
    await home(store).tick(NOW);
    expect(own()).toBeNull();
    await home(store).tick(NOW + TICK);
    expect(own()).toMatchObject({ severity: 'critical', state: 'new', active: true });
    expect(own()?.evidence.metrics).toEqual({ missing: 1 });
    await home(store, undefined, `${POLICY_RAW} `).tick(NOW + 2 * TICK);
    expect(own()).toMatchObject({ active: true });
    expect(own()?.evidence.metrics).toEqual({ missing: 0 });
    expect(logs.join('\n')).not.toContain(POLICY_RAW.slice(0, 40));
    await home(store, undefined, POLICY_RAW).tick(NOW + 3 * TICK);
    expect(own()).toMatchObject({ state: 'new', active: false });
  });

  it('recovers a Newsletter side-effect batch once a fresh status shows none of its records, whatever interrupted activities remain', async () => {
    const store = homeStore();
    const SIGNAL = 'newsletter_side_effect_unknown';
    // Its card waits a day: the item stood before.
    see(inboxOf(store), NOW - TICK, [condition(SIGNAL, { source: 'newsletter' })], { gone: false });
    const batch = () => itemOf(inboxOf(store), SIGNAL, 'newsletter');
    /** A status with `packets` unknown packets, `counters`, and five interrupted activities, which never warn. */
    const newsletter = (packets: number, unknown_revision: number, counters: object = {}) => ({
      ...(newsletterOk as OpsStatus),
      signals:
        packets === 0
          ? []
          : [{ code: SIGNAL, severity: 'warning', metrics: { count: packets, delivery: packets, unknown_revision } }],
      counters: {
        heartbeat_age_seconds: 0,
        unknown_delivery: 0,
        unknown_packets: packets,
        unknown_workflow_attempts: 0,
        unknown_interrupted_activities: 5,
        unknown_count: 5 + packets,
        unknown_revision,
        ...counters,
      },
    });
    const tick = (n: number, status: object) =>
      home(store, undefined, POLICY_RAW, { NEWSLETTER: { status: () => Promise.resolve(status) } }).tick(
        NOW + n * TICK,
      );
    await tick(0, newsletter(2, 45));
    expect(batch()).toMatchObject({ active: true });
    // A status whose counters still hold a delivery record keeps the item, even without the signal.
    await tick(1, newsletter(0, 46, { unknown_delivery: 1, unknown_count: 6 }));
    expect(batch()).toMatchObject({ active: true });
    // The batch's own records are gone, the interrupted activities are not.
    await tick(2, newsletter(0, 47));
    expect(batch()).toMatchObject({ state: 'new', active: false });
    expect(batch().evidence.times.recovered).toBe(new Date(NOW + 2 * TICK).toISOString());
  });

  it('logs a projection that fails and goes on with the same digest and strip, but counts the tick as none', async () => {
    const logs = logged();
    const digestAndStrip = async (failing: boolean) => {
      const store = homeStore();
      const state = home(store);
      if (failing) store.database.exec('DROP TABLE ops_items');
      await state.tick(NOW);
      const meta = store.database.prepare("SELECT doc FROM state WHERE key = 'meta'").get() as { doc: string };
      // Ticks that keep failing so are Home's own `tick_stale`, which the strip and the brief say without the inbox.
      expect(JSON.parse(meta.doc)).toMatchObject({ last_tick_at: failing ? null : NOW, last_tick_scheduled: NOW });
      return {
        digest: store.database.prepare("SELECT doc FROM state WHERE key = 'digest'").get(),
        strip: store.database
          .prepare('SELECT name, signature, occurrence_seq FROM attention_occurrences ORDER BY occurrence_seq')
          .all(),
      };
    };
    const expected = await digestAndStrip(false);
    expect(logs).not.toContain(FAILED);
    expect(await digestAndStrip(true)).toEqual(expected);
    expect(logs).toContain(FAILED);
    expect(expected.strip.length).toBeGreaterThan(0);
  });
});

it("the Alarm prunes the inbox before its backup step, by the ops policy's retentions; without a policy it keeps all", async () => {
  const { store, items } = inbox();
  vi.useFakeTimers({ now: NOW, toFake: ['Date'] });
  // The policy fixture keeps closed items 190 days and audit rows 210.
  const old = opened(items, 'closed_old', NOW - 300 * DAY);
  items.update(old, { state: 'closed', state_at: NOW - 191 * DAY, active: false });
  items.transition(1, 'stale', { kind: 'take' }, AGENT, NOW - 211 * DAY);
  const bucket = new MemoryBucket();
  await home(store, bucket).alarm();
  expect([rowCount(store, 'ops_items'), rowCount(store, 'ops_audit')]).toEqual([1, 1]);
  await home(store, bucket, POLICY_RAW).alarm();
  expect([rowCount(store, 'ops_items'), rowCount(store, 'ops_audit')]).toEqual([0, 0]);
});
