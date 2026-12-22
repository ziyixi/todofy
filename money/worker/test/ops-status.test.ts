/**
 * The ops-v1 status in Node (src/ops-status.ts): the exact answer for each fact, read back strictly with the contract's
 * rules as Home reads it, and the Access readiness it takes from the owner surface's own verifier (src/auth.ts), which
 * needs no network. Synthetic facts only.
 */
import { OpsStatusSchema } from '@ziyixi/proto/ops/v1/ops_pb';
import type * as wire from '@ziyixi/proto/ops/v1/ops_wire';
import { fromWire } from '@ziyixi/proto/wire-json';
import { describe, expect, it } from 'vitest';
import { deployedAccess, READY_ONLY_AS_DEPLOYED, readiness } from '../../../tools/worker-test/owner-surface.mts';
import { ownerAuthConfigured } from '../src/auth.ts';
import type { Env } from '../src/env.ts';
import { appStatus, type AppFacts } from '../src/ops-status.ts';

const NOW = Date.parse('2026-11-28T12:00:00Z');

/** A ready app whose deployment binds no backup. */
const READY: AppFacts = {
  access: true,
  feedTime: null,
  host: null,
  restoring: false,
  backup: null,
  copy: { status: 'not_configured', copied_at: null, backup_at: null, code: null, since: null },
};

/** The status read back strictly, as Home reads it. */
function status(facts: Partial<AppFacts> = {}): wire.OpsStatus {
  const answer = appStatus({ ...READY, ...facts }, NOW);
  fromWire(OpsStatusSchema, answer as never, { strict: true });
  return answer;
}

describe('the ops-v1 status', () => {
  it('reports a ready app: healthy, no counters, no guard, no capabilities and no backup', () => {
    expect(status({ host: 'money.example.test' })).toEqual({
      version: 'ops-v1',
      app: 'money',
      generated_at: '2026-11-28T12:00:00Z',
      health: 'ok',
      modes: { maintenance: false },
      guard: { level: 'normal', reason: null, until: null, set_at: null, deferred: [] },
      signals: [],
      counters: {},
      last_backup_at: null,
      ui_url: 'https://money.example.test/',
      capabilities: [],
    });
  });

  it('raises access_not_configured until owner requests can be verified', () => {
    expect(status({ access: false })).toMatchObject({
      health: 'degraded',
      signals: [{ code: 'access_not_configured', severity: 'critical' }],
      ui_url: null,
    });
  });

  it('raises ledger_stale when a hand-over that worked is two days late', () => {
    const hours = (count: number) => NOW - count * 3_600_000;
    expect(status({ feedTime: hours(26) })).toMatchObject({ health: 'ok', signals: [] });
    expect(status({ feedTime: hours(51) })).toMatchObject({
      health: 'degraded',
      signals: [{ code: 'ledger_stale', severity: 'warning' }],
    });
  });

  it('reports the backup, its copy and an unfinished restore, critical first', () => {
    const day = 86_400_000;
    const backup = { status: 'ok' as const, last_backup_at: NOW - day, last_key: 'backups/x/', since: NOW - 9 * day };
    const copy = {
      status: 'ok' as const,
      copied_at: NOW - day,
      backup_at: NOW - day,
      code: null,
      since: NOW - 9 * day,
    };
    expect(status({ backup, copy })).toMatchObject({
      health: 'ok',
      signals: [],
      counters: { backup_age_seconds: 86_400, second_copy_at_ms: NOW - day },
      last_backup_at: '2026-11-27T12:00:00.000Z',
    });
    const late = status({
      restoring: true,
      feedTime: NOW - 3 * day,
      backup: { ...backup, status: 'failed', last_backup_at: NOW - 4 * day },
      copy: { ...copy, backup_at: NOW - 4 * day },
    });
    expect(late.modes).toMatchObject({ maintenance: true });
    expect(late.signals.map(({ code }) => code)).toEqual([
      'backup_stale',
      'maintenance_mode',
      'backup_failed',
      'ledger_stale',
      'second_copy_stale',
    ]);
  });
});

describe('Access readiness', () => {
  const deployed: Env = {
    ...deployedAccess('money.example.test'),
    MONEY: undefined as unknown as Env['MONEY'],
    ASSETS: undefined as unknown as Env['ASSETS'],
  };

  it('holds only with the deployed policy, and asks nothing of the network', async () => {
    expect(await readiness(ownerAuthConfigured, deployed)).toEqual(READY_ONLY_AS_DEPLOYED);
  });
});
