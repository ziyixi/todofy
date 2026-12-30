/**
 * A private caller's provider batches (Anthropic Message Batches and OpenAI Batch API): the entries checked like
 * Generate requests, the batch's reservation against the budget's limits, its submission and registration, and the first
 * read after it ended settling its request row.
 */
import { create } from '@ziyixi/proto/protobuf';
import {
  GenerationSchema,
  ModelErrorSchema,
  UsageSchema,
  ObservationsSchema,
  BatchSchema,
  BatchResultSchema,
  type Batch,
  type CreateBatchRequest,
  type Generation,
} from '@ziyixi/proto/modelrouter/inference/v1/inference_pb';
import { RequestRecordSchema } from '@ziyixi/proto/modelrouter/inference/v1/console_pb';
import { DAY, CONTENT_DAYS, timestamp, type BatchRow, type Store } from './store.ts';
import { validateConfig, providerOutputSchema } from './schema.ts';
import { providerFor, routeFor, type CatalogRoute } from './catalog.ts';
import type { BatchEntry, BatchEntryResult } from './providers/common.ts';
import { cancelClaudeBatch, readClaudeEntries, submitClaudeEntries } from './providers/claude.ts';
import {
  cancelOpenAIBatch,
  readOpenAIEntries,
  submitOpenAIEntries,
  type OpenAIBatchTerminalStatus,
} from './providers/openai.ts';
import { batchReservationMicrousd } from './providers/pricing.ts';
import { addUsage, mostTokens, zeroUsage } from './providers/usage.ts';
import { budgetCycle, providerStop, type Cycle } from './budget.ts';
import { Code, RpcError, invalid, resourceId } from './errors.ts';
import {
  allowModel,
  callerGone,
  checkCaller,
  running,
  validateStandaloneGenerate,
  type Begun,
  type SpendHooks,
} from './generation.ts';
import type { Env, ProviderContext, ProviderResult } from './types.ts';

/** One round of batch calls (check, results, the next submission) ends within this. */
export const BATCH_CALL_MS = 120_000;
/** A private batch's most entries: all their results fit one answer, each output capped at 16,000 tokens. */
const MAX_BATCH_ENTRIES = 100;
/** Custom entry ID accepted by both Anthropic Message Batches and OpenAI Batch API. */
const BATCH_ENTRY_ID = /^[A-Za-z0-9_-]{1,64}$/;
/** Tokens reserved per entry beyond its text's: message framing and the output format's own instructions. */
const BATCH_ENTRY_OVERHEAD_TOKENS = 500;

type BatchProvider = 'anthropic' | 'openai';
type ProviderBatchRead =
  | { running: true }
  | { results: BatchEntryResult[]; status?: OpenAIBatchTerminalStatus }
  | { error: NonNullable<ProviderResult['error']> };

function batchProvider(route: CatalogRoute): BatchProvider {
  if (route.provider === 'anthropic' || route.provider === 'openai') return route.provider;
  invalid('MODEL_CAPABILITY_UNSUPPORTED', 'Batches use Claude or OpenAI API models.');
}

/** One provider call of a private batch (submit, read or cancel), bounded like a batch context's. */
export function batchCallContext(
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
 * with a unique ID, the batch's one Claude or OpenAI API model, no deadline of its own and an object-root output
 * schema; and the batch's reservation: each entry's most cost (pricing.ts batchReservationMicrousd) from the most
 * tokens its text should take (usage.ts mostTokens).
 */
function batchEntries(
  req: CreateBatchRequest,
  app: string,
): { model: string; route: CatalogRoute; provider: BatchProvider; reservation: number; entries: BatchEntry[] } {
  if (req.entries.length < 1 || req.entries.length > MAX_BATCH_ENTRIES)
    invalid('INVALID_BATCH', `A batch has between 1 and ${String(MAX_BATCH_ENTRIES)} entries.`);
  const model = req.entries[0]?.request?.model ?? '';
  const ids = new Set<string>();
  const entries: BatchEntry[] = [];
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
    if (request.pictures.length) invalid('PARAMETER_UNSUPPORTED', 'A batch entry has no pictures.');
    batchProvider(routeFor(model));
    if (providerOutputSchema(request.outputSchemaJson) !== request.outputSchemaJson)
      invalid('INVALID_SCHEMA', "A batch entry's output schema has an object root.");
    const text = [request.input, request.outputSchemaJson, ...request.instructions.map((block) => block.text)].join(
      '\n',
    );
    const most = batchReservationMicrousd(
      model,
      mostTokens(text) + BATCH_ENTRY_OVERHEAD_TOKENS,
      request.maxOutputTokens,
    );
    if (most === undefined) invalid('MODEL_CAPABILITY_UNSUPPORTED', 'Batches use priced Claude or OpenAI API models.');
    reservation += most;
    entries.push({ id: entry.id, request });
  }
  const route = routeFor(model);
  return { model, route, provider: batchProvider(route), reservation, entries };
}

