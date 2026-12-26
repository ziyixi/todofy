/**
 * Home's operation queue (src/op-queue.ts, docs/design.md §15) in workerd: the real HomeState (its probe,
 * test/stubs/home-queue-probe.js, whose wall-clock Alarm stays off and which runs one Alarm at a pinned instant), stub
 * apps over real `Ops` service bindings. The guardrails' ledger rows are recorded as the guardrails write them. Covered:
 * an app's run over ops.catalog.v1 (runOp once, getOpRun later, the result in the ledger and the audit), a lost answer
 * sent again with the same run id and input, an app's refusal, a card's runs refused once the owner stopped the agent,
 * each of Home's own operations through its existing code path (a refresh of an app that stays unreachable: the reads
 * its verification takes; a usage window run from a line's anomaly item, which clears the item
 * and passes, and from an exhaustion item, which does not; an interrupted usage window, the open windows' cap and a
 * window ended on 用量; a backup verification's steps in the Alarm), the Alarm shared with the backup (one Alarm, the
 * earliest due), no queue work while a restore is unfinished, a tick that never runs the queue, and the outbound
 * bounds of a tick and of an Alarm with a full queue. A run from its error to its end is in
 * runtime/repair-way.test.ts. All values are synthetic.
 */
import type * as catalog from '@ziyixi/proto/ops/catalog/v1/op_catalog_wire';
import { afterEach, describe, expect, it } from 'vitest';
import { outboundPerRefresh, outboundPerTick } from '../../src/registry.ts';
import { answerProbes, startFlows, status, type FlowHarness } from './flows.ts';
import { agentPolicy, storeAgentMode, type QueueProbe, type StubApp } from './harness.ts';

/**
 * src/op-queue.ts's bounds, pinned here (that module reaches src/state.ts, which imports cloudflare:workers, so this Node
 * suite does not load it; test/op-queue.test.ts holds the module to the same): the calls of one Alarm's step, and in all
 * with Home's costliest operation, a refresh.
 */
const QUEUE_CALLS_PER_ALARM = 4;
const queueOutboundPerAlarm = (): number => QUEUE_CALLS_PER_ALARM + outboundPerRefresh();
/** Instants after any wall clock this suite runs on, so the Alarm the object arms is the one it computed. */
const T = Date.parse('2030-01-01T12:00:00Z');
const MIN = 60_000;
const HOUR = 3_600_000;
const APPS: readonly StubApp[] = [
  'mail-hero',
  'todofy',
  'watch',
  'fleet',
  'newsletter',
  'codex-gateway',
  'notion-publish',
  'mailsort',
  'recall',
  'tasks',
  'personal-mcp',
  'model-router',
  'links',
];

let h: FlowHarness | undefined;
afterEach(async () => {
  await h?.dispose();
  h = undefined;
});

let ids = 0;
const uuid = (): string => `00000000-0000-4000-8000-${String(++ids).padStart(12, '0')}`;
const runId = (): string => `op-${uuid()}`;

/** A queued run as the guardrails record it: Mail Hero's backup_now, started by its error's card, by default. */
function row(fields: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    run_id: runId(),
    at: T,
    via: 'ops',
    lease_id: null,
    request_id: 'h-synthetic',
    item: null,
    app: 'mail-hero',
    op: 'backup_now',
    tier: 'T1',
    undo: 'idempotent',
    target: null,
    until: null,
    params: {},
    state: 'queued',
    ...fields,
  };
}

const opRun = (id: string, state: string, fields: Partial<catalog.OpRun> = {}): catalog.OpRun => ({
  run_id: id,
  op: 'backup_now',
  state,
  code: null,
  started_at: '2030-01-01T12:00:01.000Z',
  finished_at: null,
  effect_until: null,
  counters: {},
  ...fields,
});

/** A Home that is not new: it looks for no backup to restore (runtime/backup.test.ts has one that does). */
const SETTLED = ['restore_checked', { done: true }] as const;

