import { create } from '@ziyixi/proto/protobuf';
import { timestampFromDate, timestampDate, type Timestamp } from '@ziyixi/proto/protobuf/wkt';
import { fromWire, toWire } from '@ziyixi/proto/wire-json';
import {
  GenerateRequestSchema,
  GenerationSchema,
  ObservationsSchema,
  UsageSchema,
  type GenerateRequest,
  type Generation,
} from '@ziyixi/proto/modelrouter/inference/v1/inference_pb';
import {
  RequestRecordSchema,
  ListRequestsResponseSchema,
  UsageBucketSchema,
  UsageSummarySchema,
  type RequestRecord,
  type ListRequestsRequest,
  type GetUsageRequest,
} from '@ziyixi/proto/modelrouter/inference/v1/console_pb';
import { PRIVATE_CALLER_APPS, providerFor } from './catalog.ts';
import { capWindowStart, type Budget, type PremiseBreach, type PremiseKind, type SpendProvider } from './budget.ts';
import { currentBudget } from './settings.ts';
import type { Env } from './types.ts';
import { Code, RpcError, invalid } from './errors.ts';

export const DAY = 86_400_000;
export const CONTENT_DAYS = 7;
export const METADATA_DAYS = 90;
/** Longer than the longest 840-second turn; a row still running after this lost its invocation. */
export const STUCK_MS = 20 * 60_000;
/** A batch turn (RequestRecord.batch) runs at most its context's six hours; one still running after seven lost its context. */
export const BATCH_STUCK_MS = 7 * 3_600_000;
/**
 * A private batch (private-batch.ts createBatch, a batch row of a private caller: they have no contexts) runs at most the
 * provider's 24 hours, then waits for its caller to collect it; one still running after 25 was not collected.
 */
export const PRIVATE_BATCH_STUCK_MS = 25 * 3_600_000;
const PRIVATE_APPS = PRIVATE_CALLER_APPS.map((app) => `'${app}'`).join(',');
/**
 * Whether a running batch row is past its time, beside the ordinary STUCK_MS bound: `contextCutoff` and
 * `privateCutoff` are SQL parameters for the start times before which a batch turn or a private batch counts as lost.
 */
export function batchLostSql(contextCutoff: string, privateCutoff: string): string {
  return `(json_extract(generation_json,'$.batch') IS NOT 1 OR started_ms < CASE WHEN app IN (${PRIVATE_APPS}) THEN ${privateCutoff} ELSE ${contextCutoff} END)`;
}

export function timestamp(ms: number): Timestamp {
  return timestampFromDate(new Date(ms));
}
export function millis(value: Timestamp | undefined): number {
  return value ? timestampDate(value).getTime() : 0;
}
/**
 * A private batch as the Router keeps it (migration 0007): the provider's batch behind batches/{UUID}, its owner and
 * size, with its request row's (the same UUID) model, state, start and recorded estimate. The estimate is the reserved
 * amount until the batch is settled, then its usage's.
 */
export interface BatchRow {
  app: string;
  providerBatch: string;
  entryCount: number;
  model: string;
  state: string;
  startedMs: number;
  costMicrousd: number;
}
export interface RequestRow {
  id: string;
  app: string;
  model: string;
  state: string;
  started_ms: number;
  completed_ms: number | null;
  body_key: string;
  content_expire_ms: number;
  generation_json: string;
}
interface RequestBody {
  request?: unknown;
  // Bodies written before the invocation API was simplified remain readable for their original lifetime.
  config?: { model?: string; parameters?: object };
  input?: string;
  output: string;
  observations?: unknown;
}
/** The record's generation, which every record the engine stores carries. */
function generationOf(value: RequestRecord): Generation {
  if (!value.generation) throw new Error('request_record_without_generation');
  return value.generation;
}

