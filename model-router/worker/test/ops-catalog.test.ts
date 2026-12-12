/**
 * ops.catalog.v1, Model Router's side, in Node: model-router/app.toml's `[[operations]]` (tools/service-catalog) against
 * the operation table the code runs and the capability its status reports; backup_now's refusals and their order; the
 * run ledger (src/ops-catalog.ts) on node:sqlite: idempotency, the job each run holds and the states it goes through as
 * the Alarm steps it, the daily limit, the cleanup's kept copies, pruning and its bounds; the Alarm's manual step
 * (`manualStep`) with a scripted RouterEngine: failed steps and prunes, their spacing and limits, and the hand-off to the
 * daily job; and the error mapping of the Ops entrypoint. Every run it answers is read back strictly with the contract's rules
 * (proto/ops/catalog/v1/op_catalog.proto). test/runtime-ops-catalog.test.ts runs backup_now through the real entrypoint
 * and RouterEngine's Alarm in workerd; test/backup.test.ts the manual copy and its cleanup.
 */
import { readFileSync } from 'node:fs';
import { DatabaseSync } from 'node:sqlite';
import { URL as NodeURL } from 'node:url';
import { OpRunSchema } from '@ziyixi/proto/ops/catalog/v1/op_catalog_pb';
import type * as catalog from '@ziyixi/proto/ops/catalog/v1/op_catalog_wire';
import { fromWire } from '@ziyixi/proto/wire-json';
import { parse } from 'smol-toml';
import { describe, expect, it } from 'vitest';
import { MANUAL_PREFIX, newBackup, type BackupCounts, type BackupCursor, type BackupStep } from '../src/backup.ts';
import {
  BACKGROUND_CALLERS,
  backupNowRefusal,
  dailyRunning,
  MANUAL_ATTEMPTS,
  MANUAL_RETRY_MS,
  manualStep,
  MAX_REFUSED,
  MAX_RUNS,
  MODEL_ROUTER_CAPABILITIES,
  NEXT_STEP_MS,
  OP_CATALOG_ERROR_CODES,
  OPERATION_TABLE,
  OPERATIONS,
  opsCall,
  OpRunStore,
  parseRunId,
  parseRunOpInput,
  pauseRefusal,
  RECENT_BACKUP_MS,
  REFUSED_RETENTION_MS,
  retryWait,
  RUN_RETENTION_MS,
  STALLED_MS,
  stepErrorCode,
  type BackupNowFacts,
  type BackupNowHost,
  type ManualStepHost,
} from '../src/ops-catalog.ts';

const NOW = Date.parse('2026-10-14T09:30:00.000Z');
const MINUTE = 60_000;
const HOUR = 60 * MINUTE;
const DAY = 24 * HOUR;
const RUN_ID = 'op-2026-10-14-7c2e9b41';
const iso = (offset: number) => new Date(NOW + offset).toISOString();
const input = (fields: Record<string, unknown> = {}) => ({
  run_id: RUN_ID,
  op: 'backup_now',
  target: null,
  until: null,
  reason: 'backup_stale',
  via: 'agent',
  ...fields,
});
const idle: BackupNowFacts = { maintenance: false, daily: null, lastComplete: null };

/** `run` after a strict read with the contract's rules (it throws on anything the contract refuses). */
function valid(run: catalog.OpRun | null): catalog.OpRun {
  if (run === null) throw new Error('no run');
  fromWire(OpRunSchema, run as never, { strict: true });
  return run;
}

/** The Durable Object storage surface OpRunStore uses, on node:sqlite. */
function storage() {
  const db = new DatabaseSync(':memory:');
  const sql = {
    exec(query: string, ...bindings: unknown[]) {
      const statement = db.prepare(query);
      const rows =
        statement.columns().length === 0
          ? (statement.run(...(bindings as never[])), [])
          : statement.all(...(bindings as never[]));
      return { toArray: () => rows, one: () => rows[0] };
    },
  } as unknown as SqlStorage;
  const transactionSync = <T>(closure: () => T): T => {
    db.exec('BEGIN');
    try {
      const value = closure();
      db.exec('COMMIT');
      return value;
    } catch (error) {
      db.exec('ROLLBACK');
      throw error;
    }
  };
  return { db, storage: { sql, transactionSync } };
}

/** A ledger with a backup_now host whose facts the test sets, recording what the ledger asked of it. */
function ledger() {
  const { db, storage: surface } = storage();
  const calls = { facts: 0, start: 0 };
  const value = {
    db,
    calls,
    facts: idle as BackupNowFacts | Error,
    startError: null as Error | null,
    maintenance: false,
    store: new OpRunStore(surface),
    host: undefined as unknown as BackupNowHost,
  };
  value.host = {
    facts: () => {
      calls.facts += 1;
      return value.facts instanceof Error ? Promise.reject(value.facts) : Promise.resolve(value.facts);
    },
    start: () => {
      calls.start += 1;
      return value.startError ? Promise.reject(value.startError) : Promise.resolve();
    },
    maintenance: () => value.maintenance,
  };
  return value;
}
type Ledger = ReturnType<typeof ledger>;
const run = async (l: Ledger, fields: Record<string, unknown> = {}, now = NOW) =>
  valid(await l.store.run(input(fields), now, l.host));
