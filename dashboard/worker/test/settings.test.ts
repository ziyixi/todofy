/** The policy the Settings workflow pushes (src/settings.ts), as HomeState takes it: a synthetic policy and database. */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { POLICY_INVALID_CODE } from '../src/ops-policy.ts';
import { SETTINGS_SELECT, SETTINGS_TTL_MS } from '../src/settings.ts';
import { closeStores, homeStore } from './backup-fixture.ts';
import { home } from './home-fixture.ts';
import { NOW } from './items-fixture.ts';
import { POLICY_RAW } from './ops-policy-fixture.ts';

let logs: string[];

beforeEach(() => {
  logs = [];
  vi.stubGlobal('fetch', () =>
    Promise.resolve(new Response('<!doctype html>', { status: 200, headers: { 'content-type': 'text/html' } })),
  );
  vi.spyOn(console, 'log').mockImplementation((line: unknown) => {
    logs.push(String(line));
  });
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
    let row: () => Promise<string | null> = () => Promise.resolve(null);
    const DB = {
      prepare: (sql: string) => ({ bind: (name: string) => ({ first: () => (asked.push([sql, name]), row()) }) }),
    };
    const store = homeStore();
    const state = home(store, undefined, undefined, { DB });
    const active = () =>
      store.database
        .prepare('SELECT active FROM ops_items WHERE app = ? AND code = ?')
        .get('dashboard', POLICY_INVALID_CODE);
    const tick = async (after: number) => {
      vi.setSystemTime(NOW + after);
      await state.tick(NOW + after);
    };
    await tick(0);
    expect(active()).toEqual({ active: 1 });
    expect(asked).toEqual([[SETTINGS_SELECT, 'ops_policy']]);

    row = () => Promise.resolve(POLICY_RAW);
    await tick(SETTINGS_TTL_MS - 1);
    expect(asked).toHaveLength(1);
    await tick(30 * 60_000);
    expect(active()).toEqual({ active: 0 });

    row = () => Promise.resolve(`${POLICY_RAW} `);
    await tick(60 * 60_000);
    row = () => Promise.reject(new Error('synthetic outage'));
    await tick(90 * 60_000);
    row = () => Promise.resolve(null);
    await tick(120 * 60_000);
    expect(active()).toEqual({ active: 0 });
    expect(logs.filter((line) => line.includes('"ops_policy"'))).toEqual([
      JSON.stringify({ event: 'ops_policy', outcome: 'OPS_POLICY_ROW_REFUSED' }),
    ]);
    expect(logs.join('\n')).not.toContain(POLICY_RAW.slice(0, 40));
  });

  it('prefers the pushed policy to the release, and the release to a refused row', async () => {
    const active = async (row: string, release: string) => {
      const store = homeStore();
      const DB = { prepare: () => ({ bind: () => ({ first: () => Promise.resolve(row) }) }) };
      await home(store, undefined, release, { DB }).tick(NOW);
      return (
        store.database.prepare('SELECT active FROM ops_items WHERE code = ?').get(POLICY_INVALID_CODE) !== undefined
      );
    };
    expect(await active(POLICY_RAW, `${POLICY_RAW} `)).toBe(false);
    expect(await active(`${POLICY_RAW} `, POLICY_RAW)).toBe(false);
    expect(await active(`${POLICY_RAW} `, `${POLICY_RAW} `)).toBe(true);
  });
});
