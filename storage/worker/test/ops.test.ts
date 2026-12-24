/**
 * Storage's Ops (src/ops-status.ts, src/op-runs.ts) and its Alarm's scheduler (src/schedule.ts) in Node: the ops-v1
 * status for each signal, read back strictly with the contract's rules; storage/app.toml's `[[operations]]`
 * (tools/service-catalog) against the operation table the code runs; the op ledger's idempotency, refusals and the
 * end of a run; and which job one Alarm runs. The workerd suite (test/runtime/ops.test.ts, cleanup.test.ts) calls the
 * real entrypoint through a service binding, each operation's refusals included. Synthetic facts only.
 */
import { readFileSync } from 'node:fs';
import { DatabaseSync } from 'node:sqlite';
import { URL as NodeURL } from 'node:url';
import { OpsStatusSchema } from '@ziyixi/proto/ops/v1/ops_pb';
import type * as wire from '@ziyixi/proto/ops/v1/ops_wire';
import { fromWire } from '@ziyixi/proto/wire-json';
import { parse } from 'smol-toml';
import { describe, expect, it } from 'vitest';
import { heldNamespaces } from '../src/backup-callers.ts';
import { parseTarget } from '../src/cleanup.ts';
import { drilledApps, MAX_APP_COUNTERS, SELF_DRILLED } from '../src/drill.ts';
import { KV_APP } from '../src/kv-backup.ts';
import {
  OPERATION_TABLE,
  OpRunStore,
  REFUSED_RETENTION_MS,
  RUN_RETENTION_MS,
  type OpHost,
  type Progress,
} from '../src/op-runs.ts';
import { SCAN_STALE_SIGNAL_MS, STORAGE_CAPABILITIES, storageStatus, type StatusFacts } from '../src/ops-status.ts';
import { MAX_QUOTA_BYTES } from '../src/quota.ts';
import { noteRefused, REFUSED_WARN, refusedState } from '../src/refusals.ts';
import { backupOnly, dueJob, nextAlarm } from '../src/schedule.ts';
import { VPS_APP } from '../src/vps-backup.ts';

const NOW = Date.parse('2026-11-28T12:00:00Z');
const HOUR = 3_600_000;

const facts = (change: Partial<StatusFacts> = {}): StatusFacts => ({
  restoring: false,
  copy: null,
  backup: { status: 'ok', last_backup_at: NOW - HOUR, last_key: 'backups/2026-11-28T061300Z/', since: NOW - 10 * HOUR },
  connected: true,
  providerError: null,
  lastSuccess: NOW - 60_000,
  lastWriteSuccess: NOW - 60_000,
  quota: {
    limit: MAX_QUOTA_BYTES,
    used: 1000,
    tierBytes: { a: 400, b: 600 },
    namespaces: 2,
    state: 'ok',
    reconciled: NOW - HOUR,
  },
  ...change,
});

/** The status read back strictly, as Home reads it; without facts, as when StorageState cannot read them. */
function status(value?: StatusFacts): wire.OpsStatus {
  const read = () => {
    if (value === undefined) throw new Error('synthetic');
    return value;
  };
  const answer = storageStatus('storage.example.test', read, NOW);
  fromWire(OpsStatusSchema, answer as never, { strict: true });
  return answer;
}
const codes = (answer: wire.OpsStatus) => answer.signals.map((signal) => [signal.code, signal.severity]);

