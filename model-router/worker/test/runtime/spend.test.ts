import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  startHarness,
  machineToken,
  origin,
  generatePath,
  sol,
  api,
  gemini,
  bge,
  seedCost,
  testBudget,
} from './harness.ts';
import { millis } from '../../src/store.ts';
import { batchReservationMicrousd } from '../../src/providers/pricing.ts';
import { parseStatus } from '@ziyixi/proto/rpc-status';
import { SPEND_PROVIDERS, budgetCallers, budgetCycle, callerBudget, providerStop } from '../../src/budget.ts';

describe('Spend limits and caller policies on the Router', () => {
  let harness: Awaited<ReturnType<typeof startHarness>>;
  beforeAll(async () => {
    harness = await startHarness();
  });
  afterAll(async () => {
    await harness.dispose();
  });
  beforeEach(async () => {
    await harness.db.prepare('DELETE FROM requests').run();
    const objects = await harness.bucket.list();
    if (objects.objects.length) await harness.bucket.delete(objects.objects.map((object) => object.key));
    harness.calls.length = 0;
    harness.geminiOutputs.length = 0;
    harness.executorOutputs.length = 0;
    harness.openaiOutputs.length = 0;
    harness.openaiReplies.length = 0;
  });

  it('returns the budgets of the cycle across usage filters without charging the previous one', async () => {
    const started = Date.now();
    const { startMs, endMs } = budgetCycle(testBudget, started);
    await seedCost(harness, 700000, { started: startMs - 1 });
    await seedCost(harness, 240000, { started });
    const summary = await harness.owner.getUsage({ days: 1, model: gemini, app: 'newsletter' });
    expect(summary.buckets).toEqual([]);
    expect([millis(summary.cycleStartTime), millis(summary.cycleEndTime)]).toEqual([startMs, endMs]);
    expect(summary.providerBudgets.map((row) => row.key)).toEqual(SPEND_PROVIDERS);
    expect(summary.callerBudgets.map((row) => row.key)).toEqual(budgetCallers(testBudget));
    for (const provider of SPEND_PROVIDERS) {
      expect(summary.providerBudgets.find((row) => row.key === provider)).toMatchObject({
        capMicrousd: providerStop(testBudget, provider, started),
        estimatedCostMicrousd: provider === 'openai' ? 240000 : 0,
      });
    }
    for (const app of budgetCallers(testBudget)) {
      expect(summary.callerBudgets.find((row) => row.key === app)).toMatchObject({
        capMicrousd: callerBudget(testBudget, app, started).capMicrousd,
        estimatedCostMicrousd: app === 'console' ? 240000 : 0,
      });
    }
    expect(harness.calls).toHaveLength(0);
  });

  it('counts what D1 does not hold by the hour it was booked in, and all of a month an earlier release kept as one', async () => {
    const isolated = await startHarness();
    try {
      const { startMs, endMs } = budgetCycle(testBudget, Date.now());
      const key = (at: number, length = 13) => `openai_unrecorded:${new Date(at).toISOString().slice(0, length)}`;
      await isolated.hook('keep', {
        [key(startMs - 1)]: 1,
        [key(startMs)]: 20,
        [key(endMs - 1)]: 300,
        [key(endMs)]: 4000,
        [key(startMs, 7)]: 50_000,
        [key(endMs, 7)]: 600_000,
      });
      const { providerBudgets } = await isolated.owner.getUsage({ days: 1 });
      expect(providerBudgets.find((row) => row.key === 'openai')?.estimatedCostMicrousd).toBe(650_320);
    } finally {
      await isolated.dispose();
    }
  });

  it('stops new API calls at the estimated limit before registering or calling a provider', async () => {
    const half = Math.ceil(providerStop(testBudget, 'openai', Date.now()) / 2);
    await seedCost(harness, half);
    await seedCost(harness, half, { model: 'openai/gpt-6-luna', state: 'failed', legacy: true });
    const bodiesBefore = (await harness.bucket.list()).objects.length;
    await expect(harness.models.generate({ model: api, input: 'Synthetic limit refusal' })).rejects.toMatchObject({
      status: { status: 'RESOURCE_EXHAUSTED', reason: 'MODEL_SPEND_LIMIT' },
    });
    expect(harness.calls).toHaveLength(0);
    expect(await harness.db.prepare('SELECT count(*) AS n FROM requests').first('n')).toBe(2);
    expect((await harness.bucket.list()).objects).toHaveLength(bodiesBefore);
  });

  it('allows a call just below the estimated limit and stops the next call after its cost is recorded', async () => {
    // Earlier failed calls in the shared harness counted their reserved amounts, so this one starts from an empty cycle;
    // another caller's spend keeps the console's own cap (testBudget) out of the way.
    const isolated = await startHarness();
    try {
      await seedCost(isolated, providerStop(testBudget, 'openai', Date.now()) - 1, { app: 'newsletter' });
      expect(
        (await isolated.models.generate({ model: api, input: 'Synthetic below-limit request' })).error,
      ).toBeUndefined();
      await expect(
        isolated.models.generate({ model: api, input: 'Synthetic after-limit request' }),
      ).rejects.toMatchObject({ status: { reason: 'MODEL_SPEND_LIMIT' } });
      expect(isolated.calls).toHaveLength(1);
      expect(await isolated.db.prepare('SELECT count(*) AS n FROM requests').first('n')).toBe(2);
    } finally {
      await isolated.dispose();
    }
  });

  it('counts a call without an estimate at its reserved amount', async () => {
    const isolated = await startHarness();
    try {
      await seedCost(isolated, providerStop(testBudget, 'openai', Date.now()) - 200_000, { app: 'newsletter' });
      // A snapshot without a price leaves the estimate unknown.
      isolated.openaiReplies.push({
        body: {
          model: 'gpt-6.1-sol-synthetic-snapshot',
          status: 'completed',
          output: [{ type: 'message', role: 'assistant', content: [{ type: 'output_text', text: 'Synthetic' }] }],
          usage: { input_tokens: 10, output_tokens: 5, total_tokens: 15 },
        },
      });
      const unpriced = await isolated.models.generate({ model: api, input: 'Synthetic unpriced request' });
      expect(unpriced.usage?.estimatedCostMicrousd).toBeUndefined();
      // Its default 16384 output tokens at the reservation rate pass the remaining $0.20.
      await expect(
        isolated.models.generate({ model: api, input: 'Synthetic request after the unpriced one' }),
      ).rejects.toMatchObject({ status: { reason: 'MODEL_SPEND_LIMIT' } });
    } finally {
      await isolated.dispose();
    }
  });

  it("counts a call without an estimate at its reserved amount against its caller's cap", async () => {
    const isolated = await startHarness();
    try {
      // The console's cap is $2; the provider's stop is far away.
      await seedCost(isolated, callerBudget(testBudget, 'console', Date.now()).capMicrousd - 200_000);
      isolated.openaiReplies.push({
        body: {
          model: 'gpt-6.1-sol-synthetic-snapshot',
          status: 'completed',
          output: [{ type: 'message', role: 'assistant', content: [{ type: 'output_text', text: 'Synthetic' }] }],
          usage: { input_tokens: 10, output_tokens: 5, total_tokens: 15 },
        },
      });
      const unpriced = await isolated.models.generate({ model: api, input: 'Synthetic unpriced console request' });
      expect(unpriced.usage?.estimatedCostMicrousd).toBeUndefined();
      const summary = await isolated.owner.getUsage({ days: 1 });
      expect(summary.callerBudgets.find((row) => row.key === 'console')?.estimatedCostMicrousd).toBeGreaterThanOrEqual(
        callerBudget(testBudget, 'console', Date.now()).capMicrousd,
      );
      await expect(
        isolated.models.generate({ model: api, input: 'Synthetic console request after the unpriced one' }),
      ).rejects.toMatchObject({ status: { reason: 'CALLER_SPEND_LIMIT' } });
      expect(isolated.calls).toHaveLength(1);
    } finally {
      await isolated.dispose();
    }
  });

  it('counts only the current cycle and the OpenAI API model prefix', async () => {
    const { startMs: start, endMs: next } = budgetCycle(testBudget, Date.now());
    const stop = providerStop(testBudget, 'openai', Date.now());
    await seedCost(harness, stop, { started: start - 1 });
    await seedCost(harness, stop, { started: next });
    await seedCost(harness, stop, { model: sol, started: start });
    await seedCost(harness, stop - 1_000_000, { started: start, app: 'newsletter' });
    expect(
      (await harness.models.generate({ model: api, input: 'Synthetic current-cycle request' })).error,
    ).toBeUndefined();
    expect(harness.calls).toHaveLength(1);
  });

  it('leaves Codex and Claude on their existing paths when the OpenAI API estimate is at the limit', async () => {
    await seedCost(harness, providerStop(testBudget, 'openai', Date.now()), { app: 'newsletter' });
    expect(
      (await harness.models.generate({ model: sol, input: 'Synthetic Codex request at API limit' })).error,
    ).toBeUndefined();
    const claude = await harness.models.generate({
      model: 'claude-opus-5-5',
      input: 'Synthetic Claude request at API limit',
    });
    // This harness has no Claude key; its usual configuration error still registers the invocation.
    expect(claude.error?.reason).toBe('MODEL_NOT_CONFIGURED');
    expect((await harness.owner.getRequest({ name: claude.name })).provider).toBe('anthropic');
    expect(await harness.db.prepare('SELECT count(*) AS n FROM requests').first('n')).toBe(3);
    expect(harness.calls.map((call) => call.path)).toEqual(['/api/codex/v1/model/generations:generate']);
  });

  it('limits each caller to its own models and keeps the slowest efforts and largest outputs for the console', async () => {
    const todofy = harness.forCaller('todofy');
    const listed = (await todofy.listModels({})).models;
    expect(listed.map((model) => model.id)).not.toContain('openai/gpt-6-astra');
    expect(listed.map((model) => model.id)).not.toContain(bge);
    expect(listed.flatMap((model) => model.efforts)).not.toContain('xhigh');
    expect(listed.flatMap((model) => model.efforts)).not.toContain('max');
    expect((await harness.newsletter.listModels({})).models.map((model) => model.id)).toEqual([
      'gpt-6.2-sol',
      sol,
      'claude-opus-5-5',
      'claude-sonnet-5-5',
      'claude-haiku-5-5',
    ]);
    expect((await harness.models.listModels({})).models.find((model) => model.id === sol)?.efforts).toContain('max');
    for (const refused of [
      () => todofy.generate({ model: 'openai/gpt-6-astra', input: 'Synthetic' }),
      () => todofy.generate({ model: sol, input: 'Synthetic', effort: 'xhigh' }),
      () => harness.forCaller('mailsort').generate({ model: gemini, input: 'Synthetic', maxOutputTokens: 32_001 }),
      () => harness.newsletter.generate({ model: sol, input: 'Synthetic', effort: 'max' }),
      () =>
        harness.newsletter.createConversation({
          name: `conversations/${crypto.randomUUID()}`,
          model: 'claude-sonnet-5-5',
          effort: 'max',
        }),
    ])
      await expect(refused()).rejects.toMatchObject({
        status: { status: 'PERMISSION_DENIED', reason: 'MODEL_NOT_ALLOWED' },
      });
    expect(harness.calls).toHaveLength(0);
    expect(await harness.db.prepare('SELECT count(*) AS n FROM requests').first('n')).toBe(0);
    expect(
      (await harness.forCaller('mailsort').generate({ model: gemini, input: 'Synthetic', maxOutputTokens: 32_000 }))
        .error,
    ).toBeUndefined();
    expect((await harness.models.generate({ model: sol, input: 'Synthetic', effort: 'max' })).error).toBeUndefined();
  });

  it('limits the automation caller to Haiku and Luna, records usage and keeps both features out of body storage', async () => {
    const flows = harness.forCaller('flows');
    const haiku = 'claude-haiku-5-5';
    const luna = 'openai/gpt-6-luna';
    const { models } = await flows.listModels({});
    expect(models.map((item) => item.id).sort()).toEqual([haiku, luna]);
    expect(models.find((item) => item.id === luna)?.efforts).toContain('none');
    const input = 'Synthetic text from the owner’s apps';
    for (const refused of [{ model: api }, { model: gemini }, { model: luna, effort: 'xhigh' }]) {
      await expect(flows.generate({ ...refused, input })).rejects.toMatchObject({
        status: { reason: 'MODEL_NOT_ALLOWED' },
      });
    }
    expect(harness.calls).toHaveLength(0);
    for (const [feature, output] of [
      ['flows.paper-summary', '{"text":"合成材料。方法未说明。结果未说明。"}'],
      ['flows.worth-a-look', '{"decision":"unknown","reason":"合成页面缺少日期。"}'],
    ] as const) {
      harness.openaiOutputs.push(output);
      const answer = await flows.generate({ model: luna, feature, input, effort: 'none' });
      expect(answer.error).toBeUndefined();
      expect(answer.output).toBe(output);
      expect(answer.usage?.estimatedCostMicrousd).toBeGreaterThan(0);
      const record = await harness.owner.getRequest({ name: answer.name });
      expect(record).toMatchObject({ app: 'flows', feature, contentAvailable: false });
      expect(record.contentExpireTime).toBeUndefined();
    }
    expect((await harness.bucket.list()).objects).toHaveLength(0);
    const count = harness.calls.length;
    await seedCost(harness, callerBudget(testBudget, 'flows', Date.now()).capMicrousd, { app: 'flows', model: luna });
    await expect(flows.generate({ model: luna, input })).rejects.toMatchObject({
      status: { reason: 'CALLER_SPEND_LIMIT' },
    });
    expect(harness.calls).toHaveLength(count);
  });

  it('keeps no request or answer body for Mailsort and keeps them for Todofy', async () => {
    const mail = await harness.forCaller('mailsort').generate({ model: gemini, input: 'Synthetic masked mail' });
    const masked = await harness.owner.getRequest({ name: mail.name });
    expect(masked).toMatchObject({ app: 'mailsort', contentAvailable: false });
    // Nothing was kept, so there is no time at which it goes.
    expect(masked.contentExpireTime).toBeUndefined();
    expect((await harness.bucket.list()).objects).toHaveLength(0);
    const task = await harness.forCaller('todofy').generate({ model: gemini, input: 'Synthetic task text' });
    const kept = await harness.owner.getRequest({ name: task.name });
    expect(kept).toMatchObject({ app: 'todofy', contentAvailable: true });
    expect(kept.contentExpireTime).toBeDefined();
    expect((await harness.bucket.list()).objects).toHaveLength(1);
  });

  it("asks with a page of a book and keeps nothing of it, and of another caller's picture only the kind", async () => {
    const pictures = [{ mimeType: 'image/jpeg', dataBase64: '/9j/AAAA' }];
    const asked = { model: api, input: 'Synthetic question', pictures };
    const luna = { ...asked, model: 'openai/gpt-6-luna', feature: 'books.read-page' };
    const page = await harness.forCaller('books').generate(luna);
    expect(page.error).toBeUndefined();
    expect(await harness.owner.getRequest({ name: page.name })).toMatchObject({
      app: 'books',
      feature: 'books.read-page',
      contentAvailable: false,
    });
    expect((await harness.bucket.list()).objects).toHaveLength(0);
    const task = await harness.forCaller('todofy').generate(asked);
    expect((await harness.owner.getRequest({ name: task.name })).request).toMatchObject({
      input: 'Synthetic question',
      pictures: [{ mimeType: 'image/jpeg', dataBase64: '' }],
    });
    const sent = harness.calls.map((call) => JSON.stringify(call.body));
    expect(sent.filter((body) => body.includes('data:image/jpeg;base64,/9j/AAAA'))).toHaveLength(2);
  });

  it('raises the spend and key signals from the request ledger', async () => {
    const haiku = 'claude-haiku-5-5';
    const started = Date.now() - 10_000;
    const cycle = budgetCycle(testBudget, started);
    const jobsCap = callerBudget(testBudget, 'private-jobs', started).capMicrousd;
    const consoleCap = callerBudget(testBudget, 'console', started).capMicrousd;
    const anthropicStop = providerStop(testBudget, 'anthropic', started);
    const openaiStop = providerStop(testBudget, 'openai', started);
    // Keep Anthropic between 80% and 100% of its active stop (putting todofy at its cap), and put private-jobs and
    // console at their caps while reaching OpenAI's active stop. The console's own cap is not reported.
    const anthropic = Math.floor(anthropicStop * 0.85);
    const consoleOpenAI = Math.max(consoleCap, openaiStop - jobsCap);
    const openai = jobsCap + consoleOpenAI;
    expect(anthropic).toBeGreaterThanOrEqual(0.8 * anthropicStop);
    expect(anthropic).toBeLessThan(anthropicStop);
    expect(anthropic).toBeGreaterThanOrEqual(callerBudget(testBudget, 'todofy', started).capMicrousd);
    await seedCost(harness, anthropic, { model: 'claude-sonnet-5-5', app: 'todofy', started });
    await seedCost(harness, jobsCap, { model: 'openai/gpt-6-luna', app: 'private-jobs', started });
    await seedCost(harness, consoleOpenAI, { model: api, app: 'console', started });
    // A Gemini key refused once before a success is no longer refused; the Claude key's three refusals stand.
    await seedCost(harness, 0, { model: gemini, state: 'failed', reason: 'MODEL_AUTH', started: started + 1 });
    await seedCost(harness, 0, { model: gemini, started: started + 2 });
    for (const offset of [3, 4, 5])
      await seedCost(harness, 0, { model: haiku, state: 'failed', reason: 'MODEL_AUTH', started: started + offset });
    const ops = await harness.mf.getWorker('router-ops-probe');
    type Status = {
      counters: Record<string, number>;
      signals: { code: string; metrics: Record<string, number> }[];
    };
    const status = (await (await ops.fetch(origin)).json()) as Status;
    const roundUsd = (microusd: number) => Math.round(microusd / 10_000) / 100;
    const used = (app: string, spent: number) =>
      Math.floor((spent / callerBudget(testBudget, app, started).capMicrousd) * 100);
    expect(status.counters).toMatchObject({
      anthropic_estimated_cycle_usd: roundUsd(anthropic),
      openai_estimated_cycle_usd: roundUsd(openai),
      gemini_estimated_cycle_usd: 0,
      budget_cycle_days: (cycle.endMs - cycle.startMs) / 86_400_000,
    });
    // Rounded to a hundredth of a day; the status is read moments after `started`.
    const left = (cycle.endMs - started) / 86_400_000;
    expect(Math.abs((status.counters.budget_cycle_days_left ?? 0) - left)).toBeLessThan(0.02);
    expect(status.signals).toEqual(
      expect.arrayContaining([
        {
          code: 'anthropic_spend_80',
          metrics: { percent: Math.floor((anthropic / anthropicStop) * 100) },
        },
        { code: 'api_spend_limit', metrics: { openai_estimated_cycle_usd: roundUsd(openai) } },
        {
          code: 'caller_spend_limit',
          metrics: {
            count: 2,
            caller_todofy: used('todofy', anthropic),
            caller_private_jobs: used('private-jobs', jobsCap),
          },
        },
        { code: 'provider_auth_failed', metrics: { anthropic_auth_failures: 3 } },
      ]),
    );
    expect(status.signals.map((signal) => signal.code)).not.toContain('machine_credential_short');
    await seedCost(harness, 0, { model: haiku, started: started + 6 });
    const cleared = (await (await ops.fetch(origin)).json()) as Status;
    expect(cleared.signals.map((signal) => signal.code)).not.toContain('provider_auth_failed');
  });
});

