/**
 * A Home that repairs (docs/design.md §11 and §14), for the tests that go the whole way through the real Worker: its
 * object with the probe (test/stubs/home-queue-probe.js), stub apps, Personal MCP's two connections, an approved
 * synthetic policy, both switches raised on Home with a passkey, and a scheduled task that Home's wakes start. The wake
 * that tries a new key is behind it. Every step runs at the instant a test gives it. All values are synthetic.
 */
import type { OpsStatus } from '@ziyixi/proto/ops/v1/ops_wire';
import type * as W from '@ziyixi/proto/dashboard/ops/v1/ops_agent_wire';
import type { OpsItem } from '@ziyixi/proto/dashboard/ui/v1/dashboard_ui_service_wire';
import { OpsItemSchema } from '@ziyixi/proto/dashboard/ui/v1/dashboard_ui_service_pb';
import { parseStatus } from '@ziyixi/proto/rpc-status';
import { expect } from 'vitest';
import type { Brief } from '../../src/items/brief.ts';
import { expectWire } from '../wire-conformance.ts';
import { answerProbes, startFlows, status, type FlowHarness } from './flows.ts';
import { opsAgentPolicy, type OpsBinding, type QueueProbe, type StubApp } from './harness.ts';

export const MIN = 60_000;
export const HOUR = 60 * MIN;
/** The first tick a test makes: after any wall clock these suites run on, and early in its UTC day. */
export const T = Date.parse('2030-01-01T06:00:00Z');

const TASK = 'trig_0Synthetic0Repair0Task';
const WAKE_URL = `https://api.anthropic.com/v1/claude_code/routines/${TASK}/fire`;

/** Mail Hero takes operations here, which its fixture does not. */
const CAPABILITIES = ['canary_producer', 'guard', 'op_catalog'];

type Signal = OpsStatus['signals'][number];
/** An app's error `code`, there since `at`. */
export const signal = (code: string, at = T): Signal => ({
  code,
  severity: 'warning',
  metrics: {},
  since: new Date(at).toISOString(),
});

/**
 * Nothing is wrong at `at` but what a test reports: the probes answer, and Tasks' backup, the one the stubs' fixtures
 * have for an app that verifies its own, was just verified.
 */
export async function quiet(flows: FlowHarness, at: number): Promise<void> {
  answerProbes(flows);
  const { counters } = await status('tasks');
  const verified = { backup_verify_at_ms: at, backup_verify_backup_at_ms: at, backup_verify_ok: 1 };
  await flows.answer('tasks', 'status', { value: await status('tasks', { counters: { ...counters, ...verified } }) });
}

/** The app reports exactly `signals` from its next status on. */
export async function reports(flows: FlowHarness, app: StubApp, ...signals: readonly Signal[]): Promise<void> {
  const value = await status(app, {
    health: signals.length === 0 ? 'ok' : 'degraded',
    signals: [...signals],
    ...(app === 'mail-hero' ? { capabilities: CAPABILITIES } : {}),
  });
  await flows.answer(app, 'status', { value });
}

let ids = 0;
export const requestId = (): string => `00000000-0000-4000-8000-${String(++ids).padStart(12, '0')}`;

/** An open item as Home's tables have it. */
export interface ItemRow {
  readonly number: number;
  readonly id: string;
  readonly state: string;
  readonly handler: string | null;
  readonly active: number;
  readonly reason: string | null;
}

/** A refusal of Home's owner API. */
export interface Refusal {
  readonly status: number;
  readonly reason: string | undefined;
  readonly code: string | undefined;
}

export class Repairs {
  readonly flows: FlowHarness;
  home: QueueProbe;
  private fired = 0;

  private constructor(flows: FlowHarness, home: QueueProbe) {
    this.flows = flows;
    this.home = home;
    flows.routes.set(WAKE_URL, () => {
      this.fired += 1;
      return Response.json({ type: 'routine_fire' });
    });
  }

  /** Home an hour before T, its switches up, its new key tried and answered, and Mail Hero healthy. */
  static async start(): Promise<Repairs> {
    const since = T - HOUR;
    const flows = await startFlows({
      queueProbe: true,
      opsAgent: true,
      policy: await opsAgentPolicy('approved', { wakeTask: TASK, mergesPerDay: 4 }),
      bindings: {
        CANARY_ENABLED: 'false',
        DEV_NOW: new Date(since).toISOString(),
        REPAIR_WAKE_TOKEN: 'synthetic-wake-token_000000000000',
      },
    });
    await quiet(flows, since);
    const repairs = new Repairs(flows, await flows.queue());
    await repairs.reports('mail-hero');
    for (const [name, value] of [
      ['agent_mode', 'allow_t1'],
      ['mcp_command', 'allow'],
    ] as const) {
      const proof = await flows.prove({ kind: 'switch', setting: name, value });
      const raised = await flows.post(`/api/v1/opsSwitches/${name}:set`, { value, proof, request_id: requestId() });
      expect(raised.status, name).toBe(200);
    }
    await repairs.tick(since, since + 30 * MIN);
    expect(await repairs.home.probeSelect('SELECT app, code FROM ops_items')).toEqual([]);
    expect(await repairs.wakes(since + 31 * MIN)).toBe(1);
    expect(await repairs.tickets(since + 32 * MIN)).toEqual([]);
    // The Alarm that would have sent it again finds it answered, and nothing else to do.
    expect(await repairs.wakes(since + 46 * MIN)).toBe(0);
    expect(await repairs.home.probeArmed()).toBeNull();
    return repairs;
  }

  reports(app: StubApp, ...signals: readonly Signal[]): Promise<void> {
    return reports(this.flows, app, ...signals);
  }

  async tick(...instants: readonly number[]): Promise<void> {
    for (const at of instants) await this.flows.tick(at);
  }

