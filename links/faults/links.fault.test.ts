/** Short links while D1, R2, Storage, Access or Home fails: the production bundle, its real D1, R2 and Durable Object. */
import { RpcStatusError } from '@ziyixi/proto/http-client';
import { Link_Visibility } from '@ziyixi/proto/links/ui/v1/link_pb';
import { LinksUiService } from '@ziyixi/proto/links/ui/v1/links_ui_service_pb';
import {
  blackhole,
  expect,
  expectCall,
  fail,
  serviceTest,
  untilUtc,
  type RunningService,
  type ServiceTestContext,
} from '@ziyixi/service-test';
import { backupFaults } from '@ziyixi/service-test/backup';
import { loginFaults } from '@ziyixi/service-test/login';
import { programsFaults } from '@ziyixi/service-test/programs';
import { statusFaults } from '@ziyixi/service-test/status';
import { fakeBackupCopies } from '@ziyixi/service-test/storage';

const makeLink = (service: RunningService, key: string) =>
  service
    .client(LinksUiService)
    .createLink({ linkId: key, link: { target: `https://example.com/${key}`, visibility: Link_Visibility.PUBLIC } });

/** Leave the two retry minutes clear of the 05:25 daily run. A silent Storage can delay the first write by an hour. */
async function firstLink(service: RunningService): Promise<void> {
  await service.advanceClock(untilUtc('12:00'));
  for (let waited = 0; ; waited += 10) {
    try {
      await makeLink(service, 'docs');
      return;
    } catch (error) {
      if (!(error instanceof RpcStatusError) || error.status.reason !== 'RESTORE_RUNNING' || waited >= 70) throw error;
      await service.advanceClock(10 * 60_000);
    }
  }
}

/** The backup's second copy goes to Storage. */
const storage = ({ binding }: ServiceTestContext): void => {
  fakeBackupCopies(binding('BACKUP_COPIES'));
};
const linksTest = (name: string, body: (test: ServiceTestContext) => Promise<void>): void => {
  serviceTest(name, async (test) => {
    storage(test);
    await body(test);
  });
};

linksTest('redirects', async ({ start }) => {
  const service = await start();
  await makeLink(service, 'docs');
  const answer = await service.fetch('/docs');
  expect(answer.status).toBe(302);
  expect(answer.headers.get('location')).toBe('https://example.com/docs');
});

linksTest('answers 503 when D1 fails, and redirects again once it is back', async ({ binding, start }) => {
  const service = await start();
  await makeLink(service, 'docs');
  expectCall(binding('DB'), { sql: /FROM links WHERE key/ }).willOnce(fail('D1_ERROR: Network connection lost.'));
  expect((await service.fetch('/docs')).status).toBe(503);
  expect((await service.fetch('/docs')).status).toBe(302);
});

linksTest('answers a short link in time while D1 hangs', async ({ binding, start }) => {
  const service = await start({ timeScale: 0.02 });
  await makeLink(service, 'docs');
  expectCall(binding('DB'), { sql: /FROM links WHERE key/ }).willOnce(blackhole());
  expect((await service.fetch('/docs', { signal: AbortSignal.timeout(5000) })).status).toBe(503);
});

linksTest('refuses both callers of the owner API in time while D1 hangs, and serves them again', async (test) => {
  const service = await test.start({ timeScale: 0.02 });
  await makeLink(service, 'docs');
  const programs = service.client(LinksUiService, { binding: { entrypoint: 'LinksApi', props: { access: 'read' } } });
  const silent = expectCall(test.binding('DB'), { sql: /FROM links/ });
  silent.willOnce(blackhole()).willOnce(blackhole());
  const page = await service.fetch('/_/api/v1/links', { signal: AbortSignal.timeout(5000) });
  expect(page.status).toBe(503);
  await expect(programs.listLinks({})).rejects.toMatchObject({
    status: { reason: 'UNAVAILABLE' },
  });
  expect((await programs.listLinks({})).links).toHaveLength(1);
});

linksTest('serves the launcher without the switcher while Home is silent', async ({ binding, start }) => {
  expectCall(binding('SHELL')).willRepeatedly(blackhole());
  const service = await start({ timeScale: 0.02 });
  const answer = await service.fetch('/_/', { signal: AbortSignal.timeout(5000) });
  expect(answer.status).toBe(200);
  expect(await answer.text()).toContain('<div id="app">');
});

loginFaults('/_/api/v1/links', storage);
programsFaults(
  'LinksApi',
  LinksUiService,
  {
    read: (api) => api.listLinks({}),
    change: (api) => api.createLink({ linkId: 'docs', link: { target: 'https://example.com/docs' } }),
  },
  storage,
);
statusFaults('links', ['DB'], storage);
backupFaults({ fill: firstLink });
