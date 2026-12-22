/** The Newsletter while the model, the mail service, Todofy, the news sources or the engine itself hangs or dies. */
import { createSign, generateKeyPairSync } from 'node:crypto';
import { ModelService } from '@ziyixi/proto/modelrouter/inference/v1/inference_pb';
import {
  act,
  blackhole,
  crash,
  delay,
  expect,
  expectCall,
  onCall,
  reply,
  replyError,
  serviceTest,
  succeeded,
  waitFor,
  type MockMethod,
  type RawReply,
  type RawRequest,
  type RunningService,
  type ServiceTestContext,
} from '@ziyixi/service-test';
import { fakeTraces, workOf } from '@ziyixi/service-test/traces';

const MODEL = 'gpt-6.2-sol';
const STORY = 'https://news.example.com/council-budget';
const ISSUER = 'https://synthetic.cloudflareaccess.com';
const { publicKey, privateKey } = generateKeyPairSync('rsa', { modulusLength: 2048 });

const encoded = (value: unknown): string => Buffer.from(JSON.stringify(value)).toString('base64url');

/** What Access adds to the owner's request for the console. */
function assertion(): string {
  const now = Math.floor(Date.now() / 1000);
  const claims = { iss: ISSUER, aud: ['c'.repeat(64)], iat: now, exp: now + 3600, type: 'app' };
  const signed = `${encoded({ alg: 'RS256', kid: 'synthetic' })}.${encoded({ ...claims, sub: 'owner', email: 'owner@example.com' })}`;
  return `${signed}.${createSign('RSA-SHA256').update(signed).sign(privateKey, 'base64url')}`;
}

const json = (value: unknown) =>
  reply<unknown, RawReply>({ headers: { 'content-type': 'application/json' }, body: JSON.stringify(value) });

/** What each editorial job answers, by the field its schema asks for first. */
const JOBS: Readonly<Record<string, (prompt: Record<string, unknown>) => unknown>> = {
  candidates: ({ issue_date }) => ({
    candidates: [
      {
        title: 'Synthetic council passes its budget',
        url: STORY,
        doi: '',
        version: '',
        event_key: 'synthetic-budget',
        published_at: issue_date,
        summary: 'A synthetic council passed its budget after a public vote.',
        why_now: 'The vote took place today and settles the open question.',
        access_scope: 'full_text',
        authors: '',
        affiliations: '',
        venue: '',
        publication_status: '',
        contribution: '',
        source_basis: '',
        evidence_urls: [],
        editorial_kind: 'news',
        change_basis: 'The council voted today.',
      },
    ],
    note: 'Synthetic discovery',
  }),
  research_tasks: ({ candidates_untrusted }) => ({
    research_tasks: [
      {
        id: 'research-1',
        candidate_ids: [(candidates_untrusted as { id: string }[])[0]?.id],
        question: 'What did the council decide?',
        why: 'It changes the budget.',
        priority: 1,
        evidence_context: 'The vote is reported by one source.',
        source_urls: [STORY],
        editorial_kind: 'news',
      },
    ],
    note: 'Synthetic selection',
  }),
  content: ({ story_id }) => ({
    content: {
      story_id,
      title: '虚构议会通过预算',
      kind: 'world',
      paragraphs: [{ text: '虚构议会当天表决通过了预算。', citations: ['supplement-1/source'] }],
      limitations: '',
      recommended_reading: null,
      chart: null,
    },
    signal: null,
    supplemental_packets: [
      {
        id: 'supplement-1',
        content: {
          title: 'Synthetic report',
          body: 'The synthetic council passed its budget.',
          tags: [],
          sources: [
            {
              id: 'source',
              title: 'Synthetic council passes its budget',
              url: STORY,
              excerpt: 'The council passed its budget.',
              access_scope: 'full_text',
              published_at: '',
            },
          ],
        },
      },
    ],
  }),
  prior_withdrawal: () => ({
    prior_withdrawal: null,
    assessments: ['body', 'reading', 'chart', 'signal'].map((component) => ({
      component,
      status: component === 'body' ? 'approved' : 'not_present',
      findings: [],
    })),
    issues: [],
  }),
};

