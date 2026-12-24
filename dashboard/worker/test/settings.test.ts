/** The settings the Settings workflow pushes (src/settings.ts), as HomeState takes them: synthetic values and database. */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { POLICY_INVALID_CODE } from '../src/ops-policy.ts';
import { homeCatalog } from '../src/private-catalog.ts';
import {
  ACCEPTED_POLICY_KEY,
  ACCEPTED_SIGNALS_KEY,
  pageRegistry,
  SETTING_REFUSED_CODE,
  SETTINGS_TTL_MS,
} from '../src/settings.ts';
import { cardOf } from '../src/signal-cards.ts';
import { closeStores, homeStore } from './backup-fixture.ts';
import { home, policyRow } from './home-fixture.ts';
import { NOW } from './items-fixture.ts';
import registration from './fixtures/private-catalog.json';
import { POLICY_RAW } from './ops-policy-fixture.ts';

const HALF_HOUR = 30 * 60_000;

type Row = () => Promise<ReturnType<typeof policyRow> | null>;

/** Home's D1 whose row of each setting is what `rows` answers now; one it lacks was never written. */
const database = (rows: Record<string, Row>, asked: unknown[] = []) => ({
  prepare: () => ({
    bind: (name: string) => ({ first: () => (asked.push(name), rows[name]?.() ?? Promise.resolve(null)) }),
  }),
});

let logs: string[];

beforeEach(() => {
  logs = [];
  vi.stubGlobal('fetch', () =>
    Promise.resolve(new Response('<!doctype html>', { status: 200, headers: { 'content-type': 'text/html' } })),
  );
  const keep = (line: unknown) => {
    logs.push(String(line));
  };
  vi.spyOn(console, 'log').mockImplementation(keep);
  vi.spyOn(console, 'warn').mockImplementation(keep);
});

afterEach(() => {
  closeStores();
  vi.unstubAllGlobals();
  vi.useRealTimers();
  vi.restoreAllMocks();
});

describe('the pushed ops policy', () => {
  it('takes a pushed policy without a restart, and keeps it when a later row is refused or cannot be read', async () => {
    vi.useFakeTimers({ toFake: ['Date'], now: NOW });
    const asked: unknown[] = [];
    let row: Row = () => Promise.resolve(null);
    const DB = database({ ops_policy: () => row() }, asked);
    const store = homeStore();
    const state = home(store, undefined, undefined, { DB });
    const item = (code: string) =>
      store.database
        .prepare('SELECT active, evidence FROM ops_items WHERE app = ? AND code = ?')
        .get('dashboard', code);
    const tick = async (after: number) => {
      vi.setSystemTime(NOW + after);
      await state.tick(NOW + after);
    };
    // Both errors open their item once they stood half an hour, as their cards say.
    await tick(0);
    expect(asked).toEqual(['ops_policy', 'private_signals']);
    expect(item(POLICY_INVALID_CODE)).toBeUndefined();
    await tick(HALF_HOUR);
    expect(item(POLICY_INVALID_CODE)).toMatchObject({ active: 1 });

    row = () => Promise.resolve(policyRow(POLICY_RAW));
    await tick(HALF_HOUR + SETTINGS_TTL_MS - 1);
    expect(asked).toHaveLength(4);
    await tick(2 * HALF_HOUR);
    expect(item(POLICY_INVALID_CODE)).toMatchObject({ active: 0 });
    expect(item(SETTING_REFUSED_CODE)).toBeUndefined();

    const revision = 'b'.repeat(40);
    const refused = { event: 'setting_refused', setting: 'ops_policy', reason: 'invalid', revision };
    row = () => Promise.resolve({ ...policyRow(`${POLICY_RAW} `), revision });
    await tick(3 * HALF_HOUR);
    row = () => Promise.reject(new Error('synthetic outage'));
    await tick(4 * HALF_HOUR);
    row = () => Promise.resolve(null);
    await tick(5 * HALF_HOUR);
    expect(item(POLICY_INVALID_CODE)).toMatchObject({ active: 0 });
    expect(logs.filter((line) => line.includes('setting_'))).toEqual([JSON.stringify(refused)]);
    expect(logs.join('\n')).not.toContain(POLICY_RAW.slice(0, 40));
    const shown = item(SETTING_REFUSED_CODE);
    expect(shown).toMatchObject({ active: 1 });
    expect(JSON.parse(String(shown?.evidence))).toMatchObject({
      metrics: { count: 1 },
      ids: { ops_policy: 'invalid', ops_policy_revision: revision },
    });

    row = () => Promise.resolve(policyRow(POLICY_RAW));
    await tick(6 * HALF_HOUR);
    expect(item(SETTING_REFUSED_CODE)).toMatchObject({ active: 0 });
  });

  it('starts a new instance with the last policy it accepted while the row is refused or cannot be read', async () => {
    const store = homeStore();
    // A new instance on every tick, one each half hour: a missing policy opens its item at the second.
    let ticks = 0;
    const start = async (row: Row) => {
      const DB = database({ ops_policy: row });
      await home(store, undefined, undefined, { DB }).tick(NOW + ticks++ * HALF_HOUR);
      return store.database.prepare('SELECT active FROM ops_items WHERE code = ?').get(POLICY_INVALID_CODE);
    };
    const refused: Row = () => Promise.resolve(policyRow(`${POLICY_RAW} `));
    expect(await start(refused)).toBeUndefined();
    expect(await start(refused)).toEqual({ active: 1 });
    expect(store.kv.has(ACCEPTED_POLICY_KEY)).toBe(false);
    const kept = { body: POLICY_RAW, revision: 'a'.repeat(40) };
    expect(await start(() => Promise.resolve(policyRow(POLICY_RAW)))).toEqual({ active: 0 });
    expect(store.kv.get(ACCEPTED_POLICY_KEY)).toMatchObject(kept);
    const unread = () => Promise.reject(new Error('synthetic outage'));
    expect(await start(unread)).toEqual({ active: 0 });
    expect(await start(refused)).toEqual({ active: 0 });
    expect(store.kv.get(ACCEPTED_POLICY_KEY)).toMatchObject(kept);
    store.kv.set(ACCEPTED_POLICY_KEY, { ...kept, body: `${POLICY_RAW} ` });
    expect(await start(unread)).toEqual({ active: 1 });
  });
});