function metadata(value: RequestRecord): string {
  return JSON.stringify(
    toWire(RequestRecordSchema, {
      ...value,
      request: undefined,
      generation: value.generation && {
        ...value.generation,
        output: '',
        observations: value.generation.observations && { ...value.generation.observations, openedUrls: [] },
      },
    }),
  );
}
function record(row: RequestRow): RequestRecord {
  const raw = JSON.parse(row.generation_json) as Record<string, unknown>;
  if (raw.generation) {
    const value = fromWire(RequestRecordSchema, raw).message;
    return {
      ...value,
      provider:
        value.provider === 'openai' && value.generation?.usage?.billingKind === 'subscription'
          ? 'codex'
          : providerFor(row.model) || value.provider,
    };
  }
  const generation = fromWire(GenerationSchema, { ...raw, model: row.model }).message;
  return create(RequestRecordSchema, {
    generation,
    app: row.app,
    provider: providerFor(row.model),
    reportedModel: typeof raw.reported_model === 'string' ? raw.reported_model : '',
    state: row.state,
    startedAt: timestamp(row.started_ms),
    ...(row.completed_ms ? { completedAt: timestamp(row.completed_ms) } : {}),
    durationMs: row.completed_ms ? row.completed_ms - row.started_ms : 0,
    contentExpireTime: timestamp(row.content_expire_ms),
    contentAvailable: raw.content_unavailable !== true,
  });
}
const HOUR_MS = 3_600_000;
const PRIVATE_DIRECT_LIMIT = 8;
const PRIVATE_ROLLUP_BATCH = 20;
const PRIVATE_ROLLUP_INTERVAL_MS = 10_000;

interface RollupEntry {
  readonly id: string;
  readonly app: string;
  readonly model: string;
  readonly state: string;
  readonly month: string;
  readonly hourMs: number;
  readonly expireMs: number;
  maxCompletedMs: number;
  pendingCalls: number;
  inputTokens: number;
  outputTokens: number;
  cachedInputTokens: number;
  cacheWriteTokens: number;
  costMicrousd: number;
  lastFlushMs: number;
  /** The bucket's last call, without its output: what else the hourly row says when no later call flushes it. */
  last: RequestRecord;
}

const privateRollups = new Map<string, RollupEntry>();
let privateCallCount = 0;

/** Adds one private call's usage to its hourly rollup bucket, creating the bucket on its first call since a flush. */
function addToRollup(stored: RequestRecord, generation: Generation, completedMs: number, now: number): void {
  const hourMs = Math.floor(millis(stored.startedAt) / HOUR_MS) * HOUR_MS;
  const bucketKey = `${stored.app}:${hourMs}:${generation.model}:${stored.state}`;
  const usage = generation.usage;
  const last: RequestRecord = { ...stored, generation: { ...generation, output: '' } };
  let entry = privateRollups.get(bucketKey);
  if (!entry) {
    entry = {
      // private-app keeps its earlier row ID; every other private caller's carries its app.
      id: `private-rollup-${stored.app === 'private-app' ? '' : `${stored.app}-`}${hourMs}-${generation.model.replaceAll('/', '_')}-${stored.state}`,
      app: stored.app,
      model: generation.model,
      state: stored.state,
      month: new Date(hourMs).toISOString().slice(0, 7),
      hourMs,
      expireMs: millis(stored.contentExpireTime),
      maxCompletedMs: completedMs,
      pendingCalls: 0,
      inputTokens: 0,
      outputTokens: 0,
      cachedInputTokens: 0,
      cacheWriteTokens: 0,
      costMicrousd: 0,
      lastFlushMs: now,
      last,
    };
    privateRollups.set(bucketKey, entry);
  }
  entry.maxCompletedMs = Math.max(entry.maxCompletedMs, completedMs);
  entry.pendingCalls += 1;
  entry.inputTokens += usage?.inputTokens ?? 0;
  entry.outputTokens += usage?.outputTokens ?? 0;
  entry.cachedInputTokens += usage?.cachedInputTokens ?? 0;
  entry.cacheWriteTokens += usage?.cacheWriteTokens ?? 0;
  entry.costMicrousd += usage?.estimatedCostMicrousd ?? 0;
  entry.last = last;
}

/**
 * A rollup whose flush failed goes back into memory, merged with the calls its bucket gathered meanwhile, so a later
 * flush writes it and pendingPrivateCost counts it until then.
 */
function restoreRollup(bucketKey: string, entry: RollupEntry, now: number): void {
  const newer = privateRollups.get(bucketKey);
  if (!newer) {
    privateRollups.set(bucketKey, { ...entry, lastFlushMs: now });
    return;
  }
  newer.maxCompletedMs = Math.max(newer.maxCompletedMs, entry.maxCompletedMs);
  newer.pendingCalls += entry.pendingCalls;
  newer.inputTokens += entry.inputTokens;
  newer.outputTokens += entry.outputTokens;
  newer.cachedInputTokens += entry.cachedInputTokens;
  newer.cacheWriteTokens += entry.cacheWriteTokens;
  newer.costMicrousd += entry.costMicrousd;
}

