// ops.catalog.v1, Mail Hero side, without workerd: input rules, backup_now's and retry_failed_deliveries' refusals, the
// run ledger (idempotency, states, pruning) and the coordinator's routes with the real native backup runner on SQLite.
// Every produced run is read back strictly with the contract's rules (proto/ops/catalog/v1/op_catalog.proto, the wire
// codec). native-backup-runner-runtime.test.mjs runs a backup_now snapshot to its end in workerd; ops-retry.test.mjs
// runs retry_failed_deliveries' statements on the production schema; native-ops-runtime.test.mjs calls runOp and
// getOpRun through a real service binding. The first test holds mail-hero/app.toml's `[[operations]]`
// (tools/service-catalog) equal to what this code implements.
import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { DatabaseSync } from 'node:sqlite';
import { parse } from 'smol-toml';
import { OpRunSchema } from '@ziyixi/proto/ops/catalog/v1/op_catalog_pb';
import { fromWire } from '@ziyixi/proto/wire-json';
import { OPS_LIMITS } from '../../../contracts/ops-v1/ops-v1.ts';
import {
  backupNowRefusal,
  MAX_REFUSED,
  MAX_RUNS,
  OPERATION_TABLE,
  OPERATIONS,
  OpRunStore,
  parseRunId,
  parseRunOpInput,
  pauseRefusal,
  RECENT_BACKUP_MS,
  REFUSED_RETENTION_MS,
  retryRefusal,
  RUN_RETENTION_MS,
} from '../src/native/ops-catalog.ts';
import {
  MAIL_HERO_CAPABILITIES,
  OP_CATALOG_ERROR_CODES,
  opsCall,
  opsGetOpRun,
  opsRunOp,
} from '../src/native/ops-core.ts';
import { parseGuardInput } from '../src/native/ops-guard.ts';
import { MailCoordinator } from '../src/native/coordinator.ts';

const NOW = Date.parse('2026-11-28T12:00:00.000Z');
const HOUR = 3600_000,
  DAY = 24 * HOUR;
const iso = (offset) => new Date(NOW + offset).toISOString();
/** `value` after a strict read with the contract's rules (it throws on anything the contract refuses). */
function valid(value) {
  fromWire(OpRunSchema, value, { strict: true });
  return value;
}
const input = (fields = {}) => ({
  run_id: 'op-2026-11-28-3f9c1a2b',
  op: 'backup_now',
  target: null,
  until: null,
  reason: 'backup_stale',
  via: 'agent',
  ...fields,
});
async function rejects(promise, code) {
  await assert.rejects(promise, (error) => error instanceof Error && error.message === code);
}

/** The Durable Object storage surface OpRunStore uses, on real SQLite. */
function storage() {
  const db = new DatabaseSync(':memory:');
  return {
    db,
    sql: {
      exec(sql, ...args) {
        const query = db.prepare(sql),
          rows = query.columns().length ? query.all(...args).map((row) => ({ ...row })) : (query.run(...args), []);
        return { toArray: () => rows, one: () => rows[0] };
      },
    },
    transactionSync(callback) {
      db.exec('BEGIN');
      try {
        const value = callback();
        db.exec('COMMIT');
        return value;
      } catch (error) {
        db.exec('ROLLBACK');
        throw error;
      }
    },
  };
}
const RETRY_FACTS = { maintenance: false, forceSendPaused: false, opPaused: false, backupActive: false };
const TARGET = { sendPaused: false, forwarding: true, endpointPaused: false, endpointBlocked: false, eligible: true };
/** The hosts of backup_now and retry_failed_deliveries with settable facts that record what the store asked of them. */
function host(facts = {}) {
  const calls = { lastComplete: 0, started: [], target: 0, retry: 0, enqueued: [], ended: 0 };
  const value = {
    facts: { maintenance: false, configured: true, enabled: true, active: false, manualRequired: false, ...facts },
    lastComplete: null,
    progress: new Map(),
    calls,
    retryFacts: { ...RETRY_FACTS },
    target: { ...TARGET },
    retried: ['3b8d6a3e-0d47-4c5f-9a3b-8f0e2f1c7d11', '5c2e9b1f-6a8d-4e3c-b7f2-1d4a9e8c3b22'],
    retry: null,
    pauseMaintenance: false,
  };
  value.hosts = {
    backupNow: {
      facts: () => value.facts,
      lastComplete: async () => {
        calls.lastComplete++;
        return value.lastComplete;
      },
      start: (runId) => {
        calls.started.push(runId);
        value.progress.set(runId, 'queued');
      },
      progress: (runId) => value.progress.get(runId) ?? null,
    },
    retryFailed: {
      facts: () => value.retryFacts,
      target: async (now) => {
        calls.target++;
        calls.targetAt = now;
        return value.target;
      },
      retry: async (now) => {
        calls.retry++;
        calls.retryAt = now;
        return value.retry ? value.retry() : value.retried;
      },
      enqueue: (ids) => {
        calls.enqueued.push(...ids);
      },
    },
    pauseSending: {
      maintenance: () => value.pauseMaintenance,
      ended: () => {
        calls.ended++;
      },
    },
  };
  return value;
}
/** The hosts' state (`facts`, `lastComplete`, `progress`, `retryFacts`, `target`, `retried`, `retry`, `calls`), the
 * ledger's SQLite and the store. */
function ledger(facts) {
  const s = storage(),
    h = host(facts);
  return Object.assign(h, { db: s.db, storage: s, store: new OpRunStore(s, h.hosts) });
}
const retryInput = (fields = {}) => input({ op: 'retry_failed_deliveries', reason: 'delivery_failed', ...fields });
const pauseInput = (fields = {}) =>
  input({ op: 'pause_sending', reason: 'endpoint_blocked', until: iso(2 * HOUR), ...fields });

