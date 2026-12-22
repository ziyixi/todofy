/**
 * Home's operation queue (src/op-queue.ts, docs/design.md §15) on HomeState's real schema in node:sqlite: the ledger's
 * queued runs sent from the Alarm's step, read again with a growing interval until they end, a lost answer read and
 * sent again only when the app has no such run and within the hour, the app's refusals and Home's own before any call,
 * the bounds of one step, the agent's runs refused before they are sent once it may not act, Home's own operations and
 * the guard's runs handed to HomeState (a fake here, the real one in test/runtime/op-queue.test.ts), a VPS app's runs
 * through the deployment daemon's signed method (Home's real client, a fake daemon: test/platform-daemon.ts), the
 * results in the audit and on the item, a restore's end, and the verdicts of src/guardrails/verify.ts. Apps are plain
 * objects with the methods of ops.catalog.v1; all values are synthetic, the policy's the fixture's
 * (test/fixtures/ops-policy.json).
 */
import { afterEach, beforeAll, describe, expect, it } from 'vitest';
import { MAX_WORKER_CALLS } from '../src/api-types.ts';
import { endRestoredRuns, type LedgerRow, type NewLedgerRow } from '../src/guardrails/ledger.ts';
import { newId } from '../src/guardrails/tokens.ts';
import { CLEARED, runVerdict } from '../src/guardrails/verify.ts';
import {
  CALLS_MAX,
  DISPATCH_MAX_AGE_MS,
  EXPECT_AFTER_MS,
  HOME_OPERATIONS,
  HOME_OPS_PER_ALARM,
  MAX_OUTBOUND_PER_ALARM,
  POLL_MAX_MS,
  pollDelay,
  QUEUE_CALLS_PER_ALARM,
  QUEUE_ROWS_PER_ALARM,
  queueOutboundPerAlarm,
  queueWorkerCallsPerAlarm,
  SENDS_MAX,
} from '../src/op-queue.ts';
import { POLICY_MISSING, type PolicyState } from '../src/ops-policy.ts';
import { platformOps, REQUEST_TTL_MS } from '../src/platform-ops-client.ts';
import { PlatformOpsKey } from '../src/platform-ops-key.ts';
import { outboundPerRefresh, workerCallsPerRefresh } from '../src/registry.ts';
import { closeStores, homeStore } from './backup-fixture.ts';
import { contractErrors } from './contract.ts';
import { NOW } from './items-fixture.ts';
import { listAt, type JsonObject } from './ops-policy-fixture.ts';
import { CONFIG, FakeDaemon } from './platform-daemon.ts';
import {
  app,
  basePolicy,
  home,
  HOUR,
  loadPolicy,
  MINUTE,
  opRun,
  policyState,
  queued,
  REG,
  results,
  row,
  setup,
  STATUS,
  type Setup,
} from './op-queue-fixture.ts';

afterEach(() => {
  closeStores();
});
beforeAll(loadPolicy);

/** A run of the owner's through `/ops-owner`, and their undo of the run `undo_of`. */
const byOwner = (request_id: string) =>
  ({ via: 'ops_owner', lease_id: null, rule_id: null, request_id }) as const satisfies Partial<NewLedgerRow>;
const undoing = (request_id: string, undo_of: string, op = 'shed') =>
  ({ ...byOwner(request_id), kind: 'undo', op, undo: 'expires', undo_of }) as const;
const SHED = { op: 'shed', undo: 'expires', until: NOW + 5 * HOUR } as const;

/** From now on Mail Hero answers every run it is sent with `state`. */
function answering(t: Setup, state = 'queued', fields: Parameters<typeof opRun>[2] = {}): void {
  t.mailHero.binding.runOp = async (...args: unknown[]) => {
    await Promise.resolve();
    t.mailHero.calls.push({ method: 'runOp', args });
    return opRun((args[0] as { run_id: string }).run_id, state, fields);
  };
}

/** A synthetic item about Mail Hero, and the signal it expects of its run `run_id`. */
const opened = (t: Setup) =>
  t.inbox.create(
    {
      app: 'mail-hero',
      code: 'synthetic_backup_late',
      object: '',
      severity: 'warning',
      signature: '[]',
      evidence: { codes: [], metrics: {}, times: {}, ids: {} },
      linked_to: null,
      linked_until: null,
    },
    NOW,
  );
const expecting = (t: Setup, item: { number: number }, run_id: string, span = HOUR) =>
  t.inbox.expect(item.number, [{ app: 'mail-hero', code: 'backup_active' }], NOW + span, NOW, run_id);

/** The results the audit holds, and the runs in effect at `at`. */
const outcomes = (t: Setup) => results(t).map((entry) => entry.result);
const inEffect = (t: Setup, at: number) => t.ledger.inEffect(at, 10).map((entry) => entry.run_id);

