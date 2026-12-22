/**
 * The trace store's TracesApi entrypoint (traces.query.v1), for the page 请求 (docs/design.md "Requests"): what the
 * services ran, how long it took and what failed. A page is one round of calls and an opened request one call, read with
 * the contract's rules; nothing is kept here, so none of it is in HomeState or in its backup, and no tick reads it.
 */
import {
  GetWorkResponseSchema,
  ListDaysResponseSchema,
  ListRequestsResponseSchema,
  SummarizeRequestsResponseSchema,
} from '@ziyixi/proto/traces/query/v1/traces_query_service_pb';
import type * as traces from '@ziyixi/proto/traces/query/v1/traces_query_service_wire';
import type { DescMessage } from '@ziyixi/proto/protobuf';
import type { WireOf } from '@ziyixi/proto/wire-json';
import type { Env, TracesEntrypoint } from './env.ts';
import { callOps, conform, type OpsCall } from './ops-client.ts';

/** An archived day is brought back by the first call that asks for it: some seconds, once. */
const TIMEOUT_MS = 25_000;
/** 500 requests, or the 5000 timed pieces of one piece of work, fit below. */
const MAX_CHARS = 4 * 1024 * 1024;
/** Both lists show the first few and open more in a window. */
const LISTED = 60;
const STEPS = 500;

/** A stretch of time; the last 24 hours without one. */
export type Stretch = Pick<traces.SummarizeRequestsRequest, 'start_time' | 'end_time'>;

export interface RequestsAnswers {
  readonly days: traces.ListDaysResponse;
  readonly summary: traces.SummarizeRequestsResponse;
  readonly steps: traces.ListRequestsResponse;
  readonly slowest: traces.ListRequestsResponse;
  readonly failed: traces.ListRequestsResponse;
}

/** What the store refuses itself; anything else is that it did not answer. */
const REFUSALS = ['invalid_input', 'not_found'] as const;
type Refusal = (typeof REFUSALS)[number];

function call<Desc extends DescMessage>(
  env: Env,
  schema: Desc,
  read: (api: Service<TracesEntrypoint>) => PromiseLike<unknown>,
): Promise<OpsCall<WireOf<Desc>, Refusal>> {
  const api = env.TRACES;
  return callOps(
    () => (api === undefined ? Promise.reject(new Error('unavailable')) : read(api)),
    (value) => conform(schema, value),
    TIMEOUT_MS,
    REFUSALS,
    MAX_CHARS,
  );
}

/** What the page shows of `stretch`. */
export async function readRequests(env: Env, stretch: Stretch): Promise<OpsCall<RequestsAnswers, Refusal>> {
  // The first call brings an archived day back; the others find it there.
  const summary = await call(env, SummarizeRequestsResponseSchema, (api) => api.summarizeRequests(stretch));
  if (!summary.ok) return summary;
  const list = (filter: traces.ListRequestsRequest) =>
    call(env, ListRequestsResponseSchema, (api) => api.listRequests({ ...stretch, ...filter }));
  const [days, steps, slowest, failed] = await Promise.all([
    call(env, ListDaysResponseSchema, (api) => api.listDays({})),
    list({ steps_only: true, limit: STEPS }),
    list({ order: 'slowest', limit: LISTED }),
    list({ failed_only: true, limit: LISTED }),
  ]);
  if (!days.ok) return days;
  if (!steps.ok) return steps;
  if (!slowest.ok) return slowest;
  if (!failed.ok) return failed;
  const value = {
    days: days.value,
    summary: summary.value,
    steps: steps.value,
    slowest: slowest.value,
    failed: failed.value,
  };
  return { ok: true, value };
}

/** Every step of the piece of work a trace belongs to. */
export function readWork(env: Env, request: traces.GetWorkRequest): Promise<OpsCall<traces.GetWorkResponse, Refusal>> {
  return call(env, GetWorkResponseSchema, (api) => api.getWork(request));
}
