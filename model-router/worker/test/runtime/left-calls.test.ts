/**
 * Private calls whose caller stopped waiting, or that ran without reporting usage (contracts/model-budget-v1's admission
 * premise): each leaves one record with its actual usage, or with the reserved amount marked as an estimate, and counts
 * once against the month.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { create } from '@ziyixi/proto/protobuf';
import { parseStatus } from '@ziyixi/proto/rpc-status';
import { GenerateRequestSchema } from '@ziyixi/proto/modelrouter/inference/v1/inference_pb';
import { startHarness, api, generatePath, origin, present, seedCost, testBudget } from './harness.ts';
import { callerBudget } from '../../src/budget.ts';
import { executeGeneration, type SpendHooks } from '../../src/generation.ts';
import { batchReservationMicrousd, reservedCostMicrousd } from '../../src/providers/pricing.ts';
import { estimateTokens } from '../../src/providers/usage.ts';
import type { Store } from '../../src/store.ts';
import type { Env } from '../../src/types.ts';

const APP = 'private-app';
const INPUT = 'Synthetic private call whose caller leaves';
/** One synthetic answer's cost, and the most the call may cost: what it is booked at without its usage. */
const ACTUAL = 662;
const MOST = present(reservedCostMicrousd(api, estimateTokens(`${INPUT}\n`), 4_000));

interface Row {
  id: string;
  state: string;
  cost: number | null;
  available: number | null;
  reason: string | null;
  message: string | null;
}

