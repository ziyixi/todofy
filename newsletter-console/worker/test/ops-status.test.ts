/**
 * The console's ops-v1 status in Node (src/ops-status.ts): the exact answer for each fact, read back strictly with the
 * contract's rules as Home reads it, and the Access readiness the status takes from the owner surface's own verifier
 * (src/http.ts), which needs no network. The workerd suite (test/runtime/ops.test.ts) calls the real entrypoint through
 * a service binding. Synthetic facts only.
 */
import { OpsStatusSchema } from '@ziyixi/proto/ops/v1/ops_pb';
import type * as wire from '@ziyixi/proto/ops/v1/ops_wire';
import { fromWire } from '@ziyixi/proto/wire-json';
import { describe, expect, it, vi } from 'vitest';
import type { Env } from '../src/env.ts';
import { ownerAuthConfigured } from '../src/http.ts';
import { consoleStatus, consoleUrl, type ConsoleFacts } from '../src/ops-status.ts';

const NOW = Date.parse('2026-11-28T12:00:00Z');
const READY: ConsoleFacts = { access: true, upstream: true, ui: true, uiUrl: 'https://news.example.test/' };

/** The status read back strictly, as Home reads it. */
function status(facts: ConsoleFacts): wire.OpsStatus {
  const answer = consoleStatus(facts, NOW);
  fromWire(OpsStatusSchema, answer as never, { strict: true });
  return answer;
}

describe('the ops-v1 status', () => {
  it('reports a ready console: healthy, no counters, no guard, no capabilities and no backup', () => {
    expect(status(READY)).toEqual({
      version: 'ops-v1',
      app: 'newsletter-console',
      generated_at: '2026-11-28T12:00:00.000Z',
      health: 'ok',
      modes: { maintenance: false },
      guard: { level: 'normal', reason: null, until: null, set_at: null, deferred: [] },
      signals: [],
      counters: {},
      last_backup_at: null,
      ui_url: 'https://news.example.test/',
      capabilities: [],
    });
  });

  it('raises a critical signal for each thing that stops the owner pages, in code order', () => {
    const codes = (facts: Partial<ConsoleFacts>) =>
      status({ ...READY, ...facts }).signals.map((signal) => [signal.code, signal.severity]);
    expect(codes({ access: false })).toEqual([['access_not_configured', 'critical']]);
    expect(codes({ upstream: false })).toEqual([['upstream_not_configured', 'critical']]);
    expect(codes({ ui: false })).toEqual([['ui_unavailable', 'critical']]);
    const none = status({ access: false, upstream: false, ui: false, uiUrl: null });
    expect(none).toMatchObject({ health: 'degraded', counters: {}, ui_url: null });
    expect(none.signals.map((signal) => signal.code)).toEqual([
      'access_not_configured',
      'ui_unavailable',
      'upstream_not_configured',
    ]);
  });

  it('names its UI only from a plain host name', () => {
    expect(consoleUrl('news.example.test')).toBe('https://news.example.test/');
    for (const host of [
      undefined,
      '',
      'News.example.test',
      'news.example.test:8443',
      'news.example.test/x',
      'localhost',
    ]) {
      expect(consoleUrl(host), String(host)).toBeNull();
    }
  });
});

describe('Access readiness', () => {
  const env = (change: Partial<Env> = {}): Env => ({
    ASSETS: {} as Fetcher,
    PUBLIC_HOST: 'news.example.test',
    NEWSLETTER_ORIGIN: 'https://runtime.example.test',
    ACCESS_ISSUER: 'https://synthetic.cloudflareaccess.com',
    ACCESS_AUDIENCE: 'a'.repeat(64),
    ACCESS_OWNER: 'owner@example.com',
    ...change,
  });

  it('is ready with the deployed policy, and asks nothing of the network', async () => {
    const fetch = vi.fn(() => Promise.reject(new Error('no network in this test')));
    vi.stubGlobal('fetch', fetch);
    expect(await ownerAuthConfigured(env())).toBe(true);
    expect(fetch).not.toHaveBeenCalled();
  });

  it('is not ready without the audience or the owner, or with a dev bypass outside loopback', async () => {
    const without = (name: keyof Env): Env =>
      Object.fromEntries(Object.entries(env()).filter(([key]) => key !== name)) as unknown as Env;
    expect(await ownerAuthConfigured(without('ACCESS_AUDIENCE'))).toBe(false);
    expect(await ownerAuthConfigured(without('ACCESS_OWNER'))).toBe(false);
    expect(await ownerAuthConfigured(env({ ACCESS_ISSUER: 'not a url' }))).toBe(false);
    expect(await ownerAuthConfigured(env({ DEV_AUTH_BYPASS: 'true' }))).toBe(false);
  });
});
