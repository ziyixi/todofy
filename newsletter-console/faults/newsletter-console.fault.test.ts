/**
 * The console while Newsletter, Home or the Access keys fail: the production bundle at its public name, with a real
 * login. Newsletter's golden answers (contracts/newsletter-ui-v1/fixtures, written by its real reader) stand for it.
 */
import { readFileSync } from 'node:fs';
import { NewsletterUiService } from '@ziyixi/proto/newsletter/ui/v1/newsletter_ui_service_pb';
import { toWire } from '@ziyixi/proto/wire-json';
import {
  act,
  blackhole,
  cutAfter,
  expect,
  expectCall,
  garbage,
  reply,
  replyHttp,
  serviceTest,
  type RawReply,
  type RunningService,
  type ServiceTestContext,
} from '@ziyixi/service-test';
import { fakeAccess, loginFaults } from '@ziyixi/service-test/login';
import { statusFaults } from '@ziyixi/service-test/status';

const RUN = 'runs/00000000-0000-4000-8000-000000002700';
const EDITION = 'editions/00000000-0000-4000-8000-000000000027';

const golden = (name: string): string =>
  readFileSync(new URL(`../../contracts/newsletter-ui-v1/fixtures/${name}.json`, import.meta.url), 'utf8');
const json = (body: string): RawReply => ({ body, headers: { 'content-type': 'application/json' } });
const reason = async (response: Response): Promise<unknown> => {
  const body = (await response.json()) as { error: { details: { reason?: string }[] } };
  return body.error.details.find((detail) => detail.reason !== undefined)?.reason;
};

/** The Worker at its public name with a working login, the owner's token, and every read of Newsletter as one route. */
async function signedIn(context: ServiceTestContext, options: Parameters<ServiceTestContext['start']>[0] = {}) {
  const access = await fakeAccess(context.mockHost);
  expectCall(context.binding('SHELL')).willRepeatedly(reply([]));
  const service: RunningService = await context.start({
    ...options,
    env: { ...access.env, ...options.env },
    host: 'https://news.ziyixi.science',
  });
  const headers = await access.login();
  return {
    headers,
    newsletter: context.mockRoute('newsletter', 'GET', '/api/newsletter/v1/*'),
    service,
    token: headers['cf-access-jwt-assertion'] ?? '',
  };
}

serviceTest('passes every answer of Newsletter on unchanged, with the verified login only', async (context) => {
  const { newsletter, service, token } = await signedIn(context);
  let answer = '';
  expectCall(newsletter).willRepeatedly(
    act(({ headers }) => {
      const { accept, 'cf-access-token': login, ...others } = headers;
      expect([accept, login]).toEqual(['application/json', token]);
      for (const name of ['cookie', 'origin', 'cf-access-jwt-assertion']) expect(others).not.toHaveProperty(name);
      return reply(json(answer));
    }),
  );
  const { getOverview, getRun, listRuns, listModelCalls, summarizeModelUsage, ...rest } = NewsletterUiService.method;
  const client = service.client(NewsletterUiService, {
    // The last cookie is the login when the header is empty: the token forwarded is the one that was verified.
    headers: { cookie: `CF_Authorization=another; CF_Authorization=${token}`, 'cf-access-jwt-assertion': '' },
  });
  for (const [fixture, method, ask] of [
    ['overview', getOverview, () => client.getOverview({ name: 'overview' })],
    ['runs', listRuns, () => client.listRuns({ month: '2026-10' })],
    ['run-ready', getRun, () => client.getRun({ name: RUN })],
    ['run-blocked-selection-timeout', getRun, () => client.getRun({ name: RUN })],
    ['model-calls', listModelCalls, () => client.listModelCalls({ parent: RUN })],
    ['model-usage-30d', summarizeModelUsage, () => client.summarizeModelUsage({ dayCount: 30 })],
    ['recent-days', rest.summarizeRecentDays, () => client.summarizeRecentDays({})],
    ['editions', rest.listEditions, () => client.listEditions({})],
    ['edition', rest.getEdition, () => client.getEdition({ name: EDITION })],
    ['edition-rendering', rest.getEditionRendering, () => client.getEditionRendering({ name: `${EDITION}/rendering` })],
    ['source-catalog', rest.getSourceCatalog, () => client.getSourceCatalog({ name: 'sourceCatalog' })],
    ['archive-status', rest.getArchiveStatus, () => client.getArchiveStatus({ name: 'archiveStatus' })],
  ] as const) {
    answer = golden(fixture);
    expect(JSON.stringify(toWire(method.output, (await ask()) as never)), fixture).toBe(answer);
  }
});