it('accepts the optional previous Newsletter token and flags a short one', async () => {
  const previous = 'synthetic-short-previous';
  const harness = await startHarness({ previousToken: previous });
  try {
    const list = (token: string) =>
      harness.mf.dispatchFetch(origin + '/api/model/v1/models', { headers: { authorization: `Bearer ${token}` } });
    expect((await list(machineToken)).status).toBe(200);
    expect((await list(previous)).status).toBe(200);
    expect((await list('synthetic-other-token')).status).toBe(401);
    const ops = await harness.mf.getWorker('router-ops-probe');
    const status = (await (await ops.fetch(origin)).json()) as { signals: { code: string }[] };
    expect(status.signals).toContainEqual({ code: 'machine_credential_short', metrics: {} });
  } finally {
    await harness.dispose();
  }
});

describe('Private calls at the same time', () => {
  it('give their in-flight slots back when their caller stopped waiting, once their time is over', async () => {
    const harness = await startHarness();
    try {
      const call = (headers?: Record<string, string>) =>
        harness.caller(
          'private-jobs',
          generatePath,
          { model: 'openai/gpt-6-luna', input: 'Synthetic private call', max_output_tokens: 128, timeout_ms: 2_000 },
          headers,
        );
      const limit = callerBudget(testBudget, 'private-jobs', Date.now()).inflight;
      const release = harness.holdOpenAI();
      const left = Array.from({ length: limit }, () => call({ 'x-synthetic-cut': '1' }));
      await vi.waitFor(() => {
        expect(harness.calls).toHaveLength(limit);
      }, 5_000);
      harness.cutCallers();
      for (const response of await Promise.all(left)) expect(response.status).toBe(499);
      release();
      await vi.waitFor(async () => {
        expect((await call()).status).toBe(200);
      }, 10_000);
    } finally {
      await harness.dispose();
    }
  }, 30_000);

  it('refuses a cold start when the ledger cannot be read', async () => {
    const h = await startHarness();
    try {
      await h.db.prepare('DROP TABLE requests').run();
      const answer = await h.caller('private-app', generatePath, {
        model: api,
        input: 'Synthetic query',
        max_output_tokens: 128,
      });
      expect(parseStatus(answer.status, await answer.json())?.reason).toBe('MODEL_STORAGE_UNAVAILABLE');
      expect(h.calls).toHaveLength(0);
    } finally {
      await h.dispose();
    }
  });

  it.each(['unrecorded', 'pending', 'concurrent'])('includes a %s charge when reading a cycle total', async (kind) => {
    const h = await startHarness();
    try {
      const app = 'private-app';
      const now = Date.UTC(2027, 0, 15, 12);
      const move = async (ms: number) => {
        const response = await h.mf.dispatchFetch(origin + '/__test/advance-clock', {
          method: 'POST',
          body: JSON.stringify({ ms }),
        });
        expect(response.status).toBe(204);
      };
      await move(now - Date.now());
      const cost = 662;
      const recorded = kind === 'pending' ? 8 : 0;
      const cap = callerBudget(testBudget, app, now).capMicrousd;
      await seedCost(h, cap - (recorded + 1) * cost, { app, started: now });
      const call = () => h.caller(app, generatePath, { model: api, input: 'Synthetic query', max_output_tokens: 128 });
      if (kind === 'concurrent') {
        expect(
          (await h.mf.dispatchFetch(origin + '/__test/spend-during-read', { method: 'POST', body: '{}' })).status,
        ).toBe(204);
      } else {
        if (kind === 'unrecorded')
          await h.db
            .prepare(
              "CREATE TRIGGER reject_call BEFORE INSERT ON requests BEGIN SELECT RAISE(FAIL, 'synthetic refusal'); END",
            )
            .run();
        for (let i = 0; i <= recorded; i++) {
          const response = await call();
          expect(response.status).toBe(200);
          await response.arrayBuffer();
        }
        await move(6 * 60_000);
      }
      const blocked = await call();
      expect(parseStatus(blocked.status, await blocked.json())?.reason).toBe('CALLER_SPEND_LIMIT');
      expect(h.calls).toHaveLength(recorded + 1);
    } finally {
      await h.dispose();
    }
  });

  it('refuse at once a batch that does not fit beside one still being submitted', async () => {
    const harness = await startHarness();
    try {
      const batch = () =>
        harness.caller('private-app', '/api/model/v1/batches', {
          entries: [{ id: 'e-1', request: { model: api, input: 'Synthetic', max_output_tokens: 16_000 } }],
        });
      const most = batchReservationMicrousd(api, 100, 16_000) ?? 0;
      expect(most).toBeGreaterThan(0);
      // Room for one such batch, not for two.
      const cap = callerBudget(testBudget, 'private-app', Date.now()).capMicrousd;
      await seedCost(harness, cap - Math.round(1.5 * most), { app: 'private-app' });
      const release = harness.holdOpenAI();
      const first = batch();
      await vi.waitFor(() => {
        expect(harness.calls).toHaveLength(1);
      }, 5_000);
      // Answered while the first waits for its provider: no request waits for another's.
      const second = await batch();
      expect(second.status).toBe(429);
      expect(parseStatus(second.status, await second.json())?.reason).toBe('CALLER_SPEND_LIMIT');
      release();
      expect((await first).status).toBe(200);
      expect((await batch()).status).toBe(429);
      expect(harness.openaiBatch.created).toBe(1);
    } finally {
      await harness.dispose();
    }
  }, 30_000);

  it('stop counting a reservation once another isolate settled its batch', async () => {
    const harness = await startHarness();
    try {
      const batch = () =>
        harness.caller('private-app', '/api/model/v1/batches', {
          entries: [{ id: 'e-1', request: { model: api, input: 'Synthetic', max_output_tokens: 16_000 } }],
        });
      const most = batchReservationMicrousd(api, 100, 16_000) ?? 0;
      const cap = callerBudget(testBudget, 'private-app', Date.now()).capMicrousd;
      await seedCost(harness, cap - Math.round(1.5 * most), { app: 'private-app' });
      const first = await batch();
      expect(first.status).toBe(200);
      const { name } = await first.json<{ name: string }>();
      // The settlement as another isolate leaves it: only the row in D1 says the batch cost nothing.
      await harness.db
        .prepare(
          "UPDATE requests SET state = 'succeeded', generation_json = json_set(generation_json,'$.generation.usage.estimated_cost_microusd',0) WHERE id = ?",
        )
        .bind(name.slice('batches/'.length))
        .run();
      expect((await batch()).status).toBe(429);
      const later = await harness.mf.dispatchFetch(`${origin}/__test/advance-clock`, {
        method: 'POST',
        body: JSON.stringify({ ms: 6 * 60_000 }),
      });
      expect(later.status).toBe(204);
      expect((await batch()).status).toBe(200);
      // The new reservation counts again, from D1 and from this isolate alike.
      expect((await batch()).status).toBe(429);
    } finally {
      await harness.dispose();
    }
  }, 30_000);
});