/**
 * A harness with HomeState's probe under a policy the agent may act under (agentPolicy), its agent mode raised to
 * allow_t1, Mail Hero reporting op_catalog, every status read at T by a tick.
 */
async function start(
  options: { backups?: boolean; bindings?: Record<string, string> } = {},
): Promise<{ h: FlowHarness; home: QueueProbe }> {
  const flows = await startFlows({
    queueProbe: true,
    ...options,
    policy: await agentPolicy(),
    bindings: {
      CANARY_UTC_HOUR: '23',
      DEV_NOW: new Date(T).toISOString(),
      ...options.bindings,
    },
  });
  h = flows;
  answerProbes(flows);
  await flows.answer('mail-hero', 'status', {
    value: await status('mail-hero', { capabilities: ['canary_producer', 'op_catalog'] }),
  });
  const home = await flows.queue();
  await home.probeKv(...SETTLED);
  await flows.tick(T);
  await all(flows);
  flows.outboundLog.splice(0);
  await storeAgentMode(home, 'allow_t1', T);
  return { h: flows, home };
}

/** Every stub's calls since the last drain, as `app.method` (the stubs' own logs: callsOf is not used beside it). */
async function all(flows: FlowHarness): Promise<string[]> {
  const out: string[] = [];
  for (const app of APPS) out.push(...(await flows.calls(app)).map((call) => `${app}.${call.method}`));
  return out;
}

const runs = (home: QueueProbe) =>
  home.probeSelect<{
    run_id: string;
    state: string;
    code: string | null;
    calls: number;
    sends: number;
    next_at: number | null;
    counters: string;
    effect_until: number | null;
  }>('SELECT run_id, state, code, calls, sends, next_at, counters, effect_until FROM ops_runs ORDER BY rowid');

describe("an app's run over ops.catalog.v1", () => {
  it('runs from the Alarm over the binding: runOp once, getOpRun on later Alarms, the result in the ledger and the audit', async () => {
    const { h: flows, home } = await start();
    const run = row();
    const id = run.run_id as string;
    await flows.answer('mail-hero', 'runOp', { value: opRun(id, 'queued') });
    await flows.answer('mail-hero', 'getOpRun', {
      sequence: [
        { value: opRun(id, 'running') },
        {
          value: opRun(id, 'succeeded', {
            finished_at: '2030-01-01T12:03:00.000Z',
            counters: { files: 7, bytes: 4096 },
          }),
        },
      ],
    });
    await home.probeRecord([run]);
    await home.probeAlarm(T);
    expect(await flows.callsOf('mail-hero', 'runOp')).toEqual([
      [{ run_id: id, op: 'backup_now', target: null, until: null, reason: 'error_card', via: 'agent' }],
    ]);
    expect(await runs(home)).toMatchObject([{ state: 'running', calls: 1, sends: 1, next_at: T + MIN }]);
    // The object armed its Alarm for that read.
    expect(await home.probeArmed()).toBe(T + MIN);
    await home.probeAlarm(T + MIN);
    await home.probeAlarm(T + 3 * MIN);
    expect(await flows.callsOf('mail-hero', 'getOpRun')).toEqual([[id], [id]]);
    expect(await runs(home)).toMatchObject([
      { state: 'succeeded', code: null, next_at: null, counters: '{"files":7,"bytes":4096}' },
    ]);
    expect(await home.probeSelect("SELECT via, request_id, op, result FROM ops_audit WHERE op = 'run_result'")).toEqual(
      [{ via: 'ops', request_id: 'h-synthetic', op: 'run_result', result: 'ok' }],
    );
    // Nothing is due: the Alarm is disarmed (no bucket here, so no backup either).
    expect(await home.probeArmed()).toBeNull();
  });

  it('reads a lost answer and sends it again with the same run id and input when the app has none; an app refusal ends a run', async () => {
    const { h: flows, home } = await start();
    const lost = row();
    const refused = row();
    const lostId = lost.run_id as string;
    await flows.answer('mail-hero', 'runOp', {
      sequence: [
        { throw: 'unavailable' },
        {
          value: opRun(refused.run_id as string, 'refused', {
            code: 'daily_cap',
            finished_at: '2030-01-01T12:00:02.000Z',
          }),
        },
        { value: opRun(lostId, 'queued') },
      ],
    });
    await flows.answer('mail-hero', 'getOpRun', { throw: 'not_found' });
    await home.probeRecord([lost, refused]);
    await home.probeAlarm(T);
    expect(await runs(home)).toMatchObject([
      { state: 'sent', sends: 1 },
      { state: 'refused', code: 'daily_cap', next_at: null },
    ]);
    await home.probeAlarm(T + MIN);
    const sent = await flows.callsOf('mail-hero', 'runOp');
    expect(sent.map((args) => (args[0] as { run_id: string }).run_id)).toEqual([lostId, refused.run_id, lostId]);
    expect(sent[2]).toEqual(sent[0]);
    expect(await flows.callsOf('mail-hero', 'getOpRun')).toEqual([[lostId]]);
    expect((await runs(home))[0]).toMatchObject({ state: 'running', sends: 2, code: null });
    expect(
      (await home.probeSelect<{ result: string }>("SELECT result FROM ops_audit WHERE op = 'run_result'")).map(
        (entry) => entry.result,
      ),
    ).toEqual(['daily_cap']);
  });
});

