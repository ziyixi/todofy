/**
 * Model work and bounded backup steps run in the DO's execution budget. The object also keeps the run ledger of
 * ops.catalog.v1 (ops-catalog.ts): Home's backup_now runs a manual copy with the daily copy's steps from the same Alarm.
 * After a daily copy completes, the same Alarm deletes the copies the code no longer keeps (backup.ts planDailyPrune), a
 * bounded batch per step once no job is copying; once that is done too, it runs the monthly restore drill (backup.ts
 * drillTurn) a page per step.
 */
import { DurableObject } from 'cloudflare:workers';
import { create } from '@ziyixi/proto/protobuf';
import { EmptySchema } from '@ziyixi/proto/protobuf/wkt';
import { HttpTranscoder } from '@ziyixi/proto/http-transcoder';
import { matchTemplate, splitPath } from '@ziyixi/proto/http-path';
import { RpcStatusError, HttpResponseError } from '@ziyixi/proto/http-client';
import {
  ModelService,
  GenerationSchema,
  GenerateRequestSchema,
  ModelErrorSchema,
  EmbeddingSchema,
  UsageSchema,
  ObservationsSchema,
  ListModelsResponseSchema,
  BatchSchema,
  BatchResultSchema,
  type Batch,
  type CreateBatchRequest,
  type GenerateRequest,
  type Generation,
  type CreateConversationRequest,
  type EmbedRequest,
} from '@ziyixi/proto/modelrouter/inference/v1/inference_pb';
import {
  ConsoleService,
  RequestRecordSchema,
  type RequestRecord,
} from '@ziyixi/proto/modelrouter/inference/v1/console_pb';
import { Store, DAY, CONTENT_DAYS, pendingPrivateCost, timestamp, type BatchRow } from './store.ts';
import {
  admit,
  callerBudget,
  callOverBound,
  PROVIDER_STOP_MICROUSD,
  SPEND_PROVIDERS,
  type SpendProvider,
} from './budget.ts';
import {
  validateConfig,
  outputProblem,
  providerOutputSchema,
  callerOutput,
  budget,
  lifetime,
  MAX_INPUT_BYTES,
} from './schema.ts';
import {
  callerModels,
  keepsContent,
  modelCatalog,
  privateCaller,
  providerFor,
  routeFor,
  CALLER_MAX_OUTPUT_TOKENS,
  CONSOLE_APP,
  CONSOLE_ONLY_EFFORTS,
  PRIVATE_INFERENCE_APP,
  type CatalogRoute,
} from './catalog.ts';
import { executorClient } from './executor.ts';
import {
  advanceClaudeBatch,
  cancelClaudeBatch,
  generateClaude,
  readClaudeEntries,
  submitClaudeBatch,
  submitClaudeEntries,
  type ClaudeEntryResult,
  type ClaudeHistory,
  type ClaudeResult,
  type ClaudeTurn,
} from './providers/claude.ts';
import { generateGemini } from './providers/gemini.ts';
import { generateOpenAI } from './providers/openai.ts';
import { embedWorkersAI } from './providers/workers-ai.ts';
import { batchReservationMicrousd, estimateCostMicrousd, reservedCostMicrousd } from './providers/pricing.ts';
import { addUsage, estimateTokens, unknownUsage, zeroUsage } from './providers/usage.ts';
import { timedOut } from './providers/common.ts';
import type * as catalog from '@ziyixi/proto/ops/catalog/v1/op_catalog_wire';
import {
  backupStep,
  drillTurn,
  newBackup,
  newDrillState,
  planDailyPrune,
  pruneManualStep,
  pruneStep,
  type BackupCursor,
  type DrillState,
} from './backup.ts';
import { BACKGROUND_CALLERS, manualStep, OpRunStore, type CallerPause, type ManualStepHost } from './ops-catalog.ts';
import { Code, RpcError, invalid, precondition, resourceId } from './errors.ts';
import type { Env, ProviderContext, ProviderResult } from './types.ts';

interface ModelEngine {
  readonly environment: Env;
  generate(req: GenerateRequest, app: string): Promise<Generation>;
  embed(req: EmbedRequest, app: string): ReturnType<RouterEngine['embed']>;
  createConversation(req: CreateConversationRequest, app: string): ReturnType<RouterEngine['createConversation']>;
  closeConversation(name: string, app: string): ReturnType<RouterEngine['closeConversation']>;
  awaitTurn(name: string, app: string): Promise<Generation>;
  createBatch(req: CreateBatchRequest, app: string): Promise<Batch>;
  getBatch(name: string, app: string): Promise<Batch>;
  cancelBatch(name: string, app: string): Promise<Batch>;
}
interface ModelContext {
  engine: ModelEngine;
  app: string;
  owner: boolean;
}
interface ApiContext {
  engine: RouterEngine;
  app: string;
  owner: boolean;
}
interface Context {
  app: string;
  request: CreateConversationRequest;
  expireMs: number;
}
export { PRIVATE_INFERENCE_APP };
/**
 * A batch context's submitted turn, under BATCH_PREFIX and the context's name. Its provider state (the turn's messages
 * and usage so far) waits in the body bucket (turnKey); once the turn ends, batchId is empty and the result is the
 * request record's, so a lost AwaitTurn answer can be read again until the next turn or the close.
 */
interface PendingTurn {
  generation: string;
  startedMs: number;
  spendMonthSuffix: string | null;
  batchId: string;
  checkedMs: number;
}
const BATCH_PREFIX = 'batch-turn:';
/** A batch turn's provider state in the body bucket: the user input (for the request record) and the turn so far. */
interface StoredTurn {
  input: string;
  turn: ClaudeTurn;
}
/** AwaitTurn asks the provider about one batch at most this often; a quicker poll gets pending from storage. */
const BATCH_CHECK_MS = 10_000;
/** One round of batch calls (check, results, the next submission) ends within this. */
const BATCH_CALL_MS = 120_000;
/** The daily prune's progress in the object's storage: the copies still to delete, or null while its plan is due. */
const DAILY_PRUNE_KEY = 'daily-prune';
interface DailyPrune {
  doomed: string[] | null;
}
/** The restore drill's state (backup.ts DrillState), armed by the first daily job. */
const DRILL_KEY = 'restore-drill';
// The owner's console and the callers pause_background_callers holds on this object: a caller in neither list gets a
// 403, so a new one is never left outside the pause. The private callers take the stateless route (handlePrivateInference).
// Each has a budget.json entry (budget.ts ROUTER_CALLERS, test/budget.test.ts).
const knownApps = new Set([CONSOLE_APP, ...BACKGROUND_CALLERS]);

const PROVIDER_LABELS: Record<SpendProvider, string> = { openai: 'OpenAI', anthropic: 'Anthropic', gemini: 'Gemini' };

function spendProvider(provider: string): SpendProvider | null {
  return provider === 'openai' || provider === 'anthropic' || provider === 'gemini' ? provider : null;
}

/** A provider's monthly stop in microusd (budget.json `providers`). */
export function spendLimitMicrousd(provider: SpendProvider): number {
  return PROVIDER_STOP_MICROUSD[provider];
}

interface SpendHooks {
  readMonthCost(provider: SpendProvider, started: number, monthSuffix: string): Promise<number>;
  /** The caller's own recorded estimate for the month over every limited provider (its budget.json cap's spend). */
  readCallerMonthCost(started: number, monthSuffix: string): Promise<number>;
  /** The caller's ordinary calls running now (its budget.json in-flight limit's count). */
  readInflight(started: number): Promise<number>;
  /**
   * Runs admission and the registration of the admitted call as one step for the caller, so two of its calls cannot
   * both pass on the same count; returns a release for an in-flight count kept in memory (the private route's).
   */
  admitting<T>(work: () => Promise<T>): Promise<{ value: T; release: () => void }>;
  recordMonthCost(
    provider: SpendProvider,
    monthSuffix: string,
    cost: number,
    recordedInD1: boolean,
  ): Promise<void> | void;
  /** Moves the month's cached estimates by `delta` (a settled batch's usage minus its reservation), if that month's. */
  adjustMonthCost?(provider: SpendProvider, monthSuffix: string, delta: number): void;
}

