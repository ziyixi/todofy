/**
 * The trace store's TracesApi entrypoint (traces.query.v2), for the page 请求追踪 (docs/design.md "Requests"): what the
 * services ran, how long it took and what failed. Every answer is one call, read with the contract's rules; nothing is
 * kept here, so none of it is in HomeState or in its backup, and no tick reads it.
 */
import {
  CountRequestsResponseSchema,
  GetWorkResponseSchema,
  ListRequestsResponseSchema,
} from '@ziyixi/proto/traces/query/v2/traces_query_service_pb';
import type * as traces from '@ziyixi/proto/traces/query/v2/traces_query_service_wire';
import type { DescMessage } from '@ziyixi/proto/protobuf';
import type { WireOf } from '@ziyixi/proto/wire-json';
import type { Env, TracesEntrypoint } from './env.ts';
import { callOps, conform, type OpsCall } from './ops-client.ts';

/** An archived day is brought back by the first call that asks for it: some seconds, once. */
const TIMEOUT_MS = 25_000;
/** A year's hours, a page, or the 5000 timed pieces of one piece of work fit below. */
const MAX_CHARS = 4 * 1024 * 1024;

/** What the store refuses itself; anything else is that it did not answer. */
const REFUSALS = ['invalid_input', 'not_found'] as const;
type Refusal = (typeof REFUSALS)[number];
export type StoreAnswer<T> = OpsCall<T, Refusal>;

function call<Desc extends DescMessage>(
  env: Env,
  schema: Desc,
  read: (api: Service<TracesEntrypoint>) => PromiseLike<unknown>,
): Promise<StoreAnswer<WireOf<Desc>>> {
  const api = env.TRACES;
  return callOps(
    () => (api === undefined ? Promise.reject(new Error('unavailable')) : read(api)),
    (value) => conform(schema, value),
    TIMEOUT_MS,
    REFUSALS,
    MAX_CHARS,
  );
}

/** How many there are, by hour, service, name and duration. */
export function readCounts(
  env: Env,
  request: traces.CountRequestsRequest,
): Promise<StoreAnswer<traces.CountRequestsResponse>> {
  return call(env, CountRequestsResponseSchema, (api) => api.countRequests(request));
}

/** A page of them, newest first. */
export function readRequests(
  env: Env,
  request: traces.ListRequestsRequest,
): Promise<StoreAnswer<traces.ListRequestsResponse>> {
  return call(env, ListRequestsResponseSchema, (api) => api.listRequests(request));
}

/** Every step of the piece of work a trace belongs to. */
export function readWork(env: Env, request: traces.GetWorkRequest): Promise<StoreAnswer<traces.GetWorkResponse>> {
  return call(env, GetWorkResponseSchema, (api) => api.getWork(request));
}
