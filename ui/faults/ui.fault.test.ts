/** The component library's site while Home or the Access keys fail: the production bundle with its built pages. */
import { blackhole, expect, expectCall, reply, serviceTest } from '@ziyixi/service-test';
import { loginFaults } from '@ziyixi/service-test/login';
import { statusFaults } from '@ziyixi/service-test/status';

serviceTest('serves every page of the site to its owner, and takes nothing', async ({ binding, start }) => {
  expectCall(binding('SHELL')).willRepeatedly(reply([]));
  const service = await start();
  for (const path of ['/', '/components/button']) {
    const page = await service.fetch(path);
    expect(page.status, path).toBe(200);
    expect(page.headers.get('content-security-policy')).toContain("script-src 'self'");
    expect(await page.text()).toContain('<div id="root">');
  }
  expect((await service.fetch('/', { method: 'POST' })).status).toBe(405);
});

serviceTest(
  'serves the site without the private apps in its switcher while Home is silent',
  async ({ binding, start }) => {
    expectCall(binding('SHELL')).willRepeatedly(blackhole());
    const service = await start({ timeScale: 0.02 });
    expect((await service.fetch('/', { signal: AbortSignal.timeout(2000) })).status).toBe(200);
  },
);

serviceTest('answers only at its own address', async ({ start }) => {
  const service = await start({ env: { DEV_AUTH_BYPASS: 'false' } });
  expect((await service.fetch('https://other.ziyixi.science/')).status).toBe(404);
});

loginFaults('https://ui.ziyixi.science/', ({ binding }) => {
  expectCall(binding('SHELL')).willRepeatedly(reply([]));
});
statusFaults('ui', []);