describe("a card's runs", () => {
  it("are refused before they reach their app once the owner stopped the agent; the owner's go on", async () => {
    const { h: flows, home } = await start();
    const agent = row();
    const owner = row({ via: 'ops_owner', request_id: 'r-own' });
    await home.probeRecord([agent, owner]);
    // The owner's command lowers the agent mode after the run was accepted, before the next Alarm sends it.
    await storeAgentMode(home, 'off', T);
    await flows.answer('mail-hero', 'runOp', { value: opRun(owner.run_id as string, 'queued') });
    await home.probeAlarm(T + MIN);
    expect(await runs(home)).toMatchObject([
      { state: 'refused', code: 'agent_off', calls: 0, sends: 0, next_at: null },
      { state: 'running', sends: 1 },
    ]);
    expect((await flows.callsOf('mail-hero', 'runOp')).map((args) => (args[0] as { run_id: string }).run_id)).toEqual([
      owner.run_id,
    ]);
    expect(await home.probeSelect("SELECT via, result FROM ops_audit WHERE op = 'run_result'")).toEqual([
      { via: 'ops', result: 'agent_off' },
    ]);
  });
});

describe("Home's own operations", () => {
  it('reports an interrupted refresh as lost instead of assuming it finished', async () => {
    const { home } = await start();
    const refresh = row({ app: 'home', op: 'refresh' });
    await home.probeRecord([refresh]);
    await home.probeSelect(
      "UPDATE ops_runs SET state = 'sent', calls = 1, sends = 1, next_at = ? WHERE run_id = ?",
      T + MIN,
      refresh.run_id,
    );
    await home.probeAlarm(T + MIN);
    expect(await runs(home)).toMatchObject([{ state: 'lost', code: 'interrupted' }]);
  });

  it('refresh: the due statuses and probes, then the digest', async () => {
    const { h: flows, home } = await start();
    await home.probeRecord([row({ app: 'home', op: 'refresh', at: T + 11 * MIN })]);
    await home.probeAlarm(T + 11 * MIN);
    expect(await runs(home)).toMatchObject([{ state: 'succeeded', counters: '{"fetched":1}' }]);
    for (const app of ['mail-hero', 'todofy', 'watch'] as const)
      expect((await flows.callsOf(app, 'status')).length, app).toBe(1);
  });

  it("refresh of an app that stays unreachable: Home's failed reads after it judge the app's reachability again, not its status's conditions", async () => {
    const { h: flows, home } = await start();
    await flows.answer('mail-hero', 'status', { throw: 'unavailable' });
    await home.probeRecord([row({ app: 'home', op: 'refresh', at: T + 11 * MIN })]);
    await home.probeAlarm(T + 11 * MIN);
    expect(await runs(home)).toMatchObject([{ state: 'succeeded' }]);
    const end = T + 11 * MIN;
    // The refresh's own read failed at its end, not after it.
    expect(await home.probeDoc('status:mail-hero')).toMatchObject({ ok: false, checked_at: end, status_at: T });
    expect(await home.probeObserved('mail-hero', 'app_unreachable', end)).toBe(false);
    // The next tick's read fails too: the app's reachability is judged again, a signal of its status is not.
    await flows.tick(T + 30 * MIN);
    expect(await home.probeDoc('status:mail-hero')).toMatchObject({
      ok: false,
      checked_at: T + 30 * MIN,
      status_at: T,
      consecutive_failures: 2,
    });
    expect(await home.probeObserved('mail-hero', 'app_unreachable', end)).toBe(true);
    expect(await home.probeObserved('mail-hero', 'unreachable', end)).toBe(true);
    expect(await home.probeObserved('mail-hero', 'backup_stale', end)).toBe(false);
  });

  it("canary_run: a manual run of the queue's own, apart from the owner's daily ones", async () => {
    const { h: flows, home } = await start();
    const run = row({ app: 'home', op: 'canary_run' });
    await home.probeRecord([run]);
    await home.probeAlarm(T);
    expect(
      (await flows.callsOf('mail-hero', 'startCanary')).map((args) => (args[0] as { run_id: string }).run_id),
    ).toEqual([`canary-${String(run.run_id)}`]);
    expect(await home.probeSelect('SELECT run_id, kind FROM canary_runs')).toEqual([
      { run_id: `canary-${String(run.run_id)}`, kind: 'manual' },
    ]);
    expect(await runs(home)).toMatchObject([{ state: 'running' }]);
    // The owner's manual count leaves it out.
    expect((await flows.snapshot()).canary).toMatchObject({ manual_today: 0 });
    // The next ticks deliver it and read the consumer's verdict; the next Alarm reads the run.
    await flows.tick(T + 30 * MIN);
    await home.probeAlarm(T + 31 * MIN);
    expect(await runs(home)).toMatchObject([{ state: 'succeeded', code: null }]);
  });

  it('refuses a second canary while the first is still running', async () => {
    const { h: flows, home } = await start();
    await home.probeRecord([row({ app: 'home', op: 'canary_run' })]);
    await home.probeAlarm(T);
    await home.probeRecord([row({ app: 'home', op: 'canary_run', at: T + MIN, request_id: 'later' })]);
    await home.probeAlarm(T + MIN);
    expect(await runs(home)).toContainEqual(expect.objectContaining({ state: 'refused', code: 'canary_active' }));
    expect(await flows.callsOf('mail-hero', 'startCanary')).toHaveLength(1);
  });

  it('caps the duration of a queued usage window when the request exceeds the current maximum', async () => {
    const { home } = await start();
    const until = T + 90 * HOUR;
    await home.probeRecord([row({ app: 'home', op: 'usage_window', undo: 'expires', until, params: { until } })]);
    await home.probeAlarm(T);
    expect(await runs(home)).toMatchObject([{ state: 'succeeded', effect_until: T + 72 * HOUR }]);
    expect(await home.probeSelect('SELECT ends_at FROM usage_windows')).toEqual([{ ends_at: T + 72 * HOUR }]);
  });

  it("website_sync: the relay's request with the run's id, sent once", async () => {
    const { h: flows, home } = await start();
    const request = uuid();
    await flows.answer('notion-publish', 'requestSync', {
      value: {
        request_id: request,
        state: 'accepted',
        run_id: '12001',
        run_url: 'https://github.com/example/cloud/actions/runs/12001',
      },
    });
    await home.probeRecord([row({ run_id: `op-${request}`, app: 'home', op: 'website_sync' })]);
    await home.probeAlarm(T);
    expect(await flows.callsOf('notion-publish', 'requestSync')).toEqual([[{ request_id: request }]]);
    expect(await runs(home)).toMatchObject([{ state: 'succeeded' }]);
  });

  it("usage_window: a window of expected usage from the run's start to its end, of its item's line or of every line", async () => {
    const { home } = await start();
    const item = await home.probeItem(
      {
        app: 'cloudflare',
        code: 'do_requests_exhaustion',
        object: '',
        signature: '["synthetic"]',
        evidence: { codes: [], metrics: {}, times: {}, ids: {} },
        linked_to: null,
        linked_until: null,
      },
      T,
    );
    const byItem = row({
      app: 'home',
      op: 'usage_window',
      undo: 'expires',
      until: T + 6 * HOUR,
      params: { until: T + 6 * HOUR },
      item: item.number,
    });
    const byCommand = row({
      app: 'home',
      op: 'usage_window',
      undo: 'expires',
      via: 'ops_owner',
      request_id: 'r-mcp',
      until: T + 2 * HOUR,
      params: { until: T + 2 * HOUR },
    });
    await home.probeRecord([byItem, byCommand]);
    await home.probeAlarm(T);
    // Home's own operations start one per Alarm.
    await home.probeAlarm(T + MIN);
    expect(await runs(home)).toMatchObject([
      { state: 'succeeded', effect_until: T + 6 * HOUR },
      { state: 'succeeded', effect_until: T + 2 * HOUR },
    ]);
    expect(
      await home.probeSelect(
        'SELECT quota, starts_at, ends_at, extra, via, run_id FROM usage_windows ORDER BY ends_at DESC',
      ),
    ).toEqual([
      { quota: 'do_requests', starts_at: T, ends_at: T + 6 * HOUR, extra: null, via: 'agent', run_id: byItem.run_id },
      {
        quota: 'all',
        starts_at: T + MIN,
        ends_at: T + 2 * HOUR,
        extra: null,
        via: 'owner_mcp',
        run_id: byCommand.run_id,
      },
    ]);
  });

  it("usage_window from a line's anomaly item explains the day the item is about, so the item clears and the run passes; from an exhaustion item it fails", async () => {
    const { h: flows, home } = await start();
    const day = (offset: number): string => new Date(T + offset * 24 * HOUR).toISOString().slice(0, 10);
    const doc = JSON.stringify({ cum: null, period: null, top: [], cum_top: null });
    const store = async (quota: string, offset: number, used: number): Promise<void> => {
      await home.probeSelect(
        'INSERT INTO usage_days (quota, day, used, read_at, doc) VALUES (?, ?, ?, ?, ?)',
        quota,
        day(offset),
        used,
        Date.parse(`${day(offset)}T23:30:00Z`),
        doc,
      );
    };
    // T is a Tuesday: four ordinary Mondays of Durable Object requests and a high one yesterday; seven days of R2 Class A
    // operations at a rate that uses the month's allowance before the month ends.
    for (const offset of [-29, -22, -15, -8]) await store('do_requests', offset, 1000);
    await store('do_requests', -1, 5000);
    for (let offset = -7; offset <= -1; offset++) await store('r2_class_a', offset, 50_000);
    // An anomaly's card waits for nothing, an exhaustion's half an hour.
    await flows.tick(T + 30 * MIN);
    await flows.tick(T + HOUR);
    const items = async () =>
      home.probeSelect<{ number: number; code: string; active: number }>(
        "SELECT number, code, active FROM ops_items WHERE app = 'cloudflare' ORDER BY code",
      );
    const [anomaly, exhaustion] = await items();
    expect([anomaly, exhaustion]).toMatchObject([
      { code: 'do_requests_anomaly', active: 1 },
      { code: 'r2_class_a_exhaustion', active: 1 },
    ]);
    const run = (item: number) =>
      row({
        app: 'home',
        op: 'usage_window',
        undo: 'expires',
        item,
        at: T + 61 * MIN,
        until: T + 61 * MIN + 6 * HOUR,
        params: { until: T + 61 * MIN + 6 * HOUR },
      });
    await home.probeRecord([run(anomaly?.number ?? 0), run(exhaustion?.number ?? 0)]);
    await home.probeAlarm(T + 61 * MIN);
    await home.probeAlarm(T + 62 * MIN);
    // The anomaly's window starts at yesterday's start; the other one now.
    expect(await home.probeSelect('SELECT quota, starts_at FROM usage_windows ORDER BY quota')).toEqual([
      { quota: 'do_requests', starts_at: Date.parse(`${day(-1)}T00:00:00Z`) },
      { quota: 'r2_class_a', starts_at: T + 62 * MIN },
    ]);
    // The next tick reads both conditions again: the verdicts on Home's item page.
    await flows.tick(T + 90 * MIN);
    expect((await items()).map(({ code, active }) => [code, active])).toEqual([
      ['do_requests_anomaly', 0],
      ['r2_class_a_exhaustion', 1],
    ]);
    const verdict = async (number: number | undefined): Promise<unknown> =>
      (
        (await (await flows.fetch(`/api/v1/opsItems/M-${String(number)}`)).json()) as { runs: { verify: string }[] }
      ).runs.map((entry) => entry.verify);
    expect(await verdict(anomaly?.number)).toEqual(['passed']);
    expect(await verdict(exhaustion?.number)).toEqual(['failed']);
  });

  it('usage_window interrupted: found by its run id it started, else it never did; past the open windows Home keeps it is refused', async () => {
    const { home } = await start();
    const window = (fields: Record<string, unknown>) =>
      row({
        app: 'home',
        op: 'usage_window',
        undo: 'expires',
        until: T + 6 * HOUR,
        params: { until: T + 6 * HOUR },
        ...fields,
      });
    // Both starts wrote `sent`, then the isolate went away: one after writing its window, one before.
    const written = window({});
    const lost = window({});
    await home.probeRecord([written, lost]);
    for (const run of [written, lost]) {
      await home.probeSelect(
        "UPDATE ops_runs SET state = 'sent', calls = 1, sends = 1, next_at = ? WHERE run_id = ?",
        T + MIN,
        run.run_id,
      );
    }
    await home.probeSelect(
      "INSERT INTO usage_windows (id, quota, starts_at, ends_at, extra, via, run_id, created_at) VALUES (?, 'all', ?, ?, NULL, 'agent', ?, ?)",
      written.run_id,
      T,
      T + 6 * HOUR,
      written.run_id,
      T,
    );
    await home.probeAlarm(T + MIN);
    await home.probeAlarm(T + 2 * MIN);
    expect(await runs(home)).toMatchObject([
      { state: 'succeeded', effect_until: T + 6 * HOUR },
      { state: 'lost', code: 'interrupted' },
    ]);
    // Seven more open windows make eight: the next run is refused and writes none.
    for (let k = 0; k < 7; k++) {
      await home.probeSelect(
        "INSERT INTO usage_windows (id, quota, starts_at, ends_at, extra, via, run_id, created_at) VALUES (?, 'all', ?, ?, NULL, 'owner_home', NULL, ?)",
        `w-synthetic-${String(k)}`,
        T,
        T + 2 * HOUR,
        T,
      );
    }
    const refused = window({ at: T + 3 * MIN });
    await home.probeRecord([refused]);
    await home.probeAlarm(T + 3 * MIN);
    expect((await runs(home))[2]).toMatchObject({ state: 'refused', code: 'window_limit' });
    expect(await home.probeSelect('SELECT id FROM usage_windows WHERE run_id = ?', refused.run_id)).toEqual([]);
  });

  it('usage_window ended on 用量: the run ended early and is no longer a change in effect', async () => {
    const { h: flows, home } = await start();
    // Under way at the owner's instant (DEV_NOW is T).
    const run = row({
      app: 'home',
      op: 'usage_window',
      undo: 'expires',
      at: T - 30 * MIN,
      until: T + 5 * HOUR,
      params: { until: T + 5 * HOUR },
    });
    await home.probeRecord([run]);
    await home.probeAlarm(T - 30 * MIN);
    const changes = async (): Promise<unknown[]> =>
      ((await (await flows.fetch('/api/v1/opsInbox')).json()) as { changes: { name: string }[] }).changes.map(
        (change) => change.name,
      );
    expect(await changes()).toEqual([`opsChanges/${String(run.run_id)}`]);
    const ended = await flows.post(`/api/v1/usageWindows/${String(run.run_id)}:end`, { request_id: uuid() });
    expect(ended.status).toBe(200);
    expect(await home.probeSelect('SELECT ends_at FROM usage_windows WHERE run_id = ?', run.run_id)).toEqual([
      { ends_at: T },
    ]);
    expect(await home.probeSelect('SELECT undone_at FROM ops_runs WHERE run_id = ?', run.run_id)).toEqual([
      { undone_at: T },
    ]);
    expect(await changes()).toEqual([]);
  });

  it("backup_verify: the queue's start only records it, the Alarm checks the backup in its own steps, a later read ends it", async () => {
    const { h: flows, home } = await start({ backups: true });
    const bucket = await flows.mf.getR2Bucket('BACKUPS', 'home');
    // This month's restore drill passed (src/restore.ts): its call to the scratch is not due here.
    await home.probeKv('own_restore_drill', {
      since: T,
      running: null,
      last_passed_at: T,
      last: { started_at: T, finished_at: T, backup: '', code: '', rows: 1 },
    });
    // The first backup's steps (the store has rows and no backup yet).
    let at = T;
    for (let step = 0; step < 6 && (await bucket.get('latest.json')) === null; step++)
      await home.probeAlarm((at += 2000));
    expect(await bucket.get('latest.json')).not.toBeNull();
    const keys = (await bucket.list()).objects.map((object) => object.key);
    await all(flows);
    const owner = { app: 'home', op: 'backup_verify', via: 'home' };
    await home.probeRecord([row({ ...owner, request_id: 'r-verify-1', at })]);
    await home.probeAlarm(at);
    // No call: the run waits for the verification's first step, armed before the queue's next read.
    expect(await all(flows)).toEqual([]);
    const [started] = await runs(home);
    expect(started).toMatchObject({ state: 'running', calls: 1 });
    const read = started?.next_at ?? 0;
    expect(await home.probeArmed()).toBe(at);
    // Its steps a second apart, in place of the queue's, until the next Alarm is the queue's read.
    for (let step = 1; step <= 5 && (await home.probeArmed()) !== read; step++) await home.probeAlarm(at + step * 1000);
    expect(await home.probeArmed()).toBe(read);
    expect(await runs(home)).toMatchObject([{ state: 'running', calls: 1 }]);
    await home.probeAlarm(read);
    const [ended] = await runs(home);
    expect(ended).toMatchObject({ state: 'succeeded', code: null });
    const counters = JSON.parse(ended?.counters ?? '{}') as Record<string, number>;
    expect(counters).toMatchObject({ failed_parts: 0 });
    expect(counters.parts).toBeGreaterThan(0);
    // It created and deleted nothing; a second run the same UTC day is refused.
    expect((await bucket.list()).objects.map((object) => object.key)).toEqual(keys);
    await home.probeRecord([row({ ...owner, request_id: 'r-verify-2', at: read })]);
    await home.probeAlarm(read + 1000);
    expect((await runs(home))[1]).toMatchObject({ state: 'refused', code: 'daily_cap' });
  });
});