  /** How many wakes the Alarm at `at` sends. */
  async wakes(at: number): Promise<number> {
    const before = this.fired;
    await this.home.probeAlarm(at);
    return this.fired - before;
  }

  /**
   * The app takes the operation Home queued, in the Alarm at `at`, and a minute later has ended it: `succeeded`, or
   * `failed` with `code`. Answers what the app was asked to run.
   */
  async runs(at: number, code: string | null = null): Promise<unknown> {
    const [queued] = await this.home.probeSelect<{ run_id: string; app: StubApp; op: string }>(
      "SELECT run_id, app, op FROM ops_runs WHERE state = 'queued'",
    );
    if (queued === undefined) throw new Error('no synthetic run is queued');
    const run = {
      run_id: queued.run_id,
      op: queued.op,
      state: 'queued',
      code: null,
      started_at: new Date(at).toISOString(),
      finished_at: null,
      effect_until: null,
      counters: {},
    };
    const ended = {
      ...run,
      state: code === null ? 'succeeded' : 'failed',
      code,
      finished_at: new Date(at + MIN).toISOString(),
    };
    await this.flows.answer(queued.app, 'runOp', { value: run });
    await this.flows.answer(queued.app, 'getOpRun', { value: ended });
    await this.home.probeAlarm(at);
    await this.home.probeAlarm(at + MIN);
    const [asked, ...more] = await this.flows.callsOf(queued.app, 'runOp');
    expect(more).toEqual([]);
    return asked?.[0];
  }

  /** The one item of `code`. */
  async item(code: string): Promise<ItemRow> {
    const [row, ...more] = await this.home.probeSelect<Omit<ItemRow, 'id'>>(
      'SELECT number, state, handler, active, reason FROM ops_items WHERE code = ?',
      code,
    );
    if (row === undefined || more.length > 0) throw new Error(`not one synthetic item of ${code}`);
    return { ...row, id: `M-${String(row.number)}` };
  }

  /** `<handler> <state>` of the item of `code`, or null before Home opened one. */
  async held(code: string): Promise<string | null> {
    const [row] = await this.home.probeSelect<Pick<ItemRow, 'state' | 'handler'>>(
      'SELECT state, handler FROM ops_items WHERE code = ?',
      code,
    );
    return row === undefined ? null : `${row.handler ?? 'nobody'} ${row.state}`;
  }

  // ---- Personal MCP's two connections ------------------------------------------------------------------------------

  private async call<T>(binding: OpsBinding, method: string, input: unknown, at: number): Promise<T> {
    await this.home.probeClock(at);
    const answer = await this.flows.ops(binding, method, input);
    if (answer.error !== undefined) throw new Error(`synthetic ${binding}.${method} rejected: ${answer.error}`);
    return answer.ok as T;
  }

  /** What a repair run is handed at `at`. */
  async tickets(at: number): Promise<readonly W.Ticket[]> {
    const answer = await this.call<W.ReadFixesResponse>('AGENT', 'readFixes', {}, at);
    expect(answer).toMatchObject({ ok: true, code: null });
    return answer.tickets ?? [];
  }

  /** The one ticket a repair run is handed at `at`. */
  async ticket(at: number): Promise<W.Ticket> {
    const [first, ...more] = await this.tickets(at);
    if (first === undefined || more.length > 0) throw new Error('not one synthetic ticket');
    return first;
  }

  /** The run's report on `ticket` at `at`. */
  async report(ticket: W.Ticket, fields: Omit<W.ReportFixRequest, 'item_id' | 'lock_id' | 'token'>, at: number) {
    const { lock, view } = ticket;
    const held = { item_id: view.item.id, lock_id: lock.lock_id, token: lock.token };
    return this.call<W.ReportFixResponse>('AGENT', 'reportFix', { ...held, ...fields }, at);
  }

  brief(at: number): Promise<Brief> {
    return this.call('OWNER', 'readBrief', { mode: 'full', since: new Date(T).toISOString() }, at);
  }

  /** The owner's decision through the assistant on the item of `asked`, as the brief gave it. */
  decide(asked: Pick<W.AskEntry, 'id' | 'etag'>, decision: W.DecideRequest['decision'], at: number) {
    return this.call<W.DecideResponse>(
      'OWNER',
      'decide',
      { request_id: requestId(), item_id: asked.id, etag: asked.etag, decision },
      at,
    );
  }

  // ---- Home's pages ------------------------------------------------------------------------------------------------

  /** The owner opens Home at `at`: its pages read and write at that instant from now on. */
  async openHome(at: number): Promise<void> {
    await this.flows.redeploy({ DEV_NOW: new Date(at).toISOString() });
    this.home = await this.flows.queue();
  }

  /** Home's page of item `id`. */
  async page(id: string): Promise<OpsItem> {
    const response = await this.flows.fetch(`/api/v1/opsItems/${id}`);
    const text = await response.text();
    expect(response.status, text).toBe(200);
    return JSON.parse(expectWire(OpsItemSchema, text)) as OpsItem;
  }

  /** The owner's decision on Home's page `item`; answers the item's new state, or the refusal. */
  async decideOnHome(
    item: OpsItem,
    fields: Readonly<Record<string, unknown>>,
    proof?: string,
  ): Promise<string | Refusal> {
    const response = await this.flows.post(`/api/v1/${item.name ?? ''}:decide`, {
      etag: item.etag,
      request_id: requestId(),
      ...fields,
      ...(proof === undefined ? {} : { proof }),
    });
    const body: unknown = await response.json();
    if (response.status === 200) return (body as { state: string }).state;
    const refused = parseStatus(response.status, body);
    return { status: response.status, reason: refused?.reason, code: refused?.metadata['code'] };
  }
}
