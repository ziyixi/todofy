/**
 * The two entrypoints of dashboard.ops.v1 (src/ops-agent.ts OpsAgentApi, src/ops-report.ts OpsReportApi) over a real
 * HomeState: who may call what comes only from the binding's props, and an input is read strictly. What the calls answer
 * is in ops-calls.test.ts and ops-brief.test.ts; the workerd suite (runtime/ops-agent.test.ts) calls the same through
 * real bindings.
 */
import { afterAll, describe, expect, it, vi } from 'vitest';
import type * as W from '@ziyixi/proto/dashboard/ops/v1/ops_agent_wire';
import type { Env } from '../src/env.ts';
import type { OpsAgentApi } from '../src/ops-agent.ts';
import type { OpsMethod, OpsRole } from '../src/ops-calls.ts';
import { OpsReportApi } from '../src/ops-report.ts';
import { closeStores } from './backup-fixture.ts';
import { bound, HOUR, iso, NOW, open, request, setUp, type Ops } from './ops-agent-fixture.ts';

afterAll(closeStores);

const SECRET = 'a'.repeat(64);
const ETAG = 'i1-synthetic';

/** An input its method's schema takes, for every method. */
const INPUTS: Readonly<Record<OpsMethod, unknown>> = {
  readOverview: {},
  readItems: {},
  readItem: { item_id: 'M-1' },
  readFixes: {},
  reportFix: { lock_id: 'f-1', token: SECRET, item_id: 'M-1', result: 'failed', summary: '合成' },
  readBrief: { mode: 'light' },
  decide: { request_id: request(1), item_id: 'M-1', etag: ETAG, decision: { kind: 'owner_done' } },
  command: { request_id: request(2), command: { kind: 'switch', switch: 'agent_mode', to: 'read_only' } },
};
const ALLOWED: Readonly<Record<OpsRole, readonly OpsMethod[]>> = {
  agent: ['readOverview', 'readItems', 'readItem', 'readFixes', 'reportFix'],
  owner: ['readBrief', 'readItem', 'decide', 'command'],
};
const METHODS = Object.keys(INPUTS) as OpsMethod[];

/** What calling `method` with `input` came to: `answered`, or the error thrown. */
async function outcome(api: OpsAgentApi, method: OpsMethod, input: unknown = INPUTS[method]): Promise<string> {
  try {
    await (api[method] as (input: unknown) => Promise<unknown>).call(api, input);
    return 'answered';
  } catch (error) {
    return (error as Error).message;
  }
}

/** The rows a call could have written. */
const written = (ops: Ops): number => ops.readRows<{ n: number }>('SELECT count(*) AS n FROM ops_audit')[0]?.n ?? -1;

