/** The run ledger (src/ledger.ts) on real SQLite with synthetic operations: one job-backed, one done at once. */
import { describe, expect, it } from 'vitest';
import {
  DAY_MS,
  HOUR_MS,
  InvalidInput,
  LedgerFull,
  MAX_REFUSED,
  MAX_RUNS,
  OpLedger,
  REFUSED_RETENTION_MS,
  RUN_RETENTION_MS,
  untilEffect,
  type OpHost,
  type Progress,
} from '../src/index.ts';
import { database, input, iso, NOW, valid } from './helpers.ts';

/** backup_now (a job the test drives) and pause (done at once, until-bearing). */
function ledger(failureCode?: string) {
  const { sql, transact, db } = database();
  const state = {
    blocked: null as string | null,
    started: [] as string[],
    progress: { state: 'queued' } as Progress | null,
    startedToday: [] as number[],
  };
  const backup: OpHost = {
    refusal: (_request, startedToday) => {
      state.startedToday.push(startedToday);
      if (state.blocked !== null) return state.blocked;
      return startedToday >= 1 ? 'daily_cap' : null;
    },
    start: (request) => {
      expect(db.prepare('SELECT outcome FROM op_runs WHERE run_id = ?').get(request.runId)).toEqual({ outcome: null });
      state.started.push(request.runId);
      return undefined;
    },
    progress: () => state.progress ?? { state: 'failed', code: 'run_lost' },
  };
  const pause: OpHost = {
    refusal: (request) => (request.until === undefined ? 'invalid_argument' : null),
    start: (request) => ({ ended: Date.parse(request.until ?? '') <= NOW ? 1 : 0 }),
    effectUntil: untilEffect,
  };
  const runs = new OpLedger({
    sql,
    transact,
    hosts: { backup_now: backup, pause },
    ...(failureCode ? { failureCode } : {}),
  });
  const ids = () =>
    (db.prepare('SELECT run_id FROM op_runs ORDER BY run_id').all() as { run_id: string }[]).map((row) => row.run_id);
  return { runs, state, db, ids, sql, transact };
}

