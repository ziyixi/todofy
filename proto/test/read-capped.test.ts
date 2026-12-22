/** The one bounded read of a body (ts/read-capped.ts): its two kinds of stream, the exact limit, and what is cancelled. */
import { describe, expect, test } from 'vitest';
import { readCapped, readCappedMessage, readPrefix } from '../ts/read-capped.ts';

const KIB = 1024;

/** `size` bytes that differ from their neighbours, so a chunk put in the wrong place shows. */
function pattern(size: number): Uint8Array<ArrayBuffer> {
  return Uint8Array.from({ length: size }, (_, at) => (at * 31 + (at >> 8)) % 251);
}

/** A comparison that prints no bytes when it fails, unlike toEqual on a large array. */
function same(a: Uint8Array, b: Uint8Array): boolean {
  return a.byteLength === b.byteLength && a.every((byte, at) => byte === b[at]);
}

interface Counted {
  readonly stream: ReadableStream<unknown>;
  readonly pulled: () => number;
  readonly cancelled: () => boolean;
}

/** `bytes` in chunks of `step`, as a byte stream or an ordinary one, counting what is read of it. */
function counted(bytes: Uint8Array<ArrayBuffer>, step: number, kind: 'bytes' | 'chunks'): Counted {
  let at = 0;
  let cancelled = false;
  const pull = (controller: ReadableByteStreamController | ReadableStreamDefaultController<unknown>): void => {
    // A copy: a byte stream takes the chunk's buffer.
    const chunk = bytes.slice(at, at + step);
    at += chunk.byteLength;
    if (chunk.byteLength > 0) controller.enqueue(chunk);
    if (at === bytes.byteLength) {
      controller.close();
      if ('byobRequest' in controller) controller.byobRequest?.respond(0);
    }
  };
  const cancel = (): void => {
    cancelled = true;
  };
  const stream: ReadableStream<unknown> =
    kind === 'bytes'
      ? new ReadableStream({ type: 'bytes', pull, cancel }, { highWaterMark: 0 })
      : new ReadableStream({ pull, cancel }, { highWaterMark: 0 });
  return { stream, pulled: () => at, cancelled: () => cancelled };
}

describe.each(['bytes', 'chunks'] as const)('a stream of %s', (kind) => {
  test.each([0, 1, 64 * KIB - 1, 64 * KIB, 64 * KIB + 1, 300 * KIB + 7])(
    'reads all %i bytes of a body',
    async (size) => {
      const bytes = pattern(size);
      for (const step of [size + 1, 50_000]) {
        const read = await readCapped(counted(bytes, step, kind).stream, 400 * KIB);
        expect(read !== null && same(read, bytes)).toBe(true);
        // The buffer is the answer's own, so `.buffer` holds nothing else.
        expect(read?.buffer.byteLength).toBe(size);
      }
    },
  );

  test.each([1, 100, 64 * KIB, 200 * KIB])(
    'takes a body of exactly the limit of %i, and no byte more',
    async (limit) => {
      const exact = counted(pattern(limit), 7000, kind);
      expect((await readCapped(exact.stream, limit))?.byteLength).toBe(limit);
      expect(exact.cancelled()).toBe(false);
      expect(await readCapped(counted(pattern(limit + 1), 7000, kind).stream, limit)).toBeNull();
    },
  );

  test('stops at the limit and cancels the rest', async () => {
    const over = counted(pattern(1000 * KIB), 16 * KIB, kind);
    expect(await readCapped(over.stream, 64 * KIB)).toBeNull();
    expect(over.pulled()).toBeLessThanOrEqual(80 * KIB);
    expect(over.cancelled()).toBe(true);
  });

  test('keeps the first bytes of a larger body, and all of a smaller one', async () => {
    const bytes = pattern(200 * KIB);
    const over = counted(bytes, 16 * KIB, kind);
    const kept = await readPrefix(over.stream, 100 * KIB + 3);
    expect(same(kept, bytes.subarray(0, 100 * KIB + 3))).toBe(true);
    expect(over.cancelled()).toBe(true);
    expect((await readPrefix(counted(bytes, 16 * KIB, kind).stream, 300 * KIB)).byteLength).toBe(200 * KIB);
  });
});

test('no body is no bytes', async () => {
  expect(await readCapped(null, 10)).toEqual(new Uint8Array());
  expect(await readPrefix(null, 10)).toEqual(new Uint8Array());
});

test('a read that fails, or a chunk that is not bytes, rejects', async () => {
  const broken = new ReadableStream({
    pull(controller) {
      controller.error(new Error('connection lost'));
    },
  });
  await expect(readCapped(broken, 10)).rejects.toThrow('connection lost');
  const text = new ReadableStream<unknown>({
    pull(controller) {
      controller.enqueue('text');
    },
  });
  await expect(readCapped(text, 10)).rejects.toThrow(TypeError);
});

test('a body that is over the limit stays refused when its stream cannot be cancelled', async () => {
  const stubborn = new ReadableStream({
    pull(controller) {
      controller.enqueue(new Uint8Array(20));
    },
    cancel() {
      throw new Error('no');
    },
  });
  expect(await readCapped(stubborn, 10)).toBeNull();
});

test('a Content-Length over the limit is refused unread; a smaller or missing one proves nothing', async () => {
  const declared = counted(pattern(100), 10, 'bytes');
  const headers = new Headers({ 'content-length': '100' });
  expect(await readCappedMessage({ headers, body: declared.stream }, 99)).toBeNull();
  expect([declared.pulled(), declared.cancelled()]).toEqual([0, true]);
  for (const length of ['5', null, 'x']) {
    const lying = counted(pattern(100), 10, 'bytes').stream;
    const message = { headers: new Headers(length === null ? {} : { 'content-length': length }), body: lying };
    expect(await readCappedMessage(message, 99)).toBeNull();
  }
  expect((await readCappedMessage(new Response('four'), 4))?.byteLength).toBe(4);
});
