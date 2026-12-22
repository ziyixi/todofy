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
import { DAY, CONTENT_DAYS, timestamp, type Store } from './store.ts';
import { admit, callerBudget, callOverBound, providerStop, type Budget, type SpendProvider } from './budget.ts';
import type { Claim } from './private-holds.ts';
import {
  validateConfig,
  outputProblem,
  providerOutputSchema,
  callerOutput,
  budget,
  MAX_INPUT_BYTES,
} from './schema.ts';
import {
  callerModels,
  keepsContent,
  privateCaller,
  providerFor,
  routeFor,
  CALLER_MAX_OUTPUT_TOKENS,
  CONSOLE_ONLY_EFFORTS,
  type CatalogRoute,
} from './catalog.ts';
import { executorClient } from './executor.ts';
import { generateClaude, type ClaudeHistory } from './providers/claude.ts';
import { generateGemini } from './providers/gemini.ts';
import { generateOpenAI } from './providers/openai.ts';
import { estimateCostMicrousd, reservedCostMicrousd } from './providers/pricing.ts';
import { estimateTokens } from './providers/usage.ts';
import { timedOut } from './providers/common.ts';
import { Code, RpcError, invalid } from './errors.ts';
import { pictureTokens, validatePictures } from './pictures.ts';
import type { Env, ProviderResult } from './types.ts';

/** A conversation's stored settings: its caller, the request that created it and when it expires. */
export interface Context {
  app: string;
  request: CreateConversationRequest;
  expireMs: number;
}

const PROVIDER_LABELS: Record<SpendProvider, string> = { openai: 'OpenAI', anthropic: 'Anthropic', gemini: 'Gemini' };

export function spendProvider(provider: string): SpendProvider | null {
  return provider === 'openai' || provider === 'anthropic' || provider === 'gemini' ? provider : null;
}

export interface SpendHooks {
  readMonthCost(provider: SpendProvider, started: number, monthSuffix: string): Promise<number>;
  /** The caller's own recorded estimate for the month over every limited provider (its cap's spend). */
  readCallerMonthCost(started: number, monthSuffix: string): Promise<number>;
  /** The caller's ordinary calls running now (its in-flight limit's count). */
  readInflight(started: number): Promise<number>;
  /**
   * Runs the admission and registration of a limited call (`claim`) so that two of the caller's calls cannot both pass
   * on the same count; returns a release for a count kept in memory (the private route's, private-holds.ts).
   */
  admitting<T>(claim: Claim, work: () => Promise<T>): Promise<{ value: T; release: () => void }>;
  recordMonthCost(
    provider: SpendProvider,
    monthSuffix: string,
    cost: number,
    recordedInD1: boolean,
  ): Promise<void> | void;
  /** Moves the month's cached estimates by `delta` (a settled batch's usage minus its reservation), if that month's. */
  adjustMonthCost?(provider: SpendProvider, monthSuffix: string, delta: number): void;
  /** Whether this call may record its cost now: false when a later request has already booked it (private-holds.ts). */
  books(): boolean;
  /** Whether the caller has stopped waiting: nobody reads the answer any more (the private route's requests only). */
  gone(): boolean;
}

/** The refusal of a call whose caller left before it reached a provider: it costs nothing. */
export function callerGone(): RpcError {
  return new RpcError(Code.CANCELLED, 'MODEL_CANCELLED', 'The caller left before the call was sent.');
}

/**
 * A private caller's output cap: a dense passage's reading, thinking included, runs past 8,192 tokens (owner
 * 2026-12-12: the private jobs' claims-first reading).
 */
const PRIVATE_MAX_OUTPUT_TOKENS = 16_000;

const FEATURE = /^(?=.{3,64}$)[a-z][a-z0-9-]*\.[a-z][a-z0-9-]*$/;

