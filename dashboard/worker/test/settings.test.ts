/** The settings the Settings workflow pushes (src/settings.ts), as HomeState takes them: synthetic values and database. */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { POLICY_INVALID_CODE } from '../src/ops-policy.ts';
import { homeCatalog } from '../src/private-catalog.ts';
import {
  ACCEPTED_POLICY_KEY,
  ACCEPTED_SIGNALS_KEY,
  ACCEPTED_SPLITS_KEY,
  pageRegistry,
  SETTING_REFUSED_CODE,
  SETTINGS_TTL_MS,
} from '../src/settings.ts';
import { cardOf } from '../src/signal-cards.ts';
import { closeStores, homeStore } from './backup-fixture.ts';
import { home, policyRow } from './home-fixture.ts';
import { NOW } from './items-fixture.ts';
import registration from './fixtures/private-catalog.json';
import { at, edited, POLICY_RAW } from './ops-policy-fixture.ts';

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
    await tick(0);
    expect(item(POLICY_INVALID_CODE)).toMatchObject({ active: 1 });
    expect(asked).toEqual(['ops_policy', 'fix_splits', 'private_signals']);

    row = () => Promise.resolve(policyRow(POLICY_RAW));
    await tick(SETTINGS_TTL_MS - 1);
    expect(asked).toHaveLength(3);
    await tick(30 * 60_000);
    expect(item(POLICY_INVALID_CODE)).toMatchObject({ active: 0 });
    expect(item(SETTING_REFUSED_CODE)).toBeUndefined();

    const revision = 'b'.repeat(40);
    const refused = { event: 'setting_refused', setting: 'ops_policy', reason: 'invalid', revision };
    row = () => Promise.resolve({ ...policyRow(`${POLICY_RAW} `), revision });
    await tick(60 * 60_000);
    row = () => Promise.reject(new Error('synthetic outage'));
    await tick(90 * 60_000);
    row = () => Promise.resolve(null);
    await tick(120 * 60_000);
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
    await tick(150 * 60_000);
    expect(item(SETTING_REFUSED_CODE)).toMatchObject({ active: 0 });
  });

  it('starts a new instance with the last policy it accepted while the row is refused or cannot be read', async () => {
    const store = homeStore();
    const start = async (row: Row, at: number) => {
      const DB = database({ ops_policy: row });
      await home(store, undefined, undefined, { DB }).tick(at);
      return store.database.prepare('SELECT active FROM ops_items WHERE code = ?').get(POLICY_INVALID_CODE);
    };
    const refused: Row = () => Promise.resolve(policyRow(`${POLICY_RAW} `));
    expect(await start(refused, NOW)).toEqual({ active: 1 });
    expect(store.kv.has(ACCEPTED_POLICY_KEY)).toBe(false);
    const kept = { body: POLICY_RAW, revision: 'a'.repeat(40) };
    expect(await start(() => Promise.resolve(policyRow(POLICY_RAW)), NOW + 30 * 60_000)).toEqual({ active: 0 });
    expect(store.kv.get(ACCEPTED_POLICY_KEY)).toMatchObject(kept);
    const unread = () => Promise.reject(new Error('synthetic outage'));
    expect(await start(unread, NOW + 60 * 60_000)).toEqual({ active: 0 });
    expect(await start(refused, NOW + 90 * 60_000)).toEqual({ active: 0 });
    expect(store.kv.get(ACCEPTED_POLICY_KEY)).toMatchObject(kept);
    store.kv.set(ACCEPTED_POLICY_KEY, { ...kept, body: `${POLICY_RAW} ` });
    expect(await start(unread, NOW + 120 * 60_000)).toEqual({ active: 1 });
  });
});

describe("the pushed splits of the private apps' directories", () => {
  it("are the paths Home serves for a private entry's item, from the first call after they are written", async () => {
    const store = homeStore();
    const roots = [{ entry: 'demo-one', root: 'private/demo' }];
    const policy = await edited((value) => {
      at(value, 'policy', 'home_only').guarded_paths = ['private/demo/deploy/**'];
    });
    const rows: Record<string, Row> = { ops_policy: () => Promise.resolve(policyRow(policy)) };
    const bindings = { DB: database(rows), PRIVATE_CATALOG: JSON.stringify({ ...registration, fix_roots: roots }) };
    const state = home(store, undefined, undefined, bindings);
    await state.tick(NOW);
    const item = store.database.prepare('SELECT number FROM ops_items WHERE app = ?').get('demo-one');
    const paths = async (now: number) => {
      vi.useFakeTimers({ toFake: ['Date'], now });
      const answer = await state.opsCall('agent', 'readItem', { item_id: `M-${String(item?.number)}` }, now);
      return (JSON.parse(answer) as { agent: { fix_scope: { paths: string[] } } }).agent.fix_scope.paths;
    };
    expect(await paths(Date.now())).toEqual([]);
    rows.fix_splits = () =>
      Promise.resolve(policyRow('{"splits":{"private/demo":["README.md","deploy/job.py","web"]},"version":1}'));
    // One a guarded path of the policy in force touches is left out.
    expect(await paths(Date.now() + SETTINGS_TTL_MS)).toEqual(['private/demo/README.md', 'private/demo/web']);
  });

  it('are kept over a version Home refuses, which is an item beside a refused policy or alone', async () => {
    const revision = 'c'.repeat(40);
    const good = '{"splits":{"private/demo":["web"]},"version":1}';
    const store = homeStore();
    const rows: Record<string, Row> = {
      ops_policy: () => Promise.resolve(policyRow(POLICY_RAW)),
      fix_splits: () => Promise.resolve(policyRow(good)),
    };
    const start = async (at: number) => {
      await home(store, undefined, undefined, { DB: database(rows) }).tick(at);
      const item = store.database
        .prepare('SELECT active, evidence FROM ops_items WHERE app = ? AND code = ?')
        .get('dashboard', SETTING_REFUSED_CODE);
      return item && { active: item.active, evidence: JSON.parse(String(item.evidence)) as unknown };
    };
    expect(await start(NOW)).toBeUndefined();
    expect(store.kv.get(ACCEPTED_SPLITS_KEY)).toMatchObject({ body: good });
    rows.fix_splits = () => Promise.resolve({ ...policyRow(good.replace('web', '../web')), revision });
    expect(await start(NOW + 30 * 60_000)).toMatchObject({
      active: 1,
      evidence: { metrics: { count: 1 }, ids: { fix_splits: 'invalid', fix_splits_revision: revision } },
    });
    expect(store.kv.get(ACCEPTED_SPLITS_KEY)).toMatchObject({ body: good });
    rows.ops_policy = () => Promise.resolve({ ...policyRow(`${POLICY_RAW} `), revision });
    expect(await start(NOW + 60 * 60_000)).toMatchObject({
      active: 1,
      evidence: { metrics: { count: 2 }, ids: { fix_splits: 'invalid', ops_policy: 'invalid' } },
    });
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
    const refused = async (at: number) => {
      await home(store, undefined, undefined, bindings).tick(at);
      return store.database.prepare('SELECT active FROM ops_items WHERE code = ?').get(SETTING_REFUSED_CODE);
    };
    expect(await refused(NOW)).toBeUndefined();
    rows.private_signals = () => Promise.resolve(policyRow(good.replace('demo-one', 'nobody')));
    expect(await refused(NOW + 30 * 60_000)).toEqual({ active: 1 });
    expect(store.kv.get(ACCEPTED_SIGNALS_KEY)).toMatchObject({ body: good });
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
