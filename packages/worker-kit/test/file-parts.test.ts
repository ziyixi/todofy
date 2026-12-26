/** A file in parts (src/file-parts.ts) over a synthetic bucket; what R2 itself does is the apps' tests in workerd. */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { Code, RpcError } from '@ziyixi/proto/rpc-status';
import {
  deleteUnder,
  fromOwnerPage,
  PART_SHA256_HEADER,
  partBytes,
  partCount,
  partKey,
  pouredParts,
  putPart,
  type Answer,
  type Part,
} from '../src/file-parts.ts';
import type { Routed } from '../src/front-door.ts';
import type { OwnerServiceEnv } from '../src/owner-service.ts';

const ORIGIN = 'https://synthetic.example.com';
const env: OwnerServiceEnv = { PUBLIC_HOST: 'synthetic.example.com' };
const DIGEST = 'a'.repeat(64);
const OWN = { origin: ORIGIN, 'x-csrf-token': '1', [PART_SHA256_HEADER]: DIGEST, 'content-length': '4' };

/** Node's Response reads any stream; the length is checked as workerd's stream of a fixed length does. */
class FixedLength extends TransformStream<Uint8Array, Uint8Array> {
  constructor(bytes: number) {
    let sent = 0;
    super({
      transform(chunk, controller) {
        sent += chunk.length;
        if (sent > bytes) throw new Error('longer than it said');
        controller.enqueue(chunk);
      },
      flush() {
        if (sent !== bytes) throw new Error('shorter than it said');
      },
    });
  }
}

beforeEach(() => vi.stubGlobal('FixedLengthStream', FixedLength));
afterEach(() => vi.unstubAllGlobals());

describe('a part', () => {
  let stored: { key: string; sha256: unknown }[];
  let kept: Part[];
  let refusals: string[];
  let trouble: Error | null;
  beforeEach(() => {
    [stored, kept, refusals, trouble] = [[], [], [], null];
  });

  async function send(
    headers: Record<string, string> = OWN,
    expected: Answer<Part, 'WRONG_STATE'> = { ok: { bytes: 4, sha256: '' } },
    after: Answer<null, 'WRONG_STATE'> = { ok: null },
    over: { readonly bound?: true } = {},
  ): Promise<Routed> {
    const request = new Request(`${ORIGIN}/upload/file/0`, { method: 'PUT', headers, body: 'four' });
    return putPart(
      {
        request,
        env,
        url: new URL(request.url),
        requestId: 'r',
        head: false,
        fail: (error) => {
          refusals.push(error.reason);
          return { response: new Response(null, { status: error.httpStatus }), reason: error.reason };
        },
        methodNotAllowed: () => ({ response: new Response(null, { status: 405 }) }),
        ...over,
      },
      {
        bucket: {
          put: (key: string, _body: unknown, options?: { sha256?: unknown }) => {
            if (trouble !== null) return Promise.reject(trouble);
            stored.push({ key, sha256: options?.sha256 });
            return Promise.resolve(null as never);
          },
        },
        key: partKey('files/one/', 0),
        error: (reason, message = '') => new RpcError(Code.FAILED_PRECONDITION, reason, message),
        expect: () => Promise.resolve(expected),
        keep: (part) => {
          kept.push(part);
          return Promise.resolve(after);
        },
      },
    );
  }

  it('requires explicit local development for a part from a loopback page', async () => {
    const url = new URL('http://127.0.0.1:8790/upload/file/0');
    const request = new Request(url, { headers: { ...OWN, origin: url.origin } });
    expect(await fromOwnerPage({ request, url, env })).toBe(false);
    expect(await fromOwnerPage({ request, url, env: { ...env, DEV_AUTH_BYPASS: 'true' } })).toBe(true);
  });

  it('goes into the bucket with its SHA-256, and is noted then', async () => {
    expect((await send()).response.status).toBe(200);
    expect(stored).toEqual([{ key: 'files/one/000', sha256: DIGEST }]);
    expect(kept).toEqual([{ bytes: 4, sha256: DIGEST }]);
  });

  it('is not stored again when it is here already', async () => {
    expect((await send(OWN, { ok: { bytes: 4, sha256: DIGEST } })).response.status).toBe(200);
    expect([stored, kept]).toEqual([[], []]);
  });

  it('comes from the owner’s page only, and says what it is', async () => {
    await send({ ...OWN, origin: 'https://elsewhere.example.com' });
    await send({ ...OWN, 'x-csrf-token': '' });
    await send({ ...OWN, [PART_SHA256_HEADER]: 'A'.repeat(64) });
    await send({ ...OWN, 'content-length': '5' });
    const { 'content-length': _, ...unmeasured } = OWN;
    await send(unmeasured);
    await send(OWN, { refused: 'WRONG_STATE' });
    const expected = ['CSRF_FAILED', 'CSRF_FAILED', 'BAD_REQUEST', 'BAD_REQUEST', 'BAD_REQUEST', 'WRONG_STATE'];
    expect(refusals).toEqual(expected);
    expect(stored).toEqual([]);
  });

  it('comes from a program over a binding without a page’s proof', async () => {
    const { origin: _, 'x-csrf-token': __, ...headers } = OWN;
    expect((await send(headers, undefined, undefined, { bound: true })).response.status).toBe(200);
    await send({ ...headers, [PART_SHA256_HEADER]: '' }, undefined, undefined, { bound: true });
    expect([stored.length, refusals]).toEqual([1, ['BAD_REQUEST']]);
  });

  it('is refused when the file changed its state meanwhile', async () => {
    await send(OWN, undefined, { refused: 'WRONG_STATE' });
    expect(refusals).toEqual(['WRONG_STATE']);
  });

  it('tells bytes that are others than announced from a bucket in trouble', async () => {
    trouble = new Error('put: The SHA-256 checksum you specified did not match what we received. (10037)');
    await send();
    expect(refusals).toEqual(['BAD_REQUEST']);
    trouble = new Error('put: We encountered an internal error. Please try again. (10001)');
    await expect(send()).rejects.toThrow('(10001)');
    expect(kept).toEqual([]);
  });
});

