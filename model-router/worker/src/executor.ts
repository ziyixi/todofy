/** Private VPS heartbeats stay within Router; every public call returns final JSON. */
import { createHttpClient, RpcStatusError } from '@ziyixi/proto/http-client';
import { ModelService } from '@ziyixi/proto/modelrouter/inference/v1/inference_pb';
import { inject } from '@ziyixi/tracing';
import type { Env } from './types.ts';
import { Code, precondition, RpcError, unavailable } from './errors.ts';

/** The answer ended, or its connection broke, before the final result. */
const interrupted = (): never =>
  unavailable('MODEL_EXECUTOR_INTERRUPTED', 'Model executor disconnected before its final result.');

export async function finalResponse(response: Response): Promise<Response> {
  if (!response.ok || !response.headers.get('content-type')?.includes('text/event-stream')) return response;
  const reader = (response.body as ReadableStream<Uint8Array> | null)?.getReader();
  if (!reader) unavailable('MODEL_EXECUTOR_INVALID_RESPONSE', 'Model executor returned no result.');
  const next = () => reader.read().catch(interrupted);
  let buffer = '';
  const decoder = new TextDecoder();
  try {
    for (let chunk = await next(); !chunk.done; chunk = await next()) {
      buffer = (buffer + decoder.decode(chunk.value, { stream: true })).replaceAll('\r\n', '\n');
      if (buffer.length > 16 * 1024 * 1024)
        unavailable('MODEL_EXECUTOR_INVALID_RESPONSE', 'Model executor response exceeded its limit.');
      let boundary: number;
      while ((boundary = buffer.indexOf('\n\n')) >= 0) {
        const frame = buffer.slice(0, boundary);
        buffer = buffer.slice(boundary + 2);
        const event = frame
          .split('\n')
          .find((line) => line.startsWith('event:'))
          ?.slice(6)
          .trim();
        const data = frame
          .split('\n')
          .filter((line) => line.startsWith('data:'))
          .map((line) => line.slice(5).trimStart())
          .join('\n');
        if (event === 'result') return new Response(data, { headers: { 'content-type': 'application/json' } });
        if (event === 'error')
          return new Response(data, { status: 503, headers: { 'content-type': 'application/json' } });
        if (event !== 'ready' && event !== 'heartbeat' && event !== undefined)
          unavailable('MODEL_EXECUTOR_INVALID_RESPONSE', 'Model executor returned an unknown event.');
      }
    }
    return interrupted();
  } finally {
    await reader.cancel().catch(() => undefined);
    reader.releaseLock();
  }
}

/**
 * An edge's own error page (no gateway behind the tunnel, as while it is released) is not the executor's answer: the
 * dependency is away, which callers may retry. The executor itself answers a Status, passed on as it is.
 */
function reached(response: Response): Response {
  if (response.status >= 500 && !response.headers.get('content-type')?.includes('json'))
    unavailable('MODEL_EXECUTOR_UNAVAILABLE', 'The model executor could not be reached.');
  return response;
}

export function executorClient(env: Env, signal?: AbortSignal, fetcher: typeof fetch = fetch) {
  const origin = env.CODEX_EXECUTOR_ORIGIN;
  if (!origin || !env.CODEX_ACCESS_CLIENT_ID || !env.CODEX_ACCESS_CLIENT_SECRET)
    precondition('MODEL_NOT_CONFIGURED', 'The model executor connection is not configured.');
  return createHttpClient(ModelService, async (call) => {
    const path = call.url.replace(/^\/api\/model\/v1\//, '/api/codex/v1/model/');
    const headers = new Headers({
      'user-agent': 'todofy-model-router/1.0',
      'content-type': 'application/json',
      accept: 'text/event-stream',
      ...(env.CODEX_ACCESS_CLIENT_ID ? { 'CF-Access-Client-Id': env.CODEX_ACCESS_CLIENT_ID } : {}),
      ...(env.CODEX_ACCESS_CLIENT_SECRET ? { 'CF-Access-Client-Secret': env.CODEX_ACCESS_CLIENT_SECRET } : {}),
    });
    inject(headers);
    const response = await fetcher(new URL(path, origin), {
      method: call.httpMethod,
      redirect: 'manual',
      signal: signal ?? null,
      headers,
      ...(call.body === undefined ? {} : { body: call.body }),
    }).catch(() => unavailable('MODEL_EXECUTOR_UNAVAILABLE', 'The model executor could not be reached.'));
    const answer = await finalResponse(reached(response));
    // Read here: one that breaks off, or is not there when `signal` fires, comes from an executor that is away.
    return answer.body === null ? answer : new Response(await answer.text().catch(interrupted), answer);
  });
}

/** A context call's answer, or the executor's own refusal under its code and reason instead of an internal error. */
export async function relayed<T>(call: Promise<T>): Promise<T> {
  try {
    return await call;
  } catch (error) {
    if (!(error instanceof RpcStatusError)) throw error;
    const { status, reason } = error.status;
    throw new RpcError(
      Code[status ?? 'UNAVAILABLE'],
      reason || 'MODEL_EXECUTOR_REFUSED',
      'The model executor refused the call.',
    );
  }
}
