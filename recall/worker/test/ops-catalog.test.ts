/**
 * ops.catalog.v1, recall's side, in Node: recall/app.toml's `[[operations]]` (tools/service-catalog) against the
 * operation table the code runs and the capability its status reports; archive_sync_now's refusals and their order;
 * the archive facts it decides by (backup.ts) from meta rows; the run ledger (src/ops-catalog.ts) on RecallState's
 * schema in node:sqlite: idempotency, the states a run goes through as the alarm's passes report, the daily limit,
 * pruning and its bounds; and the error mapping of the Ops entrypoint. Every run it answers is read back strictly with the contract's rules
 * (proto/ops/catalog/v1/op_catalog.proto). test/runtime/ops-catalog.test.ts runs archive_sync_now through the real
 * entrypoint, RecallState's alarm and a fake Dropbox in workerd, with the rows it reads and writes.
 */
import { readFileSync } from 'node:fs';
import { URL as NodeURL } from 'node:url';
import { OpRunSchema } from '@ziyixi/proto/ops/catalog/v1/op_catalog_pb';
import type * as catalog from '@ziyixi/proto/ops/catalog/v1/op_catalog_wire';
import { fromWire } from '@ziyixi/proto/wire-json';
import { parse } from 'smol-toml';
import { describe, expect, it } from 'vitest';
import { dropboxAllows, passFailure, skipBackoff, syncFacts } from '../src/backup.ts';
import { DAY, HOUR, MINUTE } from '../src/limits.ts';
import {
  activePause,
  archiveSyncRefusal,
  MAX_REFUSED,
  MAX_RUNS,
  OP_CATALOG_ERROR_CODES,
  OPERATION_TABLE,
  OPERATIONS,
  opsCall,
  OpRunStore,
  parseRunId,
  parseRunOpInput,
  pauseRefusal,
  REFUSED_RETENTION_MS,
  RUN_RETENTION_MS,
  type ArchiveSyncFacts,
} from '../src/ops-catalog.ts';
import { RECALL_CAPABILITIES } from '../src/ops-status.ts';
import { SCHEMA_V7, SCHEMA_VERSION, type Store } from '../src/store.ts';
import { memoryStore } from './sqlite.ts';

const NOW = Date.parse('2026-10-20T09:00:00.000Z');
const RUN_ID = 'op-2026-10-20-7a3c9e10';
const iso = (offset: number) => new Date(NOW + offset).toISOString();
const input = (fields: Record<string, unknown> = {}) => ({
  run_id: RUN_ID,
  op: 'archive_sync_now',
  target: null,
  until: null,
  reason: 'archive_behind',
  via: 'agent',
  ...fields,
});
/** Dropbox connected, a change waiting, no backlog: the facts every rule lets start. */
const READY: ArchiveSyncFacts = { connected: true, backlog: false, pending: true };

/** `run` after a strict read with the contract's rules (it throws on anything the contract refuses). */
function valid(run: catalog.OpRun | null): catalog.OpRun {
  if (run === null) throw new Error('no run');
  fromWire(OpRunSchema, run as never, { strict: true });
  return run;
}

