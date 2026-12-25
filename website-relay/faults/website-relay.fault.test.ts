/**
 * The relay while GitHub or the website fails: the production bundle, asked as Home asks it and woken by its cron
 * trigger. A request GitHub may have taken is never sent again. Every answer is invented.
 */
import { Health } from '@ziyixi/proto/ops/v1/ops_pb';
import type * as sync from '@ziyixi/proto/website/sync/v1/sync_wire';
import {
  blackhole,
  expect,
  expectCall,
  garbage,
  onCall,
  reply,
  replyHttp,
  resetConnection,
  serviceTest,
  type Action,
  type RawReply,
  type RawRequest,
  type RunningService,
  type ServiceTestContext,
} from '@ziyixi/service-test';
import { status, statusFaults } from '@ziyixi/service-test/status';
import { check, githubAnswer, identity, requestId, run, type Evidence } from '../worker/test/evidence.ts';

const GITHUB = 'https://api.github.com';
const SITE = 'https://www.example.test';
/** The relay waits 8 s for GitHub, Home 10 s for the relay (dashboard/worker/src/ops-client.ts). */
const SILENT = { timeScale: 0.05 };
const HOME_WAITS_MS = 1000 + 9000 * SILENT.timeScale;
/** What a busy machine takes on top of the waiting. */
const SLACK_MS = 1000;

const json = (value: unknown): RawReply => ({
  headers: { 'content-type': 'application/json' },
  body: JSON.stringify(value),
});

/** GitHub with this evidence, and the website it was published to. */
function published({ mockHost }: ServiceTestContext, evidence: Evidence = {}) {
  const reads = mockHost(GITHUB, 'GET', '/repos/owner/site/*');
  onCall(reads).willByDefault(
    reply<RawRequest, RawReply>(({ path, query }) =>
      json(githubAnswer(`${path}?${new URLSearchParams(query).toString()}`, evidence)),
    ),
  );
  const site = mockHost(SITE, 'GET', '/build-info.json');
  onCall(site).willByDefault(reply<RawRequest, RawReply>(json(identity)));
  return { reads, site };
}

const dispatches = ({ mockHost }: ServiceTestContext) =>
  mockHost(GITHUB, 'POST', '/repos/owner/site/actions/workflows/website-release.yml/dispatches');

const website = { entrypoint: 'WebsiteSync' };
const ask = (service: RunningService, method: 'requestSync' | 'getSyncRequest') =>
  service.call(website, method, { request_id: requestId }) as Promise<sync.WebsiteSyncRequestResult>;

/** The answer, unless Home would have stopped waiting for it. */
function inTime<T>(answer: Promise<T>): Promise<T | 'late'> {
  const late = new Promise<'late'>((resolve) => setTimeout(resolve, HOME_WAITS_MS + SLACK_MS, 'late'));
  return Promise.race([answer, late]);
}

/** The relay with its limits shortened, once it has read what is published: its first call is slow, and not timed. */
async function startSilent(test: ServiceTestContext) {
  const hosts = published(test);
  const service = await test.start(SILENT);
  expect(await service.call(website, 'getSyncStatus', {})).toMatchObject({ last_publish: { run_id: '2' } });
  return { ...hosts, service };
}

/** The hourly looks from the day's check on, at 10:17, 11:17 and so forth. */
const lookAt = (service: RunningService, hour: number) =>
  service.cron('17 * * * *', new Date(Date.UTC(2026, 9, 5, hour, 17)));

serviceTest('asks for one release a day, with the fixed inputs', async (test) => {
  const day: { runs: unknown[]; checks?: unknown[] } = { runs: [run()] };
  published(test, day);
  const dispatch = dispatches(test);
  expectCall(dispatch).willOnce(reply<RawRequest, RawReply>(json({ workflow_run_id: 123 })));
  const service = await test.start();
  expect(await lookAt(service, 9)).toBe('ok');
  await service.logged(/"relay":"daily_sync","state":"done"/u);
  expect(await lookAt(service, 10)).toBe('ok');
  await service.logged(/"relay":"daily_sync","state":"accepted","run_id":"123","error_code":null/u);
  const times = { created_at: '2026-10-05T10:17:02Z', updated_at: '2026-10-05T10:20:00Z' };
  day.runs = [run(123, { ...times, status: 'in_progress', conclusion: null }), run()];
  expect(await lookAt(service, 11)).toBe('ok');
  await service.logged(/"relay":"daily_sync","state":"under_way"/u);
  day.runs = [run(123, times), run()];
  day.checks = [check(123, { checked_at: '2026-10-05T10:18:00Z' }), check()];
  expect(await lookAt(service, 12)).toBe('ok');
  await service.logged(/"relay":"daily_sync","state":"done"/u, 2);
  const { input } = await dispatch.called();
  expect(input.headers).toMatchObject({ authorization: 'Bearer synthetic-token' });
  expect(JSON.parse(Buffer.from(input.body).toString())).toMatchObject({
    ref: 'main',
    inputs: { operation: 'release', confirmation: 'release:www.example.test', trigger: 'cron' },
  });
});

const LOST: Readonly<Record<string, Action>> = {
  'never answers': blackhole(),
  'drops the connection': resetConnection(),
  'answers with a page': garbage(),
  fails: replyHttp(502),
};
for (const [how, action] of Object.entries(LOST)) {
  serviceTest(`asks once when GitHub ${how}, and finds the release later`, async (test) => {
    const { service } = await startSilent(test);
    expectCall(dispatches(test)).times(1).willOnce(action);
    expect(await inTime(ask(service, 'requestSync'))).toMatchObject({ state: 'unconfirmed' });
    expect(await ask(service, 'getSyncRequest')).toMatchObject({ state: 'accepted', run_id: '12' });
  });
}

