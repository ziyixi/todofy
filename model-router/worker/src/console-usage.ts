/**
 * What the owner's console draws: the usage summary of the first page and the detail one opened chart asks for. Every
 * read is bounded in time (`requests_started`, or `requests_app_started` for one caller) and stays free of content.
 *
 * A row of `requests` is one call, except an hour of a private caller's calls (store.ts finishPrivate, `call_count`) and
 * a private batch (`batches.entry_count`); CALLS and FAILED count the calls behind a row.
 */
import { create } from '@ziyixi/proto/protobuf';
import {
  CallSpeedSchema,
  FeatureUsageSchema,
  FailureCountSchema,
  UsageBucketSchema,
  UsageDetailSchema,
  UsageSummarySchema,
  type CallSpeed,
  type GetUsageDetailRequest,
  type GetUsageRequest,
  type UsageBucket,
  type UsageDetail,
  type UsageSummary,
} from '@ziyixi/proto/modelrouter/inference/v1/console_pb';
import { providerFor } from './catalog.ts';
import { invalid } from './errors.ts';
import { localDays } from './local-days.ts';
import { DAY, METADATA_DAYS, millis, record, timestamp, type RequestRow } from './store.ts';

const HOUR = 3_600_000;
/** The summary's speeds cover this many UTC days, today included. */
const SPEED_DAYS = 7;
const DETAIL_DAYS = 31;
const COSTLIEST = 8;
const FEATURES = 20;

const RESULT = `COALESCE(json_extract(generation_json,'$.generation'),generation_json)`;
const CALLS = `COALESCE(json_extract(generation_json,'$.call_count'),(SELECT entry_count FROM batches WHERE batches.id = requests.id),1)`;
const FAILED = `CASE WHEN state IN ('failed','cancelled','interrupted') THEN
  COALESCE(json_extract(generation_json,'$.failed_call_count'),json_extract(generation_json,'$.call_count'),1) ELSE 0 END`;
/** An hourly row written before it counted its calls. */
const UNCOUNTED = `(id GLOB 'private-rollup-*' AND json_extract(generation_json,'$.call_count') IS NULL)`;

interface Range {
  /** A WHERE clause over `requests` with numbered parameters. */
  where: string;
  values: (string | number)[];
}

function range(from: number, to: number | null, app: string, model: string): Range {
  const where = ['started_ms >= ?1'];
  const values: (string | number)[] = [from];
  const add = (condition: string, value: string | number) => {
    values.push(value);
    where.push(`${condition} ?${String(values.length)}`);
  };
  if (to !== null) add('started_ms <', to);
  if (app) add('app =', app);
  if (model) add('model =', model);
  return { where: where.join(' AND '), values };
}

interface BucketRow {
  time: number;
  app: string;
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
  count_partial: number;
}

/** When the UTC hour of a call began. */
const HOUR_START = `(started_ms / ${String(HOUR)}) * ${String(HOUR)}`;

/** The calls of the range added up by what `start` (SQL) says began their time, their caller and their model. */
function buckets(db: D1Database, { where, values }: Range, start: string): D1PreparedStatement {
  const total = (key: string) => `sum(COALESCE(json_extract(result,'$.usage.${key}'),0)) AS ${key}`;
  const cost = `json_extract(result,'$.usage.estimated_cost_microusd')`;
  return db
    .prepare(
      `WITH selected AS (
        SELECT started_ms, app, model, state, ${RESULT} AS result, ${CALLS} AS calls, ${FAILED} AS failed,
          ${UNCOUNTED} AS uncounted FROM requests WHERE ${where}
      ) SELECT ${start} AS time, app, model,
        COALESCE(json_extract(result,'$.usage.billing_kind'),'') AS billing_kind,
        sum(calls) AS request_count, sum(CASE state WHEN 'running' THEN 0 ELSE calls - failed END) AS success_count,
        sum(failed) AS failure_count,
        ${['input_tokens', 'output_tokens', 'cached_input_tokens', 'cache_write_tokens'].map(total).join(',')},
        sum(${cost}) AS estimated_cost_microusd,
        sum(CASE WHEN ${cost} IS NULL THEN 0 ELSE calls END) AS cost_available_count,
        sum(CASE WHEN json_extract(result,'$.usage.available') THEN calls ELSE 0 END) AS usage_available_count,
        max(uncounted) AS count_partial
        FROM selected GROUP BY 1, 2, 3, 4 ORDER BY 1, 2, 3, 4`,
    )
    .bind(...values);
}

function toBucket(row: BucketRow): UsageBucket {
  return create(UsageBucketSchema, {
    time: timestamp(row.time),
    app: row.app,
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
    countPartial: row.count_partial === 1,
  });
}

interface SpeedRow {
  part: string | number;
  request_count: number;
  failure_count: number;
  batch_count: number;
  median_ms: number | null;
  slow_ms: number | null;
  last_start_ms: number;
}

/**
 * Calls, failures and speed by caller or, with a unit, by time. A time is a succeeded text call's own; an hourly row
 * holds that of one of its calls, and embeddings and batches have none that says anything.
 */
