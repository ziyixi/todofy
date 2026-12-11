/** Home signs operation requests with the browser codec; its bytes must equal the daemon's (Python) canonical form. */
import { describe, expect, expectTypeOf, test } from 'vitest';
import * as service from '../ts/platform/ops/v1/ops_command_service_pb.ts';
import type * as wire from '../ts/platform/ops/v1/ops_command_service_wire.ts';
import { fromWire, toWire, WireJsonError } from '../ts/wire-json.ts';

const NONCE = '0f1e2d3c-4b5a-4968-8776-a5b4c3d2e1f0';
const REQUEST = {
  op_id: 'newsletter_notion_retry',
  params: {},
  nonce: NONCE,
  expires_at: '2026-11-28T12:05:00.000Z',
  key_id: 'home_1',
  signature: 'A'.repeat(86),
};
// The same constant as test/python/test_platform_ops.py SIGNED.
const SIGNED = `{"expires_at":"2026-11-28T12:05:00Z","key_id":"home_1","nonce":"${NONCE}","op_id":"newsletter_notion_retry","params":{}}`;

function sorted(value: unknown): unknown {
  if (value === null || typeof value !== 'object' || Array.isArray(value)) return value;
  return Object.fromEntries(
    Object.keys(value)
      .sort()
      .map((key) => [key, sorted((value as Record<string, unknown>)[key])]),
  );
}

describe('platform operations wire profile', () => {
  test('the signed bytes of a request match the daemon canonical form', () => {
    const message = fromWire(service.RunOperationRequestSchema, REQUEST, { strict: true }).message;
    const written = toWire(service.RunOperationRequestSchema, message);
    expectTypeOf(written).toEqualTypeOf<wire.RunOperationRequest>();
    const { signature, ...signedFields } = written;
    expect(signature).toBe('A'.repeat(86));
    expect(JSON.stringify(sorted(signedFields))).toBe(SIGNED);
  });

  test('a plain request with a whole-second expiry is already the canonical body the daemon accepts', () => {
    const plain: wire.RunOperationRequest = {
      ...REQUEST,
      op_id: 'newsletter_notion_retry',
      expires_at: '2026-11-28T12:05:00Z',
    };
    const { signature, ...signedFields } = plain;
    expect(signature).toBe('A'.repeat(86));
    expect(JSON.stringify(sorted(signedFields))).toBe(SIGNED);
    const read = (value: unknown) =>
      toWire(
        service.RunOperationRequestSchema,
        fromWire(service.RunOperationRequestSchema, value, { strict: true }).message,
      );
    expect(read(plain)).toEqual(plain);
    // Date.toISOString() writes a ".000Z" fraction, which the codec rewrites: the daemon refuses such a body.
    expect(read(REQUEST)).not.toEqual(REQUEST);
  });

  test('only whitelisted operations with bounded scalar parameters are read', () => {
    for (const invalid of [
      { ...REQUEST, op_id: 'newsletter_send' },
      { ...REQUEST, params: { command: 'rm' } },
      { ...REQUEST, nonce: 'not-a-uuid' },
      { ...REQUEST, signature: 'A'.repeat(85) },
      { ...REQUEST, argv: ['sh'] },
    ])
      expect(() => fromWire(service.RunOperationRequestSchema, invalid, { strict: true })).toThrow(WireJsonError);
  });

  test('a reader keeps a newer operation state as read', () => {
    const value = {
      name: `operations/${NONCE}`,
      operation_id: NONCE,
      op_id: 'newsletter_notion_reconcile',
      state: 'cancelled',
      started_at: '2026-11-28T12:00:00Z',
    };
    expect(fromWire(service.OperationSchema, value).message.state).toBe('cancelled');
    expect(() => fromWire(service.OperationSchema, { ...value, code: 'Private Text' })).toThrow(WireJsonError);
  });
});