const pauseFields = (fields: Record<string, unknown> = {}) => ({
  op: 'pause_background_callers',
  until: iso(2 * HOUR),
  reason: 'model_spend_high',
  ...fields,
});
const counts = { requests: 42, bodies: 17, body_bytes: 123_456 };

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
    readonly cost?: Record<string, number>;
    readonly expected_signals?: unknown[];
  }
  const manifest = parse(readFileSync(new NodeURL('../../app.toml', import.meta.url), 'utf8')) as unknown as {
    operations_test: string;
    operations: Declared[];
    entries: { status: { type: string; guard: boolean } }[];
  };

  it('are exactly the ones this code runs, with the facts it enforces (capability op_catalog, no guard)', async () => {
    expect(manifest.operations_test, 'the catalog names this test').toBe(
      'model-router/worker/test/ops-catalog.test.ts',
    );
    const runs = manifest.operations.filter((op) => op.method === 'run_op');
    expect(runs.map((op) => op.id)).toEqual(OPERATIONS);
    expect(MODEL_ROUTER_CAPABILITIES, 'Home calls only an app whose status has op_catalog').toContain('op_catalog');
    for (const op of runs) {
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
    const declared = Object.fromEntries(runs.map((op) => [op.id, op]));
    // backup_now, T1 without an approval: it calls no model and no outside source; no signal of its own.
    expect(declared.backup_now?.cost).toEqual({ source_requests: 0, model_microusd: 0 });
    expect(declared.backup_now?.expected_signals).toBeUndefined();
    // pause_background_callers writes one row of the object and calls nothing; its pause is the status's signal.
    expect(declared.pause_background_callers?.cost).toEqual({
      source_requests: 0,
      storage_requests: 0,
      model_microusd: 0,
    });
    expect(declared.pause_background_callers?.expected_signals).toEqual([
      { source: 'model-router', code: 'op_paused' },
    ]);
    const bound = OPERATION_TABLE.pause_background_callers.untilMaxHours * HOUR;
    expect(pauseRefusal({ until: iso(bound) }, false, NOW)).toBeNull();
    expect(pauseRefusal({ until: iso(bound + 1000) }, false, NOW)).toBe('until_too_far');
    expect(pauseRefusal({}, false, NOW)).toBe('invalid_argument');
    expect(pauseRefusal({ target: 'requests', until: iso(HOUR) }, false, NOW)).toBe('invalid_argument');
    for (const via of ['home', 'agent', 'owner_mcp', 'owner_home'])
      expect((await run(ledger(), pauseFields({ via }))).state, via).toBe('succeeded');
    // No guard: no shed, and the entry Home reaches says so.
    expect(manifest.operations.filter((op) => op.method === 'set_guard')).toEqual([]);
    expect(MODEL_ROUTER_CAPABILITIES).not.toContain('guard');
    expect(manifest.entries.map((entry) => entry.status)).toMatchObject([{ type: 'ops_v1', guard: false }]);

    // What the table says is what the code does: backup_now takes no target and no until, starts once a UTC day, from
    // whoever asks.
    const { perUtcDay } = OPERATION_TABLE.backup_now;
    expect(backupNowRefusal({ target: 'requests' }, idle, 0, false, NOW)).toBe('invalid_argument');
    expect(backupNowRefusal({ until: iso(HOUR) }, idle, 0, false, NOW)).toBe('invalid_argument');
    expect(backupNowRefusal({}, idle, perUtcDay - 1, false, NOW)).toBeNull();
    expect(backupNowRefusal({}, idle, perUtcDay, false, NOW)).toBe('daily_cap');
    for (const via of ['home', 'agent', 'owner_mcp', 'owner_home'])
      expect((await run(ledger(), { via })).state, via).toBe('queued');
  });
});

