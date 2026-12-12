/**
 * ops.catalog.v1, the links app's side, in Node: links/app.toml's `[[operations]]` (tools/service-catalog) against the
 * operation table the code runs and the capability its status reports; backup_now's refusals and their order; the run
 * ledger (src/ops-catalog.ts) on node:sqlite: idempotency, the states a run goes through as the Alarm reports its job,
 * the daily limit, pruning and its bounds; the error mapping of the Ops entrypoint; and the order the LinksBackup object
 * runs its Alarm and runOp in (src/serial.ts), which keeps both limits under concurrency. Every run it answers is read
 * back strictly with the contract's rules (proto/ops/catalog/v1/op_catalog.proto). test/runtime/ops-catalog.test.ts
 * runs backup_now through the real entrypoint and the object's Alarm in workerd; test/runtime/backup.test.ts the manual
 * job.
 */
import { readFileSync } from 'node:fs';
import { DatabaseSync } from 'node:sqlite';
import { URL as NodeURL } from 'node:url';
import { OpRunSchema } from '@ziyixi/proto/ops/catalog/v1/op_catalog_pb';
import type * as catalog from '@ziyixi/proto/ops/catalog/v1/op_catalog_wire';
import { fromWire } from '@ziyixi/proto/wire-json';
import { parse } from 'smol-toml';
import { describe, expect, it } from 'vitest';
import type { BackupRun, ManualEnd } from '../src/backup-runner.ts';
import {
  backupNowRefusal,
  MAX_REFUSED,
  MAX_RUNS,
  OP_CATALOG_ERROR_CODES,
  OPERATION_TABLE,
  OPERATIONS,
  opsCall,
  OpRunStore,
  parseRunId,
  parseRunOpInput,
  RECENT_BACKUP_MS,
  REFUSED_RETENTION_MS,
  RUN_RETENTION_MS,
  type BackupNowHost,
  type BackupNowState,
} from '../src/ops-catalog.ts';
import { LINKS_CAPABILITIES } from '../src/ops-status.ts';
import { serial } from '../src/serial.ts';

const NOW = Date.parse('2026-10-28T12:00:00.000Z');
const HOUR = 3_600_000;
const DAY = 24 * HOUR;
const RUN_ID = 'op-2026-10-28-5e1d0c3a';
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

/** A ledger with a backup_now host whose state.json facts the test sets, recording what the ledger asked of it. */
function ledger(configured = true) {
  const { db, storage: surface } = storage();
  const calls = { state: 0, start: 0 };
  const value = {
    db,
    calls,
    state: { busy: false, lastComplete: null } as BackupNowState | Error,
    startError: null as Error | null,
    store: new OpRunStore(surface),
    host: undefined as unknown as BackupNowHost,
  };
  value.host = {
    configured,
    state: () => {
      calls.state += 1;
      return value.state instanceof Error ? Promise.reject(value.state) : Promise.resolve(value.state);
    },
    start: () => {
      calls.start += 1;
      return value.startError ? Promise.reject(value.startError) : Promise.resolve();
    },
  };
  return value;
}
type Ledger = ReturnType<typeof ledger>;
const run = async (l: Ledger, fields: Record<string, unknown> = {}, now = NOW) =>
  valid(await l.store.run(input(fields), now, l.host));
