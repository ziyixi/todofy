import { describe, expect, it, vi } from 'vitest';
import { callerOf, idOfRequest, newKey, requestIdFor } from '../src/keys.ts';

const ID = '0f8b7c1a5a534a0e9d2f0c3c2f6f9a01';
const UUID4 = /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/;
const asks = (authorization?: string) =>
  callerOf(new Request('https://api.example.com/', { headers: authorization === undefined ? {} : { authorization } }));

describe('a key', () => {
  it('names its program and is known by its digest, which does not hold it', async () => {
    const { key, digest } = await newKey(ID);
    expect(await asks(`Bearer ${key}`)).toEqual({ id: ID, digest });
    expect(digest).toMatch(/^[0-9a-f]{64}$/);
    expect((await newKey(ID)).key).not.toBe(key);
  });

  it('requests all 32 bytes of the random part from the system generator', async () => {
    const random = vi.spyOn(crypto, 'getRandomValues');
    try {
      await newKey(ID);
      expect(random.mock.calls.map(([bytes]) => bytes.byteLength)).toEqual([32]);
    } finally {
      random.mockRestore();
    }
  });

  it('is nothing in any other form', async () => {
    const { key } = await newKey(ID);
    for (const other of [undefined, '', key, `bearer ${key}`, `Bearer ${key}x`, `Basic ${key}`])
      expect(await asks(other)).toBeNull();
  });
});

describe('the IDs a request makes', () => {
  it('are the same for the same request, and none for one that is no UUID4', () => {
    expect(idOfRequest('0F8B7C1A-5A53-4A0E-9D2F-0C3C2F6F9A01')).toBe(ID);
    expect(idOfRequest('')).toMatch(/^[0-9a-f]{32}$/);
    for (const other of [ID, 'one', '0f8b7c1a-5a53-1a0e-9d2f-0c3c2f6f9a01']) expect(idOfRequest(other)).toBeNull();
  });

  it('are another one for each program and each number, always a UUID4', async () => {
    const ids = await Promise.all(
      ['a', 'b'].flatMap((program) => Array.from({ length: 40 }, (_, i) => requestIdFor(program, `n-${String(i)}`))),
    );
    for (const id of ids) expect(id).toMatch(UUID4);
    expect(new Set(ids).size).toBe(80);
    expect(await requestIdFor('a', 'n-0')).toBe(ids[0]);
  });
});