describe('pause_background_callers', () => {
  it('pauses until its until, a later run replacing it, and an until at or before now ends it; nothing of backup_now is touched', async () => {
    const l = ledger();
    expect(l.store.pause(NOW)).toBeNull();
    const paused = await run(l, pauseFields());
    expect(paused).toEqual({
      run_id: RUN_ID,
      op: 'pause_background_callers',
      state: 'succeeded',
      code: null,
      started_at: iso(0),
      finished_at: iso(0),
      effect_until: iso(2 * HOUR),
      counters: {},
    });
    expect(l.calls, 'no backup_now fact read, nothing started').toEqual({ facts: 0, start: 0 });
    expect(l.store.pause(NOW + HOUR)).toEqual({ until: NOW + 2 * HOUR, since: NOW });
    expect(await run(l, pauseFields(), NOW + 1000)).toEqual(paused);
    expect((await run(l, pauseFields({ until: iso(3 * HOUR) }), NOW + 1000)).code).toBe('run_id_reused');
    expect(l.store.job(), 'no job').toBeNull();
    expect(
      (await run(l, { run_id: 'op-2026-10-14-0000b001' }, NOW + 1000)).state,
      'backup_now is not busy for it',
    ).toBe('queued');
    const later = await run(l, pauseFields({ run_id: 'op-2026-10-14-0000b002', until: iso(5 * HOUR) }), NOW + HOUR);
    expect(later.effect_until).toBe(iso(5 * HOUR));
    expect(l.store.pause(NOW + 3 * HOUR)).toEqual({ until: NOW + 5 * HOUR, since: NOW });
    expect(valid(l.store.read(RUN_ID)).effect_until, 'a finished run is never rewritten').toBe(iso(2 * HOUR));
    const end = await run(l, pauseFields({ run_id: 'op-2026-10-14-0000b003', until: iso(3 * HOUR) }), NOW + 3 * HOUR);
    expect([end.state, end.effect_until, end.counters]).toEqual(['succeeded', null, { ended: 1 }]);
    expect(l.store.pause(NOW + 3 * HOUR)).toBeNull();
    expect(
      (await run(l, pauseFields({ run_id: 'op-2026-10-14-0000b004', until: iso(0) }), NOW + 3 * HOUR)).counters,
    ).toEqual({ ended: 0 });
    // Refused runs change no pause; maintenance refuses an end too.
    await run(l, pauseFields({ run_id: 'op-2026-10-14-0000b005', until: iso(4 * HOUR) }), NOW + 3 * HOUR);
    for (const [runId, fields, code, maintenance] of [
      ['op-2026-10-14-0000b006', { until: null }, 'invalid_argument', false],
      ['op-2026-10-14-0000b007', { target: 'requests' }, 'invalid_argument', false],
      ['op-2026-10-14-0000b008', { until: iso(28 * HOUR) }, 'until_too_far', false],
      ['op-2026-10-14-0000b009', { until: iso(0) }, 'maintenance', true],
    ] as const) {
      l.maintenance = maintenance;
      const refused = await run(l, pauseFields({ run_id: runId, ...fields }), NOW + 3 * HOUR);
      expect([refused.state, refused.code, refused.effect_until], code).toEqual(['refused', code, null]);
      expect(l.store.pause(NOW + 3 * HOUR)).toEqual({ until: NOW + 4 * HOUR, since: NOW + 3 * HOUR });
    }
    expect(OPERATION_TABLE.pause_background_callers.untilMaxHours).toBe(24);
    expect(BACKGROUND_CALLERS).not.toContain('console');
  });
});

describe('runOp input', () => {
  it("follows the contract's rules strictly: every field present, codes only", () => {
    const parsed = parseRunOpInput(input());
    expect([parsed.runId, parsed.op, parsed.target, parsed.until, parsed.reason, parsed.via]).toEqual([
      RUN_ID,
      'backup_now',
      undefined,
      undefined,
      'backup_stale',
      'agent',
    ]);
    const without = (field: string) => Object.fromEntries(Object.entries(input()).filter(([key]) => key !== field));
    for (const value of [
      null,
      [],
      'backup_now',
      {},
      input({ run_id: 'short' }),
      input({ run_id: 'Op-Upper-Case' }),
      input({ op: 'Backup now' }),
      input({ reason: 'free text' }),
      input({ via: 'someone' }),
      input({ until: '2026-10-14T10:00:00+01:00' }),
      input({ target: 'a b' }),
      input({ extra: 1 }),
      without('target'),
      without('via'),
    ]) {
      expect(() => parseRunOpInput(value), JSON.stringify(value)).toThrow(/^invalid_input$/);
    }
    expect(parseRunId(RUN_ID)).toBe(RUN_ID);
    for (const value of [null, '', 'short', 'op 2026', 'OP-2026-10-14', 'a'.repeat(65), 42])
      expect(() => parseRunId(value), String(value)).toThrow(/^invalid_input$/);
  });

  it('rejects only with ops-v1 codes, and getOpRun also with not_found', async () => {
    const failing = (message: string) => () => Promise.reject(new Error(message));
    await expect(opsCall(failing('invalid_input'))).rejects.toThrow(/^invalid_input$/);
    // A storage error (which may name SQL or a key) is unavailable; not_found only where getOpRun allows it.
    await expect(opsCall(failing('SQLITE_ERROR: no such table: op_runs'))).rejects.toThrow(/^unavailable$/);
    await expect(opsCall(failing('not_found'))).rejects.toThrow(/^unavailable$/);
    await expect(opsCall(failing('not_found'), OP_CATALOG_ERROR_CODES)).rejects.toThrow(/^not_found$/);
    expect(await opsCall(() => Promise.resolve(7))).toBe(7);
  });
});

