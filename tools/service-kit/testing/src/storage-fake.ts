/**
 * Storage's machine routes over a Map, for the apps that keep a second copy there (contracts/storage-objects-v1): the
 * default behaviour behind three mocked routes, so a test only says where it fails.
 *
 *   const storage = fakeStorage(mockRoute);
 *   expectCall(storage.upload).willOnce(crash({ after: storage.accept }));
 */
import { createHash } from 'node:crypto';
import { reply, type Action } from './actions.ts';
import type { RawReply, RawRequest } from './http-fake.ts';
import { onCall, type MockMethod } from './mock.ts';

type Route = MockMethod<RawRequest, RawReply>;

export interface FakeStorage {
  /** Every object it holds, by key. */
  readonly objects: Map<string, Uint8Array>;
  readonly upload: Route;
  readonly list: Route;
  readonly read: Route;
  /** What `upload` does by default, for an action that fails afterwards. */
  readonly accept: Action<RawRequest, RawReply>;
}

const PAGE = 1000;
const BLOCK = 4 * 1024 * 1024;
const sha256 = (data: Uint8Array): Buffer => createHash('sha256').update(data).digest();

/** Dropbox's content hash: SHA-256 over the SHA-256 of each 4 MiB block. */
function contentHash(data: Uint8Array): string {
  const blocks = Array.from({ length: Math.ceil(data.byteLength / BLOCK) }, (_, index) =>
    sha256(data.subarray(index * BLOCK, (index + 1) * BLOCK)),
  );
  return sha256(Buffer.concat(blocks)).toString('hex');
}

const json = (value: unknown): RawReply => ({
  headers: { 'content-type': 'application/json' },
  body: JSON.stringify(value),
});

interface Batch {
  readonly objects: readonly { readonly key: string; readonly size_bytes: number; readonly content_hash: string }[];
}

export function fakeStorage(
  mockRoute: (id: string, method: string, path: string) => Route,
  dependency = 'storage',
): FakeStorage {
  const objects = new Map<string, Uint8Array>();
  const upload = mockRoute(dependency, 'POST', '/api/storage/v1/content');
  const list = mockRoute(dependency, 'POST', '/api/storage/v1/list');
  const read = mockRoute(dependency, 'GET', '/api/storage/v1/content');

  /** Create-only and all or nothing: the same bytes again are fine, other bytes under a taken key are refused. */
  const accept = reply<RawRequest, RawReply>(({ headers, body }) => {
    const batch = JSON.parse(headers['x-storage-batch'] ?? '{"objects":[]}') as Batch;
    let offset = 0;
    const parts = batch.objects.map(({ key, size_bytes: size, content_hash: hash }) => {
      const data = body.slice(offset, (offset += size));
      const held = objects.get(key);
      const status = contentHash(data) !== hash ? 400 : held !== undefined && contentHash(held) !== hash ? 409 : 200;
      return { key, data, status };
    });
    const refused = parts.find(({ status }) => status !== 200);
    if (refused !== undefined || offset !== body.byteLength) return { status: refused?.status ?? 400 };
    for (const { key, data } of parts) objects.set(key, data);
    return json({ objects: parts.map(({ key }) => ({ key })) });
  });

  onCall(upload).willByDefault(accept);
  onCall(list).willByDefault(
    reply<RawRequest, RawReply>(({ body }) => {
      const { prefix, cursor } = JSON.parse(Buffer.from(body).toString()) as { prefix: string; cursor: string };
      const keys = [...objects.keys()].filter((key) => key.startsWith(prefix) && key > cursor).sort();
      return json({
        objects: keys.slice(0, PAGE).map((key) => {
          const data = objects.get(key) as Uint8Array;
          return { key, revision: '1', size_bytes: data.byteLength, content_hash: contentHash(data) };
        }),
        next_cursor: keys.length > PAGE ? keys[PAGE - 1] : '',
      });
    }),
  );
  onCall(read).willByDefault(
    reply<RawRequest, RawReply>(({ query }) => {
      const body = objects.get(query['key'] ?? '');
      return body === undefined ? { status: 404 } : { body };
    }),
  );
  return { objects, upload, list, read, accept };
}
