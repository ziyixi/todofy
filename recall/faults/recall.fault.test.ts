/** Recording, searching and archiving while R2, Dropbox, Access or Home fails: the production bundle, its real storage. */
import { gzipSync } from 'node:zlib';
import { RecallUiService } from '@ziyixi/proto/recall/ui/v1/recall_ui_service_pb';
import {
  blackhole,
  expect,
  expectCall,
  fail,
  onCall,
  reply,
  serviceTest,
  type RawReply,
  type RawRequest,
  type RunningService,
  type ServiceTestContext,
} from '@ziyixi/service-test';
import { loginFaults } from '@ziyixi/service-test/login';
import { programsFaults } from '@ziyixi/service-test/programs';
import { pauseFaults, statusFaults } from '@ziyixi/service-test/status';
import { normalizeUrl, pageIdOf } from '../shared/url.ts';
import { FakeDropbox } from '../worker/test/runtime/fake-dropbox.ts';

const MINUTE = 60_000;
const uuid = (n: number): string => `00000000-0000-4000-8000-${n.toString().padStart(12, '0')}`;

/** One visit of a page and the text captured in it, as the extension uploads them. */
async function upload(service: RunningService, text: string, n = 1): Promise<Response> {
  const url = normalizeUrl(`https://docs.example.com/page-${n}`)?.url ?? '';
  const page = { page_id: await pageIdOf(url), url };
  const at = (secondsAgo: number): string => new Date(Date.now() - secondsAgo * 1000).toISOString();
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
  const batch = {
    version: 'recall-ingest-v1',
    batch_id: crypto.randomUUID(),
    sent_time: at(0),
    device: { device_id: uuid(999), label: 'Synthetic Mac', extension_version: '2026.1010.900', queued_count: 0 },
    items: [
      { kind: 'visit', visit },
      { kind: 'document', document },
    ],
  };
  return service.fetch('/api/machine/v1/batches', {
    method: 'POST',
    headers: { authorization: 'Bearer synthetic-ingest-token', 'content-type': 'application/gzip' },
    body: gzipSync(JSON.stringify(batch)),
  });
}

const found = async (service: RunningService, query: string): Promise<number> =>
  (await service.client(RecallUiService).searchPages({ query })).results.length;

/** The fake Dropbox behind the hosts Recall calls, and its upload route: `answer` is what that does by default. */
function dropbox(mockHost: ServiceTestContext['mockHost']) {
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
async function connect(service: RunningService, fake: FakeDropbox): Promise<void> {
  const { authorizeUrl } = await service
    .client(RecallUiService)
    .connectDropboxBackup({ name: 'dropboxBackup', appKey: fake.appKey, requestId: crypto.randomUUID() });
  const back = await service.fetch(`/api/dropbox/callback${fake.approve(authorizeUrl).query}`);
  expect(back.headers.get('location')).toBe('/settings?dropbox=connected');
}

serviceTest('finds an uploaded page again, over a restart too', async ({ start }) => {
  const service = await start();
  expect((await upload(service, 'A synthetic text about zephyr.')).status).toBe(200);
  await service.restart();
  expect(await found(service, 'zephyr')).toBe(1);
});

serviceTest('asks for an upload again when R2 fails, and keeps it once', async ({ binding, start }) => {
  const service = await start();
  expectCall(binding('STORE'), { method: 'put' }).willOnce(fail());
  const refused = await upload(service, 'A synthetic text about zephyr.');
  expect([refused.status, refused.headers.get('retry-after')]).toEqual([503, '60']);
  expect(await found(service, 'zephyr')).toBe(0);
  expect((await upload(service, 'A synthetic text about zephyr.')).status).toBe(200);
  expect(await found(service, 'zephyr')).toBe(1);
});

serviceTest('asks for an upload again when R2 is silent, and takes the next ones', async ({ binding, start }) => {
  expectCall(binding('STORE'), { method: 'put' }).willOnce(blackhole());
  const service = await start({ timeScale: 0.02 });
  const refused = await upload(service, 'A synthetic text about zephyr.');
  expect([refused.status, refused.headers.get('retry-after')]).toEqual([503, '60']);
  expect((await upload(service, 'A synthetic text about quartz.', 2)).status).toBe(200);
  expect((await upload(service, 'A synthetic text about zephyr.')).status).toBe(200);
  expect([await found(service, 'zephyr'), await found(service, 'quartz')]).toEqual([1, 1]);
});

serviceTest(
  'records on while Dropbox is silent, and archives everything once it answers',
  async ({ mockHost, start }) => {
    const { fake, uploads } = dropbox(mockHost);
    const service = await start({ timeScale: 0.02 });
    await connect(service, fake);
    expectCall(uploads.method).willRepeatedly(blackhole());
    await upload(service, 'The first synthetic text.');
    await service.advanceClock(2 * MINUTE);
    await uploads.method.called();
    await service.logged(/"archive":"retry"/u);
    expect((await upload(service, 'The second synthetic text.', 2)).status).toBe(200);
    expect(fake.files.size).toBe(0);
    expectCall(uploads.method).willRepeatedly(uploads.answer);
    await service.advanceClock(60 * MINUTE);
    await service.logged(/"archive":"done"/u);
    expect([...fake.files.keys()].filter((path) => path.endsWith('.txt.gz'))).toHaveLength(2);
  },
);

serviceTest('serves the page without the switcher while Home is silent', async ({ binding, start }) => {
  expectCall(binding('SHELL')).willRepeatedly(blackhole());
  const service = await start({ timeScale: 0.02 });
  const page = await service.fetch('/', { signal: AbortSignal.timeout(5000) });
  expect(page.status).toBe(200);
  expect(await page.text()).toContain('<div id="app">');
});

loginFaults('/api/v1/serviceStatus');
programsFaults('RecallUiApi', RecallUiService, {
  read: (api) => api.getServiceStatus({ name: 'serviceStatus' }),
  change: (api) =>
    api.updateSettings({
      settings: { name: 'settings', denylistPatterns: ['bank.example.com'] },
      updateMask: { paths: ['denylist_patterns'] },
      requestId: crypto.randomUUID(),
    }),
});
statusFaults('recall', []);
pauseFaults('pause_capture');
