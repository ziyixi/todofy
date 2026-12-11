/**
 * Tasks' ops.catalog.v1 (src/op-runs.ts) and backup_now's side of it (src/backup-runner.ts) in Node, on node:sqlite with
 * the jobs object's key-value storage as a Map: tasks/app.toml's `[[operations]]` (tools/service-catalog) against the
 * operation table the code runs and the capability op_catalog; the ledger's idempotency, refusals, retention and the
 * end of a run; and backup_now's refusals, start and progress at fixed clocks. The workerd suites
 * (test/runtime/ops-catalog.test.ts, backup-runner.test.ts) run the real entrypoint and the manual job on real D1 and
 * R2. Synthetic facts only.
 */
import { readFileSync } from 'node:fs';
import { DatabaseSync, type SQLInputValue } from 'node:sqlite';
import { URL as NodeURL } from 'node:url';
import { parse } from 'smol-toml';
import { describe, expect, it } from 'vitest';
import {
  backupNowHost,
  MANUAL_ROOT,
  RECENT_BACKUP_MS,
  STATE_KEY,
  startManualBackup,
  type BackupState,
  type ManualRun,
  type SyncBackupStore,
} from '../src/backup-runner.ts';
import type { Env } from '../src/env.ts';
import {
  OPERATION_TABLE,
  OpRunStore,
  OPS_CAPABILITIES,
  REFUSED_RETENTION_MS,
  RUN_RETENTION_MS,
  type LedgerStorage,
  type OpHost,
  type Progress,
} from '../src/op-runs.ts';

const NOW = Date.parse('2026-11-28T12:00:00Z');
const HOUR = 3_600_000;
const DAY = 24 * HOUR;

describe('the operations app.toml declares', () => {
  interface Declared {
    readonly id: string;
    readonly method: string;
    readonly tier: string;
    readonly undo: string;
    readonly until_max_hours?: number;
    readonly target?: string;
    readonly per_utc_day?: number;
    readonly via?: readonly string[];
  }
  const manifest = parse(readFileSync(new NodeURL('../../app.toml', import.meta.url), 'utf8')) as unknown as {
    operations_test: string;
    operations: Declared[];
    entries: { status: { type: string; guard?: boolean } }[];
  };

  // backup-runner.ts refuses a target and an until itself (below, and test/runtime/ops-catalog.test.ts through the real
  // entrypoint).
  it('are exactly the ones this code runs, with the facts it holds (capability op_catalog, no guard)', () => {
    expect(manifest.operations_test).toBe('tasks/worker/test/op-runs.test.ts');
    expect(manifest.operations.map((op) => [op.id, op.method])).toEqual(
      Object.keys(OPERATION_TABLE).map((id) => [id, 'run_op']),
    );
    expect(OPS_CAPABILITIES).toContain('op_catalog');
    expect(OPS_CAPABILITIES).not.toContain('guard');
    expect(manifest.entries.map((entry) => entry.status)).toMatchObject([{ type: 'ops_v1', guard: false }]);
    for (const op of manifest.operations) {
      expect(
        {
          tier: op.tier,
          undo: op.undo,
          target: op.target ?? null,
          untilMaxHours: op.until_max_hours ?? null,
          perUtcDay: op.per_utc_day ?? null,
          via: op.via ?? null,
        },
        op.id,
      ).toEqual(OPERATION_TABLE[op.id as keyof typeof OPERATION_TABLE]);
    }
  });
});

