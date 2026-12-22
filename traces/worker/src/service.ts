/**
 * TracesApi (proto/traces/query/v1): what Home reads, over its service binding only. It has no HTTP route. A refusal
 * throws an Error whose message is an ErrorCode's wire name.
 */
import { WorkerEntrypoint } from 'cloudflare:workers';
import type * as wire from '@ziyixi/proto/traces/query/v1/traces_query_service_wire';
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
  listDays(): Promise<wire.ListDaysResponse> {
    return answered((async () => await traces(this.env).listDays())());
  }

  listRequests(input: wire.ListRequestsRequest): Promise<wire.ListRequestsResponse> {
    return accepted((async () => await traces(this.env).listRequests(input))());
  }

  summarizeRequests(input: wire.SummarizeRequestsRequest): Promise<wire.SummarizeRequestsResponse> {
    return accepted((async () => await traces(this.env).summarizeRequests(input))());
  }

  getWork(input: wire.GetWorkRequest): Promise<wire.GetWorkResponse> {
    return accepted((async () => await traces(this.env).getWork(input))());
  }
}
