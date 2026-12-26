import { describe, expect, it, vi } from 'vitest';
import { lookDaily, nextCheck } from '../src/daily.ts';
import type { Env } from '../src/env.ts';
import { getSyncRequest, requestSync } from '../src/request.ts';
import { getSyncStatus, opsStatus } from '../src/status.ts';
import { check, githubAnswer, identity, release, requestId, run, type Evidence } from './evidence.ts';

const env: Env = {
  GITHUB_REPOSITORY: 'owner/site',
  RELEASE_WORKFLOW: 'website-release.yml',
  CANONICAL_HOST: 'www.example.test',
  GITHUB_DISPATCH_TOKEN: 'synthetic-token',
};
const now = new Date('2026-10-04T12:00:00.000Z');

/** The global fetch, answering with `answer`: a spy the tests read what was sent from. */
function answering(answer: (url: string) => Response | Promise<Response>) {
  const send = vi.fn<(url: string, init: RequestInit) => Promise<Response>>((url) => Promise.resolve(url).then(answer));
  vi.stubGlobal('fetch', send);
  return send;
}
/** GitHub and the website answer with this evidence. */
function observe(evidence: Evidence = {}, site?: Response) {
  return answering((url) => {
    if (url === 'https://www.example.test/build-info.json') return site ?? Response.json(identity);
    const answer = githubAnswer(url, evidence);
    if (answer === undefined) throw new Error('Unexpected fixture URL');
    return Response.json(answer);
  });
}
type Sent = ReturnType<typeof answering>;
const urls = (send: Sent): string[] => send.mock.calls.map(([url]) => url);
/** The one request sent. */
function only(send: Sent) {
  expect(send).toHaveBeenCalledTimes(1);
  const [url, init] = send.mock.calls[0] ?? ['', {}];
  return { url, init, body: init.body as string };
}
/** Deployment IDs whose status was read, in request order. */
const statusReads = (send: Sent): string[] =>
  urls(send).flatMap((url) => /\/deployments\/(\d+)\/statuses/.exec(url)?.slice(1) ?? []);