describe("an app's run over ops.catalog.v1", () => {
  it("sends it once with Home's run id and input, then reads it with a growing interval until it ends", async () => {
    const id = 'op-00000000-0000-4000-8000-0000000000a1';
    const mailHero = app(
      [{ value: opRun(id, 'queued') }],
      [
        { value: opRun(id, 'running') },
        {
          value: opRun(id, 'succeeded', {
            finished_at: '2026-11-28T12:04:00.000Z',
            counters: { files: 4, bytes: 5000 },
          }),
        },
      ],
    );
    const t = setup(mailHero);
    const item = opened(t);
    queued(t, { run_id: id, item: item.number });
    expecting(t, item, id, 24 * HOUR);
    expect(t.queue.nextDue()).toBe(NOW);
    expect(await t.queue.step(NOW)).toEqual({ due: 1, ended: 0, waiting: 1, deferred: 0, calls: 1 });
    expect(mailHero.calls).toEqual([
      {
        method: 'runOp',
        args: [{ run_id: id, op: 'backup_now', target: null, until: null, reason: 'agent_rule', via: 'agent' }],
      },
    ]);
    expect(contractErrors('RunOpInput', mailHero.calls[0]?.args[0])).toEqual([]);
    expect(row(t, id)).toMatchObject({
      state: 'running',
      calls: 1,
      sends: 1,
      next_at: NOW + MINUTE,
      started_at: Date.parse('2026-11-28T12:00:05Z'),
    });
    // Not due yet: nothing is called.
    expect(await t.queue.step(NOW + MINUTE - 1)).toEqual({ due: 0, ended: 0, waiting: 0, deferred: 0, calls: 0 });
    await t.queue.step(NOW + MINUTE);
    expect(row(t, id)).toMatchObject({ state: 'running', calls: 2, next_at: NOW + 3 * MINUTE });
    await t.queue.step(NOW + 3 * MINUTE);
    expect(mailHero.calls.map((call) => [call.method, call.args])).toEqual([
      ['runOp', [expect.anything()]],
      ['getOpRun', [id]],
      ['getOpRun', [id]],
    ]);
    expect(row(t, id)).toMatchObject({
      state: 'succeeded',
      code: null,
      next_at: null,
      finished_at: Date.parse('2026-11-28T12:04:00Z'),
      counters: { files: 4, bytes: 5000 },
    });
    expect(t.queue.nextDue()).toBe(Infinity);
    expect(results(t)).toEqual([
      {
        via: 'ops',
        lease_id: 'l-1',
        request_id: null,
        item: item.number,
        rule_id: 'R-mail-hero-41',
        op: 'run_result',
        params: JSON.stringify({ run_id: id, op: 'backup_now' }),
        result: 'ok',
      },
    ]);
    // The expected signal now holds until a while after the run's end, not its day.
    expect(t.inbox.get(item.number)?.expects).toEqual([
      {
        app: 'mail-hero',
        code: 'backup_active',
        until: Date.parse('2026-11-28T12:04:00Z') + EXPECT_AFTER_MS,
        run_id: id,
      },
    ]);
  });

  it("sends a timed effect's end, takes the app's own, and lists it in effect until then", async () => {
    const t = setup();
    const run = queued(t, {
      op: 'synthetic_pause',
      tier: 'T2',
      undo: 'expires',
      until: NOW + 3 * HOUR,
      ...byOwner('r-1'),
    });
    answering(t, 'succeeded', {
      op: 'synthetic_pause',
      finished_at: '2026-11-28T12:00:06.000Z',
      effect_until: '2026-11-28T14:30:00.000Z',
    });
    await t.queue.step(NOW);
    expect(row(t, run.run_id)).toMatchObject({ state: 'succeeded', effect_until: Date.parse('2026-11-28T14:30:00Z') });
    expect(inEffect(t, Date.parse('2026-11-28T14:29:00Z'))).toEqual([run.run_id]);
    expect(t.ledger.inEffect(Date.parse('2026-11-28T14:30:00Z'), 10)).toEqual([]);
    expect(results(t)).toMatchObject([{ ...byOwner('r-1'), result: 'ok' }]);
  });

  it('reads a lost answer, and sends it again only when the app has no such run', async () => {
    const t = setup(app([{ throw: 'unavailable' }], [{ throw: 'not_found' }]));
    const run = queued(t);
    await t.queue.step(NOW);
    expect(row(t, run.run_id)).toMatchObject({ state: 'sent', calls: 1, sends: 1, next_at: NOW + MINUTE });
    answering(t);
    expect(await t.queue.step(NOW + MINUTE)).toMatchObject({ calls: 2, waiting: 1 });
    expect(t.mailHero.calls.map((call) => call.method)).toEqual(['runOp', 'getOpRun', 'runOp']);
    // The same run id and input each time: the app's run is idempotent per run id.
    expect(t.mailHero.calls[2]?.args).toEqual(t.mailHero.calls[0]?.args);
    expect(row(t, run.run_id)).toMatchObject({ state: 'running', calls: 3, sends: 2, code: null });
  });

  it('sends again on the next Alarm when the step has no call left, and gives up after its sends', async () => {
    const t = setup();
    const [held, lost, last] = [queued(t), queued(t), queued(t)] as [LedgerRow, LedgerRow, LedgerRow];
    t.ledger.dispatch(held.run_id, { ...held, state: 'running', calls: 1, sends: 1 });
    for (const entry of [lost, last]) t.ledger.dispatch(entry.run_id, { ...entry, state: 'sent', calls: 1, sends: 1 });
    t.mailHero.binding.getOpRun = async (...args: unknown[]) => {
      await Promise.resolve();
      t.mailHero.calls.push({ method: 'getOpRun', args });
      if (args[0] === held.run_id) return opRun(held.run_id, 'running');
      throw new Error('not_found');
    };
    answering(t);
    // The held run is read; the second is read and sent again; the third is read with the step's last call and waits.
    await t.queue.step(NOW);
    const name = (arg: unknown): string => {
      const id = typeof arg === 'string' ? arg : (arg as { run_id: string }).run_id;
      return id === held.run_id ? 'held' : id === lost.run_id ? 'lost' : 'last';
    };
    expect(t.mailHero.calls.map((call) => [call.method, name(call.args[0])])).toEqual([
      ['getOpRun', 'held'],
      ['getOpRun', 'lost'],
      ['runOp', 'lost'],
      ['getOpRun', 'last'],
    ]);
    expect(row(t, lost.run_id)).toMatchObject({ state: 'running', sends: 2 });
    expect(row(t, last.run_id)).toMatchObject({ state: 'sent', code: 'not_found', sends: 1, next_at: NOW });
    t.mailHero.calls.splice(0);
    await t.queue.step(NOW);
    expect(t.mailHero.calls.map((call) => call.method)).toEqual(['runOp']);
    expect(row(t, last.run_id)).toMatchObject({ state: 'running', code: null, sends: 2 });
    const single = setup(app([{ throw: 'unavailable' }], [{ throw: 'not_found' }]));
    const run = queued(single);
    // Inside the hour after its acceptance (a later send again is refused: below).
    for (let n = 0; n < 2 * SENDS_MAX; n++) await single.queue.step(NOW + n * 10 * MINUTE);
    expect(row(single, run.run_id)).toMatchObject({
      state: 'lost',
      code: 'no_answer',
      sends: SENDS_MAX,
      next_at: null,
    });
    expect(outcomes(single)).toEqual(['no_answer']);
  });

  it("refuses a send again more than an hour after the run was accepted, as a first send, the owner's too", async () => {
    const t = setup(app([], [{ throw: 'not_found' }]));
    // The first send's answer was lost, and the app answers that it has no such run only after the hour.
    const late = queued(t, byOwner('r-20'));
    t.ledger.dispatch(late.run_id, { ...late, state: 'sent', calls: 1, sends: 1, next_at: NOW + MINUTE });
    // One an earlier Alarm left to be sent again.
    const left = queued(t, byOwner('r-21'));
    t.ledger.dispatch(left.run_id, {
      ...left,
      state: 'sent',
      code: 'not_found',
      calls: 2,
      sends: 1,
      next_at: NOW + 2 * MINUTE,
    });
    expect(await t.queue.step(NOW + DISPATCH_MAX_AGE_MS + 1)).toEqual({
      due: 2,
      ended: 2,
      waiting: 0,
      deferred: 0,
      calls: 1,
    });
    expect(t.mailHero.calls.map((call) => [call.method, call.args[0]])).toEqual([['getOpRun', late.run_id]]);
    for (const entry of [late, left]) {
      expect(row(t, entry.run_id)).toMatchObject({
        state: 'refused',
        code: 'dispatch_expired',
        sends: 1,
        next_at: null,
      });
    }
    expect(outcomes(t)).toEqual(['dispatch_expired', 'dispatch_expired']);
  });

  it('loses a run the app held and no longer knows, and one it keeps answering for too long', async () => {
    const t = setup(app([], [{ throw: 'not_found' }]));
    const run = queued(t);
    answering(t);
    await t.queue.step(NOW);
    await t.queue.step(NOW + MINUTE);
    expect(row(t, run.run_id)).toMatchObject({ state: 'lost', code: 'not_found' });
    const slow = setup(app([], [{ throw: 'busy' }]));
    const pending = queued(slow);
    answering(slow, 'running');
    let at = NOW;
    for (let n = 0; n < CALLS_MAX + 2; n++) {
      await slow.queue.step(at);
      at += POLL_MAX_MS;
    }
    expect(row(slow, pending.run_id)).toMatchObject({
      state: 'lost',
      code: 'poll_exhausted',
      calls: CALLS_MAX,
      next_at: null,
    });
    expect(pollDelay(1)).toBe(MINUTE);
    expect(pollDelay(3)).toBe(4 * MINUTE);
    expect(pollDelay(CALLS_MAX)).toBe(POLL_MAX_MS);
  });

  it("ends a run with the app's refusal or failure, and removes the signals of one that never started", async () => {
    for (const [how, state, code] of [
      ['answered', 'refused', 'daily_cap'],
      ['answered', 'failed', 'storage_error'],
      ['thrown', 'refused', 'busy'],
      ['thrown', 'refused', 'invalid_input'],
    ] as const) {
      const t = setup(app([{ throw: code }]));
      if (how === 'answered') answering(t, state, { code, finished_at: '2026-11-28T12:00:01.000Z' });
      const item = opened(t);
      const run = queued(t, { item: item.number });
      expecting(t, item, run.run_id);
      await t.queue.step(NOW);
      expect(row(t, run.run_id), code).toMatchObject({ state, code, next_at: null });
      expect(outcomes(t), code).toEqual([code]);
      expect(
        t.inbox.get(item.number)?.expects.map((entry) => entry.until),
        code,
      ).toEqual(state === 'refused' ? [] : [Date.parse('2026-11-28T12:00:01Z') + EXPECT_AFTER_MS]);
      closeStores();
    }
  });

  it('refuses, before any call, an app without op_catalog, an operation no longer declared, a caller it refuses, a run too old to start or undone', async () => {
    const t = setup(app(), home(), { capabilities: ['guard'] });
    const noCapability = queued(t);
    const gone = queued(t, { op: 'synthetic_gone' });
    const caller = queued(t, {
      app: 'storage',
      op: 'restore_trash',
      tier: 'T2',
      undo: 'manual',
      target: 'manifest-1',
      ...byOwner('r-2'),
    });
    const stale = queued(t, { at: NOW - DISPATCH_MAX_AGE_MS - 1 });
    const undone = queued(t);
    t.ledger.markUndone(undone.run_id, NOW);
    await t.queue.step(NOW);
    for (const [entry, code] of [
      [noCapability, 'no_capability'],
      [gone, 'not_offered'],
      [caller, 'via_refused'],
      [stale, 'dispatch_expired'],
      [undone, 'undone'],
    ] as const)
      expect(row(t, entry.run_id)).toMatchObject({ state: 'refused', code });
    expect(t.mailHero.calls).toEqual([]);
  });
});