export function validateStandaloneGenerate(req: GenerateRequest, app: string): void {
  const policy = privateCaller(app);
  if (policy) {
    if (
      req.conversation ||
      req.allowFallback ||
      !Number.isInteger(req.maxOutputTokens) ||
      req.maxOutputTokens < 128 ||
      req.maxOutputTokens > PRIVATE_MAX_OUTPUT_TOKENS
    )
      invalid(
        'INVALID_PARAMETER',
        `Use one independent generation with an output token cap between 128 and ${String(PRIVATE_MAX_OUTPUT_TOKENS)}.`,
      );
    if (!policy.generateModels.has(req.model))
      throw new RpcError(
        Code.PERMISSION_DENIED,
        'MODEL_NOT_ALLOWED',
        'This caller may use only its allowlisted models.',
      );
  }
  if (req.feature && !FEATURE.test(req.feature))
    invalid('INVALID_PARAMETER', 'Name a feature <app>.<feature>, in lower case and at most 64 characters.');
  if (!req.input || new TextEncoder().encode(req.input).length > MAX_INPUT_BYTES)
    invalid('INVALID_INPUT', 'Input is empty or exceeds 2 MiB.');
  validatePictures(req);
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
  /** Ends the call's in-flight count where admission keeps it in memory; called once its cost is recorded. */
  release: () => void;
}

/** What a running request is: its name, model and caller, the route's provider, when it started, and whether a batch. */
export interface RunningRequest {
  name: string;
  model: string;
  app: string;
  provider: string;
  started: number;
  batch: boolean;
  /** What the caller asked it for; empty when it did not say. */
  feature: string;
}

/** A running generation's answer and record, before any provider result. */
export function running(request: RunningRequest): Pick<Begun, 'value' | 'trace'> {
  const { name, model, app, provider, started, batch, feature } = request;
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
    contentAvailable: keepsContent(app),
    batch,
    feature,
  });
  return { value, trace };
}

/** A limited call's caller and spend facts for checkCaller: `reservation` is a reserved call's most cost. */
export interface CallerCheck {
  budget: Budget;
  app: string;
  provider: SpendProvider;
  accountMonthCost: number;
  started: number;
  monthSuffix: string;
  reservation?: number;
}

/** How long a caller at its in-flight limit waits before trying again. */
const INFLIGHT_RETRY_SECONDS = 30;

/**
 * The caller's own stops, after the provider limit (contracts/model-budget-v1): a caller with a yield level
 * yields once the account's recorded Anthropic estimate for the month reaches it (the other apps keep the rest); every
 * caller stops at its monthly cap, and an ordinary call also waits while the caller's in-flight limit of calls run. A
 * reserved call (`reservation`, a private batch) must fit under the cap whole and takes no in-flight slot. The stops are
 * RESOURCE_EXHAUSTED until the UTC month ends; the in-flight wait is RESOURCE_EXHAUSTED with a short retry-after.
 */
export async function checkCaller(hooks: SpendHooks, call: CallerCheck): Promise<void> {
  const { budget: limits, app, provider, accountMonthCost, started, monthSuffix, reservation } = call;
  const own = callerBudget(limits, app, started);
  if (
    own.yieldAnthropicMicrousd !== null &&
    provider === 'anthropic' &&
    accountMonthCost + (reservation ?? 0) >= own.yieldAnthropicMicrousd
  )
    throw new RpcError(
      Code.RESOURCE_EXHAUSTED,
      'CALLER_YIELDED',
      'This caller yields to the other apps for the rest of the UTC month.',
    );
  const spent = await hooks.readCallerMonthCost(started, monthSuffix);
  const inflight = reservation === undefined ? await hooks.readInflight(started) : 0;
  const verdict = admit(own.capMicrousd, own.inflight, spent, inflight, reservation);
  if (verdict === 'CALLER_SPEND_LIMIT')
    throw new RpcError(
      Code.RESOURCE_EXHAUSTED,
      'CALLER_SPEND_LIMIT',
      'This caller has reached its monthly usage limit.',
    );
  if (verdict === 'CALLER_INFLIGHT_LIMIT')
    throw new RpcError(
      Code.RESOURCE_EXHAUSTED,
      'CALLER_INFLIGHT_LIMIT',
      'This caller already has its limit of model calls running; retry shortly.',
      { headers: { 'retry-after': String(INFLIGHT_RETRY_SECONDS) } },
    );
}

/**
 * Runs `work` after every earlier admission of the same key has settled: admission reads counts across awaits, so two
 * of a caller's calls admitted at once would otherwise both pass on the same count. Only for a Durable Object's own
 * `chains`: in a stateless Worker a request whose caller has gone ends, and its promise never settles for the others.
 */
