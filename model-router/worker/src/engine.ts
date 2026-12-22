/**
 * Model work and bounded backup steps run in the DO's execution budget. The object also keeps the run ledger of
 * ops.catalog.v1 (ops-catalog.ts): Home's backup_now runs a manual copy with the daily copy's steps from the same Alarm.
 * After a daily copy completes, the same Alarm deletes the copies the code no longer keeps (backup.ts planDailyPrune), a
 * bounded batch per step once no job is copying; once that is done too, it runs the monthly restore drill (backup.ts
 * drillTurn) a page per step.
 */
import { DurableObject, waitUntil } from 'cloudflare:workers';
import { create } from '@ziyixi/proto/protobuf';
import { EmptySchema } from '@ziyixi/proto/protobuf/wkt';
import { HttpTranscoder } from '@ziyixi/proto/http-transcoder';
import { matchTemplate, splitPath } from '@ziyixi/proto/http-path';
import {
  ModelService,
  GenerationSchema,
  GenerateRequestSchema,
  ModelErrorSchema,
  EmbeddingSchema,
  UsageSchema,
  ListModelsResponseSchema,
  type Batch,
  type CreateBatchRequest,
  type GenerateRequest,
  type Generation,
  type CreateConversationRequest,
  type EmbedRequest,
} from '@ziyixi/proto/modelrouter/inference/v1/inference_pb';
import {
  ConsoleService,
  MonthlyBudgetSchema,
  RequestRecordSchema,
  type GetUsageRequest,
} from '@ziyixi/proto/modelrouter/inference/v1/console_pb';
import { Store, DAY, CONTENT_DAYS, millis, pendingPrivateCost, timestamp } from './store.ts';
import { SPEND_PROVIDERS, budgetCallers, budgetMonth, callerBudget, monthTotal, providerStop } from './budget.ts';
import { usageDetail, usageSummary } from './console-usage.ts';
import { validateConfig, providerOutputSchema, lifetime } from './schema.ts';
import {
  callerModels,
  keepsContent,
  modelCatalog,
  privateCaller,
  providerFor,
  routeFor,
  CONSOLE_APP,
  CONSOLE_ONLY_EFFORTS,
  PRIVATE_INFERENCE_APP,
  type CatalogRoute,
} from './catalog.ts';
import { executorClient, relayed } from './executor.ts';
import {
  advanceClaudeBatch,
  cancelClaudeBatch,
  submitClaudeBatch,
  type ClaudeResult,
  type ClaudeTurn,
} from './providers/claude.ts';
import { embedWorkersAI } from './providers/workers-ai.ts';
import { unknownUsage } from './providers/usage.ts';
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
import type { Env, ProviderContext } from './types.ts';
import {
  allowModel,
  beginGeneration,
  completeGeneration,
  errorOf,
  estimated,
  executeGeneration,
  historyKey,
  readHistory,
  running,
  serialized,
  settle,
  spendProvider,
  validateStandaloneGenerate,
  writeHistory,
  type Begun,
  type Context,
  type SpendHooks,
} from './generation.ts';
import { PrivateHolds, type Hold } from './private-holds.ts';
import { BATCH_CALL_MS, batchCallContext, cancelBatch, createBatch, readBatch } from './private-batch.ts';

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
  /** What the caller asked the turn for; a turn stored before it could say has none. */
  feature?: string;
}
const BATCH_PREFIX = 'batch-turn:';
/** A batch turn's provider state in the body bucket: the user input (for the request record) and the turn so far. */
interface StoredTurn {
  input: string;
  turn: ClaudeTurn;
}
/** AwaitTurn asks the provider about one batch at most this often; a quicker poll gets pending from storage. */
const BATCH_CHECK_MS = 10_000;
/** The daily prune's progress in the object's storage: the copies still to delete, or null while its plan is due. */
const DAILY_PRUNE_KEY = 'daily-prune';
interface DailyPrune {
  doomed: string[] | null;
}
/** The restore drill's state (backup.ts DrillState), armed by the first daily job. */
const DRILL_KEY = 'restore-drill';
// The owner's console and the callers pause_background_callers holds on this object: a caller in neither list gets a
// 403, so a new one is never left outside the pause. The private callers take the stateless route (handlePrivateInference).
// Each has an entry in settings/budget.json (catalog.ts ROUTER_CALLERS, test/settings.test.ts).
const knownApps = new Set([CONSOLE_APP, ...BACKGROUND_CALLERS]);

/** A month estimate the private route keeps per isolate: synced from D1 at most every PRIVATE_CACHE_SYNC_MS. */
interface SpendCache {
  month: string;
  costMicrousd: number;
  syncedAt: number;
  /** What this isolate counted that D1 does not hold: failed writes, and reserved amounts of unknown usage. */
  unrecorded: number;
  /** Every cost this isolate added to the month: its growth during a read of D1 is what the answer may lack. */
  added: number;
}
/** The private route's estimates: the account's per provider (key `<provider>`), each private caller's (`<app>:<provider>`). */
const privateSpend = new Map<string, SpendCache>();
const PRIVATE_CACHE_SYNC_MS = 300_000;

