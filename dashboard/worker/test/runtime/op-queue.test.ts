/**
 * Home's operation queue (src/op-queue.ts, docs/design.md §15) in workerd: the real HomeState (its probe,
 * test/stubs/home-queue-probe.js, whose wall-clock Alarm stays off and which runs one Alarm at a pinned instant), stub
 * apps over real `Ops` service bindings. The guardrails' ledger rows are recorded as the guardrails write them. Covered:
 * an app's run over ops.catalog.v1 (runOp once, getOpRun later, the result in the ledger and the audit), a lost answer
 * sent again with the same run id and input, an app's refusal, the agent's runs refused once the owner stopped it, a shed
 * through setGuard and its undo, a shed over another
 * override (never the agent's over the owner's, never over a stop set on Home, never a shorter one), an interrupted
 * shed never applied again once the owner's override replaced it, each of Home's
 * own operations through its existing code path (a refresh of an app that stays unreachable: the reads its verification
 * takes; a usage window run from a line's anomaly item, which clears the item and passes, and from an exhaustion item,
 * which does not; an interrupted usage window, the open windows' cap and a window ended on 用量; a backup
 * verification's steps in the Alarm), the Alarm shared with the backup (one Alarm, the earliest due), no
 * queue work while a restore is unfinished, a tick that never runs the queue, the outbound bounds of a tick and of
 * an Alarm with a full queue, and a VPS app's run signed by HomeState's own key in workerd and checked by a fake
 * deployment daemon (test/platform-daemon.ts) behind the harness's outbound. All values are synthetic.
 */
import type * as catalog from '@ziyixi/proto/ops/catalog/v1/op_catalog_wire';
import { afterEach, describe, expect, it } from 'vitest';
import { outboundPerRefresh, outboundPerTick } from '../../src/registry.ts';
import { answerProbes, PATHS, startFlows, status, type FlowHarness } from './flows.ts';
import { agentPolicy, storeAgentMode, type QueueProbe, type StubApp } from './harness.ts';
import { CONFIG, FakeDaemon, ORIGIN } from '../platform-daemon.ts';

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

/** A queued run as the guardrails record it: Mail Hero's backup_now by the agent, by default. */
function row(fields: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    run_id: runId(),
    at: T,
    via: 'ops',
    lease_id: 'l-synthetic',
    request_id: null,
    item: null,
    rule_id: 'R-mail-hero-41',
    kind: 'run',
    app: 'mail-hero',
    op: 'backup_now',
    tier: 'T1',
    undo: 'idempotent',
    target: null,
    until: null,
    params: {},
    undo_of: null,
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
    value: await status('mail-hero', { capabilities: ['canary_producer', 'guard', 'op_catalog'] }),
  });
  await flows.tick(T);
  await all(flows);
  flows.outboundLog.splice(0);
  const home = await flows.queue();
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
      [{ run_id: id, op: 'backup_now', target: null, until: null, reason: 'agent_rule', via: 'agent' }],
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
    expect(
      await home.probeSelect("SELECT via, lease_id, rule_id, op, result FROM ops_audit WHERE op = 'run_result'"),
    ).toEqual([{ via: 'ops', lease_id: 'l-synthetic', rule_id: 'R-mail-hero-41', op: 'run_result', result: 'ok' }]);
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

