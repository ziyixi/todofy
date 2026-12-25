/**
 * When an error opens its item (src/items/project.ts, cards.ts): once it stood as long as its card says, by the ticks
 * that saw it; an error without a card after two hours; one that passes by itself never; one its app has reported ever
 * since Home first read it, not before it was gone once. A blip opens nothing, and one that comes and goes adds up. Then
 * HomeState's own ticks with the real cards. Synthetic conditions only (items-store-fixture.ts).
 */
import guardNormal from '../../../contracts/ops-v1/fixtures/GuardState/normal.json';
import mailHeroDegraded from '../../../contracts/ops-v1/fixtures/OpsStatus/mail-hero-degraded.json';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { UNKNOWN_WAIT_MS } from '../src/items/cards.ts';
import { projectItems, SIGHTING_GAP_MS } from '../src/items/project.ts';
import { SIGHTINGS_KEY, SIGHTINGS_MAX, type ItemStore } from '../src/items/store.ts';
import { NOT_YET_KEY } from '../src/not-yet.ts';
import { REGISTRY } from '../src/registry.ts';
import { cardOf } from '../src/signal-cards.ts';
import { closeStores, homeStore } from './backup-fixture.ts';
import { home } from './home-fixture.ts';
import { card, NOW } from './items-fixture.ts';
import { condition, HOUR, inbox, itemOf, MINUTE, see, TICK } from './items-store-fixture.ts';
import { POLICY_RAW } from './ops-policy-fixture.ts';

afterEach(() => {
  closeStores();
  vi.unstubAllGlobals();
});

/** Mail Hero's card of `code`, that waits `wait_minutes`. */
const waiting = (code: string, wait_minutes: number) => card({ code, wait_minutes });
const HALF_HOUR = { cards: [waiting('endpoint_blocked', 30), waiting('delivery_failed', 60)] };
const sighting = (code: string, first: number, last = first, ticks = 1) => ({
  app: 'mail-hero',
  code,
  first,
  last,
  ticks,
});