describe("a VPS app's run through the deployment daemon's signed method", () => {
  /** The queue with Home's real signed client, a fresh key of its own and a fake daemon that holds the key's public part. */
  async function daemonSetup(config: typeof CONFIG | Record<string, never> = CONFIG) {
    let clock = NOW;
    const daemon = new FakeDaemon(() => clock);
    const store = homeStore();
    const key = new PlatformOpsKey(store.storage);
    const made = await key.current(NOW);
    await daemon.install(made.key_id, made.public_key);
    const t = setup(
      app(),
      home(),
      STATUS,
      basePolicy(),
      platformOps({ config, signer: key, registry: REG, fetcher: daemon.fetch }),
    );
    const at = (when: number) => {
      clock = when;
      return t.queue.step(when);
    };
    return { t, daemon, at };
  }
  const notion = { app: 'newsletter', op: 'newsletter_notion_reconcile' } as const;

  it("signs it with the run's id as its nonce, reads the receipt back with a growing interval, and keeps its counts", async () => {
    const { t, daemon, at } = await daemonSetup();
    const run = queued(t, { ...notion, rule_id: 'R-synthetic-notion' });
    expect(await at(NOW)).toEqual({ due: 1, ended: 0, waiting: 1, deferred: 0, calls: 1 });
    const [sent] = daemon.runs();
    expect(sent).toMatchObject({
      op_id: 'newsletter_notion_reconcile',
      params: {},
      nonce: run.run_id.slice(3),
      expires_at: '2026-11-28T12:05:00Z',
    });
    expect(Date.parse(sent?.expires_at ?? '') - NOW).toBe(REQUEST_TTL_MS);
    expect(row(t, run.run_id)).toMatchObject({
      state: 'running',
      calls: 1,
      sends: 1,
      next_at: NOW + MINUTE,
      started_at: NOW,
    });
    expect(await at(NOW + MINUTE)).toMatchObject({ calls: 1, waiting: 1 });
    daemon.finish(run.run_id.slice(3), 'succeeded', null, {
      checked: 4,
      confirmed: 3,
      absent: 1,
      retried: 0,
      conflict: 0,
      unavailable: 0,
      remaining: 1,
    });
    expect(await at(NOW + 3 * MINUTE)).toMatchObject({ calls: 1, ended: 1 });
    expect(daemon.received.map((request) => request.method)).toEqual(['POST', 'GET', 'GET']);
    expect(row(t, run.run_id)).toMatchObject({
      state: 'succeeded',
      code: null,
      next_at: null,
      finished_at: NOW + MINUTE,
      counters: { checked: 4, confirmed: 3, absent: 1, retried: 0, conflict: 0, unavailable: 0, remaining: 1 },
    });
    expect(results(t)).toEqual([
      {
        via: 'ops',
        lease_id: 'l-1',
        request_id: null,
        item: null,
        rule_id: 'R-synthetic-notion',
        op: 'run_result',
        params: JSON.stringify({ run_id: run.run_id, op: 'newsletter_notion_reconcile' }),
        result: 'ok',
      },
    ]);
  });

  it('reads a lost answer and never runs it twice: sent again, signed afresh, only while the daemon holds none', async () => {
    // The first request reached the daemon, its answer did not: the next Alarm finds the operation and only reads it.
    const landed = await daemonSetup();
    const first = queued(landed.t, notion);
    landed.daemon.lose = 1;
    await landed.at(NOW);
    expect(row(landed.t, first.run_id)).toMatchObject({ state: 'sent', sends: 1 });
    await landed.at(NOW + MINUTE);
    expect(landed.daemon.received.map((request) => request.method)).toEqual(['POST', 'GET']);
    expect(row(landed.t, first.run_id)).toMatchObject({ state: 'running', sends: 1 });
    expect(landed.daemon.operations.size).toBe(1);
    // The first request never reached it: sent again with the same nonce and a new expiry, then held.
    const lost = await daemonSetup();
    const second = queued(lost.t, notion);
    lost.daemon.overrides.push(() => new Response('', { status: 502 }));
    await lost.at(NOW);
    await lost.at(NOW + MINUTE);
    expect(lost.daemon.received.map((request) => request.method)).toEqual(['POST', 'GET', 'POST']);
    const [again, accepted] = lost.daemon.runs();
    expect(accepted?.nonce).toBe(again?.nonce);
    expect(accepted?.expires_at).toBe('2026-11-28T12:06:00Z');
    expect(row(lost.t, second.run_id)).toMatchObject({ state: 'running', sends: 2 });
    // Both sent, the first one landing late: the daemon refuses the second (`nonce_reused`), and the run is read again.
    const late = await daemonSetup();
    const third = queued(late.t, notion);
    late.daemon.lose = 1;
    await late.at(NOW);
    late.daemon.overrides.push(() =>
      Response.json(
        {
          error: {
            code: 404,
            status: 'NOT_FOUND',
            message: 'synthetic',
            details: [
              {
                '@type': 'type.googleapis.com/google.rpc.ErrorInfo',
                reason: 'OPERATION_NOT_FOUND',
                domain: 'platform.ziyixi.science',
              },
            ],
          },
        },
        { status: 404 },
      ),
    );
    await late.at(NOW + MINUTE);
    expect(row(late.t, third.run_id)).toMatchObject({ state: 'sent', sends: 2, code: null, next_at: NOW + 5 * MINUTE });
    await late.at(NOW + 5 * MINUTE);
    expect(row(late.t, third.run_id)).toMatchObject({ state: 'running', sends: 2 });
    expect(late.daemon.operations.size).toBe(1);
  });

  it("ends a run with the daemon's refusal or failure, and one Home cannot send with its own code and no request", async () => {
    const { t, daemon, at } = await daemonSetup();
    daemon.keys.clear();
    const unsigned = queued(t, notion);
    await at(NOW);
    expect(row(t, unsigned.run_id)).toMatchObject({ state: 'refused', code: 'signature_invalid', next_at: null });
    const busy = await daemonSetup();
    const open = queued(busy.t, notion);
    const second = queued(busy.t, {
      ...notion,
      op: 'newsletter_notion_retry',
      tier: 'T2',
      undo: 'manual',
      ...byOwner('r-9'),
    });
    await busy.at(NOW);
    expect(row(busy.t, open.run_id)).toMatchObject({ state: 'running' });
    expect(row(busy.t, second.run_id)).toMatchObject({ state: 'refused', code: 'busy' });
    busy.daemon.finish(open.run_id.slice(3), 'failed', 'notion_unavailable', {
      checked: 1,
      unavailable: 1,
      remaining: 5,
    });
    await busy.at(NOW + MINUTE);
    expect(row(busy.t, open.run_id)).toMatchObject({
      state: 'failed',
      code: 'notion_unavailable',
      counters: { checked: 1, unavailable: 1, remaining: 5 },
    });
    expect(outcomes(busy.t)).toEqual(['busy', 'notion_unavailable']);
    const bare = await daemonSetup({});
    const unconfigured = queued(bare.t, notion);
    await bare.at(NOW);
    expect(row(bare.t, unconfigured.run_id)).toMatchObject({ state: 'refused', code: 'not_configured' });
    expect(bare.daemon.received).toEqual([]);
  });

  it(`makes at most ${String(QUEUE_CALLS_PER_ALARM)} requests an Alarm; the rest wait`, async () => {
    const { t, daemon, at } = await daemonSetup();
    const runs = Array.from({ length: QUEUE_CALLS_PER_ALARM + 2 }, (_, index) =>
      queued(t, { ...notion, ...byOwner(`r-${String(index)}`) }),
    );
    const step = await at(NOW);
    expect(step).toMatchObject({ due: runs.length, calls: QUEUE_CALLS_PER_ALARM, deferred: 2 });
    expect(daemon.received).toHaveLength(QUEUE_CALLS_PER_ALARM);
  });
});

