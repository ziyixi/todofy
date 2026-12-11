/**
 * One generation from request to record: the request and monthly spend checks, the running request row, the provider
 * call within the generation's deadline, the answer's format check, and the ended record with its cost.
 */
import { create } from '@ziyixi/proto/protobuf';
import { RpcStatusError, HttpResponseError } from '@ziyixi/proto/http-client';
import {
  GenerationSchema,
  ModelErrorSchema,
  UsageSchema,
  ObservationsSchema,
  type GenerateRequest,
  type Generation,
  type CreateConversationRequest,
} from '@ziyixi/proto/modelrouter/inference/v1/inference_pb';
import { RequestRecordSchema, type RequestRecord } from '@ziyixi/proto/modelrouter/inference/v1/console_pb';
import { DAY, CONTENT_DAYS, timestamp, type Store, type SpendProvider } from './store.ts';
import {
  validateConfig,
  outputProblem,
  providerOutputSchema,
  callerOutput,
  budget,
  MAX_INPUT_BYTES,
} from './schema.ts';
import { privateCaller, providerFor, routeFor, type CatalogRoute } from './catalog.ts';
import { executorClient } from './executor.ts';
import { generateClaude, type ClaudeHistory } from './providers/claude.ts';
import { generateGemini } from './providers/gemini.ts';
import { generateOpenAI } from './providers/openai.ts';
import { estimateCostMicrousd } from './providers/pricing.ts';
import { timedOut } from './providers/common.ts';
import { Code, RpcError, invalid } from './errors.ts';
import type { Env, ProviderResult } from './types.ts';

/** A conversation's stored settings: its caller, the request that created it and when it expires. */
export interface Context {
  app: string;
  request: CreateConversationRequest;
  expireMs: number;
}

/** The API providers whose recorded UTC-month estimate stops new calls at a configured amount. */
const SPEND_LIMITS: Record<
  SpendProvider,
  { variable: 'OPENAI_MONTHLY_LIMIT_USD' | 'ANTHROPIC_MONTHLY_LIMIT_USD'; fallbackUsd: number; label: string }
> = {
  openai: { variable: 'OPENAI_MONTHLY_LIMIT_USD', fallbackUsd: 80, label: 'OpenAI' },
  anthropic: { variable: 'ANTHROPIC_MONTHLY_LIMIT_USD', fallbackUsd: 150, label: 'Anthropic' },
};

export function spendProvider(provider: string): SpendProvider | null {
  return provider === 'openai' || provider === 'anthropic' ? provider : null;
}

/** The limit in microusd: the configured amount, or the provider's fallback when it is missing or not positive. */
export function spendLimitMicrousd(env: Env, provider: SpendProvider): number {
  const { variable, fallbackUsd } = SPEND_LIMITS[provider];
  const configured = Number(env[variable] ?? fallbackUsd);
  return (Number.isFinite(configured) && configured > 0 ? configured : fallbackUsd) * 1_000_000;
}

export interface SpendHooks {
  readMonthCost(provider: SpendProvider, started: number, monthSuffix: string): Promise<number>;
  /** The caller's own recorded estimate for the month (private callers with a monthly limit). */
  readCallerMonthCost?(provider: SpendProvider, started: number, monthSuffix: string): Promise<number>;
  recordMonthCost(
    provider: SpendProvider,
    monthSuffix: string,
    cost: number,
    recordedInD1: boolean,
  ): Promise<void> | void;
  /** Moves the month's cached estimates by `delta` (a settled batch's usage minus its reservation), if that month's. */
  adjustMonthCost?(provider: SpendProvider, monthSuffix: string, delta: number): void;
}

export function validateStandaloneGenerate(req: GenerateRequest, app: string): void {
  const policy = privateCaller(app);
  if (policy) {
    if (
      req.conversation ||
      req.allowFallback ||
      !Number.isInteger(req.maxOutputTokens) ||
      req.maxOutputTokens < 128 ||
      req.maxOutputTokens > 8192
    )
      invalid('INVALID_PARAMETER', 'Use one independent generation with an output token cap between 128 and 8192.');
    if (!policy.generateModels.has(req.model))
      throw new RpcError(
        Code.PERMISSION_DENIED,
        'MODEL_NOT_ALLOWED',
        'This caller may use only its allowlisted models.',
      );
  }
  if (!req.input || new TextEncoder().encode(req.input).length > MAX_INPUT_BYTES)
    invalid('INVALID_INPUT', 'Input is empty or exceeds 2 MiB.');
}