function spendUnreadable(): RpcError {
  return new RpcError(Code.UNAVAILABLE, 'MODEL_STORAGE_UNAVAILABLE', 'The monthly usage could not be read.');
}

/**
 * One estimate of the private route: the cached one while fresh, else D1's recorded total plus what it may lack: the
 * rollups still in memory (`pending`), what this isolate could not record and the costs it added during the read. It
 * falls when D1 does: another isolate may have settled a batch reserved here. A failed read keeps the month's cached
 * estimate for another interval; with none (a new isolate, a new month) the call fails closed.
 */
async function syncedSpend(
  key: string,
  monthSuffix: string,
  read: () => Promise<number>,
  pending: () => number,
): Promise<number> {
  const now = Date.now();
  const cached = () => {
    const cache = privateSpend.get(key);
    return cache?.month === monthSuffix ? cache : undefined;
  };
  const before = cached();
  if (before && now - before.syncedAt < PRIVATE_CACHE_SYNC_MS) return before.costMicrousd;
  const missing = pending() + (before?.unrecorded ?? 0) - (before?.added ?? 0);
  let recorded: number;
  try {
    recorded = await read();
  } catch {
    if (!before) throw spendUnreadable();
    const kept = cached() ?? before;
    privateSpend.set(key, { ...kept, syncedAt: now });
    return kept.costMicrousd;
  }
  // Read again: another request may have added its cost meanwhile.
  const current = cached();
  const added = current?.added ?? 0;
  const costMicrousd = recorded + missing + added;
  const unrecorded = current?.unrecorded ?? 0;
  privateSpend.set(key, { month: monthSuffix, costMicrousd, syncedAt: now, unrecorded, added });
  return costMicrousd;
}