/** The batch a submission's batch_id already names, or null: a repeated submission answers it and pays nothing. */
async function submittedBefore(
  id: string,
  app: string,
  { model, entries }: { model: string; entries: readonly BatchEntry[] },
  store: Store,
): Promise<Batch | null> {
  const row = await registered(id, store);
  if (row === null) return null;
  if (row.app !== app || row.model !== model || row.entryCount !== entries.length)
    throw new RpcError(Code.ALREADY_EXISTS, 'BATCH_EXISTS', 'Another batch has this ID.');
  return runningBatch(id, row);
}

/**
 * Private batch: checks the entries and that their reservation fits under the provider limit and the caller's own
 * stops (beginGeneration's, with the reservation added), submits them as one provider batch, and registers it: the
 * mapping and a running request row whose estimate is the reservation, so later calls count it until it is settled.
 * A batch_id names the batch, so a submission whose answer was lost can be read, or repeated without a second batch.
 */
export async function createBatch(
  req: CreateBatchRequest,
  app: string,
  env: Env,
  store: Store,
  hooks: SpendHooks,
): Promise<Batch> {
  const { model, route, provider, reservation, entries } = batchEntries(req, app);
  const named = req.batchId !== '';
  const id = named ? resourceId(`batches/${req.batchId}`, 'batches') : crypto.randomUUID();
  const before = named ? await submittedBefore(id, app, { model, entries }, store) : null;
  if (before !== null) return before;
  const started = Date.now();
  const providerLabel = provider === 'openai' ? 'OpenAI' : 'Anthropic';
  const features = new Set(entries.map(({ request }) => request.feature));
  const record = running({
    name: `requests/${id}`,
    model,
    app,
    provider: route.provider,
    started,
    batch: true,
    feature: features.size === 1 ? (entries[0]?.request.feature ?? '') : '',
  });
  // Later calls count the reservation from its admission until it is recorded, so two batches cannot both fit the same
  // room. It lapses after the submission and, for one that could not be registered, its cancellation.
  const claim = { provider, until: started + 2 * BATCH_CALL_MS, most: reservation, trace: record.trace };
  const { value: batch, release } = await hooks.admitting(claim, async () => {
    const budget = await store.budget();
    const cycle = budgetCycle(budget, started);
    const accountCost = await hooks.readCycleCost(provider, cycle);
    if (accountCost + reservation >= providerStop(budget, provider, started))
      throw new RpcError(
        Code.RESOURCE_EXHAUSTED,
        'MODEL_SPEND_LIMIT',
        `The Router's estimated ${providerLabel} usage limit for the budget cycle leaves no room for this batch.`,
      );
    await checkCaller(hooks, {
      budget,
      app,
      provider,
      accountCost,
      started,
      cycle,
      reservation,
    });
    return submitAndRegister({
      entries,
      app,
      env,
      store,
      hooks,
      model,
      route,
      provider,
      reservation,
      cycle,
      id,
      named,
      record,
    });
  });
  release();
  return batch;
}

/** A private batch admitted under the limits: its entries, caller, model, provider, reservation, cycle and record. */
interface AdmittedBatch {
  entries: BatchEntry[];
  app: string;
  env: Env;
  store: Store;
  hooks: SpendHooks;
  model: string;
  route: CatalogRoute;
  provider: BatchProvider;
  reservation: number;
  cycle: Cycle;
  id: string;
  /** The caller chose the ID, so it can collect the batch without its answer. */
  named: boolean;
  record: Pick<Begun, 'value' | 'trace'>;
}

async function cancelProviderBatch(context: ProviderContext, provider: BatchProvider, batchId: string): Promise<void> {
  if (provider === 'openai') await cancelOpenAIBatch(context, batchId);
  else await cancelClaudeBatch(context, batchId);
}