describe("the agent's runs", () => {
  it('are refused before they reach their app while the agent may not act, or the policy no longer offers them', async () => {
    const draft = await policyState((value) => {
      value.status = 'draft';
    });
    const planned = await policyState((value) => {
      const entry = listAt(value, 'ops').find((op) => (op as JsonObject).op === 'backup_now') as JsonObject;
      entry.planned = true;
    });
    // Storage's scan_sizes: the registry declares it, the policy does not list it.
    const cases: [string, PolicyState, 'off' | 'read_only' | null, Partial<NewLedgerRow>, string][] = [
      ['stopped', basePolicy(), 'off', {}, 'agent_off'],
      ['read-only', basePolicy(), 'read_only', {}, 'agent_read_only'],
      ['draft', draft, null, {}, 'agent_read_only'],
      ['missing', POLICY_MISSING, null, {}, 'agent_off'],
      ['planned', planned, null, {}, 'not_available'],
      ['unlisted', basePolicy(), null, { app: 'storage', op: 'scan_sizes' }, 'op_unknown'],
    ];
    for (const [name, policy, mode, fields, held] of cases) {
      const t = setup(app(), home(), STATUS, policy);
      if (mode !== null) t.lowerAgent(mode);
      const own = opened(t);
      const run = queued(t, { item: own.number, ...fields });
      expecting(t, own, run.run_id);
      await t.queue.step(NOW);
      expect(row(t, run.run_id), name).toMatchObject({
        state: 'refused',
        code: held,
        calls: 0,
        sends: 0,
        next_at: null,
      });
      expect(t.mailHero.calls, name).toEqual([]);
      expect(outcomes(t), name).toEqual([held]);
      expect(t.inbox.get(own.number)?.expects, name).toEqual([]);
      closeStores();
    }
  });

  it("refuses a send again too, and lets the owner's runs and undos go on", async () => {
    const homeOps = home();
    const t = setup(app([], [{ throw: 'not_found' }]), homeOps);
    answering(t);
    // The agent's first send's answer was lost; then the owner stopped the agent.
    const agent = queued(t);
    t.ledger.dispatch(agent.run_id, { ...agent, state: 'sent', calls: 1, sends: 1 });
    const owner = queued(t, byOwner('r-10'));
    const shed = queued(t, {
      ...SHED,
      ...byOwner('r-11'),
    });
    t.ledger.dispatch(shed.run_id, { ...shed, state: 'succeeded', next_at: null, sends: 1 });
    queued(t, undoing('r-12', shed.run_id));
    t.lowerAgent('off');
    // Three calls: the read, the owner's send and the undo's setGuard; the refused send again makes none.
    expect(await t.queue.step(NOW)).toEqual({ due: 3, ended: 2, waiting: 1, deferred: 0, calls: 3 });
    // The agent's run was read (the app has none), and not sent again.
    expect(
      t.mailHero.calls.map((call) => [call.method, (call.args[0] as { run_id?: string }).run_id ?? call.args[0]]),
    ).toEqual([
      ['getOpRun', agent.run_id],
      ['runOp', owner.run_id],
    ]);
    expect(row(t, agent.run_id)).toMatchObject({ state: 'refused', code: 'agent_off', sends: 1 });
    expect(row(t, owner.run_id)).toMatchObject({ state: 'running', sends: 1 });
    expect(homeOps.asked.map((entry) => entry.method)).toEqual(['unshed']);
  });

  it("take none of the step's calls when a send again is refused, so the owner's run behind them goes out in the same step", async () => {
    const t = setup();
    answering(t);
    // As many of the agent's runs as a step has calls, each left by an earlier Alarm to be sent again.
    const agents = Array.from({ length: QUEUE_CALLS_PER_ALARM }, (_, n) => queued(t, { at: NOW + n }));
    for (const entry of agents)
      t.ledger.dispatch(entry.run_id, { ...entry, state: 'sent', code: 'not_found', calls: 1, sends: 1 });
    const owner = queued(t, { ...byOwner('r-13'), at: NOW + 10 });
    t.lowerAgent('off');
    expect(await t.queue.step(NOW + 20)).toEqual({
      due: QUEUE_CALLS_PER_ALARM + 1,
      ended: QUEUE_CALLS_PER_ALARM,
      waiting: 1,
      deferred: 0,
      calls: 1,
    });
    expect(t.mailHero.calls.map((call) => [call.method, (call.args[0] as { run_id: string }).run_id])).toEqual([
      ['runOp', owner.run_id],
    ]);
    for (const entry of agents)
      expect(row(t, entry.run_id)).toMatchObject({ state: 'refused', code: 'agent_off', sends: 1, next_at: null });
    expect(row(t, owner.run_id)).toMatchObject({ state: 'running', sends: 1 });
  });
});

