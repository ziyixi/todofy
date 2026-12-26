import { afterEach, describe, expect, it, vi } from 'vitest';
import { HttpEncodeError, HttpResponseError, RpcStatusError, type HttpCall } from '@ziyixi/proto/http-client';
import { parseStatus, type Status } from '@ziyixi/proto/rpc-status';
import {
  ApiError,
  CSRF_HEADER,
  GENERIC_MESSAGE,
  NETWORK_MESSAGE,
  errorMessage,
  listAll,
  newRequestId,
  sameOriginSend,
  toApiError,
  withApiErrors,
  withRetry,
} from '../src/index.ts';

function status(httpStatus: number, reason: string, localized?: string): Status {
  const details: unknown[] = [{ '@type': 'type.googleapis.com/google.rpc.ErrorInfo', reason, domain: 'example.test' }];
  if (localized !== undefined)
    details.push({ '@type': 'type.googleapis.com/google.rpc.LocalizedMessage', locale: 'zh-CN', message: localized });
  const parsed = parseStatus(httpStatus, {
    error: { code: httpStatus, status: 'FAILED_PRECONDITION', message: 'synthetic', details },
  });
  if (parsed === null) throw new Error('synthetic Status did not parse');
  return parsed;
}

afterEach(() => {
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
  vi.useRealTimers();
});

describe('sameOriginSend', () => {
  it('sends reads without a body or CSRF header, and mutations as JSON with it, never following redirects', async () => {
    const fetch = vi.fn(() => Promise.resolve(new Response('{}')));
    vi.stubGlobal('fetch', fetch);
    const signals = [new AbortController().signal, new AbortController().signal, new AbortController().signal] as const;
    const timeout = vi
      .spyOn(AbortSignal, 'timeout')
      .mockReturnValueOnce(signals[0])
      .mockReturnValueOnce(signals[1])
      .mockReturnValueOnce(signals[2]);
    const send = sameOriginSend();
    await send({ httpMethod: 'GET', url: '/api/v1/things' } as HttpCall);
    await send({ httpMethod: 'POST', url: '/api/v1/things', body: '{"a":1}' } as HttpCall);
    await send({ httpMethod: 'DELETE', url: '/api/v1/things/a' } as HttpCall);
    expect(timeout.mock.calls).toEqual([[120_000], [120_000], [120_000]]);
    expect(fetch.mock.calls).toEqual([
      [
        '/api/v1/things',
        {
          method: 'GET',
          signal: signals[0],
          headers: { Accept: 'application/json' },
          credentials: 'same-origin',
          cache: 'no-store',
          redirect: 'error',
        },
      ],
      [
        '/api/v1/things',
        {
          method: 'POST',
          signal: signals[1],
          headers: { Accept: 'application/json', 'Content-Type': 'application/json', [CSRF_HEADER]: '1' },
          credentials: 'same-origin',
          cache: 'no-store',
          redirect: 'error',
          body: '{"a":1}',
        },
      ],
      [
        '/api/v1/things/a',
        {
          method: 'DELETE',
          signal: signals[2],
          headers: { Accept: 'application/json', 'Content-Type': 'application/json', [CSRF_HEADER]: '1' },
          credentials: 'same-origin',
          cache: 'no-store',
          redirect: 'error',
        },
      ],
    ]);
  });

  it('keeps the same deadline through a stalled body after headers arrive', async () => {
    const controller = new AbortController();
    vi.spyOn(AbortSignal, 'timeout').mockReturnValue(controller.signal);
    vi.stubGlobal('fetch', (_url: string, init: RequestInit) =>
      Promise.resolve(
        new Response(
          new ReadableStream({
            start(body) {
              body.enqueue(new Uint8Array([123]));
              if (!init.signal) body.close();
              init.signal?.addEventListener('abort', () => body.error(new Error('read timed out')));
            },
          }),
        ),
      ),
    );
    const response = await sameOriginSend()({ httpMethod: 'GET', url: '/api/v1/things' } as HttpCall);
    const reading = response.text();
    controller.abort();
    await expect(reading).rejects.toThrow('read timed out');
  });

  it('turns a failed fetch (no network, or an expired Access session) into NETWORK_ERROR', async () => {
    vi.stubGlobal(
      'fetch',
      vi.fn(() => Promise.reject(new TypeError('redirect'))),
    );
    const failure = await sameOriginSend()({ httpMethod: 'GET', url: '/x' } as HttpCall).catch(
      (error: unknown) => error,
    );
    expect(failure).toMatchObject({ status: 0, reason: 'NETWORK_ERROR', message: NETWORK_MESSAGE, transient: true });
  });

  it('shows every answer to onResponse before the client reads it', async () => {
    const answer = new Response('{}');
    vi.stubGlobal(
      'fetch',
      vi.fn(() => Promise.resolve(answer)),
    );
    const seen: Response[] = [];
    expect(
      await sameOriginSend((response) => {
        seen.push(response);
      })({ httpMethod: 'GET', url: '/x' } as HttpCall),
    ).toBe(answer);
    expect(seen).toEqual([answer]);
  });
});

