/** The host adapter of a job-backed operation (src/jobs.ts), alone and in a ledger on real SQLite. */
import { describe, expect, it } from 'vitest';
import {
  backupNowFactsRefusal,
  backupVerifyFactsRefusal,
  DAY_MS,
  HOUR_MS,
  jobOpHost,
  OpLedger,
  parseRunOpInput,
  RECENT_BACKUP_MS,
  type BackupNowFacts,
  type JobHost,
} from '../src/index.ts';
import { database, input, iso, NOW, valid } from './helpers.ts';

/** A store that holds records and whose last backup is two days old, nothing running. */
const READY: BackupNowFacts = { configured: true, empty: false, active: false, lastComplete: NOW - 2 * DAY_MS };
const NO_ARGUMENTS = { target: undefined, until: undefined };

describe('backupNowFactsRefusal', () => {
  const twice = backupNowFactsRefusal(2);

  it('names the bucket before the store, and both before the daily cap and a job, after a bad argument', () => {
    const nothing = { ...READY, configured: false, empty: true, active: true };
    expect(twice({ target: 'synthetic', until: undefined }, nothing, 5, NOW)).toBe('invalid_argument');
    expect(twice(NO_ARGUMENTS, nothing, 5, NOW)).toBe('backup_unconfigured');
    expect(twice(NO_ARGUMENTS, { ...nothing, configured: true }, 5, NOW)).toBe('store_empty');
  });

  it("holds the operation's own daily cap, then a job in hand, then a backup that is still recent", () => {
    expect(twice(NO_ARGUMENTS, { ...READY, active: true }, 2, NOW)).toBe('daily_cap');
    expect(twice(NO_ARGUMENTS, { ...READY, active: true }, 1, NOW)).toBe('busy');
    expect(twice(NO_ARGUMENTS, { ...READY, lastComplete: NOW - RECENT_BACKUP_MS + HOUR_MS }, 1, NOW)).toBe(
      'recent_backup',
    );
    expect(twice(NO_ARGUMENTS, READY, 1, NOW)).toBeNull();
    expect(twice(NO_ARGUMENTS, { ...READY, lastComplete: null }, 0, NOW)).toBeNull();
    expect(backupNowFactsRefusal(1)(NO_ARGUMENTS, READY, 1, NOW)).toBe('daily_cap');
  });
});

it('backupVerifyFactsRefusal names the bucket, then a missing backup, the daily cap and a job in hand', () => {
  const once = backupVerifyFactsRefusal(1);
  const nothing = { configured: false, active: true, lastComplete: null };
  expect(once({ target: undefined, until: 'synthetic' }, nothing, 5, NOW)).toBe('invalid_argument');
  expect(once(NO_ARGUMENTS, nothing, 5, NOW)).toBe('backup_unconfigured');
  expect(once(NO_ARGUMENTS, { ...nothing, configured: true }, 5, NOW)).toBe('backup_missing');
  expect(once(NO_ARGUMENTS, { ...READY, active: true }, 1, NOW)).toBe('daily_cap');
  expect(once(NO_ARGUMENTS, { ...READY, active: true }, 0, NOW)).toBe('busy');
  expect(once(NO_ARGUMENTS, READY, 0, NOW)).toBeNull();
});

/** A job the test drives: what the host was asked, and what it answers next. */
function job(lost?: string) {
  const seen = { factsAt: [] as number[], started: [] as [string, number][] };
  const state = { facts: READY, progress: 'queued' as 'queued' | 'running' | null };
  const host: JobHost<BackupNowFacts> = {
    facts: (now) => {
      seen.factsAt.push(now);
      return state.facts;
    },
    start: (runId, now) => {
      seen.started.push([runId, now]);
    },
    progress: () => state.progress,
    ...(lost === undefined ? {} : { lost: () => lost }),
  };
  return { host, seen, state };
}

describe('jobOpHost', () => {
  it('reads the facts at the moment of the decision and hands an accepted run to the job', () => {
    const { host, seen, state } = job();
    const adapted = jobOpHost(host, backupNowFactsRefusal(1));
    const request = parseRunOpInput(input('op-2026-11-28-0000b001'));
    expect(adapted.refusal(request, 0, NOW)).toBeNull();
    state.facts = { ...READY, active: true };
    expect(adapted.refusal(request, 0, NOW + 1)).toBe('busy');
    expect(seen.factsAt).toEqual([NOW, NOW + 1]);
    expect(adapted.start(request, NOW + 2)).toBeUndefined();
    expect(seen.started).toEqual([['op-2026-11-28-0000b001', NOW + 2]]);
  });

  it("reads a run whose job is gone as failed with the host's code, run_lost without one", () => {
    const plain = job();
    plain.state.progress = 'running';
    expect(jobOpHost(plain.host, () => null).progress?.('op-2026-11-28-0000b002', NOW)).toEqual({ state: 'running' });
    plain.state.progress = null;
    expect(jobOpHost(plain.host, () => null).progress?.('op-2026-11-28-0000b002', NOW)).toEqual({
      state: 'failed',
      code: 'run_lost',
    });
    const unbound = job('backup_unconfigured');
    unbound.state.progress = null;
    expect(jobOpHost(unbound.host, () => null).progress?.('op-2026-11-28-0000b003', NOW)).toEqual({
      state: 'failed',
      code: 'backup_unconfigured',
    });
  });

  it('runs backup_now in a ledger: queued, running, then the end the job reports', () => {
    const { sql, transact } = database();
    const { host, seen, state } = job();
    const runs = new OpLedger({
      sql,
      transact,
      failureCode: 'backup_failed',
      hosts: { backup_now: jobOpHost(host, backupNowFactsRefusal(1)) },
    });
    const first = valid(runs.run(input('op-2026-11-28-0000b004'), NOW));
    expect(first).toMatchObject({ state: 'queued', started_at: iso(NOW), finished_at: null });
    expect(seen.started).toEqual([['op-2026-11-28-0000b004', NOW]]);
    // The day's one run is taken: another is refused before the job is asked again.
    expect(valid(runs.run(input('op-2026-11-28-0000b005'), NOW + 1000))).toMatchObject({
      state: 'refused',
      code: 'daily_cap',
    });
    expect(seen.started).toHaveLength(1);
    state.progress = 'running';
    expect(runs.read('op-2026-11-28-0000b004', NOW + 2000)?.state).toBe('running');
    runs.finish({ runId: 'op-2026-11-28-0000b004', succeeded: true, code: null, counters: { objects: 3 } }, NOW + 3000);
    state.progress = null;
    expect(valid(runs.read('op-2026-11-28-0000b004', NOW + 4000))).toMatchObject({
      state: 'succeeded',
      finished_at: iso(NOW + 3000),
      counters: { objects: 3 },
    });
  });

  it('fails a run whose job went away without its end in the ledger', () => {
    const { sql, transact } = database();
    const { host, state } = job('backup_unconfigured');
    const runs = new OpLedger({ sql, transact, hosts: { backup_now: jobOpHost(host, backupNowFactsRefusal(1)) } });
    runs.run(input('op-2026-11-28-0000b006'), NOW);
    state.progress = null;
    expect(valid(runs.read('op-2026-11-28-0000b006', NOW + HOUR_MS))).toMatchObject({
      state: 'failed',
      code: 'backup_unconfigured',
    });
  });
});
