/** Recording, searching and archiving while R2, Dropbox, Access or Home fails: the production bundle, its real storage. */
import { RecallUiService } from '@ziyixi/proto/recall/ui/v1/recall_ui_service_pb';
import { blackhole, expect, expectCall, fail, serviceTest, type RunningService } from '@ziyixi/service-test';
import { loginFaults } from '@ziyixi/service-test/login';
import { programsFaults } from '@ziyixi/service-test/programs';
import { pauseFaults, statusFaults } from '@ziyixi/service-test/status';
import { connect, dropbox, MINUTE, upload } from './support.ts';

const found = async (service: RunningService, query: string): Promise<number> =>
  (await service.client(RecallUiService).searchPages({ query })).results.length;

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