describe('toApiError', () => {
  it('keeps an ApiError and maps Status reasons to the app copy, the localized message, or the reason', () => {
    const existing = new ApiError(409, 'ABORTED', 'x');
    expect(toApiError(existing)).toBe(existing);
    const copy = {
      messages: { ETAG_MISMATCH: '已在别处修改' },
      detail: (s: Status) => (s.reason === 'ETAG_MISMATCH' ? 'current' : undefined),
    };
    expect(toApiError(new RpcStatusError(status(409, 'ETAG_MISMATCH', 'server copy')), copy)).toMatchObject({
      status: 409,
      reason: 'ETAG_MISMATCH',
      message: '已在别处修改',
      detail: 'current',
      transient: false,
    });
    expect(toApiError(new RpcStatusError(status(400, 'INVALID_NAME', '名称无效')), copy)).toMatchObject({
      reason: 'INVALID_NAME',
      message: '名称无效',
      detail: null,
    });
    expect(toApiError(new RpcStatusError(status(503, 'UPSTREAM_DOWN')))).toMatchObject({
      message: '请求失败（UPSTREAM_DOWN）',
      transient: true,
    });
  });

  it('maps encode, unreadable response and unknown failures', () => {
    expect(toApiError(new HttpEncodeError('bad mask'))).toMatchObject({
      status: 400,
      reason: 'BAD_REQUEST',
      message: '输入有误',
      transient: false,
    });
    expect(toApiError(new HttpResponseError(502, '<html>'))).toMatchObject({
      status: 502,
      reason: 'BAD_RESPONSE',
      message: '服务返回了无法识别的响应（HTTP 502）',
      transient: true,
    });
    expect(toApiError('unexpected')).toMatchObject({ status: 0, reason: 'BAD_RESPONSE', transient: true });
    expect(new ApiError(500, 'INTERNAL', 'x').transient).toBe(false);
  });

  it('withApiErrors wraps every rpc of a client and errorMessage reads the copy', async () => {
    const client = withApiErrors(
      { getThing: () => Promise.reject(new RpcStatusError(status(404, 'NOT_FOUND', '找不到'))) },
      {},
    );
    const failure = await client.getThing().catch((error: unknown) => error);
    expect(failure).toBeInstanceOf(ApiError);
    expect(errorMessage(failure)).toBe('找不到');
    expect(errorMessage(new Error('x'))).toBe(GENERIC_MESSAGE);
  });
});

describe('request helpers', () => {
  it('newRequestId answers a UUID4', () => {
    expect(newRequestId()).toMatch(/^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/);
  });

  it('listAll follows page tokens up to maxPages', async () => {
    const pages: Record<string, { items: number[]; next: string }> = {
      '': { items: [1, 2], next: 'b' },
      b: { items: [3], next: 'c' },
      c: { items: [4], next: '' },
    };
    const get = vi.fn((token: string) => Promise.resolve(pages[token] ?? { items: [], next: '' }));
    expect(await listAll(get)).toEqual([1, 2, 3, 4]);
    expect(await listAll(get, 2)).toEqual([1, 2, 3]);
  });

  it('withRetry repeats a transient failure once and gives up on others', async () => {
    vi.useFakeTimers();
    let calls = 0;
    const flaky = withRetry(() => {
      calls += 1;
      return calls === 1 ? Promise.reject(new ApiError(503, 'UNAVAILABLE', 'x')) : Promise.resolve('ok');
    }, 10);
    await vi.advanceTimersByTimeAsync(10);
    expect(await flaky).toBe('ok');
    await expect(withRetry(() => Promise.reject(new ApiError(400, 'INVALID', 'x')))).rejects.toMatchObject({
      reason: 'INVALID',
    });
    expect(calls).toBe(2);
    const down = vi.fn(() => Promise.reject(new ApiError(503, 'UNAVAILABLE', 'x')));
    const failed = expect(withRetry(down, 10)).rejects.toMatchObject({ reason: 'UNAVAILABLE' });
    await vi.advanceTimersByTimeAsync(100);
    await failed;
    expect(down).toHaveBeenCalledTimes(2);
  });
});