describe('backup_now', () => {
  it('is refused in order: argument, maintenance, daily limit, a job running, a recent complete backup', () => {
    const running = { started_ms: NOW - HOUR, stepped_ms: NOW - 1000 };
    const refusal = (request = {}, facts: Partial<BackupNowFacts> = {}, started = 0, open = false) =>
      backupNowRefusal(request, { ...idle, ...facts }, started, open, NOW);
    const all = { maintenance: true, daily: running, lastComplete: NOW };
    expect(refusal()).toBeNull();
    expect(refusal({ target: 'x' }, all, 1, true)).toBe('invalid_argument');
    expect(refusal({}, all, 1, true)).toBe('maintenance');
    expect(refusal({}, { ...all, maintenance: false }, 1, true)).toBe('daily_cap');
    expect(refusal({}, { lastComplete: NOW }, 0, true)).toBe('busy');
    expect(refusal({}, { daily: running, lastComplete: NOW }, 0, false)).toBe('busy');
    expect(refusal({}, { lastComplete: NOW - HOUR })).toBe('recent_backup');
    expect(refusal({}, { lastComplete: NOW - RECENT_BACKUP_MS + 1 })).toBe('recent_backup');
    expect(
      refusal({}, { lastComplete: NOW - RECENT_BACKUP_MS }),
      'a backup exactly that old allows a new one',
    ).toBeNull();
    expect(RECENT_BACKUP_MS).toBe(20 * HOUR);
  });

  it('counts a daily job as running while it advanced within STALLED_MS; one whose retries ended is not', () => {
    expect(dailyRunning(null, NOW)).toBe(false);
    // Started by the cron, before its first step.
    expect(dailyRunning({ started_ms: NOW - MINUTE }, NOW)).toBe(true);
    expect(dailyRunning({ started_ms: NOW - STALLED_MS }, NOW)).toBe(false);
    // A long job keeps advancing: its last step counts, not its start.
    expect(dailyRunning({ started_ms: NOW - 5 * HOUR, stepped_ms: NOW - STALLED_MS + 1 }, NOW)).toBe(true);
    expect(dailyRunning({ started_ms: NOW - 5 * HOUR, stepped_ms: NOW - STALLED_MS }, NOW)).toBe(false);
    expect(
      backupNowRefusal({}, { ...idle, daily: { started_ms: NOW - DAY, stepped_ms: NOW - HOUR } }, 0, false, NOW),
      'a stalled daily job',
    ).toBeNull();
    expect(STALLED_MS).toBe(15 * MINUTE);
  });

  it('is queued once per run_id with its manual job: the same input answers the same run, another input is refused', async () => {
    const l = ledger();
    const queued = await run(l);
    expect(queued).toEqual({
      run_id: RUN_ID,
      op: 'backup_now',
      state: 'queued',
      code: null,
      started_at: iso(0),
      finished_at: null,
      effect_until: null,
      counters: {},
    });
    expect(l.calls).toEqual({ facts: 1, start: 1 });
    const job = l.store.job();
    expect(job).toEqual({ runId: RUN_ID, cursor: newBackup(NOW, 'manual'), attempts: 0, retryAt: null });
    expect(job?.cursor.prefix).toBe('manual/2026-10-14T093000Z/');
    expect(job?.cursor.prefix).toMatch(MANUAL_PREFIX);
    expect(await run(l, {}, NOW + MINUTE), 'idempotent: no second read, no second start').toEqual(queued);
    expect(l.calls).toEqual({ facts: 1, start: 1 });
    for (const other of [
      input({ reason: 'owner_request' }),
      input({ via: 'owner_home' }),
      input({ op: 'reboot_everything' }),
    ]) {
      expect(valid(await l.store.run(other, NOW + HOUR, l.host))).toEqual({
        run_id: RUN_ID,
        op: other.op,
        state: 'refused',
        code: 'run_id_reused',
        started_at: iso(HOUR),
        finished_at: iso(HOUR),
        effect_until: null,
        counters: {},
      });
    }
    expect(l.store.read(RUN_ID), 'the recorded run is unchanged').toEqual(queued);
    expect(l.store.read('op-2026-10-14-00000000'), 'a run this app never started').toBeNull();
  });

  it('reads the facts only for an operation it runs, and records nothing when the read or the Alarm fails', async () => {
    const l = ledger();
    expect(
      (await run(l, { run_id: 'op-2026-10-14-00000001', op: 'reboot_everything' })).code,
      'not an operation of this app',
    ).toBe('unknown_op');
    expect(l.calls).toEqual({ facts: 0, start: 0 });
    expect((await run(l, { run_id: 'op-2026-10-14-00000002', target: 'requests' })).code).toBe('invalid_argument');
    // The object's storage does not answer: the call fails (unavailable to Home), and nothing is recorded or started.
    l.facts = new Error('storage failure');
    await expect(l.store.run(input(), NOW, l.host)).rejects.toThrow('storage failure');
    l.facts = idle;
    l.startError = new Error('alarm failure');
    await expect(l.store.run(input(), NOW, l.host)).rejects.toThrow('alarm failure');
    expect(l.store.read(RUN_ID)).toBeNull();
    expect(l.store.job()).toBeNull();
    l.startError = null;
    expect((await run(l)).state, 'the next call starts it').toBe('queued');
  });

  it('records every refusal as a run that starts nothing, answered again for the same input', async () => {
    const cases: [string, Partial<BackupNowFacts>][] = [
      ['maintenance', { maintenance: true }],
      ['busy', { daily: { started_ms: NOW - HOUR, stepped_ms: NOW - 2000 } }],
      ['recent_backup', { lastComplete: NOW - 3 * HOUR }],
    ];
    for (const [code, facts] of cases) {
      const l = ledger();
      l.facts = { ...idle, ...facts };
      const refused = await run(l);
      expect(refused, code).toEqual({
        run_id: RUN_ID,
        op: 'backup_now',
        state: 'refused',
        code,
        started_at: iso(0),
        finished_at: iso(0),
        effect_until: null,
        counters: {},
      });
      expect(l.store.job(), code).toBeNull();
      l.facts = idle;
      expect(await run(l, {}, NOW + HOUR), code).toEqual(refused);
      expect(l.calls, code).toEqual({ facts: 1, start: 0 });
      expect(
        (await run(l, { run_id: 'op-2026-10-14-00000003' })).state,
        `${code}: refusals never count toward the daily limit`,
      ).toBe('queued');
    }
    // An open run keeps the next one out even on another UTC day.
    const l = ledger();
    await run(l);
    expect((await run(l, { run_id: 'op-2026-10-15-00000004' }, NOW + DAY)).code).toBe('busy');
  });

  it('follows its job as the Alarm steps it: queued, running, then succeeded with the copy counts', async () => {
    const l = ledger();
    const queued = await run(l);
    const job = l.store.job();
    if (!job) throw new Error('expected a job');
    // The first step failed: running, the same cursor tried again a minute later.
    l.store.retry(RUN_ID, 1, NOW + MINUTE);
    expect(valid(l.store.read(RUN_ID))).toEqual({ ...queued, state: 'running' });
    expect(l.store.job()).toEqual({ ...job, attempts: 1, retryAt: NOW + MINUTE });
    const next = { ...job.cursor, phase: 'metadata' as const, max_rowid: 42 };
    l.store.advance(RUN_ID, next);
    expect(l.store.job(), 'a step that succeeds resets the attempts and the wait').toEqual({
      runId: RUN_ID,
      cursor: next,
      attempts: 0,
      retryAt: null,
    });
    l.store.retry(RUN_ID, 1, NOW + 2 * MINUTE);
    expect(l.store.cleanup(), 'no cleanup while it runs').toBeNull();
    l.store.succeed(RUN_ID, counts, NOW + HOUR);
    const done = valid(l.store.read(RUN_ID));
    expect(done).toEqual({
      ...queued,
      state: 'succeeded',
      finished_at: iso(HOUR),
      counters: { requests: 42, bodies: 17, body_bytes: 123_456 },
    });
    expect(l.store.job()).toBeNull();
    expect(l.store.cleanup(), "the cleanup never inherits the job's wait").toEqual({
      runId: RUN_ID,
      attempts: 0,
      retryAt: null,
    });
    // Only the first end is recorded; a finished run answers as recorded, also another day.
    l.store.fail(RUN_ID, 'storage_error', NOW + 2 * HOUR);
    l.store.advance(RUN_ID, job.cursor);
    expect(valid(await l.store.run(input(), NOW + DAY, l.host))).toEqual(done);
  });

  it("fails with a step's own code, or storage_error for any other error", async () => {
    expect(
      ['backup_invalid_body_key', 'backup_metadata_page_missing', 'backup_retained_body_missing'].map((code) =>
        stepErrorCode(new Error(code)),
      ),
    ).toEqual(['backup_invalid_body_key', 'backup_metadata_page_missing', 'backup_retained_body_missing']);
    for (const error of [
      new Error('D1_ERROR: database is locked'),
      new Error('network'),
      'backup_retained_body_missing',
      null,
    ])
      expect(stepErrorCode(error), String(error)).toBe('storage_error');
    const l = ledger();
    const queued = await run(l);
    l.store.fail(RUN_ID, 'backup_retained_body_missing', NOW + 5 * MINUTE);
    expect(valid(l.store.read(RUN_ID))).toEqual({
      ...queued,
      state: 'failed',
      code: 'backup_retained_body_missing',
      finished_at: iso(5 * MINUTE),
    });
    expect(l.store.cleanup(), "a failed job's parts are cleaned up too").toEqual({
      runId: RUN_ID,
      attempts: 0,
      retryAt: null,
    });
  });

  it('starts at most once a UTC day, a failed run included', async () => {
    const l = ledger();
    await run(l);
    l.store.fail(RUN_ID, 'storage_error', NOW + HOUR);
    expect((await run(l, { run_id: 'op-2026-10-14-00000008' }, NOW + 2 * HOUR)).code).toBe('daily_cap');
    const tomorrow = Date.parse('2026-10-15T00:00:00.000Z');
    expect((await run(l, { run_id: 'op-2026-10-15-00000009' }, tomorrow)).state, 'the next UTC day').toBe('queued');
    expect(l.calls.start).toBe(2);
  });

  it('queues one of two runOps whose reads interleave and refuses the other, checking the ledger again as it records', async () => {
    const l = ledger();
    const gate = Promise.withResolvers<undefined>();
    const host: BackupNowHost = {
      facts: async () => {
        await gate.promise;
        return idle;
      },
      start: () => l.host.start(),
      maintenance: () => false,
    };
    const first = l.store.run(input(), NOW, host);
    const second = l.store.run(input({ run_id: 'op-2026-10-14-00000010' }), NOW, host);
    gate.resolve(undefined);
    const [a, b] = [valid(await first), valid(await second)];
    expect([a.state, b.state, b.code]).toEqual(['queued', 'refused', 'daily_cap']);
    expect(l.calls.start, 'both armed the Alarm; the refused one records no job').toBe(2);
    expect(l.store.job()?.runId).toBe(RUN_ID);
  });
});

