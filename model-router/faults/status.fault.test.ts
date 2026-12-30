/** The Router's own Ops signals: spend, budget premises, refused settings, stuck calls and credentials. */
import {
  eventually,
  expect,
  expectCall,
  fail,
  onCall,
  replyHttp,
  serviceTest,
  untilUtc,
  type Action,
  type RunningService,
  type ServiceTestContext,
} from '@ziyixi/service-test';
import { reported, status } from '@ziyixi/service-test/status';
import { ModelService } from '@ziyixi/proto/modelrouter/inference/v1/inference_pb';
import { ask, claude } from './providers.ts';

/** When the synthetic budgets' cycles start. */
const CYCLE = { day: 23, time: '16:00', utc_offset: '-08:00' };
const MINUTE = 60_000;
const HOUR = 60 * MINUTE;
const DAY = 24 * HOUR;
const TIME = expect.any(Number) as number;
const ANTHROPIC = 'https://api.anthropic.com';
/** Slightly past model-router/worker/src/settings.ts SETTINGS_TTL_MS (30 s). */
const SETTINGS_REFRESH_MS = 31_000;

/** A valid Claude Haiku response whose real pricing produces an exact synthetic cost (200k in = $0.10 + out * $2.50/M). */
function claudeCosting(outputTokens: number): Action {
  return replyHttp(
    200,
    JSON.stringify({
      id: 'msg_synthetic',
      type: 'message',
      role: 'assistant',
      model: claude.model,
      content: [{ type: 'text', text: 'fine' }],
      stop_reason: 'end_turn',
      stop_sequence: null,
      usage: {
        input_tokens: 200_000,
        output_tokens: outputTokens,
        cache_creation_input_tokens: 0,
        cache_read_input_tokens: 0,
      },
    }),
    { 'content-type': 'application/json; charset=utf-8' },
  );
}

/** Pushes a budget JSON row into D1 settings, as the Settings workflow does. */
async function pushBudget(service: RunningService, body: unknown, revisionDigit: string): Promise<void> {
  const json = typeof body === 'string' ? body : JSON.stringify(body);
  await service.sql(
    'DB',
    "UPDATE settings SET body = ?, revision = ?, updated_ms = ? WHERE name = 'budget'",
    json,
    revisionDigit.repeat(40),
    Date.UTC(2026, 11, 24, 12, 0, 0),
  );
}

serviceTest('reports machine_credential_short for a short Newsletter token, until rotated', async ({ start }) => {
  const service = await start({ env: { MODEL_ROUTER_NEWSLETTER_TOKEN: 'too-short' } });
  expect(await reported(service)).toContain('machine_credential_short');
  await service.restart({
    env: {
      MODEL_ROUTER_NEWSLETTER_TOKEN: 'synthetic-newsletter-model-token',
      MODEL_ROUTER_NEWSLETTER_TOKEN_PREVIOUS: 'short',
    },
  });
  expect(await reported(service)).toContain('machine_credential_short');
  await service.restart({
    env: {
      MODEL_ROUTER_NEWSLETTER_TOKEN: 'synthetic-newsletter-model-token',
      MODEL_ROUTER_NEWSLETTER_TOKEN_PREVIOUS: '',
    },
  });
  expect(await reported(service)).not.toContain('machine_credential_short');
});

serviceTest('reports provider_auth_failed after three refused calls, until one succeeds', async (context) => {
  const refused = replyHttp(401, '{"error":{"type":"authentication_error"}}', {
    'content-type': 'application/json',
  });
  expectCall(claude.route(context)).willOnce(refused).willOnce(refused).willOnce(refused).willOnce(claude.fine);
  const service = await context.start();
  expect((await ask(service, claude)).error?.reason).toBe('MODEL_AUTH');
  expect((await ask(service, claude)).error?.reason).toBe('MODEL_AUTH');
  expect(await reported(service)).not.toContain('provider_auth_failed');
  expect((await ask(service, claude)).error?.reason).toBe('MODEL_AUTH');
  expect((await status(service)).signals).toContainEqual(
    expect.objectContaining({ code: 'provider_auth_failed', metrics: { anthropic_auth_failures: 3 } }),
  );
  expect((await ask(service, claude)).output).toBe('fine');
  expect(await reported(service)).not.toContain('provider_auth_failed');
});

serviceTest('reports model_execution_unknown after a call stays unfinished past 15 minutes', async (context) => {
  onCall(claude.route(context)).willByDefault(claude.fine);
  const service = await context.start();
  await service.advanceClock(untilUtc('12:00'));
  expectCall(context.binding('DB'), { sql: /UPDATE requests SET model/ }).willOnce(fail());
  expect((await ask(service, claude)).output).toBe('fine');
  await service.logged(/model_request_finish_unrecorded/u);
  expect(await reported(service)).not.toContain('model_execution_unknown');
  await service.advanceClock(16 * MINUTE);
  expect((await status(service)).signals).toContainEqual(
    expect.objectContaining({
      code: 'model_execution_unknown',
      metrics: expect.objectContaining({ count: 1, provider_anthropic: 1 }),
    }),
  );
  await service.advanceClock(DAY);
  await eventually(async () => {
    expect(await reported(service)).not.toContain('model_execution_unknown');
  });
});