describe('the bounds of one step', () => {
  it(`makes at most ${String(QUEUE_CALLS_PER_ALARM)} calls and starts at most ${String(HOME_OPS_PER_ALARM)} of Home's operations; the rest wait`, async () => {
    const homeOps = home();
    const t = setup(app(), homeOps);
    answering(t);
    const apps = Array.from({ length: 6 }, (_, n) => queued(t, { at: NOW + n }));
    const own = Array.from({ length: 3 }, (_, n) =>
      queued(t, { app: 'home', op: 'refresh', at: NOW + 10 + n, rule_id: 'R-home-41' }),
    );
    expect(await t.queue.step(NOW + 20)).toEqual({
      due: 9,
      ended: 1,
      waiting: QUEUE_CALLS_PER_ALARM,
      deferred: 4,
      calls: QUEUE_CALLS_PER_ALARM,
    });
    const states = (entries: LedgerRow[]) => entries.map((entry) => row(t, entry.run_id).state);
    expect(states(apps)).toEqual([...Array<string>(4).fill('running'), 'queued', 'queued']);
    expect(states(own)).toEqual(['succeeded', 'queued', 'queued']);
    expect(homeOps.asked).toEqual([{ method: 'start', op: 'refresh', run: own[0]?.run_id }]);
    await t.queue.step(NOW + 21);
    expect(states(apps)).toEqual(Array(6).fill('running'));
    expect(states(own)).toEqual(['succeeded', 'succeeded', 'queued']);
    // A step reads at most QUEUE_ROWS_PER_ALARM due rows.
    const many = setup();
    for (let n = 0; n < QUEUE_ROWS_PER_ALARM + 5; n++) queued(many, { op: 'synthetic_gone', at: NOW + n });
    expect(await many.queue.step(NOW + 100)).toMatchObject({ due: QUEUE_ROWS_PER_ALARM, ended: QUEUE_ROWS_PER_ALARM });
  });

  it("stays within the Alarm's outbound bound for the registry, as the tick does", () => {
    expect(queueOutboundPerAlarm()).toBeLessThanOrEqual(MAX_OUTBOUND_PER_ALARM);
    // Home's refresh is the costliest of its operations: an owner refresh's calls.
    expect(queueOutboundPerAlarm()).toBe(QUEUE_CALLS_PER_ALARM + outboundPerRefresh());
    // Calls into other Workers: Cloudflare runs at most 32 Workers for one request.
    expect(queueWorkerCallsPerAlarm()).toBe(QUEUE_CALLS_PER_ALARM + workerCallsPerRefresh());
    expect(queueWorkerCallsPerAlarm()).toBeLessThanOrEqual(MAX_WORKER_CALLS);
    expect(MAX_WORKER_CALLS).toBeLessThan(32);
  });
});

