/** flows while Access or its own configuration fails: the production bundle. */
import { expect, serviceTest } from '@ziyixi/service-test';
import { loginFaults } from '@ziyixi/service-test/login';
import { status, statusFaults } from '@ziyixi/service-test/status';

serviceTest('shows its page to its owner', async ({ start }) => {
  const page = await (await start()).fetch('/');
  expect(page.status).toBe(200);
  expect(await page.text()).toContain('<h1>');
});

serviceTest('tells Home that nobody can log in until its Access application exists', async ({ start }) => {
  const service = await start({ env: { DEV_AUTH_BYPASS: 'false', ACCESS_AUDIENCE: '' } });
  expect((await status(service)).signals).toMatchObject([{ code: 'access_not_configured' }]);
});

loginFaults('https://flows.ziyixi.science/');
statusFaults('flows', []);