describe('the parts of a file', () => {
  const objects = new Map([
    ['f/000', 'one '],
    ['f/001', 'two'],
  ]);
  const bucket = {
    get: (key: string) => {
      const text = objects.get(key);
      return Promise.resolve(text === undefined ? null : { body: new Response(text).body });
    },
  } as unknown as R2Bucket;

  it('have their places and sizes', () => {
    expect([partCount(33, 16), partCount(32, 16), partCount(1, 16)]).toEqual([3, 2, 1]);
    expect([0, 1, 2, 3].map((part) => partBytes(33, 16, part))).toEqual([16, 16, 1, 0]);
    expect([2, 10, 100].map((part) => partKey('f/', part))).toEqual(['f/002', 'f/010', 'f/100']);
  });

  it('come back as one, and not at all without the first', async () => {
    const whole = await pouredParts(bucket, ['f/000', 'f/001'], 7);
    expect(await new Response(whole).text()).toBe('one two');
    await expect(pouredParts(bucket, ['f/009'], 7)).rejects.toThrow('missing');
  });

  it('break off when a later one is gone or its bucket fails', async () => {
    // A length check alone cannot detect a missing part between two that already total seven bytes.
    const gap = await pouredParts(bucket, ['f/000', 'f/009', 'f/001'], 7);
    await expect(new Response(gap).text()).rejects.toThrow('missing');
    const broken = await pouredParts(bucket, ['f/000', 'f/009'], 7);
    await expect(new Response(broken).text()).rejects.toThrow();
    const failing = {
      get: (key: string) => (key === 'f/000' ? bucket.get(key) : Promise.reject(new Error('bucket'))),
    } as unknown as R2Bucket;
    await expect(new Response(await pouredParts(failing, ['f/000', 'f/001'], 7)).text()).rejects.toThrow();
  });

  it('leave a page of objects at a time, and nothing beside them', async () => {
    const deleted: unknown[] = [];
    const asked: unknown[] = [];
    const pages = [
      { objects: [{ key: 'f/000' }, { key: 'f/001' }], truncated: true },
      { objects: [], truncated: false },
    ];
    const listed = {
      list: (options: unknown) => {
        asked.push(options);
        return Promise.resolve(pages.shift());
      },
      delete: (keys: unknown) => Promise.resolve(void deleted.push(keys)),
    } as unknown as R2Bucket;
    expect([await deleteUnder(listed, 'f/'), await deleteUnder(listed, 'f/')]).toEqual([false, true]);
    expect(deleted).toEqual([['f/000', 'f/001']]);
    expect(asked).toEqual([{ prefix: 'f/' }, { prefix: 'f/' }]);
    const failing = {
      list: () => Promise.resolve({ objects: [{ key: 'f/000' }], truncated: false }),
      delete: () => Promise.reject(new Error('bucket')),
    } as unknown as R2Bucket;
    await expect(deleteUnder(failing, 'f/')).rejects.toThrow('bucket');
  });
});
