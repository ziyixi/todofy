import { create } from '@ziyixi/proto/protobuf';
import { ModelSchema, type Model } from '@ziyixi/proto/modelrouter/inference/v1/inference_pb';
import type { Env } from './types.ts';
import { invalid } from './errors.ts';
import { reservationRates } from './providers/pricing.ts';

export interface CatalogRoute {
  upstreamModel: string;
  displayName: string;
  provider: 'codex' | 'openai' | 'anthropic' | 'gemini' | 'workers_ai';
  efforts: string[];
  quotaUnitsPerToken?: number;
}
export const ROUTES: readonly CatalogRoute[] = [
  {
    upstreamModel: 'gpt-6.1-sol',
    displayName: 'Sol 6.1',
    provider: 'codex',
    efforts: ['low', 'medium', 'high', 'xhigh', 'max'],
  },
  {
    upstreamModel: 'gpt-6-astra',
    displayName: 'GPT-6 Astra',
    provider: 'openai',
    efforts: ['low', 'medium', 'high', 'xhigh', 'max'],
  },
  {
    upstreamModel: 'gpt-6.1-sol',
    displayName: 'Sol 6.1',
    provider: 'openai',
    efforts: ['low', 'medium', 'high', 'xhigh', 'max'],
  },
  {
    upstreamModel: 'gpt-6.1-terra',
    displayName: 'Terra 6.1',
    provider: 'openai',
    efforts: ['none', 'low', 'medium', 'high', 'xhigh', 'max'],
  },
  {
    upstreamModel: 'gpt-6-luna',
    displayName: 'GPT-6 Luna',
    provider: 'openai',
    efforts: ['none', 'low', 'medium', 'high', 'xhigh', 'max'],
  },
  {
    upstreamModel: 'claude-opus-5-5',
    displayName: 'Claude Opus 5.5',
    provider: 'anthropic',
    efforts: ['low', 'medium', 'high', 'xhigh', 'max'],
  },
  {
    upstreamModel: 'claude-sonnet-5-5',
    displayName: 'Claude Sonnet 5.5',
    provider: 'anthropic',
    efforts: ['low', 'medium', 'high', 'xhigh', 'max'],
  },
  {
    upstreamModel: 'claude-haiku-5-5',
    displayName: 'Claude Haiku 5.5',
    provider: 'anthropic',
    efforts: ['low', 'medium', 'high'],
  },
  {
    upstreamModel: 'gemini-3.8-flash',
    displayName: 'Gemini 3.8 Flash',
    provider: 'gemini',
    efforts: ['low', 'medium', 'high'],
  },
  {
    upstreamModel: 'gemini-3.5-flash-lite',
    displayName: 'Gemini 3.5 Flash-Lite',
    provider: 'gemini',
    efforts: ['low', 'medium', 'high'],
  },
  {
    upstreamModel: '@cf/baai/bge-m3',
    displayName: 'BGE-M3',
    provider: 'workers_ai',
    efforts: [],
    quotaUnitsPerToken: 0.001075,
  },
];
/**
 * The binding callers that take the stateless private route (no Durable Object, no stored content, hourly usage
 * rollups): the models each may generate with and embed with, and where each stops spending. Both may also run their
 * Claude generations as private batches (private-batch.ts createBatch). `private-app` keeps its allowlist and only the provider
 * limits. `private-jobs`, the second private caller, serves unattended batch jobs: Claude Haiku and the embedding model
 * only, its own cap on its recorded estimate for the UTC month, and it yields once the whole account's recorded
 * Anthropic estimate for the month reaches `yieldAnthropicUsd`, below the provider limit, so that the other apps keep
 * their headroom.
 */
export interface PrivateCaller {
  generateModels: ReadonlySet<string>;
  embedModels: ReadonlySet<string>;
  monthlyLimitUsd: number | null;
  yieldAnthropicUsd: number | null;
}
export const PRIVATE_INFERENCE_APP = 'private-app';
export const PRIVATE_JOBS_APP = 'private-jobs';
const PRIVATE_CALLERS: Readonly<Record<string, PrivateCaller>> = {
  [PRIVATE_INFERENCE_APP]: {
    generateModels: new Set(['openai/gpt-6-luna', 'openai/gpt-6.1-terra', 'openai/gpt-6.1-sol', 'claude-haiku-5-5']),
    embedModels: new Set(),
    monthlyLimitUsd: null,
    yieldAnthropicUsd: null,
  },
  [PRIVATE_JOBS_APP]: {
    generateModels: new Set(['claude-haiku-5-5']),
    embedModels: new Set(['@cf/baai/bge-m3']),
    monthlyLimitUsd: 30,
    yieldAnthropicUsd: 90,
  },
};
export const PRIVATE_CALLER_APPS: readonly string[] = Object.keys(PRIVATE_CALLERS);
/** The private caller's policy, or null for every other caller. */
export function privateCaller(app: string): PrivateCaller | null {
  return Object.hasOwn(PRIVATE_CALLERS, app) ? (PRIVATE_CALLERS[app] ?? null) : null;
}
const providers = {
  codex: 'codex',
  openai: 'openai',
  anthropic: 'anthropic',
  gemini: 'google',
  workers_ai: 'cloudflare',
} as const;
function modelId(route: CatalogRoute): string {
  return route.provider === 'openai' ? `openai/${route.upstreamModel}` : route.upstreamModel;
}
export function providerFor(model: string): string {
  if (model.startsWith('openai/')) return 'openai';
  if (model.startsWith('gpt-')) return 'codex';
  if (model.startsWith('claude-')) return 'anthropic';
  if (model.startsWith('gemini-')) return 'google';
  if (model.startsWith('@cf/')) return 'cloudflare';
  return '';
}
export function routeFor(model: string): CatalogRoute {
  const route = ROUTES.find((item) => modelId(item) === model);
  if (!route) invalid('MODEL_NOT_FOUND', 'Choose a configured native model.');
  return route;
}
export function secretFor(env: Env, provider: 'openai' | 'anthropic' | 'gemini'): string {
  const keys = { openai: env.OPENAI_API_KEY, anthropic: env.ANTHROPIC_API_KEY, gemini: env.GEMINI_API_KEY };
  return keys[provider]?.trim() ?? '';
}
export function modelCatalog(env: Env): Model[] {
  const codexConfigured = !!(env.CODEX_EXECUTOR_ORIGIN && env.CODEX_ACCESS_CLIENT_ID && env.CODEX_ACCESS_CLIENT_SECRET);
  return ROUTES.map((route) => {
    let configured: boolean;
    switch (route.provider) {
      case 'codex':
        configured = codexConfigured;
        break;
      case 'workers_ai':
        configured = !!env.AI;
        break;
      default:
        configured = !!secretFor(env, route.provider);
    }
    const id = modelId(route);
    return create(ModelSchema, {
      id,
      displayName: route.displayName,
      provider: providers[route.provider],
      kind: route.provider === 'workers_ai' ? 'embedding' : 'text',
      configured,
      efforts: route.efforts,
      reservationQuotaUnitsPerToken: route.quotaUnitsPerToken ?? 0,
      ...reservationRates(id),
    });
  });
}