describe('the wait of a card', () => {
  it('opens the item once a tick sees the error that long after the first that did', () => {
    const { items } = inbox();
    const blocked = condition('endpoint_blocked', {});
    expect(see(items, NOW, [blocked], HALF_HOUR)).toMatchObject({ created: 0, held: 1 });
    expect(items.find('mail-hero', 'endpoint_blocked')).toBeNull();
    expect(items.sightings()).toEqual([sighting('endpoint_blocked', NOW)]);
    expect(see(items, NOW + TICK, [blocked], HALF_HOUR)).toMatchObject({ created: 1, held: 0 });
    expect(itemOf(items, 'endpoint_blocked')).toMatchObject({
      state: 'new',
      first_seen: NOW,
      opened_at: NOW + TICK,
      openings: [NOW + TICK],
    });
    expect(items.sightings()).toEqual([]);
    // Its open item is seen again like any other.
    expect(see(items, NOW + 2 * TICK, [blocked], HALF_HOUR)).toMatchObject({ created: 0, reopened: 0, held: 0 });
  });

  it('counts no refresh, however late it comes, and the same tick once', () => {
    const { items } = inbox();
    see(items, NOW, ['endpoint_blocked'], HALF_HOUR);
    const refresh = { ...HALF_HOUR, tick: false };
    expect(see(items, NOW + 2 * TICK, ['endpoint_blocked'], refresh)).toMatchObject({ created: 0, held: 1 });
    expect(see(items, NOW, ['endpoint_blocked'], HALF_HOUR)).toMatchObject({ created: 0, held: 1 });
    expect(items.sightings()).toEqual([sighting('endpoint_blocked', NOW)]);
  });

  it('is each error its own: none opens at once, in a refresh too, and an error without a card waits two hours', () => {
    const { items } = inbox();
    const cards = [waiting('delivery_overdue', 0), waiting('endpoint_blocked', 30), waiting('delivery_failed', 60)];
    const present = ['delivery_overdue', 'endpoint_blocked', 'delivery_failed', 'brand_new'].map((code) =>
      condition(code),
    );
    const openedAt = (at: number, tick: boolean) => {
      projectItems(items, present, at, () => true, { cards, tick });
      return items.open().map((item) => item.code);
    };
    expect(openedAt(NOW, false)).toEqual(['delivery_overdue']);
    expect(openedAt(NOW, true)).toEqual(['delivery_overdue']);
    expect(openedAt(NOW + TICK, true)).toEqual(['delivery_overdue', 'endpoint_blocked']);
    expect(openedAt(NOW + 2 * TICK, true)).toEqual(['delivery_overdue', 'endpoint_blocked', 'delivery_failed']);
    expect(openedAt(NOW + 3 * TICK, true)).toHaveLength(3);
    expect(openedAt(NOW + UNKNOWN_WAIT_MS, true)).toHaveLength(4);
    expect(itemOf(items, 'brand_new')).toMatchObject({ first_seen: NOW, opened_at: NOW + UNKNOWN_WAIT_MS });
  });

  it('is the same without a valid policy: the cards are no policy', () => {
    const { items } = inbox(null);
    expect(see(items, NOW, ['endpoint_blocked'], HALF_HOUR)).toMatchObject({ created: 0, held: 1 });
    expect(see(items, NOW + TICK, ['endpoint_blocked'], HALF_HOUR)).toMatchObject({ created: 1 });
  });

  it('never opens a blip; one that comes and goes adds up, and one that stayed away starts over', () => {
    const { store, items } = inbox();
    see(items, NOW, ['delivery_failed'], HALF_HOUR);
    see(items, NOW + TICK, [], HALF_HOUR);
    expect(items.count()).toBe(0);
    // Back within two hours of its last sighting, an hour after the first: it stood its time.
    expect(see(items, NOW + 2 * TICK, ['delivery_failed'], HALF_HOUR)).toMatchObject({ created: 1 });
    expect(itemOf(items, 'delivery_failed').first_seen).toBe(NOW);
    // Another, seen once, then back only after the gap: it waits again from there, and the old sighting is gone.
    see(items, NOW, ['endpoint_blocked'], HALF_HOUR);
    const late = NOW + SIGHTING_GAP_MS + MINUTE;
    expect(see(items, late, ['endpoint_blocked'], HALF_HOUR)).toMatchObject({ created: 0, held: 1 });
    expect(items.sightings()).toEqual([sighting('endpoint_blocked', late)]);
    // Without a sighting for that long, the document goes.
    see(items, late + SIGHTING_GAP_MS + MINUTE, [], HALF_HOUR);
    expect(store.database.prepare('SELECT key FROM state WHERE key = ?').get(SIGHTINGS_KEY)).toBeUndefined();
  });

  it("holds the return of a closed item's recovered condition the same way", () => {
    const { items } = inbox();
    see(items, NOW, ['endpoint_blocked']);
    items.update(itemOf(items, 'endpoint_blocked'), { state: 'closed', state_at: NOW, reason: 'recovered' });
    see(items, NOW + TICK, []);
    expect(items.get(1)).toMatchObject({ state: 'closed', active: false });
    // Back for one tick: the closed item stays closed and as it was.
    expect(see(items, NOW + 2 * TICK, ['endpoint_blocked'], HALF_HOUR)).toMatchObject({ reopened: 0, held: 1 });
    expect(items.get(1)).toMatchObject({ state: 'closed', active: false, last_seen: NOW });
    expect(see(items, NOW + 3 * TICK, ['endpoint_blocked'], HALF_HOUR)).toMatchObject({ reopened: 1, held: 0 });
    expect(items.get(1)).toMatchObject({
      state: 'new',
      active: true,
      first_seen: NOW,
      opened_at: NOW + 3 * TICK,
      openings: [NOW, NOW + 3 * TICK],
    });
  });

  it("holds the return of an explained item's recovered condition the same way, also once its time is over", () => {
    const { items } = inbox();
    const failed = (count: number) => condition('delivery_failed', { metrics: { count } });
    see(items, NOW, [failed(1)]);
    const explain = (until: number) =>
      items.update(itemOf(items, 'delivery_failed'), { state: 'harmless', state_at: NOW, harmless_until: until });
    explain(NOW + 5 * HOUR);
    see(items, NOW + TICK, []);
    expect(items.get(1)).toMatchObject({ state: 'harmless', active: false });
    // Back as another one before its time: a blip leaves the item as it was, what stays opens it.
    expect(see(items, NOW + 2 * TICK, [failed(2)], HALF_HOUR)).toMatchObject({ reopened: 0, held: 1 });
    expect(items.get(1)).toMatchObject({ state: 'harmless', active: false, openings: [NOW] });
    expect(see(items, NOW + 3 * TICK, [failed(2)], HALF_HOUR)).toMatchObject({ reopened: 0, held: 1 });
    expect(see(items, NOW + 4 * TICK, [failed(2)], HALF_HOUR)).toMatchObject({ reopened: 1, held: 0 });
    expect(items.get(1)).toMatchObject({ state: 'new', active: true, openings: [NOW, NOW + 4 * TICK] });
    // Back as the same one after its time.
    explain(NOW + 5 * TICK);
    see(items, NOW + 5 * TICK, []);
    const late = NOW + 5 * HOUR;
    expect(see(items, late, [failed(2)], HALF_HOUR)).toMatchObject({ reopened: 0, held: 1 });
    expect(see(items, late + HOUR, [failed(2)], HALF_HOUR)).toMatchObject({ reopened: 1 });
  });

  // The item's time ends within the card's hour of the return, or with it.
  it.each([3, 4])(
    "holds a recovered condition that returns unchanged shortly before its explained item's time is over (%i ticks)",
    (over) => {
      const { items } = inbox();
      see(items, NOW, ['delivery_failed']);
      items.update(itemOf(items, 'delivery_failed'), {
        state: 'harmless',
        state_at: NOW,
        harmless_until: NOW + over * TICK,
      });
      see(items, NOW + TICK, []);
      // The end of the item's time opens nothing, only the card's hour since the return does.
      expect(see(items, NOW + 2 * TICK, ['delivery_failed'], HALF_HOUR)).toMatchObject({ reopened: 0, held: 1 });
      expect(see(items, NOW + 3 * TICK, ['delivery_failed'], HALF_HOUR)).toMatchObject({ reopened: 0, held: 1 });
      expect(items.get(1)).toMatchObject({ state: 'harmless', active: false, openings: [NOW] });
      expect(see(items, NOW + 4 * TICK, ['delivery_failed'], HALF_HOUR)).toMatchObject({ reopened: 1, held: 0 });
      expect(items.get(1)).toMatchObject({ state: 'new', active: true, openings: [NOW, NOW + 4 * TICK] });
    },
  );

  it("only notes a condition that returns unchanged well before its explained item's time is over", () => {
    const { items } = inbox();
    see(items, NOW, ['delivery_failed']);
    items.update(itemOf(items, 'delivery_failed'), {
      state: 'harmless',
      state_at: NOW,
      harmless_until: NOW + 5 * TICK,
    });
    see(items, NOW + TICK, []);
    expect(see(items, NOW + 2 * TICK, ['delivery_failed'], HALF_HOUR)).toMatchObject({ reopened: 0, held: 0 });
    expect(items.get(1)).toMatchObject({ state: 'harmless', active: true });
    // It stood its hour by then, so the end of the item's time opens it at once.
    expect(see(items, NOW + 5 * TICK, ['delivery_failed'], HALF_HOUR)).toMatchObject({ reopened: 1, held: 0 });
  });

  it('opens an explained item whose condition never went away at once when its time is over', () => {
    const { items } = inbox();
    see(items, NOW, ['delivery_failed']);
    items.update(itemOf(items, 'delivery_failed'), {
      state: 'harmless',
      state_at: NOW,
      harmless_until: NOW + 2 * TICK,
    });
    expect(see(items, NOW + TICK, ['delivery_failed'], HALF_HOUR)).toMatchObject({ reopened: 0, held: 0 });
    expect(see(items, NOW + 2 * TICK, ['delivery_failed'], HALF_HOUR)).toMatchObject({ reopened: 1, held: 0 });
  });

  it('keeps the newest sightings within their bound, and reads a damaged document as none', () => {
    const { store, items } = inbox();
    const many = Array.from({ length: SIGHTINGS_MAX + 4 }, (_, n) => condition(`code_${String(n)}`));
    // None of them has a card.
    const tick = (at: number, present: typeof many) => projectItems(items, present, at, () => true);
    tick(NOW, many.slice(0, 4));
    tick(NOW + TICK, many.slice(4));
    const kept = items.sightings();
    expect(kept).toHaveLength(SIGHTINGS_MAX);
    expect(kept.every((entry) => entry.last === NOW + TICK)).toBe(true);
    for (const doc of ['not json', '{"app":"mail-hero"}', JSON.stringify([{ app: 'mail-hero', code: 'x' }])]) {
      store.database.prepare('UPDATE state SET doc = ? WHERE key = ?').run(doc, SIGHTINGS_KEY);
      expect(items.sightings()).toEqual([]);
      expect(tick(NOW + 2 * TICK, [condition('endpoint_blocked')])).toMatchObject({ held: 1 });
    }
  });
});