serviceTest(
  'answers an unavailable read in time while Newsletter fails, and its page all the same',
  async (context) => {
    const { headers, newsletter, service } = await signedIn(context, { timeScale: 0.1 });
    const detail = '{"secret":"upstream-detail"}';
    for (const [action, status, code] of [
      [blackhole(), 503, 'UNAVAILABLE'],
      [cutAfter(20, reply(json(golden('overview')))), 503, 'UNAVAILABLE'],
      [garbage(Uint8Array.of(0xff, 0xfe)), 503, 'UNAVAILABLE'],
      [replyHttp(500, detail), 503, 'UNAVAILABLE'],
      [
        replyHttp(302, detail, { location: 'https://team.cloudflareaccess.com/cdn-cgi/access/login' }),
        503,
        'UNAVAILABLE',
      ],
      [replyHttp(404, detail), 404, 'NOT_FOUND'],
      [replyHttp(400, detail), 400, 'BAD_REQUEST'],
    ] as const) {
      expectCall(newsletter).willOnce(action);
      const read = await service.fetch('/api/v1/overview', { headers, signal: AbortSignal.timeout(3000) });
      const name = JSON.stringify(action);
      expect([read.status, read.headers.get('location')], name).toEqual([status, null]);
      expect(await read.clone().text(), name).not.toContain('upstream-detail');
      expect(await reason(read), name).toBe(code);
    }
    expect(await (await service.fetch('/runs', { headers })).text()).toContain('<div id="root">');
  },
);

serviceTest('reads nothing for anyone but the owner, and takes nothing from the owner', async (context) => {
  const { headers, service } = await signedIn(context);
  const anonymous = await service.fetch('/api/v1/overview');
  expect([anonymous.status, await reason(anonymous)]).toEqual([401, 'UNAUTHORIZED']);
  for (const [path, method, status] of [
    ['/api/v1/overview', 'POST', 403],
    ['/', 'POST', 405],
    ['/api/v1/notAMethod', 'GET', 404],
    ['/api/v1/runs?page_size=many', 'GET', 400],
  ] as const)
    expect((await service.fetch(path, { method, headers })).status, `${method} ${path}`).toBe(status);
});

serviceTest('tells Home what stops its pages: the login, the pages or the address of Newsletter', async (context) => {
  const { service } = await signedIn(context, { env: { NEWSLETTER_ORIGIN: 'http://runtime.example.com' } });
  const status = () => service.call({ entrypoint: 'Ops' }, 'status');
  const signals = (...codes: string[]) => codes.map((code) => expect.objectContaining({ code, severity: 'critical' }));
  expect(await status()).toMatchObject({ health: 'degraded', signals: signals('upstream_not_configured') });
  await service.restart({ env: { DEV_AUTH_BYPASS: 'false', ACCESS_AUDIENCE: '', PUBLIC_HOST: '' } });
  expect(await status()).toMatchObject({ signals: signals('access_not_configured', 'ui_unavailable') });
  await service.restart({ env: { DEV_AUTH_BYPASS: 'false' } });
  expect(await status()).toMatchObject({ health: 'ok', signals: [], ui_url: 'https://news.ziyixi.science/' });
});

loginFaults('https://news.ziyixi.science/favicon.svg');
statusFaults('newsletter-console', []);
