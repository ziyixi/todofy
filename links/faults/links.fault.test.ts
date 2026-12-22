/** Short links while D1, R2, Storage or Home fails: the production bundle, its real D1, R2 and Durable Object. */
import { Link_Visibility } from '@ziyixi/proto/links/ui/v1/link_pb';
import { LinksUiService } from '@ziyixi/proto/links/ui/v1/links_ui_service_pb';
import { blackhole, expect, expectCall, fail, reply, serviceTest, type RunningService } from '@ziyixi/service-test';
import { accessClaims, testIssuer } from '../../tools/worker-test/jwt.mts';

const ISSUER = 'https://team.cloudflareaccess.com';
const AUDIENCE = 'a'.repeat(64);

const makeLink = (service: RunningService, key: string) =>
  service
    .client(LinksUiService)
    .createLink({ linkId: key, link: { target: `https://example.com/${key}`, visibility: Link_Visibility.PUBLIC } });

serviceTest('redirects', async ({ start }) => {
  const service = await start();
  await makeLink(service, 'docs');
  const answer = await service.fetch('/docs');
  expect(answer.status).toBe(302);
  expect(answer.headers.get('location')).toBe('https://example.com/docs');
});

serviceTest('answers 503 when D1 fails, and redirects again once it is back', async ({ binding, start }) => {
  const service = await start();
  await makeLink(service, 'docs');
  expectCall(binding('DB'), { sql: /FROM links WHERE key/ }).willOnce(fail('D1_ERROR: Network connection lost.'));
  expect((await service.fetch('/docs')).status).toBe(503);
  expect((await service.fetch('/docs')).status).toBe(302);
});

serviceTest('answers a short link in time while D1 hangs', async ({ binding, start }) => {
  const service = await start({ timeScale: 0.02 });
  await makeLink(service, 'docs');
  expectCall(binding('DB'), { sql: /FROM links WHERE key/ }).willOnce(blackhole());
  expect((await service.fetch('/docs', { signal: AbortSignal.timeout(2000) })).status).toBe(503);
});

serviceTest('serves the launcher without the switcher while Home is silent', async ({ binding, start }) => {
  expectCall(binding('SHELL')).willRepeatedly(blackhole());
  const service = await start({ timeScale: 0.02 });
  const answer = await service.fetch('/_/', { signal: AbortSignal.timeout(2000) });
  expect(answer.status).toBe(200);
  expect(await answer.text()).toContain('<div id="app">');
});

serviceTest('lets the owner in as soon as Access gives its keys again', async ({ mockHost, start }) => {
  const issuer = await testIssuer();
  const keys = mockHost(ISSUER, 'GET', '/cdn-cgi/access/certs');
  expectCall(keys)
    .willOnce(blackhole())
    .willRepeatedly(reply({ body: JSON.stringify(issuer.jwks), headers: { 'content-type': 'application/json' } }));
  const service = await start({
    env: { DEV_AUTH_BYPASS: 'false', ACCESS_ISSUER: ISSUER, ACCESS_AUDIENCE: AUDIENCE },
    timeScale: 0.02,
  });
  const assertion = await issuer.sign(accessClaims(ISSUER, AUDIENCE, 'owner@example.com'));
  const list = () =>
    service.client(LinksUiService, { headers: { 'cf-access-jwt-assertion': assertion } }).listLinks({});
  await expect(list()).rejects.toMatchObject({ status: { status: 'UNAVAILABLE' } });
  expect((await list()).links).toEqual([]);
});