export type { SpendProvider };

const SPEND_PREFIX: Record<SpendProvider, string> = { openai: 'openai/', anthropic: 'claude-', gemini: 'gemini-' };
// Each total names its provider's partial index (migrations 0005, 0006 and 0008): the GLOB must stay a literal that
// matches the index's WHERE clause, or SQLite scans requests_started instead.
const MONTHLY_COST: Record<SpendProvider, string> = {
  openai: monthlyCostSql("model GLOB 'openai/*'"),
  anthropic: monthlyCostSql("model GLOB 'claude-*'"),
  gemini: monthlyCostSql("model GLOB 'gemini-*'"),
};
/** One breach of a budget premise into its month's row (migration 0009): count it, keep the largest estimate. */
export const PREMISE_BREACH_UPSERT = `INSERT INTO budget_breaches (month,app,kind,count,max_microusd,bound_microusd,last_ms)
  VALUES (?1,?2,?3,1,?4,?5,?6)
  ON CONFLICT (month,app,kind) DO UPDATE SET count = count + 1, max_microusd = max(max_microusd, excluded.max_microusd),
    bound_microusd = excluded.bound_microusd, last_ms = max(last_ms, excluded.last_ms)`;
export const PREMISE_BREACHES_SELECT = `SELECT app, kind, count, max_microusd, last_ms FROM budget_breaches
  WHERE month = ?1 OR (kind = 'batch' AND last_ms >= ?2) ORDER BY month, app, kind`;
export function monthlyCostSql(models: string): string {
  return `SELECT COALESCE(sum(json_extract(
      COALESCE(json_extract(generation_json,'$.generation'),generation_json),
      '$.usage.estimated_cost_microusd')),0) AS cost
      FROM requests WHERE ${models} AND started_ms >= ? AND started_ms < ?`;
}

/**
 * Unflushed in-memory microusd of one provider buffered for the private callers' hourly D1 rollups in the active UTC
 * month: every private caller's, or one caller's when `app` names it.
 */
export function pendingPrivateCost(provider: SpendProvider, monthSuffix: string, app?: string): number {
  let sum = 0;
  for (const entry of privateRollups.values()) {
    if (
      entry.month === monthSuffix &&
      entry.model.startsWith(SPEND_PREFIX[provider]) &&
      (app === undefined || entry.app === app)
    )
      sum += entry.costMicrousd;
  }
  return sum;
}

export class Store {
  readonly env: Env;
  constructor(env: Env) {
    this.env = env;
  }

  /** The monthly budget in force (settings.ts). */
  budget(): Promise<Budget> {
    return currentBudget(this.env.DB);
  }

  /** One provider's recorded estimate for the UTC month of `now`, in microusd. */
  async monthlyCost(provider: SpendProvider, now = Date.now()): Promise<number> {
    const date = new Date(now);
    const start = Date.UTC(date.getUTCFullYear(), date.getUTCMonth(), 1);
    const end = Date.UTC(date.getUTCFullYear(), date.getUTCMonth() + 1, 1);
    return (await this.env.DB.prepare(MONTHLY_COST[provider]).bind(start, end).first<number>('cost')) ?? 0;
  }
  /** One caller's share of that estimate (the same partial index, then its app), from its cap window's start. */
  async monthlyCallerCost(app: string, provider: SpendProvider, now = Date.now()): Promise<number> {
    const date = new Date(now);
    const start = capWindowStart(await this.budget(), app, now);
    const end = Date.UTC(date.getUTCFullYear(), date.getUTCMonth() + 1, 1);
    return (
      (await this.env.DB.prepare(`${MONTHLY_COST[provider]} AND app = ?`)
        .bind(start, end, app)
        .first<number>('cost')) ?? 0
    );
  }

  /**
   * A binding caller's limited-provider calls running now (contracts/model-budget-v1's in-flight count): its running
   * request rows of OpenAI, Claude and Gemini models not past
   * their time, a batch turn's context lifetime or an ordinary call's STUCK_MS (the daily cleanup's bounds), so a row a
   * deploy cut off stops counting once it could no longer be running. Private callers' rows are batches, reserved in
   * their spend instead; engine.ts counts their ordinary calls in the isolate.
   */
  async runningCount(app: string, now = Date.now()): Promise<number> {
    return (
      (await this.env.DB.prepare(
        `SELECT count(*) AS running FROM requests WHERE app = ?1 AND state = 'running' AND started_ms >= ?2
        AND (json_extract(generation_json,'$.batch') IS 1 OR started_ms >= ?3)
        AND (model GLOB 'openai/*' OR model GLOB 'claude-*' OR model GLOB 'gemini-*')`,
      )
        .bind(app, now - BATCH_STUCK_MS, now - STUCK_MS)
        .first<number>('running')) ?? 0
    );
  }