describe('an error that passes by itself', () => {
  const PASSES = { cards: [card({ code: 'capacity_high', repair: 'self' })] };
  const tick = (items: ItemStore, at: number, overrides = {}, options = PASSES) =>
    see(items, at, [condition('capacity_high', overrides)], options);

  it('opens no item, however long it stands', () => {
    const { items } = inbox();
    for (let n = 0; n < 200; n++) expect(tick(items, NOW + n * TICK)).toMatchObject({ created: 0, held: 1 });
    expect(items.count()).toBe(0);
    expect(items.sightings()).toEqual([]);
  });

  it('closes the item it had before its card, and does not open it again when it changes, returns or its time is over', () => {
    const { items } = inbox();
    // Its app reported it before Home had its card.
    see(items, NOW, ['capacity_high']);
    expect(tick(items, NOW + TICK)).toMatchObject({ reopened: 0 });
    expect(items.get(1)).toMatchObject({ state: 'closed', reason: 'heals_itself', openings: [NOW] });
    expect(tick(items, NOW + 2 * TICK, {})).toMatchObject({ reopened: 0, held: 1 });
    see(items, NOW + 3 * TICK, [], PASSES);
    expect(tick(items, NOW + 4 * TICK)).toMatchObject({ reopened: 0, held: 1 });
    expect(items.get(1)).toMatchObject({ state: 'closed', openings: [NOW] });
    // Nor one a repair run explained, or one the owner set aside.
    items.update(itemOf(items, 'capacity_high'), { state: 'harmless', harmless_until: NOW, active: true });
    expect(tick(items, NOW + 5 * TICK)).toMatchObject({ reopened: 0, held: 1 });
    items.update(itemOf(items, 'capacity_high'), { state: 'shelved', shelved_until: NOW + 9 * TICK });
    tick(items, NOW + 6 * TICK, {});
    expect(items.get(1)).toMatchObject({ state: 'shelved' });
  });

  it('opens its item again once its card no longer says so, also while it never went away', () => {
    const { items } = inbox();
    see(items, NOW, ['capacity_high']);
    tick(items, NOW + TICK);
    see(items, NOW + 2 * TICK, ['capacity_high']);
    expect(items.get(1)).toMatchObject({ state: 'new', reason: null, opened_at: NOW + 2 * TICK });
  });

  it('leaves an item a repair run holds to its run', () => {
    const { items } = inbox();
    see(items, NOW, ['capacity_high']);
    items.update(itemOf(items, 'capacity_high'), { state: 'in_progress' });
    tick(items, NOW + TICK);
    expect(items.get(1)).toMatchObject({ state: 'in_progress', active: true });
  });
});

