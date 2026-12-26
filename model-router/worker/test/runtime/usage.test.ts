import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { timestampFromDate } from '@ziyixi/proto/protobuf/wkt';
import { startHarness, present, bge, testBudget } from './harness.ts';
import { cycleTotal } from '../../src/budget.ts';

const DAY = 86_400_000;
const haiku = 'claude-haiku-5-5';
const opus = 'claude-opus-5-5';
const today = Math.floor(Date.now() / DAY) * DAY;
const at = (ms: number) => timestampFromDate(new Date(ms));

interface Seed {
  id?: string;
  app?: string;
  model?: string;
  state?: string;
  started?: number;
  cost?: number;
  billing?: string;
  duration?: number;
  reason?: string;
  batch?: boolean;
  calls?: number;
  failedCalls?: number;
  feature?: string;
}

describe('What the console draws of the recorded calls', () => {
  let harness: Awaited<ReturnType<typeof startHarness>>;
  beforeAll(async () => {
    harness = await startHarness();
  });
  afterAll(async () => {
    await harness.dispose();
  });
  beforeEach(async () => {
    await harness.db.batch(['requests', 'batches'].map((table) => harness.db.prepare(`DELETE FROM ${table}`)));
  });

  async function seed(row: Seed): Promise<string> {
    const { id = crypto.randomUUID(), app = 'todofy', model = haiku, state = 'succeeded', started = today } = row;
    const stored = {
      generation: {
        name: `requests/${id}`,
        model,
        usage: {
          available: true,
          input_tokens: 100,
          output_tokens: 10,
          billing_kind: row.billing ?? 'api',
          ...(row.cost === undefined ? {} : { estimated_cost_microusd: row.cost }),
        },
        ...(row.reason ? { error: { code: 14, reason: row.reason } } : {}),
      },
      app,
      state,
      ...(row.duration ? { duration_ms: row.duration } : {}),
      ...(row.batch ? { batch: true } : {}),
      ...(row.calls ? { call_count: row.calls } : {}),
      ...(row.failedCalls ? { failed_call_count: row.failedCalls } : {}),
      ...(row.feature ? { feature: row.feature } : {}),
    };
    await harness.db
      .prepare('INSERT INTO requests VALUES (?,?,?,?,?,?,?,?,?,?)')
      .bind(
        id,
        app,
        model,
        state,
        started,
        started,
        `requests/${app}/${id}.json`,
        started + DAY,
        '',
        JSON.stringify(stored),
      )
      .run();
    return id;
  }

  it('splits the buckets by caller and counts the calls behind an hourly row and a batch', async () => {
    await seed({ cost: 100 });
    await seed({ app: 'mailsort', cost: 40 });
    await seed({ app: 'private-app', cost: 900, calls: 12 });
    const batch = await seed({ app: 'private-jobs', cost: 5000, batch: true, state: 'failed', failedCalls: 3 });
    await harness.db
      .prepare('INSERT INTO batches VALUES (?,?,?,?,?)')
      .bind(batch, 'private-jobs', 'msgbatch_synthetic', 100, today)
      .run();
    await seed({ id: `private-rollup-${String(today)}-old-succeeded`, app: 'private-app', model: opus, cost: 7 });

    const summary = await harness.owner.getUsage({ days: 28 });
    const rows = summary.buckets.map((row) => [
      row.app,
      row.model,
      row.requestCount,
      row.successCount,
      row.failureCount,
      row.estimatedCostMicrousd,
      row.countPartial,
    ]);
    expect(rows).toEqual([
      ['mailsort', haiku, 1, 1, 0, 40, false],
      ['private-app', haiku, 12, 12, 0, 900, false],
      ['private-app', opus, 1, 1, 0, 7, true],
      ['private-jobs', haiku, 100, 97, 3, 5000, false],
      ['todofy', haiku, 1, 1, 0, 100, false],
    ]);
    expect(summary.buckets.map(({ costAvailableCount }) => costAvailableCount)).toEqual([1, 12, 1, 100, 1]);
    expect(summary.totalCapMicrousd).toBe(cycleTotal(testBudget, Date.now()));
  });

  it('gives each caller the speed of its own text calls over seven days, whatever the filters', async () => {
    for (const [index, duration] of [900, 100, 300, 200].entries()) await seed({ duration, started: today + index });
    await seed({ duration: 60_000, state: 'failed', reason: 'MODEL_TIMEOUT' });
    await seed({ duration: 5, model: bge });
    await seed({ duration: 90_000, started: today - 7 * DAY });
    await seed({ app: 'private-jobs', duration: 7_200_000, batch: true, calls: 50 });

    const { speeds } = await harness.owner.getUsage({ days: 1, app: 'mailsort' });
    expect(speeds.map((row) => row.app)).toEqual(['private-jobs', 'todofy']);
    expect(speeds[0]).toMatchObject({ requestCount: 50, batchCount: 50 });
    expect(speeds[0]?.medianMs).toBeUndefined();
    expect(speeds[1]).toMatchObject({ requestCount: 6, failureCount: 1, batchCount: 0, medianMs: 200, slowMs: 900 });
    expect(speeds[1]?.lastStartTime).toEqual(at(today + 3));
  });

  it('answers one opened chart: its costliest API requests, why calls failed and the speed per day', async () => {
    for (let index = 1; index <= 9; index += 1) await seed({ cost: index * 10, duration: index * 100 });
    const dear = await seed({ cost: 70_000, started: today - DAY, duration: 4000 });
    await seed({ cost: 99_000, billing: 'subscription' });
    await seed({ app: 'mailsort', cost: 80_000 });
    await seed({ state: 'failed', reason: 'MODEL_BUSY' });
    await seed({ state: 'failed', reason: 'MODEL_BUSY' });
    await seed({ state: 'interrupted' });

    const detail = await harness.owner.getUsageDetail({
      app: 'todofy',
      fromTime: at(today - 2 * DAY),
      toTime: at(today + DAY),
    });
    expect(detail.costliest).toHaveLength(8);
    expect(detail.costliest[0]).toMatchObject({ app: 'todofy', provider: 'anthropic', callCount: 1 });
    expect(detail.costliest[0]?.generation).toMatchObject({ name: `requests/${dear}`, output: '' });
    expect(detail.costliest.map((row) => row.generation?.usage?.estimatedCostMicrousd)).toEqual([
      70_000, 90, 80, 70, 60, 50, 40, 30,
    ]);
    expect(detail.failures.map((row) => [row.reason, row.failureCount])).toEqual([
      ['MODEL_BUSY', 2],
      ['INTERRUPTED', 1],
    ]);
    expect(detail.speeds.map((row) => [row.time, row.requestCount, row.failureCount, row.medianMs])).toEqual([
      [at(today - DAY), 1, 0, 4000],
      [at(today), 13, 3, 500],
    ]);
    expect(detail.buckets).toEqual([]);
  });

  it('adds up what the calls were for, the costliest first', async () => {
    await seed({ cost: 30, feature: 'todofy.mail-summary' });
    await seed({ cost: 40, feature: 'todofy.mail-summary' });
    await seed({ feature: 'todofy.mail-summary', state: 'failed', reason: 'MODEL_BUSY' });
    await seed({ cost: 50, feature: 'todofy.daily-picks' });
    await seed({ cost: 9000, feature: 'todofy.daily-picks', billing: 'subscription' });
    await seed({ cost: 5 });
    const { features } = await harness.owner.getUsageDetail({ app: 'todofy' });
    expect(features.map((row) => [row.feature, row.requestCount, row.failureCount, row.estimatedCostMicrousd])).toEqual(
      [
        ['todofy.mail-summary', 3, 1, 70],
        ['todofy.daily-picks', 2, 0, 50],
        ['', 1, 0, 5],
      ],
    );
  });

  it('records what a caller says a call is for, and refuses a name of another shape', async () => {
    const client = harness.forCaller('todofy');
    const request = { model: haiku, input: 'Synthetic' };
    const { name } = present(await client.generate({ ...request, feature: 'todofy.mail-summary' }));
    expect(present(await harness.owner.getRequest({ name })).feature).toBe('todofy.mail-summary');
    for (const feature of ['Todofy.mail', 'todofy', 'todofy.a b', `todofy.${'a'.repeat(58)}`])
      await expect(client.generate({ ...request, feature })).rejects.toMatchObject({
        status: { reason: 'INVALID_PARAMETER' },
      });
    const { features } = await harness.owner.getUsageDetail({ app: 'todofy' });
    expect(features.map((row) => [row.feature, row.requestCount])).toEqual([['todofy.mail-summary', 1]]);
  });

  it('splits a single day by hour and refuses a range it would have to scan too far', async () => {
    await seed({ cost: 10, started: today - DAY });
    await seed({ cost: 20, started: today - DAY + 5 * 3_600_000, app: 'mailsort' });
    await seed({ cost: 30 });
    const day = await harness.owner.getUsageDetail({ fromTime: at(today - DAY), toTime: at(today) });
    expect(day.buckets.map((row) => [row.time, row.app, row.estimatedCostMicrousd])).toEqual([
      [at(today - DAY), 'todofy', 10],
      [at(today - DAY + 5 * 3_600_000), 'mailsort', 20],
    ]);
    for (const [from, to] of [
      [today - 32 * DAY, today],
      [today, today],
    ] as const)
      await expect(harness.owner.getUsageDetail({ fromTime: at(from), toTime: at(to) })).rejects.toMatchObject({
        status: { reason: 'INVALID_RANGE' },
      });
    expect((await harness.owner.getUsageDetail({})).costliest).toHaveLength(3);
  });

  it('adds the calls up by the days of the reader', async () => {
    const zone = 'Asia/Tokyo';
    const midnight = Math.floor((Date.now() + 9 * 3_600_000) / DAY) * DAY - 9 * 3_600_000;
    await seed({ app: 'mailsort', started: midnight - 1 });
    await seed({ started: midnight });
    const { buckets } = await harness.owner.getUsage({ days: 2, timeZone: zone });
    expect(buckets.map((row) => [row.app, row.time])).toEqual([
      ['mailsort', at(midnight - DAY)],
      ['todofy', at(midnight)],
    ]);
  });

  it('lists every call that ended without a result under one filter', async () => {
    for (const state of ['succeeded', 'failed', 'cancelled', 'interrupted']) await seed({ state });
    const { requests } = await harness.owner.listRequests({ state: 'unsuccessful' });
    expect(requests.map((row) => row.state).sort()).toEqual(['cancelled', 'failed', 'interrupted']);
  });

  it('writes the number of calls into a private caller’s hourly row', async () => {
    const client = harness.forCaller('private-app');
    // The first calls of an isolate are rows of their own; the ones after them share their hour's row.
    for (let index = 0; index < 60; index += 1)
      expect(
        present(
          await client.generate({
            model: 'openai/gpt-6-luna',
            input: 'Synthetic',
            maxOutputTokens: 128,
            feature: index % 2 ? 'private-app.odd' : 'private-app.even',
          }),
        ).error,
      ).toBeUndefined();
    const { buckets } = await harness.owner.getUsage({ days: 1 });
    const counted = buckets.reduce((sum, row) => sum + row.requestCount, 0);
    const rows = present(await harness.db.prepare('SELECT count(*) AS n FROM requests').first<number>('n'));
    expect(rows).toBeLessThan(counted);
    // A row not written back yet holds at most one unwritten group.
    expect(counted).toBeGreaterThanOrEqual(40);
    expect(counted).toBeLessThanOrEqual(60);
    expect(buckets.some((row) => row.countPartial)).toBe(false);
    // Two things asked in one hour keep a row each.
    const { features } = await harness.owner.getUsageDetail({ app: 'private-app' });
    expect(features.map((row) => row.feature).sort()).toEqual(['private-app.even', 'private-app.odd']);
  });

  it('keeps the reasons of a private caller’s failures of one hour apart', async () => {
    const client = harness.forCaller('private-app');
    const ask = async () =>
      (await client.generate({ model: 'openai/gpt-6-luna', input: 'Synthetic', maxOutputTokens: 128 })).error?.reason;
    // The first calls of an isolate are rows of their own; the ones after them share their hour's rows.
    for (let index = 0; index < 8; index += 1) await ask();
    const answered: Record<string, number> = {};
    for (let index = 0; index < 40; index += 1) {
      harness.openaiReplies.push(
        index % 2
          ? { status: 429, body: { error: { code: 'rate_limit_exceeded' } } }
          : { status: 400, body: { error: { code: 'content_filter' } } },
      );
      const reason = present(await ask());
      answered[reason] = (answered[reason] ?? 0) + 1;
      harness.openaiReplies.splice(0);
    }
    expect(answered).toEqual({ MODEL_REFUSED: 20, MODEL_RATE_LIMIT: 20 });
    const { failures } = await harness.owner.getUsageDetail({ app: 'private-app' });
    expect(Object.fromEntries(failures.map((row) => [row.reason, row.failureCount]))).toEqual(answered);
    const { requests } = await harness.owner.listRequests({ state: 'unsuccessful' });
    expect(requests.map((row) => [row.generation?.error?.reason, row.callCount]).sort()).toEqual([
      ['MODEL_RATE_LIMIT', 20],
      ['MODEL_REFUSED', 20],
    ]);
  });

  it('says how many calls a batch from before the count holds, and nothing of such an hour', async () => {
    const batch = await seed({ app: 'private-jobs', batch: true, cost: 5000 });
    await harness.db
      .prepare('INSERT INTO batches (id,app,provider_batch,entry_count,created_ms) VALUES (?,?,?,?,?)')
      .bind(batch, 'private-jobs', 'msgbatch_synthetic', 100, today)
      .run();
    await seed({ id: `private-rollup-${String(today)}-old-succeeded`, app: 'private-app', cost: 4000 });
    const { buckets } = await harness.owner.getUsage({ days: 1 });
    expect(buckets.map((row) => [row.app, row.requestCount, row.countPartial]).sort()).toEqual([
      ['private-app', 1, true],
      ['private-jobs', 100, false],
    ]);
    const { costliest } = await harness.owner.getUsageDetail({});
    expect(costliest.map((row) => [row.app, row.callCount])).toEqual([
      ['private-jobs', 100],
      ['private-app', 0],
    ]);
    const { requests } = await harness.owner.listRequests({});
    expect(requests.map((row) => [row.app, row.callCount]).sort()).toEqual([
      ['private-app', 0],
      ['private-jobs', 100],
    ]);
    expect((await harness.owner.getRequest({ name: `requests/${batch}` })).callCount).toBe(100);
  });
});