function speeds(db: D1Database, { where, values }: Range, unit: number | null): D1PreparedStatement {
  const part = unit === null ? 'app' : `(started_ms / ${String(unit)}) * ${String(unit)}`;
  return db
    .prepare(
      `WITH selected AS MATERIALIZED (
        SELECT ${part} AS part, started_ms, ${CALLS} AS calls, ${FAILED} AS failed,
          json_extract(generation_json,'$.batch') IS 1 AS batch,
          CASE WHEN state = 'succeeded' AND json_extract(generation_json,'$.batch') IS NOT 1 AND model NOT GLOB '@cf/*'
            THEN json_extract(generation_json,'$.duration_ms') END AS duration
        FROM requests WHERE ${where}
      ), timed AS MATERIALIZED (
        SELECT part, duration, row_number() OVER (PARTITION BY part ORDER BY duration) AS place,
          count(*) OVER (PARTITION BY part) AS n FROM selected WHERE duration > 0
      ), summed AS (
        SELECT part, sum(calls) AS request_count, sum(failed) AS failure_count,
          sum(CASE WHEN batch THEN calls ELSE 0 END) AS batch_count, max(started_ms) AS last_start_ms
        FROM selected GROUP BY part
      ), placed AS (
        SELECT part, max(CASE WHEN place = (n + 1) / 2 THEN duration END) AS median_ms,
          max(CASE WHEN place = (n * 95 + 99) / 100 THEN duration END) AS slow_ms FROM timed GROUP BY part
      ) SELECT summed.*, median_ms, slow_ms FROM summed LEFT JOIN placed USING (part) ORDER BY part`,
    )
    .bind(...values);
}

function toSpeed(row: SpeedRow): CallSpeed {
  return create(CallSpeedSchema, {
    ...(typeof row.part === 'number' ? { time: timestamp(row.part) } : { app: row.part }),
    requestCount: row.request_count,
    failureCount: row.failure_count,
    batchCount: row.batch_count,
    ...(row.median_ms === null ? {} : { medianMs: row.median_ms }),
    ...(row.slow_ms === null ? {} : { slowMs: row.slow_ms }),
    lastStartTime: timestamp(row.last_start_ms),
  });
}

const today = (now: number): number => Math.floor(now / DAY) * DAY;

export async function usageSummary(db: D1Database, query: GetUsageRequest, now = Date.now()): Promise<UsageSummary> {
  const days = query.days || 7;
  if (!Number.isInteger(days) || days < 1 || days > METADATA_DAYS)
    invalid('INVALID_RANGE', 'Choose between 1 and 90 days.');
  const { from, start } = localDays(query.timeZone, days, now);
  const [usage, speed] = await db.batch([
    buckets(db, range(from, null, query.app, query.model), days === 1 ? HOUR_START : start),
    speeds(db, range(today(now) - (SPEED_DAYS - 1) * DAY, null, '', ''), null),
  ]);
  return create(UsageSummarySchema, {
    buckets: ((usage?.results ?? []) as BucketRow[]).map(toBucket),
    speeds: ((speed?.results ?? []) as SpeedRow[]).map(toSpeed),
  });
}

export async function usageDetail(db: D1Database, query: GetUsageDetailRequest): Promise<UsageDetail> {
  const to = millis(query.toTime) || Date.now();
  const from = millis(query.fromTime) || to - DETAIL_DAYS * DAY;
  if (to <= from || to - from > DETAIL_DAYS * DAY) invalid('INVALID_RANGE', 'Choose a range of at most 31 days.');
  const chosen = range(from, to, query.app, query.model);
  const hourly = to - from <= DAY;
  const [costliest, failures, speed, features, hours] = await db.batch([
    db
      .prepare(
        `SELECT *, CASE WHEN ${UNCOUNTED} THEN 0 ELSE ${CALLS} END AS calls FROM requests WHERE ${chosen.where}
          AND json_extract(${RESULT},'$.usage.billing_kind') = 'api'
          AND json_extract(${RESULT},'$.usage.estimated_cost_microusd') > 0
          ORDER BY json_extract(${RESULT},'$.usage.estimated_cost_microusd') DESC, started_ms DESC LIMIT ${String(COSTLIEST)}`,
      )
      .bind(...chosen.values),
    db
      .prepare(
        `SELECT COALESCE(json_extract(${RESULT},'$.error.reason'),upper(state)) AS reason, sum(${FAILED}) AS failures
          FROM requests WHERE ${chosen.where} AND state IN ('failed','cancelled','interrupted')
          GROUP BY 1 ORDER BY 2 DESC, 1`,
      )
      .bind(...chosen.values),
    speeds(db, chosen, hourly ? HOUR : DAY),
    db
      .prepare(
        `SELECT COALESCE(json_extract(generation_json,'$.feature'),'') AS feature, sum(${CALLS}) AS calls,
          sum(${FAILED}) AS failures, sum(CASE json_extract(${RESULT},'$.usage.billing_kind') WHEN 'subscription' THEN 0
            ELSE COALESCE(json_extract(${RESULT},'$.usage.estimated_cost_microusd'),0) END) AS cost
          FROM requests WHERE ${chosen.where} GROUP BY 1 ORDER BY 4 DESC, 2 DESC, 1 LIMIT ${String(FEATURES)}`,
      )
      .bind(...chosen.values),
    ...(hourly ? [buckets(db, chosen, HOUR_START)] : []),
  ]);
  return create(UsageDetailSchema, {
    costliest: ((costliest?.results ?? []) as (RequestRow & { calls: number })[]).map((row) => ({
      ...record(row),
      callCount: row.calls,
      contentAvailable: false,
    })),
    failures: ((failures?.results ?? []) as { reason: string; failures: number }[]).map((row) =>
      create(FailureCountSchema, { reason: row.reason, failureCount: row.failures }),
    ),
    speeds: ((speed?.results ?? []) as SpeedRow[]).map(toSpeed),
    features: ((features?.results ?? []) as { feature: string; calls: number; failures: number; cost: number }[]).map(
      ({ feature, calls, failures: failed, cost }) =>
        create(FeatureUsageSchema, {
          feature,
          requestCount: calls,
          failureCount: failed,
          estimatedCostMicrousd: cost,
        }),
    ),
    buckets: ((hours?.results ?? []) as BucketRow[]).map(toBucket),
  });
}
