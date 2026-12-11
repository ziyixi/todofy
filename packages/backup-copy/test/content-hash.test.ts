/** Dropbox's content hash (src/content-hash.ts) against an independent Node computation, at the block boundaries. */
import { expect, it } from 'vitest';
import { BLOCK_BYTES, contentHash, contentHashOf } from '../src/index.ts';
import { chunked, dropboxHash, synthetic } from './helpers.ts';

it('hashes empty content as the SHA-256 of nothing, as Dropbox does', async () => {
  const empty = new Uint8Array(0);
  expect(await contentHashOf(empty)).toBe('e3b0c44298fc1c149afbf4c8996fb92427ae41e4649b934ca495991b7852b855');
  expect(await contentHash(chunked(empty, 7))).toBe(await contentHashOf(empty));
});

it('hashes each 4 MiB block, then the digests, in memory and from a stream in any chunks', async () => {
  for (const size of [1, 1000, BLOCK_BYTES - 1, BLOCK_BYTES, BLOCK_BYTES + 1, 2 * BLOCK_BYTES + 12_345]) {
    const bytes = synthetic(size, size);
    const expected = dropboxHash(bytes);
    expect(await contentHashOf(bytes), String(size)).toBe(expected);
    for (const chunk of [1 << 20, 999_983, 3 << 20, 5 << 20])
      expect(await contentHash(chunked(bytes, chunk)), `${String(size)}/${String(chunk)}`).toBe(expected);
  }
});

it('is not the plain SHA-256 of the content', async () => {
  const bytes = synthetic(100);
  const plain = Array.from(new Uint8Array(await crypto.subtle.digest('SHA-256', bytes)), (byte) =>
    byte.toString(16).padStart(2, '0'),
  ).join('');
  expect(await contentHashOf(bytes)).not.toBe(plain);
});