/** Adds a call's cost to the month's estimate; one not synced yet is read from D1 at its next use, plus what D1 lacks. */
function addSpend(key: string, monthSuffix: string, cost: number, recordedInD1: boolean): void {
  const cache = privateSpend.get(key);
  const current =
    cache?.month === monthSuffix
      ? cache
      : { month: monthSuffix, costMicrousd: 0, syncedAt: 0, unrecorded: 0, added: 0 };
  privateSpend.set(key, {
    ...current,
    costMicrousd: current.costMicrousd + cost,
    unrecorded: current.unrecorded + (recordedInD1 ? 0 : cost),
    added: current.added + cost,
  });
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
 * The private callers' limited calls in this isolate (contracts/model-budget-v1's in-flight count): a caller spread over
 * several isolates may run more than its limit at once (a premise model-budget-v1's README names).
 */
const privateHolds = new PrivateHolds();

/**
 * Books the calls whose requests the runtime ended before they recorded their own cost: each once, as a cancelled call
 * at the most it should cost, marked as an estimate. A request has 30 seconds after its caller left (LEFT_GRACE_MS), so
 * this is for one that needed longer.
 */
async function bookAbandoned(store: Store): Promise<void> {
  for (let hold = privateHolds.abandoned(); hold; hold = privateHolds.abandoned()) {
    const { app, provider, until, most, trace } = hold;
    const started = millis(trace.startedAt);
    const error = { code: Code.CANCELLED, reason: 'MODEL_CANCELLED', message: 'The caller left.' };
    const ended = create(GenerationSchema, {
      ...(trace.generation ?? create(GenerationSchema)),
      error: create(ModelErrorSchema, error),
    });
    const recorded = await store.finishPrivate(
      create(RequestRecordSchema, {
        ...trace,
        generation: estimated(ended, most),
        state: 'cancelled',
        completedAt: timestamp(until),
        durationMs: until - started,
      }),
      true,
    );
    const month = new Date(started).toISOString().slice(0, 7);
    for (const key of [provider, `${app}:${provider}`]) addSpend(key, month, most, recorded);
  }
}

/** How long a generation whose caller left may still wait for its answer, of the 30 seconds the runtime leaves it. */
const LEFT_GRACE_MS = 20_000;

/**
 * A generation's controller that aborts it LEFT_GRACE_MS after its caller left: an answer until then is recorded with
 * its actual usage, and the abort leaves time to record the reserved amount before the runtime ends the request.
 */
function untilLeft(caller: AbortSignal): AbortController {
  const controller = new AbortController();
  caller.addEventListener(
    'abort',
    () => {
      setTimeout(() => {
        controller.abort(new DOMException('The caller left.', 'AbortError'));
      }, LEFT_GRACE_MS);
    },
    { once: true },
  );
  return controller;
}

/**
 * One request's spend hooks on the private route for `app`: the account's estimates and the caller's own, synced per
 * isolate, plus the reservations of the batches still being submitted before it. `caller` aborts once the caller left.
 */
function privateSpendHooks(store: Store, app: string, caller: AbortSignal): SpendHooks {
  let own: Hold | undefined;
  return {
    readMonthCost: async (provider, started, monthSuffix) => {
      const spent = await syncedSpend(
        provider,
        monthSuffix,
        () => store.monthlyCost(provider, started),
        () => pendingPrivateCost(provider, monthSuffix),
      );
      return spent + privateHolds.reserved({ provider }, own);
    },
    readCallerMonthCost: async (started, monthSuffix) => {
      let total = 0;
      for (const provider of SPEND_PROVIDERS)
        total += await syncedSpend(
          `${app}:${provider}`,
          monthSuffix,
          () => store.monthlyCallerCost(app, provider, started),
          () => pendingPrivateCost(provider, monthSuffix, app),
        );
      return total + privateHolds.reserved({ app }, own);
    },
    readInflight: () => Promise.resolve(privateHolds.running(app, own)),
    admitting: async (claim, work) => {
      const hold = privateHolds.take(app, claim);
      own = hold;
      const release = () => {
        privateHolds.release(hold);
      };
      try {
        return { value: await work(), release };
      } catch (error) {
        release();
        throw error;
      }
    },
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
    books: () => own === undefined || privateHolds.book(own),
    gone: () => caller.aborted,
  };
}

/**
 * Stateless worker entrypoint for the private callers (catalog.ts privateCaller): no Durable Object wall-clock
 * duration, no stored content, the monthly API spend limits plus each caller's own stops, and pause_background_callers.
 * The runtime ends a request once its caller has gone; waitUntil holds it for up to 30 seconds more, to record its cost.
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
  const hooks = privateSpendHooks(store, app, request.signal);
  const notAllowed = () => Promise.reject(new RpcError(Code.PERMISSION_DENIED, 'METHOD_NOT_ALLOWED', 'Not allowed.'));
  const target: ModelEngine = {
    environment: env,
    generate: async (req, caller) => {
      validateStandaloneGenerate(req, caller);
      return executeGeneration(
        { effective: req, req, context: undefined, app: caller, env, store, spendHooks: hooks },
        untilLeft(request.signal),
      );
    },
    embed: (req, caller) => embedTexts(req, caller, env, store),
    createConversation: notAllowed,
    closeConversation: notAllowed,
    awaitTurn: notAllowed,
    createBatch: (req, caller) => createBatch(req, caller, env, store, hooks),
    getBatch: (name, caller) => readBatch(name, caller, env, store, hooks),
    cancelBatch: (name, caller) => cancelBatch(name, caller, env, store, hooks),
  };
  const work = bookAbandoned(store).then(() =>
    modelApi.handle(request, { engine: target, app, owner: false }, crypto.randomUUID()),
  );
  waitUntil(work.catch(() => undefined).then(() => store.flushPrivateLater()));
  return (await work)?.response ?? new Response(null, { status: 404 });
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
    getUsage: (req, ctx) => ctx.engine.usage(req),
    getUsageDetail: (req, ctx) => usageDetail(ctx.engine.environment.DB, req),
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
    return executeGeneration(
      { effective, req, context, app, env: this.env, store: this.store, spendHooks: this.spendHooks(app) },
      controller,
    );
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
      admitting: (_claim, work) =>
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
      // The object's calls run on after their caller left, and no other request books them.
      books: () => true,
      gone: () => false,
    };
  }
  /** Historical filters apply only to the chart. Read the current limits through the same hooks as admission. */
  async usage(request: GetUsageRequest) {
    const now = Date.now();
    const month = budgetMonth(now);
    const summary = await usageSummary(this.environment.DB, request, now);
    const budget = await this.store.budget();
    const account = this.spendHooks('console');
    summary.budgetMonth = month;
    summary.totalCapMicrousd = monthTotal(budget, now);
    summary.providerBudgets = await Promise.all(
      SPEND_PROVIDERS.map(async (provider) =>
        create(MonthlyBudgetSchema, {
          key: provider,
          capMicrousd: providerStop(budget, provider, now),
          estimatedCostMicrousd: await account.readMonthCost(provider, now, month).catch(() => undefined),
        }),
      ),
    );
    summary.callerBudgets = await Promise.all(
      budgetCallers(budget).map(async (app) =>
        create(MonthlyBudgetSchema, {
          key: app,
          capMicrousd: callerBudget(budget, app, now).capMicrousd,
          estimatedCostMicrousd: await this.spendHooks(app)
            .readCallerMonthCost(now, month)
            .catch(() => undefined),
        }),
      ),
    );
    return summary;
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
    const begun = await beginGeneration({
      effective,
      req,
      context,
      app,
      env: this.env,
      store: this.store,
      spendHooks: hooks,
    });
    const timer = setTimeout(() => {
      controller.abort(new DOMException('The model exceeded its time budget.', 'TimeoutError'));
    }, BATCH_CALL_MS);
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
            feature: req.feature,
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
    const timer = setTimeout(() => {
      controller.abort(new DOMException('The batch check took too long.', 'TimeoutError'));
    }, BATCH_CALL_MS);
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
      ...running({
        name: pending.generation,
        model: effective.model,
        app: context.app,
        provider: route.provider,
        started: pending.startedMs,
        batch: true,
        feature: pending.feature ?? '',
      }),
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
      await relayed(
        executorClient(this.env).createConversation({
          ...req,
          outputSchemaJson: providerOutputSchema(req.outputSchemaJson),
        }),
      );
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
    if (codex) await relayed(executorClient(this.env).closeConversation({ name }));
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
