import { readFileSync } from 'node:fs';
import { DatabaseSync } from 'node:sqlite';
import { URL } from 'node:url';
import { afterEach, beforeEach, describe, expect, it, onTestFinished, vi } from 'vitest';
import type { TokenUsage } from '../src/types.ts';
import { batchReservationMicrousd, estimateCostMicrousd, reservationRates } from '../src/providers/pricing.ts';
import { addUsage, claudeUsage, geminiUsage, unknownUsage } from '../src/providers/usage.ts';

function reported(value: Partial<TokenUsage> = {}): TokenUsage {
  return { ...unknownUsage(), available: true, inputTokens: 100, outputTokens: 50, ...value };
}

// Gemini 3.8 Flash costs twice as much from 2027 on, so the expected amounts name their day.
beforeEach(() => {
  vi.useFakeTimers({ toFake: ['Date'], now: Date.UTC(2027, 0, 1) });
});
afterEach(() => {
  vi.useRealTimers();
});

describe('native model token prices', () => {
  it('computes the Sol Standard API reference value without changing subscription billing', () => {
    const usage = reported({
      billingKind: 'subscription',
      inputTokens: 100_000,
      cachedInputTokens: 10_000,
      outputTokens: 20_000,
    });
    expect(estimateCostMicrousd('gpt-6.1-sol', usage)).toBe(381_000);
    expect(estimateCostMicrousd('gpt-6.2-sol', usage)).toBe(381_000);
    expect(usage.billingKind).toBe('subscription');
    expect(usage.estimatedCostMicrousd).toBeUndefined();
  });

  it('values cumulative SDK tokens at the stated Standard reference rate', () => {
    expect(estimateCostMicrousd('gpt-6.1-sol', reported({ inputTokens: 272_000 }))).toBe(544_500);
    expect(estimateCostMicrousd('gpt-6.1-sol', reported({ inputTokens: 272_001 }))).toBe(544_502);
    expect(
      estimateCostMicrousd(
        'gpt-6.1-sol',
        reported({ inputTokens: 534_327, cachedInputTokens: 454_400, outputTokens: 1526 }),
      ),
    ).toBe(220_554);
  });

  it.each([
    ['claude-opus-5-5', 1_400],
    ['claude-haiku-5-5', 35],
    ['gemini-3.8-flash', 525],
    ['gemini-3.5-flash-lite', 155],
  ])('uses the published text rates for %s', (model, expected) => {
    expect(estimateCostMicrousd(model, reported())).toBe(expected);
  });

  it('moves Gemini 3.8 Flash from its introductory rates to the full ones when 2027 starts, and nothing else', () => {
    const usage = reported({ inputTokens: 1_000_000, cachedInputTokens: 100_000, outputTokens: 100_000 });
    const prices = () =>
      ['gemini-3.8-flash', 'gemini-3.5-flash-lite'].map((model) => estimateCostMicrousd(model, usage));
    vi.setSystemTime(Date.UTC(2026, 11, 31, 23, 59, 59, 999));
    expect(prices()).toEqual([675_000 + 7_500 + 375_000, 523_000]);
    vi.setSystemTime(Date.UTC(2027, 0, 1));
    expect(prices()).toEqual([1_350_000 + 15_000 + 750_000, 523_000]);
  });

  it('uses the full-input Haiku threshold including cache reads', () => {
    expect(estimateCostMicrousd('claude-haiku-5-5', reported({ inputTokens: 100_000, outputTokens: 1000 }))).toBe(
      10_500,
    );
    expect(estimateCostMicrousd('claude-haiku-5-5', reported({ inputTokens: 100_001, outputTokens: 1000 }))).toBe(
      52_501,
    );
    expect(
      estimateCostMicrousd(
        'claude-haiku-5-5',
        reported({ inputTokens: 100_001, cachedInputTokens: 100_000, outputTokens: 1 }),
      ),
    ).toBe(5003);
  });

  it('uses the BGE model page rate only when tokens were actually reported', () => {
    expect(estimateCostMicrousd('@cf/baai/bge-m3', reported({ inputTokens: 1_000_000, outputTokens: 0 }))).toBe(11_800);
    const quotaOnly = { ...unknownUsage('platform_quota'), estimatedQuotaUnits: 1.075 };
    expect(estimateCostMicrousd('@cf/baai/bge-m3', quotaOnly)).toBeUndefined();
  });

  it.each([
    'models/sol-6-1',
    'models/gemini-email',
    'models/gemini-report',
    'gemini-3.7-flash',
    'gemini-3.8-flash-unverified',
    'unknown',
  ])('leaves unknown native prices unavailable for %s', (model) => {
    expect(estimateCostMicrousd(model, reported())).toBeUndefined();
  });

  it('keeps missing usage distinct from reported zero', () => {
    expect(estimateCostMicrousd('gpt-6.1-sol', unknownUsage('subscription'))).toBeUndefined();
    expect(estimateCostMicrousd('gpt-6.1-sol', reported({ inputTokens: 0, outputTokens: 0 }))).toBe(0);
  });

  it('keeps inconsistent or overflowing costs unavailable', () => {
    expect(estimateCostMicrousd('gpt-6.1-sol', reported({ inputTokens: 10, cachedInputTokens: 11 }))).toBeUndefined();
    expect(estimateCostMicrousd('gpt-6.1-sol', reported({ outputTokens: 2_147_483_647 }))).toBeUndefined();
    expect(estimateCostMicrousd('gpt-6.1-sol', reported({ cacheWriteTokens: 10 }))).toBeUndefined();
  });

  it('reserves a Claude or OpenAI batch request at half its most cost: input at cache-write rate, whole output cap', () => {
    // Haiku 5.5 up to 100,000 input tokens: max(0.1, 0.125) per input token, 0.5 per output token, halved.
    expect(batchReservationMicrousd('claude-haiku-5-5', 2_000, 1_024)).toBe(
      Math.ceil((2_000 * 0.125 + 1_024 * 0.5) / 2),
    );
    // Past 100,000 input tokens the long-context rates apply.
    expect(batchReservationMicrousd('claude-haiku-5-5', 200_000, 8_192)).toBe(
      Math.ceil((200_000 * 0.625 + 8_192 * 2.5) / 2),
    );
    expect(batchReservationMicrousd('claude-sonnet-5-5', 1_000, 1_000)).toBe(Math.ceil((1_000 * 2.5 + 1_000 * 10) / 2));
    // OpenAI API batch: max(input, cacheWrite30m) per input token, output rate per output token, halved.
    expect(batchReservationMicrousd('openai/gpt-6-luna', 2_000, 1_024)).toBe(
      Math.ceil((2_000 * 0.125 + 1_024 * 0.5) / 2),
    );
    expect(batchReservationMicrousd('openai/gpt-6.1-terra', 1_000, 1_000)).toBe(
      Math.ceil((1_000 * 1.25 + 1_000 * 5) / 2),
    );
    expect(batchReservationMicrousd('openai/gpt-6.2-sol', 1_000, 1_000)).toBe(
      Math.ceil((1_000 * 2.5 + 1_000 * 10) / 2),
    );
    // Past 272,000 input tokens OpenAI long-context rates (2x input, 1.5x output) apply.
    expect(batchReservationMicrousd('openai/gpt-6-luna', 300_000, 1_000)).toBe(
      Math.ceil((300_000 * 0.25 + 1_000 * 0.75) / 2),
    );
    expect(batchReservationMicrousd('gpt-6.1-sol', 1_000, 1_000)).toBeUndefined();
    expect(batchReservationMicrousd('gemini-3.8-flash', 1_000, 1_000)).toBeUndefined();
    expect(batchReservationMicrousd('claude-unknown', 1_000, 1_000)).toBeUndefined();
  });

  it('reservation rates cover claude-haiku-5-5 at long-context maxima and keep OpenAI values', () => {
    expect(reservationRates('claude-haiku-5-5')).toEqual({
      reservationInputMicrousdPerToken: 1,
      reservationOutputMicrousdPerToken: 2.5,
    });
    expect(reservationRates('claude-opus-5-5')).toEqual({
      reservationInputMicrousdPerToken: 8,
      reservationOutputMicrousdPerToken: 20,
    });
    expect(reservationRates('openai/gpt-6.2-sol')).toEqual({
      reservationInputMicrousdPerToken: 10,
      reservationOutputMicrousdPerToken: 15,
    });
    expect(reservationRates('openai/gpt-6.1-sol')).toEqual({
      reservationInputMicrousdPerToken: 10,
      reservationOutputMicrousdPerToken: 15,
    });
    expect(reservationRates('openai/gpt-6.1-terra')).toEqual({
      reservationInputMicrousdPerToken: 5,
      reservationOutputMicrousdPerToken: 7.5,
    });
    expect(reservationRates('openai/gpt-6-luna')).toEqual({
      reservationInputMicrousdPerToken: 0.5,
      reservationOutputMicrousdPerToken: 0.75,
    });
    expect(reservationRates('gemini-3.8-flash')).toEqual({});
  });
});

