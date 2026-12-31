/**
 * The ops-v1 status in Node (src/ops-status.ts): the exact answer for each fact, read back strictly with the contract's
 * rules as Home reads it. Synthetic facts only.
 */
import { OpsStatusSchema } from '@ziyixi/proto/ops/v1/ops_pb';
import type * as wire from '@ziyixi/proto/ops/v1/ops_wire';
import { fromWire } from '@ziyixi/proto/wire-json';
import { describe, expect, it } from 'vitest';
import { appStatus, type AppFacts } from '../src/ops-status.ts';

const NOW = Date.parse('2026-11-28T12:00:00Z');

/** A ready app whose deployment binds no backup. */
const READY: AppFacts = {
  accessProblems: [],
  feedTime: null,
  refusal: null,
  staleAccounts: 0,
  oldestStaleDays: 0,
  host: null,
  restoring: false,
  backup: null,
  copy: null,
  verify: null,
  unrestored: null,
};

/** The status read back strictly, as Home reads it. */
function status(facts: Partial<AppFacts> = {}): wire.OpsStatus {
  const answer = appStatus({ ...READY, ...facts }, NOW);
  fromWire(OpsStatusSchema, answer as never, { strict: true });
  return answer;
}

describe('the ops-v1 status', () => {
  it('reports a ready app: healthy, no counters, no capabilities and no backup', () => {
    expect(status({ host: 'money.example.test' })).toEqual({
      version: 'ops-v1',
      app: 'money',
      generated_at: '2026-11-28T12:00:00Z',
      health: 'ok',
      modes: { maintenance: false },
      signals: [],
      counters: {},
      last_backup_at: null,
      ui_url: 'https://money.example.test/',
      capabilities: [],
    });
  });

  it("carries the backup job's record", () => {
    const job = { name: 'jobs/money-backup', late: true, next_run_time: '2026-11-29T06:43:00Z' };
    expect(status({ job }).jobs).toEqual([job]);
  });

  it('raises access_not_configured with the settings that are wrong until owner requests can be verified', () => {
    expect(status({ accessProblems: ['access_audience'] })).toMatchObject({
      health: 'degraded',
      signals: [{ code: 'access_not_configured', metrics: { access_audience: 1 } }],
      ui_url: null,
    });
  });

  it('raises ledger_stale when a hand-over that worked is two days late', () => {
    const hours = (count: number) => NOW - count * 3_600_000;
    expect(status({ feedTime: hours(26) })).toMatchObject({ health: 'ok', signals: [] });
    // The hand-overs come once a day, so each one that did not is a new failure, three hours after it was due.
    const last = (count: number) => status({ feedTime: hours(count) }).signals[0]?.metrics.last_failure_ms;
    expect([last(50.9), last(51), last(74.9), last(75)]).toEqual([hours(26.9), hours(3), hours(26.9), hours(3)]);
    const refusal = { at: hours(1), code: 'spending_differs' } as const;
    expect(status({ feedTime: hours(51), refusal }).signals[0]?.metrics).toEqual({
      cause_spending_differs: 1,
      last_failure_ms: hours(1),
    });
    expect(status({ feedTime: hours(51) })).toMatchObject({
      health: 'degraded',
      signals: [{ code: 'ledger_stale' }],
    });
  });

  it('raises one account_balance_stale signal with count and oldest days only', () => {
    expect(status({ staleAccounts: 0, oldestStaleDays: 0 })).toMatchObject({ health: 'ok', signals: [] });
    expect(status({ staleAccounts: 3, oldestStaleDays: 25 })).toMatchObject({
      health: 'degraded',
      signals: [{ code: 'account_balance_stale', metrics: { stale_accounts: 3, oldest_stale_days: 25 } }],
    });
  });

  it('reports the backup, its copy and an unfinished restore, what is missing now first', () => {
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
    expect(late).toMatchObject({ health: 'down', modes: { maintenance: true } });
    expect(late.signals.map(({ code }) => code)).toEqual([
      'ledger_stale',
      'maintenance_mode',
      'backup_failed',
      'backup_stale',
      'second_copy_stale',
    ]);
  });
});
