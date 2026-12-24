/**
 * The ops-v1 status in Node (src/ops-status.ts), read back strictly with the contract's rules as Home reads it.
 * Synthetic facts only.
 */
import { OpsStatusSchema } from '@ziyixi/proto/ops/v1/ops_pb';
import { fromWire } from '@ziyixi/proto/wire-json';
import { describe, expect, it } from 'vitest';
import { appStatus, type AppFacts } from '../src/ops-status.ts';

const NOW = Date.parse('2026-12-22T12:00:00Z');
const HOUR = 3_600_000;
const DAY = 24 * HOUR;
const BACKUP = { status: 'ok' as const, last_backup_at: NOW - HOUR, last_key: 'backups/x/', since: NOW - 9 * DAY };
const COPY = { status: 'ok' as const, copied_at: NOW - HOUR, backup_at: NOW - HOUR, code: null, since: NOW - 9 * DAY };
const READY: AppFacts = {
  accessProblems: [],
  host: 'books.example.test',
  restoring: false,
  unrestored: null,
  books: 4,
  waiting: 0,
  waitedMs: 0,
  backup: BACKUP,
  copy: COPY,
  verify: null,
};

function status(facts: Partial<AppFacts> = {}) {
  const answer = appStatus({ ...READY, ...facts }, NOW);
  fromWire(OpsStatusSchema, answer as never, { strict: true });
  return answer;
}

describe('the ops-v1 status', () => {
  it('reports a ready app with how many books it holds, and nothing about them', () => {
    expect(status()).toMatchObject({
      app: 'books',
      health: 'ok',
      signals: [],
      counters: { books: 4, waiting_books: 0, backup_age_seconds: 3600 },
      ui_url: 'https://books.example.test/',
      capabilities: [],
    });
  });

  it('says so when a book has waited two hours for the converter', () => {
    expect(status({ waiting: 1, waitedMs: HOUR }).signals).toEqual([]);
    expect(status({ waiting: 1, waitedMs: 3 * HOUR })).toMatchObject({
      health: 'degraded',
      signals: [{ code: 'conversion_stuck', severity: 'critical' }],
    });
  });

  it('puts what stops the page first', () => {
    const late = { ...COPY, backup_at: NOW - 4 * DAY };
    const facts = { accessProblems: ['access_audience'], restoring: true, copy: late };
    expect(status(facts).signals.map(({ code }) => code)).toEqual([
      'access_not_configured',
      'maintenance_mode',
      'second_copy_stale',
    ]);
    expect(status(facts)).toMatchObject({ health: 'down', modes: { maintenance: true } });
  });
});