  /** Records one breach of a budget premise (budget.ts PremiseKind) in its UTC month (migration 0009). */
  async recordPremiseBreach(
    breach: { month: string; app: string; kind: PremiseKind; costMicrousd: number; boundMicrousd: number },
    now = Date.now(),
  ): Promise<void> {
    const { month, app, kind, costMicrousd, boundMicrousd } = breach;
    await this.env.DB.prepare(PREMISE_BREACH_UPSERT)
      .bind(month, app, kind, Math.round(costMicrousd), Math.round(boundMicrousd), now)
      .run();
  }
  /**
   * The breaches recorded in one UTC month (`YYYY-MM`), at most one row per caller and kind, and an earlier month's batch
   * breaches since `batchSinceMs` (a batch is booked in the month it started, so one may settle in the next).
   */
  async premiseBreaches(month: string, batchSinceMs: number): Promise<PremiseBreach[]> {
    const { results } = await this.env.DB.prepare(PREMISE_BREACHES_SELECT)
      .bind(month, batchSinceMs)
      .all<{ app: string; kind: PremiseKind; count: number; max_microusd: number; last_ms: number }>();
    return results.map((row) => ({
      app: row.app,
      kind: row.kind,
      count: row.count,
      maxMicrousd: row.max_microusd,
      lastMs: row.last_ms,
    }));
  }
  /**
   * One caller's recorded estimate for the UTC month of `now` over every limited provider, in microusd: its budget
   * cap's spend, counted from its cap window's start (budget.ts capWindowStart). Read through requests_app_started, the
   * caller's own rows of the month.
   */
  async monthlyCallerTotal(app: string, now = Date.now()): Promise<number> {
    const date = new Date(now);
    const start = capWindowStart(await this.budget(), app, now);
    const end = Date.UTC(date.getUTCFullYear(), date.getUTCMonth() + 1, 1);
    return (
      (await this.env.DB.prepare(
        monthlyCostSql(`app = ? AND (model GLOB 'openai/*' OR model GLOB 'claude-*' OR model GLOB 'gemini-*')`),
      )
        .bind(app, start, end)
        .first<number>('cost')) ?? 0
    );
  }

  /**
   * Each API provider's failures for a refused key or account (MODEL_AUTH) since its last success, among the requests
   * started since `since`; a provider without such failures is left out (ops.ts provider_auth_failed).
   */
  async authFailures(since: number): Promise<{ provider: SpendProvider; failures: number }[]> {
    const result = await this.env.DB.prepare(
      `WITH recent AS (
        SELECT CASE WHEN model GLOB 'openai/*' THEN 'openai' WHEN model GLOB 'claude-*' THEN 'anthropic' ELSE 'gemini' END
          AS provider, started_ms, state,
          json_extract(COALESCE(json_extract(generation_json,'$.generation'),generation_json),'$.error.reason') AS reason
        FROM requests WHERE started_ms >= ?1 AND (model GLOB 'openai/*' OR model GLOB 'claude-*' OR model GLOB 'gemini-*'))
      SELECT provider, count(*) AS failures FROM recent AS failed WHERE reason = 'MODEL_AUTH' AND started_ms > COALESCE(
        (SELECT max(started_ms) FROM recent WHERE recent.provider = failed.provider AND recent.state = 'succeeded'), 0)
      GROUP BY provider`,
    )
      .bind(since)
      .all<{ provider: SpendProvider; failures: number }>();
    return result.results;
  }