describe('the cleanup after a manual copy', () => {
  it('keeps the newest complete manual copy and an open job, and deletes the rest', async () => {
    const l = ledger();
    expect(l.store.kept()).toEqual([]);
    await run(l);
    expect(l.store.kept(), 'an open job').toEqual(['manual/2026-10-14T093000Z/']);
    l.store.succeed(RUN_ID, counts, NOW + HOUR);
    expect(l.store.kept()).toEqual(['manual/2026-10-14T093000Z/']);
    l.store.cleaned(RUN_ID);
    // The next day's run fails: its own parts go, the older complete copy stays.
    const failed = 'op-2026-10-15-00000011';
    await run(l, { run_id: failed }, NOW + DAY);
    expect(l.store.kept()).toEqual(['manual/2026-10-14T093000Z/', 'manual/2026-10-15T093000Z/']);
    l.store.fail(failed, 'storage_error', NOW + DAY + MINUTE);
    expect(l.store.kept()).toEqual(['manual/2026-10-14T093000Z/']);
    l.store.cleaned(failed);
    // Then one succeeds: only it stays.
    const newest = 'op-2026-10-16-00000012';
    await run(l, { run_id: newest }, NOW + 2 * DAY);
    l.store.succeed(newest, counts, NOW + 2 * DAY + HOUR);
    expect(l.store.kept()).toEqual(['manual/2026-10-16T093000Z/']);
    expect(l.store.cleanup()).toEqual({ runId: newest, attempts: 0, retryAt: null });
  });

  it('stops after MANUAL_ATTEMPTS failed steps in a row, a step that deleted something resetting them', async () => {
    const l = ledger();
    await run(l);
    l.store.succeed(RUN_ID, counts, NOW + HOUR);
    l.store.cleanupFailed(RUN_ID, MANUAL_ATTEMPTS - 1, NOW + 2 * HOUR);
    expect(l.store.cleanup()).toEqual({ runId: RUN_ID, attempts: MANUAL_ATTEMPTS - 1, retryAt: NOW + 2 * HOUR });
    l.store.cleanupStepped(RUN_ID);
    expect(l.store.cleanup()).toEqual({ runId: RUN_ID, attempts: 0, retryAt: null });
    for (let attempt = 1; attempt < MANUAL_ATTEMPTS; attempt++)
      l.store.cleanupFailed(RUN_ID, attempt, NOW + 2 * HOUR + attempt * MINUTE);
    expect(l.store.cleanup()).toEqual({
      runId: RUN_ID,
      attempts: MANUAL_ATTEMPTS - 1,
      retryAt: NOW + 2 * HOUR + (MANUAL_ATTEMPTS - 1) * MINUTE,
    });
    l.store.cleanupFailed(RUN_ID, MANUAL_ATTEMPTS, NOW + 3 * HOUR);
    expect(l.store.cleanup(), 'the next cleanup or the daily prune deletes what is left').toBeNull();
    expect(valid(l.store.read(RUN_ID)).state, 'the run is unchanged').toBe('succeeded');
  });
});

