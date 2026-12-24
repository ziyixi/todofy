import type { StoreReport } from '@ziyixi/backup-kit/store';
import type { OpRunOutcome } from '@ziyixi/ops-kit';
import type * as catalog from '@ziyixi/proto/ops/catalog/v1/op_catalog_wire';
import { afterEach, expect, test, vi } from 'vitest';
import type { Env } from '../src/env.ts';
import type { DayRow } from '../src/gtd.ts';
import type { JobsStatus } from '../src/jobs.ts';
import { GTD_STALE_MS, Ops } from '../src/ops.ts';

const NOW = Date.parse('2030-04-15T12:00:00Z');
const DAY_MS = 24 * 3_600_000;
/** What the jobs object says of a backup made an hour ago: no check yet, no second copy bound. */
const report = (parts: Partial<StoreReport> = {}): StoreReport => ({
  restoring: false,
  unrestored: null,
  backup: { status: 'ok', last_backup_at: NOW - 3_600_000, last_key: '', since: NOW - DAY_MS },
  verify: null,
  copy: null,
  ...parts,
});

function sampleDayRow(overrides: Partial<DayRow> = {}): DayRow {
  return {
    day: '2030-04-15',
    scope: 'all',
    open: 8,
    age_0_7: 4,
    age_8_14: 2,
    age_15_30: 1,
    age_31_plus: 1,
    oldest_days: 35,
    overdue: 2,
    undated: 3,
    created_7d: 5,
    completed_7d: 6,
    closed_1d: 1,
    mail_open: 0,
    complete: 1,
    computed_at: NOW - 3_600_000,
    ...overrides,
  };
}

interface FakeOpsOptions {
  sequence?: number;
  days?: DayRow[];
  jobsStatus?: JobsStatus | Error;
  dbError?: boolean;
  /** The jobs object's runOp and getOpRun (jobs.ts); each call's argument is recorded in `calls`. */
  runOp?: (input: unknown) => Promise<OpRunOutcome>;
  getOpRun?: (runId: string) => Promise<OpRunOutcome>;
  calls?: unknown[];
}

function makeOps(options: FakeOpsOptions = {}): InstanceType<typeof Ops> {
  const env = {
    PUBLIC_HOST: 'tasks.example.test',
    JOBS: {
      idFromName: (name: string) => name as unknown as DurableObjectId,
      get: () => ({
        status: () => {
          if (options.jobsStatus instanceof Error) return Promise.reject(options.jobsStatus);
          return Promise.resolve(
            options.jobsStatus ?? {
              since: NOW - 3_600_000,
              report: report(),
              mac_app: null,
            },
          );
        },
        runOp: (input: unknown) => {
          options.calls?.push(input);
          return options.runOp?.(input) ?? Promise.reject(new Error('no runOp'));
        },
        getOpRun: (runId: string) => {
          options.calls?.push(runId);
          return options.getOpRun?.(runId) ?? Promise.reject(new Error('no getOpRun'));
        },
      }),
    },
    DB: {
      prepare: (sql: string) => ({ sql }),
      batch: () => {
        if (options.dbError) return Promise.reject(new Error('d1 unavailable'));
        return Promise.resolve([
          { results: options.sequence !== undefined ? [{ sequence: options.sequence }] : [] },
          { results: options.days ?? [] },
        ]);
      },
    },
  } as unknown as Env;
  return new Ops({} as ExecutionContext, env);
}

afterEach(() => {
  vi.useRealTimers();
});