describe("the Alarm's share", () => {
  it('runs a due backup step instead of the queue, arms itself for the earliest due, and a tick arms it for a run waiting before', async () => {
    const { h: flows, home } = await start({ backups: true });
    await home.probeRecord([row()]);
    // The first job's steps (the store has rows, and no backup yet), then the queue.
    for (let step = 0; step < 6 && (await runs(home))[0]?.state === 'queued'; step++) {
      expect(await flows.callsOf('mail-hero', 'runOp'), `step ${String(step)}`).toEqual([]);
      await home.probeAlarm(T + step * 2000);
    }
    const sent = await runs(home);
    expect(sent[0]?.state).not.toBe('queued');
    const backup = await flows.mf.getR2Bucket('BACKUPS', 'home');
    expect((await backup.list()).objects.length).toBeGreaterThan(0);
    // The queue's next read comes before the next day's backup.
    expect(await home.probeArmed()).toBe(sent[0]?.next_at);
    // A run that waits before the armed Alarm: the next tick arms it for that run.
    await home.probeRecord([row({ at: T + 10_000 })]);
    await flows.tick(T + 30 * MIN);
    expect(await home.probeArmed()).toBe(T + 10_000);
  });

  it('does no queue work while a restore is unfinished, and tries a failed one again an hour later', async () => {
    const { h: flows, home } = await start({ backups: true });
    await home.probeRecord([row()]);
    await home.probeKv('restore', { phase: 'failed', finished_at: T });
    await home.probeAlarm(T);
    expect(await runs(home)).toMatchObject([{ state: 'queued', calls: 0 }]);
    expect(await home.probeArmed()).toBe(T + 60 * MIN);
    expect(await flows.callsOf('mail-hero', 'runOp')).toEqual([]);
    await home.probeKv('restore', null);
    // The first backup's steps, then the queue.
    for (let step = 1; step < 8 && (await runs(home))[0]?.state === 'queued'; step++)
      await home.probeAlarm(T + step * 2000);
    expect((await runs(home))[0]?.state).not.toBe('queued');
  });
});