describe('what was never set up', () => {
  const NEVER = { ...HALF_HOUR, notYet: new Set(['mail-hero/endpoint_blocked']) };

  it('opens nothing however long it stands, and starts to wait once it is a failure like any other', () => {
    const { items } = inbox();
    for (let n = 0; n < 5; n++)
      expect(see(items, NOW + n * TICK, ['endpoint_blocked'], NEVER)).toMatchObject({ created: 0, held: 1 });
    expect(items.sightings()).toEqual([]);
    expect(see(items, NOW + 5 * TICK, ['endpoint_blocked'], HALF_HOUR)).toMatchObject({ created: 0, held: 1 });
    expect(see(items, NOW + 6 * TICK, ['endpoint_blocked'], HALF_HOUR)).toMatchObject({ created: 1 });
    expect(itemOf(items, 'endpoint_blocked').first_seen).toBe(NOW + 5 * TICK);
  });

  it('holds back only that error of that app', () => {
    const { items } = inbox();
    const present = [
      condition('endpoint_blocked'),
      condition('endpoint_blocked', { source: 'watch' }),
      condition('delivery_overdue'),
    ];
    expect(see(items, NOW, present, { notYet: NEVER.notYet })).toMatchObject({ created: 2, held: 1 });
    expect(items.open().map((item) => `${item.app}/${item.code}`)).toEqual([
      'watch/endpoint_blocked',
      'mail-hero/delivery_overdue',
    ]);
  });
});