test("Ops.status emits gtd_stale when GTD_STALE_MS is exceeded, with the newest day's counters", async () => {
  vi.useFakeTimers();
  vi.setSystemTime(NOW);

  const staleComputedAt = NOW - GTD_STALE_MS - 2 * 3_600_000; // 50 hours ago

  const ops = makeOps({
    sequence: 42,
    days: [
      sampleDayRow({ scope: 'all', computed_at: staleComputedAt, overdue: 4, completed_7d: 9 }),
      sampleDayRow({ scope: 'inbox', open: 3, oldest_days: 12 }),
    ],
  });

  const status = await ops.status();
  expect(status.health).toBe('degraded');
  expect(status.counters).toMatchObject({
    database_ready: 1,
    change_sequence: 42,
    inbox_open: 3,
    inbox_oldest_days: 12,
    overdue: 4,
    completed_7d: 9,
  });
  // The weekly review task is retired (2026-12-07): no review age, no review_overdue.
  expect(status.counters).not.toHaveProperty('review_age_days');
  expect(status.signals).toEqual([
    {
      code: 'gtd_stale',
      severity: 'critical',
      metrics: { age_hours: 50 },
    },
  ]);
});

test('Ops.status falls back to jobs.since for gtd_stale, and reports healthy when fresh', async () => {
  vi.useFakeTimers();
  vi.setSystemTime(NOW);

  const staleJobsSince = NOW - GTD_STALE_MS - 3_600_000; // 49 hours ago
  const staleOps = makeOps({
    days: [],
    jobsStatus: {
      since: staleJobsSince,
      report: report(),
      mac_app: null,
    },
  });
  const degraded = await staleOps.status();
  expect(degraded.signals.map((s) => s.code)).toEqual(['gtd_stale']);

  // Fresh state with no signals stays Health.OK even if JOBS RPC throws
  const healthyOps = makeOps({
    days: [sampleDayRow({ scope: 'all', computed_at: NOW - 3_600_000 })],
    jobsStatus: new Error('jobs DO restarting'),
  });
  const healthy = await healthyOps.status();
  expect(healthy.health).toBe('ok');
  expect(healthy.signals).toEqual([]);
});

test('Ops.status reports the backup, its last check and its second copy', async () => {
  vi.useFakeTimers();
  vi.setSystemTime(NOW);
  const status = await makeOps({
    days: [sampleDayRow({ scope: 'all', computed_at: NOW - 3_600_000 })],
    jobsStatus: {
      since: NOW - 5 * DAY_MS,
      report: report({
        verify: {
          run_id: 'op-2030-04-15-v001',
          prefix: 'backups/2030-04-15T100000Z/',
          backup_at: NOW - 3_600_000,
          started_at: NOW - 3_000_000,
          finished_at: NOW - 2_000_000,
          counters: { parts: 30, rows: 900, bytes: 40_000, failed_parts: 2 },
          failures: { part_missing: 1, sha256_mismatch: 1 },
          code: 'part_missing',
        },
        copy: { status: 'failed', copied_at: null, backup_at: null, code: 'quota_exceeded', since: NOW - DAY_MS },
      }),
      mac_app: null,
    },
  }).status();
  expect(status).toMatchObject({ health: 'degraded', last_backup_at: '2030-04-15T11:00:00.000Z' });
  expect(status.counters).toMatchObject({ backup_age_seconds: 3600, backup_verify_ok: 0 });
  expect(status.signals).toEqual([
    { code: 'backup_verify_failed', severity: 'warning', metrics: { part_missing: 1, sha256_mismatch: 1 } },
    { code: 'second_copy_failed', severity: 'warning', metrics: { quota_exceeded: 1 } },
  ]);
});

test("Ops.status reports the Mac app's builds, and mac_app_behind once it ran six hours behind the feed", async () => {
  vi.useFakeTimers();
  vi.setSystemTime(NOW);
  const status = (behind_ms: number) =>
    makeOps({
      days: [sampleDayRow({ scope: 'all', computed_at: NOW - 3_600_000 })],
      jobsStatus: {
        since: NOW - DAY_MS,
        report: report(),
        mac_app: {
          version: '1.0.2920',
          build: 2920,
          reported_at: NOW - 600_000,
          behind_ms,
          feed: { version: '1.0.2930', build: 2930, published_at: NOW - DAY_MS },
          feed_read_at: NOW - 600_000,
        },
      },
    }).status();
  const recent = await status(3_600_000);
  expect(recent.health).toBe('ok');
  expect(recent.counters).toMatchObject({ mac_app_build: 2920, mac_feed_build: 2930, mac_report_age_hours: 0 });
  const behind = await status(7 * 3_600_000);
  expect(behind.health).toBe('degraded');
  expect(behind.signals).toEqual([
    {
      code: 'mac_app_behind',
      severity: 'warning',
      metrics: { behind_hours: 7, mac_app_build: 2920, mac_feed_build: 2930 },
    },
  ]);
});