test('app.toml declares exactly the operations this code runs, with the facts it enforces (capability op_catalog)', async () => {
  const manifest = parse(readFileSync(new URL('../../app.toml', import.meta.url), 'utf8'));
  assert.equal(
    manifest.operations_test,
    'mail-hero/cloudflare/test/ops-catalog.test.mjs',
    'the catalog names this test',
  );
  const runs = manifest.operations.filter((op) => op.method === 'run_op');
  assert.deepEqual(
    runs.map((op) => op.id),
    OPERATIONS,
  );
  assert.ok(MAIL_HERO_CAPABILITIES.includes('op_catalog'), 'Home calls only an app whose status has op_catalog');
  for (const op of runs) {
    assert.deepEqual(
      {
        tier: op.tier,
        undo: op.undo,
        target: op.target ?? null,
        untilMaxHours: op.until_max_hours ?? null,
        perUtcDay: op.per_utc_day ?? null,
        via: op.via ?? null,
      },
      OPERATION_TABLE[op.id],
      op.id,
    );
  }
  // What the table says is what the code does: backup_now takes no target and no until, starts once a UTC day, and
  // whoever asks.
  const facts = { maintenance: false, configured: true, enabled: true, active: false, manualRequired: false };
  const { perUtcDay } = OPERATION_TABLE.backup_now;
  assert.equal(backupNowRefusal({ target: 'namespace-1' }, facts, 0, null, NOW), 'invalid_argument');
  assert.equal(backupNowRefusal({ until: iso(HOUR) }, facts, 0, null, NOW), 'invalid_argument');
  assert.equal(backupNowRefusal({}, facts, perUtcDay - 1, null, NOW), null);
  assert.equal(backupNowRefusal({}, facts, perUtcDay, null, NOW), 'daily_cap');
  for (const via of ['home', 'agent', 'owner_mcp', 'owner_home'])
    assert.equal(valid(await ledger().store.run(input({ via }), NOW)).state, 'queued', via);
  // retry_failed_deliveries: no target, no until, its own runs a UTC day, whoever asks.
  const retry = OPERATION_TABLE.retry_failed_deliveries.perUtcDay;
  assert.equal(retryRefusal({ target: 'namespace-1' }, RETRY_FACTS, 0, false, TARGET), 'invalid_argument');
  assert.equal(retryRefusal({ until: iso(HOUR) }, RETRY_FACTS, 0, false, TARGET), 'invalid_argument');
  assert.equal(retryRefusal({}, RETRY_FACTS, retry - 1, false, TARGET), null);
  assert.equal(retryRefusal({}, RETRY_FACTS, retry, false, TARGET), 'daily_cap');
  for (const via of ['home', 'agent', 'owner_mcp', 'owner_home'])
    assert.equal(valid(await ledger().store.run(retryInput({ via }), NOW)).state, 'succeeded', via);
  // pause_sending: no target, always an until within its bound (one at or before now ends the hold), no daily limit,
  // whoever asks.
  const pauseBound = OPERATION_TABLE.pause_sending.untilMaxHours * HOUR;
  assert.equal(pauseRefusal({ target: 'namespace-1', until: iso(HOUR) }, false, NOW), 'invalid_argument');
  assert.equal(pauseRefusal({}, false, NOW), 'invalid_argument', 'the hold always ends by itself');
  assert.equal(pauseRefusal({ until: iso(pauseBound) }, false, NOW), null);
  assert.equal(pauseRefusal({ until: iso(pauseBound + 1000) }, false, NOW), 'until_too_far');
  assert.equal(pauseRefusal({ until: iso(-DAY) }, false, NOW), null, 'an end');
  for (const via of ['home', 'agent', 'owner_mcp', 'owner_home'])
    assert.equal(valid(await ledger().store.run(pauseInput({ via }), NOW)).state, 'succeeded', via);
  const many = ledger();
  for (let i = 0; i < 12; i++)
    assert.equal(
      valid(
        await many.store.run(
          pauseInput({ run_id: `op-2026-11-28-000001${String(i).padStart(2, '0')}` }),
          NOW + i * 1000,
        ),
      ).state,
      'succeeded',
      'no daily limit',
    );
  // ops-v1's guard is the operation shed, declared exactly when this release has the guard, with the bound it enforces.
  const shed = manifest.operations.filter((op) => op.method === 'set_guard');
  assert.deepEqual(
    shed.map((op) => op.id),
    MAIL_HERO_CAPABILITIES.includes('guard') ? ['shed'] : [],
  );
  const bound = shed[0].until_max_hours * HOUR;
  assert.equal(bound, OPS_LIMITS.guardMaxAheadSeconds * 1000);
  assert.equal(parseGuardInput({ level: 'shed', reason: 'quota_high', until: iso(bound) }, NOW).until, NOW + bound);
  assert.throws(
    () => parseGuardInput({ level: 'shed', reason: 'quota_high', until: iso(bound + 1000) }, NOW),
    /^Error: invalid_input$/,
  );
});

test("runOp input: the contract's rules strictly, every field present, codes only", () => {
  const parsed = parseRunOpInput(input());
  assert.deepEqual(
    [parsed.runId, parsed.op, parsed.target, parsed.until, parsed.reason, parsed.via],
    ['op-2026-11-28-3f9c1a2b', 'backup_now', undefined, undefined, 'backup_stale', 'agent'],
  );
  assert.equal(parseRunOpInput(input({ target: 'namespace-1', until: iso(HOUR) })).target, 'namespace-1');
  for (const value of [
    null,
    [],
    'backup_now',
    {},
    input({ run_id: 'short' }),
    input({ run_id: '-leading-dash' }),
    input({ run_id: 'Op-Upper-Case' }),
    input({ run_id: 'a'.repeat(65) }),
    input({ op: 'Backup now' }),
    input({ op: 'backup_now\n' }),
    input({ reason: 'free text' }),
    input({ via: 'someone' }),
    input({ until: '2026-11-28T13:00:00+01:00' }),
    input({ target: 'a b' }),
    input({ extra: 1 }),
    (({ target: _, ...rest }) => rest)(input()),
    (({ via: _, ...rest }) => rest)(input()),
  ]) {
    assert.throws(() => parseRunOpInput(value), /^Error: invalid_input$/, JSON.stringify(value));
  }
  assert.equal(parseRunId('op-2026-11-28-3f9c1a2b'), 'op-2026-11-28-3f9c1a2b');
  for (const value of [null, '', 'short', 'op 2026', 'OP-2026-11-28', 'a'.repeat(65), 42])
    assert.throws(() => parseRunId(value), /^Error: invalid_input$/, String(value));
});

test('backup_now refusals, in order', () => {
  const facts = { maintenance: false, configured: true, enabled: true, active: false, manualRequired: false };
  const refusal = (overrides = {}, request = {}, started = 0, last = null) =>
    backupNowRefusal(request, { ...facts, ...overrides }, started, last, NOW);
  assert.equal(refusal(), null);
  assert.equal(refusal({}, { target: 'x' }), 'invalid_argument');
  assert.equal(refusal({}, { until: iso(HOUR) }), 'invalid_argument');
  assert.equal(refusal({ maintenance: true, configured: false, enabled: false, manualRequired: true }), 'maintenance');
  assert.equal(refusal({ configured: false, enabled: false, manualRequired: true }), 'backup_unconfigured');
  assert.equal(refusal({ enabled: false, manualRequired: true, active: true }, {}, 1), 'backup_disabled');
  assert.equal(refusal({ manualRequired: true, active: true }, {}, 1), 'manual_required');
  assert.equal(refusal({ active: true }, {}, 1), 'daily_cap');
  assert.equal(refusal({ active: true }, {}, 0, NOW - HOUR), 'busy');
  assert.equal(refusal({}, {}, 0, NOW - HOUR), 'recent_backup');
  assert.equal(refusal({}, {}, 0, NOW - RECENT_BACKUP_MS + 1), 'recent_backup');
  assert.equal(refusal({}, {}, 0, NOW - RECENT_BACKUP_MS), null, 'a backup exactly that old allows a new one');
  assert.equal(RECENT_BACKUP_MS, 20 * HOUR);
});