/** A registered generation: what settling and finishing it need. */
export interface Begun {
  effective: GenerateRequest;
  app: string;
  route: CatalogRoute;
  started: number;
  duration: number;
  limited: SpendProvider | null;
  spendMonthSuffix: string | null;
  value: Generation;
  trace: RequestRecord;
}

/** What a running request is: its name, model and caller, the route's provider, when it started, and whether a batch. */
export interface RunningRequest {
  name: string;
  model: string;
  app: string;
  provider: string;
  started: number;
  batch: boolean;
}

/** A running generation's answer and record, before any provider result. */
export function running(request: RunningRequest): Pick<Begun, 'value' | 'trace'> {
  const { name, model, app, provider, started, batch } = request;
  const value = create(GenerationSchema, {
    name,
    model,
    usage: { billingKind: provider === 'codex' ? 'subscription' : 'api' },
  });
  const trace = create(RequestRecordSchema, {
    generation: value,
    app,
    provider: providerFor(model),
    state: 'running',
    startedAt: timestamp(started),
    contentExpireTime: timestamp(started + CONTENT_DAYS * DAY),
    contentAvailable: privateCaller(app) === null,
    batch,
  });
  return { value, trace };
}

/**
 * A private caller's own stops, after the provider limit: it yields once the account's recorded Anthropic estimate for
 * the month reaches its yield level (the other apps keep the rest), and stops at its own monthly limit. Both are
 * RESOURCE_EXHAUSTED until the UTC month ends; the caller's own budget and retries stay in the caller.
 */
export async function checkCallerSpend(
  policy: ReturnType<typeof privateCaller>,
  provider: SpendProvider,
  accountMonthCost: number,
  callerMonthCost: () => Promise<number>,
): Promise<void> {
  if (!policy) return;
  if (
    policy.yieldAnthropicUsd !== null &&
    provider === 'anthropic' &&
    accountMonthCost >= policy.yieldAnthropicUsd * 1_000_000
  )
    throw new RpcError(
      Code.RESOURCE_EXHAUSTED,
      'CALLER_YIELDED',
      'This caller yields to the other apps for the rest of the UTC month.',
    );
  if (policy.monthlyLimitUsd !== null && (await callerMonthCost()) >= policy.monthlyLimitUsd * 1_000_000)
    throw new RpcError(
      Code.RESOURCE_EXHAUSTED,
      'CALLER_SPEND_LIMIT',
      'This caller has reached its monthly usage limit.',
    );
}

/**
 * One generation's inputs: the request as run (a context turn's carries the context's settings), the caller's own
 * request, the context it belongs to, the caller, and the Worker's bindings, store and spend hooks.
 */
export interface GenerationCall {
  effective: GenerateRequest;
  req: GenerateRequest;
  context: Context | undefined;
  app: string;
  env: Env;
  store: Store;
  spendHooks: SpendHooks;
}

/** Checks the request and the monthly spend, then registers the running request. */
export async function beginGeneration(call: GenerationCall): Promise<Begun> {
  const { effective, req, context, app, env, store, spendHooks } = call;
  validateConfig(effective);
  const route = routeFor(effective.model);
  allowModel(app, route.provider);
  const started = Date.now();
  const timeout = budget(req.timeoutMs);
  // A batch turn's deadline is its context's; its own timeout covers only the submission.
  const duration = context?.request.batch
    ? context.expireMs - started
    : Math.min(timeout, context ? context.expireMs - started : 840000);
  const limited = spendProvider(route.provider);
  let spendMonthSuffix: string | null = null;
  if (limited) {
    spendMonthSuffix = new Date(started).toISOString().slice(0, 7);
    const monthCost = await spendHooks.readMonthCost(limited, started, spendMonthSuffix);
    if (monthCost >= spendLimitMicrousd(env, limited))
      throw new RpcError(
        Code.RESOURCE_EXHAUSTED,
        'MODEL_SPEND_LIMIT',
        `The Router monthly estimated ${SPEND_LIMITS[limited].label} usage limit has been reached.`,
      );
    const monthSuffix = spendMonthSuffix;
    await checkCallerSpend(
      privateCaller(app),
      limited,
      monthCost,
      async () => (await spendHooks.readCallerMonthCost?.(limited, started, monthSuffix)) ?? 0,
    );
  }
  const { value, trace } = running({
    name: `requests/${crypto.randomUUID()}`,
    model: effective.model,
    app,
    provider: route.provider,
    started,
    batch: context?.request.batch ?? false,
  });
  if (privateCaller(app) === null) {
    try {
      await store.start(trace, effective);
    } catch {
      throw new RpcError(Code.UNAVAILABLE, 'MODEL_STORAGE_UNAVAILABLE', 'The request could not be registered.');
    }
  }
  return { effective, app, route, started, duration, limited, spendMonthSuffix, value, trace };
}

