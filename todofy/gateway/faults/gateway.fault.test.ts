/**
 * The gateway with the core behind it, both as they are released, while D1, Home or an application of the newsletter is
 * silent: every caller gets its answer in time, and a mail the core could not keep is delivered again.
 */
import { createHash } from 'node:crypto';
import { ReportKind } from '@ziyixi/proto/todofy/ui/v1/reports_pb';
import { TodofyUiService } from '@ziyixi/proto/todofy/ui/v1/todofy_ui_service_pb';
import {
  blackhole,
  callReal,
  delay,
  expect,
  expectCall,
  reply,
  serviceTest,
  waitFor,
  type RunningService,
} from '@ziyixi/service-test';
import { loginFaults } from '@ziyixi/service-test/login';
import { programsFaults } from '@ziyixi/service-test/programs';
import { statusFaults } from '@ziyixi/service-test/status';
import { mailEvent, modelWell, neighbours, SUMMARY } from '../../faults/core.ts';

const HOOKS = 'https://hooks.example.com';
const TOKEN = 'synthetic-mail-token';
const REPORTS = 'newsletter:synthetic-password';
const digest = (text: string): string => createHash('sha256').update(text).digest('hex');
/** The digests of what Mail Hero and the newsletter show. */
const env = { MAIL_WEBHOOK_TOKEN_SHA256: digest(TOKEN), REPORT_BASIC_AUTH_SHA256: digest(REPORTS) };

/** Mail Hero's webhook delivers the synthetic mail. */
async function mailHero(service: RunningService): Promise<number> {
  const event = mailEvent();
  const headers = {
    authorization: `Bearer ${TOKEN}`,
    'content-type': 'application/json',
    'idempotency-key': event.event_id,
  };
  const body = JSON.stringify(event);
  return (await service.fetch(`${HOOKS}/hooks/mail`, { method: 'POST', headers, body })).status;
}

/** A route of the newsletter, with its Basic login. */
async function newsletter(service: RunningService, method: string, path: string, body?: object): Promise<number> {
  const headers = {
    authorization: `Basic ${Buffer.from(REPORTS).toString('base64')}`,
    ...(body === undefined ? {} : { 'content-type': 'application/json' }),
  };
  const init = { method, headers, ...(body === undefined ? {} : { body: JSON.stringify(body) }) };
  return (await service.fetch(`${HOOKS}${path}`, init)).status;
}

serviceTest('takes a mail from the webhook, and the owner reads its summary', async (context) => {
  modelWell(context);
  neighbours(context);
  const service = await context.start({ env });
  expect(await mailHero(service)).toBe(204);
  expect(await mailHero(service)).toBe(204);
  expect(await service.cron('*/10 * * * *')).toBe('ok');
  const page = service.client(TodofyUiService);
  await waitFor(
    async () => {
      const { mailEvents } = await page.listMailEvents({});
      expect(mailEvents).toHaveLength(1);
      expect((await page.getMailEvent({ name: mailEvents[0]?.name ?? '' })).summary).toContain(SUMMARY);
    },
    { timeout: 15_000 },
  );
});

serviceTest('tells Mail Hero to come again while D1 is silent', async (context) => {
  modelWell(context);
  neighbours(context);
  const service = await context.start({ env, timeScale: 0.05 });
  expectCall(context.binding('DB'), { sql: /INSERT INTO mail_events/u })
    .willOnce(blackhole())
    .willRepeatedly(callReal());
  expect(await mailHero(service)).toBe(503);
  expect(await mailHero(service)).toBe(204);
});

serviceTest('answers the newsletter in time while the applications behind its routes are silent', async (context) => {
  neighbours(context);
  const { attempt_ms: patience } = context.limits('newsletter_archive');
  expectCall(context.binding('NEWSLETTER_NOTES'))
    .willOnce(blackhole())
    .willOnce(blackhole())
    .willRepeatedly(reply({ feedback: [] }));
  expectCall(context.binding('NEWSLETTER_ARCHIVE'))
    .willOnce(blackhole())
    .willRepeatedly(reply({ outcome: 'created' }));
  const service = await context.start({ env, timeScale: 0.02 });
  const edition = { title: 'Synthetic', items: [] };
  const started = Date.now();
  expect(await newsletter(service, 'GET', '/api/newsletter/feedback')).toBe(503);
  expect(await newsletter(service, 'PUT', '/api/newsletter/editions/2026-12-22', edition)).toBe(503);
  expect(await newsletter(service, 'POST', '/api/newsletter/archive', { title: 'Synthetic' })).toBe(503);
  expect(Date.now() - started).toBeLessThan(patience / 10);
  expect(await newsletter(service, 'GET', '/api/newsletter/feedback')).toBe(200);
  expect(await newsletter(service, 'POST', '/api/newsletter/archive', { title: 'Synthetic' })).toBe(200);
});

serviceTest('answers a copy that the notes application writes for more than a minute', async (context) => {
  neighbours(context);
  // 3.5 s are 84 s of the gateway's own time. Given up, the newsletter would send it again beside the first write.
  expectCall(context.binding('NEWSLETTER_ARCHIVE')).willOnce(delay(3500, reply({ outcome: 'created' })));
  const service = await context.start({ env, timeScale: 0.03 });
  expect(await newsletter(service, 'POST', '/api/newsletter/archive', { title: 'Synthetic' })).toBe(200);
});

serviceTest('serves the page without the switcher while Home is silent', async (context) => {
  neighbours(context);
  expectCall(context.binding('SHELL')).willRepeatedly(blackhole());
  const service = await context.start({ timeScale: 0.02 });
  const answer = await service.fetch('/', { signal: AbortSignal.timeout(2000) });
  expect(answer.status).toBe(200);
  expect(await answer.text()).toContain('<div id="root">');
});

loginFaults('https://todofy.example.com/api/v1/mailEvents', neighbours);
programsFaults(
  'TodofyUiApi',
  TodofyUiService,
  {
    read: (api) => api.listMailEvents({}),
    change: (api) =>
      api.recomputeReport({ name: 'latestReports', kind: ReportKind.SUMMARY, requestId: crypto.randomUUID() }),
  },
  (context) => {
    modelWell(context);
    neighbours(context);
  },
);
statusFaults('todofy', ['DB'], neighbours);