describe('A call whose usage may stay unknown', () => {
  let harness: Awaited<ReturnType<typeof startHarness>>;
  let seeded = '';
  beforeEach(async () => {
    seeded = '';
    harness = await startHarness();
  });
  afterEach(async () => {
    await harness.dispose();
  });

  const request = { model: api, input: INPUT, max_output_tokens: 4_000 };
  const call = (headers?: Record<string, string>) => harness.caller(APP, generatePath, request, headers);
  /** The caller's records but the seeded one, which is the earliest. */
  const rows = async () =>
    (
      await harness.db
        .prepare(
          `SELECT id, state, json_extract(generation_json,'$.generation.usage.estimated_cost_microusd') AS cost,
            json_extract(generation_json,'$.generation.usage.available') AS available,
            json_extract(generation_json,'$.generation.error.reason') AS reason,
            json_extract(generation_json,'$.generation.error.message') AS message
          FROM requests WHERE app = ? AND id <> ? ORDER BY started_ms`,
        )
        .bind(APP, seeded)
        .all<Row>()
    ).results;
  /** Records spend that leaves the caller `room` below its monthly cap. */
  const leaveRoom = async (room: number) => {
    const cap = callerBudget(testBudget, APP, Date.now()).capMicrousd;
    await seedCost(harness, cap - room, { app: APP });
    seeded = present((await rows())[0]).id;
  };
  const advanceClock = async (ms: number) => {
    const advanced = await harness.mf.dispatchFetch(`${origin}/__test/advance-clock`, {
      method: 'POST',
      body: JSON.stringify({ ms }),
    });
    expect(advanced.status).toBe(204);
  };
  /** Sends one request, waits until the provider has it and ends its caller's request. */
  const leave = async (send = () => call({ 'x-synthetic-cut': '1' })) => {
    const left = send();
    const before = harness.calls.length;
    await vi.waitFor(() => {
      expect(harness.calls.length).toBeGreaterThan(before);
    }, 5_000);
    harness.cutCallers();
    expect((await left).status).toBe(499);
  };

  it('is recorded with its actual usage when the provider still answers', async () => {
    const release = harness.holdOpenAI();
    await leave();
    release();
    await vi.waitFor(async () => {
      expect(await rows()).toMatchObject([{ state: 'succeeded', cost: ACTUAL, available: 1, reason: null }]);
    }, 5_000);
    expect((await call()).status).toBe(200);
    expect((await rows()).map(({ cost }) => cost)).toEqual([ACTUAL, ACTUAL]);
  }, 30_000);

  it('is recorded once at its reserved amount, marked as an estimate, when the provider does not answer', async () => {
    // Room for the reserved amount once and for one more call beside it, not for the amount twice.
    await leaveRoom(Math.round(1.5 * MOST));
    const release = harness.holdOpenAI();
    await leave();
    const estimate = { state: 'cancelled', cost: MOST, available: null, reason: 'MODEL_CANCELLED' };
    await vi.waitFor(async () => {
      expect(await rows()).toMatchObject([estimate]);
    }, 28_000);
    expect(present((await rows())[0]).message).toContain('reserved');
    release();
    // Past the isolate's five-minute estimate, so the month is read from D1 again: the amount still counts once.
    await advanceClock(6 * 60_000);
    expect((await call()).status).toBe(200);
    expect(await rows()).toMatchObject([estimate, { state: 'succeeded', cost: ACTUAL }]);
    expect(await harness.db.prepare('SELECT count(*) AS count FROM budget_breaches').first<number>('count')).toBe(0);
  }, 45_000);

  it('is recorded once at its reserved amount when it runs out of time, and its waiting caller hears no cost', async () => {
    await leaveRoom(Math.round(1.5 * MOST));
    const release = harness.holdOpenAI();
    const answer = await harness.caller(APP, generatePath, { ...request, timeout_ms: 1_000 });
    release();
    expect(answer.status).toBe(200);
    const body = (await answer.json()) as { error: { reason: string }; usage: Record<string, unknown> };
    expect(body.error.reason).toBe('MODEL_TIMEOUT');
    expect(body.usage).not.toHaveProperty('estimated_cost_microusd');
    const estimate = { state: 'failed', cost: MOST, available: null, reason: 'MODEL_TIMEOUT' };
    expect(await rows()).toMatchObject([estimate]);
    expect(present((await rows())[0]).message).toContain('reserved');
    // Read from D1 again, the amount still counts once.
    await advanceClock(6 * 60_000);
    expect((await call()).status).toBe(200);
    expect(await rows()).toMatchObject([estimate, { state: 'succeeded', cost: ACTUAL }]);
    expect(await harness.db.prepare('SELECT count(*) AS count FROM budget_breaches').first<number>('count')).toBe(0);
  }, 30_000);

  it('is recorded at its reserved amount when it is answered without usage, not when the provider fails', async () => {
    const output = [{ type: 'message', role: 'assistant', content: [{ type: 'output_text', text: 'Synthetic' }] }];
    harness.openaiReplies.push({ body: { model: 'gpt-6.1-sol', status: 'completed', output } });
    expect((await call()).status).toBe(200);
    expect(await rows()).toMatchObject([{ state: 'succeeded', cost: MOST, available: null, reason: null }]);
    harness.openaiReplies.push(...Array.from({ length: 5 }, () => ({ status: 503, body: { error: {} } })));
    expect((await call()).status).toBe(200);
    expect((await rows())[1]).toMatchObject({ state: 'failed', cost: null, reason: 'MODEL_UNAVAILABLE' });
  }, 30_000);

  it('is recorded once by a later request when its own never ends', async () => {
    // Room for the reserved amount and one more call, not for the first call's actual cost beside them.
    await leaveRoom(MOST + ACTUAL / 2);
    const release = harness.holdOpenAI();
    await leave();
    await advanceClock(20 * 60_000);
    // Refused on its arguments: any later request books what the ended ones left behind.
    const refused = await harness.caller(APP, generatePath, { model: api, input: '', max_output_tokens: 128 });
    expect(parseStatus(refused.status, await refused.json())?.reason).toBe('INVALID_INPUT');
    const estimate = { state: 'cancelled', cost: MOST, available: null, reason: 'MODEL_CANCELLED' };
    expect(await rows()).toMatchObject([estimate]);
    // The first call's answer comes after all, before another caller's: it is already counted, so it changes nothing.
    release();
    const other = await harness.caller('private-jobs', generatePath, { ...request, model: 'openai/gpt-6-luna' });
    expect(other.status).toBe(200);
    expect((await call()).status).toBe(200);
    expect(await rows()).toMatchObject([estimate, { state: 'succeeded', cost: ACTUAL }]);
  }, 30_000);

  it('is recorded with its actual usage, however late, when the Durable Object runs it', async () => {
    const release = harness.holdOpenAI();
    await leave(() => harness.caller('mailsort', generatePath, request, { 'x-synthetic-cut': '1' }));
    release();
    await vi.waitFor(async () => {
      const { results } = await harness.db.prepare('SELECT app, state FROM requests').all();
      expect(results).toEqual([{ app: 'mailsort', state: 'succeeded' }]);
    }, 5_000);
  }, 30_000);

  it('keeps its reservation when it is a batch still being submitted, which is stopped', async () => {
    const release = harness.holdOpenAI();
    await leave(() =>
      harness.caller(APP, '/api/model/v1/batches', { entries: [{ id: 'e-1', request }] }, { 'x-synthetic-cut': '1' }),
    );
    release();
    const reservation = batchReservationMicrousd(api, estimateTokens(`${INPUT}\n`) + 500, 4_000);
    await vi.waitFor(async () => {
      expect(await rows()).toMatchObject([{ state: 'interrupted', cost: reservation, available: null }]);
      expect(harness.openaiBatch.cancelled).toHaveLength(1);
    }, 5_000);
  }, 30_000);

  it('keeps the batch of a caller that named it, which reads it by that name', async () => {
    const release = harness.holdOpenAI();
    const batchId = crypto.randomUUID();
    const batch = { entries: [{ id: 'e-1', request }], batch_id: batchId };
    await leave(() => harness.caller(APP, '/api/model/v1/batches', batch, { 'x-synthetic-cut': '1' }));
    release();
    await vi.waitFor(async () => {
      expect(await rows()).toMatchObject([{ id: batchId, state: 'running' }]);
    }, 5_000);
    expect(harness.openaiBatch.cancelled).toHaveLength(0);
    expect((await harness.forCaller(APP).getBatch({ name: `batches/${batchId}` })).done).toBe(true);
  }, 30_000);
});

it('does not send a private call whose caller left before it was admitted', async () => {
  const release = vi.fn();
  const recordMonthCost = vi.fn();
  const spendHooks: SpendHooks = {
    readMonthCost: () => Promise.resolve(0),
    readCallerMonthCost: () => Promise.resolve(0),
    readInflight: () => Promise.resolve(0),
    admitting: async (_claim, work) => ({ value: await work(), release }),
    recordMonthCost,
    books: () => true,
    gone: () => true,
  };
  const provider = vi.spyOn(globalThis, 'fetch');
  const req = create(GenerateRequestSchema, { model: api, input: INPUT, maxOutputTokens: 128 });
  await expect(
    executeGeneration(
      {
        effective: req,
        req,
        context: undefined,
        app: APP,
        env: {} as Env,
        store: { budget: () => Promise.resolve(testBudget) } as unknown as Store,
        spendHooks,
      },
      new AbortController(),
    ),
  ).rejects.toMatchObject({ reason: 'MODEL_CANCELLED' });
  expect(release).toHaveBeenCalledOnce();
  expect(provider).not.toHaveBeenCalled();
  expect(recordMonthCost).not.toHaveBeenCalled();
  provider.mockRestore();
});