describe("the pushed cards of the private apps' errors", () => {
  const card = {
    source: 'demo-one',
    code: 'synthetic_stuck',
    name: '演示错误',
    loss: 'now',
    loss_text: '看不到新的演示',
    repair: 'claude',
    wait_minutes: 30,
  };
  const good = JSON.stringify({ cards: [card], version: 1 });

  it('are kept by HomeState over a version it refuses, which is an item', async () => {
    const store = homeStore();
    const rows: Record<string, Row> = {
      ops_policy: () => Promise.resolve(policyRow(POLICY_RAW)),
      private_signals: () => Promise.resolve(policyRow(good)),
    };
    const bindings = { DB: database(rows), PRIVATE_CATALOG: JSON.stringify(registration) };
    let ticks = 0;
    const refused = async () => {
      await home(store, undefined, undefined, bindings).tick(NOW + ticks++ * HALF_HOUR);
      const item = store.database
        .prepare('SELECT active, evidence FROM ops_items WHERE code = ?')
        .get(SETTING_REFUSED_CODE);
      return item && { active: item.active, evidence: JSON.parse(String(item.evidence)) as unknown };
    };
    expect(await refused()).toBeUndefined();
    expect(store.kv.get(ACCEPTED_SIGNALS_KEY)).toMatchObject({ body: good });
    const revision = 'c'.repeat(40);
    // A card of an app that is not registered.
    rows.private_signals = () => Promise.resolve({ ...policyRow(good.replace('demo-one', 'nobody')), revision });
    expect(await refused()).toBeUndefined();
    expect(await refused()).toMatchObject({
      active: 1,
      evidence: { metrics: { count: 1 }, ids: { private_signals: 'invalid', private_signals_revision: revision } },
    });
    expect(store.kv.get(ACCEPTED_SIGNALS_KEY)).toMatchObject({ body: good });
    // A refused policy beside it is the same item's second.
    rows.ops_policy = () => Promise.resolve({ ...policyRow(`${POLICY_RAW} `), revision });
    expect(await refused()).toMatchObject({
      active: 1,
      evidence: { metrics: { count: 2 }, ids: { private_signals: 'invalid', ops_policy: 'invalid' } },
    });
  });

  it('reach a page with the registry, and leave it as it is until they can be read', async () => {
    const { registry } = homeCatalog(JSON.stringify(registration));
    const rows: Record<string, Row> = { private_signals: () => Promise.reject(new Error('synthetic outage')) };
    const db = database(rows) as unknown as D1Database;
    expect(await pageRegistry(db, registry)).toBe(registry);
    rows.private_signals = () => Promise.resolve(policyRow(good));
    const joined = await pageRegistry(db, registry);
    expect(cardOf(joined.signals, 'demo-one', 'synthetic_stuck')).toEqual(card);
    // One object while the text stands, so its body is serialized once.
    expect(await pageRegistry(db, registry)).toBe(joined);
  });
});