describe('OpsAgentApi', () => {
  it.each(['agent', 'owner'] as const)('gives the %s binding its own methods and no other', async (role) => {
    const ops = await setUp();
    const asked = vi.spyOn(ops.state, 'opsCall');
    const api = bound(ops, { role });
    for (const method of METHODS)
      expect([method, await outcome(api, method)]).toEqual([
        method,
        ALLOWED[role].includes(method) ? 'answered' : 'connection_not_allowed',
      ]);
    // The others never reach Home.
    expect(asked.mock.calls.map(([, method]) => method).sort()).toEqual([...ALLOWED[role]].sort());
  });

  it('answers nothing to a binding whose props name no role, whatever its input says', async () => {
    const ops = await setUp();
    open(ops, 'demo_slow');
    for (const props of [undefined, {}, { role: 'home' }, { role: 'Owner' }, { role: ['agent'] }, { app: 'agent' }]) {
      const api = bound(ops, props);
      for (const method of METHODS) expect(await outcome(api, method)).toBe('connection_not_allowed');
      expect(await outcome(api, 'readItem', { item_id: 'M-1', role: 'owner' })).toBe('connection_not_allowed');
    }
    expect(written(ops)).toBe(0);
  });

  it('is refused by HomeState too for a method of the other role', async () => {
    const { state } = await setUp();
    await expect(state.opsCall('agent', 'decide', INPUTS.decide, NOW)).rejects.toThrow('connection_not_allowed');
    await expect(state.opsCall('owner', 'readFixes', {}, NOW)).rejects.toThrow('connection_not_allowed');
  });

  it('refuses an input its schema does not take, before anything is read or written', async () => {
    const ops = await setUp();
    const decide = INPUTS.decide as W.DecideRequest;
    const report = INPUTS.reportFix as W.ReportFixRequest;
    const refused: [OpsRole, OpsMethod, unknown][] = [
      ['agent', 'readOverview', { mode: 'full' }],
      ['agent', 'readOverview', null],
      ['agent', 'readItems', { state: 'needs_owner' }],
      ['agent', 'readItems', { limit: 0 }],
      ['agent', 'readItems', { limit: 51 }],
      ['agent', 'readItems', { after: '1' }],
      ['agent', 'readItem', {}],
      ['agent', 'readItem', { item_id: 'M-0' }],
      ['agent', 'readFixes', { limit: 8 }],
      ['agent', 'reportFix', { ...report, summary: '' }],
      ['agent', 'reportFix', { ...report, summary: '字'.repeat(1001) }],
      ['agent', 'reportFix', { ...report, result: 'ask', ask: 'step', step: '字'.repeat(201) }],
      ['agent', 'reportFix', { ...report, result: 'ask', ask: 'taste', step: '合成' }],
      ['agent', 'reportFix', { ...report, result: 'explained', reason: 'harmless', days: 1 }],
      ['agent', 'reportFix', { ...report, token: 'a'.repeat(63) }],
      ['agent', 'reportFix', { ...report, plan: {} }],
      ['owner', 'readBrief', {}],
      ['owner', 'readBrief', { mode: 'whole' }],
      ['owner', 'readBrief', { mode: 'full', since: '2026-11-27' }],
      // Only Home takes the owner's proof, and a caller names no connection.
      ['owner', 'decide', { ...decide, proof: 'A'.repeat(43) }],
      ['owner', 'decide', { ...decide, via: 'home' }],
      ['owner', 'decide', { ...decide, decision: { kind: 'approve' } }],
      ['owner', 'decide', { ...decide, decision: { kind: 'note', note: '字'.repeat(501) } }],
      ['owner', 'command', { request_id: request(3), command: { kind: 'run', op: 'pause_sending' } }],
      ['owner', 'command', { request_id: request(4), command: { kind: 'undo', change_id: 'op-1' } }],
    ];
    for (const [role, method, input] of refused)
      expect([method, input, await outcome(ops[role], method, input)]).toEqual([method, input, 'invalid_input']);
    expect(written(ops)).toBe(0);
  });
});

describe('OpsReportApi', () => {
  const REPORT: W.ReportRequest = {
    reported_at: iso(NOW - HOUR),
    tasks: { failed: 1 },
    quality: { findings: 0 },
    backup_age_seconds: null,
    headline: { synthetic_total: 12.5 },
  };

  /** What the report of a binding with `props` came to. */
  async function told({ state }: Ops, props: unknown, input: unknown = REPORT): Promise<unknown> {
    const stub = { opsReport: (app: string, read: unknown) => state.opsReport(app, read, NOW) };
    const env = { HOME: { idFromName: () => ({}), get: () => stub } } as unknown as Env;
    const api = new OpsReportApi({ props } as unknown as ConstructorParameters<typeof OpsReportApi>[0], env);
    return api.report(input as W.ReportRequest).catch((error: unknown) => (error as Error).message);
  }

  it('takes the report of an app the policy reserves, as the binding names it', async () => {
    const ops = await setUp();
    expect(await told(ops, { app: 'synthetic-reserved' })).toEqual({ received_at: iso(NOW), operations: [] });
    expect((await ops.agent.readOverview({})).headline.private).toEqual([{ code: 'synthetic_total', value: 12.5 }]);
  });

  it('refuses any other binding, and a report that is not codes and numbers', async () => {
    const ops = await setUp();
    const asked = vi.spyOn(ops.state, 'opsReport');
    for (const props of [undefined, {}, { app: '' }, { app: 'Synthetic' }, { role: 'agent' }])
      expect(await told(ops, props)).toBe('connection_not_allowed');
    expect(asked).not.toHaveBeenCalled();
    expect(await told(ops, { app: 'demo-one' })).toBe('connection_not_allowed');
    const named = { app: 'synthetic-reserved' };
    expect(await told(ops, named, { ...REPORT, note: '合成' })).toBe('invalid_input');
    expect(await told(ops, named, { ...REPORT, tasks: { 'a title': 1 } })).toBe('invalid_input');
    expect(await told(ops, named, { ...REPORT, headline: { synthetic_total: 'many' } })).toBe('invalid_input');
    expect((await ops.agent.readOverview({})).headline.not_connected).toContain('private');
    // Without a policy no app is reserved.
    expect(await told(await setUp({ policy: null }), named)).toBe('connection_not_allowed');
  });
});