/** A migrated RecallState store and its ledger. */
function ledger() {
  const store = memoryStore();
  return { store, runs: new OpRunStore(store) };
}
type Ledger = ReturnType<typeof ledger>;
const run = (l: Ledger, fields: Record<string, unknown> = {}, now = NOW, facts = READY) => {
  const answer = l.runs.run(input(fields), now, facts);
  valid(answer.run);
  return answer;
};
const state = (l: Ledger, runId = RUN_ID) => valid(l.runs.read(runId));
const pauseFields = (fields: Record<string, unknown> = {}) => ({
  op: 'pause_capture',
  until: iso(2 * HOUR),
  reason: 'storage_high',
  ...fields,
});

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
    readonly expected_signals?: readonly unknown[];
  }
  const manifest = parse(readFileSync(new NodeURL('../../app.toml', import.meta.url), 'utf8')) as unknown as {
    operations_test: string;
    operations: Declared[];
    entries: { status: { type: string; guard: boolean } }[];
  };

  it('are exactly the ones this code runs, with the facts it enforces (capability op_catalog, no guard)', () => {
    expect(manifest.operations_test, 'the catalog names this test').toBe('recall/worker/test/ops-catalog.test.ts');
    const runs = manifest.operations.filter((op) => op.method === 'run_op');
    expect(runs.map((op) => op.id)).toEqual(OPERATIONS);
    expect(RECALL_CAPABILITIES, 'Home calls only an app whose status has op_catalog').toContain('op_catalog');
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
    // archive_sync_now, T1 without an approval: no model, no outside data source; its passes are the archive's own,
    // bounded per pass. No signal of its own: the run's state is getOpRun's.
    expect(declared.archive_sync_now?.cost).toEqual({ source_requests: 0, model_microusd: 0 });
    expect(declared.archive_sync_now?.expected_signals).toBeUndefined();
    // pause_capture writes three meta rows and nothing else; its pause is the signal the status reports, and a desktop
    // whose uploads it drops (the heartbeats too: no device row is written) can turn stale meanwhile.
    expect(declared.pause_capture?.cost).toEqual({ source_requests: 0, storage_requests: 0, model_microusd: 0 });
    expect(declared.pause_capture?.expected_signals).toEqual([
      { source: 'recall', code: 'op_paused' },
      { source: 'recall', code: 'device_stale' },
    ]);
    const bound = OPERATION_TABLE.pause_capture.untilMaxHours * HOUR;
    expect(pauseRefusal({ until: iso(bound) }, NOW)).toBeNull();
    expect(pauseRefusal({ until: iso(bound + 1000) }, NOW)).toBe('until_too_far');
    expect(pauseRefusal({}, NOW)).toBe('invalid_argument');
    expect(pauseRefusal({ target: 'archive', until: iso(HOUR) }, NOW)).toBe('invalid_argument');
    for (const via of ['home', 'agent', 'owner_mcp', 'owner_home'])
      expect(run(ledger(), pauseFields({ via })).run.state, via).toBe('succeeded');
    // No guard: no shed, and the entry Home reaches says so.
    expect(manifest.operations.filter((op) => op.method === 'set_guard')).toEqual([]);
    expect(RECALL_CAPABILITIES).not.toContain('guard');
    expect(manifest.entries.map((entry) => entry.status)).toMatchObject([{ type: 'ops_v1', guard: false }]);

    // What the table says is what the code does: no target, no until, once a UTC day, from whoever asks.
    const { perUtcDay } = OPERATION_TABLE.archive_sync_now;
    expect(archiveSyncRefusal({ target: 'archive' }, READY, 0, false)).toBe('invalid_argument');
    expect(archiveSyncRefusal({ until: iso(HOUR) }, READY, 0, false)).toBe('invalid_argument');
    expect(archiveSyncRefusal({}, READY, perUtcDay - 1, false)).toBeNull();
    expect(archiveSyncRefusal({}, READY, perUtcDay, false)).toBe('daily_cap');
    for (const via of ['home', 'agent', 'owner_mcp', 'owner_home'])
      expect(run(ledger(), { via }).run.state, via).toBe('queued');
  });
});