const end = (fields: Partial<ManualEnd> = {}): ManualEnd => ({
  run_id: RUN_ID,
  outcome: 'succeeded',
  code: '',
  finished_at: NOW + HOUR,
  rows: 1200,
  bytes: 34_000,
  ...fields,
});
const report = (fields: Partial<BackupRun> = {}): BackupRun => ({ step: 'export', next: NOW + HOUR, ...fields });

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
  }
  const manifest = parse(readFileSync(new NodeURL('../../app.toml', import.meta.url), 'utf8')) as unknown as {
    operations_test: string;
    operations: Declared[];
    entries: { status: { type: string; guard: boolean } }[];
  };

  it('are exactly the ones this code runs, with the facts it enforces (capability op_catalog, no guard)', async () => {
    expect(manifest.operations_test, 'the catalog names this test').toBe('links/worker/test/ops-catalog.test.ts');
    const runs = manifest.operations.filter((op) => op.method === 'run_op');
    expect(runs.map((op) => op.id)).toEqual(OPERATIONS);
    expect(LINKS_CAPABILITIES, 'Home calls only an app whose status has op_catalog').toContain('op_catalog');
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
      // T1 without an approval: it calls no model and no outside source.
      expect(op.cost, op.id).toEqual({ source_requests: 0, model_microusd: 0 });
    }
    // No guard: no shed, and the entry Home reaches says so.
    expect(manifest.operations.filter((op) => op.method === 'set_guard')).toEqual([]);
    expect(LINKS_CAPABILITIES).not.toContain('guard');
    expect(manifest.entries.map((entry) => entry.status)).toMatchObject([{ type: 'ops_v1', guard: false }]);

    // What the table says is what the code does: backup_now takes no target and no until, starts once a UTC day, from
    // whoever asks.
    const { perUtcDay } = OPERATION_TABLE.backup_now;
    const idle = { busy: false, lastComplete: null };
    expect(
      backupNowRefusal({ target: 'namespace-1' }, { configured: true, startedToday: 0, open: false }, idle, NOW),
    ).toBe('invalid_argument');
    expect(backupNowRefusal({ until: iso(HOUR) }, { configured: true, startedToday: 0, open: false }, idle, NOW)).toBe(
      'invalid_argument',
    );
    expect(backupNowRefusal({}, { configured: true, startedToday: perUtcDay - 1, open: false }, idle, NOW)).toBeNull();
    expect(backupNowRefusal({}, { configured: true, startedToday: perUtcDay, open: false }, idle, NOW)).toBe(
      'daily_cap',
    );
    for (const via of ['home', 'agent', 'owner_mcp', 'owner_home'])
      expect((await run(ledger(), { via })).state, via).toBe('queued');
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
      input({ until: '2026-10-28T13:00:00+01:00' }),
      input({ target: 'a b' }),
      input({ extra: 1 }),
      without('target'),
      without('via'),
    ]) {
      expect(() => parseRunOpInput(value), JSON.stringify(value)).toThrow(/^invalid_input$/);
    }
    expect(parseRunId(RUN_ID)).toBe(RUN_ID);
    for (const value of [null, '', 'short', 'op 2026', 'OP-2026-10-28', 'a'.repeat(65), 42])
      expect(() => parseRunId(value), String(value)).toThrow(/^invalid_input$/);
  });

  it('rejects only with ops-v1 codes, and getOpRun also with not_found', async () => {
    const failing = (message: string) => () => Promise.reject(new Error(message));
    await expect(opsCall(failing('invalid_input'))).rejects.toThrow(/^invalid_input$/);
    // A storage error (which may name SQL or a key) is unavailable; not_found only where getOpRun allows it.
    await expect(opsCall(failing('D1_ERROR: no such table: op_runs'))).rejects.toThrow(/^unavailable$/);
    await expect(opsCall(failing('not_found'))).rejects.toThrow(/^unavailable$/);
    await expect(opsCall(failing('not_found'), OP_CATALOG_ERROR_CODES)).rejects.toThrow(/^not_found$/);
    expect(await opsCall(() => Promise.resolve(7))).toBe(7);
  });
});