/** A RouterEngine as manualStep sees it: the test scripts its steps and prunes, and reads what it was asked. */
function manualHost() {
  const calls = {
    steps: [] as BackupCursor[],
    prunes: [] as string[][],
    completes: [] as [number, BackupCounts][],
    wakes: [] as number[],
  };
  const script: Pick<ManualStepHost, 'step' | 'prune' | 'complete'> = {
    step: () => Promise.reject(new Error('network')),
    prune: () => Promise.resolve(false),
    complete: () => Promise.resolve(),
  };
  const host: ManualStepHost = {
    step: (cursor) => {
      calls.steps.push(cursor);
      return script.step(cursor);
    },
    prune: (kept) => {
      calls.prunes.push([...kept]);
      return script.prune(kept);
    },
    complete: (time, copied) =>
      script.complete(time, copied).then(() => {
        calls.completes.push([time, copied]);
      }),
    wakeAt: (time) => {
      calls.wakes.push(time);
      return Promise.resolve();
    },
  };
  return { calls, script, host };
}
/** A clock that reads `time`. */
const clock = (time: number) => () => time;
const failWith = (message: string) => () => Promise.reject(new Error(message));
/** A step that moved the copy on (the cursor's next phase). */
const stepped = (cursor: BackupCursor): Promise<BackupStep> =>
  Promise.resolve({ next: { ...cursor, phase: 'metadata', max_rowid: 42 }, finished: false, counts: cursor.counts });