test('Ops.status returns DOWN on D1 error and setGuard rejects with invalid_input', async () => {
  const downOps = makeOps({ dbError: true });
  const status = await downOps.status();
  expect(status.health).toBe('down');
  expect(status.signals).toEqual([{ code: 'status_unavailable', severity: 'critical', metrics: {} }]);

  await expect(downOps.setGuard({} as never)).rejects.toThrow('invalid_input');
});

const RUN_ID = 'op-2026-11-28-3f9c1a2b';
const RUN_INPUT = {
  run_id: RUN_ID,
  op: 'backup_now',
  target: null,
  until: null,
  reason: 'backup_stale',
  via: 'agent',
} as const;
const QUEUED: catalog.OpRun = {
  run_id: RUN_ID,
  op: 'backup_now',
  state: 'queued',
  code: null,
  started_at: '2030-04-15T12:00:00.000Z',
  finished_at: null,
  effect_until: null,
  counters: {},
};

test('Ops reports op_catalog and forwards runOp and getOpRun to the jobs object, read strictly first', async () => {
  const calls: unknown[] = [];
  const ops = makeOps({
    calls,
    runOp: () => Promise.resolve({ ok: QUEUED }),
    getOpRun: (runId) => Promise.resolve(runId === RUN_ID ? { ok: QUEUED } : { error: 'not_found' }),
  });
  expect((await ops.status()).capabilities).toEqual(['op_catalog']);
  expect((await makeOps({ dbError: true }).status()).capabilities).toEqual(['op_catalog']);
  expect(await ops.runOp(RUN_INPUT)).toEqual(QUEUED);
  expect(await ops.getOpRun(RUN_ID)).toEqual(QUEUED);
  // A run the object has none of is not_found; an input the contract refuses never reaches the object.
  await expect(ops.getOpRun('op-2026-11-28-00000000')).rejects.toThrow('not_found');
  expect(calls).toEqual([RUN_INPUT, RUN_ID, 'op-2026-11-28-00000000']);
  await expect(ops.runOp({ ...RUN_INPUT, reason: 'Free text' })).rejects.toThrow('invalid_input');
  await expect(ops.runOp({ ...RUN_INPUT, op: undefined } as never)).rejects.toThrow('invalid_input');
  await expect(ops.getOpRun('NOT A RUN')).rejects.toThrow('invalid_input');
  expect(calls).toHaveLength(3);
});

test("Ops rejects runOp and getOpRun with ops-v1's codes only: the object's own reason crosses, anything else is unavailable", async () => {
  const failing = makeOps({
    runOp: () => Promise.reject(new Error('busy')),
    getOpRun: () => Promise.reject(new Error('SQLITE_BUSY: synthetic')),
  });
  await expect(failing.runOp(RUN_INPUT)).rejects.toThrow('busy');
  await expect(failing.getOpRun(RUN_ID)).rejects.toThrow('unavailable');
  const unavailable = makeOps({ runOp: () => Promise.reject(new Error('Durable Object reset')) });
  await expect(unavailable.runOp(RUN_INPUT)).rejects.toThrow('unavailable');
});

test('Ops.status says maintenance while an empty database waits for its backup', async () => {
  vi.useFakeTimers();
  vi.setSystemTime(NOW);
  const jobsStatus = { since: NOW - 3_600_000, report: report({ restoring: true }), mac_app: null };
  const status = await makeOps({ days: [], jobsStatus }).status();
  expect(status.modes).toEqual({ maintenance: true });
  expect(status.signals.map(({ code }) => code)).toEqual(['maintenance_mode']);
});