describe('the outbound bounds', () => {
  it(`a tick runs none of a full queue; an Alarm makes at most queueOutboundPerAlarm() = ${String(queueOutboundPerAlarm())} calls`, async () => {
    const { h: flows, home } = await start();
    // Due before the tick: Home's refreshes first, then Mail Hero's runs (each answer lost: still a call).
    await home.probeRecord([
      ...Array.from({ length: 5 }, (_, n) => row({ app: 'home', op: 'refresh', at: T + 29 * MIN + n })),
      ...Array.from({ length: 30 }, (_, n) => row({ at: T + 29 * MIN + 100 + n })),
    ]);
    await flows.tick(T + 30 * MIN);
    const tick = [...(await all(flows)), ...flows.outboundLog.splice(0)];
    expect(tick.filter((call) => /runOp|getOpRun/.test(call))).toEqual([]);
    expect(tick.length).toBeLessThanOrEqual(outboundPerTick());
    expect((await runs(home)).every((entry) => entry.state === 'queued')).toBe(true);
    await home.probeAlarm(T + 41 * MIN);
    const alarm = [...(await all(flows)), ...flows.outboundLog.splice(0)];
    expect(alarm.filter((call) => call.endsWith('.runOp'))).toHaveLength(QUEUE_CALLS_PER_ALARM);
    expect(alarm.length).toBeLessThanOrEqual(queueOutboundPerAlarm());
    expect((await runs(home)).filter((entry) => entry.state !== 'queued')).toHaveLength(QUEUE_CALLS_PER_ALARM + 1);
  });
});