describe("the Alarm's manual step", () => {
  it("tries a failed step again a minute later and fails the run with the step's code after MANUAL_ATTEMPTS", async () => {
    const l = ledger();
    const queued = await run(l);
    const m = manualHost();
    m.script.step = failWith('backup_retained_body_missing');
    let now = NOW;
    for (let attempt = 1; attempt < MANUAL_ATTEMPTS; attempt++) {
      expect(await manualStep(l.store, m.host, clock(now)), `attempt ${attempt}`).toBe(true);
      expect(valid(l.store.read(RUN_ID)).state, `attempt ${attempt}`).toBe('running');
      expect(l.store.job(), `attempt ${attempt}`).toMatchObject({ attempts: attempt, retryAt: now + MANUAL_RETRY_MS });
      expect(m.calls.wakes.at(-1), `attempt ${attempt}`).toBe(now + MANUAL_RETRY_MS);
      now += MANUAL_RETRY_MS;
    }
    expect(await manualStep(l.store, m.host, clock(now))).toBe(true);
    expect(valid(l.store.read(RUN_ID))).toEqual({
      ...queued,
      state: 'failed',
      code: 'backup_retained_body_missing',
      finished_at: iso(now - NOW),
    });
    expect(m.calls.wakes.at(-1), 'its cleanup a second later').toBe(now + NEXT_STEP_MS);
    expect(m.calls.steps, 'every attempt tried the same cursor').toEqual(
      Array.from({ length: MANUAL_ATTEMPTS }, () => newBackup(NOW, 'manual')),
    );
    expect(m.calls.completes, 'no complete backup').toEqual([]);
    expect(l.store.job()).toBeNull();
    expect(l.store.cleanup()).toEqual({ runId: RUN_ID, attempts: 0, retryAt: null });

    // Any other error is storage_error.
    const other = ledger();
    await run(other);
    const n = manualHost();
    for (let attempt = 0; attempt < MANUAL_ATTEMPTS; attempt++)
      await manualStep(other.store, n.host, clock(NOW + attempt * MANUAL_RETRY_MS));
    expect(valid(other.store.read(RUN_ID))).toMatchObject({ state: 'failed', code: 'storage_error' });
  });

  it('takes no step and counts no attempt on an Alarm before the retry time (a conversation deadline, the daily cron)', async () => {
    const l = ledger();
    await run(l);
    const m = manualHost();
    expect(await manualStep(l.store, m.host, clock(NOW))).toBe(true);
    const retryAt = NOW + MANUAL_RETRY_MS;
    for (const early of [NOW + 1, NOW + NEXT_STEP_MS, retryAt - 1]) {
      expect(await manualStep(l.store, m.host, clock(early)), String(early - NOW)).toBe(true);
      expect(m.calls.wakes.at(-1), 'the Alarm is armed for the retry again').toBe(retryAt);
    }
    expect(m.calls.steps).toHaveLength(1);
    expect(l.store.job()).toMatchObject({ attempts: 1, retryAt });
    expect(retryWait({ retryAt }, retryAt - 1)).toBe(retryAt);
    expect(retryWait({ retryAt }, retryAt)).toBeNull();
    expect(retryWait({ retryAt: null }, NOW)).toBeNull();
    // At the retry time the step is tried; it succeeds, which clears the attempts and the wait.
    m.script.step = stepped;
    expect(await manualStep(l.store, m.host, clock(retryAt))).toBe(true);
    expect(m.calls.steps).toHaveLength(2);
    expect(l.store.job()).toMatchObject({ attempts: 0, retryAt: null, cursor: { phase: 'metadata', max_rowid: 42 } });
    expect(m.calls.wakes.at(-1)).toBe(retryAt + NEXT_STEP_MS);
  });

  it('records the complete backup before the run succeeds, then cleans up and hands the Alarm to the daily job', async () => {
    const l = ledger();
    const queued = await run(l);
    const m = manualHost();
    const last = (cursor: BackupCursor): Promise<BackupStep> =>
      Promise.resolve({ next: null, finished: true, counts: { ...cursor.counts, ...counts } });
    m.script.step = last;
    // The record fails: the Alarm throws (the platform retries it), the run has not succeeded and the same last step is
    // taken again.
    m.script.complete = () => Promise.reject(new Error('storage failure'));
    await expect(manualStep(l.store, m.host, clock(NOW))).rejects.toThrow('storage failure');
    expect(valid(l.store.read(RUN_ID)).state).toBe('queued');
    m.script.complete = () => Promise.resolve();
    expect(await manualStep(l.store, m.host, clock(NOW + MINUTE))).toBe(true);
    expect(m.calls.completes).toEqual([[NOW + MINUTE, counts]]);
    expect(valid(l.store.read(RUN_ID))).toEqual({
      ...queued,
      state: 'succeeded',
      finished_at: iso(MINUTE),
      counters: counts,
    });
    // The cleanup: two prunes that deleted something, then one that found nothing left.
    let left = 2;
    m.script.prune = () => Promise.resolve(left-- > 0);
    for (let index = 0; index < 3; index++)
      expect(await manualStep(l.store, m.host, clock(NOW + 2 * MINUTE))).toBe(true);
    expect(m.calls.prunes).toEqual(Array.from({ length: 3 }, () => ['manual/2026-10-14T093000Z/']));
    expect(l.store.cleanup()).toBeNull();
    const wakes = m.calls.wakes.length;
    expect(await manualStep(l.store, m.host, clock(NOW + 3 * MINUTE)), "the daily job's turn").toBe(false);
    expect(m.calls.wakes, 'it arms nothing').toHaveLength(wakes);
  });

  it("cleans up a failed run's parts keeping the older complete copy, and stops after MANUAL_ATTEMPTS failed prunes", async () => {
    const l = ledger();
    await run(l);
    l.store.succeed(RUN_ID, counts, NOW + HOUR);
    l.store.cleaned(RUN_ID);
    const failed = 'op-2026-10-15-00000013';
    await run(l, { run_id: failed }, NOW + DAY);
    l.store.fail(failed, 'backup_metadata_page_missing', NOW + DAY + MINUTE);
    const m = manualHost();
    m.script.prune = failWith('synthetic_list_failure');
    let now = NOW + DAY + 2 * MINUTE;
    // Failed prunes are a minute apart; an early Alarm tries none. One that deleted something resets the count.
    for (let attempt = 1; attempt < MANUAL_ATTEMPTS; attempt++) {
      expect(await manualStep(l.store, m.host, clock(now))).toBe(true);
      expect(l.store.cleanup(), `attempt ${attempt}`).toEqual({
        runId: failed,
        attempts: attempt,
        retryAt: now + MANUAL_RETRY_MS,
      });
      expect(await manualStep(l.store, m.host, clock(now + 1))).toBe(true);
      expect(m.calls.prunes, `attempt ${attempt}: none early`).toHaveLength(attempt);
      now += MANUAL_RETRY_MS;
    }
    m.script.prune = () => Promise.resolve(true);
    await manualStep(l.store, m.host, clock(now));
    expect(l.store.cleanup()).toEqual({ runId: failed, attempts: 0, retryAt: null });
    m.script.prune = failWith('synthetic_list_failure');
    for (let attempt = 1; attempt <= MANUAL_ATTEMPTS; attempt++) {
      now += MANUAL_RETRY_MS;
      expect(await manualStep(l.store, m.host, clock(now))).toBe(true);
    }
    expect(l.store.cleanup(), 'the next cleanup or the daily prune deletes what is left').toBeNull();
    expect(
      m.calls.prunes.every((kept) => kept.length === 1 && kept[0] === 'manual/2026-10-14T093000Z/'),
      'only the older complete copy is kept',
    ).toBe(true);
    expect(valid(l.store.read(failed))).toMatchObject({ state: 'failed', code: 'backup_metadata_page_missing' });
    expect(await manualStep(l.store, m.host, clock(now + MANUAL_RETRY_MS)), "then it is the daily job's turn").toBe(
      false,
    );
  });
});

