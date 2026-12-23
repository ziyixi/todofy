import { CALLER_MODELS as SHARED_CALLER_MODELS } from '@ziyixi/model-router-client';
import { create } from '@ziyixi/proto/protobuf';
import { ModelSchema, type Model } from '@ziyixi/proto/modelrouter/inference/v1/inference_pb';
import type { Env } from './types.ts';
import { invalid } from './errors.ts';
import { BACKGROUND_CALLERS } from './ops-catalog.ts';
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
    upstreamModel: 'gpt-6.2-sol',
    displayName: 'Sol 6.2',
    provider: 'codex',
    efforts: ['low', 'medium', 'high', 'xhigh', 'max'],
  },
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
    upstreamModel: 'gpt-6.2-sol',
    displayName: 'Sol 6.2',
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
 * rollups): the models each may generate with and embed with. Both may also run their Claude or OpenAI API generations
 * as private batches (private-batch.ts createBatch). `private-app` keeps its allowlist; `private-jobs`, the second
 * private caller, serves unattended batch jobs: OpenAI Luna/Terra or Claude Haiku and the embedding model only. Where
 * each stops spending (its monthly cap, and for `private-jobs` the account Anthropic estimate at which it yields to the
 * other apps) is the budget's, like every caller's.
 */
export interface PrivateCaller {
  generateModels: ReadonlySet<string>;
  embedModels: ReadonlySet<string>;
}
export const PRIVATE_INFERENCE_APP = 'private-app';
const PRIVATE_JOBS_APP = 'private-jobs';
const PRIVATE_CALLERS: Readonly<Record<string, PrivateCaller>> = {
  [PRIVATE_INFERENCE_APP]: {
    generateModels: new Set(SHARED_CALLER_MODELS[PRIVATE_INFERENCE_APP].generate),
    embedModels: new Set(SHARED_CALLER_MODELS[PRIVATE_INFERENCE_APP].embed),
  },
  [PRIVATE_JOBS_APP]: {
    generateModels: new Set(SHARED_CALLER_MODELS[PRIVATE_JOBS_APP].generate),
    embedModels: new Set(SHARED_CALLER_MODELS[PRIVATE_JOBS_APP].embed),
  },
};
export const PRIVATE_CALLER_APPS: readonly string[] = Object.keys(PRIVATE_CALLERS);
/** The private caller's policy, or null for every other caller. */
export function privateCaller(app: string): PrivateCaller | null {
  return Object.hasOwn(PRIVATE_CALLERS, app) ? (PRIVATE_CALLERS[app] ?? null) : null;
}
/** The owner's console: the one caller that may use every model, effort and output cap. */
export const CONSOLE_APP = 'console';
/** Every caller the Router admits: the console, the engine's background callers and the private callers. */
export const ROUTER_CALLERS: readonly string[] = [CONSOLE_APP, ...BACKGROUND_CALLERS, ...PRIVATE_CALLER_APPS];
/**
 * The models each other caller may name, beside the private callers' own lists, sourced from
 * `packages/model-router-client/src/caller-models.json`. None lists the embedding model, which none of them uses.
 * A route added to ROUTES reaches one of them only once it is listed there.
 */
const CALLER_MODELS: Readonly<Record<string, ReadonlySet<string>>> = {
  mailsort: new Set(SHARED_CALLER_MODELS.mailsort.generate),
  todofy: new Set(SHARED_CALLER_MODELS.todofy.generate),
  books: new Set(SHARED_CALLER_MODELS.books.generate),
  flows: new Set(SHARED_CALLER_MODELS.flows.generate),
  newsletter: new Set(SHARED_CALLER_MODELS.newsletter.generate),
};
/** The models `app` may name, or null for the owner's console (every model). An unknown caller may name none. */
export function callerModels(app: string): ReadonlySet<string> | null {
  if (app === CONSOLE_APP) return null;
  const policy = privateCaller(app);
  if (policy) return new Set([...policy.generateModels, ...policy.embedModels]);
  return (Object.hasOwn(CALLER_MODELS, app) && CALLER_MODELS[app]) || new Set();
}
/** Keep only usage and metadata for masked mail, book pages, excerpts and monitored page text. */
const UNKEPT: ReadonlySet<string> = new Set(['mailsort', 'books', 'flows']);
/**
 * Whether the Router keeps a caller's request and answer bodies for the console's retention window: not for a private
 * caller, nor for one of UNKEPT. Their records keep metadata and usage only.
 */
export function keepsContent(app: string): boolean {
  return privateCaller(app) === null && !UNKEPT.has(app);
}
/** Efforts only the owner's console may ask for: the slowest and costliest. */
export const CONSOLE_ONLY_EFFORTS: ReadonlySet<string> = new Set(['xhigh', 'max']);
/** The most output tokens any other caller may ask for; a context's own default stays as the provider sets it. */
export const CALLER_MAX_OUTPUT_TOKENS = 32_000;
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