/** A month estimate the private route keeps per isolate: synced from D1 at most every PRIVATE_CACHE_SYNC_MS. */
interface SpendCache {
  month: string;
  costMicrousd: number;
  syncedAt: number;
  /** What this isolate counted that D1 does not hold: failed writes, and reserved amounts of unknown usage. */
  unrecorded: number;
}
/** The private route's estimates: the account's per provider (key `<provider>`), each private caller's (`<app>:<provider>`). */
const privateSpend = new Map<string, SpendCache>();
const PRIVATE_CACHE_SYNC_MS = 300_000;

function spendUnreadable(): RpcError {
  return new RpcError(Code.UNAVAILABLE, 'MODEL_STORAGE_UNAVAILABLE', 'The monthly usage could not be read.');
}

/**
 * One estimate of the private route: the cached one while fresh, else D1's recorded total plus the rollups still in
 * memory (`pending`) and what this isolate could not record, never below the cached one. A failed read keeps the
 * month's cached estimate for another interval; with none (a new isolate, a new month) the call fails closed.
 */
async function syncedSpend(
  key: string,
  monthSuffix: string,
  read: () => Promise<number>,
  pending: () => number,
): Promise<number> {
  const now = Date.now();
  const cache = privateSpend.get(key);
  const current = cache?.month === monthSuffix ? cache : undefined;
  if (current && now - current.syncedAt < PRIVATE_CACHE_SYNC_MS) return current.costMicrousd;
  let recorded: number;
  try {
    recorded = await read();
  } catch {
    if (!current) throw spendUnreadable();
    privateSpend.set(key, { ...current, syncedAt: now });
    return current.costMicrousd;
  }
  const unrecorded = current?.unrecorded ?? 0;
  const costMicrousd = Math.max(current?.costMicrousd ?? 0, recorded + pending() + unrecorded);
  privateSpend.set(key, { month: monthSuffix, costMicrousd, syncedAt: now, unrecorded });
  return costMicrousd;
}

/** Adds a call's cost to the month's estimate; one not synced yet is read from D1 at its next use, plus what D1 lacks. */
function addSpend(key: string, monthSuffix: string, cost: number, recordedInD1: boolean): void {
  const cache = privateSpend.get(key);
  const current =
    cache?.month === monthSuffix ? cache : { month: monthSuffix, costMicrousd: 0, syncedAt: 0, unrecorded: 0 };
  privateSpend.set(key, {
    ...current,
    costMicrousd: current.costMicrousd + cost,
    unrecorded: current.unrecorded + (recordedInD1 ? 0 : cost),
  });
}

/**
 * A private caller's output cap: a dense passage's reading, thinking included, runs past 8,192 tokens (owner
 * 2026-12-12: the private jobs' claims-first reading).
 */
const PRIVATE_MAX_OUTPUT_TOKENS = 16_000;

function validateStandaloneGenerate(req: GenerateRequest, app: string): void {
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
  if (!req.input || new TextEncoder().encode(req.input).length > MAX_INPUT_BYTES)
    invalid('INVALID_INPUT', 'Input is empty or exceeds 2 MiB.');
}

/** A registered generation: what settling and finishing it need. */
interface Begun {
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

/** A running generation's answer and record, before any provider result. */
function running(
  name: string,
  model: string,
  app: string,
  provider: string,
  started: number,
  batch: boolean,
): Pick<Begun, 'value' | 'trace'> {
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
  });
  return { value, trace };
}

/**
 * The caller's own stops, after the provider limit (contracts/model-budget-v1, budget.json): a caller with a yield level
 * yields once the account's recorded Anthropic estimate for the month reaches it (the other apps keep the rest); every
 * caller stops at its monthly cap, and an ordinary call also waits while the caller's in-flight limit of calls run. A
 * reserved call (`reservation`, a private batch) must fit under the cap whole and takes no in-flight slot. The stops are
 * RESOURCE_EXHAUSTED until the UTC month ends; the in-flight wait is RESOURCE_EXHAUSTED with a short retry-after.
 */