describe("Home's own operations and the guard's runs", () => {
  it('starts one once, and resumes a run found unfinished instead of starting it again', async () => {
    const homeOps = home({
      start: { state: 'running', started_at: NOW },
      resume: { state: 'succeeded', finished_at: NOW + 9 * MINUTE },
    });
    const t = setup(app(), homeOps);
    const canary = queued(t, { app: 'home', op: 'canary_run', rule_id: 'R-home-41' });
    await t.queue.step(NOW);
    expect(row(t, canary.run_id)).toMatchObject({ state: 'running', sends: 1, next_at: NOW + MINUTE });
    await t.queue.step(NOW + MINUTE);
    expect(homeOps.asked.map((entry) => entry.method)).toEqual(['start', 'resume']);
    expect(row(t, canary.run_id)).toMatchObject({ state: 'succeeded', finished_at: NOW + 9 * MINUTE });
    // A start interrupted before its answer was written (found `sent`) is resumed, never started twice.
    const interrupted = queued(t, {
      app: 'home',
      op: 'switch_quota_plan',
      tier: 'T2',
      undo: 'manual',
      via: 'home',
      lease_id: null,
      request_id: 'r-3',
    });
    t.ledger.dispatch(interrupted.run_id, {
      ...row(t, interrupted.run_id),
      state: 'sent',
      calls: 1,
      sends: 1,
      next_at: NOW + 2 * MINUTE,
    });
    await t.queue.step(NOW + 2 * MINUTE);
    expect(homeOps.asked.slice(-1)).toEqual([{ method: 'resume', op: 'switch_quota_plan', run: interrupted.run_id }]);
  });

  it("refuses Home's operation for a caller it refuses: switch_quota_plan is the owner's on Home", async () => {
    const homeOps = home();
    const t = setup(app(), homeOps);
    const switched = queued(t, {
      app: 'home',
      op: 'switch_quota_plan',
      tier: 'T2',
      undo: 'manual',
      ...byOwner('r-4'),
    });
    await t.queue.step(NOW);
    expect(row(t, switched.run_id)).toMatchObject({ state: 'refused', code: 'via_refused' });
    expect(homeOps.asked).toEqual([]);
    expect(HOME_OPERATIONS.switch_quota_plan.via).toEqual(['owner_home']);
  });

  it('hands a shed and its undo to the guard, and refuses the undo of an operation that has none', async () => {
    const homeOps = home();
    const t = setup(app(), homeOps);
    const shed = queued(t, SHED);
    await t.queue.step(NOW);
    expect(row(t, shed.run_id)).toMatchObject({ state: 'succeeded', effect_until: NOW + 5 * HOUR });
    const undo = queued(t, {
      ...undoing('r-5', shed.run_id),
      at: NOW + MINUTE,
    });
    const pause = queued(t, {
      ...undoing('r-6', 'op-x', 'synthetic_pause'),
      at: NOW + MINUTE,
    });
    await t.queue.step(NOW + MINUTE);
    expect(homeOps.asked).toEqual([
      { method: 'shed', run: shed.run_id },
      { method: 'unshed', run: undo.run_id, of: shed.run_id },
    ]);
    expect(row(t, pause.run_id)).toMatchObject({ state: 'refused', code: 'undo_not_offered' });
    expect(t.mailHero.calls).toEqual([]);
    // An undo refused leaves its change in effect.
    const held = queued(t, {
      op: 'synthetic_pause',
      tier: 'T2',
      undo: 'expires',
      until: NOW + 9 * HOUR,
      at: NOW + 2 * MINUTE,
    });
    t.ledger.dispatch(held.run_id, { ...held, state: 'succeeded', next_at: null, sends: 1 });
    t.ledger.markUndone(held.run_id, NOW + 2 * MINUTE);
    queued(t, {
      ...undoing('r-7', held.run_id, 'synthetic_pause'),
      at: NOW + 2 * MINUTE,
    });
    expect(inEffect(t, NOW + 3 * MINUTE)).not.toContain(held.run_id);
    await t.queue.step(NOW + 3 * MINUTE);
    expect(inEffect(t, NOW + 3 * MINUTE)).toContain(held.run_id);
  });

  it('never applies again an interrupted shed that was undone or replaced before it resumed', async () => {
    const homeOps = home();
    const t = setup(app(), homeOps);
    // Its start was interrupted after the `sent` write; the owner's undo came before the Alarm resumed it.
    const shed = queued(t, {
      ...SHED,
      ...byOwner('r-8'),
    });
    t.ledger.dispatch(shed.run_id, { ...shed, state: 'sent', calls: 1, sends: 1, next_at: NOW + MINUTE });
    const undo = queued(t, {
      ...undoing('r-9', shed.run_id),
      at: NOW + 30_000,
    });
    t.ledger.markUndone(shed.run_id, NOW + 30_000);
    await t.queue.step(NOW + MINUTE);
    expect(homeOps.asked).toEqual([{ method: 'unshed', run: undo.run_id, of: shed.run_id }]);
    expect(row(t, shed.run_id)).toMatchObject({ state: 'lost', code: 'undone', next_at: null });
    expect(t.ledger.inEffect(NOW + MINUTE, 10)).toEqual([]);
    expect(outcomes(t)).toEqual(['ok', 'undone']);
  });

  it("keeps only a Code as a run's code", async () => {
    const t = setup(app(), home({ start: { state: 'failed', code: `e${'x'.repeat(60)}` } }));
    const run = queued(t, { app: 'home', op: 'website_sync', rule_id: 'R-home-41' });
    await t.queue.step(NOW);
    expect(row(t, run.run_id)).toMatchObject({ state: 'failed', code: 'unknown_code' });
  });
});