serviceTest('asks anew an hour after a lost daily request, once GitHub shows no run of it', async (test) => {
  const { service } = await startSilent(test);
  expectCall(dispatches(test))
    .times(2)
    .willOnce(blackhole())
    .willOnce(reply<RawRequest, RawReply>(json({ workflow_run_id: 124 })));
  expect(await lookAt(service, 10)).toBe('ok');
  await service.logged(/"state":"unconfirmed","run_id":null,"error_code":"github_dispatch_unconfirmed"/u);
  expect(await lookAt(service, 11)).toBe('ok');
  await service.logged(/"state":"accepted","run_id":"124"/u);
});

serviceTest('asks for no daily check while GitHub cannot say whether there was one', async (test) => {
  const { reads, service } = await startSilent(test);
  expectCall(dispatches(test)).times(0);
  expectCall(reads).willRepeatedly(replyHttp(500));
  expect(await lookAt(service, 10)).toBe('ok');
  await service.logged(/"state":"unreadable","run_id":null,"error_code":"github_unavailable"/u);
});

serviceTest('looks for a request without sending it again while GitHub is silent', async (test) => {
  const { reads, service } = await startSilent(test);
  expectCall(dispatches(test)).times(0);
  expectCall(reads).willRepeatedly(blackhole());
  expect(await inTime(ask(service, 'getSyncRequest'))).toMatchObject({
    state: 'unconfirmed',
    error_code: 'github_unavailable',
  });
});

const UNREADABLE: Readonly<Record<string, Action>> = {
  'is silent': blackhole(),
  fails: replyHttp(500),
  'answers with a page': garbage(),
};
for (const [how, action] of Object.entries(UNREADABLE)) {
  serviceTest(`tells Home that it knows nothing while GitHub ${how}, which is no fault of its token`, async (test) => {
    const { reads, service } = await startSilent(test);
    expectCall(reads).willRepeatedly(action);
    const cause = how === 'answers with a page' ? 'github_response_invalid' : 'github_unavailable';
    expect(await inTime(status(service))).toMatchObject({
      health: Health.DOWN,
      signals: [{ code: 'website_sync_unobserved', metrics: { [`reason_${cause}`]: 1 } }],
    });
  });

  serviceTest(`still tells Home what GitHub's record says while the website ${how}`, async (test) => {
    const { site, service } = await startSilent(test);
    expectCall(site).willRepeatedly(action);
    // The evidence is of October, so the check is old as well.
    expect(await inTime(status(service))).toMatchObject({
      health: Health.DEGRADED,
      signals: [
        { code: 'website_sync_stale' },
        { code: 'website_sync_unobserved', metrics: { reason_website_observation_failed: 1 } },
      ],
    });
  });
}

serviceTest('names a refused token by a code of its own', async (test) => {
  const { reads, service } = await startSilent(test);
  expectCall(reads).willRepeatedly(replyHttp(401));
  expect(await inTime(status(service))).toMatchObject({
    health: Health.DOWN,
    signals: [{ code: 'website_sync_provider_unavailable', metrics: { reason_github_permission_denied: 1 } }],
  });
});

serviceTest('shows Home a failed release, and the last one that was published', async (test) => {
  published(test, {
    runs: [run(12, { conclusion: 'failure' })],
    states: { 12: { state: 'failure', description: 'SYNC_BUILD_FAILED' } },
  });
  const service = await test.start();
  expect((await status(service)).signals.map(({ code }) => code)).toContain('website_sync_failed');
  expect(await service.call(website, 'getSyncStatus', {})).toMatchObject({
    latest_attempt: { state: 'failed', error_code: 'sync_build_failed' },
    last_publish: { run_id: '2' },
  });
});

serviceTest('shows Home a blocked release when a content gate stops it', async (test) => {
  published(test, {
    runs: [run(12, { conclusion: 'failure' })],
    states: { 12: { state: 'failure', description: 'SYNC_GATE_BLOCKED' } },
  });
  const service = await test.start();
  expect((await status(service)).signals.map(({ code }) => code)).toContain('website_sync_blocked');
  expect(await service.call(website, 'getSyncStatus', {})).toMatchObject({
    latest_attempt: { state: 'blocked', error_code: 'sync_gate_blocked' },
  });
});

serviceTest('shows Home an unconfirmed release when GitHub has no matching receipt', async (test) => {
  published(test, {
    runs: [run(12, { conclusion: 'success' })],
    states: { 12: { state: 'pending', description: 'SYNC_DEPLOYING' } },
  });
  const service = await test.start();
  expect((await status(service)).signals.map(({ code }) => code)).toContain('website_sync_unconfirmed');
  expect(await service.call(website, 'getSyncStatus', {})).toMatchObject({
    latest_attempt: { state: 'unconfirmed', error_code: 'sync_receipt_missing' },
  });
});

serviceTest('has nothing for the public', async ({ start }) => {
  const service = await start();
  for (const path of ['/', '/api/status', '/sync']) {
    const answer = await service.fetch(path, { method: 'POST' });
    expect([answer.status, answer.headers.get('cache-control')]).toEqual([404, 'no-store']);
  }
});

statusFaults('notion-publish', [], (test) => {
  published(test);
});
