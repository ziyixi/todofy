/**
 * ops.catalog.v1 in workerd, with real D1, R2 and the SQLite RouterEngine: backup_now through the Ops service binding as
 * Home calls it, run by RouterEngine's Alarm to its end and read back; its refusals; and pause_background_callers on every
 * caller's route. test/ops-catalog.test.ts covers the pause's rules in Node.
 */
import { LATEST, MANIFEST } from '@ziyixi/backup-kit';
import { OpRunSchema } from '@ziyixi/proto/ops/catalog/v1/op_catalog_pb';
import type * as catalog from '@ziyixi/proto/ops/catalog/v1/op_catalog_wire';
import { parseStatus } from '@ziyixi/proto/rpc-status';
import { fromWire } from '@ziyixi/proto/wire-json';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { gemini, type Harness, machineToken, origin, present, startHarness } from './harness.ts';

const HOUR = 3_600_000;
const day = new Date().toISOString().slice(0, 10);
const input = (suffix: string, fields: Record<string, unknown> = {}) => ({
  run_id: `op-${day}-${suffix}`,
  op: 'backup_now',
  target: null,
  until: null,
  reason: 'backup_stale',
  via: 'agent',
  ...fields,
});
/** The run in the answer, read strictly with the contract's rules, as Home reads it. */
async function run(answer: Promise<{ status: number; body: unknown }>): Promise<catalog.OpRun> {
  const { status, body } = await answer;
  expect(status, JSON.stringify(body)).toBe(200);
  fromWire(OpRunSchema, body as never, { strict: true });
  return body as catalog.OpRun;
}
const runOp = (h: Harness, value: unknown) => run(h.ops('/run-op', value));
const getOpRun = (h: Harness, runId: string) => run(h.ops('/op-run', { run_id: runId }));

describe('backup_now through the Ops binding', () => {
  let h: Harness;
  beforeAll(async () => {
    h = await startHarness();
  });
  afterAll(async () => {
    await h.dispose();
  });

  it('backs up the request log from the Alarm to its end, marked manual, once a day', async () => {
    await h.models.generate({ model: gemini, input: 'Synthetic manual backup input' });
    const queued = await runOp(h, input('00000001'));
    expect(queued).toMatchObject({ op: 'backup_now', state: 'queued', code: null, finished_at: null, counters: {} });
    await expect
      .poll(async () => (await getOpRun(h, queued.run_id)).state, { timeout: 20_000, interval: 200 })
      .toMatch(/^(succeeded|failed)$/);
    const done = await getOpRun(h, queued.run_id);
    // One request and its text, each in its own part.
    expect(done).toMatchObject({ state: 'succeeded', code: null, counters: { rows: 2, parts: 2 } });
    const { key } = (await present(await h.backups.get(LATEST)).json()) as { key: string };
    expect((await h.backups.head(key + MANIFEST))?.customMetadata).toEqual({ trigger: 'manual' });
    const status = await h.status();
    expect(status).toMatchObject({ health: 'ok', capabilities: ['op_catalog'], modes: { maintenance: false } });
    expect(status.last_backup_at).not.toBeNull();

    // The same input answers the same run; another one, and a second run this UTC day, are refused.
    expect(await runOp(h, input('00000001'))).toEqual(done);
    expect(await runOp(h, input('00000001', { via: 'owner_home' }))).toMatchObject({
      state: 'refused',
      code: 'run_id_reused',
    });
    const next = await runOp(h, input('00000002'));
    expect(next).toMatchObject({ state: 'refused' });
    expect(next.code).toMatch(/^(daily_cap|busy|recent_backup)$/);
    for (const [path, body, error] of [
      ['/op-run', { run_id: `op-${day}-99999999` }, 'not_found'],
      ['/op-run', { run_id: 'Not a run' }, 'invalid_input'],
      ['/run-op', input('00000003', { reason: 'Free text' }), 'invalid_input'],
    ] as const)
      expect(await h.ops(path, body)).toEqual({ status: 400, body: { error } });
    expect(JSON.stringify([done, status])).not.toContain('Synthetic manual backup input');
  }, 45_000);
});