test("backup_now: queued, running, succeeded with the snapshot's counters; the same input answers the same run", async () => {
  const l = ledger();
  const queued = valid(await l.store.run(input(), NOW));
  assert.deepEqual(queued, {
    run_id: 'op-2026-11-28-3f9c1a2b',
    op: 'backup_now',
    state: 'queued',
    code: null,
    started_at: iso(0),
    finished_at: null,
    effect_until: null,
    counters: {},
  });
  assert.deepEqual(l.calls.started, ['op-2026-11-28-3f9c1a2b']);
  assert.equal(l.calls.lastComplete, 1);
  assert.deepEqual(
    valid(await l.store.run(input(), NOW + 60_000)),
    queued,
    'idempotent: no second start, no second read',
  );
  assert.deepEqual(l.calls.started.length, 1);
  assert.equal(l.calls.lastComplete, 1);
  l.progress.set('op-2026-11-28-3f9c1a2b', 'running');
  assert.equal(valid(l.store.read('op-2026-11-28-3f9c1a2b', NOW + 120_000)).state, 'running');
  l.store.finishBackupNow(
    'op-2026-11-28-3f9c1a2b',
    { succeeded: true, error: null, files: 42, bytes: 123456 },
    NOW + 600_000,
  );
  l.store.finishBackupNow(
    'op-2026-11-28-3f9c1a2b',
    { succeeded: false, error: 'native_backup_failed', files: null, bytes: null },
    NOW + 700_000,
  );
  l.progress.delete('op-2026-11-28-3f9c1a2b');
  const done = valid(l.store.read('op-2026-11-28-3f9c1a2b', NOW + DAY));
  assert.deepEqual(
    done,
    { ...queued, state: 'succeeded', finished_at: iso(600_000), counters: { files: 42, bytes: 123456 } },
    'only the first report is recorded',
  );
  assert.deepEqual(
    valid(await l.store.run(input(), NOW + 2 * DAY)),
    done,
    'a finished run answers as recorded, also another day',
  );
  // Another input with the same run_id: refused, the recorded run unchanged.
  for (const other of [
    input({ reason: 'owner_request' }),
    input({ via: 'owner_home' }),
    input({ op: 'retry_failed' }),
  ]) {
    assert.deepEqual(valid(await l.store.run(other, NOW + 3 * DAY)), {
      run_id: other.run_id,
      op: other.op,
      state: 'refused',
      code: 'run_id_reused',
      started_at: iso(3 * DAY),
      finished_at: iso(3 * DAY),
      effect_until: null,
      counters: {},
    });
  }
  assert.deepEqual(l.store.read('op-2026-11-28-3f9c1a2b', NOW + 3 * DAY), done);
  assert.equal(l.store.read('op-2026-11-28-00000000', NOW), null, 'a run this app never started');
});

test("backup_now: a failure reports the runner's code, or backup_failed for anything that is not a code", async () => {
  const l = ledger();
  const queued = await l.store.run(input(), NOW);
  l.store.finishBackupNow(
    input().run_id,
    { succeeded: false, error: 'native_backup_readback_failed', files: null, bytes: null },
    NOW + HOUR,
  );
  assert.deepEqual(valid(l.store.read(input().run_id, NOW + HOUR)), {
    ...queued,
    state: 'failed',
    code: 'native_backup_readback_failed',
    finished_at: iso(HOUR),
  });
  await l.store.run(input({ run_id: 'op-2026-11-29-00000001' }), NOW + DAY);
  l.store.finishBackupNow(
    'op-2026-11-29-00000001',
    { succeeded: false, error: 'native_backup_' + 'x'.repeat(40), files: null, bytes: null },
    NOW + DAY,
  );
  assert.equal(valid(l.store.read('op-2026-11-29-00000001', NOW + DAY)).code, 'backup_failed');
  // A run the runner no longer holds without having reported its end reads failed, once and for good.
  await l.store.run(input({ run_id: 'op-2026-11-30-00000002' }), NOW + 2 * DAY);
  l.progress.delete('op-2026-11-30-00000002');
  const lost = valid(l.store.read('op-2026-11-30-00000002', NOW + 2 * DAY + 5000));
  assert.deepEqual([lost.state, lost.code, lost.finished_at], ['failed', 'run_lost', iso(2 * DAY + 5000)]);
  assert.deepEqual(l.store.read('op-2026-11-30-00000002', NOW + 3 * DAY), lost);
});

test('every refusal is a recorded run that never starts anything, answered again for the same input', async () => {
  const cases = [
    ['unknown_op', {}, input({ op: 'reboot_everything' })],
    ['invalid_argument', {}, input({ target: 'namespace-1' })],
    ['invalid_argument', {}, input({ until: iso(HOUR) })],
    ['maintenance', { maintenance: true }, input()],
    ['backup_unconfigured', { configured: false }, input()],
    ['backup_disabled', { enabled: false }, input()],
    ['manual_required', { manualRequired: true }, input()],
    ['busy', { active: true }, input()],
  ];
  for (const [code, facts, request] of cases) {
    const l = ledger(facts);
    const refused = valid(await l.store.run(request, NOW));
    assert.deepEqual(
      refused,
      {
        run_id: request.run_id,
        op: request.op,
        state: 'refused',
        code,
        started_at: iso(0),
        finished_at: iso(0),
        effect_until: null,
        counters: {},
      },
      code,
    );
    assert.deepEqual(l.calls.started, [], `${code}: nothing started`);
    assert.equal(l.calls.lastComplete, 0, `${code}: no D1 read for a run another rule refuses`);
    l.facts = { maintenance: false, configured: true, enabled: true, active: false, manualRequired: false };
    assert.deepEqual(
      await l.store.run(request, NOW + HOUR),
      refused,
      `${code}: the same input answers the same refused run`,
    );
    assert.deepEqual(l.calls.started, []);
  }
  // recent_backup reads the last complete backup once, and only for a run that would otherwise start.
  const recent = ledger();
  recent.lastComplete = NOW - 3 * HOUR;
  assert.equal(valid(await recent.store.run(input(), NOW)).code, 'recent_backup');
  assert.equal(recent.calls.lastComplete, 1);
  assert.deepEqual(recent.calls.started, []);
  recent.lastComplete = NOW - RECENT_BACKUP_MS;
  assert.equal(
    valid(await recent.store.run(input({ run_id: 'op-2026-11-28-00000003' }), NOW)).state,
    'queued',
    'refusals do not count toward the daily cap',
  );
});

