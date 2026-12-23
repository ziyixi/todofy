import { keeping } from '@ziyixi/offline-shell/quick';
import {
  createHttpClient,
  HttpEncodeError,
  HttpResponseError,
  RpcStatusError,
  type HttpCall,
} from '@ziyixi/proto/http-client';

import { fromWire, toWire } from '@ziyixi/proto/wire-json';
import {
  GenerationSchema,
  GenerateRequestSchema,
  ListModelsResponseSchema,
  ModelService,
} from '@ziyixi/proto/modelrouter/inference/v1/inference_pb';
import type { GenerateRequest, Generation, Model } from '@ziyixi/proto/modelrouter/inference/v1/inference_wire';

import {
  ConsoleService,
  GetUsageDetailRequestSchema,
  ListRequestsRequestSchema,
  ListRequestsResponseSchema,
  RequestRecordSchema,
  UsageDetailSchema,
  UsageSummarySchema,
} from '@ziyixi/proto/modelrouter/inference/v1/console_pb';
import type {
  ListRequestsResponse,
  RequestRecord,
  UsageDetail,
  UsageSummary,
} from '@ziyixi/proto/modelrouter/inference/v1/console_wire';
import { modelErrorExplanation } from './format';

/** Which requests to list: started in this time, and of one caller, model or state unless left empty. */
export interface RequestQuery {
  from: number;
  to: number;
  app: string;
  model: string;
  state: string;
}
/** One opened chart: a range of at most 31 days, of one caller or model unless left out. */
export interface DetailQuery {
  from: number;
  to: number;
  app?: string;
  model?: string;
}
export interface RouterApi {
  listModels: () => Promise<readonly Model[]>;
  listRequests: (query: RequestQuery, pageToken?: string) => Promise<ListRequestsResponse>;
  getRequest: (name: string) => Promise<RequestRecord>;
  /** The daily buckets follow the days of `timeZone`, UTC when left out. */
  getUsage: (days: number, timeZone?: string) => Promise<UsageSummary>;
  getUsageDetail: (query: DetailQuery) => Promise<UsageDetail>;
  generate: (request: GenerateRequest) => Promise<Generation>;
}

export class ApiError extends Error {
  readonly reason: string;
  readonly status: number;
  constructor(message: string, reason: string, status: number) {
    super(message);
    this.name = 'ApiError';
    this.reason = reason;
    this.status = status;
  }
}

function apiError(error: unknown): ApiError {
  if (error instanceof ApiError) return error;
  if (error instanceof RpcStatusError) {
    const { reason = 'REQUEST_FAILED', httpStatus } = error.status;
    // The status itself is written for developers, in English.
    return new ApiError(modelErrorExplanation(reason) ?? `请求失败（${reason}）`, reason, httpStatus);
  }
  if (error instanceof HttpEncodeError) return new ApiError('请求参数无效。', 'BAD_REQUEST', 400);
  if (error instanceof HttpResponseError)
    return new ApiError('服务返回了无法识别的响应，请刷新后重试。', 'BAD_RESPONSE', error.httpStatus);
  return new ApiError('无法连接 ModelRouter，或登录已过期。请刷新页面后重试。', 'NETWORK_ERROR', 0);
}

async function sameOrigin(url: string, init: RequestInit = {}): Promise<Response> {
  try {
    return await fetch(url, { ...init, credentials: 'same-origin', cache: 'no-store', redirect: 'error' });
  } catch {
    throw apiError(null);
  }
}

export async function send(call: HttpCall): Promise<Response> {
  const mutation = !['GET', 'HEAD', 'OPTIONS'].includes(call.httpMethod);
  const headers: Record<string, string> = { Accept: 'application/json' };
  if (mutation || call.body !== undefined) headers['Content-Type'] = 'application/json';
  if (mutation) headers['X-CSRF-Token'] = '1';
  return sameOrigin(call.url, {
    method: call.httpMethod,
    headers,
    ...(call.body === undefined ? {} : { body: call.body }),
  });
}

/** The pages open with the lists and sums they showed last. One request's own record is always asked. */
const keptSend = keeping(send, { only: [/\/(?:models|requests|usage|usage\/detail)$/] });
const model = createHttpClient(ModelService, keptSend);
const owner = createHttpClient(ConsoleService, keptSend);

async function request<T>(operation: () => Promise<T>): Promise<T> {
  try {
    return await operation();
  } catch (error) {
    throw apiError(error);
  }
}

export const api: RouterApi = {
  listModels: () => request(async () => toWire(ListModelsResponseSchema, await model.listModels({})).models ?? []),
  listRequests: ({ from, to, app, model: modelName, state }, pageToken = '') =>
    request(async () => {
      const query = fromWire(ListRequestsRequestSchema, {
        page_size: 30,
        ...(pageToken ? { page_token: pageToken } : {}),
        ...(app ? { app } : {}),
        ...(modelName ? { model: modelName } : {}),
        ...(state ? { state } : {}),
        from_time: new Date(from).toISOString(),
        to_time: new Date(to).toISOString(),
      }).message;
      return toWire(ListRequestsResponseSchema, await owner.listRequests(query));
    }),
  getRequest: (name) => request(async () => toWire(RequestRecordSchema, await owner.getRequest({ name }))),
  getUsage: (days, timeZone = '') =>
    request(async () => toWire(UsageSummarySchema, await owner.getUsage({ days, timeZone }))),
  getUsageDetail: ({ from, to, app = '', model: modelName = '' }) =>
    request(async () => {
      const query = fromWire(GetUsageDetailRequestSchema, {
        app,
        model: modelName,
        from_time: new Date(from).toISOString(),
        to_time: new Date(to).toISOString(),
      }).message;
      return toWire(UsageDetailSchema, await owner.getUsageDetail(query));
    }),
  generate: (input) =>
    request(async () => toWire(GenerationSchema, await model.generate(fromWire(GenerateRequestSchema, input).message))),
};
