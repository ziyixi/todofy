import { vi } from 'vitest';
import type { Generation, Model } from '@ziyixi/proto/modelrouter/inference/v1/inference_wire';
import type {
  RequestRecord,
  UsageBucket,
  UsageDetail,
  UsageSummary,
} from '@ziyixi/proto/modelrouter/inference/v1/console_wire';
import type { RouterApi } from '../api';

export const models: Model[] = [
  {
    id: 'claude-opus-5-5',
    display_name: 'Claude Opus 5.5',
    provider: 'anthropic',
    kind: 'text',
    configured: true,
    efforts: ['low', 'high'],
  },
  { id: 'gpt-6.1-sol', display_name: 'Sol 6.1', provider: 'codex', kind: 'text', configured: true },
  {
    id: 'openai/gpt-6.1-sol',
    display_name: 'Sol 6.1',
    provider: 'openai',
    kind: 'text',
    configured: true,
    efforts: ['low', 'medium', 'high'],
  },
  {
    id: 'gemini-3.8-flash',
    display_name: 'Gemini 3.8 Flash',
    provider: 'google',
    kind: 'text',
    configured: false,
  },
  {
    id: '@cf/baai/bge-m3',
    display_name: 'BGE-M3',
    provider: 'cloudflare',
    kind: 'embedding',
    configured: true,
  },
];
export const generation: Generation = {
  name: 'requests/00000000-0000-4000-8000-000000000001',
  model: 'claude-opus-5-5',
  output: '{"answer":"synthetic response"}',
  usage: {
    available: true,
    input_tokens: 100,
    output_tokens: 20,
    cached_input_tokens: 60,
    billing_kind: 'api',
    estimated_cost_microusd: 220,
  },
};
export const record: RequestRecord = {
  generation,
  app: 'synthetic-app',
  provider: 'anthropic',
  state: 'succeeded',
  started_at: '2026-10-26T10:00:00Z',
  completed_at: '2026-10-26T10:00:01Z',
  duration_ms: 1000,
  content_expire_time: '2026-11-02T10:00:00Z',
  content_available: true,
  request: {
    model: 'claude-opus-5-5',
    input: 'Synthetic input',
    instructions: [{ text: 'Synthetic instructions', cache: true }],
    effort: 'high',
    max_output_tokens: 100,
    output_schema_json: '{"type":"object"}',
  },
};
export const summary: RequestRecord = {
  ...record,
  request: undefined,
  content_available: false,
  generation: { ...generation, output: undefined },
};
const bucket: UsageBucket = {
  time: '2026-10-26T00:00:00Z',
  app: 'todofy',
  model: 'claude-opus-5-5',
  provider: 'anthropic',
  billing_kind: 'api',
  request_count: 10,
  success_count: 9,
  failure_count: 1,
  input_tokens: 1000,
  output_tokens: 200,
  cached_input_tokens: 600,
  usage_available_count: 10,
  estimated_cost_microusd: 2_000_000,
  cost_available_count: 10,
};
/** 2026-10-26: two callers through the API and one through the subscription; todofy has a budget. */
export const usage: UsageSummary = {
  buckets: [
    { ...bucket, time: '2026-10-25T00:00:00Z', estimated_cost_microusd: 3_000_000 },
    bucket,
    { ...bucket, app: 'private-jobs', request_count: 40, success_count: 39, estimated_cost_microusd: 9_000_000 },
    {
      time: '2026-10-26T00:00:00Z',
      app: 'newsletter',
      model: 'gpt-6.1-sol',
      provider: 'codex',
      billing_kind: 'subscription',
      request_count: 4,
      success_count: 4,
      estimated_cost_microusd: 700_000,
      cost_available_count: 4,
    },
  ],
  cycle_start_time: '2026-10-24T00:00:00.000Z',
  cycle_end_time: '2026-11-24T00:00:00.000Z',
  total_cap_microusd: 62_000_000,
  caller_budgets: [
    { key: 'todofy', cap_microusd: 10_000_000, estimated_cost_microusd: 5_000_000 },
    { key: 'private-jobs', cap_microusd: 40_000_000, estimated_cost_microusd: 9_000_000 },
    { key: 'console', cap_microusd: 2_000_000, estimated_cost_microusd: 0 },
  ],
  provider_budgets: [{ key: 'anthropic', cap_microusd: 50_000_000, estimated_cost_microusd: 14_000_000 }],
  speeds: [
    {
      app: 'todofy',
      request_count: 20,
      failure_count: 2,
      median_ms: 1100,
      slow_ms: 4200,
      last_start_time: '2026-10-26T11:58:00Z',
    },
    { app: 'private-jobs', request_count: 40, failure_count: 1, batch_count: 40 },
  ],
};
export const detail: UsageDetail = {
  costliest: [{ ...summary, app: 'todofy' }],
  failures: [{ reason: 'MODEL_TIMEOUT', failure_count: 2 }],
  features: [
    { feature: 'todofy.mail-summary', request_count: 20, failure_count: 2, estimated_cost_microusd: 1_200_000 },
    { request_count: 4, estimated_cost_microusd: 80_000 },
  ],
  speeds: [{ time: '2026-10-26T00:00:00Z', request_count: 10, failure_count: 1, median_ms: 1100, slow_ms: 4200 }],
  buckets: [{ ...bucket, time: '2026-10-26T09:00:00Z' }],
};
export function mockApi(overrides: Partial<RouterApi> = {}): RouterApi {
  return {
    listModels: vi.fn().mockResolvedValue(models),
    listRequests: vi.fn().mockResolvedValue({ requests: [summary] }),
    getRequest: vi.fn().mockResolvedValue(record),
    getUsage: vi.fn().mockResolvedValue(usage),
    getUsageDetail: vi.fn().mockResolvedValue(detail),
    generate: vi.fn().mockResolvedValue(generation),
    ...overrides,
  };
}
