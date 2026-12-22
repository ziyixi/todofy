/** What Home learns of a service that refuses a pushed setting (src/refused-settings.ts), over a synthetic binding. */
import { describe, expect, it } from 'vitest';
import type { OpsStatus } from '@ziyixi/proto/ops/v1/ops_wire';
import { OPS_APPS, type Bindings } from '../src/ops-client.ts';
import { pollRefused, withRefusedIds } from '../src/refused-settings.ts';
import { NOW } from './items-fixture.ts';
import modelRouter from './fixtures/model-router-ok.json';

const REVISION = 'b'.repeat(40);
const refused = {
  name: 'settings/budget',
  active: { revision: 'a'.repeat(40) },
  refusal: { version: { revision: REVISION }, reason: 'limit_exceeded' },
};
const signal = { code: 'setting_refused', severity: 'warning', metrics: { count: 1 } } as const;
const refusing = { ...modelRouter, signals: [signal] } as OpsStatus;

/** The statuses of a tick: `refusing` for the named apps, none for the rest. */
const statuses = (...apps: string[]) =>
  Object.fromEntries(OPS_APPS.map((app) => [app, apps.includes(app) ? refusing : null])) as Parameters<
    typeof pollRefused
  >[1];

/** Bindings that count their listSettings calls. */
function bindings(listSettings: () => Promise<unknown>) {
  const asked: string[] = [];
  const ops = (app: string) => ({ listSettings: () => (asked.push(app), listSettings()) });
  return { asked, env: { MODEL_ROUTER: ops('model-router'), TASKS: ops('tasks'), LINKS: {} } as unknown as Bindings };
}

describe('the settings another service refuses', () => {
  it('asks a service only while its signal stands, and forgets the answer after', async () => {
    const { env, asked } = bindings(() => Promise.resolve({ settings: [refused, { name: 'settings/other' }] }));
    expect(await pollRefused(env, statuses(), {}, NOW)).toEqual({});
    expect(asked).toEqual([]);
    const read = await pollRefused(env, statuses('model-router'), {}, NOW);
    const ids = { budget: 'limit_exceeded', budget_revision: REVISION };
    expect(read).toEqual({ 'model-router': { read_at: NOW, ids } });
    const condition = { source: 'model-router', ...signal };
    const other = { source: 'tasks', ...signal, code: 'backup_stale' };
    expect(withRefusedIds([condition, other], read)).toEqual([{ ...condition, ids }, other]);
    expect(await pollRefused(env, statuses(), read, NOW + 1)).toEqual({});
  });

  it('asks one service a tick, the one asked longest ago', async () => {
    const { env, asked } = bindings(() => Promise.resolve({ settings: [refused] }));
    const both = statuses('model-router', 'tasks');
    const first = await pollRefused(env, both, {}, NOW);
    const second = await pollRefused(env, both, first, NOW + 1);
    expect(Object.keys(second).sort()).toEqual(['model-router', 'tasks']);
    await pollRefused(env, both, second, NOW + 2);
    expect(asked).toHaveLength(3);
    expect(asked[0]).toBe(asked[2]);
    expect(asked[1]).not.toBe(asked[0]);
  });

  it('keeps the last answer when a call fails, and names nothing without one', async () => {
    const failing = bindings(() => Promise.reject(new Error('synthetic outage')));
    const ids = { budget: 'invalid' };
    expect(
      await pollRefused(failing.env, statuses('model-router'), { 'model-router': { read_at: 1, ids } }, NOW),
    ).toEqual({ 'model-router': { read_at: NOW, ids } });
    // A release without the method.
    expect(await pollRefused(failing.env, statuses('links'), {}, NOW)).toEqual({ links: { read_at: NOW, ids: {} } });
  });
});