test('daily_cap: one started run per UTC day, a failed one included', async () => {
  const l = ledger();
  assert.equal((await l.store.run(input(), NOW)).state, 'queued');
  l.store.finishBackupNow(
    input().run_id,
    { succeeded: false, error: 'native_backup_failed', files: null, bytes: null },
    NOW + HOUR,
  );
  const second = input({ run_id: 'op-2026-11-28-00000004' });
  assert.equal(
    valid(await l.store.run(second, NOW + 2 * HOUR)).code,
    'daily_cap',
    'a failed run counts: at most one a day',
  );
  const tomorrow = Date.parse('2026-11-29T00:00:00.000Z');
  assert.equal(
    valid(await l.store.run(input({ run_id: 'op-2026-11-29-00000005' }), tomorrow)).state,
    'queued',
    'the next UTC day',
  );
  assert.deepEqual(l.calls.started, [input().run_id, 'op-2026-11-29-00000005']);
});

test('retry_failed_deliveries refusals, in order: the local rules before its one read', () => {
  const cap = OPERATION_TABLE.retry_failed_deliveries.perUtcDay;
  const refusal = (facts = {}, target = {}, request = {}, started = 0, busy = false, read = true) =>
    retryRefusal(request, { ...RETRY_FACTS, ...facts }, started, busy, read ? { ...TARGET, ...target } : null);
  const local = { maintenance: true, forceSendPaused: true, opPaused: true, backupActive: true };
  const held = { sendPaused: true, forwarding: false, endpointPaused: true, endpointBlocked: true, eligible: false };
  assert.equal(refusal(), null);
  assert.equal(refusal({}, held, {}, 0, false, false), null, 'before the read only the local rules apply');
  assert.equal(refusal(local, held, { target: 'x' }, cap, true), 'invalid_argument');
  assert.equal(refusal(local, held, { until: iso(HOUR) }, cap, true), 'invalid_argument');
  assert.equal(refusal(local, held, {}, cap, true), 'maintenance');
  assert.equal(
    refusal({ forceSendPaused: true, opPaused: true, backupActive: true }, held, {}, cap, true),
    'force_send_paused',
    "the deployment's hold",
  );
  assert.equal(
    refusal({ opPaused: true, backupActive: true }, held, {}, cap, true),
    'op_paused',
    "pause_sending's hold",
  );
  assert.equal(refusal({ backupActive: true }, held, {}, cap, true), 'daily_cap');
  assert.equal(refusal({ backupActive: true }, held, {}, cap - 1, true), 'backup_active');
  assert.equal(refusal({}, held, {}, 0, true), 'busy');
  assert.equal(refusal({}, held), 'send_paused', "the owner's pause");
  assert.equal(refusal({}, { ...held, sendPaused: false }), 'forwarding_off');
  assert.equal(refusal({}, { ...held, sendPaused: false, forwarding: true }), 'endpoint_paused');
  assert.equal(
    refusal({}, { ...held, sendPaused: false, forwarding: true, endpointPaused: false }),
    'endpoint_blocked',
  );
  assert.equal(refusal({}, { eligible: false }), 'nothing_to_retry');
  assert.equal(cap, 4);
});

const RETRY_ID = 'op-2026-11-28-3f9c1a2b';
const tick = () => new Promise((resolve) => setImmediate(resolve));
test('retry_failed_deliveries: one pass inside runOp, succeeded with its count; the same input answers the same run', async () => {
  const l = ledger();
  const done = valid(await l.store.run(retryInput(), NOW));
  assert.deepEqual(done, {
    run_id: RETRY_ID,
    op: 'retry_failed_deliveries',
    state: 'succeeded',
    code: null,
    started_at: iso(0),
    finished_at: iso(0),
    effect_until: null,
    counters: { retried: 2 },
  });
  assert.deepEqual(
    [l.calls.target, l.calls.targetAt, l.calls.retry, l.calls.retryAt],
    [1, NOW, 1, NOW],
    "one read, one pass, at the run's time",
  );
  assert.deepEqual(l.calls.enqueued, l.retried, "each retried event's job is scheduled");
  assert.deepEqual(
    [l.calls.started, l.calls.lastComplete, l.store.writing()],
    [[], 0, false],
    "backup_now's host untouched; the pass is over",
  );
  assert.deepEqual(valid(await l.store.run(retryInput(), NOW + HOUR)), done, 'idempotent: no second read or pass');
  assert.deepEqual(valid(l.store.read(RETRY_ID, NOW + DAY)), done);
  assert.deepEqual([l.calls.target, l.calls.retry, l.calls.enqueued.length], [1, 1, 2]);
  assert.equal(valid(await l.store.run(retryInput({ reason: 'owner_request' }), NOW + HOUR)).code, 'run_id_reused');
  // What qualified at the read may have changed before the statement: the pass sets none, and says so.
  l.retried = [];
  const none = valid(await l.store.run(retryInput({ run_id: 'op-2026-11-28-00000011' }), NOW + HOUR));
  assert.deepEqual([none.state, none.counters], ['succeeded', { retried: 0 }]);
});

test('retry_failed_deliveries: a refusal before the read reads nothing; one after it never writes; both are answered again', async () => {
  const cases = [
    ['invalid_argument', {}, {}, retryInput({ target: 'namespace-1' }), 0],
    ['invalid_argument', {}, {}, retryInput({ until: iso(HOUR) }), 0],
    ['maintenance', { maintenance: true }, {}, retryInput(), 0],
    ['force_send_paused', { forceSendPaused: true }, {}, retryInput(), 0],
    ['op_paused', { opPaused: true }, {}, retryInput(), 0],
    ['backup_active', { backupActive: true }, {}, retryInput(), 0],
    ['send_paused', {}, { sendPaused: true }, retryInput(), 1],
    ['forwarding_off', {}, { forwarding: false }, retryInput(), 1],
    ['endpoint_paused', {}, { endpointPaused: true }, retryInput(), 1],
    ['endpoint_blocked', {}, { endpointBlocked: true }, retryInput(), 1],
    ['nothing_to_retry', {}, { eligible: false }, retryInput(), 1],
  ];
  for (const [code, facts, target, request, reads] of cases) {
    const l = ledger();
    Object.assign(l.retryFacts, facts);
    Object.assign(l.target, target);
    const refused = valid(await l.store.run(request, NOW));
    assert.deepEqual(
      refused,
      {
        run_id: request.run_id,
        op: 'retry_failed_deliveries',
        state: 'refused',
        code,
        started_at: iso(0),
        finished_at: iso(0),
        effect_until: null,
        counters: {},
      },
      code,
    );
    assert.deepEqual(
      [l.calls.target, l.calls.retry, l.calls.enqueued],
      [reads, 0, []],
      `${code}: ${reads} read, no pass`,
    );
    l.retryFacts = { ...RETRY_FACTS };
    l.target = { ...TARGET };
    assert.deepEqual(
      await l.store.run(request, NOW + HOUR),
      refused,
      `${code}: the same input answers the same refused run`,
    );
    assert.equal(l.calls.retry, 0);
    assert.equal(
      valid(await l.store.run(retryInput({ run_id: 'op-2026-11-28-00000012' }), NOW + HOUR)).state,
      'succeeded',
      `${code}: a refusal is not a start`,
    );
  }
  // A read that fails leaves nothing behind: runOp rejects (the coordinator answers unavailable) and nothing is recorded.
  const broken = ledger();
  broken.hosts.retryFailed.target = async () => {
    throw new Error('D1_ERROR: synthetic');
  };
  await assert.rejects(broken.store.run(retryInput(), NOW));
  assert.deepEqual([broken.store.read(RETRY_ID, NOW), broken.store.writing()], [null, false]);
});