describe('the ops-v1 status', () => {
  it('reports a healthy store with its byte counters and the op_catalog capability', () => {
    expect(status(facts())).toMatchObject({
      version: 'ops-v1',
      app: 'storage',
      health: 'ok',
      modes: { maintenance: false },
      guard: { level: 'normal' },
      capabilities: ['op_catalog'],
      counters: {
        total_bytes: 1000,
        tier_a_bytes: 400,
        tier_b_bytes: 600,
        namespace_count: 2,
        quota_limit_bytes: MAX_QUOTA_BYTES,
        backup_age_seconds: 3600,
      },
      signals: [],
      last_backup_at: '2026-11-28T11:00:00.000Z',
      ui_url: 'https://storage.example.test/',
    });
    expect(status()).toMatchObject({
      health: 'down',
      capabilities: ['op_catalog'],
      counters: {},
      signals: [{ code: 'status_unavailable', severity: 'critical' }],
    });
  });

  it('raises the quota, provider, scan, backup and restore signals, what is missing now first', () => {
    const quota = facts().quota;
    expect(codes(status(facts({ quota: { ...quota, used: MAX_QUOTA_BYTES * 0.8, state: 'warning' } })))).toEqual([
      ['quota_warning', 'warning'],
    ]);
    const exceeded = status(facts({ quota: { ...quota, used: MAX_QUOTA_BYTES, state: 'exceeded' } }));
    expect(exceeded.signals).toEqual([
      {
        code: 'quota_exceeded',
        severity: 'critical',
        metrics: { used_bytes: MAX_QUOTA_BYTES, limit_bytes: MAX_QUOTA_BYTES },
      },
    ]);
    expect(exceeded.health).toBe('degraded');
    // A provider error counts while it still occurs; a full Dropbox until a write succeeds after it.
    const error = (reason: string, time = NOW - 30_000) => ({ providerError: { reason, time } });
    expect(codes(status(facts(error('CONNECTION_INVALID'))))).toEqual([['provider_connection_invalid', 'critical']]);
    expect(
      codes(status(facts({ ...error('INSUFFICIENT_SPACE'), lastSuccess: NOW, lastWriteSuccess: NOW - HOUR }))),
    ).toEqual([['provider_insufficient_space', 'critical']]);
    expect(codes(status(facts({ ...error('INSUFFICIENT_SPACE'), lastWriteSuccess: NOW })))).toEqual([]);
    expect(codes(status(facts(error('PROVIDER_RESPONSE_INVALID'))))).toEqual([['provider_error', 'warning']]);
    expect(codes(status(facts(error('CONNECTION_INVALID', NOW - HOUR))))).toEqual([]);
    const unavailable = status(facts(error('UNAVAILABLE')));
    expect(unavailable).toMatchObject({
      health: 'ok',
      signals: [{ code: 'provider_unavailable', severity: 'info', metrics: { age_seconds: 30 } }],
    });
    expect(codes(status(facts({ connected: false, ...error('CONNECTION_INVALID') })))).toEqual([
      ['provider_not_connected', 'critical'],
    ]);
    // No scan set the totals for a week, or ever.
    expect(status(facts({ quota: { ...quota, reconciled: NOW - SCAN_STALE_SIGNAL_MS - HOUR } })).signals).toEqual([
      { code: 'scan_stale', severity: 'warning', metrics: { age_hours: 7 * 24 + 1, has_scan: 1 } },
    ]);
    expect(status(facts({ quota: { ...quota, reconciled: 0 } })).signals).toEqual([
      { code: 'scan_stale', severity: 'warning', metrics: { has_scan: 0 } },
    ]);
    expect(codes(status(facts({ connected: false, quota: { ...quota, reconciled: 0 } })))).toEqual([
      ['provider_not_connected', 'critical'],
    ]);
    expect(
      codes(status(facts({ backup: { status: 'failed', last_backup_at: NOW - 80 * HOUR, last_key: '', since: 0 } }))),
    ).toEqual([
      ['backup_failed', 'warning'],
      ['backup_stale', 'warning'],
    ]);
    // Its own second copy: the counter Home reads, and the shared warnings.
    const copied = { status: 'ok', copied_at: NOW - HOUR, backup_at: NOW - HOUR, code: null, since: NOW } as const;
    expect(status(facts({ copy: copied }))).toMatchObject({
      counters: { second_copy_at_ms: NOW - HOUR },
      signals: [],
    });
    const behind = { ...copied, status: 'failed', backup_at: NOW - 80 * HOUR, code: 'storage_not_connected' } as const;
    expect(codes(status(facts({ copy: behind })))).toEqual([
      ['second_copy_failed', 'warning'],
      ['second_copy_stale', 'warning'],
    ]);
    const restoring = status(facts({ restoring: true, quota: { ...quota, used: MAX_QUOTA_BYTES, state: 'exceeded' } }));
    expect(restoring).toMatchObject({ health: 'down', modes: { maintenance: true } });
    expect(codes(restoring)).toEqual([
      ['maintenance_mode', 'critical'],
      ['quota_exceeded', 'critical'],
    ]);
  });
});