/**
 * Submits an admitted batch as one provider batch, registers its running row and records its reservation. When the
 * caller left meanwhile without having named the batch, it never learns the name to collect it with, so the batch is
 * stopped and its row keeps the reservation as an estimate, interrupted.
 */
async function submitAndRegister(admitted: AdmittedBatch): Promise<Batch> {
  const { entries, app, env, store, hooks, model, route, provider, reservation, cycle, id, named, record } = admitted;
  if (hooks.gone()) throw callerGone();
  const ctx = batchCallContext(env, app, route);
  const submitted =
    provider === 'openai' ? await submitOpenAIEntries(entries, ctx) : await submitClaudeEntries(entries, ctx);
  if ('error' in submitted) throw batchCallRefused(submitted.error);
  const usage = create(UsageSchema, { billingKind: 'api', estimatedCostMicrousd: reservation });
  const left = hooks.gone() && !named;
  const state = left ? 'interrupted' : record.trace.state;
  const trace = { ...record.trace, state, generation: { ...record.value, usage } };
  // Its hold outlasts the submission, so no later request has booked the reservation yet.
  hooks.books();
  try {
    await store.startBatch(trace, submitted.batchId, entries.length);
  } catch {
    // A batch nobody can collect would only cost: stop it. So does the second of two submissions under one ID.
    await cancelProviderBatch(batchCallContext(env, app, route), provider, submitted.batchId);
    throw new RpcError(Code.UNAVAILABLE, 'MODEL_STORAGE_UNAVAILABLE', 'The batch could not be registered.');
  }
  await hooks.recordCycleCost(provider, cycle, reservation, true);
  if (left) await cancelProviderBatch(batchCallContext(env, app, route), provider, submitted.batchId);
  return create(BatchSchema, { name: `batches/${id}`, model, done: false, entryCount: entries.length, usage });
}

async function registered(id: string, store: Store): Promise<BatchRow | null> {
  try {
    return await store.batch(id);
  } catch {
    throw new RpcError(Code.UNAVAILABLE, 'MODEL_STORAGE_UNAVAILABLE', 'The batch could not be read.');
  }
}

function runningBatch(id: string, { model, entryCount, costMicrousd }: BatchRow): Batch {
  const usage = { billingKind: 'api', estimatedCostMicrousd: costMicrousd };
  return create(BatchSchema, { name: `batches/${id}`, model, entryCount, done: false, usage });
}

/** The caller's own private batch, or BATCH_NOT_FOUND. */
export async function ownBatch(name: string, app: string, store: Store): Promise<{ id: string; row: BatchRow }> {
  const id = resourceId(name, 'batches');
  const row = await registered(id, store);
  if (!row || row.app !== app) throw new RpcError(Code.NOT_FOUND, 'BATCH_NOT_FOUND', 'Batch is unavailable.');
  return { id, row };
}

/** An entry's result as Generate answers it, under the batch's request record, without the output format check. */
function entryGeneration(trace: string, model: string, route: CatalogRoute, result: ProviderResult): Generation {
  return create(GenerationSchema, {
    name: trace,
    model: route.provider === 'openai' ? model : result.reportedModel || route.upstreamModel,
    output: result.error ? '' : result.output,
    usage: create(UsageSchema, result.usage),
    observations: create(ObservationsSchema, result.observations),
    ...(result.error ? { error: create(ModelErrorSchema, result.error) } : {}),
  });
}

function missingEntryError(status?: OpenAIBatchTerminalStatus): { code: Code; reason: string } {
  if (status === 'cancelled') return { code: Code.CANCELLED, reason: 'MODEL_CANCELLED' };
  if (status === 'expired') return { code: Code.DEADLINE_EXCEEDED, reason: 'MODEL_TIMEOUT' };
  if (status === 'failed') return { code: Code.INVALID_ARGUMENT, reason: 'MODEL_INVALID_REQUEST' };
  return { code: Code.INTERNAL, reason: 'MODEL_INVALID_ANSWER' };
}

interface SettledBatchInput {
  id: string;
  app: string;
  row: BatchRow;
  results: BatchEntryResult[];
  usage: ReturnType<typeof zeroUsage>;
  terminalStatus?: OpenAIBatchTerminalStatus | undefined;
}

/**
 * A settled batch's request record: succeeded when every entry did, else failed (cancelled when no entry ran) with the
 * first failure's reason. Its usage is the entries' sum; one entry without a known cost leaves the reserved estimate.
 */
