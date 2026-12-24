/**
 * OpsAgentApi and OpsReportApi (src/ops-agent.ts, src/ops-report.ts, docs/design.md §16) in workerd: the real Worker
 * with HomeState's probe (test/stubs/home-queue-probe.js), and a caller worker with props-bound service bindings as
 * Personal MCP and a reserved private app have them (harness.ts OPS_BINDINGS). Covered: the role only from a binding's
 * props (none, a forged or a listed one refused for every method), each role's methods only, a call's own role claim
 * refused, every method once under a draft policy with only Home's self-test item written, its synthetic operation run
 * by the Alarm with no call, the brief within its bound and naming the self-test item only apart, and a report only
 * from a reserved app's binding. All values are synthetic.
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
const AGENT_METHODS = [
  'checkin',
  'readOverview',
  'readItems',
  'readItem',
  'runItemOp',
  'writeItem',
  'readFixes',
  'reportFix',
  'resetSelftest',
];
const OWNER_METHODS = ['readBrief', 'readItem', 'decide', 'command', 'resetSelftest'];
const METHODS = [...new Set([...AGENT_METHODS, ...OWNER_METHODS])];
/**
 * An instant after any wall clock this suite runs on: the entrypoints take HomeState's own clock, so what the suite
 * writes itself (an item, a report's time) is pinned later than anything they write.
 */
const T = Date.parse('2030-01-01T12:00:00Z');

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

const ref = (answer: Value): { id: string; etag: string; state: string } =>
  answer.item as { id: string; etag: string; state: string };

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
  it("writes only Home's self-test item, runs its operation with no call, and stops with the agent", async () => {
    const { h: harness, home } = await start();
    const real = await home.probeItem(
      {
        app: 'mail-hero',
        code: 'synthetic_real',
        object: '',
        severity: 'critical',
        signature: '["synthetic_real"]',
        evidence: { codes: [], metrics: {}, times: {}, ids: {} },
        linked_to: null,
        linked_until: null,
      },
      T,
    );
    expect(await value(harness, 'AGENT', 'readOverview', {})).toMatchObject({
      agent_mode: 'read_only',
      states: { new: 1 },
    });
    const round = await value(harness, 'AGENT', 'checkin', { action: 'start' });
    expect(round).toMatchObject({ ok: true, code: null });
    const lease = { lease_id: String(round.lease_id), token: String(round.token) };
    // The agent's reset is a write of its round.
    expect(await value(harness, 'AGENT', 'resetSelftest', { request_id: request(), scenario: 't1_op' })).toMatchObject({
      ok: false,
      code: 'invalid_input',
    });
    const self = ref(
      await value(harness, 'AGENT', 'resetSelftest', { request_id: request(), scenario: 't1_op', ...lease }),
    );
    expect(self.state).toBe('new');
    expect((await value(harness, 'AGENT', 'readItems', {})).items).toMatchObject([{ id: real.id }]);
    const view = await value(harness, 'AGENT', 'readItem', { item_id: self.id });
    expect(view).toMatchObject({
      ok: true,
      owner: null,
      agent: { item: { id: self.id, app: 'dashboard' }, rule: { id: 'R-selftest-1' }, attempts_left: 1 },
    });
    // A real item stays read-only.
    expect(
      await value(harness, 'AGENT', 'writeItem', {
        ...lease,
        item_id: real.id,
        etag: real.etag,
        event: { kind: 'start' },
      }),
    ).toMatchObject({ ok: false, code: 'agent_read_only' });
    const ran = await value(harness, 'AGENT', 'runItemOp', {
      ...lease,
      item_id: self.id,
      etag: self.etag,
      rule_id: 'R-selftest-1',
      op_id: 'selftest_run',
    });
    expect(ran).toMatchObject({ ok: true, kind: 'run', item: { state: 'fixed_pending_verify' } });
    await stubCalls(harness);
    // The Alarm a second after the run's acceptance (by HomeState's clock), before any retention could drop it.
    const [accepted] = await home.probeSelect<{ at: number }>('SELECT at FROM ops_runs WHERE run_id = ?', ran.run_id);
    await home.probeAlarm((accepted?.at ?? 0) + 1000);
    expect(await home.probeSelect('SELECT state, calls FROM ops_runs WHERE run_id = ?', ran.run_id)).toEqual([
      { state: 'succeeded', calls: 0 },
    ]);
    expect(await stubCalls(harness)).toEqual([]);
    // The fix runs are open, but a draft policy keeps the agent read-only, and the synthetic lock was never handed out.
    expect(await value(harness, 'AGENT', 'readFixes', {})).toEqual({
      ok: false,
      code: 'agent_read_only',
      fixes: [],
      explain: [],
      suggestions: [],
    });
    expect(
      await value(harness, 'AGENT', 'reportFix', {
        lock_id: 'f-synthetic',
        token: 'a'.repeat(64),
        item_id: self.id,
        etag: ref(ran).etag,
        result: 'merged',
      }),
    ).toMatchObject({ ok: false, code: 'lock_invalid' });
    // The owner reads it (nothing to approve yet), and a decision on it at read-only reaches the inbox.
    expect(await value(harness, 'OWNER', 'readItem', { item_id: self.id })).toMatchObject({
      ok: true,
      agent: null,
      owner: { id: self.id, security: false, token: null },
    });
    expect(
      await value(harness, 'OWNER', 'decide', {
        request_id: request(),
        item_id: self.id,
        etag: ref(ran).etag,
        decision: { kind: 'reject' },
      }),
    ).toMatchObject({ ok: false, code: 'invalid_transition' });
    expect(
      await value(harness, 'OWNER', 'decide', {
        request_id: request(),
        item_id: real.id,
        etag: real.etag,
        decision: { kind: 'reject' },
      }),
    ).toMatchObject({ ok: false, code: 'switch_read_only' });
    // The brief names the self-test item apart, speaks for the real one, and stays within its bound.
    const brief = await harness.ops('OWNER', 'readBrief', { mode: 'light' });
    expect(new TextEncoder().encode(JSON.stringify(brief.ok)).byteLength).toBeLessThanOrEqual(16 * 1024);
    expect(brief.ok).toMatchObject({
      mode: 'light',
      selftest: { id: self.id },
      speak: { level: 'critical' },
      needs_owner: { items: [] },
    });
    expect(((brief.ok as Value).speak as { reasons: string[] }).reasons).toContain('new_critical');
    // The owner stops the agent: its writes, the self-test item's too, are refused.
    expect(
      await value(harness, 'OWNER', 'command', {
        request_id: request(),
        command: { kind: 'switch', switch: 'agent_mode', to: 'off' },
      }),
    ).toMatchObject({ ok: true, applied: 'agent_mode' });
    expect(
      await value(harness, 'AGENT', 'writeItem', {
        ...lease,
        item_id: self.id,
        etag: ref(ran).etag,
        event: { kind: 'verify_failed' },
      }),
    ).toMatchObject({ ok: false, code: 'agent_off' });
    // The round ends even with the agent off, and leaves what it saw but may not change for the next fix run.
    expect(
      await value(harness, 'AGENT', 'checkin', {
        action: 'end',
        ...lease,
        outcome: 'ok',
        suggestions: ['Synthetic suggestion.'],
      }),
    ).toMatchObject({ ok: true });
    expect((await value(harness, 'AGENT', 'readOverview', {})).recent_suggestions).toMatchObject([
      { text: { text: 'Synthetic suggestion.', agent_authored: true } },
    ]);
    expect(
      await value(harness, 'OWNER', 'resetSelftest', { request_id: request(), scenario: 'harmless' }),
    ).toMatchObject({ ok: true, item: { id: self.id, state: 'new' } });
    expect(await stubCalls(harness)).toEqual([]);
  });
});