/** The jobs object's SQLite on node:sqlite. */
function sqlite() {
  const database = new DatabaseSync(':memory:');
  const sql = {
    exec(query: string, ...bindings: SQLInputValue[]) {
      const statement = database.prepare(query);
      const rows = statement.columns().length === 0 ? (statement.run(...bindings), []) : statement.all(...bindings);
      return { toArray: () => rows, one: () => rows[0] };
    },
  } as unknown as SqlStorage;
  return { database, storage: { sql, transactionSync: <T>(closure: () => T) => closure() } };
}
/** The jobs object's synchronous key-value storage: values are copied in and out, as Durable Object storage does. */
class Kv implements SyncBackupStore {
  readonly values = new Map<string, unknown>();
  get(key: string): unknown {
    return structuredClone(this.values.get(key));
  }
  put(key: string, value: unknown): void {
    this.values.set(key, structuredClone(value));
  }
  get state(): BackupState | undefined {
    return this.get(STATE_KEY) as BackupState | undefined;
  }
  set state(value: BackupState | undefined) {
    this.put(STATE_KEY, value);
  }
  /** The state, which the test expects to be there. */
  get current(): BackupState {
    const state = this.state;
    if (!state) throw new Error('No backup state');
    return state;
  }
}
const input = (runId: string, extra: Record<string, unknown> = {}) => ({
  run_id: runId,
  op: 'backup_now',
  target: null,
  until: null,
  reason: 'backup_stale',
  via: 'agent',
  ...extra,
});

/** A ledger with one synthetic operation, `backup_now`, whose refusal and progress the test sets. */
function ledger() {
  const { database, storage } = sqlite();
  const host = { refusal: null as string | null, progress: { state: 'running' } as Progress, started: [] as string[] };
  const operation: OpHost = {
    refusal: (_request, startedToday) => host.refusal ?? (startedToday > 0 ? 'daily_cap' : null),
    start: (request) => {
      host.started.push(request.runId);
    },
    progress: () => host.progress,
  };
  return { store: new OpRunStore(storage, { backup_now: operation }), host, database };
}

