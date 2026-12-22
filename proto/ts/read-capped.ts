/**
 * Reads a body of unknown size without holding more than its caller allows: the request a transcoder parses, another
 * service's answer, a stored or decompressed object. A Content-Length is only a hint, so the bytes are counted as they
 * arrive, and the rest of a larger body is cancelled, never read.
 *
 * A byte stream (most bodies in workerd) is read straight into one growing buffer, which halves the CPU of collecting
 * its chunks (measured by newsletter-console/worker/test/runtime/cpu.test.ts); any other stream is copied into it.
 */

/** The first buffer: larger than most bodies, and cheap to allocate and clear. Clearing one of the cap's size is not. */
const FIRST_BYTES = 64 * 1024;

type Body = ReadableStream<unknown> | null;
type Bytes = Uint8Array<ArrayBuffer>;

/** `bytes` with room for `needed` of them: at least doubled, and never over `most`. */
function grown(bytes: Bytes, needed: number, most: number): Bytes {
  const larger = new Uint8Array(Math.min(Math.max(needed, 2 * bytes.byteLength), most));
  larger.set(bytes);
  return larger;
}

/** Fills from a byte stream; each read takes the buffer away and gives it back with what it wrote. */
async function fillDirect(reader: ReadableStreamBYOBReader, most: number): Promise<Bytes> {
  let bytes: Bytes = new Uint8Array(Math.min(FIRST_BYTES, most));
  let size = 0;
  while (size < most) {
    if (size === bytes.byteLength) bytes = grown(bytes, size + 1, most);
    const { done, value } = await reader.read(bytes.subarray(size));
    if (value !== undefined) {
      bytes = new Uint8Array(value.buffer);
      size += value.byteLength;
    }
    if (done) break;
  }
  return bytes.subarray(0, size);
}

/** Fills from any other stream, a chunk at a time. */
async function fillFromChunks(reader: ReadableStreamDefaultReader, most: number): Promise<Bytes> {
  let bytes: Bytes = new Uint8Array(Math.min(FIRST_BYTES, most));
  let size = 0;
  while (size < most) {
    // The Workers runtime types have no ReadableStreamReadResult name, so the shape is spelled out.
    const read: { readonly done: boolean; readonly value?: unknown } = await reader.read();
    if (read.done) break;
    // A view of any realm (a test's DOM environment has its own Uint8Array), read as its bytes.
    if (!ArrayBuffer.isView(read.value)) throw new TypeError('a body chunk is not bytes');
    const { buffer, byteOffset, byteLength } = read.value;
    const chunk = new Uint8Array(buffer, byteOffset, Math.min(byteLength, most - size));
    if (size + chunk.byteLength > bytes.byteLength) bytes = grown(bytes, size + chunk.byteLength, most);
    bytes.set(chunk, size);
    size += chunk.byteLength;
  }
  return bytes.subarray(0, size);
}

/** The first `most` bytes of `body`, as a view of a buffer that may be larger; the rest is cancelled. */
async function fill(body: ReadableStream<unknown>, most: number): Promise<Bytes> {
  let direct: ReadableStreamBYOBReader | null;
  try {
    direct = body.getReader({ mode: 'byob' });
  } catch {
    direct = null; // Not a byte stream.
  }
  const reader = direct ?? body.getReader();
  const bytes = await (direct === null
    ? fillFromChunks(reader as ReadableStreamDefaultReader, most)
    : fillDirect(direct, most));
  // A stream that will not be cancelled changes nothing about the bytes already read.
  if (bytes.byteLength === most) await reader.cancel().catch(() => undefined);
  return bytes;
}

// Both answers are copies of their own size: a caller may pass `.buffer` on, and none keeps a larger buffer alive.

/** The bytes of `body` (none for null), or null when there are more than `limit`. A read that fails rejects. */
export async function readCapped(body: Body, limit: number): Promise<Bytes | null> {
  if (body === null) return new Uint8Array();
  const bytes = await fill(body, limit + 1);
  return bytes.byteLength > limit ? null : bytes.slice();
}

/** The first `limit` bytes of `body`: all of it when it has no more. A read that fails rejects. */
export async function readPrefix(body: Body, limit: number): Promise<Bytes> {
  return body === null ? new Uint8Array() : (await fill(body, limit)).slice();
}

/** The body of a message like `readCapped`, without reading any of it when its Content-Length is already over. */
export async function readCappedMessage(
  message: { readonly headers: Pick<Headers, 'get'>; readonly body: Body },
  limit: number,
): Promise<Bytes | null> {
  if (Number(message.headers.get('content-length')) > limit) {
    await message.body?.cancel();
    return null;
  }
  return readCapped(message.body, limit);
}
