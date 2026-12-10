/**
 * The ops-v1 status in Node (src/ops-status.ts): the exact answer for each fact, read back strictly with the contract's
 * rules as Home reads it, and the Access readiness it takes from the owner surface's own verifier (src/http.ts), which
 * needs no network. Synthetic facts only.
 */
import { OpsStatusSchema } from '@ziyixi/proto/ops/v1/ops_pb';
import type * as wire from '@ziyixi/proto/ops/v1/ops_wire';
import { fromWire } from '@ziyixi/proto/wire-json';
import { describe, expect, it, vi } from 'vitest';
import type { Env } from '../src/env.ts';
import { ownerAuthConfigured } from '../src/http.ts';
import { appStatus, appUrl, type AppFacts } from '../src/ops-status.ts';

const NOW = Date.parse('2026-11-28T12:00:00Z');

/** The status read back strictly, as Home reads it. */
function status(facts: AppFacts): wire.OpsStatus {
  const answer = appStatus(facts, NOW);
  fromWire(OpsStatusSchema, answer as never, { strict: true });
  return answer;
}

describe('the ops-v1 status', () => {
  it('reports a ready app: healthy, no counters, no guard, no capabilities and no backup', () => {
    expect(status({ access: true, uiUrl: 'https://demo.example.test/' })).toEqual({
      version: 'ops-v1', app: 'demo', generated_at: '2026-11-28T12:00:00.000Z', health: 'ok',
      modes: { maintenance: false }, guard: { level: 'normal', reason: null, until: null, set_at: null, deferred: [] },
      signals: [], counters: {}, last_backup_at: null, ui_url: 'https://demo.example.test/', capabilities: [],
    });
  });

  it('raises access_not_configured until owner requests can be verified', () => {
    expect(status({ access: false, uiUrl: null })).toMatchObject({
      health: 'degraded', signals: [{ code: 'access_not_configured', severity: 'critical' }], ui_url: null,
    });
  });

  it('names its page only from a plain host name', () => {
    expect(appUrl('demo.example.test')).toBe('https://demo.example.test/');
    for (const host of [undefined, '', 'App.example.test', 'app.example.test:8443', 'app.example.test/x', 'localhost']) {
      expect(appUrl(host), String(host)).toBeNull();
    }
  });
});

describe('Access readiness', () => {
  const env = (change: Partial<Env> = {}): Env => ({
    PUBLIC_HOST: 'demo.example.test', ACCESS_ISSUER: 'https://synthetic.cloudflareaccess.com',
    ACCESS_AUDIENCE: 'a'.repeat(64), ACCESS_OWNER: 'owner@example.com', ...change,
  });

  it('is ready with the deployed policy, and asks nothing of the network', async () => {
    const fetch = vi.fn(() => Promise.reject(new Error('no network in this test')));
    vi.stubGlobal('fetch', fetch);
    expect(await ownerAuthConfigured(env())).toBe(true);
    expect(fetch).not.toHaveBeenCalled();
  });

  it('is not ready without the audience or the owner, or with a dev bypass outside loopback', async () => {
    const without = (name: keyof Env): Env => Object.fromEntries(Object.entries(env()).filter(([key]) => key !== name)) as unknown as Env;
    expect(await ownerAuthConfigured(without('ACCESS_AUDIENCE'))).toBe(false);
    expect(await ownerAuthConfigured(without('ACCESS_OWNER'))).toBe(false);
    expect(await ownerAuthConfigured(env({ ACCESS_ISSUER: 'not a url' }))).toBe(false);
    expect(await ownerAuthConfigured(env({ DEV_AUTH_BYPASS: 'true' }))).toBe(false);
  });
});