describe('the op ledger', () => {
  it('starts a run once per run_id, answers it again for the same input and refuses another input', () => {
    const { store, host } = ledger();
    expect(store.run(input('op-2026-11-28-0001'), NOW)).toEqual({
      run_id: 'op-2026-11-28-0001',
      op: 'backup_now',
      state: 'running',
      code: null,
      started_at: '2026-11-28T12:00:00.000Z',
      finished_at: null,
      effect_until: null,
      counters: {},
    });
    expect(store.run(input('op-2026-11-28-0001'), NOW + 1000)).toMatchObject({
      state: 'running',
      started_at: '2026-11-28T12:00:00.000Z',
    });
    expect(store.run(input('op-2026-11-28-0001', { reason: 'owner_question' }), NOW)).toMatchObject({
      state: 'refused',
      code: 'run_id_reused',
    });
    expect(host.started).toEqual(['op-2026-11-28-0001']);
    // The end is recorded the first time it is read, with its counters and the host's finish time.
    host.progress = { state: 'succeeded', counters: { tables: 3, rows: 12, bytes: 3400 }, finishedAt: NOW + 60_000 };
    expect(store.read('op-2026-11-28-0001', NOW + HOUR)).toMatchObject({
      state: 'succeeded',
      code: null,
      finished_at: '2026-11-28T12:01:00.000Z',
      counters: { tables: 3, rows: 12, bytes: 3400 },
    });
    host.progress = { state: 'failed', code: 'run_lost' };
    expect(store.read('op-2026-11-28-0001', NOW + 2 * HOUR)).toMatchObject({
      state: 'succeeded',
      finished_at: '2026-11-28T12:01:00.000Z',
    });
    expect(store.read('op-2026-11-28-9999', NOW)).toBeNull();
  });

  it('refuses an unknown operation, the second run of a UTC day and what its operation refuses, without starting it', () => {
    const { store, host } = ledger();
    expect(store.run(input('op-2026-11-28-0002', { op: 'delete_everything' }), NOW)).toMatchObject({
      state: 'refused',
      code: 'unknown_op',
      finished_at: '2026-11-28T12:00:00.000Z',
    });
    host.refusal = 'backup_unconfigured';
    expect(store.run(input('op-2026-11-28-0003'), NOW)).toMatchObject({
      state: 'refused',
      code: 'backup_unconfigured',
    });
    host.refusal = null;
    // Refused runs do not count toward the day's one run.
    expect(store.run(input('op-2026-11-28-0004'), NOW)).toMatchObject({ state: 'running' });
    expect(store.run(input('op-2026-11-28-0005'), NOW + HOUR)).toMatchObject({ state: 'refused', code: 'daily_cap' });
    // A failed run's code is the operation's own when it is a Code; it still counts toward the day.
    host.progress = { state: 'failed', code: 'STORAGE ERROR' };
    expect(store.read('op-2026-11-28-0004', NOW + 2 * HOUR)).toMatchObject({ state: 'failed', code: 'failed' });
    expect(store.run(input('op-2026-11-28-0006'), NOW + 3 * HOUR)).toMatchObject({ code: 'daily_cap' });
    host.progress = { state: 'running' };
    expect(store.run(input('op-2026-11-29-0007'), NOW + DAY)).toMatchObject({ state: 'running' });
    expect(host.started).toEqual(['op-2026-11-28-0004', 'op-2026-11-29-0007']);
    expect(() => store.run({ ...input('x'), via: 'anyone' }, NOW)).toThrow('invalid_input');
    expect(() => store.run({ ...input('op-2026-11-28-0008'), reason: 'Free text' }, NOW)).toThrow('invalid_input');
  });

  it('forgets a refused run after a day and an ended run after 30 days', () => {
    const { store, host, database } = ledger();
    host.refusal = 'backup_unconfigured';
    store.run(input('op-2026-11-28-0007'), NOW);
    host.refusal = null;
    store.run(input('op-2026-11-28-0008'), NOW);
    host.progress = { state: 'succeeded' };
    store.read('op-2026-11-28-0008', NOW);
    store.run(input('op-2026-11-29-0009'), NOW + REFUSED_RETENTION_MS + 1);
    const ids = () =>
      (database.prepare('SELECT run_id FROM op_runs ORDER BY run_id').all() as { run_id: string }[]).map(
        (row) => row.run_id,
      );
    expect(ids()).toEqual(['op-2026-11-28-0008', 'op-2026-11-29-0009']);
    store.run(input('op-2026-12-29-0010'), NOW + RUN_RETENTION_MS + 1);
    expect(store.read('op-2026-11-28-0008', NOW + RUN_RETENTION_MS + 1)).toBeNull();
  });
});

/**
 * The jobs object's ledger with backup_now's real host over a Map, as jobs.ts builds it; with `object`, over that
 * one's storage (the same object under a later release).
 */
function backupNow(
  env: Pick<Env, 'BACKUPS'> = { BACKUPS: {} as R2Bucket },
  object: { kv: Kv; storage: LedgerStorage } = { kv: new Kv(), storage: sqlite().storage },
) {
  const { kv, storage } = object;
  return { kv, storage, store: new OpRunStore(storage, { backup_now: backupNowHost(env, kv) }) };
}
/** The daily backup's state after a failed job: the last complete backup two days old, a retry due in six hours. */
function daily(change: Partial<BackupState> = {}): BackupState {
  return {
    since: NOW - 30 * DAY,
    next_run: NOW + 6 * HOUR,
    failed_jobs: 1,
    status: 'failed',
    last_backup_at: NOW - 2 * DAY,
    last_key: 'backups/2026-11-26T120000Z/',
    error_code: 'storage_error',
    job: null,
    ...change,
  };
}

