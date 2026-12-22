/** Model Router transport; business prompts and summary failure handling stay in Todofy. */
import { createModelClient, instructions, modelRequest, type Model } from '@ziyixi/model-router-client';
import { HttpResponseError, RpcStatusError } from '@ziyixi/proto/http-client';
import { readCapped } from '@ziyixi/proto/read-capped';
import { userTurn } from '../core/model-input.ts';
import { Code } from '../core/vocab.ts';
import { integer, type Env } from '../env.ts';
import { nowMs } from './util.ts';

const MAX_ROUTER_RESPONSE_BYTES = 3 << 20;
const LIST_MODELS_TIMEOUT_MS = 30_000;

export class ModelRouterError extends Error {
  readonly code: string;
  readonly reason: string;

  constructor(code: string, reason = '') {
    super(reason ? `${code}: ${reason}` : code);
    this.name = 'ModelRouterError';
    this.code = code;
    this.reason = reason;
  }
}

const REJECTED_CODES = new Set(['INVALID_ARGUMENT', 'UNAUTHENTICATED', 'PERMISSION_DENIED', 'FAILED_PRECONDITION']);
const QUOTA_REASONS = new Set(['MODEL_QUOTA', 'MODEL_RATE_LIMIT', 'MODEL_SPEND_LIMIT']);
const REJECTED_REASONS = new Set(['MODEL_AUTH', 'MODEL_NOT_CONFIGURED']);

function mapClientError(error: unknown): ModelRouterError {
  if (error instanceof ModelRouterError) return error;
  if (error instanceof RpcStatusError) {
    const code = error.status.status ?? 'UNAVAILABLE';
    return new ModelRouterError(code, error.status.reason ?? '');
  }
  if (error instanceof HttpResponseError) {
    return new ModelRouterError('UNAVAILABLE', 'MODEL_ROUTER_INVALID_RESPONSE');
  }
  return new ModelRouterError('UNAVAILABLE');
}

async function fetchCapped(env: Env, request: Request, timeoutMs: number): Promise<Response> {
  const binding = env.MODEL_ROUTER;
  if (binding === undefined) throw new ModelRouterError('FAILED_PRECONDITION', 'MODEL_ROUTER_UNBOUND');
  if (timeoutMs <= 0) throw new ModelRouterError('DEADLINE_EXCEEDED');
  const controller = new AbortController();
  const state = { timedOut: false };
  const timer = setTimeout(() => {
    state.timedOut = true;
    controller.abort();
  }, timeoutMs);
  try {
    const response = await binding.fetch(new Request(request, { signal: controller.signal }));
    const body = await readCapped(response.body, MAX_ROUTER_RESPONSE_BYTES);
    if (body === null) throw new ModelRouterError('UNAVAILABLE', 'MODEL_ROUTER_INVALID_RESPONSE');
    return new Response(body, { status: response.status, headers: response.headers });
  } catch (error) {
    if (error instanceof ModelRouterError) throw error;
    if (state.timedOut) throw new ModelRouterError('DEADLINE_EXCEEDED');
    throw new ModelRouterError('UNAVAILABLE');
  } finally {
    clearTimeout(timer);
    controller.abort();
  }
}

function routerClient(env: Env, deadlineMs: number | null, fallbackTimeoutMs: number) {
  return createModelClient({
    fetch: async (request) => {
      const remaining = deadlineMs === null ? fallbackTimeoutMs : Math.min(fallbackTimeoutMs, deadlineMs - nowMs());
      return await fetchCapped(env, request, remaining);
    },
  });
}

export async function listModels(env: Env): Promise<readonly Model[]> {
  try {
    const response = await routerClient(env, null, LIST_MODELS_TIMEOUT_MS).listModels({});
    return response.models;
  } catch (error) {
    throw mapClientError(error);
  }
}

export interface ModelVerdict {
  readonly ok: boolean;
  readonly code: Code | null;
  readonly retryAfter: number;
}

export interface ModelResult {
  readonly verdict: ModelVerdict;
  readonly text: string;
  readonly model: string;
  readonly tokens: number;
  readonly promptTokens: number;
  readonly attempts: number;
  readonly usageAvailable: boolean;
  readonly costMicrousd: number | null;
}

export interface GenerateInput {
  readonly system: string;
  readonly user: string;
  readonly deadlineMs: number;
  readonly model: string;
  readonly responseSchema?: Record<string, unknown> | null;
  readonly preface?: string;
  readonly fallbackModels?: readonly string[];
}