/** A Router whose model finds one story, picks it, writes it and passes it; a test changes what it does. */
function router({ mock }: ServiceTestContext) {
  const service = mock('model_router', ModelService);
  const jobs = new Map<string, string>();
  onCall(service.listModels).willByDefault(reply({ models: [{ id: MODEL, kind: 'text', configured: true }] }));
  onCall(service.createConversation).willByDefault(
    reply(({ name, outputSchemaJson }) => {
      const { properties } = JSON.parse(outputSchemaJson) as { properties: Record<string, unknown> };
      jobs.set(name, Object.keys(JOBS).find((field) => field in properties) ?? '');
      return {};
    }),
  );
  onCall(service.generate).willByDefault(
    reply(({ conversation, input }) => ({
      name: conversation,
      model: MODEL,
      output: JSON.stringify(JOBS[jobs.get(conversation) ?? '']?.(JSON.parse(input) as Record<string, unknown>)),
      observations: { searched: true, openedUrls: [STORY] },
    })),
  );
  onCall(service.closeConversation).willByDefault(reply({}));
  return service;
}

/** Todofy with nothing to remind of, which takes every copy. */
function todofy({ mockRoute }: ServiceTestContext) {
  const route = (method: string, path: string) => mockRoute('todofy', method, path);
  const [health, feedback, report, context, headlines, archive] = [
    route('GET', '/health'),
    route('GET', '/api/newsletter/feedback'),
    route('GET', '/api/recommendation'),
    route('GET', '/api/newsletter/context'),
    route('PUT', '/api/newsletter/editions/*'),
    route('POST', '/api/newsletter/archive'),
  ];
  onCall(health).willByDefault(json({ service: 'todofy', status: 'healthy' }));
  onCall(feedback).willByDefault(json({ feedback: [] }));
  onCall(report).willByDefault(json({ task_count: 0, tasks: [] }));
  onCall(context).willByDefault(json({}));
  onCall(headlines).willByDefault(json({}));
  onCall(archive).willByDefault(json({ document_id: '20261222000000-abcdefg', outcome: 'created' }));
  return { health, feedback, report, context, headlines, archive };
}

/** Everything the engine reaches, all of it well. */
function world(context: ServiceTestContext) {
  const { mockHost, mockRoute } = context;
  const mail = mockHost('https://api.resend.com', 'POST', '/emails');
  const news = mockHost('https://news.example.com', 'GET', '/feed.xml');
  onCall(news).willByDefault(reply<unknown, RawReply>({ body: '<rss version="2.0"><channel></channel></rss>' }));
  const keys = mockHost(ISSUER, 'GET', '/cdn-cgi/access/certs');
  onCall(keys).willByDefault(
    json({ keys: [{ ...publicKey.export({ format: 'jwk' }), kid: 'synthetic', alg: 'RS256', use: 'sig' }] }),
  );
  return { router: router(context), todofy: todofy(context), mail, news, keys, traces: fakeTraces(mockRoute) };
}

/** The mail service takes one mail; a second one fails the test. */
const oneMail = (mail: MockMethod<RawRequest, RawReply>) => expectCall(mail).willOnce(json({ id: 'synthetic-mail' }));

/** One look of the daily job: it starts or resumes today's edition and sends it once it is ready. */
const look = (service: RunningService, ...args: string[]) =>
  service.run(['daily', ...(args.length === 0 ? ['--send'] : args), '--timeout', '60', '--poll-interval', '1']);

const get = async (service: RunningService, path: string, token: string) =>
  (await (await service.fetch(path, { headers: { authorization: `Bearer ${token}` } })).json()) as unknown;
const status = (service: RunningService) => get(service, '/internal/monitoring/status', 'synthetic-monitor-token-001');
/** The owner's console, on the listener of its own. */
const overview = (service: RunningService) =>
  service.fetch('/api/newsletter/v1/overview', {
    listener: 'console',
    headers: { 'cf-access-jwt-assertion': assertion() },
  });