describe('pause_background_callers through the Ops binding', () => {
  let h: Harness;
  beforeAll(async () => {
    h = await startHarness();
  });
  afterAll(async () => {
    await h.dispose();
  });
  const generate = '/api/model/v1/generations:generate';
  const pause = (runId: string, until: number) => ({
    run_id: runId,
    op: 'pause_background_callers',
    target: null,
    until: new Date(until).toISOString(),
    reason: 'model_spend_high',
    via: 'owner_home',
  });
  const reason = async (response: { status: number; json(): Promise<unknown> }) =>
    parseStatus(response.status, await response.json())?.reason;

  it("refuses the background callers new calls until its end, the owner's console goes on, and an until at or before now ends it", async () => {
    const held = await runOp(h, pause('op-2026-11-28-0000c001', Date.now() + 2 * HOUR));
    expect([held.state, held.code, held.counters]).toEqual(['succeeded', null, {}]);
    const paused = await h.status();
    const signal = paused.signals.find((item) => item.code === 'op_paused');
    expect(signal?.severity).toBe('info');
    expect(signal?.metrics.seconds_left).toBeGreaterThan(7000);
    expect(paused.health, 'an info signal never degrades').toBe('ok');

    for (const app of ['todofy', 'mailsort', 'flows']) {
      const model = app === 'flows' ? 'openai/gpt-6-luna' : gemini;
      const response = await h.caller(app, generate, { model, input: 'Synthetic paused input' });
      expect(response.status, app).toBe(503);
      expect(Number(response.headers.get('retry-after')), app).toBeGreaterThan(7000);
      expect(await reason(response), app).toBe('MODEL_MAINTENANCE');
    }
    // The private callers' stateless route reads the pause from the engine, at most once a minute per isolate.
    for (const app of ['private-app', 'private-jobs']) {
      const privateCall = await h.caller(app, generate, { model: 'claude-haiku-5-5', input: 'Synthetic paused input' });
      expect([privateCall.status, await reason(privateCall)], app).toEqual([503, 'MODEL_MAINTENANCE']);
    }
    const newsletter = await h.mf.dispatchFetch(origin + generate, {
      method: 'POST',
      headers: { 'content-type': 'application/json', authorization: `Bearer ${machineToken}` },
      body: JSON.stringify({ model: 'gpt-5.3-codex', input: 'Synthetic paused input' }),
    });
    expect([newsletter.status, await reason(newsletter)]).toEqual([503, 'MODEL_MAINTENANCE']);
    // Awaiting a submitted batch turn finishes work already under way, so the pause lets it through.
    const awaited = await h.mf.dispatchFetch(`${origin}/api/model/v1/conversations/${crypto.randomUUID()}:awaitTurn`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', authorization: `Bearer ${machineToken}` },
      body: '{}',
    });
    expect(await reason(awaited)).toBe('CONVERSATION_CLOSED');
    // The owner's console is interactive: it goes on.
    expect((await h.models.generate({ model: gemini, input: 'Synthetic owner input' })).output).toBeTruthy();

    const end = await runOp(h, pause('op-2026-11-28-0000c002', Date.now() - 1000));
    expect([end.state, end.counters]).toEqual(['succeeded', { ended: 1 }]);
    expect((await h.status()).signals.map((item) => item.code)).not.toContain('op_paused');
    const again = await h.caller('todofy', generate, { model: gemini, input: 'Synthetic resumed input' });
    expect(again.status).toBe(200);
    const tooFar = await runOp(h, pause('op-2026-11-28-0000c003', Date.now() + 25 * HOUR));
    expect([tooFar.state, tooFar.code]).toEqual(['refused', 'until_too_far']);
  });
});