describe('runOp input', () => {
  it("follows the contract's rules strictly: every field present, codes only", () => {
    const parsed = parseRunOpInput(input());
    expect([parsed.runId, parsed.op, parsed.target, parsed.until, parsed.reason, parsed.via]).toEqual([
      RUN_ID,
      'archive_sync_now',
      undefined,
      undefined,
      'archive_behind',
      'agent',
    ]);
    const without = (field: string) => Object.fromEntries(Object.entries(input()).filter(([key]) => key !== field));
    for (const value of [
      null,
      [],
      'archive_sync_now',
      {},
      input({ run_id: 'short' }),
      input({ run_id: 'Op-Upper-Case' }),
      input({ op: 'sync now' }),
      input({ reason: 'free text' }),
      input({ via: 'someone' }),
      input({ until: '2026-10-20T10:00:00+01:00' }),
      input({ target: 'a b' }),
      input({ extra: 1 }),
      without('target'),
      without('via'),
    ]) {
      expect(() => parseRunOpInput(value), JSON.stringify(value)).toThrow(/^invalid_input$/);
    }
    expect(parseRunId(RUN_ID)).toBe(RUN_ID);
    for (const value of [null, '', 'short', 'op 2026', 'OP-2026-10-20', 'a'.repeat(65), 42])
      expect(() => parseRunId(value), String(value)).toThrow(/^invalid_input$/);
    expect(() => ledger().runs.run(input({ via: 'someone' }), NOW, READY), 'the object reads it again').toThrow(
      /^invalid_input$/,
    );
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

describe("the archive's facts (backup.ts)", () => {
  /** Dropbox connected (backup.ts's meta), the feed's head and the archive's scanned and synced seqs. */
  function archive(
    fields: { connected?: boolean; head?: number; scanned?: number; synced?: number | null; failures?: number } = {},
  ): Store {
    const store = memoryStore();
    if (fields.connected !== false) {
      for (const [key, value] of Object.entries({
        dropbox_app_key: 'syntheticappkey1',
        dropbox_refresh_token: 'synthetic-refresh-token',
        archive_target: 'dbid:synthetic syntheticappkey1',
      })) {
        store.setMeta(key, value);
      }
    }
    store.setMeta('seq', String(fields.head ?? 10));
    store.setMeta('archive_scan_seq', String(fields.scanned ?? 10));
    if (fields.synced !== null) store.setMeta('archive_seq', String(fields.synced ?? 10));
    if (fields.failures !== undefined) store.setMeta('archive_failures', String(fields.failures));
    return store;
  }

  it('says whether Dropbox is connected, a backlog is being written and a change waits, from meta rows alone', () => {
    expect(syncFacts(archive({ connected: false, head: 12 }))).toEqual({
      connected: false,
      backlog: false,
      pending: false,
    });
    expect(syncFacts(archive()), 'every change written').toEqual({ connected: true, backlog: false, pending: false });
    expect(syncFacts(archive({ head: 12 })), 'a change since the last pass').toEqual({
      connected: true,
      backlog: false,
      pending: true,
    });
    expect(syncFacts(archive({ head: 12, scanned: 12 })), 'a pass scanned it and has not written it yet').toEqual({
      connected: true,
      backlog: true,
      pending: true,
    });
    expect(syncFacts(archive({ head: 12, scanned: 12, failures: 2 })), 'the archive failed: no backlog runs').toEqual({
      connected: true,
      backlog: false,
      pending: true,
    });
    expect(syncFacts(archive({ synced: null, scanned: 0, head: 0 })), 'no state.json yet').toEqual({
      connected: true,
      backlog: false,
      pending: true,
    });
    expect(syncFacts(archive({ synced: null })), 'a new target written again').toEqual({
      connected: true,
      backlog: true,
      pending: true,
    });
  });

  it("skips recall's own backoff, never a wait Dropbox asked for, and reads the code a pass recorded", () => {
    const store = archive({ head: 12, failures: 3 });
    store.setMeta('archive_retry_ms', String(NOW + 4 * MINUTE));
    expect(dropboxAllows(store, NOW)).toBe(true);
    skipBackoff(store);
    expect(store.getMeta('archive_retry_ms'), 'own backoff skipped').toBeNull();
    expect(store.getMeta('archive_failures'), 'the failures keep counting').toBe('3');

    store.setMeta('archive_retry_ms', String(NOW + 2 * MINUTE));
    store.setMeta('archive_retry_asked', '1');
    expect(dropboxAllows(store, NOW)).toBe(false);
    skipBackoff(store);
    expect(store.getMeta('archive_retry_ms'), "Dropbox's Retry-After kept").toBe(String(NOW + 2 * MINUTE));
    expect(dropboxAllows(store, NOW + 2 * MINUTE)).toBe(true);

    store.setMeta('archive_error', JSON.stringify({ code: 'dropbox_full', ms: NOW }));
    expect(passFailure(store, NOW)).toBe('dropbox_full');
    expect(passFailure(store, NOW + MINUTE), "an earlier pass's code").toBeNull();
  });
});

describe('archive_sync_now', () => {
  it('is refused in order: argument, connection, daily limit, a run or a backlog, nothing to write', () => {
    const refusal = (request = {}, facts: Partial<ArchiveSyncFacts> = {}, started = 0, open = false) =>
      archiveSyncRefusal(request, { ...READY, ...facts }, started, open);
    const worst: Partial<ArchiveSyncFacts> = { connected: false, backlog: true, pending: false };
    expect(refusal()).toBeNull();
    expect(refusal({ target: 'x' }, worst, 1, true)).toBe('invalid_argument');
    expect(refusal({}, worst, 1, true)).toBe('archive_not_connected');
    expect(refusal({}, { backlog: true, pending: false }, 1, true)).toBe('daily_cap');
    expect(refusal({}, { pending: false }, 0, true)).toBe('busy');
    expect(refusal({}, { backlog: true, pending: false })).toBe('busy');
    expect(refusal({}, { pending: false })).toBe('up_to_date');
  });

  it('is queued once per run_id: the same input answers the same run, another input is refused', () => {
    const l = ledger();
    const queued = run(l);
    expect(queued).toEqual({
      run: {
        run_id: RUN_ID,
        op: 'archive_sync_now',
        state: 'queued',
        code: null,
        started_at: iso(0),
        finished_at: null,
        effect_until: null,
        counters: {},
      },
      queued: true,
    });
    expect(l.runs.queued()).toBe(true);
    expect(
      run(l, {}, NOW + MINUTE, { connected: false, backlog: false, pending: false }),
      'idempotent, and still queued: the alarm is brought forward again',
    ).toEqual(queued);
    for (const other of [
      input({ reason: 'owner_request' }),
      input({ via: 'owner_home' }),
      input({ op: 'backup_now' }),
    ]) {
      const answer = l.runs.run(other, NOW + HOUR, READY);
      expect(valid(answer.run)).toEqual({
        run_id: RUN_ID,
        op: other.op,
        state: 'refused',
        code: 'run_id_reused',
        started_at: iso(HOUR),
        finished_at: iso(HOUR),
        effect_until: null,
        counters: {},
      });
      expect(answer.queued).toBe(false);
    }
    expect(state(l), 'the recorded run is unchanged').toEqual(queued.run);
    expect(l.runs.read('op-2026-10-20-00000000'), 'a run this app never started').toBeNull();
  });

  it('records every refusal as a run that starts nothing, answered again for the same input', () => {
    const cases: [string, Record<string, unknown>, ArchiveSyncFacts][] = [
      ['invalid_argument', { target: 'archive' }, READY],
      ['unknown_op', { op: 'pause_everything' }, READY],
      ['archive_not_connected', {}, { connected: false, backlog: false, pending: false }],
      ['busy', {}, { connected: true, backlog: true, pending: true }],
      ['up_to_date', {}, { connected: true, backlog: false, pending: false }],
    ];
    for (const [code, fields, facts] of cases) {
      const l = ledger();
      const refused = run(l, fields, NOW, facts);
      expect(refused.run, code).toEqual({
        run_id: RUN_ID,
        op: refused.run.op,
        state: 'refused',
        code,
        started_at: iso(0),
        finished_at: iso(0),
        effect_until: null,
        counters: {},
      });
      expect(refused.queued, code).toBe(false);
      expect(run(l, fields, NOW + HOUR), code).toEqual(refused);
      expect(l.runs.queued(), code).toBe(false);
      expect(
        run(l, { run_id: 'op-2026-10-20-00000003' }).run.state,
        `${code}: refusals never count toward the daily limit`,
      ).toBe('queued');
    }
    // An open run keeps the next one out even on another UTC day.
    const l = ledger();
    run(l);
    expect(run(l, { run_id: 'op-2026-10-21-00000004' }, NOW + DAY).run.code).toBe('busy');
  });

  it('follows the passes: queued until one begins it, running while they leave work, succeeded once one wrote everything', () => {
    const l = ledger();
    const queued = run(l).run;
    // A pass before Dropbox's asked wait ends: no run begins, and the pass settles none.
    expect(l.runs.begin(false)).toBe(false);
    l.runs.settle('retry', 'dropbox_rate_limited', NOW + MINUTE);
    expect(state(l)).toEqual(queued);
    expect(l.runs.begin(true)).toBe(true);
    expect(state(l)).toEqual({ ...queued, state: 'running' });
    expect([l.runs.queued(), l.runs.begin(true)], 'it begins once').toEqual([false, false]);
    l.runs.settle('more', null, NOW + 2 * MINUTE);
    l.runs.settle('more', null, NOW + 3 * MINUTE);
    expect(state(l)).toEqual({ ...queued, state: 'running' });
    l.runs.settle('done', null, NOW + 4 * MINUTE);
    const done = state(l);
    expect(done).toEqual({ ...queued, state: 'succeeded', finished_at: iso(4 * MINUTE), counters: { passes: 3 } });
    // A finished run answers as recorded; later passes and alarm failures leave it alone, also another day.
    l.runs.settle('retry', 'dropbox_unavailable', NOW + 5 * MINUTE);
    l.runs.fail('alarm_failed', NOW + 5 * MINUTE);
    expect(run(l, {}, NOW + DAY)).toEqual({ run: done, queued: false });
  });

  it("fails with the pass's code, archive_failed for one that is not a code, archive_not_connected when Dropbox went away", () => {
    const cases: [Parameters<OpRunStore['settle']>[0], string | null, string][] = [
      ['retry', 'dropbox_full', 'dropbox_full'],
      ['retry', 'r2_unavailable', 'r2_unavailable'],
      ['retry', null, 'archive_failed'],
      ['retry', 'Not a code', 'archive_failed'],
      ['idle', 'dropbox_refused', 'dropbox_refused'],
      ['idle', null, 'archive_not_connected'],
    ];
    for (const [pass, failure, code] of cases) {
      const l = ledger();
      run(l);
      l.runs.begin(true);
      l.runs.settle('more', null, NOW + MINUTE);
      l.runs.settle(pass, failure, NOW + 2 * MINUTE);
      expect(state(l), `${pass} ${String(failure)}`).toMatchObject({
        state: 'failed',
        code,
        finished_at: iso(2 * MINUTE),
        counters: { passes: 2 },
      });
    }
    // An alarm pass that failed fails a running run; a queued one waits for the next pass.
    const l = ledger();
    run(l);
    l.runs.fail('alarm_failed', NOW + MINUTE);
    expect(state(l).state).toBe('queued');
    l.runs.begin(true);
    l.runs.fail('alarm_failed', NOW + 2 * MINUTE);
    expect(state(l)).toMatchObject({
      state: 'failed',
      code: 'alarm_failed',
      finished_at: iso(2 * MINUTE),
      counters: { passes: 0 },
    });
  });

  it('starts at most once a UTC day, a failed run included', () => {
    const l = ledger();
    run(l);
    l.runs.begin(true);
    l.runs.settle('retry', 'dropbox_unavailable', NOW + MINUTE);
    expect(run(l, { run_id: 'op-2026-10-20-00000008' }, NOW + 2 * HOUR).run.code).toBe('daily_cap');
    const tomorrow = Date.parse('2026-10-21T00:00:00.000Z');
    expect(run(l, { run_id: 'op-2026-10-21-00000009' }, tomorrow).run.state, 'the next UTC day').toBe('queued');
  });
});

/** A row written straight into the ledger: a finished run, or a refused one. */
function seedRow(l: Ledger, runId: string, outcome: 'refused' | 'succeeded', at: number): void {
  l.store.insert('op_runs', {
    run_id: runId,
    input: '{}',
    op: 'archive_sync_now',
    day: new Date(at).toISOString().slice(0, 10),
    started_at: at,
    phase: 1,
    passes: 1,
    outcome,
    code: outcome === 'refused' ? 'busy' : null,
    finished_at: at,
  });
}

describe('pause_capture', () => {
  it('pauses until its until, a later run replacing it, and an until at or before now ends it; no archive run is busy for it', () => {
    const l = ledger();
    expect(activePause(l.store, NOW)).toBeNull();
    const paused = run(l, pauseFields());
    expect(paused).toEqual({
      run: {
        run_id: RUN_ID,
        op: 'pause_capture',
        state: 'succeeded',
        code: null,
        started_at: iso(0),
        finished_at: iso(0),
        effect_until: iso(2 * HOUR),
        counters: {},
      },
      queued: false,
    });
    expect(activePause(l.store, NOW + HOUR)).toEqual({ until: NOW + 2 * HOUR, since: NOW });
    expect(run(l, pauseFields(), NOW + 1000).run).toEqual(paused.run);
    expect(run(l, pauseFields({ until: iso(3 * HOUR) }), NOW + 1000).run.code).toBe('run_id_reused');
    // archive_sync_now is not busy for a pause run.
    expect(run(l, { run_id: 'op-2026-10-20-00000a01' }, NOW + 1000).run.state).toBe('queued');
    const sooner = run(l, pauseFields({ run_id: 'op-2026-10-20-00000a02', until: iso(90 * MINUTE) }), NOW + HOUR).run;
    expect(sooner.effect_until).toBe(iso(90 * MINUTE));
    expect(activePause(l.store, NOW + HOUR)).toEqual({ until: NOW + 90 * MINUTE, since: NOW });
    expect(state(l).effect_until, 'a finished run is never rewritten').toBe(iso(2 * HOUR));
    const end = run(l, pauseFields({ run_id: 'op-2026-10-20-00000a03', until: iso(HOUR) }), NOW + HOUR).run;
    expect([end.state, end.effect_until, end.counters]).toEqual(['succeeded', null, { ended: 1 }]);
    expect(activePause(l.store, NOW + HOUR)).toBeNull();
    expect(run(l, pauseFields({ run_id: 'op-2026-10-20-00000a04', until: iso(0) }), NOW + HOUR).run.counters).toEqual({
      ended: 0,
    });
    // Refused runs change no pause.
    run(l, pauseFields({ run_id: 'op-2026-10-20-00000a05', until: iso(3 * HOUR) }), NOW + HOUR);
    for (const [runId, fields, code] of [
      ['op-2026-10-20-00000a06', { until: null }, 'invalid_argument'],
      ['op-2026-10-20-00000a07', { target: 'archive' }, 'invalid_argument'],
      ['op-2026-10-20-00000a08', { until: iso(14 * HOUR) }, 'until_too_far'],
    ] as const) {
      const refused = run(l, pauseFields({ run_id: runId, ...fields }), NOW + HOUR).run;
      expect([refused.state, refused.code, refused.effect_until], code).toEqual(['refused', code, null]);
      expect(activePause(l.store, NOW + HOUR)).toEqual({ until: NOW + 3 * HOUR, since: NOW + HOUR });
    }
    expect(OPERATION_TABLE.pause_capture.untilMaxHours).toBe(12);
  });
});

describe('the ledger', () => {
  const count = (l: Ledger, where: string) => l.store.count(`SELECT count(*) AS n FROM op_runs WHERE ${where}`);
  const seed = (l: Ledger, outcome: 'refused' | 'succeeded', n: number, at: number, prefix: string) => {
    for (let i = 0; i < n; i++) seedRow(l, `${prefix}-${String(i).padStart(8, '0')}`, outcome, at);
  };

  it('is the schema 7 table, created by the migration and kept by a rollback and a migration again', () => {
    expect(SCHEMA_VERSION).toBe(7);
    const store = memoryStore();
    store.run(`DROP TABLE op_runs`);
    store.setMeta('schema_version', '6');
    store.migrate();
    expect(store.getMeta('schema_version')).toBe('7');
    const names = store
      .all<{ name: string }>(`SELECT name FROM sqlite_master WHERE tbl_name = 'op_runs'`)
      .map((row) => row.name);
    expect(names).toEqual(expect.arrayContaining(['op_runs', 'op_runs_day', 'op_runs_open', 'op_runs_started']));
    const l = { store, runs: new OpRunStore(store) };
    run(l);
    // A rollback writes version 6 back; the next deploy migrates again without losing a run.
    store.setMeta('schema_version', '6');
    store.migrate();
    expect(state(l).state).toBe('queued');
    expect(SCHEMA_V7.every((statement) => statement.includes('IF NOT EXISTS'))).toBe(true);
  });

  it('forgets refused runs after a day and finished ones 30 days after they started; open ones stay', () => {
    const l = ledger();
    seed(l, 'refused', 3, NOW - REFUSED_RETENTION_MS - 1, 'op-old-refused');
    seed(l, 'refused', 2, NOW - REFUSED_RETENTION_MS + 1, 'op-new-refused');
    seed(l, 'succeeded', 4, NOW - RUN_RETENTION_MS - 1, 'op-old-finished');
    seed(l, 'succeeded', 1, NOW - RUN_RETENTION_MS + 1, 'op-new-finished');
    const open = 'op-2026-09-01-00000001';
    run(l, { run_id: open }, NOW - 40 * DAY);
    run(l, {}, NOW, { connected: false, backlog: false, pending: false });
    expect([count(l, "outcome = 'refused'"), count(l, "outcome = 'succeeded'"), count(l, 'outcome IS NULL')]).toEqual([
      3, 1, 1,
    ]);
    expect(state(l, open).state, 'an open run is never pruned').toBe('queued');
  });

  it('holds at most MAX_REFUSED refused and MAX_RUNS started runs within those windows: then unavailable, nothing written', () => {
    const l = ledger();
    seed(l, 'refused', MAX_REFUSED, NOW - HOUR, 'op-refused');
    expect(() => l.runs.run(input(), NOW, { connected: false, backlog: false, pending: false })).toThrow(
      /^unavailable$/,
    );
    expect(run(l).run.state, 'a run that may start still starts').toBe('queued');
    const m = ledger();
    seed(m, 'succeeded', MAX_RUNS, NOW - 2 * DAY, 'op-started');
    expect(() => m.runs.run(input(), NOW, READY)).toThrow(/^unavailable$/);
    expect(
      run(m, {}, NOW, { connected: false, backlog: false, pending: false }).run.code,
      'a refusal is still answered',
    ).toBe('archive_not_connected');
    expect([MAX_RUNS, MAX_REFUSED]).toEqual([100, 100]);
  });
});