test('pause_sending refusals, in order', () => {
  const refusal = (request, maintenance = false) => pauseRefusal(request, maintenance, NOW);
  assert.equal(refusal({ target: 'x', until: iso(30 * HOUR) }, true), 'invalid_argument');
  assert.equal(refusal({}, true), 'invalid_argument');
  assert.equal(refusal({ until: iso(30 * HOUR) }, true), 'until_too_far');
  assert.equal(refusal({ until: iso(HOUR) }, true), 'maintenance');
  assert.equal(refusal({ until: iso(0) }, true), 'maintenance', 'an end too: the hold ends by itself');
  assert.equal(refusal({ until: iso(HOUR) }), null);
  assert.equal(OPERATION_TABLE.pause_sending.untilMaxHours, 24);
});

test('pause_sending: a hold until its until, replaced by a later run, ended early by an until at or before now', async () => {
  const l = ledger();
  assert.equal(l.store.pause(NOW), null);
  const held = valid(await l.store.run(pauseInput(), NOW));
  assert.deepEqual(held, {
    run_id: RETRY_ID,
    op: 'pause_sending',
    state: 'succeeded',
    code: null,
    started_at: iso(0),
    finished_at: iso(0),
    effect_until: iso(2 * HOUR),
    counters: {},
  });
  assert.deepEqual(l.store.pause(NOW + HOUR), { runId: RETRY_ID, until: NOW + 2 * HOUR, since: NOW });
  assert.equal(l.store.pauseEnd(), NOW + 2 * HOUR);
  assert.deepEqual(
    [l.calls.target, l.calls.lastComplete, l.calls.started, l.calls.ended],
    [0, 0, [], 0],
    'no read, no other host',
  );
  assert.deepEqual(valid(await l.store.run(pauseInput(), NOW + 60_000)), held, 'idempotent per run_id');
  assert.equal(valid(await l.store.run(pauseInput({ until: iso(3 * HOUR) }), NOW + 60_000)).code, 'run_id_reused');
  // A later run replaces the hold: sooner here; the hold keeps its beginning, the earlier run keeps the end it set.
  const sooner = valid(
    await l.store.run(pauseInput({ run_id: 'op-2026-11-28-00000031', until: iso(90 * 60_000) }), NOW + HOUR),
  );
  assert.deepEqual([sooner.state, sooner.effect_until, sooner.counters], ['succeeded', iso(90 * 60_000), {}]);
  assert.deepEqual(l.store.pause(NOW + HOUR), {
    runId: 'op-2026-11-28-00000031',
    until: NOW + 90 * 60_000,
    since: NOW,
  });
  assert.equal(
    valid(l.store.read(RETRY_ID, NOW + HOUR)).effect_until,
    iso(2 * HOUR),
    'a finished run is never rewritten',
  );
  assert.equal(l.store.pause(NOW + 90 * 60_000), null, 'in force only while now < until');
  // An end: until at or before the coordinator's clock.
  const end = valid(
    await l.store.run(pauseInput({ run_id: 'op-2026-11-28-00000032', until: iso(HOUR) }), NOW + HOUR + 1000),
  );
  assert.deepEqual([end.state, end.code, end.effect_until, end.counters], ['succeeded', null, null, { ended: 1 }]);
  assert.deepEqual(
    [l.store.pause(NOW + HOUR + 1000), l.store.pauseEnd(), l.calls.ended],
    [null, null, 1],
    'ended at once, the coordinator told',
  );
  const again = valid(
    await l.store.run(pauseInput({ run_id: 'op-2026-11-28-00000033', until: iso(0) }), NOW + 2 * HOUR),
  );
  assert.deepEqual(
    [again.state, again.counters, l.calls.ended],
    ['succeeded', { ended: 0 }, 1],
    'nothing in force: nothing to end',
  );
  // A new hold after an end begins anew; one whose until has passed is cleared by the coordinator's alarm.
  await l.store.run(pauseInput({ run_id: 'op-2026-11-28-00000034', until: iso(3 * HOUR) }), NOW + 2 * HOUR);
  assert.equal(l.store.pause(NOW + 2 * HOUR).since, NOW + 2 * HOUR);
  assert.equal(l.store.expirePause(NOW + 3 * HOUR - 1), false);
  assert.equal(l.store.pause(NOW + 3 * HOUR), null);
  assert.deepEqual(
    [l.store.expirePause(NOW + 3 * HOUR), l.store.pauseEnd(), l.store.expirePause(NOW + 3 * HOUR)],
    [true, null, false],
  );
  assert.equal(l.calls.ended, 1, 'an expiry is not an end run');
});

test('pause_sending: refused runs change no hold and are answered again', async () => {
  const l = ledger();
  await l.store.run(pauseInput(), NOW);
  for (const [code, request, maintenance] of [
    ['invalid_argument', pauseInput({ run_id: 'op-2026-11-28-00000041', target: 'namespace-1' }), false],
    ['invalid_argument', pauseInput({ run_id: 'op-2026-11-28-00000042', until: null }), false],
    ['until_too_far', pauseInput({ run_id: 'op-2026-11-28-00000043', until: iso(24 * HOUR + 1000) }), false],
    ['maintenance', pauseInput({ run_id: 'op-2026-11-28-00000044', until: iso(0) }), true],
  ]) {
    l.pauseMaintenance = maintenance;
    const refused = valid(await l.store.run(request, NOW));
    assert.deepEqual([refused.state, refused.code, refused.effect_until], ['refused', code, null], code);
    assert.deepEqual(
      l.store.pause(NOW),
      { runId: RETRY_ID, until: NOW + 2 * HOUR, since: NOW },
      `${code}: the hold in force is unchanged`,
    );
    l.pauseMaintenance = false;
    assert.deepEqual(
      await l.store.run(request, NOW + 1000),
      refused,
      `${code}: the same input answers the same refused run`,
    );
  }
  assert.equal(
    valid(await l.store.run(pauseInput({ run_id: 'op-2026-11-28-00000045', until: iso(24 * HOUR) }), NOW)).effect_until,
    iso(24 * HOUR),
    'the bound itself',
  );
});

