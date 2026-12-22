/** The policy the Settings workflow pushes (src/settings.ts), as HomeState takes it: a synthetic policy and database. */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { POLICY_INVALID_CODE } from '../src/ops-policy.ts';
import { ACCEPTED_POLICY_KEY, SETTING_REFUSED_CODE, SETTINGS_TTL_MS } from '../src/settings.ts';
import { closeStores, homeStore } from './backup-fixture.ts';
import { home, policyRow } from './home-fixture.ts';
import { NOW } from './items-fixture.ts';
import { POLICY_RAW } from './ops-policy-fixture.ts';

type Row = () => Promise<ReturnType<typeof policyRow> | null>;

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
    const DB = {
      prepare: () => ({ bind: (name: string) => ({ first: () => (asked.push(name), row()) }) }),
    };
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
    expect(asked).toEqual(['ops_policy']);

    row = () => Promise.resolve(policyRow(POLICY_RAW));
    await tick(SETTINGS_TTL_MS - 1);
    expect(asked).toHaveLength(1);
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
      const DB = { prepare: () => ({ bind: () => ({ first: row }) }) };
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