async function checkCaller(
  hooks: SpendHooks,
  call: {
    app: string;
    provider: SpendProvider;
    accountMonthCost: number;
    started: number;
    monthSuffix: string;
    reservation?: number;
  },
): Promise<void> {
  const { app, provider, accountMonthCost, started, monthSuffix, reservation } = call;
  const own = callerBudget(app);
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

/** How long a caller at its in-flight limit waits before trying again. */
const INFLIGHT_RETRY_SECONDS = 30;

/**
 * Runs `work` after every earlier admission of the same key has settled: admission reads counts across awaits, so two
 * of a caller's calls admitted at once would otherwise both pass on the same count.
 */
async function serialized<T>(chains: Map<string, Promise<unknown>>, key: string, work: () => Promise<T>): Promise<T> {
  const run = (chains.get(key) ?? Promise.resolve()).catch(() => undefined).then(work);
  const tail = run.catch(() => undefined);
  chains.set(key, tail);
  try {
    return await run;
  } finally {
    if (chains.get(key) === tail) chains.delete(key);
  }
}

/** Checks the request and the monthly spend, then registers the running request. */
async function beginGeneration(
  effective: GenerateRequest,
  req: GenerateRequest,
  context: Context | undefined,
  app: string,
  env: Env,
  store: Store,
  spendHooks: SpendHooks,
): Promise<Begun> {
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
  const { value, trace } = running(
    `requests/${crypto.randomUUID()}`,
    effective.model,
    app,
    route.provider,
    started,
    context?.request.batch ?? false,
  );
  const register = async (): Promise<void> => {
    if (limited && spendMonthSuffix !== null) {
      const monthCost = await spendHooks.readMonthCost(limited, started, spendMonthSuffix);
      if (monthCost >= spendLimitMicrousd(limited))
        throw new RpcError(
          Code.RESOURCE_EXHAUSTED,
          'MODEL_SPEND_LIMIT',
          `The Router monthly estimated ${PROVIDER_LABELS[limited]} usage limit has been reached.`,
        );
      await checkCaller(spendHooks, {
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
  };
  let release = (): void => undefined;
  if (limited) ({ release } = await spendHooks.admitting(register));
  else await register();
  return { effective, app, route, started, duration, limited, spendMonthSuffix, value, trace, release };
}

/** The provider's result as the caller's answer: its output checked against the requested format. */
function settle(begun: Begun, result: ProviderResult): void {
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
function errorOf(error: unknown, signal: AbortSignal): ReturnType<typeof create<typeof ModelErrorSchema>> {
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

/**
 * What an ended call counts against its month: its estimate; for a call that may have run without one (usage unknown
 * or unpriced), the most it should cost (pricing.ts reservedCostMicrousd) from its text's token estimate and its output
 * cap, which D1 does not hold (`recorded` false); nothing for a call the provider never ran.
 */
function spentMicrousd(begun: Begun): { cost: number; recorded: boolean } {
  const { value, effective, route } = begun;
  const known = value.usage?.estimatedCostMicrousd;
  if (known !== undefined) return { cost: known, recorded: true };
  if (value.error && UNCHARGED_CODES.has(value.error.code)) return { cost: 0, recorded: true };
  const text = [effective.input, effective.outputSchemaJson, ...effective.instructions.map((block) => block.text)].join(
    '\n',
  );
  const cap = effective.maxOutputTokens || (route.provider === 'anthropic' && effective.conversation ? 64_000 : 16_384);
  return { cost: reservedCostMicrousd(effective.model, estimateTokens(text), cap) ?? 0, recorded: false };
}

/** Records the ended request and its cost, and answers the caller. */
async function completeGeneration(begun: Begun, store: Store, spendHooks: SpendHooks): Promise<Generation> {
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
  const recordedInD1 = privateCaller(app)
    ? await store.finishPrivate(trace)
    : await store.finish(trace, begun.effective);
  if (limited && spendMonthSuffix !== null) {
    const { cost, recorded } = spentMicrousd(begun);
    if (cost > 0) await spendHooks.recordMonthCost(limited, spendMonthSuffix, cost, recordedInD1 && recorded);
    // contracts/model-budget-v1's per-call premise (budget.ts callOverBound), on a known estimate only (a reserved amount
    // is a most, not a cost): a breach is evidence, never the call's fault.
    const bound = recorded && cost > 0 ? callOverBound(app, cost) : null;
    if (bound !== null)
      await store
        .recordPremiseBreach({ month: spendMonthSuffix, app, kind: 'call', costMicrousd: cost, boundMicrousd: bound })
        .catch(() => undefined);
  }
  return value;
}

async function executeGeneration(
  effective: GenerateRequest,
  req: GenerateRequest,
  context: Context | undefined,
  app: string,
  env: Env,
  store: Store,
  controller: AbortController,
  spendHooks: SpendHooks,
): Promise<Generation> {
  const begun = await beginGeneration(effective, req, context, app, env, store, spendHooks);
  const { route, started, duration } = begun;
  const providerRequest = { ...effective, outputSchemaJson: providerOutputSchema(effective.outputSchemaJson) };
  const timer = setTimeout(
    () => controller.abort(new DOMException('The model exceeded its time budget.', 'TimeoutError')),
    duration,
  );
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

/** How often each isolate of the private route reads pause_background_callers' pause from the engine object. */
const PRIVATE_PAUSE_READ_MS = 60_000;
let privatePause: { readAt: number; pause: CallerPause | null } | null = null;

/**
 * pause_background_callers' pause for the private route, read from the engine object at most once a minute per isolate.
 * A failed read keeps the last answer (none at first) until the next read is due.
 */
async function privateCallerPause(env: Env): Promise<CallerPause | null> {
  const now = Date.now();
  if (privatePause === null || now - privatePause.readAt >= PRIVATE_PAUSE_READ_MS) {
    const engine = env.ENGINE.get(env.ENGINE.idFromName('router-v1')) as DurableObjectStub<RouterEngine>;
    const pause = await engine.callerPause().catch(() => privatePause?.pause ?? null);
    privatePause = { readAt: now, pause };
  }
  return privatePause.pause !== null && privatePause.pause.until > now ? privatePause.pause : null;
}

/**
 * A private caller's ordinary calls running in this isolate, and its admissions in progress (contracts/model-budget-v1's
 * in-flight count). The stateless route has no shared running record, so each isolate counts its own: a caller spread
 * over several isolates may run more than its limit at once (a premise model-budget-v1's README names).
 */
const privateInflight = new Map<string, number>();
const privateAdmissions = new Map<string, Promise<unknown>>();

/** Counts one more of `app`'s ordinary calls running in `counts`, until the returned release (once). */
function holdSlot(counts: Map<string, number>, app: string): () => void {
  counts.set(app, (counts.get(app) ?? 0) + 1);
  let released = false;
  return () => {
    if (released) return;
    released = true;
    counts.set(app, Math.max(0, (counts.get(app) ?? 1) - 1));
  };
}

/** The private route's spend hooks for `app`: the account's estimates and the caller's own, synced per isolate. */
function privateSpendHooks(store: Store, app: string): SpendHooks {
  return {
    readMonthCost: (provider, started, monthSuffix) =>
      syncedSpend(
        provider,
        monthSuffix,
        () => store.monthlyCost(provider, started),
        () => pendingPrivateCost(provider, monthSuffix),
      ),
    readCallerMonthCost: async (started, monthSuffix) => {
      let total = 0;
      for (const provider of SPEND_PROVIDERS)
        total += await syncedSpend(
          `${app}:${provider}`,
          monthSuffix,
          () => store.monthlyCallerCost(app, provider, started),
          () => pendingPrivateCost(provider, monthSuffix, app),
        );
      return total;
    },
    readInflight: () => Promise.resolve(privateInflight.get(app) ?? 0),
    admitting: (work) =>
      serialized(privateAdmissions, app, async () => {
        const value = await work();
        return { value, release: holdSlot(privateInflight, app) };
      }),
    recordMonthCost: (provider, monthSuffix, cost, recordedInD1) => {
      addSpend(provider, monthSuffix, cost, recordedInD1);
      addSpend(`${app}:${provider}`, monthSuffix, cost, recordedInD1);
    },
    adjustMonthCost: (provider, monthSuffix, delta) => {
      // D1 already holds the settled row; another month's estimate, or none, reads it at its next sync.
      for (const key of [provider, `${app}:${provider}`]) {
        const cache = privateSpend.get(key);
        if (cache?.month === monthSuffix)
          privateSpend.set(key, { ...cache, costMicrousd: Math.max(0, cache.costMicrousd + delta) });
      }
    },
  };
}

/**
 * Stateless worker entrypoint for the private callers (catalog.ts privateCaller): no Durable Object wall-clock
 * duration, no stored content, the monthly API spend limits plus each caller's own stops, and pause_background_callers.
 */
export async function handlePrivateInference(request: Request, env: Env, app: string): Promise<Response> {
  if (!allowsPrivateRoute(request, app))
    return modelApi.errorResponse(
      new RpcError(
        Code.PERMISSION_DENIED,
        'METHOD_NOT_ALLOWED',
        'This caller may only list models, generate text, run batches or embed when allowed.',
      ),
      crypto.randomUUID(),
      request.method === 'HEAD',
    );
  const held = request.method === 'POST' ? pausedCall(request, app, await privateCallerPause(env)) : null;
  if (held) return modelApi.errorResponse(held, crypto.randomUUID(), false);
  const store = new Store(env);
  const hooks = privateSpendHooks(store, app);
  const notAllowed = () => Promise.reject(new RpcError(Code.PERMISSION_DENIED, 'METHOD_NOT_ALLOWED', 'Not allowed.'));
  const target: ModelEngine = {
    environment: env,
    generate: async (req, caller) => {
      validateStandaloneGenerate(req, caller);
      return executeGeneration(req, req, undefined, caller, env, store, new AbortController(), hooks);
    },
    embed: (req, caller) => embedTexts(req, caller, env, store),
    createConversation: notAllowed,
    closeConversation: notAllowed,
    awaitTurn: notAllowed,
    createBatch: (req, caller) => createBatch(req, caller, env, store, hooks),
    getBatch: (name, caller) => readBatch(name, caller, env, store, hooks),
    cancelBatch: async (name, caller) => {
      const { row } = await ownBatch(name, caller, store);
      await cancelClaudeBatch(batchCallContext(env, caller, routeFor(row.model)), row.providerBatch);
      return readBatch(name, caller, env, store, hooks);
    },
  };
  const result = await modelApi.handle(request, { engine: target, app, owner: false }, crypto.randomUUID());
  return result?.response ?? new Response(null, { status: 404 });
}

/** A private batch's most entries: all their results fit one answer, each output capped at 16,000 tokens. */
const MAX_BATCH_ENTRIES = 100;
/** The provider's custom_id (https://platform.claude.com/docs/en/build-with-claude/batch-processing). */
const BATCH_ENTRY_ID = /^[A-Za-z0-9_-]{1,64}$/;
/** Tokens reserved per entry beyond its text's estimate: message framing and the output format's own instructions. */
const BATCH_ENTRY_OVERHEAD_TOKENS = 500;

/** One provider call of a private batch (submit, read or cancel), bounded like a batch context's. */
function batchCallContext(
  env: Env,
  app: string,
  route: CatalogRoute,
  signal = AbortSignal.timeout(BATCH_CALL_MS),
): ProviderContext {
  return {
    env,
    caller: app,
    route,
    signal,
    deadlineMs: Date.now() + BATCH_CALL_MS,
    fetcher: (input, init) => fetch(input, init),
  };
}

/** The provider's refusal of a private batch call as the call's own status, with the ModelError reason. */
function batchCallRefused(error: NonNullable<ProviderResult['error']>): RpcError {
  return new RpcError(
    error.code as Code,
    error.reason ?? 'MODEL_UNAVAILABLE',
    'The model provider did not complete the batch call.',
    error.retryAfterSeconds ? { headers: { 'retry-after': String(error.retryAfterSeconds) } } : {},
  );
}

/**
 * A private batch's entries, each checked as the caller's Generate request (validateStandaloneGenerate, validateConfig)
 * with a unique ID, the batch's one Claude model, no deadline of its own and an object-root output schema; and the
 * batch's reservation: each entry's most cost (pricing.ts batchReservationMicrousd) from its text's token estimate.
 */
function batchEntries(
  req: CreateBatchRequest,
  app: string,
): { model: string; route: CatalogRoute; reservation: number } {
  if (req.entries.length < 1 || req.entries.length > MAX_BATCH_ENTRIES)
    invalid('INVALID_BATCH', `A batch has between 1 and ${String(MAX_BATCH_ENTRIES)} entries.`);
  const model = req.entries[0]?.request?.model ?? '';
  const ids = new Set<string>();
  let reservation = 0;
  for (const entry of req.entries) {
    const request = entry.request;
    if (!request || !BATCH_ENTRY_ID.test(entry.id) || ids.has(entry.id))
      invalid('INVALID_BATCH', 'Give each entry a request and a unique ID of 1 to 64 letters, digits, _ or -.');
    ids.add(entry.id);
    validateStandaloneGenerate(request, app);
    allowModel(app, request.model, request.effort, request.maxOutputTokens);
    validateConfig(request);
    if (request.model !== model) invalid('INVALID_BATCH', 'Every entry of a batch uses the same model.');
    if (request.timeoutMs) invalid('INVALID_PARAMETER', 'A batch entry has no deadline of its own.');
    if (routeFor(model).provider !== 'anthropic') invalid('MODEL_CAPABILITY_UNSUPPORTED', 'Batches use Claude models.');
    if (providerOutputSchema(request.outputSchemaJson) !== request.outputSchemaJson)
      invalid('INVALID_SCHEMA', "A batch entry's output schema has an object root.");
    const text = [request.input, request.outputSchemaJson, ...request.instructions.map((block) => block.text)].join(
      '\n',
    );
    const most = batchReservationMicrousd(
      model,
      estimateTokens(text) + BATCH_ENTRY_OVERHEAD_TOKENS,
      request.maxOutputTokens,
    );
    if (most === undefined) invalid('MODEL_CAPABILITY_UNSUPPORTED', 'Batches use priced Claude models.');
    reservation += most;
  }
  return { model, route: routeFor(model), reservation };
}

/**
 * Private batch: checks the entries and that their reservation fits under the provider limit and the caller's own
 * stops (beginGeneration's, with the reservation added), submits them as one provider batch, and registers it: the
 * mapping and a running request row whose estimate is the reservation, so later calls count it until it is settled.
 */
async function createBatch(
  req: CreateBatchRequest,
  app: string,
  env: Env,
  store: Store,
  hooks: SpendHooks,
): Promise<Batch> {
  const { model, route, reservation } = batchEntries(req, app);
  const started = Date.now();
  const monthSuffix = new Date(started).toISOString().slice(0, 7);
  // The reservation is checked and recorded as one step, so two batches cannot both fit the same room; a reserved call
  // takes no in-flight slot, so its count is released at once.
  const { value: batch, release } = await hooks.admitting(async () => {
    const monthCost = await hooks.readMonthCost('anthropic', started, monthSuffix);
    if (monthCost + reservation >= spendLimitMicrousd('anthropic'))
      throw new RpcError(
        Code.RESOURCE_EXHAUSTED,
        'MODEL_SPEND_LIMIT',
        'The Router monthly estimated Anthropic usage limit leaves no room for this batch.',
      );
    await checkCaller(hooks, {
      app,
      provider: 'anthropic',
      accountMonthCost: monthCost,
      started,
      monthSuffix,
      reservation,
    });
    const submitted = await submitClaudeEntries(
      req.entries.map((entry) => ({ id: entry.id, request: entry.request! })),
      batchCallContext(env, app, route),
    );
    if ('error' in submitted) throw batchCallRefused(submitted.error);
    const id = crypto.randomUUID();
    const usage = create(UsageSchema, { billingKind: 'api', estimatedCostMicrousd: reservation });
    const { value, trace } = running(`requests/${id}`, model, app, route.provider, started, true);
    trace.generation = { ...value, usage };
    try {
      await store.startBatch(trace, submitted.batchId, req.entries.length);
    } catch {
      // A batch nobody can collect would only cost: stop it.
      await cancelClaudeBatch(batchCallContext(env, app, route), submitted.batchId);
      throw new RpcError(Code.UNAVAILABLE, 'MODEL_STORAGE_UNAVAILABLE', 'The batch could not be registered.');
    }
    await hooks.recordMonthCost('anthropic', monthSuffix, reservation, true);
    return create(BatchSchema, { name: `batches/${id}`, model, done: false, entryCount: req.entries.length, usage });
  });
  release();
  return batch;
}

/** The caller's own private batch, or BATCH_NOT_FOUND. */
async function ownBatch(name: string, app: string, store: Store): Promise<{ id: string; row: BatchRow }> {
  const id = resourceId(name, 'batches');
  let row: BatchRow | null;
  try {
    row = await store.batch(id);
  } catch {
    throw new RpcError(Code.UNAVAILABLE, 'MODEL_STORAGE_UNAVAILABLE', 'The batch could not be read.');
  }
  if (!row || row.app !== app) throw new RpcError(Code.NOT_FOUND, 'BATCH_NOT_FOUND', 'Batch is unavailable.');
  return { id, row };
}

/** An entry's result as Generate answers it, under the batch's request record, without the output format check. */
function entryGeneration(trace: string, route: CatalogRoute, result: ProviderResult): Generation {
  return create(GenerationSchema, {
    name: trace,
    model: result.reportedModel || route.upstreamModel,
    output: result.error ? '' : result.output,
    usage: create(UsageSchema, result.usage),
    observations: create(ObservationsSchema, result.observations),
    ...(result.error ? { error: create(ModelErrorSchema, result.error) } : {}),
  });
}

/**
 * A settled batch's request record: succeeded when every entry did, else failed (cancelled when no entry ran) with the
 * first failure's reason. Its usage is the entries' sum; one entry without a known cost leaves the reserved estimate.
 */
function settledBatch(
  id: string,
  app: string,
  row: BatchRow,
  results: ClaudeEntryResult[],
  usage: ReturnType<typeof zeroUsage>,
) {
  const failures = results.filter(({ result }) => result.error);
  const missing = Math.max(0, row.entryCount - results.length);
  const failed = failures.length + missing;
  const first = failures[0]?.result.error;
  const state =
    failed === 0
      ? 'succeeded'
      : failures.length === results.length &&
          failures.every(({ result }) => result.error?.code === Code.CANCELLED) &&
          missing === 0
        ? 'cancelled'
        : 'failed';
  const completed = Date.now();
  return create(RequestRecordSchema, {
    generation: {
      name: `requests/${id}`,
      model: row.model,
      usage: create(UsageSchema, usage),
      ...(failed
        ? {
            error: create(ModelErrorSchema, {
              code: first?.code ?? Code.INTERNAL,
              reason: first?.reason ?? 'MODEL_INVALID_ANSWER',
              message: `${String(failed)} of ${String(row.entryCount)} batch entries failed.`,
            }),
          }
        : {}),
    },
    app,
    provider: providerFor(row.model),
    reportedModel: results.find(({ result }) => result.reportedModel)?.result.reportedModel ?? '',
    state,
    startedAt: timestamp(row.startedMs),
    completedAt: timestamp(completed),
    durationMs: completed - row.startedMs,
    contentExpireTime: timestamp(row.startedMs + CONTENT_DAYS * DAY),
    contentAvailable: false,
    batch: true,
  });
}

/**
 * GetBatch: the caller's private batch from the provider, running or done with every entry's result. The first read
 * after it ended settles its request row (state and usage in place of the reservation) and moves the cached month
 * estimates by the difference; the results can be read again while the provider keeps them.
 */
async function readBatch(name: string, app: string, env: Env, store: Store, hooks: SpendHooks): Promise<Batch> {
  const { id, row } = await ownBatch(name, app, store);
  const route = routeFor(row.model);
  const read = await readClaudeEntries(batchCallContext(env, app, route), row.providerBatch);
  if ('error' in read) throw batchCallRefused(read.error);
  const batch = { name, model: row.model, entryCount: row.entryCount };
  if ('running' in read)
    return create(BatchSchema, {
      ...batch,
      done: false,
      usage: { billingKind: 'api', estimatedCostMicrousd: row.costMicrousd },
    });
  const total = read.results.map(({ result }) => result.usage).reduce(addUsage, zeroUsage());
  const usage =
    total.estimatedCostMicrousd === undefined
      ? { ...total, available: false, estimatedCostMicrousd: row.costMicrousd }
      : total;
  if (row.state === 'running' || row.state === 'interrupted') {
    const settled = await store.settleBatch(settledBatch(id, app, row, read.results, usage)).catch(() => false);
    // A failed write leaves the reservation recorded: the next read settles it.
    if (settled) {
      const month = new Date(row.startedMs).toISOString().slice(0, 7);
      const final = usage.estimatedCostMicrousd ?? 0;
      hooks.adjustMonthCost?.('anthropic', month, final - row.costMicrousd);
      // The batch premise: until now the row held the reservation, so a larger final estimate breaks it.
      if (final > row.costMicrousd)
        await store
          .recordPremiseBreach({ month, app, kind: 'batch', costMicrousd: final, boundMicrousd: row.costMicrousd })
          .catch(() => undefined);
    }
  }
  return create(BatchSchema, {
    ...batch,
    done: true,
    results: read.results.map(({ id: entry, result }) =>
      create(BatchResultSchema, { id: entry, generation: entryGeneration(`requests/${id}`, route, result) }),
    ),
    usage: create(UsageSchema, usage),
  });
}

/**
 * One embedding call through Workers AI. Other callers keep the request and its vectors for the retention window like
 * any request; a private caller (which must list the model) leaves only the record without content.
 */
async function embedTexts(req: EmbedRequest, app: string, env: Env, store: Store) {
  const route = routeFor(req.model);
  allowModel(app, req.model);
  const policy = privateCaller(app);
  if (policy && !policy.embedModels.has(req.model))
    throw new RpcError(Code.PERMISSION_DENIED, 'MODEL_NOT_ALLOWED', 'This caller may use only its allowlisted models.');
  if (
    route.provider !== 'workers_ai' ||
    req.inputs.length < 1 ||
    req.inputs.length > 50 ||
    req.inputs.some((text) => !text || new TextEncoder().encode(text).length > 32768)
  )
    invalid('INVALID_EMBEDDING_REQUEST', 'Supply between 1 and 50 texts, each at most 32 KiB.');
  const started = Date.now();
  const request = create(GenerateRequestSchema, { model: req.model, input: JSON.stringify(req.inputs) });
  const name = `requests/${crypto.randomUUID()}`;
  const trace = create(RequestRecordSchema, {
    generation: { name, model: req.model, usage: { billingKind: 'platform_quota' } },
    app,
    provider: providerFor(req.model),
    state: 'running',
    startedAt: timestamp(started),
    contentExpireTime: timestamp(started + CONTENT_DAYS * DAY),
    contentAvailable: keepsContent(app),
  });
  if (policy === null) await store.start(trace, request);
  const result = await embedWorkersAI(req.inputs, {
    env,
    caller: app,
    route,
    signal: AbortSignal.timeout(60000),
    deadlineMs: started + 60000,
    fetcher: (input, init) => fetch(input, init),
  });
  trace.generation = create(GenerationSchema, {
    name,
    model: req.model,
    output: result.error ? '' : JSON.stringify(result.vectors),
    usage: create(UsageSchema, result.usage),
    ...(result.error ? { error: create(ModelErrorSchema, result.error) } : {}),
  });
  trace.state = result.error ? 'failed' : 'succeeded';
  trace.completedAt = timestamp(Date.now());
  trace.durationMs = Date.now() - started;
  if (policy === null) await store.finish(trace, request);
  else await store.finishPrivate(trace);
  return create(EmbeddingSchema, {
    name,
    model: req.model,
    vectors: result.vectors.map((values) => ({ values })),
    usage: result.usage,
    error: trace.generation.error,
  });
}

/**
 * The error a new call of a non-interactive caller gets while pause_background_callers holds (`pause`), or null: every
 * POST but the closing of a conversation, the awaiting of a submitted turn and the cancelling of a batch, from a caller
 * of BACKGROUND_CALLERS or a private caller. A retryable UNAVAILABLE with reason MODEL_MAINTENANCE (mailsort defers its
 * whole pass for it; the Python client keeps only the code, so Todofy retries each mail on its own backoff) and a
 * Retry-After header at the pause's end.
 */
export function pausedCall(request: Request, app: string, pause: CallerPause | null): RpcError | null {
  if (pause === null || !(BACKGROUND_CALLERS.includes(app) || privateCaller(app)) || request.method !== 'POST')
    return null;
  // Closing a context, awaiting a submitted turn and cancelling a batch finish work already under way.
  const path = new URL(request.url).pathname;
  if (path.endsWith(':close') || path.endsWith(':awaitTurn') || path.endsWith(':cancel')) return null;
  const seconds = Math.max(1, Math.ceil((pause.until - Date.now()) / 1000));
  return new RpcError(Code.UNAVAILABLE, 'MODEL_MAINTENANCE', 'Model Router has paused background calls for a while.', {
    headers: { 'retry-after': String(seconds) },
  });
}

/**
 * What a caller may ask for: its own models (catalog.ts callerModels) and, for every caller but the owner's console, no
 * xhigh or max effort and at most CALLER_MAX_OUTPUT_TOKENS output tokens. Refused before anything is registered.
 */
function allowModel(app: string, model: string, effort = '', maxOutputTokens = 0): void {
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
function historyKey(name: string): string {
  return `${name}.json`;
}
async function readHistory(env: Env, name: string): Promise<ClaudeHistory> {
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
async function writeHistory(env: Env, name: string, history: ClaudeHistory): Promise<void> {
  try {
    await env.REQUEST_BODIES.put(historyKey(name), JSON.stringify(history), {
      httpMetadata: { contentType: 'application/json' },
    });
  } catch {
    throw new RpcError(Code.UNAVAILABLE, 'MODEL_STORAGE_UNAVAILABLE', 'The context could not be saved.');
  }
}
/** A batch turn's provider state, beside its context's history (the same lifecycle backstop). */
function turnKey(name: string): string {
  return `${name}.turn.json`;
}
/** The stored turn, or null when there is none; a failed read throws, so the caller can try again later. */
async function readTurn(env: Env, name: string): Promise<StoredTurn | null> {
  const object = await env.REQUEST_BODIES.get(turnKey(name));
  return object === null ? null : await object.json<StoredTurn>();
}
async function writeTurn(env: Env, name: string, turn: StoredTurn): Promise<void> {
  try {
    await env.REQUEST_BODIES.put(turnKey(name), JSON.stringify(turn), {
      httpMetadata: { contentType: 'application/json' },
    });
  } catch {
    throw new RpcError(Code.UNAVAILABLE, 'MODEL_STORAGE_UNAVAILABLE', 'The turn could not be saved.');
  }
}
/** A context turn's full request: the context's settings with the turn's own input. */
function contextRequest(context: Context, name: string, input: string, timeoutMs = 0): GenerateRequest {
  return create(GenerateRequestSchema, {
    model: context.request.model,
    instructions: context.request.instructions,
    effort: context.request.effort,
    outputSchemaJson: context.request.outputSchemaJson,
    input,
    conversation: name,
    timeoutMs,
  });
}
function pendingGeneration(generation: string, context: Context): Generation {
  return create(GenerationSchema, {
    name: generation,
    model: context.request.model,
    pending: true,
    usage: { billingKind: 'api' },
  });
}
const modelApi = new HttpTranscoder(
  ModelService,
  {
    listModels: (_req, ctx: ModelContext) => {
      const models = modelCatalog(ctx.engine.environment);
      return Promise.resolve(
        create(ListModelsResponseSchema, {
          models: callerCatalog(ctx.app, models),
        }),
      );
    },
    generate: (req, ctx) => ctx.engine.generate(req, ctx.app),
    embed: (req, ctx) => ctx.engine.embed(req, ctx.app),
    createConversation: (req, ctx) => ctx.engine.createConversation(req, ctx.app),
    closeConversation: (req, ctx) => ctx.engine.closeConversation(req.name, ctx.app),
    awaitTurn: (req, ctx) => ctx.engine.awaitTurn(req.name, ctx.app),
    createBatch: (req, ctx) => ctx.engine.createBatch(req, ctx.app),
    getBatch: (req, ctx) => ctx.engine.getBatch(req.name, ctx.app),
    cancelBatch: (req, ctx) => ctx.engine.cancelBatch(req.name, ctx.app),
  },
  { domain: 'modelrouter.inference.v1', maxBodyBytes: 3 * 1024 * 1024, authorize: () => {} },
);
const consoleApi = new HttpTranscoder(
  ConsoleService,
  {
    listRequests: (req, ctx: ApiContext) => ctx.engine.store.list(req),
    getRequest: (req, ctx) => ctx.engine.store.detail(resourceId(req.name, 'requests')),
    getUsage: (req, ctx) => ctx.engine.store.usage(req),
  },
  {
    domain: 'modelrouter.inference.v1',
    maxBodyBytes: 16384,
    authorize: (_req, _route, ctx) => {
      if (!ctx.owner) throw new RpcError(Code.PERMISSION_DENIED, 'OWNER_REQUIRED', 'The console is owner-only.');
    },
  },
);

/** A caller's catalog (allowModel): only the models it may use, without the efforts only the console may ask for. */
function callerCatalog<T extends { id: string; efforts: string[] }>(app: string, models: T[]): T[] {
  const allowed = callerModels(app);
  if (allowed === null) return models;
  return models
    .filter((model) => allowed.has(model.id))
    .map((model) => ({ ...model, efforts: model.efforts.filter((effort) => !CONSOLE_ONLY_EFFORTS.has(effort)) }));
}

/** The methods a private caller may call: list, generate and its batches, and embed when it lists an embedding model. */
function allowsPrivateRoute(request: Request, app: string): boolean {
  const path = splitPath(new URL(request.url).pathname);
  const methods = [
    'listModels',
    'generate',
    'createBatch',
    'getBatch',
    'cancelBatch',
    ...(privateCaller(app)?.embedModels.size ? ['embed'] : []),
  ];
  return (
    path !== null &&
    modelApi.routes().some((route) => {
      if (!methods.includes(route.method.localName) || route.httpMethod !== request.method) return false;
      try {
        return matchTemplate(route.template, path) !== null;
      } catch {
        return false;
      }
    })
  );
}

function privateBatchesOnly(): RpcError {
  return new RpcError(
    Code.PERMISSION_DENIED,
    'METHOD_NOT_ALLOWED',
    'Batches are for the private callers; the other callers use a batch context.',
  );
}

export class RouterEngine extends DurableObject<Env> {
  readonly store: Store;
  readonly environment: Env;
  private readonly turns = new Map<string, { controller: AbortController; done: Promise<Generation> }>();
  /** One provider check per batch context at a time: a second AwaitTurn shares the running one. */
  private readonly checks = new Map<string, Promise<Generation>>();
  private readonly runs: OpRunStore;
  /** Admissions in progress per caller (only binding callers and the console reach this object; knownApps). */
  private readonly admissions = new Map<string, Promise<unknown>>();
  constructor(ctx: DurableObjectState, env: Env) {
    super(ctx, env);
    this.environment = env;
    this.store = new Store(env);
    this.runs = new OpRunStore(ctx.storage);
  }
  override async fetch(request: Request): Promise<Response> {
    const app = request.headers.get('x-router-app') ?? '';
    if (!knownApps.has(app)) return new Response(null, { status: 403 });
    // pause_background_callers (ops-catalog.ts): a new call of a non-interactive caller waits for its end.
    const held = pausedCall(request, app, this.runs.pause(Date.now()));
    if (held) return modelApi.errorResponse(held, crypto.randomUUID(), request.method === 'HEAD');
    const context = { engine: this, app, owner: request.headers.get('x-router-owner') === 'true' };
    const result =
      (await modelApi.handle(request, context, crypto.randomUUID())) ??
      (await consoleApi.handle(request, context, crypto.randomUUID()));
    return result?.response ?? new Response(null, { status: 404 });
  }
  async generate(req: GenerateRequest, app: string): Promise<Generation> {
    validateStandaloneGenerate(req, app);
    if (
      req.conversation &&
      (req.model ||
        req.instructions.length ||
        req.effort ||
        req.maxOutputTokens ||
        req.outputSchemaJson ||
        req.allowFallback ||
        req.thinkingOff)
    )
      invalid('INVALID_MODEL_REQUEST', 'A conversation turn supplies only its context, input and deadline.');
    if (req.conversation && this.turns.has(req.conversation))
      precondition('CONVERSATION_BUSY', 'This context already has a running turn.');
    const controller = new AbortController();
    const done = this.run(req, app, controller);
    if (req.conversation) this.turns.set(req.conversation, { controller, done });
    try {
      return await done;
    } finally {
      if (this.turns.get(req.conversation)?.done === done) this.turns.delete(req.conversation);
    }
  }
  private async run(req: GenerateRequest, app: string, controller: AbortController): Promise<Generation> {
    let effective = req;
    let context: Context | undefined;
    if (req.conversation) {
      resourceId(req.conversation, 'conversations');
      context = await this.ctx.storage.get<Context>(req.conversation);
      if (!context || context.app !== app || context.expireMs <= Date.now())
        precondition('CONVERSATION_CLOSED', 'Create a new context.');
      effective = contextRequest(context, req.conversation, req.input, req.timeoutMs);
      if (context.request.batch) return this.submitTurn(req, effective, context, app, controller);
    }
    return executeGeneration(effective, req, context, app, this.env, this.store, controller, this.spendHooks(app));
  }
  /**
   * The month's estimates are D1's recorded totals plus what D1 does not hold (a failed write, the reserved amount of a
   * call without known usage), kept under <provider>_unrecorded:<month> and, for the caller's own,
   * caller_unrecorded:<app>:<month>. A failed read of the provider's estimate refuses the call.
   */
  private spendHooks(app: string): SpendHooks {
    return {
      readCallerMonthCost: async (started, monthSuffix) => {
        const unrecorded = (await this.ctx.storage.get<number>(`caller_unrecorded:${app}:${monthSuffix}`)) ?? 0;
        return (await this.store.monthlyCallerTotal(app, started)) + unrecorded;
      },
      readInflight: (started) => this.store.runningCount(app, started),
      admitting: (work) =>
        serialized(this.admissions, app, async () => ({ value: await work(), release: () => undefined })),
      readMonthCost: async (provider, started, monthSuffix) => {
        const unrecorded = (await this.ctx.storage.get<number>(`${provider}_unrecorded:${monthSuffix}`)) ?? 0;
        try {
          return (await this.store.monthlyCost(provider, started)) + unrecorded;
        } catch {
          throw spendUnreadable();
        }
      },
      recordMonthCost: async (provider, monthSuffix, cost, recordedInD1) => {
        if (recordedInD1) return;
        for (const key of [`${provider}_unrecorded:${monthSuffix}`, `caller_unrecorded:${app}:${monthSuffix}`])
          await this.ctx.storage.put(key, ((await this.ctx.storage.get<number>(key)) ?? 0) + cost);
      },
    };
  }
  private providerContext(route: CatalogRoute, app: string, signal: AbortSignal): ProviderContext {
    return batchCallContext(this.env, app, route, signal);
  }
  /**
   * A batch context's turn: registered like any turn, then submitted as a Message Batch. The caller gets pending (or the
   * failure, when the provider refused the submission) and reads the result with AwaitTurn.
   */
  private async submitTurn(
    req: GenerateRequest,
    effective: GenerateRequest,
    context: Context,
    app: string,
    controller: AbortController,
  ): Promise<Generation> {
    const name = req.conversation;
    if ((await this.ctx.storage.get<PendingTurn>(BATCH_PREFIX + name))?.batchId)
      precondition('CONVERSATION_BUSY', 'This context already has a running turn.');
    const hooks = this.spendHooks(app);
    const begun = await beginGeneration(effective, req, context, app, this.env, this.store, hooks);
    const timer = setTimeout(
      () => controller.abort(new DOMException('The model exceeded its time budget.', 'TimeoutError')),
      BATCH_CALL_MS,
    );
    try {
      const history = await readHistory(this.env, name);
      const providerRequest = { ...effective, outputSchemaJson: providerOutputSchema(effective.outputSchemaJson) };
      const step = await submitClaudeBatch(providerRequest, this.providerContext(begun.route, app, controller.signal), {
        history,
        webResearch: context.request.webResearch,
      });
      if ('result' in step) {
        await this.ctx.storage.delete(BATCH_PREFIX + name);
        settle(begun, step.result);
      } else {
        try {
          await writeTurn(this.env, name, { input: req.input, turn: step.turn });
          await this.ctx.storage.put(BATCH_PREFIX + name, {
            generation: begun.value.name,
            startedMs: begun.started,
            spendMonthSuffix: begun.spendMonthSuffix,
            batchId: step.batchId,
            checkedMs: 0,
          } satisfies PendingTurn);
        } catch (error) {
          // A batch nobody can read back would only cost: stop it.
          await cancelClaudeBatch(
            this.providerContext(begun.route, app, AbortSignal.timeout(BATCH_CALL_MS)),
            step.batchId,
          );
          throw error;
        }
        return pendingGeneration(begun.value.name, context);
      }
    } catch (error) {
      begun.value.error = errorOf(error, controller.signal);
    } finally {
      clearTimeout(timer);
    }
    return completeGeneration(begun, this.store, hooks);
  }
  /**
   * AwaitTurn: a batch context's submitted turn, pending while the provider still runs it, else its result. A paused or
   * refused-schema turn continues in a new batch first; the context's lifetime is every turn's deadline.
   */
  async awaitTurn(name: string, app: string): Promise<Generation> {
    resourceId(name, 'conversations');
    const running = this.checks.get(name);
    if (running) return running;
    const done = this.checkTurn(name, app);
    this.checks.set(name, done);
    try {
      return await done;
    } finally {
      if (this.checks.get(name) === done) this.checks.delete(name);
    }
  }
  private async checkTurn(name: string, app: string): Promise<Generation> {
    const context = await this.ctx.storage.get<Context>(name);
    if (!context || context.app !== app) precondition('CONVERSATION_CLOSED', 'Create a new context.');
    if (!context.request.batch) precondition('CONVERSATION_NOT_BATCH', 'Only a batch context has submitted turns.');
    const pending = await this.ctx.storage.get<PendingTurn>(BATCH_PREFIX + name);
    if (!pending) precondition('TURN_NOT_FOUND', 'This context has no submitted turn.');
    if (!pending.batchId) {
      // The turn ended before: its answer is the request record's.
      const ended = await this.store.detail(pending.generation.slice('requests/'.length));
      if (!ended.generation) precondition('TURN_NOT_FOUND', 'This context has no submitted turn.');
      return ended.generation;
    }
    const now = Date.now();
    if (now >= context.expireMs) return this.stopTurn(name, context, pending, Code.DEADLINE_EXCEEDED);
    if (now - pending.checkedMs < BATCH_CHECK_MS) return pendingGeneration(pending.generation, context);
    let stored: StoredTurn | null;
    try {
      stored = await readTurn(this.env, name);
    } catch {
      return pendingGeneration(pending.generation, context);
    }
    if (stored === null) return this.stopTurn(name, context, pending, Code.UNAVAILABLE);
    const effective = contextRequest(context, name, stored.input);
    const route = routeFor(effective.model);
    const controller = new AbortController();
    const timer = setTimeout(
      () => controller.abort(new DOMException('The batch check took too long.', 'TimeoutError')),
      BATCH_CALL_MS,
    );
    let step: Awaited<ReturnType<typeof advanceClaudeBatch>>;
    try {
      const history = await readHistory(this.env, name);
      step = await advanceClaudeBatch(
        { ...effective, outputSchemaJson: providerOutputSchema(effective.outputSchemaJson) },
        this.providerContext(route, app, controller.signal),
        { history, webResearch: context.request.webResearch },
        pending.batchId,
        stored.turn,
      );
    } catch {
      // The context or the provider could not be read now; the next AwaitTurn checks again.
      return pendingGeneration(pending.generation, context);
    } finally {
      clearTimeout(timer);
    }
    if ('running' in step) {
      await this.ctx.storage.put(BATCH_PREFIX + name, { ...pending, checkedMs: Date.now() } satisfies PendingTurn);
      return pendingGeneration(pending.generation, context);
    }
    if ('batchId' in step) {
      try {
        await writeTurn(this.env, name, { input: stored.input, turn: step.turn });
      } catch {
        await cancelClaudeBatch(this.providerContext(route, app, AbortSignal.timeout(BATCH_CALL_MS)), step.batchId);
        return this.endTurn(name, context, pending, stored.input, {
          output: '',
          reportedModel: step.turn.reportedModel,
          usage: step.turn.usage ?? unknownUsage(),
          observations: step.turn.observations,
          error: {
            code: Code.UNAVAILABLE,
            reason: 'MODEL_STORAGE_UNAVAILABLE',
            message: 'The turn could not be saved.',
          },
        });
      }
      await this.ctx.storage.put(BATCH_PREFIX + name, {
        ...pending,
        batchId: step.batchId,
        checkedMs: Date.now(),
      } satisfies PendingTurn);
      return pendingGeneration(pending.generation, context);
    }
    return this.endTurn(name, context, pending, stored.input, step.result);
  }
  /** The request record of a batch turn from its pending entry, to settle and finish it. */
  private begunTurn(context: Context, name: string, pending: PendingTurn, input: string): Begun {
    const effective = contextRequest(context, name, input);
    const route = routeFor(effective.model);
    return {
      effective,
      app: context.app,
      route,
      started: pending.startedMs,
      duration: context.expireMs - pending.startedMs,
      limited: spendProvider(route.provider),
      spendMonthSuffix: pending.spendMonthSuffix,
      ...running(pending.generation, effective.model, context.app, route.provider, pending.startedMs, true),
      // A submitted turn was admitted in a call before; nothing is counted in memory for it.
      release: () => undefined,
    };
  }
  /** Ends a batch turn with the provider's result: the context's history, then the request record and its cost. */
  private async endTurn(
    name: string,
    context: Context,
    pending: PendingTurn,
    input: string,
    result: ClaudeResult,
  ): Promise<Generation> {
    const begun = this.begunTurn(context, name, pending, input);
    try {
      // As in a streamed turn, the history keeps an answer even when it fails the format check: the correction turn reads it.
      if (result.history) await writeHistory(this.env, name, result.history);
      settle(begun, result);
    } catch (error) {
      begun.value.error = errorOf(error, new AbortController().signal);
    }
    await this.ctx.storage.put(BATCH_PREFIX + name, { ...pending, batchId: '' } satisfies PendingTurn);
    await this.env.REQUEST_BODIES.delete(turnKey(name)).catch(() => undefined);
    return completeGeneration(begun, this.store, this.spendHooks(context.app));
  }
  /**
   * Stops a batch turn whose context closed (CANCELLED), whose deadline passed (DEADLINE_EXCEEDED) or whose provider state
   * was lost (UNAVAILABLE): the provider is asked to cancel, and the record keeps the usage already billed.
   */
  private async stopTurn(name: string, context: Context, pending: PendingTurn, code: Code): Promise<Generation> {
    const route = routeFor(context.request.model);
    await cancelClaudeBatch(
      this.providerContext(route, context.app, AbortSignal.timeout(BATCH_CALL_MS)),
      pending.batchId,
    );
    const stored = await readTurn(this.env, name).catch(() => null);
    const message =
      code === Code.CANCELLED
        ? 'The context was closed during this turn.'
        : code === Code.DEADLINE_EXCEEDED
          ? 'The model exceeded its time budget.'
          : 'The turn could not be read.';
    const reason =
      code === Code.CANCELLED
        ? 'MODEL_CANCELLED'
        : code === Code.DEADLINE_EXCEEDED
          ? 'MODEL_TIMEOUT'
          : 'MODEL_STORAGE_UNAVAILABLE';
    return this.endTurn(name, context, pending, stored?.input ?? '', {
      output: '',
      reportedModel: stored?.turn.reportedModel ?? '',
      usage: stored?.turn.usage ?? unknownUsage(),
      observations: stored?.turn.observations ?? { searched: false, openedUrls: [] },
      error: { code, reason, message },
    });
  }
  /** A closing or expired batch context's turn: stopped if still with the provider, and its entry removed. */
  private async dropTurn(name: string, context: Context, code: Code): Promise<void> {
    await this.checks.get(name)?.catch(() => undefined);
    const pending = await this.ctx.storage.get<PendingTurn>(BATCH_PREFIX + name);
    if (pending?.batchId) await this.stopTurn(name, context, pending, code);
    await this.ctx.storage.delete(BATCH_PREFIX + name);
    await this.env.REQUEST_BODIES.delete(turnKey(name)).catch(() => undefined);
  }
  async createConversation(req: CreateConversationRequest, app: string) {
    resourceId(req.name, 'conversations');
    const route = routeFor(req.model);
    if (route.provider !== 'codex' && route.provider !== 'anthropic')
      invalid('MODEL_CAPABILITY_UNSUPPORTED', 'Contexts use Codex or Claude models.');
    allowModel(app, req.model, req.effort);
    validateConfig(
      create(GenerateRequestSchema, {
        model: req.model,
        instructions: req.instructions,
        effort: req.effort,
        outputSchemaJson: req.outputSchemaJson,
      }),
    );
    if (req.batch && route.provider !== 'anthropic')
      invalid('MODEL_CAPABILITY_UNSUPPORTED', 'Batch contexts use Claude models.');
    if (await this.ctx.storage.get(req.name))
      throw new RpcError(Code.ALREADY_EXISTS, 'CONVERSATION_EXISTS', 'Use a new context name.');
    const expireMs = Date.now() + lifetime(req.timeoutMs, req.batch);
    await this.ctx.storage.put(req.name, { app, request: req, expireMs } satisfies Context);
    await this.wakeAt(expireMs);
    // A Claude context lives here alone: its first turn starts the history; only Codex holds an executor context.
    if (route.provider === 'codex')
      await executorClient(this.env).createConversation({
        ...req,
        outputSchemaJson: providerOutputSchema(req.outputSchemaJson),
      });
    return create(EmptySchema);
  }
  async closeConversation(name: string, app: string) {
    resourceId(name, 'conversations');
    const context = await this.ctx.storage.get<Context>(name);
    if (!context) return create(EmptySchema);
    if (context.app !== app) throw new RpcError(Code.NOT_FOUND, 'CONVERSATION_NOT_FOUND', 'Context is unavailable.');
    const turn = this.turns.get(name);
    turn?.controller.abort();
    const codex = providerFor(context.request.model) === 'codex';
    if (codex) await executorClient(this.env).closeConversation({ name });
    if (turn) await turn.done.catch(() => undefined);
    if (context.request.batch) await this.dropTurn(name, context, Code.CANCELLED);
    if (!codex) await this.env.REQUEST_BODIES.delete(historyKey(name));
    await this.ctx.storage.delete(name);
    return create(EmptySchema);
  }
  async embed(req: EmbedRequest, app: string) {
    return embedTexts(req, app, this.env, this.store);
  }
  /** Private batches run on the private callers' stateless route only; the other callers use a batch context. */
  createBatch(): Promise<Batch> {
    return Promise.reject(privateBatchesOnly());
  }
  getBatch(): Promise<Batch> {
    return Promise.reject(privateBatchesOnly());
  }
  cancelBatch(): Promise<Batch> {
    return Promise.reject(privateBatchesOnly());
  }
  async backupStatus(): Promise<{ completedMs: number; startedMs: number }> {
    const last = await this.ctx.storage.get<{ time: number }>('last-backup');
    const pending = await this.ctx.storage.get<BackupCursor>('backup');
    if (!last && !pending) await this.startBackup();
    return { completedMs: last?.time ?? 0, startedMs: pending?.started_ms ?? Date.now() };
  }
  async startBackup(): Promise<void> {
    const today = newBackup(Date.now());
    const pending = await this.ctx.storage.get<BackupCursor>('backup');
    if (!pending || pending.prefix !== today.prefix) await this.ctx.storage.put('backup', today);
    if (!(await this.ctx.storage.get<DrillState>(DRILL_KEY)))
      await this.ctx.storage.put(DRILL_KEY, newDrillState(Date.now()));
    await this.wakeAt(Date.now() + 1000);
  }
  /** The restore drill's facts for Ops (backup.ts drillReport), or null before the first daily job armed it. */
  async drillStatus(): Promise<DrillState | null> {
    return (await this.ctx.storage.get<DrillState>(DRILL_KEY)) ?? null;
  }
  private async wakeAt(time: number): Promise<void> {
    const alarm = await this.ctx.storage.getAlarm();
    if (!alarm || alarm > time) await this.ctx.storage.setAlarm(time);
  }
  /**
   * ops.catalog.v1 runOp (ops.ts read the input first): the recorded run of its run_id, or a new one, refused or queued;
   * a queued one has armed the Alarm at once. It reads only this object's storage (no D1, no R2), and the ledger checks
   * its daily limit and open job again in the transaction that records the run.
   */
  async runOp(input: unknown): Promise<catalog.OpRun> {
    const now = Date.now();
    return this.runs.run(input, now, {
      facts: async () => {
        const daily = await this.ctx.storage.get<BackupCursor>('backup');
        const last = await this.ctx.storage.get<{ time: number }>('last-backup');
        return {
          maintenance: this.env.MAINTENANCE_MODE === 'true',
          daily: daily ?? null,
          lastComplete: last?.time ?? null,
        };
      },
      start: () => this.wakeAt(now),
      maintenance: () => this.env.MAINTENANCE_MODE === 'true',
    });
  }
  /** pause_background_callers' pause in force (ops-catalog.ts), for Ops status. */
  callerPause(): CallerPause | null {
    return this.runs.pause(Date.now());
  }
  /** ops.catalog.v1 getOpRun: the run's state from the ledger alone, or null when there is none. */
  getOpRun(runId: string): catalog.OpRun | null {
    return this.runs.read(runId);
  }
  override async alarm(): Promise<void> {
    const contexts = await this.ctx.storage.list<Context>({ prefix: 'conversations/' });
    for (const [name, context] of contexts) {
      // The gateway closes its SDK context at the same deadline; only the ownership record remains here. A Claude
      // context's history goes with it (the body bucket's lifecycle is the backstop).
      if (context.expireMs <= Date.now()) {
        // A batch turn still with the provider ends here as timed out, so its record and cost are kept.
        if (context.request.batch) await this.dropTurn(name, context, Code.DEADLINE_EXCEEDED).catch(() => undefined);
        if (providerFor(context.request.model) !== 'codex')
          await this.env.REQUEST_BODIES.delete(historyKey(name)).catch(() => undefined);
        await this.ctx.storage.delete(name);
      } else await this.wakeAt(context.expireMs);
    }
    // A backup_now job and its cleanup come first (ops-catalog.ts); a daily job due meanwhile continues once they ended.
    const manual: ManualStepHost = {
      step: (cursor) => backupStep(this.env, cursor),
      prune: (kept) => pruneManualStep(this.env.BACKUPS, kept),
      complete: (time, counts) => this.ctx.storage.put('last-backup', { time, ...counts }),
      wakeAt: (time) => this.wakeAt(time),
    };
    if (await manualStep(this.runs, manual)) return;
    const cursor = await this.ctx.storage.get<BackupCursor>('backup');
    if (!cursor) {
      if (!(await this.pruneDaily())) await this.drill();
      return;
    }
    const step = await backupStep(this.env, cursor);
    if (step.next) {
      await this.ctx.storage.put('backup', { ...step.next, stepped_ms: Date.now() });
      await this.wakeAt(Date.now() + 1000);
    } else {
      await this.ctx.storage.delete('backup');
      await this.ctx.storage.put('last-backup', { time: Date.now(), ...step.counts });
      // The copies the code no longer keeps go in the next steps: first the plan, then a bounded batch at a time.
      await this.ctx.storage.put(DAILY_PRUNE_KEY, { doomed: null } satisfies DailyPrune);
      await this.wakeAt(Date.now() + 1000);
    }
  }
  /**
   * One step of the prune that follows a complete daily copy, while no job copies: its plan, or a bounded batch of it.
   * A failed step throws, so the Alarm tries it again; the next complete daily copy plans the prune anew. Answers
   * whether the prune has more to delete (the drill waits for it).
   */
  private async pruneDaily(): Promise<boolean> {
    const prune = await this.ctx.storage.get<DailyPrune>(DAILY_PRUNE_KEY);
    if (!prune) return false;
    const doomed =
      prune.doomed === null
        ? await planDailyPrune(this.env.BACKUPS, null)
        : await pruneStep(this.env.BACKUPS, prune.doomed);
    if (!doomed.length) {
      await this.ctx.storage.delete(DAILY_PRUNE_KEY);
      return false;
    }
    await this.ctx.storage.put(DAILY_PRUNE_KEY, { doomed } satisfies DailyPrune);
    await this.wakeAt(Date.now() + 1000);
    return true;
  }
  /** One turn of the restore drill while it is due (backup.ts drillTurn): never while a copy job or prune has a step. */
  private async drill(): Promise<void> {
    const state = await this.ctx.storage.get<DrillState>(DRILL_KEY);
    if (!state) return;
    const turn = await drillTurn(this.env, this.ctx.storage.sql, state, Date.now());
    if (!turn) return;
    await this.ctx.storage.put(DRILL_KEY, turn.state);
    if (turn.wake !== null) await this.wakeAt(turn.wake);
  }
}