describe('actual sync evidence', () => {
  it('no-change advances only complete check, retaining the verified publish time', async () => {
    observe();
    const status = await getSyncStatus(env, now);
    expect(status.last_check?.checked_at).toBe('2026-10-04T10:18:00Z');
    expect(status.latest_attempt?.state).toBe('unchanged');
    expect(status.last_publish?.verified_at).toBe('2026-10-03T10:22:00Z');
    const ops = await opsStatus(env, now);
    expect(ops.health).toBe('ok');
    // ops-v1 carries the signals only; the evidence is WebsiteSync's, and the relay has no other mode.
    expect(ops.modes).toEqual({ maintenance: false });
    expect(ops).not.toHaveProperty('website_sync');
  });
  it('changed content in progress shows publishing without advancing last verified release', async () => {
    observe({
      runs: [run(12, { status: 'in_progress', conclusion: null })],
      checks: [check(12, { decision: 'changed' })],
      states: { 12: { state: 'in_progress', description: 'SYNC_DEPLOYING' } },
    });
    const status = await getSyncStatus(env, now);
    expect(status.active_run?.state).toBe('publishing');
    expect(status.last_check?.decision).toBe('deployment_required');
    expect(status.last_publish?.run_id).toBe('2');
  });
  it('a new queued run remains separate from the check that is already running', async () => {
    observe({
      runs: [
        run(13, { status: 'queued', conclusion: null, created_at: '2026-10-04T10:21:00Z' }),
        run(12, { status: 'in_progress', conclusion: null }),
      ],
    });
    const status = await getSyncStatus(env, now);
    expect(status.latest_attempt?.run_id).toBe('13');
    expect(status.active_run?.state).toBe('queued');
  });
  it('a completed green workflow without receipt is unconfirmed and does not invent a check', async () => {
    observe({ checks: [] });
    const status = await getSyncStatus(env, now);
    expect(status.latest_attempt?.state).toBe('unconfirmed');
    expect(status.last_check).toBeUndefined();
  });
  it('cancellation cannot reuse the previous attempt receipt', async () => {
    observe({ runs: [run(12, { run_attempt: 2, conclusion: 'cancelled' })] });
    const status = await getSyncStatus(env, now);
    expect(status.latest_attempt?.error_code).toBe('sync_cancelled');
    expect(status.last_check?.checked_at).toBe('2026-10-04T10:18:00Z');
  });
  it('failed build retains a completed check and old verified publication', async () => {
    observe({
      runs: [run(12, { conclusion: 'failure' })],
      checks: [check(12, { decision: 'changed' })],
      states: { 12: { state: 'failure', description: 'SYNC_BUILD_FAILED' } },
    });
    const status = await getSyncStatus(env, now);
    expect(status.latest_attempt?.error_code).toBe('sync_build_failed');
    expect(status.last_check).toBeDefined();
    expect(status.last_publish?.run_id).toBe('2');
  });
  it('rejects incomplete or contradictory check evidence', async () => {
    observe({ checks: [check(12, { decision: 'not_checked', identity: null })] });
    expect((await getSyncStatus(env, now)).error_code).toBe('github_response_invalid');
  });
  it('keeps provider failures observable instead of reusing an earlier success', async () => {
    answering(() => new Response(null, { status: 403 }));
    const status = await getSyncStatus(env, now);
    expect(status.error_code).toBe('github_permission_denied');
    expect(status.last_check).toBeUndefined();
  });
  it('reports website observation errors separately from GitHub availability', async () => {
    observe({}, new Response('invalid JSON'));
    expect((await getSyncStatus(env, now)).error_code).toBe('website_observation_failed');
  });
  it('flags a reachable website whose public identity differs from its verified release', async () => {
    observe({}, Response.json({ ...identity, contentHash: 'd'.repeat(64) }));
    expect((await getSyncStatus(env, now)).error_code).toBe('website_identity_mismatch');
  });
  it('sees no mismatch while a release is on its way: its build may be live before it is recorded', async () => {
    const changed = () => Response.json({ ...identity, contentHash: 'd'.repeat(64) });
    observe({ runs: [run(13, { status: 'in_progress', conclusion: null }), run()] }, changed());
    const status = await opsStatus(env, now);
    expect(status).toMatchObject({ health: 'ok', signals: [] });
    // A website that does not answer is one during a release too.
    observe(
      { runs: [run(13, { status: 'in_progress', conclusion: null }), run()] },
      new Response(null, { status: 503 }),
    );
    expect((await getSyncStatus(env, now)).error_code).toBe('website_observation_failed');
  });
  it("names the cause, and keeps the token's faults apart from those that pass by themselves", async () => {
    const wait = { status: 403, headers: { 'x-ratelimit-remaining': '0' } };
    const cases: [string, ResponseInit, string, string][] = [
      ['an unknown token', { status: 401 }, 'website_sync_provider_unavailable', 'github_permission_denied'],
      ['a token that may too little', { status: 403 }, 'website_sync_provider_unavailable', 'github_permission_denied'],
      ['a repository it cannot see', { status: 404 }, 'website_sync_provider_unavailable', 'github_permission_denied'],
      ['the hourly limit', wait, 'website_sync_unobserved', 'github_rate_limited'],
      [
        'a short pause',
        { status: 403, headers: { 'retry-after': '60' } },
        'website_sync_unobserved',
        'github_rate_limited',
      ],
      ['too many requests', { status: 429 }, 'website_sync_unobserved', 'github_rate_limited'],
      ['its own failure', { status: 502 }, 'website_sync_unobserved', 'github_unavailable'],
    ];
    for (const [name, answer, code, cause] of cases) {
      answering(() => new Response(null, answer));
      const status = await opsStatus(env, now);
      expect(status, name).toMatchObject({ health: 'down' });
      expect(status.signals, name).toMatchObject([{ code, metrics: { [`reason_${cause}`]: 1 } }]);
    }
    const send = answering(() => new Response(null, { status: 500 }));
    const { GITHUB_DISPATCH_TOKEN: _, ...bare } = env;
    expect(await opsStatus(bare, now)).toMatchObject({
      health: 'down',
      signals: [{ code: 'website_sync_provider_unavailable', metrics: { reason_not_configured: 1 } }],
    });
    expect(send).not.toHaveBeenCalled();
  });
  it("keeps GitHub's evidence when only the website was not seen to serve the last release", async () => {
    observe(
      {
        runs: [run(12, { conclusion: 'failure' })],
        states: { 12: { state: 'failure', description: 'SYNC_PUBLISH_FAILED' } },
      },
      Response.json({ ...identity, contentHash: 'd'.repeat(64) }),
    );
    const status = await opsStatus(env, now);
    expect(status.health).toBe('degraded');
    expect(status.signals).toMatchObject([
      { code: 'website_sync_failed', metrics: { run_id: 12 } },
      { code: 'website_sync_unobserved', metrics: { reason_website_identity_mismatch: 1 } },
    ]);
  });
  it('warns when the repository has no recorded check', async () => {
    observe({ runs: [], checks: [], releases: [] });
    const summary = await opsStatus(env, now);
    expect(summary.signals.map(({ code }) => code)).toContain('website_sync_stale');
  });
  it('warns after 26 hours and uses a stable incident time', async () => {
    observe({ checks: [check(12, { checked_at: '2026-10-02T10:18:00Z' })] });
    const status = await opsStatus(env, now);
    expect(status.signals.find((s) => s.code === 'website_sync_stale')?.since).toBe('2026-10-02T10:18:00Z');
  });
  it('returns next daily UTC time without a daylight-saving offset', () => {
    expect(nextCheck(now)).toBe('2026-10-05T10:17:00.000Z');
    expect(nextCheck(new Date('2026-11-02T08:00:00Z'))).toBe('2026-11-02T10:17:00.000Z');
  });
});
describe('subrequest budget', () => {
  it('a settled sync costs six subrequests and reads only ten runs', async () => {
    const send = observe();
    expect((await getSyncStatus(env, now)).latest_attempt?.state).toBe('unchanged');
    expect(send).toHaveBeenCalledTimes(6);
    for (const [address, init] of send.mock.calls) {
      expect(init.redirect).toBe('manual');
      const github = new URL(address).hostname === 'api.github.com';
      expect(new Headers(init.headers).has('authorization')).toBe(github);
    }
    expect(statusReads(send).sort()).toEqual(['12', '2']);
    const runs = urls(send).find((url) => url.includes('/runs?'));
    expect(runs).toContain('per_page=10');
  });
  it('reads receipt statuses only for the latest and active runs out of 25 receipts', async () => {
    const send = observe({
      runs: [run(40, { created_at: '2026-10-04T10:40:00Z' }), run(39, { status: 'in_progress', conclusion: null })],
      checks: Array.from({ length: 25 }, (_, index) => check(40 - index)),
    });
    const status = await getSyncStatus(env, now);
    expect(status.latest_attempt).toMatchObject({ run_id: '40', state: 'unchanged' });
    expect(status.active_run).toMatchObject({ run_id: '39', state: 'publishing' });
    expect(statusReads(send).sort()).toEqual(['2', '39', '40']);
  });
  it('reads one receipt status when the latest run is also the active run', async () => {
    const send = observe({
      runs: [run(12, { status: 'in_progress', conclusion: null })],
      states: { 12: { state: 'in_progress', description: 'SYNC_DEPLOYING' } },
    });
    expect((await getSyncStatus(env, now)).active_run?.state).toBe('publishing');
    expect(statusReads(send).filter((deployment) => deployment === '12')).toHaveLength(1);
  });
  it('still fails closed on an old malformed receipt whose status it never reads', async () => {
    const send = observe({
      checks: [check(12), check(11), check(10, { decision: 'changed', identity: null })],
    });
    expect((await getSyncStatus(env, now)).error_code).toBe('github_response_invalid');
    expect(statusReads(send).filter((deployment) => deployment !== '2')).toEqual([]);
  });
  it('rejects two receipts for the same run attempt', async () => {
    observe({ checks: [check(12), { ...check(12), id: 13 }] });
    expect((await getSyncStatus(env, now)).error_code).toBe('github_response_invalid');
  });
  it('stops reading release statuses at the newest verified release', async () => {
    const releaseFor = (id: number) => ({
      ...release,
      id,
      payload: {
        ...release.payload,
        workflowUrl: `https://github.com/owner/site/actions/runs/${id}`,
      },
    });
    const send = observe({
      releases: [releaseFor(5), releaseFor(4), releaseFor(3)],
      states: { 5: { state: 'failure', description: 'Live verification failed' } },
    });
    expect((await getSyncStatus(env, now)).last_publish?.run_id).toBe('4');
    expect(statusReads(send).filter((deployment) => deployment !== '12')).toEqual(['5', '4']);
  });
  it('retains last verified release across inactive-after-success without adopting inactive time, while ignoring inactive-only, failure, and in_progress', async () => {
    observe({
      states: {
        2: [
          { state: 'inactive', description: '', created_at: '2026-10-04T11:00:00Z' },
          {
            state: 'success',
            description: 'Deployed and verified',
            created_at: '2026-10-03T10:22:00Z',
          },
        ],
      },
    });
    const status = await getSyncStatus(env, now);
    expect(status.last_publish).toMatchObject({ run_id: '2', verified_at: '2026-10-03T10:22:00Z' });
    for (const bad of [
      [{ state: 'inactive', created_at: '2026-10-04T11:00:00Z' }],
      [
        { state: 'failure', created_at: '2026-10-03T10:23:00Z' },
        { state: 'success', created_at: '2026-10-03T10:22:00Z' },
      ],
      [{ state: 'in_progress', created_at: '2026-10-03T10:21:00Z' }],
    ]) {
      observe({ states: { 2: bad } });
      expect((await getSyncStatus(env, now)).last_publish).toBeUndefined();
    }
  });
  it('a request lookup keeps the larger run page so older request IDs stay findable', async () => {
    const send = observe();
    await getSyncRequest(env, { request_id: requestId });
    expect(only(send).url).toContain('per_page=50');
  });
});
describe('the daily decision', () => {
  it('sends nothing when the receipt listing fails', async () => {
    const send = answering((url) =>
      url.includes('/runs?') ? Response.json({ workflow_runs: [] }) : new Response(null, { status: 503 }),
    );
    expect(await lookDaily(env, now.getTime())).toMatchObject({
      state: 'unreadable',
      error_code: 'github_unavailable',
    });
    expect(urls(send).some((url) => url.endsWith('/dispatches'))).toBe(false);
  });

  it('makes no fourth attempt after three failed runs', async () => {
    const send = observe({ runs: [1, 2, 3].map((id) => run(id, { conclusion: 'failure' })), checks: [] });
    expect(await lookDaily(env, now.getTime())).toMatchObject({ state: 'given_up', run_id: null });
    expect(urls(send).some((url) => url.endsWith('/dispatches'))).toBe(false);
  });
});

