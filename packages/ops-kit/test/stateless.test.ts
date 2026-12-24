/** The status of an app without data (src/stateless.ts), checked by the contract's own codec. */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { Health, OpsStatusSchema, type OpsStatus } from '@ziyixi/proto/ops/v1/ops_pb';
import { fromWire } from '@ziyixi/proto/wire-json';
import type * as wire from '@ziyixi/proto/ops/v1/ops_wire';
import { statelessStatus } from '../src/stateless.ts';
import { NOW } from './helpers.ts';

interface Env {
  readonly PUBLIC_HOST?: string;
  readonly login: boolean;
}

const HOST = 'synthetic.example.com';
const CARDS = { a_page_missing: 'now', access_not_configured: 'now' } as const;

const read = (status: wire.OpsStatus): OpsStatus =>
  fromWire(OpsStatusSchema, status as never, { strict: true }).message;

describe('the status of an app without data', () => {
  beforeEach(() => vi.useFakeTimers({ now: NOW }));
  afterEach(() => {
    vi.useRealTimers();
  });

  const status = statelessStatus<Env, typeof CARDS>('synthetic', CARDS, {
    access_not_configured: (env) => Promise.resolve(env.login),
    a_page_missing: () => {
      throw new Error('synthetic');
    },
  });

  it('is healthy while every check passes, and says where the page is', async () => {
    const healthy = statelessStatus<Env, typeof CARDS>('synthetic', CARDS, {
      access_not_configured: (env) => env.login,
    });
    const answer = read(await healthy({ PUBLIC_HOST: HOST, login: true }));
    expect(answer).toMatchObject({
      app: 'synthetic',
      health: Health.OK,
      modes: { maintenance: false },
      uiUrl: `https://${HOST}/`,
      signals: [],
      capabilities: [],
    });
  });

  it('gives a signal for each check that fails or throws, in order of their codes', async () => {
    const answer = read(await status({ login: false }));
    expect(answer.health).toBe(Health.DEGRADED);
    expect(answer.uiUrl).toBeUndefined();
    expect(answer.signals.map(({ code }) => code)).toEqual(['a_page_missing', 'access_not_configured']);
  });

  it('gives what a check names as the metrics of its signal, and nothing when it names nothing', async () => {
    const login = statelessStatus<Env, typeof CARDS>('synthetic', CARDS, {
      access_not_configured: (env) => (env.login ? [] : ['access_issuer', 'access_owner']),
    });
    expect(read(await login({ login: true })).signals).toEqual([]);
    expect(read(await login({ login: false })).signals).toMatchObject([
      { code: 'access_not_configured', metrics: { access_issuer: 1, access_owner: 1 } },
    ]);
  });
});
