/** The Status responses of an owner API from a synthetic domain and reason table. */
import { describe, expect, it, vi } from 'vitest';
import { encodePageToken } from '@ziyixi/proto/page-token';
import { CommonReason } from '@ziyixi/proto/common/errors/v1/errors_pb';
import { Code, RpcError, parseStatus } from '@ziyixi/proto/rpc-status';
import { COMMON_REASONS, cursorOf, ownerResponse, statusResponses } from '../src/status.ts';

const TABLE = {
  NOT_FOUND: { code: Code.NOT_FOUND, message: 'no such thing', zh: '找不到' },
  METHOD_NOT_ALLOWED: { code: Code.UNIMPLEMENTED, message: 'no such method', zh: '不支持' },
} as const;
const { localize, errorResponse } = statusResponses('synthetic.example.com', TABLE);

describe('COMMON_REASONS', () => {
  it('holds every common reason with its copy', () => {
    const declared = Object.keys(CommonReason).filter((name) => !/^\d+$/.test(name) && name !== 'UNSPECIFIED');
    expect(Object.keys(COMMON_REASONS)).toEqual(declared);
    for (const { message, zh } of Object.values(COMMON_REASONS)) expect([message, zh]).not.toContain('');
  });
});

describe('statusResponses', () => {
  it("localizes the table's reasons only", () => {
    expect(localize('NOT_FOUND')).toEqual({ locale: 'zh-CN', message: '找不到' });
    expect(localize('OTHER')).toBeUndefined();
    expect(localize('toString')).toBeUndefined();
  });

  it('answers a refusal with its Status, its headers and no body for HEAD', async () => {
    const error = new RpcError(Code.UNIMPLEMENTED, 'METHOD_NOT_ALLOWED', 'no such method', {
      httpStatus: 405,
      headers: { allow: 'GET, HEAD' },
    });
    const response = errorResponse(error, 'req-1');
    expect(response.status).toBe(405);
    expect(Object.fromEntries(response.headers)).toEqual({
      allow: 'GET, HEAD',
      'cache-control': 'no-store',
      'content-type': 'application/json; charset=utf-8',
      'x-content-type-options': 'nosniff',
    });
    const status = parseStatus(405, await response.json());
    expect(status).toMatchObject({
      reason: 'METHOD_NOT_ALLOWED',
      domain: 'synthetic.example.com',
      requestId: 'req-1',
      localizedMessage: { locale: 'zh-CN', message: '不支持' },
    });

    const head = errorResponse(new RpcError(Code.NOT_FOUND, 'GONE', 'gone'), 'req-2', true);
    expect(head.status).toBe(404);
    expect(await head.text()).toBe('');
  });
});

describe('cursorOf', () => {
  const bad = (message: string): never => {
    throw new RpcError(Code.INVALID_ARGUMENT, 'BAD_REQUEST', message);
  };
  const parameters = { filter: 'active' };
  const read = (value: unknown) => (typeof value === 'number' ? value : null);

  it('accepts an empty token and a zero cursor, and checks both parameters and shape', () => {
    const token = encodePageToken(0, parameters);
    expect(cursorOf(bad, '', parameters, read)).toBeNull();
    expect(cursorOf(bad, token, parameters, read)).toBe(0);
    for (const invalid of ['!', encodePageToken('bad', parameters), encodePageToken(1, { filter: 'other' })]) {
      expect(() => cursorOf(bad, invalid, parameters, read)).toThrow('page_token is not valid');
    }
    const failure = new Error('reader failed');
    expect(() =>
      cursorOf(bad, token, parameters, () => {
        throw failure;
      }),
    ).toThrow(failure);
  });
});

describe('ownerResponse', () => {
  it('uses the app’s own localized 404 and leaves HEAD empty', async () => {
    const api = { errorResponse };
    const missing = ownerResponse(null, api, TABLE.NOT_FOUND, 'req-3', false);
    expect(missing.status).toBe(404);
    expect(parseStatus(404, await missing.json())).toMatchObject({
      reason: 'NOT_FOUND',
      requestId: 'req-3',
      localizedMessage: { locale: 'zh-CN', message: '找不到' },
    });
    const head = ownerResponse(null, api, TABLE.NOT_FOUND, 'req-4', true);
    expect(head.status).toBe(404);
    expect(await head.text()).toBe('');
  });

  it('passes through responses and logs only refusal metadata', () => {
    const log = vi.spyOn(console, 'log').mockImplementation(() => undefined);
    try {
      const api = { errorResponse };
      const success = { response: new Response('ok'), route: undefined, error: undefined };
      expect(ownerResponse(success, api, TABLE.NOT_FOUND, 'req-5', false)).toBe(success.response);
      expect(log).not.toHaveBeenCalled();
      const error = new RpcError(Code.INVALID_ARGUMENT, 'BAD_REQUEST', 'private detail');
      const result = { response: new Response('private body', { status: 400 }), route: undefined, error };
      expect(ownerResponse(result, api, TABLE.NOT_FOUND, 'req-6', false)).toBe(result.response);
      expect(log.mock.calls).toEqual([[JSON.stringify({ request_id: 'req-6', status: 400, reason: 'BAD_REQUEST' })]]);
    } finally {
      log.mockRestore();
    }
  });
});