function classifyErrorCode(code: string): Code {
  if (REJECTED_CODES.has(code)) return Code.LLM_REQUEST_REJECTED;
  if (code === 'RESOURCE_EXHAUSTED') return Code.LLM_QUOTA;
  return Code.SUMMARY_FAILED;
}

function classifyRefusalReason(reason: string): Code {
  if (QUOTA_REASONS.has(reason)) return Code.LLM_QUOTA;
  if (REJECTED_REASONS.has(reason)) return Code.LLM_REQUEST_REJECTED;
  return Code.SUMMARY_FAILED;
}

interface GenerateTotals {
  tokens: number;
  promptTokens: number;
  attempts: number;
  available: boolean;
  cost: number | null;
  retryAfter: number;
}

function failureResult(model: string, code: Code, totals: GenerateTotals): ModelResult {
  return {
    verdict: { ok: false, code, retryAfter: totals.retryAfter },
    text: '',
    model,
    tokens: totals.tokens,
    promptTokens: totals.promptTokens,
    attempts: totals.attempts,
    usageAvailable: totals.available,
    costMicrousd: totals.cost,
  };
}

async function runSingleCandidate(
  env: Env,
  input: GenerateInput,
  selected: string,
  deadlineMs: number,
  totals: GenerateTotals,
): Promise<{ readonly result: ModelResult; readonly stop: boolean }> {
  const timeoutMs = Math.max(1000, Math.min(840_000, deadlineMs - nowMs()));
  const request = modelRequest(
    userTurn(input.user, input.preface ?? ''),
    {
      model: selected,
      instructions: instructions({ text: input.system, cache: true }),
      outputSchemaJson: input.responseSchema == null ? '' : JSON.stringify(input.responseSchema),
    },
    timeoutMs,
  );
  totals.attempts += 1;
  try {
    const answer = await routerClient(env, deadlineMs, timeoutMs + 5000).generate(request);
    const { error: refusal, usage } = answer;
    if (usage !== undefined) {
      totals.tokens += usage.inputTokens + usage.outputTokens;
      totals.promptTokens += usage.inputTokens;
    }
    totals.available = totals.available && usage !== undefined && usage.available;
    const estimate = usage?.estimatedCostMicrousd ?? null;
    totals.cost = totals.cost === null || estimate === null ? null : totals.cost + estimate;
    totals.retryAfter = Math.max(totals.retryAfter, refusal?.retryAfterSeconds ?? 0);
    const code = refusal === undefined ? null : classifyRefusalReason(refusal.reason);
    const ok = refusal === undefined;
    const result: ModelResult = {
      verdict: { ok, code, retryAfter: totals.retryAfter },
      text: answer.output,
      model: answer.model || selected,
      tokens: totals.tokens,
      promptTokens: totals.promptTokens,
      attempts: totals.attempts,
      usageAvailable: totals.available,
      costMicrousd: totals.cost,
    };
    return { result, stop: ok || code === Code.LLM_REQUEST_REJECTED };
  } catch (rawError) {
    const error = mapClientError(rawError);
    const rejected = REJECTED_CODES.has(error.code);
    totals.available = totals.available && rejected;
    totals.cost = rejected ? totals.cost : null;
    return { result: failureResult(selected, classifyErrorCode(error.code), totals), stop: rejected };
  }
}

export async function generate(env: Env, input: GenerateInput): Promise<ModelResult> {
  if (input.deadlineMs <= nowMs()) {
    return failureResult(input.model, Code.SUMMARY_FAILED, {
      tokens: 0,
      promptTokens: 0,
      attempts: 0,
      available: true,
      cost: 0,
      retryAfter: 0,
    });
  }
  const deadlineMs = Math.min(input.deadlineMs, nowMs() + integer(env, 'MODEL_TIMEOUT_MS', 180_000));
  const candidates = [...new Set([input.model, ...(input.fallbackModels ?? [])])];
  const totals: GenerateTotals = {
    tokens: 0,
    promptTokens: 0,
    attempts: 0,
    available: true,
    cost: 0,
    retryAfter: 0,
  };
  let result = failureResult(input.model, Code.SUMMARY_FAILED, { ...totals, available: false });
  for (const selected of candidates) {
    if (deadlineMs <= nowMs()) break;
    const step = await runSingleCandidate(env, input, selected, deadlineMs, totals);
    result = step.result;
    if (step.stop) break;
  }
  return result;
}