export async function serialized<T>(
  chains: Map<string, Promise<unknown>>,
  key: string,
  work: () => Promise<T>,
): Promise<T> {
  const run = (chains.get(key) ?? Promise.resolve()).catch(() => undefined).then(work);
  const tail = run.catch(() => undefined);
  chains.set(key, tail);
  try {
    return await run;
  } finally {
    if (chains.get(key) === tail) chains.delete(key);
  }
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
  const { effective, req, context, app, store, spendHooks } = call;
  validateConfig(effective);
  const route = routeFor(effective.model);
  allowModel(app, effective.model, effective.effort, effective.maxOutputTokens);
  const started = Date.now();
  const timeout = budget(req.timeoutMs);
  // A batch turn's deadline is its context's; its own timeout covers only the submission.
  const duration = context?.request.batch
    ? context.expireMs - started
    : Math.min(timeout, context ? context.expireMs - started : 840000);
  const limited = spendProvider(route.provider);
  const spendMonthSuffix = limited ? new Date(started).toISOString().slice(0, 7) : null;
  const { value, trace } = running({
    name: `requests/${crypto.randomUUID()}`,
    model: effective.model,
    app,
    provider: route.provider,
    started,
    batch: context?.request.batch ?? false,
    feature: req.feature,
  });
  const register = () =>
    admitAndRegister({ app, limited, started, spendMonthSuffix, effective, trace, store, spendHooks });
  let release = (): void => undefined;
  if (limited) {
    const claim = { provider: limited, until: started + duration, most: mostMicrousd(effective, route), trace };
    ({ release } = await spendHooks.admitting(claim, register));
  } else await register();
  return { effective, app, route, started, duration, limited, spendMonthSuffix, value, trace, release };
}

/** What admitting and registering a generation reads: its caller, provider, month and running record. */
interface Admission {
  app: string;
  limited: SpendProvider | null;
  started: number;
  spendMonthSuffix: string | null;
  effective: GenerateRequest;
  trace: RequestRecord;
  store: Store;
  spendHooks: SpendHooks;
}