describe('manual sync dispatch', () => {
  it('binds acceptance to the actual GitHub run and always creates a fresh request', async () => {
    const send = answering(() => Response.json({ workflow_run_id: 123 }));
    const result = await requestSync(env, { request_id: requestId });
    expect(result).toMatchObject({
      state: 'accepted',
      run_id: '123',
      run_url: 'https://github.com/owner/site/actions/runs/123',
    });
    expect(JSON.parse(only(send).body)).toMatchObject({
      inputs: {
        operation: 'release',
        trigger: 'manual',
        request_id: requestId,
        force_build: false,
        allow_empty: false,
      },
    });
  });
  it.each([204, 500, 408])('does not invent a run or retry after HTTP %s', async (code) => {
    const send = answering(() => new Response(null, { status: code }));
    expect((await requestSync(env, { request_id: requestId })).state).toBe('unconfirmed');
    expect(send).toHaveBeenCalledTimes(1);
  });
  it('dispatches only the fixed release of the canonical host on main, with the token in its header only', async () => {
    const send = answering(() => Response.json({ workflow_run_id: 123 }));
    await requestSync(env, { request_id: requestId });
    const { url, init, body } = only(send);
    expect(url).toBe('https://api.github.com/repos/owner/site/actions/workflows/website-release.yml/dispatches');
    expect(init).toMatchObject({ method: 'POST', redirect: 'manual' });
    expect(new Headers(init.headers).get('Authorization')).toBe('Bearer synthetic-token');
    expect(JSON.parse(body)).toEqual({
      ref: 'main',
      inputs: {
        operation: 'release',
        confirmation: 'release:www.example.test',
        force_build: false,
        allow_empty: false,
        trigger: 'manual',
        request_id: requestId,
      },
    });
    expect(body).not.toContain('synthetic-token');
  });
  it.each([
    [401, {}, 'github_permission_denied'],
    [403, {}, 'github_permission_denied'],
    [403, { 'retry-after': '60' }, 'github_rate_limited'],
    [403, { 'x-ratelimit-remaining': '0' }, 'github_rate_limited'],
    [429, {}, 'github_rate_limited'],
    [404, {}, 'github_dispatch_failed'],
    [422, {}, 'github_dispatch_failed'],
  ])('reports a dispatch GitHub refused with HTTP %s %o as %s, sent once', async (code, headers, error) => {
    const send = answering(() => Response.json({ message: 'synthetic refusal' }, { status: code, headers }));
    const result = await requestSync(env, { request_id: requestId });
    expect(result).toEqual({ request_id: requestId, state: 'failed', error_code: error });
    expect(send).toHaveBeenCalledTimes(1);
  });
  it.each([
    ['a network failure', () => Promise.reject(new TypeError('synthetic network failure'))],
    ['a timeout', () => Promise.reject(new DOMException('synthetic timeout', 'TimeoutError'))],
    ['an acceptance without a run ID', () => Response.json({})],
    ['an invalid run ID', () => Response.json({ workflow_run_id: -1 })],
    ['a run ID that is not a number', () => Response.json({ workflow_run_id: '123' })],
    ['an unreadable acceptance', () => new Response('{', { status: 200 })],
  ])(
    'keeps a dispatch unconfirmed after %s and never sends it again',
    async (_, answer: () => Response | Promise<Response>) => {
      const send = answering(answer);
      const result = await requestSync(env, { request_id: requestId });
      expect(result).toEqual({
        request_id: requestId,
        state: 'unconfirmed',
        error_code: 'github_dispatch_unconfirmed',
      });
      expect(send).toHaveBeenCalledTimes(1);
    },
  );
  it('without its dispatch token sends nothing and claims no run', async () => {
    const send = answering(() => new Response());
    const unconfigured = { ...env, GITHUB_DISPATCH_TOKEN: '' };
    expect(await requestSync(unconfigured, { request_id: requestId })).toEqual({
      request_id: requestId,
      state: 'failed',
      error_code: 'not_configured',
    });
    expect(await getSyncRequest(unconfigured, { request_id: requestId })).toEqual({
      request_id: requestId,
      state: 'unconfirmed',
      error_code: 'not_configured',
    });
    expect(send).not.toHaveBeenCalled();
  });
  it('keeps a request unconfirmed when GitHub cannot list runs, and never dispatches while looking', async () => {
    for (const answer of [
      new Response(null, { status: 502 }),
      new Response(null, { status: 403 }),
      Response.json({ runs: [] }),
    ]) {
      const send = answering(() => answer);
      expect(await getSyncRequest(env, { request_id: requestId })).toEqual({
        request_id: requestId,
        state: 'unconfirmed',
        error_code: 'github_unavailable',
      });
      expect(only(send).url).not.toContain('/dispatches');
    }
  });
  it('resolves a lost acceptance response by exact request identity without dispatching', async () => {
    const send = observe({ releases: [], checks: [] });
    const result = await getSyncRequest(env, { request_id: requestId });
    expect(result.run_id).toBe('12');
    expect(urls(send).filter((url) => url.includes('/dispatches'))).toEqual([]);
  });
  it("does not associate another request's task with this request", async () => {
    const other = '22222222-2222-4222-8222-222222222222';
    const send = observe({
      runs: [
        run(14, { head_branch: 'preview' }),
        run(13, { display_title: `Website release (manual) [${other}]` }),
        run(12, { display_title: 'Website release (cron)' }),
      ],
    });
    expect((await getSyncRequest(env, { request_id: requestId })).state).toBe('unconfirmed');
    expect(only(send).url).toContain('/runs?');
  });
  it('refuses invalid request input before any external call', async () => {
    const send = answering(() => new Response());
    await expect(requestSync(env, { request_id: requestId, workflow: 'other' })).rejects.toThrow('invalid_input');
    expect(send).not.toHaveBeenCalled();
  });
});
