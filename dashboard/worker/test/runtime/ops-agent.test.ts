/**
 * OpsAgentApi and OpsReportApi (src/ops-agent.ts, src/ops-report.ts, docs/design.md §16) in workerd: the real Worker
 * with HomeState's probe (test/stubs/home-queue-probe.js), and a caller worker with props-bound service bindings as
 * Personal MCP and a reserved private app have them (harness.ts OPS_BINDINGS). Covered: the role only from a binding's
 * props (none, a forged or a listed one refused for every method), each role's methods only, a call's own role claim
 * refused, every method once under a draft policy, which repairs nothing, the wake of the repair run, and a report only
 * from a reserved app's binding. A repair from its error to its end is in runtime/repair-way.test.ts. All values are
 * synthetic.
 */
import { afterEach, describe, expect, it } from 'vitest';
import {
  opsAgentPolicy,
  startHarness,
  storeAgentMode,
  type Harness,
  type OpsBinding,
  type QueueProbe,
  type StubApp,
} from './harness.ts';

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
const AGENT_METHODS = ['readOverview', 'readItems', 'readItem', 'readFixes', 'reportFix'];
const OWNER_METHODS = ['readBrief', 'readItem', 'decide', 'command'];
const METHODS = [...new Set([...AGENT_METHODS, ...OWNER_METHODS])];
/** The suite's instant, after any wall clock it runs on; the calls are made at it where a test pins them (probeClock). */
const T = Date.parse('2030-01-01T12:00:00Z');
const MIN = 60_000;

let h: Harness | undefined;
afterEach(async () => {
  await h?.dispose();
  h = undefined;
});

let ids = 0;
const request = (): string => `00000000-0000-4000-8000-${String(++ids).padStart(12, '0')}`;

async function start(status: 'draft' | 'approved' = 'draft'): Promise<{ h: Harness; home: QueueProbe }> {
  h = await startHarness({
    queueProbe: true,
    opsAgent: true,
    policy: await opsAgentPolicy(status),
    bindings: { CANARY_ENABLED: 'false' },
  });
  return { h, home: await h.queue() };
}

type Value = Record<string, unknown>;

/** The value of a call that must succeed. */
async function value(harness: Harness, binding: OpsBinding, method: string, input: unknown): Promise<Value> {
  const answer = await harness.ops(binding, method, input);
  if (answer.error !== undefined) throw new Error(`synthetic ${binding}.${method} rejected: ${answer.error}`);
  return answer.ok as Value;
}

/** Every stub's calls since the last drain. */
async function stubCalls(harness: Harness): Promise<string[]> {
  const out: string[] = [];
  for (const app of APPS) out.push(...(await harness.calls(app)).map((call) => `${app}.${call.method}`));
  return out;
}

describe('the role', () => {
  it("comes only from the binding's props: none, a forged or a listed one is refused for every method, and nothing is written", async () => {
    const { h: harness, home } = await start();
    for (const binding of ['NO_ROLE', 'FORGED_ROLE', 'LISTED_ROLE'] as const) {
      for (const method of METHODS)
        expect(await harness.ops(binding, method, {}), `${binding}.${method}`).toEqual({
          error: 'connection_not_allowed',
        });
    }
    // Each connection has its own methods only; a call that names a role does not change it.
    for (const method of METHODS.filter((name) => !AGENT_METHODS.includes(name)))
      expect(await harness.ops('AGENT', method, {})).toEqual({ error: 'connection_not_allowed' });
    for (const method of METHODS.filter((name) => !OWNER_METHODS.includes(name)))
      expect(await harness.ops('OWNER', method, {})).toEqual({ error: 'connection_not_allowed' });
    expect(await harness.ops('AGENT', 'readBrief', { mode: 'full', role: 'owner' })).toEqual({
      error: 'connection_not_allowed',
    });
    expect(await harness.ops('AGENT', 'readOverview', { role: 'owner' })).toEqual({ error: 'invalid_input' });
    expect(await harness.ops('OWNER', 'readBrief', { mode: 'loud' })).toEqual({ error: 'invalid_input' });
    expect(await home.probeSelect('SELECT count(*) AS n FROM ops_audit')).toEqual([{ n: 0 }]);
    expect(await home.probeSelect("SELECT count(*) AS n FROM state WHERE key = 'brief_reads'")).toEqual([{ n: 0 }]);
  });
});

