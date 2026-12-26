import { describe, expect, it } from 'vitest';
import type { UsageBucket } from '@ziyixi/proto/modelrouter/inference/v1/console_wire';
import { addUp, cycleFrom, OTHER, partsOf, seriesOf } from './usage';

const bucket: UsageBucket = {
  time: '2026-10-26T00:00:00Z',
  app: 'todofy',
  model: 'claude-opus-5-5',
  provider: 'anthropic',
  billing_kind: 'api',
  request_count: 1,
  success_count: 1,
  input_tokens: 100,
  output_tokens: 20,
  cached_input_tokens: 60,
  usage_available_count: 1,
  estimated_cost_microusd: 220,
  cost_available_count: 1,
};
const on = (day: string, changes: Partial<UsageBucket> = {}): UsageBucket => ({
  ...bucket,
  time: `${day}T00:00:00Z`,
  ...changes,
});
const NOW = Date.parse('2026-10-26T12:00:00Z');

describe('adding up', () => {
  it('keeps subscription value beside the API money', () => {
    expect(
      addUp([
        bucket,
        { ...bucket, provider: 'codex', billing_kind: 'subscription', request_count: 3, estimated_cost_microusd: 500 },
      ]),
    ).toMatchObject({ cost: 220, calls: 4, subscriptionCalls: 3, subscriptionValue: 500, input: 200, cached: 120 });
  });

  it('counts successful calls without an estimate, not the failed ones', () => {
    const unpriced = {
      ...bucket,
      request_count: 5,
      success_count: 3,
      failure_count: 2,
      usage_available_count: 3,
      cost_available_count: 1,
    };
    expect(addUp([unpriced])).toMatchObject({ calls: 5, failures: 2, unpriced: 2 });
    expect(addUp([{ ...bucket, success_count: 0, failure_count: 1 }])).toMatchObject({ unpriced: 0 });
  });

  it('puts the smallest of more than seven parts together', () => {
    const many = Array.from({ length: 9 }, (_, index) => ({
      ...bucket,
      app: `app-${String(index)}`,
      estimated_cost_microusd: (index + 1) * 100,
    }));
    const parts = partsOf(many, 'app');
    expect(parts.map((part) => part.id)).toEqual(['app-8', 'app-7', 'app-6', 'app-5', 'app-4', 'app-3', OTHER]);
    expect(parts.at(-1)?.cost).toBe(600);
  });
});

describe('series', () => {
  const at = ['2026-10-24', '2026-10-25', '2026-10-26'].map((day) => Date.parse(`${day}T00:00:00Z`));

  it('leaves a gap where nothing was recorded and a zero where only others spent', () => {
    expect(
      seriesOf([on('2026-10-24'), on('2026-10-26', { app: 'mailsort', estimated_cost_microusd: 900 })], {
        at,
        split: 'app',
      }),
    ).toEqual([
      { id: 'mailsort', values: [0, null, 900] },
      { id: 'todofy', values: [220, null, 0] },
    ]);
  });

  it('adds up what it is asked for', () => {
    const subscription = on('2026-10-25', { billing_kind: 'subscription', request_count: 7 });
    expect(seriesOf([subscription], { at, split: 'model' })).toEqual([]);
    expect(seriesOf([subscription], { at, split: 'model', value: ({ calls }) => calls })).toEqual([
      { id: 'claude-opus-5-5', values: [null, 7, null] },
    ]);
  });
});

describe('the cycle', () => {
  it('counts this cycle only, across a month, and looks ahead at the speed of the last seven complete days', () => {
    const week = Array.from({ length: 6 }, (_, index) =>
      on(`2026-10-${String(19 + index)}`, { estimated_cost_microusd: 700_000 }),
    );
    const cycle = cycleFrom(
      {
        buckets: [
          on('2026-09-23', { estimated_cost_microusd: 9_000_000 }),
          on('2026-09-24'),
          ...week,
          on('2026-10-25', { app: 'console', provider: 'google', estimated_cost_microusd: 700_000 }),
          on('2026-10-26'),
        ],
        cycle_start_time: '2026-09-24T00:00:00.000Z',
        cycle_end_time: '2026-11-01T00:00:00.000Z',
        total_cap_microusd: 62_000_000,
        caller_budgets: [
          { key: 'todofy', cap_microusd: 5_000_000, estimated_cost_microusd: 1_000_000 },
          { key: 'console', cap_microusd: 2_000_000 },
        ],
        provider_budgets: [{ key: 'gemini', cap_microusd: 2_000_000, estimated_cost_microusd: 700_000 }],
      },
      NOW,
    );
    expect(cycle).toMatchObject({ length: 38, daysLeft: 6, cap: 62_000_000, total: { cost: 4_900_440 } });
    expect(cycle.days).toHaveLength(31);
    // 5.5 days are left at 0.7 a day.
    expect(cycle.forecast).toBeCloseTo(4_900_440 + 3_850_000);
    // The first caller averaged 600,000 per day. The Google provider averaged 100,000.
    expect(cycle.callers[0]?.forecast).toBeCloseTo(1_000_000 + 600_000 * 5.5);
    expect(cycle.providers[0]?.forecast).toBeCloseTo(700_000 + 100_000 * 5.5);
    expect(cycle.callers[1]).toEqual({ key: 'console', cap: 2_000_000 });
  });
});
