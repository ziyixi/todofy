/** Shared fake Dropbox and helpers for Storage fault tests. Every file, key and backup is synthetic. */
import { StorageUiService } from '@ziyixi/proto/storage/ui/v1/storage_ui_service_pb';
import { Client_Access } from '@ziyixi/proto/storage/ui/v1/client_pb';
import {
  expect,
  onCall,
  reply,
  type RawReply,
  type RawRequest,
  type RunningService,
  type ServiceTestContext,
} from '@ziyixi/service-test';
import { FakeDropbox, HASH } from '../worker/test/runtime/fake-dropbox.ts';

export const MINUTE = 60_000;
export const HOUR = 60 * MINUTE;
export const DAY = 24 * HOUR;
const API = 'https://api.dropboxapi.com';
const CONTENT = 'https://content.dropboxapi.com';

/** The fake Dropbox behind the hosts Storage calls; each returned route exposes its mock and default reply. */
export function dropbox(mockHost: ServiceTestContext['mockHost']) {
  const fake = new FakeDropbox();
  const answer = (origin: string, path: string, verb: string) =>
    reply<RawRequest, RawReply>(async ({ headers, body }) => {
      const sent = verb === 'GET' ? {} : { body: body.slice() };
      const request = new Request(`${origin}${path}`, { method: verb, headers, ...sent });
      const response = await fake.fetch(request);
      const bytes = new Uint8Array(await response.arrayBuffer());
      return { status: response.status, headers: Object.fromEntries(response.headers), body: bytes };
    });
  const route = (origin: string, path: string, verb = 'POST') => {
    const method = mockHost(origin, verb, path);
    const byDefault = answer(origin, path, verb);
    onCall(method).willByDefault(byDefault);
    return { method, answer: byDefault };
  };
  const tokens = route(API, '/oauth2/token');
  route(CONTENT, '/2/files/upload_session/start');
  route(API, '/2/users/get_space_usage');
  route(API, '/2/files/list_folder/continue');
  route(API, '/2/files/upload_session/start_batch');
  route(CONTENT, '/2/files/upload_session/append_batch');
  route(API, '/2/files/upload_session/finish_batch_v2');
  route(API, '/2/files/get_metadata');
  const listFolder = route(API, '/2/files/list_folder');
  route(CONTENT, '/2/files/download', 'GET');
  return { fake, tokens, listFolder, uploads: route(CONTENT, '/2/files/upload') };
}

/** Connect the provider before a new account accepts an authorization change. */
export async function connect(service: RunningService): Promise<void> {
  const owner = service.client(StorageUiService);
  const { authorizeUrl } = await owner.connectDropbox({ name: 'dropbox', appKey: 'syntheticappkey' });
  const state = new URL(authorizeUrl).searchParams.get('state') ?? '';
  expect((await service.fetch(`/api/dropbox/callback?state=${state}&code=synthetic-code`)).status).toBe(303);
}

export async function appKey(service: RunningService): Promise<string> {
  await connect(service);
  const owner = service.client(StorageUiService);
  const client = { label: 'Synthetic', namespace: 'sample', access: Client_Access.READ_WRITE };
  return (await owner.createClient({ requestId: crypto.randomUUID(), client })).apiKey;
}

export const write = (service: RunningService, key: string, text: string, name = 'notes.txt'): Promise<Response> =>
  service.fetch(`/api/storage/v1/content?key=${encodeURIComponent(name)}`, {
    method: 'PUT',
    headers: { authorization: `Bearer ${key}`, 'if-none-match': '*' },
    body: text,
  });

export const read = async (service: RunningService, key: string, name = 'notes.txt'): Promise<string> => {
  const response = await service.fetch(`/api/storage/v1/content?key=${encodeURIComponent(name)}`, {
    headers: { authorization: `Bearer ${key}` },
  });
  expect(response.status).toBe(200);
  return response.text();
};

/** Commits one create-only batch of objects with a fixed backup key. */
export async function commitBatch(
  service: RunningService,
  key: string,
  entries: readonly { readonly key: string; readonly bytes: Uint8Array }[],
): Promise<Response> {
  const total = entries.reduce((sum, entry) => sum + entry.bytes.byteLength, 0);
  const body = new Uint8Array(total);
  let offset = 0;
  const objects = entries.map((entry) => {
    body.set(entry.bytes, offset);
    offset += entry.bytes.byteLength;
    return { key: entry.key, size_bytes: entry.bytes.byteLength, content_hash: HASH(entry.bytes) };
  });
  const batch = { objects, content_hash: HASH(body) };
  return service.fetch('/api/storage/v1/content', {
    method: 'POST',
    body,
    headers: {
      authorization: `Bearer ${key}`,
      'content-type': 'application/octet-stream',
      'content-length': String(body.byteLength),
      'x-storage-batch': JSON.stringify(batch),
    },
  });
}
