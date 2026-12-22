/** Short links while D1, R2, Storage, Access or Home fails: the production bundle, its real D1, R2 and Durable Object. */
import { Link_Visibility } from '@ziyixi/proto/links/ui/v1/link_pb';
import { LinksUiService } from '@ziyixi/proto/links/ui/v1/links_ui_service_pb';
import {
  blackhole,
  expect,
  expectCall,
  fail,
  serviceTest,
  type RunningService,
  type ServiceTestContext,
} from '@ziyixi/service-test';
import { backupFaults } from '@ziyixi/service-test/backup';
import { loginFaults } from '@ziyixi/service-test/login';
import { statusFaults } from '@ziyixi/service-test/status';
import { fakeBackupCopies } from '@ziyixi/service-test/storage';

const makeLink = (service: RunningService, key: string) =>
  service
    .client(LinksUiService)
    .createLink({ linkId: key, link: { target: `https://example.com/${key}`, visibility: Link_Visibility.PUBLIC } });

/** The first backup runs a second after the start, and its second copy goes to Storage. */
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

linksTest('serves the launcher without the switcher while Home is silent', async ({ binding, start }) => {
  expectCall(binding('SHELL')).willRepeatedly(blackhole());
  const service = await start({ timeScale: 0.02 });
  const answer = await service.fetch('/_/', { signal: AbortSignal.timeout(5000) });
  expect(answer.status).toBe(200);
  expect(await answer.text()).toContain('<div id="app">');
});

linksTest(
  'opens its API to another Worker as far as the binding says, and to none that says nothing',
  async ({ start }) => {
    const service = await start();
    const over = (props: { access?: string }) =>
      service.client(LinksUiService, { binding: { entrypoint: 'LinksApi', props } });
    const link = { target: 'https://example.com/docs' };
    await over({ access: 'read-write' }).createLink({ linkId: 'docs', link });
    expect((await over({ access: 'read' }).listLinks({})).links).toMatchObject([{ name: 'links/docs' }]);
    await expect(over({ access: 'read' }).createLink({ linkId: 'more', link })).rejects.toThrow('reads only');
    await expect(over({}).listLinks({})).rejects.toThrow('opens nothing');
  },
);

loginFaults('/_/api/v1/links', storage);
statusFaults('links', ['DB'], storage);
backupFaults();