describe('the wake of the repair run', () => {
  it('leaves from the Alarm that a call armed, once, and never from the call itself', async () => {
    const fires: { url: string; authorization: string | null }[] = [];
    h = await startHarness({
      queueProbe: true,
      opsAgent: true,
      policy: await opsAgentPolicy('approved', 'trig_0Synthetic0Repair0Task'),
      bindings: { CANARY_ENABLED: 'false', REPAIR_WAKE_TOKEN: 'synthetic-wake-token_000000000000' },
      outbound: (request) => {
        if (new URL(request.url).hostname !== 'api.anthropic.com') return new Response('unexpected', { status: 599 });
        fires.push({ url: request.url, authorization: request.headers.get('authorization') });
        return Response.json({ type: 'routine_fire' });
      },
    });
    const home = await h.queue();
    await value(h, 'AGENT', 'readOverview', {});
    expect(await home.probeDoc('repair_wake')).toBeNull();
    // The owner lets the agent act: the new key is tried once, from the Alarm the next call arms.
    await storeAgentMode(home, 'allow_t1', T);
    await value(h, 'AGENT', 'readOverview', {});
    expect(fires).toEqual([]);
    expect(await home.probeArmed()).not.toBeNull();
    // Whatever else is due first (the first backup) takes Alarms of its own.
    for (let step = 1; step <= 40 && fires.length === 0; step++) await home.probeAlarm(T + step * 1000);
    expect(fires).toEqual([
      {
        url: 'https://api.anthropic.com/v1/claude_code/routines/trig_0Synthetic0Repair0Task/fire',
        authorization: 'Bearer synthetic-wake-token_000000000000',
      },
    ]);
    expect(await value(h, 'AGENT', 'readFixes', {})).toMatchObject({ ok: true, fixes: [] });
    // The call's own clock is years before T, so its row stands first.
    expect(await home.probeSelect("SELECT op, result FROM ops_audit WHERE op LIKE 'wake%' ORDER BY at")).toEqual([
      { op: 'wake_answered', result: 'ok' },
      { op: 'wake', result: 'ok' },
    ]);
    await home.probeAlarm(T + 60_000);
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