it('writes the last buffered private calls to D1 without a later call', async () => {
  const harness = await startHarness();
  try {
    const client = harness.forCaller('private-app');
    // An isolate's first eight calls are rows of their own; the others wait in memory for their hourly row.
    for (let i = 0; i < 9; i += 1) {
      const answer = await client.generate({ model: api, input: `Synthetic call ${i}`, maxOutputTokens: 128 });
      expect(answer.error).toBeUndefined();
    }
    harness.openaiReplies.push({ status: 400, body: { error: { code: 'invalid_request' } } });
    expect(
      (await client.generate({ model: api, input: 'Synthetic refused call', maxOutputTokens: 128 })).error,
    ).toBeDefined();
    const rows = async () =>
      (
        await harness.db
          .prepare(
            "SELECT state, count(*) AS calls, sum(json_extract(generation_json,'$.generation.usage.estimated_cost_microusd')) AS cost FROM requests GROUP BY state ORDER BY state",
          )
          .all()
      ).results;
    expect(await rows()).toEqual([{ state: 'succeeded', calls: 8, cost: 8 * 662 }]);
    await vi.waitFor(async () => {
      expect(await rows()).toEqual([
        { state: 'failed', calls: 1, cost: 0 },
        { state: 'succeeded', calls: 9, cost: 9 * 662 },
      ]);
    }, 20_000);
  } finally {
    await harness.dispose();
  }
}, 40_000);
