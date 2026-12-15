/** The Status responses of an owner API from a synthetic domain and reason table. */
import { describe, expect, it } from 'vitest';
import { Code, RpcError, parseStatus } from '@ziyixi/proto/rpc-status';
import { statusResponses } from '../src/status.ts';

const TABLE = {
  NOT_FOUND: { code: Code.NOT_FOUND, message: 'no such thing', zh: '找不到' },
  METHOD_NOT_ALLOWED: { code: Code.UNIMPLEMENTED, message: 'no such method', zh: '不支持' },
} as const;
const { localize, errorResponse } = statusResponses('synthetic.example.com', TABLE);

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
