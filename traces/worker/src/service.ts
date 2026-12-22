/**
 * TracesApi (proto/traces/query/v2): what Home reads, over its service binding only. It has no HTTP route. A refusal
 * throws an Error whose message is an ErrorCode's wire name.
 */
import { WorkerEntrypoint } from 'cloudflare:workers';
import type * as wire from '@ziyixi/proto/traces/query/v2/traces_query_service_wire';
import { traces, type Env } from './env.ts';
import type { Answer } from './query.ts';

const refusal = (code: wire.ErrorCode) => new Error(code);

async function answered<T>(call: Promise<T>): Promise<T> {
  try {
    return await call;
  } catch {
    throw refusal('unavailable');
  }
}

async function accepted<T>(call: Promise<Answer<T>>): Promise<T> {
  const answer = await answered(call);
  if ('refused' in answer) throw refusal(answer.refused);
  return answer.ok;
}

export class TracesApi extends WorkerEntrypoint<Env> implements wire.TracesQueryService {
  countRequests(input: wire.CountRequestsRequest): Promise<wire.CountRequestsResponse> {
    return accepted((async () => await traces(this.env).countRequests(input))());
  }

  listRequests(input: wire.ListRequestsRequest): Promise<wire.ListRequestsResponse> {
    return accepted((async () => await traces(this.env).listRequests(input))());
  }

  getWork(input: wire.GetWorkRequest): Promise<wire.GetWorkResponse> {
    return accepted((async () => await traces(this.env).getWork(input))());
  }
}