test('retry_failed_deliveries: a failed statement ends failed and counts toward the daily cap; the cap is per UTC day', async () => {
  const l = ledger();
  l.retry = () => {
    throw new Error('D1_ERROR: synthetic');
  };
  const failed = valid(await l.store.run(retryInput(), NOW));
  assert.deepEqual(
    [failed.state, failed.code, failed.finished_at, failed.counters],
    ['failed', 'retry_unavailable', iso(0), {}],
  );
  assert.deepEqual([l.calls.enqueued, l.store.writing()], [[], false]);
  l.retry = null;
  const cap = OPERATION_TABLE.retry_failed_deliveries.perUtcDay;
  for (let i = 1; i < cap; i++)
    assert.equal(
      valid(await l.store.run(retryInput({ run_id: `op-2026-11-28-0000002${i}` }), NOW + i * HOUR)).state,
      'succeeded',
    );
  const capped = valid(await l.store.run(retryInput({ run_id: 'op-2026-11-28-00000029' }), NOW + 11 * HOUR));
  assert.equal(capped.code, 'daily_cap', 'a failed run counts');
  assert.equal(l.calls.target, cap, 'the cap reads nothing');
  // backup_now keeps its own count.
  assert.equal(valid(await l.store.run(input({ run_id: 'op-2026-11-28-00000030' }), NOW + 11 * HOUR)).state, 'queued');
  assert.equal(
    valid(await l.store.run(retryInput({ run_id: 'op-2026-11-29-00000031' }), Date.parse('2026-11-29T00:00:00.000Z')))
      .state,
    'succeeded',
    'the next UTC day',
  );
});

test('retry_failed_deliveries: while a pass writes, a snapshot waits, another run is busy and the same run reads running', async () => {
  const l = ledger();
  let release;
  l.retry = () =>
    new Promise((resolve) => {
      release = () => resolve(l.retried);
    });
  const first = l.store.run(retryInput(), NOW);
  while (!release) await tick();
  assert.equal(l.store.writing(), true, "the coordinator's snapshot cut waits for it");
  const running = valid(l.store.read(RETRY_ID, NOW + 1000));
  assert.deepEqual([running.state, running.finished_at], ['running', null]);
  assert.deepEqual(
    valid(await l.store.run(retryInput(), NOW + 1000)),
    running,
    'a repeated call answers the run in progress',
  );
  const other = valid(await l.store.run(retryInput({ run_id: 'op-2026-11-28-00000013' }), NOW + 1000));
  assert.equal(other.code, 'busy');
  assert.equal(l.calls.target, 1, 'busy reads nothing');
  release();
  const done = valid(await first);
  assert.deepEqual([done.state, done.counters, l.store.writing()], ['succeeded', { retried: 2 }, false]);
  assert.deepEqual(l.calls.enqueued, l.retried);
});

test('retry_failed_deliveries: a pass the object lost (it restarted) reads failed run_lost, and its run_id never runs again', async () => {
  const l = ledger();
  l.retry = () => new Promise(() => {});
  void l.store.run(retryInput(), NOW);
  while (!l.calls.retry) await tick();
  // A new object on the same storage: the first one restarted while its statement was in flight.
  const restarted = new OpRunStore(l.storage, l.hosts);
  assert.equal(restarted.writing(), false);
  const lost = valid(restarted.read(RETRY_ID, NOW + 5000));
  assert.deepEqual([lost.state, lost.code, lost.finished_at], ['failed', 'run_lost', iso(5000)]);
  assert.deepEqual(valid(await restarted.run(retryInput(), NOW + 6000)), lost, 'answered as recorded, not run again');
  assert.deepEqual([l.calls.target, l.calls.retry], [1, 1]);
});

/** Rows written straight into the ledger: started runs (backup_now, another UTC day) and refused ones. */
function seedRuns(l, kind, count, at, prefix) {
  const insert = l.db.prepare(
    'INSERT INTO ops_runs(run_id,input,op,day,started_at,outcome,code,finished_at) VALUES(?,?,?,?,?,?,?,?)',
  );
  for (let i = 0; i < count; i++) {
    const id = `${prefix}-${String(i).padStart(8, '0')}`;
    if (kind === 'started') insert.run(id, '{}', 'backup_now', '2026-10-01', at, 'succeeded', null, at);
    else insert.run(id, '{}', 'reboot', '2026-10-01', at, 'refused', 'unknown_op', at);
  }
}
const count = (l) => l.db.prepare('SELECT count(*) n FROM ops_runs').get().n;

test('ledger: started runs are pruned 30 days after they started; a full window rejects a start with unavailable', async () => {
  const l = ledger();
  seedRuns(l, 'started', MAX_RUNS, NOW - RUN_RETENTION_MS - 1, 'op-old');
  assert.equal((await l.store.run(input(), NOW)).state, 'queued');
  assert.equal(count(l), 1, 'only the new run is left');
  const full = ledger();
  seedRuns(full, 'started', MAX_RUNS, NOW - DAY, 'op-new');
  await rejects(full.store.run(input({ run_id: 'op-2026-11-28-00000006' }), NOW), 'unavailable');
  assert.equal(full.store.read('op-2026-11-28-00000006', NOW), null, 'nothing recorded');
  assert.deepEqual(full.calls.started, []);
  assert.equal(
    (await full.store.run(input({ run_id: 'op-2026-11-28-00000007', op: 'reboot' }), NOW)).code,
    'unknown_op',
    'a refusal is still recorded',
  );
  assert.equal(
    (await full.store.run(input({ run_id: 'op-2026-11-28-00000006' }), NOW + RUN_RETENTION_MS)).state,
    'queued',
    'after the window, again',
  );
});

test('ledger: refused runs are pruned after a day and bounded apart, so a burst of refusals never blocks a start', async () => {
  const l = ledger();
  seedRuns(l, 'refused', MAX_REFUSED, NOW - REFUSED_RETENTION_MS - 1, 'op-old');
  const refused = valid(await l.store.run(input({ op: 'reboot' }), NOW));
  assert.equal(refused.code, 'unknown_op');
  assert.equal(count(l), 1, 'only the new refusal is left');
  assert.deepEqual(
    await l.store.run(input({ op: 'reboot' }), NOW + HOUR),
    refused,
    'within the day the same input answers the same refusal',
  );
  seedRuns(l, 'refused', MAX_REFUSED - 1, NOW, 'op-burst');
  await rejects(l.store.run(input({ run_id: 'op-2026-11-28-00000008', op: 'reboot' }), NOW + HOUR), 'unavailable');
  assert.equal(l.store.read('op-2026-11-28-00000008', NOW + HOUR), null, 'nothing recorded');
  assert.equal(
    (await l.store.run(input({ run_id: 'op-2026-11-28-00000009' }), NOW + HOUR)).state,
    'queued',
    'a run that may start still starts',
  );
  assert.deepEqual(l.calls.started, ['op-2026-11-28-00000009']);
  assert.equal(
    (await l.store.run(input({ run_id: 'op-2026-11-29-00000010', op: 'reboot' }), NOW + REFUSED_RETENTION_MS + HOUR))
      .code,
    'unknown_op',
    'the next day refusals are recorded again',
  );
  assert.equal(
    l.store.read(refused.run_id, NOW + REFUSED_RETENTION_MS + HOUR),
    null,
    'a refusal is forgotten after a day',
  );
  assert.equal(REFUSED_RETENTION_MS, DAY);
});