describe("HomeState's ticks", () => {
  it('opens what stood as long as its real card says, and nothing for one that passes by itself', async () => {
    vi.stubGlobal('fetch', () =>
      Promise.resolve(new Response('<!doctype html>', { status: 200, headers: { 'content-type': 'text/html' } })),
    );
    // Mail Hero's degraded status reports both, for as long as the test runs.
    const [blocked, capacity] = ['endpoint_blocked', 'capacity_70'].map((code) =>
      cardOf(REGISTRY.signals, 'mail-hero', code),
    );
    expect([blocked?.wait_minutes, capacity?.repair]).toEqual([30, 'self']);
    expect(mailHeroDegraded.signals.map(({ code }) => code)).toEqual(
      expect.arrayContaining(['endpoint_blocked', 'capacity_70']),
    );
    const store = homeStore();
    const rows = () =>
      store.database.prepare("SELECT code, first_seen, opened_at FROM ops_items WHERE app = 'mail-hero'").all();
    await home(store, undefined, POLICY_RAW).tick(NOW);
    expect(rows()).toEqual([]);
    await home(store, undefined, POLICY_RAW).tick(NOW + TICK);
    const open = [{ code: 'endpoint_blocked', first_seen: NOW, opened_at: NOW + TICK }];
    expect(rows()).toEqual(open);
    await home(store, undefined, POLICY_RAW).tick(NOW + 6 * HOUR);
    expect(rows()).toEqual(open);
  });

  it('opens nothing of an app that never worked, and an error it reports after it did', async () => {
    const status = (...codes: string[]) => ({
      ...mailHeroDegraded,
      signals: codes.map((code) => ({ code, metrics: {} })),
    });
    let answer: unknown = null;
    const bindings = {
      MAIL_HERO: {
        status: () => (answer === null ? Promise.reject(new Error('synthetic outage')) : Promise.resolve(answer)),
        setGuard: () => Promise.resolve(guardNormal),
      },
    };
    vi.stubGlobal('fetch', () => Promise.resolve(new Response('', { status: 503 })));
    const store = homeStore();
    // Every app but this one was known to Home before its release.
    const known = REGISTRY.entries.map((entry) => entry.id).filter((id) => id !== 'mail-hero');
    store.database
      .prepare('INSERT INTO state (key, doc, updated_at) VALUES (?, ?, ?)')
      .run(NOT_YET_KEY, JSON.stringify({ known, codes: [] }), NOW);
    const codesAt = async (n: number) => {
      await home(store, undefined, POLICY_RAW, bindings).tick(NOW + n * TICK);
      return store.database
        .prepare("SELECT code FROM ops_items WHERE app = 'mail-hero' AND state != 'closed'")
        .all()
        .map((row) => row.code);
    };
    // Not there yet for three hours, then set up in part: neither is a failure.
    for (let n = 0; n < 6; n++) expect(await codesAt(n)).toEqual([]);
    answer = status('delivery_failed');
    for (let n = 6; n < 9; n++) expect(await codesAt(n)).toEqual([]);
    // It worked: what is new from then on is one, and so is the old error once it was gone.
    answer = status('delivery_failed', 'endpoint_blocked');
    await codesAt(9);
    expect(await codesAt(10)).toEqual(['endpoint_blocked']);
    answer = status();
    await codesAt(11);
    answer = status('delivery_failed');
    await codesAt(12);
    expect(await codesAt(13)).toContain('delivery_failed');
  });
});