function settledBatch({ id, app, row, results, usage, terminalStatus }: SettledBatchInput) {
  const failures = results.filter(({ result }) => result.error);
  const missing = Math.max(0, row.entryCount - results.length);
  const failed = failures.length + missing;
  const fallback = missingEntryError(terminalStatus);
  const first = failures[0]?.result.error;
  const allCancelled =
    failed > 0 &&
    failures.length === results.length &&
    failures.every(({ result }) => result.error?.code === Code.CANCELLED) &&
    (missing === 0 || terminalStatus === 'cancelled');
  const state = failed === 0 ? 'succeeded' : allCancelled ? 'cancelled' : 'failed';
  const completed = Date.now();
  return create(RequestRecordSchema, {
    generation: {
      name: `requests/${id}`,
      model: row.model,
      usage: create(UsageSchema, usage),
      ...(failed
        ? {
            error: create(ModelErrorSchema, {
              code: first?.code ?? fallback.code,
              reason: first?.reason ?? fallback.reason,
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
    callCount: row.entryCount,
    failedCallCount: failed,
    feature: row.feature,
  });
}

/**
 * A settled batch's cost in place of its reservation, in the cycle it started in: the cached estimates, and the batch
 * premise, which a final estimate above the reservation its row held breaks.
 */
async function recountBatch(batch: {
  store: Store;
  hooks: SpendHooks;
  app: string;
  provider: BatchProvider;
  final: number;
  row: BatchRow;
}): Promise<void> {
  const { store, hooks, app, provider, final, row } = batch;
  const cycle = budgetCycle(await store.budget(), row.startedMs);
  hooks.adjustCycleCost?.(provider, cycle, final - row.costMicrousd);
  if (final <= row.costMicrousd) return;
  const breach = {
    cycle: cycle.name,
    app,
    kind: 'batch',
    costMicrousd: final,
    boundMicrousd: row.costMicrousd,
    sentMs: row.startedMs,
  } as const;
  await store.recordPremiseBreach(breach);
}

/**
 * GetBatch: the caller's private batch from the provider, running or done with every entry's result. The first read
 * after it ended settles its request row (state and usage in place of the reservation) and moves the cached
 * estimates by the difference; the results can be read again while the provider keeps them.
 */
export async function readBatch(name: string, app: string, env: Env, store: Store, hooks: SpendHooks): Promise<Batch> {
  const { id, row } = await ownBatch(name, app, store);
  const route = routeFor(row.model);
  const provider = batchProvider(route);
  const ctx = batchCallContext(env, app, route);
  const read: ProviderBatchRead =
    provider === 'openai'
      ? await readOpenAIEntries(ctx, row.providerBatch)
      : await readClaudeEntries(ctx, row.providerBatch);
  if ('error' in read) throw batchCallRefused(read.error);
  if ('running' in read) return runningBatch(id, row);
  const total = read.results.map(({ result }) => result.usage).reduce(addUsage, zeroUsage());
  const usage =
    total.estimatedCostMicrousd === undefined
      ? { ...total, available: false, estimatedCostMicrousd: row.costMicrousd }
      : total;
  const terminalStatus = read.status;
  if (row.state === 'running' || row.state === 'interrupted') {
    const settled = await store
      .settleBatch(settledBatch({ id, app, row, results: read.results, usage, terminalStatus }))
      .catch(() => false);
    // A failed write leaves the reservation recorded: the next read settles it.
    if (settled) {
      const final = usage.estimatedCostMicrousd ?? 0;
      await recountBatch({ store, hooks, app, provider, final, row }).catch(() => undefined);
    }
  }
  return create(BatchSchema, {
    name,
    model: row.model,
    entryCount: row.entryCount,
    done: true,
    results: read.results.map(({ id: entry, result }) =>
      create(BatchResultSchema, {
        id: entry,
        generation: entryGeneration(`requests/${id}`, row.model, route, result),
      }),
    ),
    usage: create(UsageSchema, usage),
  });
}

/** CancelBatch: asks the batch's provider to cancel it, then reads and returns its latest state. */
export async function cancelBatch(
  name: string,
  app: string,
  env: Env,
  store: Store,
  hooks: SpendHooks,
): Promise<Batch> {
  const { row } = await ownBatch(name, app, store);
  const route = routeFor(row.model);
  await cancelProviderBatch(batchCallContext(env, app, route), batchProvider(route), row.providerBatch);
  return readBatch(name, app, env, store, hooks);
}