describe('backup_now', () => {
  it('refuses a target or an until, a missing bucket, a running job and a recent backup, without starting it', () => {
    const { kv, store } = backupNow();
    kv.state = daily();
    expect(store.run(input('op-2026-11-28-0101', { target: 'tasks' }), NOW)).toMatchObject({
      code: 'invalid_argument',
    });
    expect(store.run(input('op-2026-11-28-0102', { until: '2026-11-28T13:00:00Z' }), NOW)).toMatchObject({
      code: 'invalid_argument',
    });
    const unbound = backupNow({});
    expect(unbound.store.run(input('op-2026-11-28-0103'), NOW)).toMatchObject({ code: 'backup_unconfigured' });
    expect(unbound.kv.state).toBeUndefined();
    // A manual or daily job runs: busy.
    const job = startManualBackup(daily(), 'op-2026-11-28-0100', NOW - HOUR).job;
    kv.state = daily({ job });
    expect(store.run(input('op-2026-11-28-0104'), NOW)).toMatchObject({ code: 'busy' });
    const dailyJob = { ...job, run_id: undefined, prefix: 'backups/2026-11-28T110000Z/' };
    kv.state = daily({ job: JSON.parse(JSON.stringify(dailyJob)) as BackupState['job'] });
    expect(store.run(input('op-2026-11-28-0107'), NOW)).toMatchObject({ code: 'busy' });
    // A complete backup within RECENT_BACKUP_MS, daily or manual.
    kv.state = daily({ last_backup_at: NOW - RECENT_BACKUP_MS + 1, status: 'ok' });
    expect(store.run(input('op-2026-11-28-0105'), NOW)).toMatchObject({ state: 'refused', code: 'recent_backup' });
    expect(kv.state).toEqual(daily({ last_backup_at: NOW - RECENT_BACKUP_MS + 1, status: 'ok' }));
    // None of these counted: one exactly RECENT_BACKUP_MS old lets the day's run start.
    kv.state = daily({ last_backup_at: NOW - RECENT_BACKUP_MS });
    expect(store.run(input('op-2026-11-28-0106'), NOW)).toMatchObject({ state: 'queued' });
  });

  it('starts a manual job beside the daily state, reads queued, running, then how it ended, once a UTC day', () => {
    const { kv, store } = backupNow();
    kv.state = daily();
    const run = 'op-2026-11-28-0201';
    expect(store.run(input(run), NOW)).toMatchObject({ run_id: run, state: 'queued', finished_at: null });
    // The daily schedule, status and failure count stay as they were; the job is the run's, under manual/.
    const { job, manual, ...rest } = kv.current;
    expect({ ...rest, job: null }).toEqual(daily());
    expect(job).toMatchObject({
      prefix: `${MANUAL_ROOT}2026-11-28T120000Z/`,
      run_id: run,
      planned: false,
      started_at: NOW,
    });
    const started = { run_id: run, outcome: null, code: '', finished_at: null, tables: 0, rows: 0, bytes: 0 };
    expect(manual).toEqual(started);
    // The day's one run started: another is refused (daily_cap before busy), the same one answered again.
    expect(store.run(input('op-2026-11-28-0202'), NOW + HOUR)).toMatchObject({ code: 'daily_cap' });
    expect(store.run(input(run), NOW + HOUR)).toMatchObject({ state: 'queued' });
    if (!job) throw new Error('No job');
    kv.state = { ...kv.current, job: { ...job, planned: true } };
    expect(store.read(run, NOW + 1000)).toMatchObject({ state: 'running' });
    // The runner ended it (backup-runner.ts finish): counts only.
    const ended = { outcome: 'succeeded', finished_at: NOW + 60_000, tables: 21, rows: 340, bytes: 9000 } as const;
    kv.state = { ...daily({ status: 'ok', last_backup_at: NOW + 60_000 }), manual: { ...started, ...ended } };
    expect(store.read(run, NOW + 2 * HOUR)).toEqual({
      run_id: run,
      op: 'backup_now',
      state: 'succeeded',
      code: null,
      started_at: '2026-11-28T12:00:00.000Z',
      finished_at: '2026-11-28T12:01:00.000Z',
      effect_until: null,
      counters: { tables: 21, rows: 340, bytes: 9000 },
    });
    // Recorded: it reads the same once the object's state no longer knows it.
    kv.values.clear();
    expect(store.read(run, NOW + 3 * HOUR)).toMatchObject({
      state: 'succeeded',
      counters: { tables: 21, rows: 340, bytes: 9000 },
    });
  });

  it('reports a failed job with its code, records an unread end before the next run starts, and a lost run', () => {
    const { kv, store } = backupNow();
    const first = 'op-2026-11-28-0301';
    // A new object without backup state (the first daily job is due at once): the manual job starts the state.
    expect(store.run(input(first), NOW)).toMatchObject({ state: 'queued' });
    expect(kv.state).toMatchObject({
      since: NOW,
      next_run: 0,
      status: 'never',
      last_backup_at: null,
      job: { run_id: first },
    });
    /** The manual job ended as `change` says (backup-runner.ts), with the daily state's `dailyChange`. */
    const end = (change: Partial<ManualRun>, dailyChange: Partial<BackupState> = {}) => {
      const state = kv.current;
      if (!state.manual) throw new Error('No manual run');
      kv.state = { ...state, ...dailyChange, job: null, manual: { ...state.manual, ...change } };
    };
    // As the runner ends it: the status reports the failure too (backup_failed).
    end(
      { outcome: 'failed', code: 'storage_error', finished_at: NOW + 3 * 60_000 },
      {
        status: 'failed',
        error_code: 'storage_error',
      },
    );
    expect(store.read(first, NOW + HOUR)).toMatchObject({
      state: 'failed',
      code: 'storage_error',
      finished_at: '2026-11-28T12:03:00.000Z',
    });
    expect(store.run(input('op-2026-11-28-0302'), NOW + 2 * HOUR)).toMatchObject({ code: 'daily_cap' });

    // The next day's run ends unread; the day after, a new run replaces what the object knows of it.
    const second = 'op-2026-11-29-0303';
    expect(store.run(input(second), NOW + DAY)).toMatchObject({ state: 'queued' });
    const at = NOW + DAY + 60_000;
    end(
      { outcome: 'succeeded', finished_at: at, tables: 21, rows: 5, bytes: 700 },
      { last_backup_at: at, status: 'ok' },
    );
    expect(store.run(input('op-2026-11-30-0304'), NOW + 2 * DAY)).toMatchObject({ state: 'queued' });
    expect(kv.state?.manual).toMatchObject({ run_id: 'op-2026-11-30-0304', outcome: null });
    expect(store.read(second, NOW + 2 * DAY + HOUR)).toMatchObject({
      state: 'succeeded',
      finished_at: '2026-11-29T12:01:00.000Z',
      counters: { rows: 5 },
    });

    // The object lost its storage while the run was queued: it never reads running forever.
    kv.values.clear();
    expect(store.read('op-2026-11-30-0304', NOW + 2 * DAY + HOUR)).toMatchObject({ state: 'failed', code: 'run_lost' });
  });

  it('ends a stored manual job backup_unconfigured once a release removed the bucket, and never reads it running', () => {
    const bound = backupNow();
    bound.kv.state = daily();
    const run = 'op-2026-11-28-0401';
    expect(bound.store.run(input(run), NOW)).toMatchObject({ state: 'queued' });
    // The next release, without the binding, reads it before its Alarm drops the job.
    const unbound = backupNow({}, bound);
    expect(unbound.store.read(run, NOW + 60_000)).toMatchObject({
      state: 'failed',
      code: 'backup_unconfigured',
      finished_at: '2026-11-28T12:01:00.000Z',
    });
    // Recorded: a release with the binding again reads the same.
    expect(bound.store.read(run, NOW + HOUR)).toMatchObject({ state: 'failed', code: 'backup_unconfigured' });
    // Another run's stored job is not this run's: without an end of its own the run is lost, as with the binding.
    const kv = new Kv();
    kv.state = startManualBackup(daily(), 'op-2026-11-28-0402', NOW);
    expect(backupNowHost({}, kv).progress('op-2026-11-28-0403')).toEqual({ state: 'failed', code: 'run_lost' });
  });
});