serviceTest(
  'reports setting_refused while keeping the last accepted budget, until a valid one arrives',
  async (context) => {
    onCall(claude.route(context)).willByDefault(claude.fine);
    const service = await context.start();
    const valid = {
      cycle: { ...CYCLE, total_usd: 2 },
      providers: { anthropic: 1, openai: 1, gemini: 1 },
      callers: { console: { cap_usd: 1.5, inflight: 1, per_call_usd: 0.5 } },
    };
    await pushBudget(service, valid, '1');
    expect(await reported(service)).not.toContain('setting_refused');
    await pushBudget(service, '{"total_usd":999}', '2');
    await service.advanceClock(SETTINGS_REFRESH_MS);
    expect((await status(service)).signals).toContainEqual(
      expect.objectContaining({ code: 'setting_refused', metrics: { count: 1 } }),
    );
    expect(await service.call({ entrypoint: 'Ops' }, 'listSettings', {})).toMatchObject({
      settings: [
        {
          name: 'settings/budget',
          active: { revision: '1'.repeat(40) },
          refusal: { version: { revision: '2'.repeat(40) }, reason: 'invalid' },
        },
      ],
    });
    expect((await ask(service, claude)).output).toBe('fine');
    await pushBudget(service, valid, '3');
    await service.advanceClock(SETTINGS_REFRESH_MS);
    expect(await reported(service)).not.toContain('setting_refused');
  },
);

serviceTest(
  'reports budget_premise_broken and caller_spend_limit, and clears when raised or in the next cycle',
  async (context) => {
    // 200k in ($0.10) + 60k out ($0.15) = $0.25 per call.
    onCall(claude.route(context)).willByDefault(claudeCosting(60_000));
    const service = await context.start();
    await service.advanceClock(untilUtc('12:00'));
    await pushBudget(
      service,
      {
        cycle: { ...CYCLE, total_usd: 2 },
        providers: { anthropic: 1, openai: 1, gemini: 1 },
        callers: { 'private-jobs': { cap_usd: 0.5, inflight: 1, per_call_usd: 0.2 } },
      },
      'a',
    );
    const jobs = service.client(ModelService, { binding: { entrypoint: 'Inference', props: { app: 'private-jobs' } } });
    const call = () => jobs.generate({ model: claude.model, input: 'Are you there?', maxOutputTokens: 1000 });
    expect((await call()).output).toBe('fine');
    expect((await status(service)).signals).toContainEqual(
      expect.objectContaining({
        code: 'budget_premise_broken',
        // $0.25 against a bound of $0.20.
        metrics: { calls_over_bound: 1, batches_over_reservation: 0, call_private_jobs: 25, last_failure_ms: TIME },
      }),
    );
    expect(await reported(service)).not.toContain('caller_spend_limit');
    expect((await call()).output).toBe('fine');
    expect((await status(service)).signals).toContainEqual(
      expect.objectContaining({ code: 'caller_spend_limit', metrics: { count: 1, caller_private_jobs: 100 } }),
    );
    await expect(call()).rejects.toMatchObject({ status: { reason: 'CALLER_SPEND_LIMIT' } });
    await pushBudget(
      service,
      {
        cycle: { ...CYCLE, total_usd: 2 },
        providers: { anthropic: 1, openai: 1, gemini: 1 },
        callers: { 'private-jobs': { cap_usd: 0.5, inflight: 1, per_call_usd: 0.3 } },
      },
      'b',
    );
    await service.advanceClock(SETTINGS_REFRESH_MS);
    expect(await reported(service)).not.toContain('budget_premise_broken');
    expect(await reported(service)).toContain('caller_spend_limit');
    await service.advanceClock(32 * DAY);
    expect(await reported(service)).not.toContain('caller_spend_limit');
    expect((await call()).output).toBe('fine');
  },
);

/** Claude's answers to a batch of one entry, submitted and then ended at once with this usage. */
function batchCosting(context: ServiceTestContext, usage: { input_tokens: number; output_tokens: number }): void {
  const path = '/v1/messages/batches';
  const json = { 'content-type': 'application/json' };
  const batch = { id: 'msgbatch_1', type: 'message_batch', request_counts: {} };
  const message = { id: 'msg_1', type: 'message', role: 'assistant', model: claude.model, stop_reason: 'end_turn' };
  const entry = {
    custom_id: 'one',
    result: { type: 'succeeded', message: { ...message, content: [{ type: 'text', text: 'fine' }], usage } },
  };
  const ended = { ...batch, processing_status: 'ended', results_url: `${ANTHROPIC}${path}/msgbatch_1/results` };
  onCall(context.mockHost(ANTHROPIC, 'POST', path)).willByDefault(
    replyHttp(200, JSON.stringify({ ...batch, processing_status: 'in_progress' }), json),
  );
  onCall(context.mockHost(ANTHROPIC, 'GET', `${path}/msgbatch_1`)).willByDefault(
    replyHttp(200, JSON.stringify(ended), json),
  );
  onCall(context.mockHost(ANTHROPIC, 'GET', `${path}/msgbatch_1/results`)).willByDefault(
    replyHttp(200, `${JSON.stringify(entry)}\n`, { 'content-type': 'application/binary' }),
  );
}