/** Whoever needs no model gets an answer at once. */
async function answersEverybody(service: RunningService): Promise<void> {
  const at = performance.now();
  expect((await service.fetch('/healthz')).status).toBe(200);
  expect(await status(service)).toMatchObject({ worker_healthy: true });
  expect((await overview(service)).status).toBe(200);
  expect(performance.now() - at).toBeLessThan(3000);
}

serviceTest('makes one edition and mails it once, however often it is asked', async (context) => {
  const { mail, todofy: owner } = world(context);
  oneMail(mail);
  const service = await context.start();
  succeeded(await look(service));
  succeeded(await look(service));
  await service.restart();
  succeeded(await look(service));
  const sent = JSON.parse(Buffer.from(mail.calls[0]?.input.body ?? '').toString()) as { to: string[]; html: string };
  expect(sent.to).toEqual(['reader@example.com']);
  expect(sent.html).toContain('虚构议会通过预算');
  expect(owner.headlines.calls).toHaveLength(1);
});

serviceTest('a model that thinks for ever keeps nobody else waiting', async (context) => {
  const { router: models } = world(context);
  onCall(models.generate).willByDefault(blackhole());
  const service = await context.start();
  const lost = look(service);
  await waitFor(
    () => {
      expect(models.generate.calls).toHaveLength(1);
    },
    { timeout: 20_000 },
  );
  await answersEverybody(service);
  await service.kill();
  await lost;
});

serviceTest('while the Router is silent it starts, shows the console and sends what is ready', async (context) => {
  const { router: models, mail } = world(context);
  oneMail(mail);
  const service = await context.start();
  succeeded(await look(service, '--wait'));
  expect(mail.calls).toHaveLength(0);
  for (const method of [models.listModels, models.createConversation, models.generate, models.closeConversation])
    onCall(method as MockMethod<unknown, unknown>).willByDefault(blackhole());
  await service.restart({ timeScale: 0.1 });
  await answersEverybody(service);
  succeeded(await look(service));
});

serviceTest('killed in the middle of a model turn, it closes that turn and makes the edition once', async (context) => {
  const { router: models, mail } = world(context);
  oneMail(mail);
  expectCall(models.generate).willOnce(crash());
  const service = await context.start();
  const interrupted = look(service);
  await service.crashed();
  await interrupted;
  const lost = models.createConversation.calls[0]?.input.name;
  // The Router went away with it, and closes the turn when it is asked again.
  expectCall(models.closeConversation).willOnce(replyError('UNAVAILABLE'));
  await service.restart({ timeScale: 0.1 });
  succeeded(await look(service));
  await waitFor(
    () => {
      expect(models.closeConversation.calls.filter(({ input }) => input.name === lost)).toHaveLength(2);
    },
    { timeout: 20_000 },
  );
});

serviceTest('a model service that is being replaced is waited for', async (context) => {
  const { router: models, mail } = world(context);
  oneMail(mail);
  expectCall(models.createConversation)
    .willOnce(replyError('UNAVAILABLE'))
    .willOnce(replyError('DEADLINE_EXCEEDED'))
    .willOnce(replyError('UNAVAILABLE'));
  const service = await context.start({ timeScale: 0.1 });
  succeeded(await look(service));
});

serviceTest('a day whose model work failed gets its edition at a later look', async (context) => {
  const { router: models, mail } = world(context);
  oneMail(mail);
  onCall(models.generate).willByDefault(reply({ error: { code: 14, reason: 'MODEL_UNAVAILABLE' } }));
  const service = await context.start({ timeScale: 0.1 });
  expect((await look(service)).code).not.toBe(0);
  router(context);
  succeeded(await look(service));
});

serviceTest('a mail service that never answers gets the edition once and no more', async (context) => {
  const { mail } = world(context);
  expectCall(mail).willOnce(blackhole());
  const service = await context.start({ timeScale: 0.1 });
  for (const again of [false, true, true]) {
    if (again) await service.restart();
    expect(await look(service)).toMatchObject({ code: 1, output: expect.stringContaining('unknown') });
  }
  await answersEverybody(service);
});

serviceTest('killed while the mail is under way, it does not send it again', async (context) => {
  const { mail } = world(context);
  expectCall(mail).willOnce(crash({ after: json({ id: 'synthetic-mail' }) }));
  const service = await context.start();
  const interrupted = look(service);
  await service.crashed();
  await interrupted;
  await service.restart();
  expect(await look(service)).toMatchObject({ code: 1, output: expect.stringContaining('unknown') });
});