  /** Registers a running request: its metadata row, and its body when the record keeps content (catalog.ts keepsContent). */
  async start(value: RequestRecord, request: GenerateRequest): Promise<void> {
    const generation = generationOf(value);
    const id = generation.name.slice('requests/'.length);
    const key = `requests/${value.app}/${id}.json`;
    if (value.contentAvailable)
      await this.env.REQUEST_BODIES.put(
        key,
        JSON.stringify({ request: toWire(GenerateRequestSchema, request), output: '' }),
        {
          httpMetadata: { contentType: 'application/json' },
        },
      );
    // input_hash is an unused legacy column; no caller supplies a replay identity anymore.
    await this.env.DB.prepare(
      "INSERT INTO requests (id,app,model,state,started_ms,body_key,content_expire_ms,input_hash,generation_json) VALUES (?,?,?,?,?,?,?,'',?)",
    )
      .bind(
        id,
        value.app,
        generation.model,
        value.state,
        millis(value.startedAt),
        key,
        millis(value.contentExpireTime),
        metadata(value),
      )
      .run();
  }
  /** Records the ended request (its body only when it keeps content); answers whether D1 holds its usage. */
  async finish(value: RequestRecord, request: GenerateRequest): Promise<boolean> {
    const generation = generationOf(value);
    const id = generation.name.slice('requests/'.length);
    try {
      if (value.contentAvailable)
        await this.env.REQUEST_BODIES.put(
          `requests/${value.app}/${id}.json`,
          JSON.stringify({
            request: toWire(GenerateRequestSchema, request),
            output: generation.output,
            ...(generation.observations ? { observations: toWire(ObservationsSchema, generation.observations) } : {}),
          }),
          { httpMetadata: { contentType: 'application/json' } },
        );
    } catch {
      value = { ...value, contentAvailable: false };
    }
    try {
      await this.env.DB.prepare(
        'UPDATE requests SET model = ?, state = ?, completed_ms = ?, generation_json = ? WHERE id = ?',
      )
        .bind(generation.model, value.state, millis(value.completedAt), metadata(value), id)
        .run();
      return true;
    } catch {
      // The caller still receives its result; the daily sweep marks the running row interrupted.
      console.warn('model_request_finish_unrecorded');
      return false;
    }
  }
  /**
   * Records an ended private call: as a row of its own for an isolate's first calls and when `alone` (its caller has
   * gone, so no later flush may come), else in its hour's rollup. Answers whether D1 holds its usage or will.
   */
  async finishPrivate(value: RequestRecord, alone = false): Promise<boolean> {
    const generation = generationOf(value);
    const stored: RequestRecord = { ...value, contentAvailable: false };
    const completedMs = millis(stored.completedAt) || Date.now();
    if (!alone) privateCallCount += 1;
    if (alone || privateCallCount <= PRIVATE_DIRECT_LIMIT)
      return await this.insertPrivateCall(stored, generation, completedMs);
    addToRollup(stored, generation, completedMs, Date.now());
    await this.flushDueRollups();
    return true;
  }
  /**
   * Writes the rollups that hold PRIVATE_ROLLUP_BATCH calls or have waited PRIVATE_ROLLUP_INTERVAL_MS, whichever hour,
   * model or state they are of. A completed private call never fails for it: what D1 refuses waits for the next flush.
   */
  private async flushDueRollups(): Promise<void> {
    const now = Date.now();
    for (const [bucketKey, entry] of [...privateRollups]) {
      const due = entry.pendingCalls >= PRIVATE_ROLLUP_BATCH || now - entry.lastFlushMs >= PRIVATE_ROLLUP_INTERVAL_MS;
      // Another call may have written it while this one waited for D1.
      if (!due || privateRollups.get(bucketKey) !== entry) continue;
      privateRollups.delete(bucketKey);
      if (!(await this.flushRollup(entry.last, generationOf(entry.last), entry))) restoreRollup(bucketKey, entry, now);
    }
  }
  /** Writes what is buffered now once it is due, so an isolate's last calls need no later one to reach D1. */
  async flushPrivateLater(): Promise<void> {
    if (!privateRollups.size) return;
    await new Promise((resolve) => setTimeout(resolve, PRIVATE_ROLLUP_INTERVAL_MS));
    await this.flushDueRollups();
  }
  /** Records one private call as a row of its own; false when D1 refuses it. */
  private async insertPrivateCall(
    stored: RequestRecord,
    generation: Generation,
    completedMs: number,
  ): Promise<boolean> {
    const id = generation.name.slice('requests/'.length);
    try {
      await this.env.DB.prepare(
        "INSERT INTO requests (id,app,model,state,started_ms,completed_ms,body_key,content_expire_ms,input_hash,generation_json) VALUES (?,?,?,?,?,?,?,?,'',?)",
      )
        .bind(
          id,
          stored.app,
          generation.model,
          stored.state,
          millis(stored.startedAt),
          completedMs,
          `requests/${stored.app}/${id}.json`,
          millis(stored.contentExpireTime),
          metadata(stored),
        )
        .run();
      return true;
    } catch {
      console.warn('private_request_d1_quota');
      return false;
    }
  }
  /** Adds a removed rollup bucket's totals to its hourly row, creating the row on the bucket's first flush; false when
   * D1 refuses it. */
  private async flushRollup(stored: RequestRecord, generation: Generation, entry: RollupEntry): Promise<boolean> {
    const usage = generation.usage;
    const seed = metadata(
      create(RequestRecordSchema, {
        ...stored,
        startedAt: timestamp(entry.hourMs),
        completedAt: timestamp(entry.maxCompletedMs),
        generation: {
          ...generation,
          name: `requests/${entry.id}`,
          output: '',
          usage: create(UsageSchema, {
            available: usage?.available ?? true,
            billingKind: usage?.billingKind ?? 'api',
            inputTokens: entry.inputTokens,
            outputTokens: entry.outputTokens,
            cachedInputTokens: entry.cachedInputTokens,
            cacheWriteTokens: entry.cacheWriteTokens,
            estimatedCostMicrousd: entry.costMicrousd,
          }),
        },
      }),
    );
    try {
      await this.env.DB.prepare(
        `INSERT INTO requests (id,app,model,state,started_ms,completed_ms,body_key,content_expire_ms,input_hash,generation_json)
         VALUES (?1,?2,?3,?4,?5,?6,?7,?8,'',?9)
         ON CONFLICT(id) DO UPDATE SET
           completed_ms = MAX(COALESCE(requests.completed_ms, 0), excluded.completed_ms),
           generation_json = json_set(
             requests.generation_json,
             '$.generation.usage.input_tokens',
             COALESCE(json_extract(requests.generation_json, '$.generation.usage.input_tokens'), 0) + ?10,
             '$.generation.usage.output_tokens',
             COALESCE(json_extract(requests.generation_json, '$.generation.usage.output_tokens'), 0) + ?11,
             '$.generation.usage.cached_input_tokens',
             COALESCE(json_extract(requests.generation_json, '$.generation.usage.cached_input_tokens'), 0) + ?12,
             '$.generation.usage.cache_write_tokens',
             COALESCE(json_extract(requests.generation_json, '$.generation.usage.cache_write_tokens'), 0) + ?13,
             '$.generation.usage.estimated_cost_microusd',
             COALESCE(json_extract(requests.generation_json, '$.generation.usage.estimated_cost_microusd'), 0) + ?14
           )`,
      )
        .bind(
          entry.id,
          stored.app,
          generation.model,
          stored.state,
          entry.hourMs,
          entry.maxCompletedMs,
          `requests/${stored.app}/${entry.id}.json`,
          entry.expireMs,
          seed,
          entry.inputTokens,
          entry.outputTokens,
          entry.cachedInputTokens,
          entry.cacheWriteTokens,
          entry.costMicrousd,
        )
        .run();
      return true;
    } catch {
      console.warn('private_request_d1_quota');
      return false;
    }
  }
  /** Registers a submitted private batch in one transaction: its mapping, and its request row running at the reservation. */
  async startBatch(value: RequestRecord, providerBatch: string, entryCount: number): Promise<void> {
    const generation = generationOf(value);
    const id = generation.name.slice('requests/'.length);
    const startedMs = millis(value.startedAt);
    await this.env.DB.batch([
      this.env.DB.prepare('INSERT INTO batches (id,app,provider_batch,entry_count,created_ms) VALUES (?,?,?,?,?)').bind(
        id,
        value.app,
        providerBatch,
        entryCount,
        startedMs,
      ),
      this.env.DB.prepare(
        "INSERT INTO requests (id,app,model,state,started_ms,body_key,content_expire_ms,input_hash,generation_json) VALUES (?,?,?,?,?,?,?,'',?)",
      ).bind(
        id,
        value.app,
        generation.model,
        value.state,
        startedMs,
        `requests/${value.app}/${id}.json`,
        millis(value.contentExpireTime),
        metadata(value),
      ),
    ]);
  }
  /** A private batch, or null when there is none under this ID. */
  async batch(id: string): Promise<BatchRow | null> {
    const row = await this.env.DB.prepare(
      `SELECT b.app, b.provider_batch, b.entry_count, r.model, r.state, r.started_ms,
        json_extract(COALESCE(json_extract(r.generation_json,'$.generation'),r.generation_json),'$.usage.estimated_cost_microusd') AS cost
        FROM batches b JOIN requests r ON r.id = b.id WHERE b.id = ?`,
    )
      .bind(id)
      .first<{
        app: string;
        provider_batch: string;
        entry_count: number;
        model: string;
        state: string;
        started_ms: number;
        cost: number | null;
      }>();
    return row
      ? {
          app: row.app,
          providerBatch: row.provider_batch,
          entryCount: row.entry_count,
          model: row.model,
          state: row.state,
          startedMs: row.started_ms,
          costMicrousd: row.cost ?? 0,
        }
      : null;
  }
  /**
   * Settles a private batch's request row once: its final state and usage, from running (or from interrupted, when the
   * daily sweep reached it before its caller collected it). Answers whether this call settled it.
   */
  async settleBatch(value: RequestRecord): Promise<boolean> {
    const id = generationOf(value).name.slice('requests/'.length);
    const result = await this.env.DB.prepare(
      `UPDATE requests SET state = ?, completed_ms = ?, generation_json = ?
        WHERE id = ? AND state IN ('running','interrupted')`,
    )
      .bind(value.state, millis(value.completedAt), metadata(value), id)
      .run();
    return result.meta.changes > 0;
  }
  async detail(id: string): Promise<RequestRecord> {
    const row = await this.env.DB.prepare('SELECT * FROM requests WHERE id = ?').bind(id).first<RequestRow>();
    if (!row) throw new RpcError(Code.NOT_FOUND, 'REQUEST_NOT_FOUND', 'Request metadata is no longer available.');
    const value = record(row);
    const object =
      row.content_expire_ms > Date.now() && value.contentAvailable
        ? await this.env.REQUEST_BODIES.get(row.body_key)
        : null;
    if (!object) return { ...value, contentAvailable: false };
    const body = await object.json<RequestBody>();
    const original = body.request ?? {
      ...body.config,
      ...body.config?.parameters,
      model: body.config?.model ?? row.model,
      input: body.input ?? '',
    };
    return {
      ...value,
      request: fromWire(GenerateRequestSchema, original).message,
      generation: value.generation && {
        ...value.generation,
        output: body.output,
        ...(body.observations ? { observations: fromWire(ObservationsSchema, body.observations).message } : {}),
      },
      contentAvailable: true,
    };
  }
  async list(query: ListRequestsRequest) {
    const size = query.pageSize || 20;
    if (!Number.isInteger(size) || size < 1 || size > 100)
      invalid('INVALID_PAGE_SIZE', 'Page size must be between 1 and 100.');
    const where = ['started_ms >= ?'];
    const values: (string | number)[] = [Math.max(Date.now() - METADATA_DAYS * DAY, millis(query.fromTime))];
    if (query.toTime) {
      where.push('started_ms < ?');
      values.push(millis(query.toTime));
    }
    for (const [column, value] of [
      ['app', query.app],
      ['model', query.model],
      ['state', query.state],
    ] as const) {
      if (value) {
        where.push(`${column} = ?`);
        values.push(value);
      }
    }
    if (query.pageToken) {
      let cursor: { time: number; id: string };
      try {
        cursor = JSON.parse(atob(query.pageToken)) as { time: number; id: string };
      } catch {
        invalid('INVALID_PAGE_TOKEN', 'Reload the request list.');
      }
      if (!Number.isSafeInteger(cursor.time) || typeof cursor.id !== 'string')
        invalid('INVALID_PAGE_TOKEN', 'Reload the request list.');
      where.push('(started_ms < ? OR (started_ms = ? AND id < ?))');
      values.push(cursor.time, cursor.time, cursor.id);
    }
    const result = await this.env.DB.prepare(
      `SELECT * FROM requests WHERE ${where.join(' AND ')} ORDER BY started_ms DESC,id DESC LIMIT ?`,
    )
      .bind(...values, size + 1)
      .all<RequestRow>();
    const rows = result.results.slice(0, size);
    const last = rows.at(-1);
    return create(ListRequestsResponseSchema, {
      requests: rows.map((row) => ({ ...record(row), contentAvailable: false })),
      nextPageToken:
        result.results.length > size && last ? btoa(JSON.stringify({ time: last.started_ms, id: last.id })) : '',
    });
  }
  async usage(query: GetUsageRequest) {
    const days = query.days || 7;
    if (!Number.isInteger(days) || days < 1 || days > METADATA_DAYS)
      invalid('INVALID_RANGE', 'Choose between 1 and 90 days.');
    const where = ['started_ms >= ?'];
    const values: (string | number)[] = [Math.floor(Date.now() / DAY) * DAY - (days - 1) * DAY];
    if (query.app) {
      where.push('app = ?');
      values.push(query.app);
    }
    if (query.model) {
      where.push('model = ?');
      values.push(query.model);
    }
    const unit = days === 1 ? 3_600_000 : DAY;
    const count = (key: string) => `sum(COALESCE(json_extract(result,'$.usage.${key}'),0))`;
    const tokenSums = ['input_tokens', 'output_tokens', 'cached_input_tokens', 'cache_write_tokens']
      .map((key) => `${count(key)} AS ${key}`)
      .join(',');
    interface Bucket {
      time: number;
      model: string;
      billing_kind: string;
      request_count: number;
      success_count: number;
      failure_count: number;
      input_tokens: number;
      output_tokens: number;
      cached_input_tokens: number;
      cache_write_tokens: number;
      estimated_cost_microusd: number | null;
      usage_available_count: number;
      cost_available_count: number;
    }
    const rows = await this.env.DB.prepare(
      `WITH selected AS (
      SELECT *, COALESCE(json_extract(generation_json,'$.generation'),generation_json) AS result FROM requests WHERE ${where.join(' AND ')}
    ) SELECT (started_ms / ${unit}) * ${unit} AS time, model,
      COALESCE(json_extract(result,'$.usage.billing_kind'),'') AS billing_kind,
      count(*) AS request_count, sum(state = 'succeeded') AS success_count,
      sum(state IN ('failed','cancelled','interrupted')) AS failure_count,
      ${tokenSums},
      CASE WHEN count(json_extract(result,'$.usage.estimated_cost_microusd')) > 0 THEN ${count('estimated_cost_microusd')} ELSE NULL END AS estimated_cost_microusd,
      count(json_extract(result,'$.usage.estimated_cost_microusd')) AS cost_available_count,
      ${count('available')} AS usage_available_count
      FROM selected GROUP BY time,model,billing_kind ORDER BY time,model,billing_kind`,
    )
      .bind(...values)
      .all<Bucket>();
    return create(UsageSummarySchema, {
      buckets: rows.results.map((row) =>
        create(UsageBucketSchema, {
          time: timestamp(row.time),
          model: row.model,
          provider: providerFor(row.model),
          billingKind: row.billing_kind,
          requestCount: row.request_count,
          successCount: row.success_count,
          failureCount: row.failure_count,
          inputTokens: row.input_tokens,
          outputTokens: row.output_tokens,
          cachedInputTokens: row.cached_input_tokens,
          cacheWriteTokens: row.cache_write_tokens,
          ...(row.estimated_cost_microusd !== null ? { estimatedCostMicrousd: row.estimated_cost_microusd } : {}),
          usageAvailableCount: row.usage_available_count,
          costAvailableCount: row.cost_available_count,
        }),
      ),
    });
  }
  async cleanup(now = Date.now()): Promise<void> {
    // A deploy or reset can cut a call off before finish(); its result is unknown, never retried.
    await this.env.DB.prepare(
      `UPDATE requests SET state = 'interrupted', completed_ms = ?1,
      generation_json = json_set(generation_json, '$.state', 'interrupted', '$.completed_at', ?2)
      WHERE id IN (SELECT id FROM requests WHERE state = 'running' AND started_ms < ?3
        AND ${batchLostSql('?4', '?5')} LIMIT 1000)`,
    )
      .bind(now, new Date(now).toISOString(), now - STUCK_MS, now - BATCH_STUCK_MS, now - PRIVATE_BATCH_STUCK_MS)
      .run();
    await this.env.DB.prepare(
      'DELETE FROM requests WHERE id IN (SELECT id FROM requests WHERE started_ms < ? LIMIT 1000)',
    )
      .bind(now - METADATA_DAYS * DAY)
      .run();
    // A private batch's mapping goes with its request row's metadata.
    await this.env.DB.prepare(
      'DELETE FROM batches WHERE id IN (SELECT id FROM batches WHERE created_ms < ? LIMIT 1000)',
    )
      .bind(now - METADATA_DAYS * DAY)
      .run();
    // Budget premise breaches (migration 0009) as old as the metadata; last, so a missing table stops nothing else.
    await this.env.DB.prepare('DELETE FROM budget_breaches WHERE last_ms < ?')
      .bind(now - METADATA_DAYS * DAY)
      .run()
      .catch(() => undefined);
  }
}