/** The provider's result as the caller's answer: its output checked against the requested format. */
export function settle(begun: Begun, result: ProviderResult): void {
  const { effective, route } = begun;
  begun.value = create(GenerationSchema, {
    name: begun.value.name,
    model: route.provider === 'openai' ? effective.model : result.reportedModel || route.upstreamModel,
    output: result.error ? result.output : callerOutput(effective.outputSchemaJson, result.output),
    usage: create(UsageSchema, result.usage),
    observations: create(ObservationsSchema, result.observations),
    contributingModels: result.contributingModels ?? [],
    ...(result.error ? { error: create(ModelErrorSchema, result.error) } : {}),
  });
  begun.trace.reportedModel = result.reportedModel;
  const problem = begun.value.error ? null : outputProblem(effective, begun.value.output);
  if (problem !== null) {
    begun.value.error = create(ModelErrorSchema, {
      code: Code.INTERNAL,
      reason: 'MODEL_INVALID_ANSWER',
      message: `The model did not return the requested output format. ${problem}`.slice(0, 1000),
    });
  }
}

/** An exception during a provider call as the caller's model error. */
export function errorOf(error: unknown, signal: AbortSignal): ReturnType<typeof create<typeof ModelErrorSchema>> {
  let code: Code = Code.INTERNAL;
  let reason = 'MODEL_INTERNAL';
  let message = 'The model execution did not complete.';
  if (signal.aborted && timedOut(signal)) {
    code = Code.DEADLINE_EXCEEDED;
    reason = 'MODEL_TIMEOUT';
    message = 'The model exceeded its time budget.';
  } else if (signal.aborted) {
    code = Code.CANCELLED;
    reason = 'MODEL_CANCELLED';
    message = 'The context was closed during this turn.';
  } else if (error instanceof RpcError) {
    code = error.code;
    reason = error.reason;
  } else if (error instanceof RpcStatusError || error instanceof HttpResponseError) {
    code = error instanceof RpcStatusError ? Code[error.status.status ?? 'UNAVAILABLE'] : Code.UNAVAILABLE;
    if (error instanceof RpcStatusError && error.status.reason) reason = error.status.reason;
    else if (code === Code.UNAUTHENTICATED || code === Code.PERMISSION_DENIED) reason = 'MODEL_AUTH';
    else if (code === Code.RESOURCE_EXHAUSTED) reason = 'MODEL_QUOTA';
    else reason = 'MODEL_UNAVAILABLE';
  }
  return create(ModelErrorSchema, { code, reason, message });
}

/** Records the ended request and its cost, and answers the caller. */
export async function completeGeneration(begun: Begun, store: Store, spendHooks: SpendHooks): Promise<Generation> {
  const { value, trace, app, limited, spendMonthSuffix } = begun;
  if (value.error) {
    value.output = '';
    trace.state = value.error.code === Code.CANCELLED ? 'cancelled' : 'failed';
  } else {
    trace.state = 'succeeded';
  }
  trace.generation = value;
  trace.completedAt = timestamp(Date.now());
  trace.durationMs = Date.now() - begun.started;
  const cost = spendMonthSuffix !== null ? (value.usage?.estimatedCostMicrousd ?? 0) : 0;
  let recordedInD1 = true;
  if (privateCaller(app)) {
    recordedInD1 = await store.finishPrivate(trace);
  } else {
    await store.finish(trace, begun.effective);
  }
  if (limited && spendMonthSuffix !== null && cost > 0) {
    await spendHooks.recordMonthCost(limited, spendMonthSuffix, cost, recordedInD1);
  }
  return value;
}