describe("a VPS app's run through the deployment daemon's signed method", () => {
  it('is signed in workerd with the key the owner installed, read back by its nonce, and its receipt kept', async () => {
    const { h: flows, home } = await start({ bindings: { ...CONFIG } });
    const daemon = new FakeDaemon(() => T);
    // The owner reads the public key on Home and installs it on the VPS.
    const key = (await (await flows.fetch('/api/v1/platformOpsKey')).json()) as { key_id: string; public_key: string };
    await daemon.install(key.key_id, key.public_key);
    const run = row({
      app: 'newsletter',
      op: 'newsletter_notion_reconcile',
      via: 'ops_owner',
      lease_id: null,
      request_id: 'r-notion',
      rule_id: null,
    });
    const nonce = (run.run_id as string).slice(3);
    const forward = async (request: Request) =>
      daemon.fetch(request.url, {
        method: request.method,
        headers: request.headers,
        ...(request.method === 'POST' ? { body: await request.text() } : {}),
      });
    flows.routes.set(`${ORIGIN}/api/ops/v1/operations:run`, forward);
    flows.routes.set(`${ORIGIN}/api/ops/v1/operations/${nonce}`, forward);
    await home.probeRecord([run]);
    await home.probeAlarm(T);
    expect(daemon.runs()).toMatchObject([
      {
        op_id: 'newsletter_notion_reconcile',
        params: {},
        nonce,
        key_id: key.key_id,
        expires_at: '2030-01-01T12:05:00Z',
      },
    ]);
    expect(await runs(home)).toMatchObject([{ state: 'running', calls: 1, sends: 1, next_at: T + MIN }]);
    daemon.finish(nonce, 'succeeded', null, {
      checked: 2,
      confirmed: 2,
      absent: 0,
      retried: 0,
      conflict: 0,
      unavailable: 0,
      remaining: 0,
    });
    await home.probeAlarm(T + MIN);
    const [ended] = await runs(home);
    expect(ended).toMatchObject({ state: 'succeeded', code: null, next_at: null });
    expect(JSON.parse(ended?.counters ?? '{}')).toEqual({
      checked: 2,
      confirmed: 2,
      absent: 0,
      retried: 0,
      conflict: 0,
      unavailable: 0,
      remaining: 0,
    });
    expect(flows.outboundLog.filter((url) => url.startsWith(ORIGIN))).toEqual([
      `${ORIGIN}/api/ops/v1/operations:run`,
      `${ORIGIN}/api/ops/v1/operations/${nonce}`,
    ]);
  });
});