describe('the run ledger', () => {
  it('answers a repeated run_id with its run, and another input with run_id_reused', () => {
    const { runs, state } = ledger();
    const first = valid(runs.run(input('op-2026-11-28-0000aaaa'), NOW));
    expect(first).toEqual({
      run_id: 'op-2026-11-28-0000aaaa',
      op: 'backup_now',
      state: 'queued',
      code: null,
      started_at: iso(NOW),
      finished_at: null,
      effect_until: null,
      counters: {},
    });
    expect(runs.run(input('op-2026-11-28-0000aaaa'), NOW + 1000)).toEqual(first);
    expect(state.started).toEqual(['op-2026-11-28-0000aaaa']);
    expect(valid(runs.run(input('op-2026-11-28-0000aaaa', { reason: 'backup_failed' }), NOW + 2000))).toMatchObject({
      state: 'refused',
      code: 'run_id_reused',
    });
    state.progress = { state: 'running' };
    expect(runs.read('op-2026-11-28-0000aaaa', NOW + 3000)?.state).toBe('running');
    expect(runs.read('op-2026-11-28-0000ffff', NOW)).toBeNull();
  });

  it('records an operation that is done at once as succeeded, with its counters and effect', () => {
    const { runs } = ledger();
    const until = iso(NOW + 4 * HOUR_MS);
    expect(valid(runs.run(input('op-2026-11-28-0000bbbb', { op: 'pause', until, reason: 'manual' }), NOW))).toEqual({
      run_id: 'op-2026-11-28-0000bbbb',
      op: 'pause',
      state: 'succeeded',
      code: null,
      started_at: iso(NOW),
      finished_at: iso(NOW),
      effect_until: until,
      counters: { ended: 0 },
    });
    // An end run (until at or before now) has no effect.
    expect(
      valid(runs.run(input('op-2026-11-28-0000cccc', { op: 'pause', until: iso(NOW), reason: 'manual' }), NOW)),
    ).toMatchObject({
      state: 'succeeded',
      effect_until: null,
      counters: { ended: 1 },
    });
  });

  it("counts this UTC day's started runs, a failed one included and a refused one never", () => {
    const { runs, state } = ledger();
    state.blocked = 'busy';
    expect(runs.run(input('op-2026-11-28-00000001'), NOW).code).toBe('busy');
    state.blocked = null;
    expect(runs.run(input('op-2026-11-28-00000002'), NOW + 1000).state).toBe('queued');
    runs.finish(
      { runId: 'op-2026-11-28-00000002', succeeded: false, code: 'synthetic_outage', counters: {} },
      NOW + 60_000,
    );
    expect(runs.run(input('op-2026-11-28-00000003'), NOW + 2 * HOUR_MS).code).toBe('daily_cap');
    expect(runs.run(input('op-2026-11-29-00000004'), Date.parse('2026-11-29T00:00:00Z')).state).toBe('queued');
    expect(state.startedToday).toEqual([0, 0, 1, 0]);
  });

  it('counts each operation separately and keeps an unfinished run beyond the retention window', () => {
    const { runs, state } = ledger();
    const first = 'op-2026-11-28-0000aaaa';
    const second = 'op-2026-12-29-0000bbbb';
    runs.run(input('op-2026-11-28-0000cccc', { op: 'pause', until: iso(NOW) }), NOW);
    expect(runs.run(input(first), NOW).state).toBe('queued');
    state.progress = { state: 'running' };
    const later = NOW + RUN_RETENTION_MS + DAY_MS;
    runs.run(input(second), later);
    runs.finish({ runId: second, succeeded: true, code: null, counters: {} }, later);
    expect(valid(runs.read(second, later)).state).toBe('succeeded');
    expect(valid(runs.read(first, later)).state).toBe('running');
  });

  it('records a lost run once if the operation is no longer hosted', () => {
    const { runs, sql, transact } = ledger();
    const id = 'op-2026-11-28-0000aaaa';
    runs.run(input(id), NOW);
    const next = new OpLedger({ sql, transact, hosts: {} });
    expect(valid(next.read(id, NOW + 1))).toMatchObject({ state: 'failed', code: 'run_lost' });
    expect(valid(runs.read(id, NOW + 2)).finished_at).toBe(iso(NOW + 1));
  });

  it('records a job end once; a code that is not one becomes the failure code', () => {
    const { runs } = ledger('backup_failed');
    runs.run(input('op-2026-11-28-0000aaaa'), NOW);
    runs.finish({ runId: 'op-2026-11-28-0000aaaa', succeeded: true, code: null, counters: { rows: 12 } }, NOW + 5000);
    runs.finish({ runId: 'op-2026-11-28-0000aaaa', succeeded: false, code: 'later', counters: {} }, NOW + 9000);
    expect(valid(runs.read('op-2026-11-28-0000aaaa', NOW + 10_000))).toMatchObject({
      state: 'succeeded',
      finished_at: iso(NOW + 5000),
      counters: { rows: 12 },
    });
    const other = ledger('backup_failed');
    other.runs.run(input('op-2026-11-28-0000bbbb'), NOW);
    other.runs.finish({ runId: 'op-2026-11-28-0000bbbb', succeeded: false, code: 'Not A Code', counters: {} }, NOW + 1);
    expect(other.runs.read('op-2026-11-28-0000bbbb', NOW + 2)?.code).toBe('backup_failed');
    const counted = ledger();
    counted.runs.run(input('op-2026-11-28-0000dddd'), NOW);
    counted.runs.finish(
      {
        runId: 'op-2026-11-28-0000dddd',
        succeeded: false,
        code: 'verify_mismatch',
        counters: { checked: 3 },
        countsOnFailure: true,
      },
      NOW + 1,
    );
    expect(counted.runs.read('op-2026-11-28-0000dddd', NOW + 2)).toMatchObject({
      state: 'failed',
      counters: { checked: 3 },
    });
    const plain = ledger();
    plain.runs.run(input('op-2026-11-28-0000cccc'), NOW);
    plain.state.progress = { state: 'failed', code: 'Not A Code' };
    expect(plain.runs.read('op-2026-11-28-0000cccc', NOW + 1)?.code).toBe('failed');
  });

  it('records the end its operation reports as the run is read, once', () => {
    const { runs, state } = ledger();
    runs.run(input('op-2026-11-28-0000aaaa'), NOW);
    state.progress = null;
    expect(runs.read('op-2026-11-28-0000aaaa', NOW + 1000)).toMatchObject({
      state: 'failed',
      code: 'run_lost',
      finished_at: iso(NOW + 1000),
    });
    state.progress = { state: 'running' };
    expect(runs.read('op-2026-11-28-0000aaaa', NOW + 2000)).toMatchObject({
      state: 'failed',
      code: 'run_lost',
      finished_at: iso(NOW + 1000),
    });
    const ended = ledger();
    ended.runs.run(input('op-2026-11-28-0000bbbb'), NOW);
    ended.state.progress = { state: 'succeeded', counters: { parts: 2 }, finishedAt: NOW + 500 };
    expect(valid(ended.runs.read('op-2026-11-28-0000bbbb', NOW + 1000))).toMatchObject({
      state: 'succeeded',
      finished_at: iso(NOW + 500),
      counters: { parts: 2 },
    });
  });

  it("records an operation's earlier run before a new start replaces what its host knows", () => {
    const { sql, transact } = database();
    // The host knows only its newest job.
    const host = { last: '', ended: false };
    const runs = new OpLedger({
      sql,
      transact,
      hosts: {
        backup_now: {
          refusal: () => null,
          start: (request) => {
            host.last = request.runId;
            host.ended = false;
            return undefined;
          },
          progress: (runId) =>
            runId !== host.last
              ? { state: 'failed', code: 'run_lost' }
              : host.ended
                ? { state: 'succeeded', counters: { rows: 1 } }
                : { state: 'running' },
        },
      },
    });
    runs.run(input('op-2026-11-28-0000aaaa'), NOW);
    host.ended = true;
    runs.run(input('op-2026-11-29-0000bbbb'), NOW + DAY_MS);
    expect(runs.read('op-2026-11-28-0000aaaa', NOW + DAY_MS + 1)).toMatchObject({
      state: 'succeeded',
      counters: { rows: 1 },
      finished_at: iso(NOW + DAY_MS),
    });
    expect(runs.read('op-2026-11-29-0000bbbb', NOW + DAY_MS + 1)?.state).toBe('running');
  });

  it('keeps a refused run a day and a started one 30 days, an open one settled before it goes', () => {
    const { runs, state, ids } = ledger();
    state.blocked = 'busy';
    runs.run(input('op-2026-11-27-0000aaaa'), NOW - DAY_MS);
    state.blocked = null;
    runs.run(input('op-2026-10-28-0000bbbb'), NOW - RUN_RETENTION_MS - DAY_MS);
    runs.finish(
      { runId: 'op-2026-10-28-0000bbbb', succeeded: true, code: null, counters: {} },
      NOW - RUN_RETENTION_MS - DAY_MS + 1000,
    );
    runs.run(input('op-2026-10-29-0000cccc'), NOW - RUN_RETENTION_MS - HOUR_MS);
    runs.run(input('op-2026-11-20-0000dddd'), NOW - 8 * DAY_MS);
    expect(ids()).toHaveLength(4);
    state.progress = null;
    state.blocked = 'busy';
    runs.run(input('op-2026-11-28-0000eeee'), NOW + REFUSED_RETENTION_MS - DAY_MS + 1);
    expect(ids()).toEqual(['op-2026-11-20-0000dddd', 'op-2026-11-28-0000eeee']);
    // The open run of these 30 days was left as it was.
    state.progress = { state: 'running' };
    expect(runs.read('op-2026-11-20-0000dddd', NOW)?.state).toBe('running');
  });

  it('bounds refused and started runs apart', () => {
    const { runs, state, db } = ledger();
    db.exec(`WITH RECURSIVE n(i) AS (SELECT 1 UNION ALL SELECT i + 1 FROM n WHERE i < ${String(MAX_REFUSED)})
      INSERT INTO op_runs (run_id, input, op, day, started_at, outcome, code, finished_at)
      SELECT printf('op-2026-11-28-%08d', i), '{}', 'backup_now', '2026-11-28', ${String(NOW)}, 'refused', 'busy', ${String(NOW)} FROM n`);
    state.blocked = 'busy';
    expect(() => runs.run(input('op-2026-11-28-ffffffff'), NOW + 1000)).toThrow(LedgerFull);
    state.blocked = null;
    expect(runs.run(input('op-2026-11-28-fffffffe'), NOW + 2000).state).toBe('queued');

    const full = ledger();
    full.db.exec(`WITH RECURSIVE n(i) AS (SELECT 1 UNION ALL SELECT i + 1 FROM n WHERE i < ${String(MAX_RUNS)})
      INSERT INTO op_runs (run_id, input, op, day, started_at, outcome, code, finished_at, counters)
      SELECT printf('op-2026-11-27-%08d', i), '{}', 'backup_now', '2026-11-27', ${String(NOW - DAY_MS)}, 'succeeded', NULL, ${String(NOW - DAY_MS)}, '{}' FROM n`);
    expect(() => full.runs.run(input('op-2026-11-28-ffffffff'), NOW)).toThrow(LedgerFull);
    expect(full.state.started).toEqual([]);
    full.state.blocked = 'busy';
    expect(valid(full.runs.run(input('op-2026-11-28-fffffffe'), NOW))).toMatchObject({
      state: 'refused',
      code: 'busy',
    });
  });

  it('refuses an operation it does not run with unknown_op, and an input the contract refuses with InvalidInput', () => {
    const { runs, state } = ledger();
    for (const [i, op] of ['synthetic_unknown', 'constructor', 'synthetic_other'].entries()) {
      expect(valid(runs.run(input(`op-2026-11-28-0000000${String(i)}`, { op }), NOW)), op).toMatchObject({
        state: 'refused',
        code: 'unknown_op',
        finished_at: iso(NOW),
      });
    }
    expect(state.started).toEqual([]);
    for (const bad of [
      input('x'),
      input('op-2026-11-28-0000aaaa', { op: 'Backup Now' }),
      { ...input('op-2026-11-28-0000aaaa'), extra: 1 },
      null,
    ]) {
      expect(() => runs.run(bad, NOW), JSON.stringify(bad)).toThrow(InvalidInput);
    }
  });

  it('records nothing when the operation throws as it starts', () => {
    const { sql, transact, db } = database();
    const runs = new OpLedger({
      sql,
      transact,
      hosts: {
        backup_now: {
          refusal: () => null,
          start: () => {
            throw new Error('unavailable');
          },
        },
      },
    });
    expect(() => runs.run(input('op-2026-11-28-0000aaaa'), NOW)).toThrow('unavailable');
    expect(db.prepare('SELECT count(*) AS n FROM op_runs').get()).toEqual({ n: 0 });
  });
});