/** Runs one generation to its end under `controller`, which the generation's deadline aborts. */
export async function executeGeneration(call: GenerationCall, controller: AbortController): Promise<Generation> {
  const { effective, req, context, app, env, store, spendHooks } = call;
  const begun = await beginGeneration(call);
  const { route, started, duration } = begun;
  const providerRequest = { ...effective, outputSchemaJson: providerOutputSchema(effective.outputSchemaJson) };
  const timer = setTimeout(() => {
    controller.abort(new DOMException('The model exceeded its time budget.', 'TimeoutError'));
  }, duration);
  try {
    let result: ProviderResult;
    if (route.provider === 'codex') {
      const answer = await executorClient(env, controller.signal).generate({
        ...(req.conversation ? req : providerRequest),
        timeoutMs: duration,
      });
      result = {
        output: answer.output,
        reportedModel: '',
        usage: answer.usage ?? create(UsageSchema, { billingKind: 'subscription' }),
        observations: answer.observations ?? { searched: false, openedUrls: [] },
        ...(answer.error ? { error: { ...answer.error } } : {}),
      };
      result.usage.estimatedCostMicrousd = estimateCostMicrousd(route.upstreamModel, result.usage);
    } else {
      const providerContext = {
        env,
        caller: app,
        route,
        signal: controller.signal,
        deadlineMs: started + duration,
        fetcher: (input: RequestInfo | URL, init?: RequestInit) => fetch(input, init),
      };
      if (route.provider === 'anthropic' && context && req.conversation) {
        // A Claude context keeps its earlier turns in the private body bucket; the provider gets them back unchanged.
        const history = await readHistory(env, req.conversation);
        const answer = await generateClaude(providerRequest, providerContext, {
          history,
          webResearch: context.request.webResearch,
        });
        if (answer.history) await writeHistory(env, req.conversation, answer.history);
        result = answer;
      } else {
        const provider =
          route.provider === 'openai'
            ? generateOpenAI
            : route.provider === 'anthropic'
              ? generateClaude
              : generateGemini;
        result = await provider(providerRequest, providerContext);
      }
    }
    settle(begun, result);
  } catch (error) {
    begun.value.error = errorOf(error, controller.signal);
  } finally {
    clearTimeout(timer);
  }
  return completeGeneration(begun, store, spendHooks);
}

/** The external Newsletter token reaches only the research providers: subscription Codex and the Claude API. */
export function allowModel(app: string, provider: string): void {
  if (app === 'newsletter' && provider !== 'codex' && provider !== 'anthropic')
    throw new RpcError(
      Code.PERMISSION_DENIED,
      'MODEL_NOT_ALLOWED',
      'This caller may use only Codex and Claude models.',
    );
}

/** A Claude context's turns, in the private body bucket under the context's own name (its lifecycle expires them too). */
export function historyKey(name: string): string {
  return `${name}.json`;
}
export async function readHistory(env: Env, name: string): Promise<ClaudeHistory> {
  let object: R2ObjectBody | null;
  try {
    object = await env.REQUEST_BODIES.get(historyKey(name));
  } catch {
    throw new RpcError(Code.UNAVAILABLE, 'MODEL_STORAGE_UNAVAILABLE', 'The context could not be read.');
  }
  if (object === null) return { messages: [] };
  try {
    return await object.json<ClaudeHistory>();
  } catch {
    throw new RpcError(Code.UNAVAILABLE, 'MODEL_STORAGE_UNAVAILABLE', 'The context could not be read.');
  }
}
export async function writeHistory(env: Env, name: string, history: ClaudeHistory): Promise<void> {
  try {
    await env.REQUEST_BODIES.put(historyKey(name), JSON.stringify(history), {
      httpMetadata: { contentType: 'application/json' },
    });
  } catch {
    throw new RpcError(Code.UNAVAILABLE, 'MODEL_STORAGE_UNAVAILABLE', 'The context could not be saved.');
  }
}