describe('the restore drills in the status', () => {
  it("adds each app's age since its last passed drill, and a failed or stale drill as warnings", () => {
    const at = NOW - 48 * HOUR;
    const passed = {
      at,
      ok: true,
      reason: null,
      ok_at: at,
      backup: 'backups/2026-11-26T061300Z/',
      tables: 1,
      rows: 1,
      parts: 1,
      bytes: 10,
      duration_ms: 5,
    };
    const failed = { ...passed, ok: false, reason: 'count_mismatch' as const };
    const drill = (apps: Record<string, typeof passed | typeof failed>) => ({
      state: { since: NOW - 40 * 24 * HOUR, job: null, apps },
      apps: ['tasks', 'storage'],
    });
    expect(status(facts({ drill: drill({ tasks: passed, storage: passed }) }))).toMatchObject({
      health: 'ok',
      signals: [],
      counters: {
        drill_tasks_age_hours: 48,
        drill_storage_age_hours: 48,
      },
    });
    const warned = status(facts({ drill: drill({ tasks: failed }) }));
    expect(warned.signals).toEqual([
      {
        code: 'restore_drill_failed',
        severity: 'warning',
        metrics: { apps: 1, app_tasks: 1, reason_count_mismatch: 1 },
      },
      { code: 'restore_drill_stale', severity: 'warning', metrics: { apps: 1, app_storage: 1 } },
    ]);
    expect(warned.health).toBe('degraded');
  });

  it("gives every deployed copy its drill's age, with every other counter within ops-v1's 32", () => {
    const config = parse(readFileSync(new NodeURL('../../wrangler.toml', import.meta.url), 'utf8')) as unknown as {
      readonly vars: Readonly<Record<string, string>>;
    };
    const apps = drilledApps(heldNamespaces(config.vars.BACKUP_OBJECT_CALLERS, config.vars.STORAGE_COPY_NAMESPACE), [
      VPS_APP,
      KV_APP,
    ]);
    const counted = apps.filter((app) => !SELF_DRILLED.has(app));
    expect(counted).toContain('storage');
    expect(counted).toContain('flows');
    expect(counted.length).toBeLessThanOrEqual(MAX_APP_COUNTERS);
    const at = NOW - HOUR;
    const passed = { at, ok: true, reason: null, ok_at: at, backup: null, tables: 1, rows: 1, parts: 1, bytes: 1 };
    const copy = { since: at, at, copied: null, run: null, errors: 0, due: NOW };
    const full = (names: readonly string[]) =>
      status(
        facts({
          drill: {
            state: {
              since: at,
              job: null,
              apps: Object.fromEntries(names.map((app) => [app, { ...passed, duration_ms: 1 }])),
            },
            apps: names,
            own: { since: at, last: { code: '' }, last_passed_at: at },
          },
          copy: { status: 'ok', copied_at: at, backup_at: at, code: null, since: at },
          vps: { since: at, at },
          vpsCopy: copy,
          kv: { since: at, at },
          kvCopy: copy,
          code: { since: at, at, drill: at },
          retention: { namespaces: {} },
        }),
      ).counters;
    const counters = full(apps);
    expect(counters.copy_retention_retired).toBe(0);
    expect(counters.second_copy_at_ms).toBe(at);
    for (const app of counted) expect(counters[`drill_${app.replaceAll('-', '_')}_age_hours`], app).toBe(1);
    for (const app of SELF_DRILLED)
      expect(counters[`drill_${app.replaceAll('-', '_')}_age_hours`], app).toBeUndefined();
    const crowd = Array.from({ length: MAX_APP_COUNTERS + 4 }, (_, index) => `app-${String(index)}`);
    expect(Object.keys(full(crowd))).toHaveLength(32);
  });
});

