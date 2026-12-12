/**
 * The console's ops-v1 status in Node (src/ops-status.ts): the exact answer for each fact, read back strictly with the
 * contract's rules as Home reads it, and the Access readiness the status takes from the owner surface's own verifier
 * (src/http.ts), which needs no network. The workerd suite (test/runtime/ops.test.ts) calls the real entrypoint through
 * a service binding. Synthetic facts only.
 */
import { OpsStatusSchema } from '@ziyixi/proto/ops/v1/ops_pb';
import type * as wire from '@ziyixi/proto/ops/v1/ops_wire';
import { fromWire } from '@ziyixi/proto/wire-json';
import { describe, expect, it } from 'vitest';
import {
  deployedAccess,
  READY_ONLY_AS_DEPLOYED,
  readiness,
  refusedHosts,
} from '../../../tools/worker-test/owner-surface.mts';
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
    for (const host of refusedHosts('news.example.test')) expect(consoleUrl(host), String(host)).toBeNull();
  });
});

describe('Access readiness', () => {
  const deployed: Env = {
    ASSETS: {} as Fetcher,
    NEWSLETTER_ORIGIN: 'https://runtime.example.test',
    ...deployedAccess('news.example.test'),
  };

  it('holds only with the deployed policy, and asks nothing of the network', async () => {
    expect(await readiness(ownerAuthConfigured, deployed)).toEqual(READY_ONLY_AS_DEPLOYED);
  });
});