describe('the ledger', () => {
  /** Rows written straight into the ledger: finished runs, or refused ones. */
  function seed(
    l: Ledger,
    rows: { kind: 'refused' | 'succeeded'; count: number; at: number; prefix: string; cleanup?: number },
  ): void {
    const { kind, count, at, prefix, cleanup = 0 } = rows;
    const insert = l.db.prepare(
      'INSERT INTO op_runs(run_id,input,op,day,started_at,job,outcome,code,finished_at,cleanup) VALUES(?,?,?,?,?,?,?,?,?,?)',
    );
    for (let index = 0; index < count; index++) {
      insert.run(
        `${prefix}-${String(index).padStart(8, '0')}`,
        '{}',
        'backup_now',
        '2026-01-01',
        at,
        1,
        kind,
        kind === 'refused' ? 'busy' : null,
        at,
        cleanup,
      );
    }
  }
  const count = (l: Ledger, where: string) =>
    (l.db.prepare(`SELECT count(*) n FROM op_runs WHERE ${where}`).get() as { n: number }).n;

  it('forgets refused runs after a day and finished ones 30 days after they started; open ones and a pending cleanup stay', async () => {
    const l = ledger();
    seed(l, { kind: 'refused', count: 3, at: NOW - REFUSED_RETENTION_MS - 1, prefix: 'op-old-refused' });
    seed(l, { kind: 'refused', count: 2, at: NOW - REFUSED_RETENTION_MS + 1, prefix: 'op-new-refused' });
    seed(l, { kind: 'succeeded', count: 4, at: NOW - RUN_RETENTION_MS - 1, prefix: 'op-old-finished' });
    seed(l, { kind: 'succeeded', count: 1, at: NOW - RUN_RETENTION_MS - 1, prefix: 'op-old-cleaning', cleanup: 1 });
    seed(l, { kind: 'succeeded', count: 1, at: NOW - RUN_RETENTION_MS + 1, prefix: 'op-new-finished' });
    // An open run from long ago is never pruned.
    l.db
      .prepare('INSERT INTO op_runs(run_id,input,op,day,started_at,cursor) VALUES(?,?,?,?,?,?)')
      .run(
        'op-open-00000000',
        '{}',
        'backup_now',
        '2026-01-01',
        NOW - 60 * DAY,
        JSON.stringify(newBackup(NOW - 60 * DAY, 'manual')),
      );
    expect((await run(l)).code, 'the open run keeps this one out').toBe('busy');
    expect([count(l, "outcome='refused'"), count(l, "outcome='succeeded'"), count(l, 'outcome IS NULL')]).toEqual([
      3, 2, 1,
    ]);
    expect(l.store.read('op-old-finished-00000000')).toBeNull();
    expect(valid(l.store.read('op-old-cleaning-00000000')).state).toBe('succeeded');
    expect(valid(l.store.read('op-new-finished-00000000')).state).toBe('succeeded');
  });

  it('bounds started and refused runs apart, so refusals never block a run that may start', async () => {
    const full = ledger();
    seed(full, { kind: 'refused', count: MAX_REFUSED, at: NOW - HOUR, prefix: 'op-refused' });
    full.facts = { ...idle, maintenance: true };
    await expect(full.store.run(input(), NOW, full.host)).rejects.toThrow(/^unavailable$/);
    full.facts = idle;
    expect((await run(full)).state, 'a run that may start still starts').toBe('queued');

    const busy = ledger();
    seed(busy, { kind: 'succeeded', count: MAX_RUNS, at: NOW - HOUR, prefix: 'op-started' });
    await expect(busy.store.run(input(), NOW, busy.host)).rejects.toThrow(/^unavailable$/);
    expect(busy.store.read(RUN_ID)).toBeNull();
    expect(busy.store.job(), 'no job without its run').toBeNull();
    busy.facts = { ...idle, maintenance: true };
    expect((await run(busy)).code, 'a refusal is still recorded').toBe('maintenance');
  });
});