/** Runs a batch of one entry with this input to its end after `lasting`, and answers the Router's signals. */
async function signalsAfterBatch(service: RunningService, input: string, lasting = 0) {
  const jobs = service.client(ModelService, { binding: { entrypoint: 'Inference', props: { app: 'private-jobs' } } });
  const request = { model: claude.model, input, maxOutputTokens: 1000 };
  const { name } = await jobs.createBatch({ entries: [{ id: 'one', request }] });
  if (lasting > 0) await service.advanceClock(lasting);
  expect((await jobs.getBatch({ name })).results[0]?.generation?.output).toBe('fine');
  return (await status(service)).signals;
}

serviceTest('reserves enough for a batch at the token rate Claude names and its whole output', async (context) => {
  // 40,000 characters at one token per 2.5 characters, and an answer that fills its cap.
  batchCosting(context, { input_tokens: 16_000, output_tokens: 1000 });
  const signals = await signalsAfterBatch(await context.start(), 'Net sales 4,182.6; '.repeat(2106).slice(0, 40_000));
  expect(signals.map(({ code }) => code)).not.toContain('budget_premise_broken');
});

serviceTest('reports budget_premise_broken for a batch that settled above its reservation', async (context) => {
  // $0.00475 against the $0.000282 that 507 tokens and an answer of 1,000 can cost.
  batchCosting(context, { input_tokens: 90_000, output_tokens: 1000 });
  const sent = Date.now();
  const signals = await signalsAfterBatch(await context.start(), 'Are you there?', 3 * HOUR);
  const { metrics } = signals.find(({ code }) => code === 'budget_premise_broken') ?? {};
  expect(metrics).toEqual({
    calls_over_bound: 0,
    batches_over_reservation: 1,
    batch_private_jobs: 1585,
    last_failure_ms: TIME,
  });
  // When it was sent and its reservation made, not when it settled: that tells whether a repair could have helped it.
  expect(metrics?.last_failure_ms).toBeGreaterThanOrEqual(sent);
  expect(metrics?.last_failure_ms).toBeLessThan(sent + HOUR);
});

serviceTest('does not report the trial runs of the owner that reached their own limit', async (context) => {
  onCall(claude.route(context)).willByDefault(claudeCosting(60_000));
  const service = await context.start();
  await service.advanceClock(untilUtc('12:00'));
  await pushBudget(
    service,
    {
      cycle: { ...CYCLE, total_usd: 2 },
      providers: { anthropic: 1, openai: 1, gemini: 1 },
      callers: { console: { cap_usd: 0.25, inflight: 1, per_call_usd: 0.3 } },
    },
    'c',
  );
  expect((await ask(service, claude)).output).toBe('fine');
  await expect(ask(service, claude)).rejects.toMatchObject({ status: { reason: 'CALLER_SPEND_LIMIT' } });
  expect(await reported(service)).not.toContain('caller_spend_limit');
});

serviceTest('reports anthropic_spend_80 and api_spend_limit, and clears in the next cycle', async (context) => {
  // 200k in ($0.10) + 140k out ($0.35) = $0.45 per call against a $1.00 Anthropic stop.
  onCall(claude.route(context)).willByDefault(claudeCosting(140_000));
  const service = await context.start();
  await service.advanceClock(untilUtc('12:00'));
  await pushBudget(
    service,
    {
      cycle: { ...CYCLE, total_usd: 2 },
      providers: { anthropic: 1, openai: 1, gemini: 1 },
      callers: { console: { cap_usd: 1.5, inflight: 1, per_call_usd: 0.5 } },
    },
    'd',
  );
  expect((await ask(service, claude)).output).toBe('fine');
  expect(await reported(service)).not.toContain('anthropic_spend_80');
  expect(await reported(service)).not.toContain('api_spend_limit');
  expect((await ask(service, claude)).output).toBe('fine');
  expect((await status(service)).signals).toContainEqual(
    expect.objectContaining({ code: 'anthropic_spend_80', metrics: { percent: 90 } }),
  );
  expect(await reported(service)).not.toContain('api_spend_limit');
  expect((await ask(service, claude)).output).toBe('fine');
  expect((await status(service)).signals).toContainEqual(
    expect.objectContaining({ code: 'api_spend_limit', metrics: { anthropic_estimated_cycle_usd: 1.35 } }),
  );
  expect(await reported(service)).not.toContain('anthropic_spend_80');
  await expect(ask(service, claude)).rejects.toMatchObject({ status: { reason: 'MODEL_SPEND_LIMIT' } });
  await service.advanceClock(32 * DAY);
  expect(await reported(service)).not.toContain('api_spend_limit');
  expect((await ask(service, claude)).output).toBe('fine');
});