/** The provider's monthly stop and the caller's own stops, then the running request row (none for a private caller). */
async function admitAndRegister(admission: Admission): Promise<void> {
  const { app, limited, started, spendMonthSuffix, effective, trace, store, spendHooks } = admission;
  if (limited && spendMonthSuffix !== null) {
    const limits = await store.budget();
    const monthCost = await spendHooks.readMonthCost(limited, started, spendMonthSuffix);
    if (monthCost >= providerStop(limits, limited, started))
      throw new RpcError(
        Code.RESOURCE_EXHAUSTED,
        'MODEL_SPEND_LIMIT',
        `The Router monthly estimated ${PROVIDER_LABELS[limited]} usage limit has been reached.`,
      );
    await checkCaller(spendHooks, {
      budget: limits,
      app,
      provider: limited,
      accountMonthCost: monthCost,
      started,
      monthSuffix: spendMonthSuffix,
    });
  }
  if (privateCaller(app) === null) {
    try {
      await store.start(trace, effective);
    } catch {
      throw new RpcError(Code.UNAVAILABLE, 'MODEL_STORAGE_UNAVAILABLE', 'The request could not be registered.');
    }
  }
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

/** Error codes of a call the provider did not charge: it never reached the provider, or was refused before generating. */
const UNCHARGED_CODES: ReadonlySet<number> = new Set([
  Code.INVALID_ARGUMENT,
  Code.FAILED_PRECONDITION,
  Code.UNAUTHENTICATED,
  Code.PERMISSION_DENIED,
  Code.RESOURCE_EXHAUSTED,
]);

/** The most a call should cost (pricing.ts reservedCostMicrousd), from its text's and pictures' tokens and its output cap. */
function mostMicrousd(effective: GenerateRequest, route: CatalogRoute): number {
  const text = [effective.input, effective.outputSchemaJson, ...effective.instructions.map((block) => block.text)].join(
    '\n',
  );
  const cap = effective.maxOutputTokens || (route.provider === 'anthropic' && effective.conversation ? 64_000 : 16_384);
  return reservedCostMicrousd(effective.model, estimateTokens(text) + pictureTokens(effective), cap) ?? 0;
}

/**
 * What an ended call counts against its month: its estimate; for a call that may have run without one (usage unknown
 * or unpriced, `known` false), the most it should cost; nothing for a call the provider never ran.
 */
function spentMicrousd({ value, effective, route }: Begun): { cost: number; known: boolean } {
  const cost = value.usage?.estimatedCostMicrousd;
  if (cost !== undefined) return { cost, known: true };
  if (value.error && UNCHARGED_CODES.has(value.error.code)) return { cost: 0, known: true };
  return { cost: mostMicrousd(effective, route), known: false };
}

/**
 * The record of a private call whose usage stays unknown: the most it should cost, marked as an estimate by the usage
 * that stays unavailable and, for a failed call, by its error's message.
 */
export function estimated(value: Generation, most: number): Generation {
  const { error } = value;
  return create(GenerationSchema, {
    ...value,
    usage: { ...(value.usage ?? create(UsageSchema)), estimatedCostMicrousd: most },
    ...(error ? { error: { ...error, message: `${error.message} (cost: the reserved amount, an estimate)` } } : {}),
  });
}

/** Whether the provider surely ran an ended call of unknown usage: it answered, or the call's time was over first. */
function ranUnreported(value: Generation): boolean {
  return !value.error || value.error.code === Code.DEADLINE_EXCEEDED;
}

/** Records a settled ordinary call that cost more than its caller's per-call bound (budget.ts callOverBound). */
async function recordOverBound(
  store: Store,
  call: { app: string; cost: number; started: number; month: string },
): Promise<void> {
  try {
    const bound = callOverBound(await store.budget(), call.app, call.cost, call.started);
    if (bound !== null)
      await store.recordPremiseBreach({
        month: call.month,
        app: call.app,
        kind: 'call',
        costMicrousd: call.cost,
        boundMicrousd: bound,
      });
  } catch {
    // Evidence only: an unreadable budget or a failed write never changes the call's answer.
  }
}

/** Records the ended request and its cost, once, and answers the caller. */
export async function completeGeneration(begun: Begun, store: Store, spendHooks: SpendHooks): Promise<Generation> {
  const { value, trace, app, limited, spendMonthSuffix } = begun;
  if (!spendHooks.books()) return value;
  const { cost, known } = spentMicrousd(begun);
  // A private call has only this isolate's memory beside D1: one that ran, or whose caller has gone, gets its own row at
  // the reserved amount. Other failures of unknown usage, like an unavailable provider's, count in memory only.
  const gone = spendHooks.gone();
  const estimate = !known && cost > 0 && privateCaller(app) !== null && (gone || ranUnreported(value));
  if (value.error) {
    value.output = '';
    trace.state = value.error.code === Code.CANCELLED ? 'cancelled' : 'failed';
  } else {
    trace.state = 'succeeded';
  }
  trace.generation = estimate ? estimated(value, cost) : value;
  trace.completedAt = timestamp(Date.now());
  trace.durationMs = Date.now() - begun.started;
  const recordedInD1 = privateCaller(app)
    ? await store.finishPrivate(trace, gone || estimate)
    : await store.finish(trace, begun.effective);
  if (limited && spendMonthSuffix !== null) {
    if (cost > 0)
      await spendHooks.recordMonthCost(limited, spendMonthSuffix, cost, recordedInD1 && (known || estimate));
    // contracts/model-budget-v1's per-call premise, on a known estimate only (a reserved amount
    // is a most, not a cost): a breach is evidence, never the call's fault.
    if (known && cost > 0) await recordOverBound(store, { app, cost, started: begun.started, month: spendMonthSuffix });
  }
  return value;
}

/** Runs one generation to its end under `controller`, which the generation's deadline aborts. */
export async function executeGeneration(call: GenerationCall, controller: AbortController): Promise<Generation> {
  const { effective, req, context, app, env, store, spendHooks } = call;
  const begun = await beginGeneration(call);
  if (spendHooks.gone()) {
    begun.release();
    throw callerGone();
  }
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
  try {
    return await completeGeneration(begun, store, spendHooks);
  } finally {
    begun.release();
  }
}

/**
 * What a caller may ask for: its own models (catalog.ts callerModels) and, for every caller but the owner's console, no
 * xhigh or max effort and at most CALLER_MAX_OUTPUT_TOKENS output tokens. Refused before anything is registered.
 */
export function allowModel(app: string, model: string, effort = '', maxOutputTokens = 0): void {
  const models = callerModels(app);
  if (models === null) return;
  if (!models.has(model))
    throw new RpcError(Code.PERMISSION_DENIED, 'MODEL_NOT_ALLOWED', 'This caller may use only its allowlisted models.');
  if (CONSOLE_ONLY_EFFORTS.has(effort) || maxOutputTokens > CALLER_MAX_OUTPUT_TOKENS)
    throw new RpcError(
      Code.PERMISSION_DENIED,
      'MODEL_NOT_ALLOWED',
      `This caller may not use xhigh or max effort or more than ${String(CALLER_MAX_OUTPUT_TOKENS)} output tokens.`,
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