test('runOp and getOpRun read their input before any binding is touched; only catalog codes cross the entrypoint', async () => {
  const untouchable = new Proxy(
    {},
    {
      get(_, property) {
        if (property === 'then') return undefined;
        throw new Error(`touched ${String(property)}`);
      },
    },
  );
  for (const value of [
    null,
    {},
    input({ run_id: 'bad id' }),
    input({ via: 'mallory' }),
    input({ op: 'Free Text' }),
    input({ subject: 'x' }),
  ]) {
    await rejects(
      opsCall(() => opsRunOp(untouchable, value)),
      'invalid_input',
    );
  }
  for (const id of [null, '', 'bad id', 'OP-UPPER-CASE'])
    await rejects(
      opsCall(() => opsGetOpRun(untouchable, id), OP_CATALOG_ERROR_CODES),
      'invalid_input',
    );
  let seen;
  const answering = (status, body) => ({
    COORDINATOR: {
      idFromName: (name) => name,
      get: () => ({
        fetch: async (url, init) => {
          seen = { url, method: init.method, body: init.body };
          return body === undefined ? new Response(null, { status }) : Response.json(body, { status });
        },
      }),
    },
  });
  const run = {
    run_id: input().run_id,
    op: 'backup_now',
    state: 'queued',
    code: null,
    started_at: iso(0),
    finished_at: null,
    effect_until: null,
    counters: {},
  };
  assert.deepEqual(await opsCall(() => opsRunOp(answering(200, run), input())), run);
  assert.equal(seen.url, 'https://coordinator/ops/runs');
  assert.deepEqual(JSON.parse(seen.body), input());
  await rejects(
    opsCall(() => opsRunOp(answering(400), input())),
    'invalid_input',
  );
  await rejects(
    opsCall(() => opsRunOp(answering(503), input())),
    'unavailable',
  );
  assert.deepEqual(await opsCall(() => opsGetOpRun(answering(200, run), input().run_id), OP_CATALOG_ERROR_CODES), run);
  assert.equal(seen.url, `https://coordinator/ops/run?run_id=${input().run_id}`);
  assert.equal(seen.method, 'GET');
  await rejects(
    opsCall(() => opsGetOpRun(answering(404), input().run_id), OP_CATALOG_ERROR_CODES),
    'not_found',
  );
  await rejects(
    opsCall(() => opsGetOpRun(answering(503), input().run_id), OP_CATALOG_ERROR_CODES),
    'unavailable',
  );
  await rejects(
    opsCall(async () => {
      throw new Error('not_found');
    }),
    'unavailable',
    'ops-v1 methods keep their own codes',
  );
});

/** MailCoordinator with its real backup runner on SQLite (as native-backup.test.mjs), D1 answering app_settings only. */
function coordinator({ env = {}, settings = {} } = {}) {
  const db = new DatabaseSync(':memory:');
  let alarm = null;
  const statements = [];
  const storage = {
    sql: {
      exec(sql, ...values) {
        const query = db.prepare(sql),
          rows = query.columns().length ? query.all(...values) : (query.run(...values), []);
        return {
          toArray: () => rows,
          one: () => {
            assert.equal(rows.length, 1);
            return rows[0];
          },
        };
      },
    },
    transactionSync(callback) {
      db.exec('BEGIN');
      try {
        const value = callback();
        db.exec('COMMIT');
        return value;
      } catch (error) {
        db.exec('ROLLBACK');
        throw error;
      }
    },
    setAlarm: async (value) => {
      alarm = value;
    },
    getAlarm: async () => alarm,
  };
  const DB = {
    prepare(sql) {
      return {
        bind() {
          return this;
        },
        async first() {
          statements.push(sql);
          return { last_backup_at: null, ...settings };
        },
      };
    },
  };
  const object = new MailCoordinator(
    { storage },
    { DB, BACKUP_STORE: {}, MAIL_STORE: {}, NATIVE_BACKUP_ENABLED: 'true', ...env },
  );
  const call = async (path, value) => {
    const response = await object.fetch(
      new Request(`https://coordinator${path}`, {
        method: value === undefined ? 'GET' : 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: value === undefined ? undefined : JSON.stringify(value),
      }),
    );
    return { status: response.status, body: response.status === 200 ? await response.json() : null };
  };
  const control = () => JSON.parse(db.prepare('SELECT value FROM native_backup_control WHERE id=1').get().value);
  return {
    db,
    call,
    control,
    statements,
    get alarm() {
      return alarm;
    },
  };
}

test("coordinator: backup_now starts the runner's manual snapshot and reads its state from the ledger", async () => {
  const c = coordinator();
  const scheduled = Date.now() + 5 * HOUR;
  c.db
    .prepare('UPDATE native_backup_control SET value=? WHERE id=1')
    .run(JSON.stringify({ phase: 'complete', next_at: scheduled, error: null }));
  const started = await c.call('/ops/runs', input());
  assert.equal(started.status, 200);
  assert.equal(valid(started.body).state, 'queued');
  assert.deepEqual(c.statements, ['SELECT last_backup_at FROM app_settings WHERE id=1'], 'one D1 read');
  assert.deepEqual([c.control().phase, c.control().op_run_id], ['begin', input().run_id]);
  assert.equal(c.control().scheduled_at, scheduled, 'the daily schedule it found is kept for after the snapshot');
  assert.ok(c.alarm <= Date.now() + 1000, 'the Alarm is armed for the snapshot');
  assert.deepEqual((await c.call(`/ops/run?run_id=${input().run_id}`)).body, started.body);
  assert.deepEqual((await c.call('/ops/runs', input())).body, started.body, 'idempotent');
  // The runner holds the lease: running. Another run the same day is refused, nothing replaced.
  c.db
    .prepare('UPDATE native_backup_control SET value=? WHERE id=1')
    .run(JSON.stringify({ ...c.control(), phase: 'export', id: crypto.randomUUID() }));
  assert.equal((await c.call(`/ops/run?run_id=${input().run_id}`)).body.state, 'running');
  assert.equal((await c.call('/ops/runs', input({ run_id: 'op-2026-11-28-00000007' }))).body.code, 'daily_cap');
  assert.equal(c.control().phase, 'export');
  assert.equal((await c.call('/ops/run?run_id=op-2026-11-28-99999999')).status, 404);
  assert.equal((await c.call('/ops/runs', { run_id: 'bad id' })).status, 400);
});

