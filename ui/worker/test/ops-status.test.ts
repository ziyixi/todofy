/**
 * The ops-v1 status in Node (src/ops-status.ts): the exact answer for each fact, read back strictly with the contract's
 * rules as Home reads it, and the Access readiness it takes from the owner surface's own verifier (src/http.ts), which
 * needs no network. Synthetic facts only.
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
    expect(status({ access: true, uiUrl: 'https://ui.example.test/' })).toEqual({
      version: 'ops-v1',
      app: 'ui',
      generated_at: '2026-11-28T12:00:00.000Z',
      health: 'ok',
      modes: { maintenance: false },
      guard: { level: 'normal', reason: null, until: null, set_at: null, deferred: [] },
      signals: [],
      counters: {},
      last_backup_at: null,
      ui_url: 'https://ui.example.test/',
      capabilities: [],
    });
  });

  it('raises access_not_configured until owner requests can be verified', () => {
    expect(status({ access: false, uiUrl: null })).toMatchObject({
      health: 'degraded',
      signals: [{ code: 'access_not_configured', severity: 'critical' }],
      ui_url: null,
    });
  });

  it('names its page only from a plain host name', () => {
    expect(appUrl('ui.example.test')).toBe('https://ui.example.test/');
    for (const host of refusedHosts('ui.example.test')) expect(appUrl(host), String(host)).toBeNull();
  });
});

describe('Access readiness', () => {
  const deployed: Env = { ASSETS: {} as Fetcher, ...deployedAccess('ui.example.test') };

  it('holds only with the deployed policy, and asks nothing of the network', async () => {
    expect(await readiness(ownerAuthConfigured, deployed)).toEqual(READY_ONLY_AS_DEPLOYED);
  });
});