describe("the ledger's runs", () => {
  it("are named by ops.catalog.v1's OpRunId", () => {
    for (let n = 0; n < 20; n++) expect(contractErrors('OpRunId', newId('op'))).toEqual([]);
  });

  it('end lost at a restore when the backup held them unfinished, and nothing is due', () => {
    const t = setup();
    const done = queued(t);
    t.ledger.dispatch(done.run_id, { ...done, state: 'succeeded', next_at: null, finished_at: NOW });
    const open = (['queued', 'sent', 'running'] as const).map((state) => {
      const run = queued(t);
      if (state !== 'queued') t.ledger.dispatch(run.run_id, { ...run, state });
      return run;
    });
    endRestoredRuns(t.store.storage.sql, NOW + HOUR);
    for (const entry of open)
      expect(row(t, entry.run_id)).toMatchObject({ state: 'lost', code: 'restored', next_at: null });
    expect(row(t, done.run_id).state).toBe('succeeded');
    expect(t.queue.nextDue()).toBe(Infinity);
    // A change lost before it was sent never acted; one lost after may still hold, so it is listed.
    const pause = { op: 'synthetic_pause', undo: 'expires', until: NOW + 9 * HOUR } as const;
    queued(t, pause);
    const sent = queued(t, pause);
    t.ledger.dispatch(sent.run_id, { ...sent, state: 'sent', sends: 1 });
    endRestoredRuns(t.store.storage.sql, NOW + HOUR);
    expect(inEffect(t, NOW + 2 * HOUR)).toEqual([sent.run_id]);
  });

  /** A run undone by hand, ended at NOW as `state`. */
  const byHand = (t: Setup, app: string, op: string, state: 'succeeded' | 'lost' = 'succeeded') => {
    const run = queued(t, { app, op, tier: 'T2', undo: 'manual', ...byOwner(`r-${app}-${op}-${state}`) });
    t.ledger.dispatch(run.run_id, { ...run, state, next_at: null, sends: 1, finished_at: NOW });
    return run.run_id;
  };

  it('undone by hand stay in effect until their app shows them put back, whoever did it', () => {
    const t = setup();
    const off = byHand(t, 'mailsort', 'mode_off');
    const lost = byHand(t, 'mailsort', 'mode_off', 'lost');
    const listed = () => inEffect(t, NOW + 200 * 24 * HOUR).sort();
    const holds = () => [off, lost].map((id) => t.ledger.holds(row(t, id), NOW + HOUR));
    const read = (app: string, modes: Record<string, boolean>, takenAt: number) => {
      t.ledger.restored(app, modes, takenAt, NOW + HOUR);
    };
    expect(listed()).toEqual([off, lost].sort());
    // Still off; read before the runs ended; an app that could not read its switch; another app; an unreadable time.
    read('mailsort', { maintenance: false, sorting_off: true }, NOW + MINUTE);
    read('mailsort', { maintenance: false, sorting_off: false }, NOW);
    read('mailsort', { maintenance: false }, NOW + MINUTE);
    read('mail-hero', { maintenance: false, sorting_off: false }, NOW + MINUTE);
    read('mailsort', { maintenance: false, sorting_off: false }, Number.NaN);
    expect(listed()).toEqual([off, lost].sort());
    expect(holds()).toEqual([true, true]);
    read('mailsort', { maintenance: false, sorting_off: false }, NOW + MINUTE);
    expect(listed()).toEqual([]);
    expect(holds()).toEqual([false, false]);
    expect(row(t, off).undone_at).toBe(NOW + HOUR);
    // Switched off again in the app itself: the old run is not in effect again.
    read('mailsort', { maintenance: false, sorting_off: true }, NOW + 2 * MINUTE);
    expect(listed()).toEqual([]);
  });

  it('that leave nothing to put back are no change in effect', () => {
    const t = setup();
    const done = [
      byHand(t, 'mailsort', 'mode_live'),
      byHand(t, 'storage', 'restore_trash'),
      byHand(t, 'newsletter', 'newsletter_notion_retry'),
      byHand(t, 'home', 'switch_quota_plan'),
    ];
    expect(inEffect(t, NOW + MINUTE)).toEqual([]);
    expect(done.map((id) => t.ledger.holds(row(t, id), NOW + MINUTE))).toEqual([false, false, false, false]);
  });
});