test('coordinator: a runner stopped for the owner stays stopped; a scheduled snapshot in progress is busy', async () => {
  const stopped = coordinator();
  const failed = {
    phase: 'failed',
    next_at: Date.now(),
    error: 'native_backup_attachment_reference_missing',
    manual_required: true,
  };
  stopped.db.prepare('UPDATE native_backup_control SET value=? WHERE id=1').run(JSON.stringify(failed));
  assert.equal(valid((await stopped.call('/ops/runs', input())).body).code, 'manual_required');
  assert.deepEqual(stopped.control(), failed, 'manual_required is never cleared by the operation');
  assert.deepEqual(stopped.statements, [], 'and nothing was read from D1');
  const running = coordinator();
  running.db
    .prepare('UPDATE native_backup_control SET value=? WHERE id=1')
    .run(JSON.stringify({ phase: 'copy', next_at: Date.now(), error: null, id: crypto.randomUUID() }));
  assert.equal((await running.call('/ops/runs', input())).body.code, 'busy');
  assert.equal(running.control().phase, 'copy');
  assert.equal(running.control().op_run_id, undefined);
});

/** A write lease written straight into BackupState's control row (backup-state.ts), as a snapshot leaves it. */
function lease(c, fields) {
  const value = {
    id: crypto.randomUUID(),
    created_at: new Date(Date.now() - 3 * HOUR).toISOString(),
    expires_at: 0,
    cut_seq: null,
    cut_at: null,
    policy: null,
    objects_done: false,
    object_cursor: null,
    ...fields,
  };
  c.db.prepare('INSERT OR REPLACE INTO backup_control VALUES(1,?)').run(JSON.stringify(value));
  return value;
}
const backupControl = (c) => JSON.parse(c.db.prepare('SELECT value FROM backup_control WHERE id=1').get().value);

test('coordinator: a verified lease D1 has not caught up with is a recent backup; a held lease is busy while the runner is idle', async () => {
  // The snapshot verified 2 h ago, its receipt not yet copied to D1's last_backup_at (null here).
  const verified = coordinator();
  const saved = lease(verified, {
    state: 'remote_verified',
    cut_seq: 0,
    cut_at: new Date(Date.now() - 3 * HOUR).toISOString(),
    objects_done: true,
    verified_at: new Date(Date.now() - 2 * HOUR).toISOString(),
    receipt_sync_pending: true,
  });
  const recent = valid((await verified.call('/ops/runs', input())).body);
  assert.deepEqual([recent.state, recent.code], ['refused', 'recent_backup']);
  assert.equal(verified.control().phase, 'idle', 'nothing started');
  assert.deepEqual(verified.statements, ['SELECT last_backup_at FROM app_settings WHERE id=1'], 'one D1 read');
  assert.deepEqual(backupControl(verified), saved, 'the lease is left as it was');
  // Another executor holds the write lease (draining toward its cut) while the native runner is idle.
  const held = coordinator();
  const draining = lease(held, {
    state: 'draining',
    created_at: new Date().toISOString(),
    expires_at: Date.now() + HOUR,
    executor: 'external',
  });
  const busy = valid((await held.call('/ops/runs', input())).body);
  assert.deepEqual([busy.state, busy.code], ['refused', 'busy']);
  assert.deepEqual([held.control().phase, held.control().op_run_id], ['idle', undefined], 'nothing started');
  assert.deepEqual(held.statements, [], 'and nothing was read from D1');
  assert.deepEqual(backupControl(held), draining, 'the lease is left as it was');
});

test("coordinator: recent_backup from D1's last_backup_at, maintenance, a missing backup bucket and automatic backups off refuse", async () => {
  const recent = coordinator({ settings: { last_backup_at: new Date(Date.now() - 2 * HOUR).toISOString() } });
  assert.equal((await recent.call('/ops/runs', input())).body.code, 'recent_backup');
  assert.equal(recent.control().phase, 'idle');
  const old = coordinator({ settings: { last_backup_at: new Date(Date.now() - 30 * HOUR).toISOString() } });
  assert.equal((await old.call('/ops/runs', input())).body.state, 'queued');
  assert.equal(
    (await coordinator({ env: { MAINTENANCE_MODE: 'true' } }).call('/ops/runs', input())).body.code,
    'maintenance',
  );
  assert.equal(
    (await coordinator({ env: { BACKUP_STORE: undefined } }).call('/ops/runs', input())).body.code,
    'backup_unconfigured',
  );
  // The deployment switch is the upper bound: off (or unset), the operation starts nothing; the owner's request still can.
  for (const value of ['false', undefined]) {
    const off = coordinator({ env: { NATIVE_BACKUP_ENABLED: value } });
    assert.equal(valid((await off.call('/ops/runs', input())).body).code, 'backup_disabled', String(value));
    assert.deepEqual([off.control().phase, off.statements], ['idle', []], 'nothing started, nothing read from D1');
    assert.equal((await off.call('/backup/native/run', { version: 2, request_id: crypto.randomUUID() })).status, 202);
    assert.equal(off.control().phase, 'begin');
  }
});

test('coordinator: pause_sending holds sending in its own SQLite, reports it, wakes at its end and an end run makes the repair pass due', async () => {
  const c = coordinator();
  const until = Date.now() + 2 * HOUR;
  const run = await c.call('/ops/runs', pauseInput({ until: new Date(until).toISOString() }));
  assert.equal(run.status, 200);
  assert.deepEqual([valid(run.body).state, run.body.effect_until], ['succeeded', new Date(until).toISOString()]);
  assert.deepEqual(c.statements, [], 'no D1 statement');
  assert.equal((await c.call('/ops/pause')).body.until, until);
  const status = (await c.call('/ops/status')).body;
  assert.equal(status.pause.until, until);
  assert.ok(Math.abs(status.pause.since - Date.now()) < 60_000);
  assert.ok(c.alarm !== null && c.alarm <= until, "the alarm is due by the hold's end at the latest");
  // While it holds, a retry would only set deliveries pending that wait: refused with the hold's name.
  const retry = valid((await c.call('/ops/runs', retryInput({ run_id: 'op-2026-11-28-00000051' }))).body);
  assert.deepEqual([retry.state, retry.code], ['refused', 'op_paused']);
  // The hold's end in the coordinator's maintenance clock: an end run makes the next repair pass due now.
  c.db.prepare('UPDATE control SET value=? WHERE id=1').run(Date.now() + DAY);
  const end = valid(
    (
      await c.call(
        '/ops/runs',
        pauseInput({ run_id: 'op-2026-11-28-00000052', until: new Date(Date.now() - 1000).toISOString() }),
      )
    ).body,
  );
  assert.deepEqual([end.state, end.counters], ['succeeded', { ended: 1 }]);
  assert.ok(c.db.prepare('SELECT value FROM control WHERE id=1').get().value <= Date.now(), 'the repair pass is due');
  assert.deepEqual([(await c.call('/ops/pause')).body.until, (await c.call('/ops/status')).body.pause], [null, null]);
  // Maintenance refuses every run of it, an end included.
  const maintenance = coordinator({ env: { MAINTENANCE_MODE: 'true' } });
  assert.equal(valid((await maintenance.call('/ops/runs', pauseInput())).body).code, 'maintenance');
});