describe("the agent's runs", () => {
  it("are refused before they reach their app once the owner stopped the agent; the owner's go on", async () => {
    const { h: flows, home } = await start();
    const agent = row();
    const owner = row({ via: 'ops_owner', lease_id: null, request_id: 'r-own', rule_id: null });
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

describe("the guard's runs", () => {
  it("sheds an app through setGuard until the run's end, and its undo clears it", async () => {
    const { h: flows, home } = await start();
    const shed = row({
      op: 'shed',
      undo: 'expires',
      until: T + 5 * HOUR,
      via: 'ops_owner',
      lease_id: null,
      request_id: 'r-shed',
      rule_id: null,
    });
    await home.probeRecord([shed]);
    await home.probeAlarm(T);
    expect(await flows.callsOf('mail-hero', 'setGuard')).toEqual([
      [{ level: 'shed', reason: 'owner_shed', until: new Date(T + 5 * HOUR).toISOString() }],
    ]);
    expect(await home.probeDoc('guard_override:mail-hero')).toEqual({
      level: 'shed',
      until: T + 5 * HOUR,
      set_at: T,
      run_id: shed.run_id,
    });
    expect(await runs(home)).toMatchObject([{ state: 'succeeded', effect_until: T + 5 * HOUR }]);
    const undo = row({
      kind: 'undo',
      op: 'shed',
      undo: 'expires',
      via: 'ops_owner',
      lease_id: null,
      request_id: 'r-undo',
      rule_id: null,
      undo_of: shed.run_id,
      at: T + MIN,
    });
    await home.probeRecord([undo]);
    await home.probeAlarm(T + MIN);
    expect(await flows.callsOf('mail-hero', 'setGuard')).toEqual([
      [{ level: 'normal', reason: 'quota_normal', until: null }],
    ]);
    expect(await home.probeDoc('guard_override:mail-hero')).toBeNull();
    expect((await runs(home))[1]).toMatchObject({ state: 'succeeded', counters: '{"changed":1}' });
  });

  it("refuses the agent's shed over an override the owner set on Home", async () => {
    const { h: flows, home } = await start();
    const proof = await flows.prove({ kind: 'guard_clear', app: 'mail-hero' });
    const answer = await flows.post(PATHS.guard, { app: 'mail-hero', level: 'normal', proof });
    expect(answer.status).toBe(200);
    await flows.callsOf('mail-hero', 'setGuard');
    await home.probeRecord([row({ op: 'shed', undo: 'expires', until: T + HOUR, rule_id: 'R-mail-hero-44' })]);
    await home.probeAlarm(T);
    expect(await runs(home)).toMatchObject([{ state: 'refused', code: 'override_active' }]);
    expect(await flows.callsOf('mail-hero', 'setGuard')).toEqual([]);
  });
});

describe('a shed over another override', () => {
  const shed = (until: number, fields: Record<string, unknown> = {}): Record<string, unknown> =>
    row({
      op: 'shed',
      undo: 'expires',
      until,
      via: 'ops_owner',
      lease_id: null,
      request_id: `r-${uuid()}`,
      rule_id: null,
      ...fields,
    });
  const undone = async (home: QueueProbe, id: unknown) =>
    (await home.probeSelect<{ undone_at: number | null }>('SELECT undone_at FROM ops_runs WHERE run_id = ?', id))[0]
      ?.undone_at;

  it('never shortens or lifts a stop the owner set on Home: only Home changes it', async () => {
    const { h: flows, home } = await start();
    expect((await flows.post(PATHS.guard, { app: 'mail-hero', level: 'shed' })).status).toBe(200);
    const owner = await home.probeDoc('guard_override:mail-hero');
    await flows.callsOf('mail-hero', 'setGuard');
    // Shorter or longer, the owner's command through the MCP does not take the Home stop's place; it never was in effect.
    await home.probeRecord([shed(T + HOUR), shed(T + 30 * HOUR)]);
    await home.probeAlarm(T);
    expect(await runs(home)).toMatchObject([
      { state: 'refused', code: 'override_active' },
      { state: 'refused', code: 'override_active' },
    ]);
    expect(await home.probeDoc('guard_override:mail-hero')).toEqual(owner);
    expect(await flows.callsOf('mail-hero', 'setGuard')).toEqual([]);
  });

  it("keeps the owner's shed through the MCP from the agent's, and never shortens a shed", async () => {
    const { home } = await start();
    const first = shed(T + 5 * HOUR);
    await home.probeRecord([first]);
    await home.probeAlarm(T);
    // The agent's shed, shorter or longer, does not replace the owner's.
    await home.probeRecord([
      shed(T + 2 * HOUR, {
        via: 'ops',
        lease_id: 'l-synthetic',
        request_id: null,
        rule_id: 'R-mail-hero-44',
        at: T + MIN,
      }),
      shed(T + 9 * HOUR, {
        via: 'ops',
        lease_id: 'l-synthetic',
        request_id: null,
        rule_id: 'R-mail-hero-44',
        at: T + MIN,
      }),
    ]);
    await home.probeAlarm(T + MIN);
    expect((await runs(home)).slice(1)).toMatchObject([
      { state: 'refused', code: 'override_active' },
      { state: 'refused', code: 'override_active' },
    ]);
    // The owner's shorter shed neither; a longer one extends it, and the first is no longer in effect.
    const shorter = shed(T + 3 * HOUR, { at: T + 2 * MIN });
    const longer = shed(T + 8 * HOUR, { at: T + 2 * MIN });
    await home.probeRecord([shorter, longer]);
    await home.probeAlarm(T + 2 * MIN);
    expect((await runs(home)).slice(3)).toMatchObject([
      { state: 'refused', code: 'override_active' },
      { state: 'succeeded', effect_until: T + 8 * HOUR },
    ]);
    expect(await home.probeDoc('guard_override:mail-hero')).toMatchObject({
      level: 'shed',
      until: T + 8 * HOUR,
      run_id: longer.run_id,
    });
    expect(await undone(home, first.run_id)).toBe(T + 2 * MIN);
    expect(await undone(home, longer.run_id)).toBeNull();
  });

  it('keeps the shed in effect when the call for a longer one fails', async () => {
    const { h: flows, home } = await start();
    const first = shed(T + 5 * HOUR);
    await home.probeRecord([first]);
    await home.probeAlarm(T);
    const before = await home.probeDoc('guard_override:mail-hero');
    await flows.callsOf('mail-hero', 'setGuard');
    await flows.answer('mail-hero', 'setGuard', { throw: 'unavailable' });
    await home.probeRecord([shed(T + 8 * HOUR, { at: T + MIN })]);
    await home.probeAlarm(T + MIN);
    expect((await runs(home))[1]).toMatchObject({ state: 'failed', next_at: null });
    // The first one is still a change in effect, and the next tick asks the app for it again, never for normal.
    expect(await home.probeDoc('guard_override:mail-hero')).toEqual(before);
    expect(await undone(home, first.run_id)).toBeNull();
    await flows.callsOf('mail-hero', 'setGuard');
    await flows.answer('mail-hero', 'setGuard', undefined);
    await flows.tick(T + 30 * MIN);
    expect(await flows.callsOf('mail-hero', 'setGuard')).toEqual([
      [{ level: 'shed', reason: 'owner_shed', until: new Date(T + 5 * HOUR).toISOString() }],
    ]);
  });
});

describe('an interrupted shed', () => {
  it('is never applied again over the override the owner set on Home since', async () => {
    const { h: flows, home } = await start();
    // Its start wrote `sent` and its override, then the isolate went away before setGuard answered.
    const shed = row({
      op: 'shed',
      undo: 'expires',
      until: T + 5 * HOUR,
      via: 'ops_owner',
      lease_id: null,
      request_id: 'r-cut',
      rule_id: null,
    });
    await home.probeRecord([shed]);
    await home.probeSelect(
      "UPDATE ops_runs SET state = 'sent', calls = 1, sends = 1, next_at = ? WHERE run_id = ?",
      T + MIN,
      shed.run_id,
    );
    await home.probeSelect(
      'INSERT INTO state (key, doc, updated_at) VALUES (?, ?, ?)',
      'guard_override:mail-hero',
      JSON.stringify({ level: 'shed', until: T + 5 * HOUR, set_at: T, run_id: shed.run_id }),
      T,
    );
    // The owner's override on Home replaces it; the next Alarm finds the run `sent`.
    const proof = await flows.prove({ kind: 'guard_clear', app: 'mail-hero' });
    expect((await flows.post(PATHS.guard, { app: 'mail-hero', level: 'normal', proof })).status).toBe(200);
    const owner = await home.probeDoc('guard_override:mail-hero');
    expect(owner).toMatchObject({ level: 'normal' });
    await flows.callsOf('mail-hero', 'setGuard');
    await home.probeAlarm(T + MIN);
    expect(await runs(home)).toMatchObject([{ state: 'lost', code: 'undone', next_at: null }]);
    expect(await home.probeDoc('guard_override:mail-hero')).toEqual(owner);
    expect(await flows.callsOf('mail-hero', 'setGuard')).toEqual([]);
  });
});

describe("Home's own operations", () => {
  it('refresh: the due statuses and probes, then the digest', async () => {
    const { h: flows, home } = await start();
    await home.probeRecord([row({ app: 'home', op: 'refresh', rule_id: 'R-home-41', at: T + 11 * MIN })]);
    await home.probeAlarm(T + 11 * MIN);
    expect(await runs(home)).toMatchObject([{ state: 'succeeded', counters: '{"fetched":1}' }]);
    for (const app of ['mail-hero', 'todofy', 'watch'] as const)
      expect((await flows.callsOf(app, 'status')).length, app).toBe(1);
  });

  it("refresh of an app that stays unreachable: Home's failed reads after it judge the app's reachability again, not its status's conditions", async () => {
    const { h: flows, home } = await start();
    await flows.answer('mail-hero', 'status', { throw: 'unavailable' });
    await home.probeRecord([row({ app: 'home', op: 'refresh', rule_id: 'R-home-41', at: T + 11 * MIN })]);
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
    const run = row({ app: 'home', op: 'canary_run', rule_id: 'R-home-41' });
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
    await home.probeRecord([row({ run_id: `op-${request}`, app: 'home', op: 'website_sync', rule_id: 'R-home-41' })]);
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
        severity: 'warning',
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
      rule_id: 'R-home-41',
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
      lease_id: null,
      request_id: 'r-mcp',
      rule_id: null,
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
    await flows.tick(T + 30 * MIN);
    const items = async () =>
      home.probeSelect<{ number: number; code: string; active: number }>(
        "SELECT number, code, active FROM ops_items WHERE app = 'cloudflare' ORDER BY code",
      );
    const [anomaly, exhaustion] = await items();
    expect([anomaly, exhaustion]).toMatchObject([
      { code: 'do_requests_anomaly', active: 1 },
      { code: 'r2_class_a_exhaustion', active: 1 },
    ]);
    // Each run as the guardrails record an agent's run of the item's rule.
    const run = (item: number) =>
      row({
        app: 'home',
        op: 'usage_window',
        rule_id: 'R-home-41',
        undo: 'expires',
        item,
        at: T + 31 * MIN,
        until: T + 31 * MIN + 6 * HOUR,
        params: { until: T + 31 * MIN + 6 * HOUR },
      });
    await home.probeRecord([run(anomaly?.number ?? 0), run(exhaustion?.number ?? 0)]);
    await home.probeAlarm(T + 31 * MIN);
    await home.probeAlarm(T + 32 * MIN);
    // The anomaly's window starts at yesterday's start; the other one now.
    expect(await home.probeSelect('SELECT quota, starts_at FROM usage_windows ORDER BY quota')).toEqual([
      { quota: 'do_requests', starts_at: Date.parse(`${day(-1)}T00:00:00Z`) },
      { quota: 'r2_class_a', starts_at: T + 32 * MIN },
    ]);
    // The next tick reads both conditions again: the verdicts on Home's item page.
    await flows.tick(T + 60 * MIN);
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
        rule_id: 'R-home-41',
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

  it('usage_window ended on 用量: the run is undone and no longer a change in effect', async () => {
    const { h: flows, home } = await start();
    // Under way at the owner's instant (DEV_NOW is T).
    const run = row({
      app: 'home',
      op: 'usage_window',
      rule_id: 'R-home-41',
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

  it("a change undone by hand is in effect until the app's own status shows it put back", async () => {
    const { h: flows, home } = await start();
    const sorting = async (off: boolean, at: number) => {
      await flows.answer('mailsort', 'status', {
        value: await status('mailsort', {
          capabilities: ['op_catalog'],
          modes: { maintenance: false, sorting_off: off, live: !off },
          generated_at: new Date(at).toISOString(),
        }),
      });
      await flows.tick(at);
      return ((await (await flows.fetch('/api/v1/opsInbox')).json()) as { changes: { op: string }[] }).changes.map(
        (change) => change.op,
      );
    };
    const run = row({
      app: 'mailsort',
      op: 'mode_off',
      tier: 'T2',
      undo: 'manual',
      via: 'ops_owner',
      lease_id: null,
      request_id: 'r-off',
      rule_id: null,
      at: T + 10 * MIN,
    });
    expect(await sorting(false, T + 10 * MIN)).toEqual([]);
    await home.probeRecord([run]);
    await flows.answer('mailsort', 'runOp', {
      value: opRun(String(run.run_id), 'succeeded', {
        op: 'mode_off',
        started_at: new Date(T + 10 * MIN).toISOString(),
        finished_at: new Date(T + 10 * MIN).toISOString(),
        counters: { changed: 1 },
      }),
    });
    await home.probeAlarm(T + 10 * MIN);
    expect(await runs(home)).toMatchObject([{ state: 'succeeded', code: null }]);
    expect(await sorting(true, T + 20 * MIN)).toEqual(['mode_off']);
    // The owner turns sorting on again in the app's own settings: Home reads it and lists the change no more.
    expect(await sorting(false, T + 30 * MIN)).toEqual([]);
    expect(await home.probeSelect('SELECT undone_at FROM ops_runs WHERE run_id = ?', run.run_id)).toEqual([
      { undone_at: T + 30 * MIN },
    ]);
  });

  it("switch_quota_plan: the owner's on Home switches the plan; any other caller is refused before anything runs", async () => {
    const { home } = await start();
    await home.probeRecord([
      row({
        app: 'home',
        op: 'switch_quota_plan',
        tier: 'T2',
        undo: 'manual',
        via: 'ops_owner',
        lease_id: null,
        request_id: 'r-mcp',
        rule_id: null,
      }),
      row({
        app: 'home',
        op: 'switch_quota_plan',
        tier: 'T2',
        undo: 'manual',
        via: 'home',
        lease_id: null,
        request_id: 'r-home',
        rule_id: null,
      }),
    ]);
    await home.probeAlarm(T);
    expect(await runs(home)).toMatchObject([
      { state: 'refused', code: 'via_refused' },
      { state: 'succeeded', counters: '{"paid":1}' },
    ]);
    expect(await home.probeDoc('meta')).toMatchObject({ quota_plan: 'paid' });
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
    const owner = { app: 'home', op: 'backup_verify', via: 'home', lease_id: null, rule_id: null };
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

  it('does no queue work while a restore is unfinished, and disarms itself', async () => {
    const { h: flows, home } = await start();
    await home.probeRecord([row()]);
    await home.probeKv('restore', { phase: 'failed' });
    await home.probeAlarm(T);
    expect(await runs(home)).toMatchObject([{ state: 'queued', calls: 0 }]);
    expect(await home.probeArmed()).toBeNull();
    expect(await flows.callsOf('mail-hero', 'runOp')).toEqual([]);
    await home.probeKv('restore', null);
    await home.probeAlarm(T + 1000);
    expect((await runs(home))[0]?.state).not.toBe('queued');
  });
});

describe('the outbound bounds', () => {
  it(`a tick runs none of a full queue; an Alarm makes at most queueOutboundPerAlarm() = ${String(queueOutboundPerAlarm())} calls`, async () => {
    const { h: flows, home } = await start();
    // Due before the tick: Home's refreshes first, then Mail Hero's runs (each answer lost: still a call).
    await home.probeRecord([
      ...Array.from({ length: 5 }, (_, n) =>
        row({ app: 'home', op: 'refresh', rule_id: 'R-home-41', at: T + 29 * MIN + n }),
      ),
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