describe('the verdict of a run', () => {
  const item = (active: boolean, metrics: Record<string, number> = {}) => ({
    active,
    evidence: { codes: [], metrics, times: {}, ids: {} },
  });
  const decreased = { expect: 'decreased' as const, metric: 'backlog' };

  it('waits until the run ended and Home read the condition again', () => {
    for (const state of ['queued', 'sent', 'running'] as const)
      expect(runVerdict({ state, baseline: {} }, item(false), CLEARED, true)).toBe('pending');
    expect(runVerdict({ state: 'succeeded', baseline: {} }, item(false), CLEARED, false)).toBe('pending');
    for (const state of ['failed', 'refused', 'lost'] as const)
      expect(runVerdict({ state, baseline: {} }, item(false), CLEARED, false)).toBe('run_failed');
  });

  it('passes `cleared` when the condition is gone, `decreased` when its metric fell below the baseline too', () => {
    const done = { state: 'succeeded' as const, baseline: { backlog: 40 } };
    expect(runVerdict(done, item(false), CLEARED, true)).toBe('passed');
    expect(runVerdict(done, item(true), CLEARED, true)).toBe('failed');
    expect(runVerdict(done, item(true, { backlog: 39 }), decreased, true)).toBe('passed');
    expect(runVerdict(done, item(true, { backlog: 40 }), decreased, true)).toBe('failed');
    expect(runVerdict(done, item(true, {}), decreased, true)).toBe('failed');
    expect(runVerdict({ ...done, baseline: {} }, item(true, { backlog: 1 }), decreased, true)).toBe('failed');
    // Own properties only.
    expect(
      runVerdict(
        { ...done, baseline: {} },
        item(true, { backlog: 1 }),
        { expect: 'decreased', metric: 'constructor' },
        true,
      ),
    ).toBe('failed');
  });
});
