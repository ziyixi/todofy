/**
 * Dropbox's content hash (https://www.dropbox.com/developers/reference/content-hash), which Storage's BackupObjects
 * create takes with the body and checks against what Dropbox stored: the SHA-256 of the concatenated SHA-256 digests
 * of the content's 4 MiB blocks, in lower-case hex. Empty content has no block: the SHA-256 of nothing.
 */

/** Dropbox's block: a stream is hashed one block at a time, so at most this much is held. */
export const BLOCK_BYTES = 4 << 20;

const sha256 = async (data: Uint8Array<ArrayBuffer>): Promise<Uint8Array<ArrayBuffer>> =>
  new Uint8Array(await crypto.subtle.digest('SHA-256', data));

const hex = (bytes: Uint8Array): string => Array.from(bytes, (byte) => byte.toString(16).padStart(2, '0')).join('');

async function combine(digests: readonly Uint8Array<ArrayBuffer>[]): Promise<string> {
  const all = new Uint8Array(digests.length * 32);
  digests.forEach((digest, index) => {
    all.set(digest, index * 32);
  });
  return hex(await sha256(all));
}

/** The content hash of bytes already in memory. */
export async function contentHashOf(data: Uint8Array<ArrayBuffer>): Promise<string> {
  const digests: Uint8Array<ArrayBuffer>[] = [];
  for (let at = 0; at < data.byteLength; at += BLOCK_BYTES)
    digests.push(await sha256(data.subarray(at, at + BLOCK_BYTES)));
  return combine(digests);
}

/** The content hash of a stream, read to its end: one block of BLOCK_BYTES is held at a time, never the whole. */
export async function contentHash(stream: ReadableStream<Uint8Array>): Promise<string> {
  const reader = stream.getReader();
  const block = new Uint8Array(BLOCK_BYTES);
  const digests: Uint8Array<ArrayBuffer>[] = [];
  let filled = 0;
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    for (let at = 0; at < value.byteLength;) {
      const take = Math.min(BLOCK_BYTES - filled, value.byteLength - at);
      block.set(value.subarray(at, at + take), filled);
      filled += take;
      at += take;
      if (filled === BLOCK_BYTES) {
        digests.push(await sha256(block));
        filled = 0;
      }
    }
  }
  if (filled > 0) digests.push(await sha256(block.subarray(0, filled)));
  return combine(digests);
}