serviceTest('without Todofy the edition leaves, without its reminders', async (context) => {
  const { mail, todofy: owner } = world(context);
  oneMail(mail);
  for (const route of Object.values(owner)) onCall(route).willByDefault(blackhole());
  const service = await context.start({ timeScale: 0.1 });
  succeeded(await look(service));
  await answersEverybody(service);
});

serviceTest('without its news sources the edition leaves', async (context) => {
  const { mail, news } = world(context);
  oneMail(mail);
  onCall(news).willByDefault(blackhole());
  succeeded(await look(await context.start({ timeScale: 0.1 })));
  expect(news.calls).toHaveLength(1);
});

serviceTest('without Notion the edition leaves', async (context) => {
  const { mail } = world(context);
  oneMail(mail);
  for (const method of ['GET', 'POST', 'PATCH'])
    onCall(context.mockHost('https://api.notion.com', method, '/*')).willByDefault(blackhole());
  const env = { NEWSLETTER_NOTION: 'notion', NOTION_TOKEN: 'synthetic-notion-token-0001' };
  const service = await context.start({ timeScale: 0.1, env });
  succeeded(await look(service));
});

serviceTest('without the login keys the console says so, and the edition leaves', async (context) => {
  const { mail, keys } = world(context);
  oneMail(mail);
  onCall(keys).willByDefault(blackhole());
  const service = await context.start();
  const refused = Array.from({ length: 4 }, () => overview(service));
  succeeded(await look(service));
  for (const response of await Promise.all(refused)) expect(response.status).toBe(503);
});

serviceTest('the work of an edition is one trace: its steps, the edition and the mail', async (context) => {
  const { mail, traces } = world(context);
  oneMail(mail);
  const service = await context.start();
  succeeded(await look(service));
  await service.stop();

  const named = (name: string) => traces.spans.filter((span) => span.name === name);
  const parents = (name: string) =>
    new Set(named(name).map(({ parentSpanId }) => traces.spans.find(({ spanId }) => spanId === parentSpanId)?.name));
  expect(named('workflow.selection')).toHaveLength(1);
  expect(parents('call.model-router')).toContain('workflow.selection');
  expect(parents('call.resend')).toEqual(new Set(['edition.send']));
  expect(parents('edition.send')).toEqual(new Set(['POST.v1.editions.edition_id.send']));
  // What joins them: the run of the steps and the edition, and the edition of the mail.
  const work = (name: string) => workOf(named(name)[0]);
  expect(work('edition.prepare')).toEqual([...work('edition.send'), ...work('workflow.selection')]);
  expect(work('edition.prepare')).toHaveLength(2);
  expect(traces.bodies.join('')).not.toMatch(/budget|虚构|example\.com/);
});

serviceTest('a trace store that never answers costs neither the edition nor the stop', async (context) => {
  const { mail, traces } = world(context);
  oneMail(mail);
  onCall(traces.exports).willByDefault(blackhole());
  const service = await context.start();
  succeeded(await look(service));
  expect((await service.stop()).tookMs).toBeLessThan(10_000);
});

serviceTest('told to stop, it finishes the running step, and the edition arrives once', async (context) => {
  const { router: models, mail } = world(context);
  oneMail(mail);
  let finished = false;
  expectCall(models.generate).willOnce(
    act(() =>
      delay(
        3000,
        reply(() => ((finished = true), { error: { code: 14, reason: 'MODEL_UNAVAILABLE' } })),
      ),
    ),
  );
  const service = await context.start();
  const looking = look(service);
  await waitFor(
    () => {
      expect(models.generate.calls).toHaveLength(1);
    },
    { timeout: 20_000 },
  );
  // The Pod's preStop, then its SIGTERM.
  succeeded(await service.run(['admin', 'drain', 'stop', '--timeout', '60']));
  expect(finished).toBe(true);
  expect((await service.stop()).tookMs).toBeLessThan(10_000);
  await service.restart();
  await looking;
  succeeded(await look(service));
});