describe('pricing after provider usage normalization', () => {
  it('keeps cache creation TTLs and cached input outside uncached Claude input', () => {
    const usage = claudeUsage(
      {
        input_tokens: 100,
        output_tokens: 50,
        cache_creation_input_tokens: 20,
        cache_read_input_tokens: 30,
        output_tokens_details: { thinking_tokens: 12 },
      },
      'claude-opus-5-5',
      'claude-opus-5-5',
    );
    expect(usage).toMatchObject({ inputTokens: 150, outputTokens: 50, estimatedCostMicrousd: 1506 });
  });

  it('prices the smaller of the reported and the completed Claude web searches', () => {
    const value = { input_tokens: 1000, output_tokens: 100, server_tool_use: { web_search_requests: 3 } };
    expect(claudeUsage(value, 'claude-haiku-5-5', 'claude-haiku-5-5').estimatedCostMicrousd).toBe(100 + 50 + 30_000);
    expect(claudeUsage(value, 'claude-haiku-5-5', 'claude-haiku-5-5', 1).estimatedCostMicrousd).toBe(100 + 50 + 10_000);
    expect(claudeUsage(value, 'claude-haiku-5-5', 'claude-haiku-5-5', 5).estimatedCostMicrousd).toBe(100 + 50 + 30_000);
  });

  it('prices each Claude server fallback iteration at its own model and cache TTL', () => {
    const usage = claudeUsage(
      {
        iterations: [
          {
            type: 'message',
            input_tokens: 100,
            output_tokens: 10,
            cache_creation_input_tokens: 20,
            cache_creation: { ephemeral_5m_input_tokens: 10, ephemeral_1h_input_tokens: 10 },
          },
          {
            type: 'fallback_message',
            model: 'claude-opus-5',
            input_tokens: 200,
            output_tokens: 20,
            cache_read_input_tokens: 30,
          },
        ],
      },
      'claude-opus-5-5',
      'claude-opus-5',
    );
    expect(usage).toMatchObject({
      available: true,
      inputTokens: 350,
      outputTokens: 30,
      cacheWriteTokens: 20,
      cachedInputTokens: 30,
      estimatedCostMicrousd: 2245,
    });
    expect(usage.estimatedCostMicrousd).not.toBe(
      estimateCostMicrousd('claude-opus-5', usage, { fiveMinuteTokens: 10, oneHourTokens: 10 }),
    );
  });

  it('keeps tokens but withholds an aggregate cost if a fallback price or model is unknown', () => {
    for (const model of ['', 'claude-unpriced']) {
      const usage = claudeUsage(
        {
          iterations: [
            { type: 'message', input_tokens: 100, output_tokens: 10 },
            { type: 'fallback_message', model, input_tokens: 200, output_tokens: 20 },
          ],
        },
        'claude-opus-5-5',
        'claude-opus-5',
      );
      expect(usage.available).toBe(true);
      expect(usage.inputTokens).toBe(300);
      expect(usage.estimatedCostMicrousd).toBeUndefined();
    }
  });

  it('withholds Claude pricing when cache TTL totals are inconsistent', () => {
    const usage = claudeUsage(
      {
        input_tokens: 100,
        output_tokens: 10,
        cache_creation_input_tokens: 20,
        cache_creation: { ephemeral_5m_input_tokens: 10 },
      },
      'claude-opus-5-5',
      'claude-opus-5-5',
    );
    expect(usage.available).toBe(true);
    expect(usage.estimatedCostMicrousd).toBeUndefined();
  });

  it.each([
    ['gemini-3.8-flash', 512],
    ['gemini-3.5-flash-lite', 153],
  ])('includes Gemini thinking once and discounts reported cache reads for %s', (model, cost) => {
    const usage = geminiUsage(
      { promptTokenCount: 100, cachedContentTokenCount: 10, candidatesTokenCount: 30, thoughtsTokenCount: 20 },
      model,
    );
    expect(usage).toMatchObject({
      inputTokens: 100,
      outputTokens: 50,
      cachedInputTokens: 10,
      estimatedCostMicrousd: cost,
    });
  });

  it('does not price requested Gemini aliases or missing provider reports', () => {
    const usage = { promptTokenCount: 100, candidatesTokenCount: 50 };
    expect(geminiUsage(usage).estimatedCostMicrousd).toBeUndefined();
    expect(geminiUsage(usage, 'gemini-3.7-flash').estimatedCostMicrousd).toBeUndefined();
    expect(geminiUsage(usage, 'gemini-3.8-flash').estimatedCostMicrousd).toBe(525);
  });

  it('sums estimates only when every consumed usage entry has a known estimate', () => {
    const first = geminiUsage({ promptTokenCount: 100, candidatesTokenCount: 50 }, 'gemini-3.8-flash');
    const second = geminiUsage({ promptTokenCount: 100, candidatesTokenCount: 50 }, 'gemini-3.5-flash-lite');
    expect(addUsage(first, second).estimatedCostMicrousd).toBe(680);
    expect(addUsage(first, unknownUsage()).estimatedCostMicrousd).toBeUndefined();
    expect(addUsage(first, unknownUsage()).available).toBe(false);
  });

  it('backfills only missing metadata estimates in SQL migration 0003, including large cumulative SDK usage and legacy JSON', () => {
    const db = new DatabaseSync(':memory:');
    onTestFinished(() => {
      db.close();
    });
    db.exec(readFileSync(new URL('../../migrations/0001_router.sql', import.meta.url), 'utf8'));
    const usage = {
      available: true,
      input_tokens: 534327,
      output_tokens: 1526,
      cached_input_tokens: 454400,
      billing_kind: 'subscription',
    };
    const samples = [
      { id: 'large', model: 'gpt-6.1-sol', state: 'succeeded', json: { generation: { usage } } },
      {
        id: 'legacy',
        model: 'gemini-3.5-flash-lite',
        state: 'succeeded',
        json: { usage: { available: true, input_tokens: 27, output_tokens: 8 } },
      },
      {
        id: 'known',
        model: 'gpt-6.1-sol',
        state: 'succeeded',
        json: { generation: { usage: { ...usage, estimated_cost_microusd: 123 } } },
      },
      {
        id: 'unknown',
        model: 'gpt-6.1-sol',
        state: 'failed',
        json: { generation: { usage: { billing_kind: 'subscription' } } },
      },
    ];
    const insert = db.prepare('INSERT INTO requests VALUES (?,?,?,?,?,?,?,?,?,?)');
    for (const row of samples) {
      insert.run(
        row.id,
        'newsletter',
        row.model,
        row.state,
        1,
        2,
        `requests/newsletter/${row.id}.json`,
        3,
        '',
        JSON.stringify(row.json),
      );
    }
    const migrationSql = readFileSync(
      new URL('../../migrations/0003_missing_cost_estimates.sql', import.meta.url),
      'utf8',
    );
    db.exec(migrationSql);
    db.exec(migrationSql);
    const values = db
      .prepare(
        "SELECT id,state,json_extract(COALESCE(json_extract(generation_json,'$.generation'),generation_json),'$.usage.estimated_cost_microusd') AS cost FROM requests ORDER BY id",
      )
      .all();
    expect(values).toEqual([
      { id: 'known', state: 'succeeded', cost: 123 },
      { id: 'large', state: 'succeeded', cost: 220554 },
      { id: 'legacy', state: 'succeeded', cost: 29 },
      { id: 'unknown', state: 'failed', cost: null },
    ]);
    const after = db.prepare("SELECT generation_json FROM requests WHERE id='large'").get() as {
      generation_json: string;
    };
    expect((JSON.parse(after.generation_json) as { generation: { usage: object } }).generation.usage).toMatchObject(
      usage,
    );
  });
});
