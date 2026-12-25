/**
 * The ops-v1 status in Node (src/ops-status.ts): the exact answer for each fact, read back strictly with the contract's
 * rules as Home reads it. Synthetic facts only.
 */
import { copyFacts } from '@ziyixi/backup-copy';
import { OpsStatusSchema } from '@ziyixi/proto/ops/v1/ops_pb';
import { fromWire } from '@ziyixi/proto/wire-json';
import { describe, expect, it } from 'vitest';
import { appStatus, type AppFacts } from '../src/ops-status.ts';

const HOUR = 3_600_000;
const DAY = 24 * HOUR;
const NOW = Date.parse('2026-11-28T12:00:00Z');

/** The answer of a working store that received an export a minute ago and binds no backup, but for `facts`. */
function status(facts: Partial<AppFacts> = {}): ReturnType<typeof appStatus> {
  const working = {
    ingest: true,
    receivedAt: NOW - 60_000,
    requests: 1200,
    failed: 3,
    archivedDays: 40,
    lateDays: 0,
    archiveFailure: null,
  };
  const copy = copyFacts({} as never);
  const idle = { restoring: false, unrestored: null, backup: null, verify: null, copy };
  const answer = appStatus({ ...working, ...idle, ...facts }, NOW);
  expect(() => fromWire(OpsStatusSchema, answer as never, { strict: true })).not.toThrow();
  return answer;
}
const codes = (facts: Partial<AppFacts>) => status(facts).signals.map(({ code, severity }) => [code, severity]);

describe('the ops-v1 status', () => {
  it('reports a working store with its counters and nothing else', () => {
    expect(status()).toMatchObject({
      app: 'traces',
      health: 'ok',
      modes: { maintenance: false },
      signals: [],
      counters: { requests_24h: 1200, failed_requests_24h: 3, archived_days: 40 },
      last_backup_at: null,
      ui_url: null,
      capabilities: [],
    });
  });

  it('says when no export can arrive, or none does any more', () => {
    expect(codes({ ingest: false })).toEqual([['ingest_not_configured', 'critical']]);
    expect(codes({ receivedAt: null })).toEqual([]);
    expect(codes({ receivedAt: NOW - 2 * HOUR })).toEqual([]);
    expect(codes({ receivedAt: NOW - 4 * HOUR })).toEqual([['ingest_silent', 'critical']]);
  });

  it('reports a late archive, a restore, the backup and its copy, what is missing now first', () => {
    expect(codes({ lateDays: 1 })).toEqual([]);
    const backup = { status: 'failed' as const, last_backup_at: NOW - 4 * DAY, last_key: 'backups/x/', since: 0 };
    const copy = { status: 'ok' as const, copied_at: NOW - DAY, backup_at: NOW - 4 * DAY, code: null, since: 0 };
    expect(codes({ lateDays: 2, restoring: true, backup, copy })).toEqual([
      ['maintenance_mode', 'critical'],
      ['archive_late', 'warning'],
      ['backup_failed', 'warning'],
      ['backup_stale', 'warning'],
      ['second_copy_stale', 'warning'],
    ]);
    expect(status({ lateDays: 2, archiveFailure: 'archive_storage_error' }).signals[0]?.metrics).toEqual({
      days: 2,
      cause_archive_storage_error: 1,
    });
    expect(status({ restoring: true })).toMatchObject({ health: 'down', modes: { maintenance: true } });
  });
});