describe('backup_now', () => {
  it('is refused in order: argument, bucket, daily limit, a job running or due, a recent complete backup', () => {
    const idle: BackupNowState = { busy: false, lastComplete: null };
    const refusal = (
      request = {},
      configured = true,
      started = 0,
      open = false,
      backup: BackupNowState | null = idle,
    ) => backupNowRefusal(request, { configured, startedToday: started, open }, backup, NOW);
    expect(refusal()).toBeNull();
    expect(refusal({ target: 'x' }, false, 1, true, { busy: true, lastComplete: NOW })).toBe('invalid_argument');
    expect(refusal({}, false, 1, true, { busy: true, lastComplete: NOW })).toBe('backup_unconfigured');
    expect(refusal({}, true, 1, true, { busy: true, lastComplete: NOW })).toBe('daily_cap');
    expect(refusal({}, true, 0, true, { busy: false, lastComplete: NOW })).toBe('busy');
    expect(refusal({}, true, 0, false, { busy: true, lastComplete: NOW })).toBe('busy');
    expect(refusal({}, true, 0, false, { busy: false, lastComplete: NOW - HOUR })).toBe('recent_backup');
    expect(refusal({}, true, 0, false, { busy: false, lastComplete: NOW - RECENT_BACKUP_MS + 1 })).toBe(
      'recent_backup',
    );
    expect(
      refusal({}, true, 0, false, { busy: false, lastComplete: NOW - RECENT_BACKUP_MS }),
      'a backup exactly that old allows a new one',
    ).toBeNull();
    // state.json not read yet: its rules wait for it.
    expect(refusal({}, true, 0, false, null)).toBeNull();
    expect(RECENT_BACKUP_MS).toBe(20 * HOUR);
  });

  it('is queued once per run_id: the same input answers the same run, another input is refused', async () => {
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
    expect(l.calls).toEqual({ state: 1, start: 1 });
    expect(l.store.queued()).toBe(RUN_ID);
    expect(await run(l, {}, NOW + 60_000), 'idempotent: no second read, no second start').toEqual(queued);
    expect(l.calls).toEqual({ state: 1, start: 1 });
    for (const other of [
      input({ reason: 'owner_request' }),
      input({ via: 'owner_home' }),
      input({ op: 'scan_sizes' }),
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
    expect(l.store.read('op-2026-10-28-00000000'), 'a run this app never started').toBeNull();
  });

  it('reads state.json only for a run every other rule lets start, and records nothing when the read or the Alarm fails', async () => {
    const refused = ledger(false);
    expect((await run(refused)).code).toBe('backup_unconfigured');
    const l = ledger();
    expect((await run(l, { run_id: 'op-2026-10-28-00000001', op: 'reboot_everything' })).code).toBe('unknown_op');
    expect((await run(l, { run_id: 'op-2026-10-28-00000002', target: 'links' })).code).toBe('invalid_argument');
    expect([refused.calls, l.calls]).toEqual([
      { state: 0, start: 0 },
      { state: 0, start: 0 },
    ]);
    // R2 does not answer: the call fails (unavailable to Home), and nothing is recorded or started.
    l.state = new Error('R2 failure');
    await expect(l.store.run(input(), NOW, l.host)).rejects.toThrow('R2 failure');
    l.state = { busy: false, lastComplete: null };
    l.startError = new Error('storage failure');
    await expect(l.store.run(input(), NOW, l.host)).rejects.toThrow('storage failure');
    expect(l.store.read(RUN_ID)).toBeNull();
    expect(l.calls).toEqual({ state: 2, start: 1 });
    l.startError = null;
    expect((await run(l)).state, 'the next call starts it').toBe('queued');
  });

  it('records every refusal as a run that starts nothing, answered again for the same input', async () => {
    const cases: [string, BackupNowState][] = [
      ['busy', { busy: true, lastComplete: null }],
      ['recent_backup', { busy: false, lastComplete: NOW - 3 * HOUR }],
    ];
    for (const [code, state] of cases) {
      const l = ledger();
      l.state = state;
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
      l.state = { busy: false, lastComplete: null };
      expect(await run(l, {}, NOW + HOUR), code).toEqual(refused);
      expect(l.calls, code).toEqual({ state: 1, start: 0 });
      expect(
        (await run(l, { run_id: 'op-2026-10-28-00000003' })).state,
        `${code}: refusals never count toward the daily limit`,
      ).toBe('queued');
    }
    // An open run (queued, its job not started yet) keeps the next one out even on another UTC day.
    const l = ledger();
    await run(l);
    expect((await run(l, { run_id: 'op-2026-10-29-00000004' }, NOW + DAY)).code).toBe('busy');
  });

  it('follows its job as the Alarm reports it: queued, running, then succeeded with the backup counters', async () => {
    const l = ledger();
    const queued = await run(l);
    // Another (scheduled) job still runs: the run stays queued.
    l.store.settle(report(), NOW + 60_000);
    expect(valid(l.store.read(RUN_ID)).state).toBe('queued');
    l.store.settle(report({ step: 'plan', manual_job: RUN_ID }), NOW + 120_000);
    expect(valid(l.store.read(RUN_ID))).toEqual({ ...queued, state: 'running' });
    expect(l.store.queued(), 'the Alarm starts it only once').toBeNull();
    l.store.settle(
      report({ manual_job: RUN_ID, manual_end: end({ run_id: 'op-2026-10-27-00000009' }) }),
      NOW + 180_000,
    );
    expect(valid(l.store.read(RUN_ID)).state, "another run's end").toBe('running');
    l.store.settle(report({ step: 'finish', manual_end: end() }), NOW + 2 * HOUR);
    const done = valid(l.store.read(RUN_ID));
    expect(done).toEqual({
      ...queued,
      state: 'succeeded',
      finished_at: iso(HOUR),
      counters: { rows: 1200, bytes: 34_000 },
    });
    // Only the first end is recorded; a finished run answers as recorded, also another day.
    l.store.settle(report({ step: 'idle', manual_end: end({ outcome: 'failed', code: 'storage_error' }) }), NOW + DAY);
    expect(valid(await l.store.run(input(), NOW + DAY, l.host))).toEqual(done);
  });

  it("fails with the job's code, backup_failed for one that is not a code, run_lost for a job gone without its end", async () => {
    const l = ledger();
    const queued = await run(l);
    l.store.settle(report({ manual_job: RUN_ID }), NOW);
    l.store.settle(
      report({ manual_end: end({ outcome: 'failed', code: 'storage_error', rows: 0, bytes: 0 }) }),
      NOW + HOUR,
    );
    expect(valid(l.store.read(RUN_ID))).toEqual({
      ...queued,
      state: 'failed',
      code: 'storage_error',
      finished_at: iso(HOUR),
    });

    const other = 'op-2026-10-29-00000005';
    await run(l, { run_id: other }, NOW + DAY);
    l.store.settle(report({ manual_end: end({ run_id: other, outcome: 'failed', code: 'Not a code' }) }), NOW + DAY);
    expect(valid(l.store.read(other)).code).toBe('backup_failed');

    // Its job started, then state.json named neither it nor its end (lost or replaced): failed, once and for good.
    const lost = 'op-2026-10-30-00000006';
    await run(l, { run_id: lost }, NOW + 2 * DAY);
    l.store.settle(report({ manual_job: lost }), NOW + 2 * DAY);
    l.store.settle(report({ step: 'idle' }), NOW + 2 * DAY + 5000);
    const failed = valid(l.store.read(lost));
    expect([failed.state, failed.code, failed.finished_at]).toEqual(['failed', 'run_lost', iso(2 * DAY + 5000)]);
    l.store.settle(report({ step: 'finish', manual_end: end({ run_id: lost }) }), NOW + 3 * DAY);
    expect(l.store.read(lost)).toEqual(failed);

    // Without the bucket, a queued run never starts: backup_unconfigured.
    const unbound = 'op-2026-10-31-00000007';
    await run(l, { run_id: unbound }, NOW + 3 * DAY);
    l.store.settle({ step: 'unbound' }, NOW + 3 * DAY + 1000);
    expect(valid(l.store.read(unbound))).toMatchObject({
      state: 'failed',
      code: 'backup_unconfigured',
      finished_at: iso(3 * DAY + 1000),
    });
  });

  it('starts at most once a UTC day, a failed run included', async () => {
    const l = ledger();
    await run(l);
    l.store.settle(report({ manual_end: end({ outcome: 'failed', code: 'storage_error' }) }), NOW + HOUR);
    expect((await run(l, { run_id: 'op-2026-10-28-00000008' }, NOW + 2 * HOUR)).code).toBe('daily_cap');
    const tomorrow = Date.parse('2026-10-29T00:00:00.000Z');
    expect((await run(l, { run_id: 'op-2026-10-29-00000009' }, tomorrow)).state, 'the next UTC day').toBe('queued');
    expect(l.calls.start).toBe(2);
  });
});

describe('the ledger', () => {
  /** Rows written straight into the ledger: finished runs, or refused ones. */
  function seed(l: Ledger, kind: 'refused' | 'succeeded', count: number, at: number, prefix: string): void {
    const insert = l.db.prepare(
      'INSERT INTO op_runs(run_id,input,op,day,started_at,job,outcome,code,finished_at) VALUES(?,?,?,?,?,?,?,?,?)',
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
      );
    }
  }
  const count = (l: Ledger, where: string) =>
    (l.db.prepare(`SELECT count(*) n FROM op_runs WHERE ${where}`).get() as { n: number }).n;

  it('forgets refused runs after a day and finished ones 30 days after they started; open ones stay', async () => {
    const l = ledger();
    seed(l, 'refused', 3, NOW - REFUSED_RETENTION_MS - 1, 'op-old-refused');
    seed(l, 'refused', 2, NOW - REFUSED_RETENTION_MS + 1, 'op-new-refused');
    seed(l, 'succeeded', 4, NOW - RUN_RETENTION_MS - 1, 'op-old-finished');
    seed(l, 'succeeded', 1, NOW - RUN_RETENTION_MS + 1, 'op-new-finished');
    // An open run from long ago (its job still queued) is never pruned.
    l.db
      .prepare('INSERT INTO op_runs(run_id,input,op,day,started_at) VALUES(?,?,?,?,?)')
      .run('op-open-00000000', '{}', 'backup_now', '2026-01-01', NOW - 60 * DAY);
    expect((await run(l)).code, 'the open run keeps this one out').toBe('busy');
    expect([count(l, "outcome='refused'"), count(l, "outcome='succeeded'"), count(l, 'outcome IS NULL')]).toEqual([
      3, 1, 1,
    ]);
    expect(l.store.read('op-old-finished-00000000')).toBeNull();
    expect(valid(l.store.read('op-new-finished-00000000')).state).toBe('succeeded');
  });

  it('bounds started and refused runs apart, so refusals never block a run that may start', async () => {
    const full = ledger();
    seed(full, 'refused', MAX_REFUSED, NOW - HOUR, 'op-refused');
    full.state = { busy: true, lastComplete: null };
    await expect(full.store.run(input(), NOW, full.host)).rejects.toThrow(/^unavailable$/);
    full.state = { busy: false, lastComplete: null };
    expect((await run(full)).state, 'a run that may start still starts').toBe('queued');

    const busy = ledger();
    seed(busy, 'succeeded', MAX_RUNS, NOW - HOUR, 'op-started');
    await expect(busy.store.run(input(), NOW, busy.host)).rejects.toThrow(/^unavailable$/);
    expect(busy.store.read(RUN_ID)).toBeNull();
    busy.state = { busy: true, lastComplete: null };
    expect((await run(busy)).code, 'a refusal is still recorded').toBe('busy');
  });
});

/** Lets every callback that can run now run. */
const settled = () => new Promise((resolve) => setTimeout(resolve, 0));

describe("the object's turn (serial)", () => {
  it('runs each work once every one before it ended, a rejected one included', async () => {
    const serially = serial();
    const order: string[] = [];
    const first = Promise.withResolvers<string>();
    const a = serially(() => {
      order.push('a');
      return first.promise;
    });
    const b = serially(() => {
      order.push('b');
      return Promise.resolve('b');
    });
    await settled();
    expect(order, 'b waits for a').toEqual(['a']);
    first.resolve('a');
    expect([await a, await b]).toEqual(['a', 'b']);

    const failing = Promise.withResolvers<string>();
    const c = serially(() => failing.promise);
    const d = serially(() => {
      order.push('d');
      return Promise.resolve('d');
    });
    await settled();
    expect(order, 'd waits for c').toEqual(['a', 'b']);
    failing.reject(new Error('Synthetic failure'));
    await expect(c, "c's caller sees its rejection").rejects.toThrow('Synthetic failure');
    expect(await d, 'the next work still runs').toBe('d');
  });

  it("keeps runOp out while the Alarm's run waits for R2, so the Alarm that run sets never replaces runOp's", async () => {
    const l = ledger();
    const serially = serial();
    const events: string[] = [];
    const host: BackupNowHost = {
      configured: true,
      state: () => {
        events.push('runOp reads state.json');
        return l.host.state();
      },
      start: () => {
        events.push('runOp arms the Alarm at now');
        return l.host.start();
      },
    };
    // The Alarm's run: no queued run when it starts, then it waits for state.json and sets its next Alarm.
    const r2 = Promise.withResolvers<undefined>();
    const alarm = serially(async () => {
      const queued = l.store.queued();
      await r2.promise;
      l.store.settle(report({ step: 'idle', next: NOW + 6 * HOUR }), NOW);
      events.push(`the Alarm's run sets its next Alarm (queued ${String(queued)})`);
    });
    const op = serially(() => l.store.run(input(), NOW, host));
    await settled();
    expect(events, 'runOp waits for the Alarm run').toEqual([]);
    r2.resolve(undefined);
    expect(valid(await op).state).toBe('queued');
    await alarm;
    // runOp's Alarm comes last: the queued run starts at the next run, not at the run's next slot.
    expect(events).toEqual([
      "the Alarm's run sets its next Alarm (queued null)",
      'runOp reads state.json',
      'runOp arms the Alarm at now',
    ]);
    expect(l.store.queued()).toBe(RUN_ID);
  });

  it('queues one of two runOps sent at once and refuses the other with daily_cap, reading state.json once', async () => {
    const l = ledger();
    const serially = serial();
    const second = 'op-2026-10-28-00000010';
    const [first, other] = await Promise.all([
      serially(() => l.store.run(input(), NOW, l.host)),
      serially(() => l.store.run(input({ run_id: second }), NOW, l.host)),
    ]);
    expect([valid(first).state, valid(other).state, other.code]).toEqual(['queued', 'refused', 'daily_cap']);
    expect(l.calls).toEqual({ state: 1, start: 1 });
  });
});
