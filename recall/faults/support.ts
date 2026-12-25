/** Shared fake Dropbox and synthetic upload helpers for Recall fault tests. */
import { gzipSync } from 'node:zlib';
import { RecallUiService } from '@ziyixi/proto/recall/ui/v1/recall_ui_service_pb';
import {
  expect,
  onCall,
  reply,
  type RawReply,
  type RawRequest,
  type RunningService,
  type ServiceTestContext,
} from '@ziyixi/service-test';
import { normalizeUrl, pageIdOf } from '../shared/url.ts';
import { FakeDropbox } from '../worker/test/runtime/fake-dropbox.ts';

export const MINUTE = 60_000;
export const HOUR = 60 * MINUTE;
export const DAY = 24 * HOUR;
export const uuid = (n: number): string => `00000000-0000-4000-8000-${n.toString().padStart(12, '0')}`;

/** Sends one gzipped ingest batch with the given items at `now`. */
export async function sendBatch(
  service: RunningService,
  items: readonly unknown[],
  now = Date.now(),
): Promise<Response> {
  const batch = {
    version: 'recall-ingest-v1',
    batch_id: crypto.randomUUID(),
    sent_time: new Date(now).toISOString(),
    device: { device_id: uuid(999), label: 'Synthetic Mac', extension_version: '2026.1010.900', queued_count: 0 },
    items,
  };
  return service.fetch('/api/machine/v1/batches', {
    method: 'POST',
    headers: { authorization: 'Bearer synthetic-ingest-token', 'content-type': 'application/gzip' },
    body: gzipSync(JSON.stringify(batch)),
  });
}

/** One synthetic visit item, 40 seconds of focus ending 20 seconds before `now`. */
export async function visitItem(n: number, now = Date.now()): Promise<Record<string, unknown>> {
  const url = normalizeUrl(`https://docs.example.com/page-${n}`)?.url ?? '';
  const page = { page_id: await pageIdOf(url), url };
  const at = (secondsAgo: number): string => new Date(now - secondsAgo * 1000).toISOString();
  return {
    kind: 'visit',
    visit: {
      id: uuid(n),
      revision: 1,
      ...page,
      title: 'Synthetic page',
      focus_spans: [{ start_time: at(60), end_time: at(20) }],
    },
  };
}

/** One visit of a page and the text captured in it, as the extension uploads them. */
export async function upload(service: RunningService, text: string, n = 1, now = Date.now()): Promise<Response> {
  const url = normalizeUrl(`https://docs.example.com/page-${n}`)?.url ?? '';
  const page = { page_id: await pageIdOf(url), url };
  const at = (secondsAgo: number): string => new Date(now - secondsAgo * 1000).toISOString();
  const spans = [{ start_time: at(60), end_time: at(20) }];
  const visit = { id: uuid(n), revision: 1, ...page, title: 'Synthetic page', focus_spans: spans };
  const document = {
    id: uuid(100 + n),
    visit_id: uuid(n),
    ...page,
    title: visit.title,
    description: '',
    capture_time: at(40),
    text,
  };
  return sendBatch(
    service,
    [
      { kind: 'visit', visit },
      { kind: 'document', document },
    ],
    now,
  );
}

/** The fake Dropbox behind the hosts Recall calls, and its upload route: `answer` is what that does by default. */
export function dropbox(mockHost: ServiceTestContext['mockHost']) {
  const fake = new FakeDropbox();
  const route = (origin: string, path: string) => {
    const method = mockHost(origin, 'POST', path);
    const answer = reply<RawRequest, RawReply>(async ({ headers, body }) => {
      const request = new Request(`${origin}${path}`, { method: 'POST', headers, body: body.slice() });
      const response = await fake.handle(request);
      const bytes = new Uint8Array(await response.arrayBuffer());
      return { status: response.status, headers: Object.fromEntries(response.headers), body: bytes };
    });
    onCall(method).willByDefault(answer);
    return { method, answer };
  };
  route('https://api.dropboxapi.com', '/oauth2/token');
  route('https://api.dropboxapi.com', '/2/users/get_current_account');
  route('https://content.dropboxapi.com', '/2/files/download');
  return { fake, uploads: route('https://content.dropboxapi.com', '/2/files/upload') };
}

/** The owner connects Dropbox, as the settings page and the browser do. */
export async function connect(service: RunningService, fake: FakeDropbox): Promise<void> {
  const { authorizeUrl } = await service
    .client(RecallUiService)
    .connectDropboxBackup({ name: 'dropboxBackup', appKey: fake.appKey, requestId: crypto.randomUUID() });
  const back = await service.fetch(`/api/dropbox/callback${fake.approve(authorizeUrl).query}`);
  expect(back.headers.get('location')).toBe('/settings?dropbox=connected');
}