describe('every method under a draft policy', () => {
  it('answers, but repairs nothing, and stops with the agent', async () => {
    const { h: harness, home } = await start();
    const item = await home.probeItem(
      {
        app: 'mail-hero',
        code: 'parse_failed',
        object: '',
        severity: 'critical',
        signature: '["parse_failed"]',
        evidence: { codes: [], metrics: { failed: 3 }, times: {}, ids: {} },
        linked_to: null,
        linked_until: null,
      },
      T,
    );
    await home.probeClock(T + MIN);
    expect(await value(harness, 'AGENT', 'readOverview', {})).toMatchObject({
      agent_mode: 'read_only',
      states: { new: 1 },
    });
    expect((await value(harness, 'AGENT', 'readItems', { app: 'mail-hero' })).items).toMatchObject([
      { id: item.id, code: 'parse_failed', loss: 'now' },
    ]);
    // Both connections read the item, its card and Home's evidence.
    for (const binding of ['AGENT', 'OWNER'] as const)
      expect(await value(harness, binding, 'readItem', { item_id: item.id }), binding).toMatchObject({
        ok: true,
        view: { item: { id: item.id, evidence: { metrics: { failed: 3 } } }, card: { repair: 'claude' }, runs: [] },
      });
    expect(await value(harness, 'AGENT', 'readItem', { item_id: 'M-99' })).toEqual({
      ok: false,
      code: 'item_not_found',
      view: null,
    });
    // A draft policy hands nothing out, and a lock Home never gave reports nothing.
    expect(await value(harness, 'AGENT', 'readFixes', {})).toEqual({
      ok: false,
      code: 'agent_read_only',
      tickets: [],
      more: false,
    });
    expect(
      await value(harness, 'AGENT', 'reportFix', {
        lock_id: 'f-synthetic',
        token: 'a'.repeat(64),
        item_id: item.id,
        result: 'failed',
        summary: 'Synthetic: nothing was tried.',
      }),
    ).toEqual({ ok: false, code: 'lock_invalid', item: null });
    expect(
      await value(harness, 'OWNER', 'decide', {
        request_id: request(),
        item_id: item.id,
        etag: item.etag,
        decision: { kind: 'note', note: 'Synthetic: look at the attachment first.' },
      }),
    ).toMatchObject({ ok: false, code: 'switch_read_only' });
    // The brief tells what is broken, within its bound.
    const brief = await value(harness, 'OWNER', 'readBrief', { mode: 'light' });
    expect(new TextEncoder().encode(JSON.stringify(brief)).byteLength).toBeLessThanOrEqual(16 * 1024);
    expect(brief).toMatchObject({
      mode: 'light',
      broken: { items: [{ id: item.id, app: 'mail-hero' }], omitted: 0 },
      asks: { items: [] },
      repaired: { items: [] },
      health: { agent: 'stopped' },
    });
    // Lowering a switch works while the assistant's commands are read-only.
    expect(
      await value(harness, 'OWNER', 'command', {
        request_id: request(),
        command: { kind: 'switch', switch: 'agent_mode', to: 'off' },
      }),
    ).toMatchObject({ ok: true, applied: 'agent_mode' });
    expect(await value(harness, 'AGENT', 'readFixes', {})).toMatchObject({ ok: false, code: 'agent_off' });
    // No call reached an app, and none left the item changed.
    expect(await stubCalls(harness)).toEqual([]);
    expect(await home.probeSelect('SELECT state, etag FROM ops_items')).toEqual([{ state: 'new', etag: item.etag }]);
  });
});

describe('the wake of the repair run', () => {
  it('leaves from the Alarm that a call armed, once, and never from the call itself', async () => {
    const fires: { url: string; authorization: string | null }[] = [];
    h = await startHarness({
      queueProbe: true,
      opsAgent: true,
      policy: await opsAgentPolicy('approved', { wakeTask: 'trig_0Synthetic0Repair0Task' }),
      bindings: { CANARY_ENABLED: 'false', REPAIR_WAKE_TOKEN: 'synthetic-wake-token_000000000000' },
      outbound: (request) => {
        if (new URL(request.url).hostname !== 'api.anthropic.com') return new Response('unexpected', { status: 599 });
        fires.push({ url: request.url, authorization: request.headers.get('authorization') });
        return Response.json({ type: 'routine_fire' });
      },
    });
    const home = await h.queue();
    await home.probeClock(T);
    await value(h, 'AGENT', 'readOverview', {});
    expect(await home.probeArmed()).toBeNull();
    // The owner lets the agent act: the new key is tried once, from the Alarm the next call arms.
    await storeAgentMode(home, 'allow_t1', T);
    await value(h, 'AGENT', 'readOverview', {});
    expect(fires).toEqual([]);
    expect(await home.probeArmed()).not.toBeNull();
    await home.probeAlarm(T + 1000);
    expect(fires).toEqual([
      {
        url: 'https://api.anthropic.com/v1/claude_code/routines/trig_0Synthetic0Repair0Task/fire',
        authorization: 'Bearer synthetic-wake-token_000000000000',
      },
    ]);
    await home.probeClock(T + MIN);
    expect(await value(h, 'AGENT', 'readFixes', {})).toEqual({ ok: true, code: null, tickets: [], more: false });
    expect(await home.probeSelect("SELECT op, result FROM ops_audit WHERE op LIKE 'wake%' ORDER BY at")).toEqual([
      { op: 'wake', result: 'ok' },
      { op: 'wake_answered', result: 'ok' },
    ]);
    // Answered, with nothing waiting: no other wake is due.
    await home.probeAlarm(T + 60 * MIN);
    expect(fires).toHaveLength(1);
  });
});

describe('a report', () => {
  it("is taken only from a reserved app's binding, and its numbers reach the brief", async () => {
    const { h: harness, home } = await start('approved');
    const report = {
      reported_at: new Date(T).toISOString(),
      tasks: { failed: 1, done: 40 },
      quality: { stale_rows: 2 },
      backup_age_seconds: 3600,
      headline: { ready_rows: 7 },
    };
    const answer = await value(harness, 'REPORT', 'report', report);
    expect(answer).toMatchObject({ operations: [] });
    expect(typeof answer.received_at).toBe('string');
    expect(await harness.ops('REPORT_PUBLIC', 'report', report)).toEqual({ error: 'connection_not_allowed' });
    expect(await harness.ops('REPORT_NO_APP', 'report', report)).toEqual({ error: 'connection_not_allowed' });
    expect(await harness.ops('REPORT', 'report', { ...report, note: 'synthetic' })).toEqual({ error: 'invalid_input' });
    expect(await harness.ops('REPORT', 'report', { ...report, headline: { 'Not A Code': 1 } })).toEqual({
      error: 'invalid_input',
    });
    expect(await home.probeSelect("SELECT key FROM state WHERE key LIKE 'report:%'")).toEqual([
      { key: 'report:synthetic-reserved' },
    ]);
    expect((await value(harness, 'OWNER', 'readBrief', { mode: 'full' })).headline).toMatchObject({
      private: [{ code: 'ready_rows', value: 7 }],
    });
  });
});
