/**
 * Storage as the fault tests of its callers see it: its machine routes over a Map (contracts/storage-objects-v1), the
 * default behaviour behind three mocked routes, and its BackupObjects entrypoint. A test only says where it fails.
 *
 *   import { fakeStorage } from '@ziyixi/service-test/storage';
 *   const storage = fakeStorage(mockRoute);
 *   expectCall(storage.upload).willOnce(crash({ after: storage.accept }));
 */
import { createHash } from 'node:crypto';
import {
  act,
  fail,
  onCall,
  reply,
  type Action,
  type BindingCall,
  type BindingMock,
  type MockMethod,
  type RawReply,
  type RawRequest,
} from '@ziyixi/service-test';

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

/** The most objects of one page, and the page of a caller that names none (proto/storage/objects/v1). */
const PAGE = 100;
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

interface ListRequest {
  readonly prefix: string;
  readonly cursor: string;
  readonly page_size?: number;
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
      const { prefix, cursor, page_size } = JSON.parse(Buffer.from(body).toString()) as ListRequest;
      const page = Math.min(page_size || PAGE, PAGE);
      const keys = [...objects.keys()].filter((key) => key.startsWith(prefix) && key > cursor).sort();
      return json({
        objects: keys.slice(0, page).map((key) => {
          const data = objects.get(key) as Uint8Array;
          return { key, revision: '1', size_bytes: data.byteLength, content_hash: contentHash(data) };
        }),
        next_cursor: keys.length > page ? keys[page - 1] : '',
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

export interface FakeBackupCopies {
  /** Every object it holds, by key: its size and hash; the bytes stay in the Worker. */
  readonly objects: Map<string, { readonly size_bytes: unknown; readonly content_hash: unknown }>;
  /** What a call does by default, for an action that fails afterwards. */
  readonly accept: Action<BindingCall, unknown>;
}

/** Storage's BackupObjects entrypoint, as a Worker's second-copy binding reaches it: create-only. */
export function fakeBackupCopies(binding: BindingMock): FakeBackupCopies {
  const objects: FakeBackupCopies['objects'] = new Map();
  const metadata = (key: string) => {
    const object = objects.get(key);
    return object === undefined ? null : { key, revision: '1', ...object };
  };
  const accept = act<BindingCall, unknown>(({ method, args = [] }) => {
    const key = String(args[0]);
    if (method === 'stat') return reply(metadata(key));
    if (method === 'list') {
      const keys = [...objects.keys()].filter((name) => name.startsWith(key) && name > String(args[1])).sort();
      const page = Number(args[2]);
      const cursor = keys.length > page ? keys[page - 1] : '';
      return reply({ objects: keys.slice(0, page).map(metadata), next_cursor: cursor });
    }
    if (method !== 'create') return fail('UNIMPLEMENTED');
    if (objects.has(key)) return fail('REVISION_CONFLICT');
    objects.set(key, { size_bytes: args[1], content_hash: args[2] });
    return reply(metadata(key));
  });
  onCall(binding).willByDefault(accept);
  return { objects, accept };
}