describe('refused application keys (src/refusals.ts)', () => {
  const kv = () => {
    const values = new Map<string, unknown>();
    return {
      get: (key: string) => values.get(key),
      put: (key: string, value: unknown) => {
        values.set(key, value);
      },
    } as unknown as Pick<DurableObjectStorage['kv'], 'get' | 'put'>;
  };

  it('counts refusals per UTC day and warns from REFUSED_WARN in today or yesterday', () => {
    const store = kv();
    for (const ignored of [0, -1, 1.5, '3', null]) noteRefused(store, ignored, NOW);
    expect(refusedState(store)).toBeNull();
    expect(status(facts({ refused: null })).counters.machine_refused_today).toBe(0);
    noteRefused(store, REFUSED_WARN - 1, NOW);
    expect(status(facts({ refused: refusedState(store) }))).toMatchObject({
      health: 'ok',
      counters: { machine_refused_today: REFUSED_WARN - 1 },
      signals: [],
    });
    noteRefused(store, 1, NOW);
    const warned = status(facts({ refused: refusedState(store) }));
    expect(warned.signals).toEqual([
      { code: 'machine_auth_refused', severity: 'warning', metrics: { refused: REFUSED_WARN } },
    ]);
    expect(warned.health).toBe('degraded');
    // The next UTC day keeps yesterday's count for the warning; the day after, both are gone.
    const tomorrow = NOW + 24 * HOUR;
    const refusedAt = (at: number) => {
      const answer = storageStatus(null, () => facts({ refused: refusedState(store) }), at);
      return {
        today: answer.counters.machine_refused_today,
        signals: answer.signals.filter((signal) => signal.code === 'machine_auth_refused'),
      };
    };
    expect(refusedAt(tomorrow)).toEqual({
      today: 0,
      signals: [{ code: 'machine_auth_refused', severity: 'warning', metrics: { refused: REFUSED_WARN } }],
    });
    noteRefused(store, 2, tomorrow);
    expect(refusedState(store)).toEqual({ day: '2026-11-29', count: 2, previous: REFUSED_WARN });
    expect(refusedAt(tomorrow + 48 * HOUR)).toEqual({ today: 0, signals: [] });
  });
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
  }
  const manifest = parse(readFileSync(new NodeURL('../../app.toml', import.meta.url), 'utf8')) as unknown as {
    operations_test: string;
    operations: Declared[];
  };

  // state.ts refuses a target, an until and another caller itself: test/runtime/ops.test.ts and cleanup.test.ts check
  // those refusals through the real entrypoint (cleanup.test.ts against this table's callers).
  it('are exactly the ones this code runs, with the facts it holds (capability op_catalog, no guard)', () => {
    expect(manifest.operations_test).toBe('storage/worker/test/ops.test.ts');
    expect(manifest.operations.map((op) => [op.id, op.method])).toEqual(
      Object.keys(OPERATION_TABLE).map((id) => [id, 'run_op']),
    );
    expect(STORAGE_CAPABILITIES).toContain('op_catalog');
    expect(STORAGE_CAPABILITIES).not.toContain('guard');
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

  it('name the target kind the cleanup parses: `<namespace>:<manifest id>`', () => {
    expect(Object.values(OPERATION_TABLE).map((op) => op.target)).toEqual([null, 'manifest']);
    expect(parseTarget('notes:manifest-2026-11-28')).toEqual({ namespace: 'notes', manifestId: 'manifest-2026-11-28' });
    for (const target of [undefined, 'notes', ':manifest-2026-11-28', 'notes:short'])
      expect(parseTarget(target)).toBeNull();
  });
});

/** A ledger on node:sqlite with one operation whose refusal and progress the test sets. */
function ledger() {
  const database = new DatabaseSync(':memory:');
  const sql = {
    exec(query: string, ...bindings: unknown[]) {
      const statement = database.prepare(query);
      const rows =
        statement.columns().length === 0
          ? (statement.run(...(bindings as never[])), [])
          : statement.all(...(bindings as never[]));
      return { toArray: () => rows, one: () => rows[0] };
    },
  } as unknown as SqlStorage;
  const host = { refusal: null as string | null, progress: { state: 'running' } as Progress, started: [] as string[] };
  const operation: OpHost = {
    refusal: (_request, startedToday) => host.refusal ?? (startedToday > 0 ? 'daily_cap' : null),
    start: (request) => {
      host.started.push(request.runId);
      return 'ref-' + request.runId;
    },
    progress: () => host.progress,
  };
  const store = new OpRunStore({ sql, transactionSync: (closure) => closure() }, { scan_sizes: operation });
  return { store, host, database };
}
const input = (runId: string, extra: Record<string, unknown> = {}) => ({
  run_id: runId,
  op: 'scan_sizes',
  target: null,
  until: null,
  reason: 'scan_stale',
  via: 'agent',
  ...extra,
});

describe('the op ledger', () => {
  it('starts a run once per run_id, answers it again for the same input and refuses another input', () => {
    const { store, host } = ledger();
    expect(store.run(input('op-2026-11-28-0001'), NOW)).toEqual({
      run_id: 'op-2026-11-28-0001',
      op: 'scan_sizes',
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
    // The end is recorded the first time it is read, with its counters.
    host.progress = { state: 'succeeded', counters: { objects: 12, bytes: 3400 } };
    expect(store.read('op-2026-11-28-0001', NOW + HOUR)).toMatchObject({
      state: 'succeeded',
      code: null,
      finished_at: '2026-11-28T13:00:00.000Z',
      counters: { objects: 12, bytes: 3400 },
    });
    host.progress = { state: 'failed', code: 'run_lost' };
    expect(store.read('op-2026-11-28-0001', NOW + 2 * HOUR)).toMatchObject({
      state: 'succeeded',
      finished_at: '2026-11-28T13:00:00.000Z',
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
    host.refusal = 'not_configured';
    expect(store.run(input('op-2026-11-28-0003'), NOW)).toMatchObject({ state: 'refused', code: 'not_configured' });
    host.refusal = null;
    expect(store.run(input('op-2026-11-28-0004'), NOW)).toMatchObject({ state: 'running' });
    expect(store.run(input('op-2026-11-28-0005'), NOW + HOUR)).toMatchObject({ state: 'refused', code: 'daily_cap' });
    expect(store.run(input('op-2026-11-29-0006'), NOW + 24 * HOUR)).toMatchObject({ state: 'running' });
    expect(host.started).toEqual(['op-2026-11-28-0004', 'op-2026-11-29-0006']);
    // A failed run's code is the operation's own when it is a Code.
    host.progress = { state: 'failed', code: 'CONNECTION INVALID' };
    expect(store.read('op-2026-11-28-0004', NOW + 2 * HOUR)).toMatchObject({ state: 'failed', code: 'failed' });
    expect(() => store.run({ ...input('x'), via: 'anyone' }, NOW)).toThrow('invalid_input');
  });

  it('forgets a refused run after a day and an ended run after 30 days', () => {
    const { store, host, database } = ledger();
    host.refusal = 'not_configured';
    store.run(input('op-2026-11-28-0007'), NOW);
    host.refusal = null;
    store.run(input('op-2026-11-28-0008'), NOW);
    host.progress = { state: 'succeeded' };
    store.read('op-2026-11-28-0008', NOW);
    store.run(input('op-2026-11-29-0009'), NOW + REFUSED_RETENTION_MS + 1);
    expect(
      (database.prepare('SELECT run_id FROM op_runs ORDER BY run_id').all() as { run_id: string }[]).map(
        (row) => row.run_id,
      ),
    ).toEqual(['op-2026-11-28-0008', 'op-2026-11-29-0009']);
    store.run(input('op-2026-12-29-0010'), NOW + RUN_RETENTION_MS + 1);
    expect(store.read('op-2026-11-28-0008', NOW + RUN_RETENTION_MS + 1)).toBeNull();
  });
});

describe('the Alarm scheduler', () => {
  it('runs the job due first, a tie in backup, scan, cleanup, drill, own_drill, copy, kv_copy, retention order, and arms for the earliest next one', () => {
    const base = {
      backup: Infinity,
      scan: Infinity,
      cleanup: Infinity,
      drill: Infinity,
      own_drill: Infinity,
      copy: Infinity,
      kv_copy: Infinity,
      retention: Infinity,
    };
    expect(dueJob({ ...base, backup: NOW, drill: NOW - 1 }, NOW)).toBe('drill');
    expect(dueJob({ ...base, backup: NOW, drill: NOW, copy: NOW - 1 }, NOW)).toBe('copy');
    expect(dueJob({ ...base, drill: NOW, copy: NOW }, NOW)).toBe('drill');
    expect(dueJob({ ...base, copy: NOW, kv_copy: NOW - 1 }, NOW)).toBe('kv_copy');
    expect(dueJob({ ...base, copy: NOW, kv_copy: NOW }, NOW)).toBe('copy');
    expect(dueJob({ ...base, cleanup: NOW, retention: NOW }, NOW)).toBe('cleanup');
    expect(dueJob({ ...base, kv_copy: NOW, retention: NOW - 1 }, NOW)).toBe('retention');
    expect(dueJob({ ...base, backup: NOW + 5, scan: NOW + 1 }, NOW)).toBeNull();
    expect(dueJob({ ...base, backup: NOW - 10, scan: NOW - 20 }, NOW)).toBe('scan');
    expect(dueJob({ ...base, backup: NOW - 20, scan: NOW - 10 }, NOW)).toBe('backup');
    expect(dueJob({ ...base, backup: NOW, scan: NOW }, NOW)).toBe('backup');
    expect(dueJob(backupOnly(NOW), NOW)).toBe('backup');
    expect(backupOnly(Infinity)).toEqual(base);
    expect(dueJob({ ...base, drill: NOW, own_drill: NOW }, NOW)).toBe('drill');
    expect(dueJob({ ...base, drill: NOW, own_drill: NOW - 1, copy: NOW }, NOW)).toBe('own_drill');
    expect(nextAlarm({ ...base, backup: NOW + 86_400_000, scan: NOW + 1000 }, NOW)).toBe(NOW + 1000);
    expect(nextAlarm({ ...base, backup: 0 }, NOW + 1000)).toBe(NOW + 1000);
    expect(nextAlarm(base, NOW)).toBeNull();
  });

  it('interleaves a running scan, a backup job, a cleanup, the restore drills and copies a run at a time, so none starves another', () => {
    const dues = {
      backup: NOW,
      scan: NOW,
      cleanup: NOW,
      drill: NOW,
      own_drill: NOW,
      copy: NOW,
      kv_copy: NOW,
      retention: NOW,
    };
    const ran: string[] = [];
    for (let at = NOW; ran.length < 16; at += 1000) {
      const job = dueJob(dues, at);
      if (job === null) continue;
      ran.push(job);
      dues[job] = at + 1000;
    }
    expect(ran).toEqual([
      'backup',
      'scan',
      'cleanup',
      'drill',
      'own_drill',
      'copy',
      'kv_copy',
      'retention',
      'backup',
      'scan',
      'cleanup',
      'drill',
      'own_drill',
      'copy',
      'kv_copy',
      'retention',
    ]);
  });
});
