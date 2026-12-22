import { describe, expect, it } from 'vitest';
import inventory from '../src/account-inventory.json';
import { DRIFT_CALLS_PER_TICK, DRIFT_MAX_ATTEMPTS, DRIFT_UTC_HOUR } from '../src/api-types.ts';
import { DRIFT_CATEGORIES, DRIFT_VIEW_FINDINGS_MAX } from '../src/idl.ts';
import {
  AUDIT_EVENTS_MAX,
  AUDIT_LOOKBACK_MAX_MS,
  CF_API_BASE,
  DESIRED,
  DRIFT_RUN_MAX_BYTES,
  NO_DRIFT,
  SCRIPT_STEP_CALLS,
  accountStepCalls,
  advanceRun,
  attemptsExhausted,
  auditPath,
  cfGet,
  awaitsComparison,
  compareDrift,
  comparesAgain,
  completedDoc,
  countFindings,
  DRIFT_CONTINUE_WITHIN_MS,
  driftContinues,
  driftPlan,
  driftView,
  failedDoc,
  fetchAccount,
  fetchScript,
  newDriftRun,
  outdated,
  parseAudit,
  parseSettings,
  runComplete,
  runTooLarge,
  storedDrift,
  storedRun,
  type DesiredState,
  type DriftDoc,
  type DriftRunDoc,
  type FetchLike,
  type LiveAccount,
  type LiveScript,
} from '../src/drift.ts';
import {
  CF_API,
  SENTINEL_VALUE,
  SYNTHETIC_ACCOUNT,
  auditEntry,
  fakeCloudflare,
  type LiveTweaks,
} from './drift-fixture.ts';

const TOKEN = 'synthetic-analytics-token-000000000000';
const DAY = '2026-09-30';
const AT = (hhmm: string): number => Date.parse(`${DAY}T${hhmm}:00Z`);

/** A small desired state with every category in use (synthetic names). */
const SMALL: DesiredState = {
  version: 1,
  zones: ['example.com'],
  workers: {
    alpha: {
      config: 'alpha/wrangler.toml',
      workers_dev: false,
      preview_urls: false,
      custom_domains: ['alpha.example.com'],
      routes: [],
      crons: ['*/30 * * * *'],
      bindings: [
        { name: 'DB', type: 'd1', source: 'config' },
        { name: 'OWNER', type: 'plain_text', source: 'deploy' },
        { name: 'OPTIONAL_ID', type: 'plain_text', source: 'deploy', optional: true },
        { name: 'KEY', type: 'secret_text', source: 'manual' },
      ],
      personal: ['OPTIONAL_ID', 'OWNER'],
    },
    beta: {
      config: 'beta/wrangler.toml',
      workers_dev: true,
      preview_urls: false,
      custom_domains: [],
      routes: [],
      crons: [],
      bindings: [],
      personal: [],
    },
  },
};

/** A fetcher on the fake API that records each call. */
function api(
  tweaks: LiveTweaks = {},
  desired: DesiredState = DESIRED,
): { fetcher: FetchLike; calls: { url: string; init: RequestInit }[] } {
  const calls: { url: string; init: RequestInit }[] = [];
  const fetcher: FetchLike = (url, init) => {
    calls.push({ url, init });
    return Promise.resolve(fakeCloudflare(url, tweaks, desired) ?? new Response('not found', { status: 404 }));
  };
  return { fetcher, calls };
}

/** Runs a whole check against the fake API, tick by tick; returns the documents and the calls per tick. */
async function fullCheck(tweaks: LiveTweaks = {}, desired: DesiredState = DESIRED, previous: DriftDoc = NO_DRIFT) {
  const { fetcher, calls } = api(tweaks, desired);
  let run: DriftRunDoc = newDriftRun(AT('02:00'), previous);
  const perTick: number[] = [];
  // The account step and then at least one Worker a tick, however many Workers there are.
  const most = Object.keys(desired.workers).length + 1;
  for (let tick = 0; tick < most && !runComplete(run); tick++) {
    const before = calls.length;
    const result = await advanceRun(run, TOKEN, SYNTHETIC_ACCOUNT, fetcher, desired);
    expect(result.error).toBeNull();
    perTick.push(calls.length - before);
    expect(result.calls).toBe(calls.length - before);
    run = result.run;
  }
  expect(runComplete(run)).toBe(true);
  const doc = completedDoc(previous, run, AT('02:30'), desired);
  return { doc, run, perTick, calls };
}

const LIVE_OK: LiveAccount = {
  scripts: ['alpha', 'beta'],
  domains: [{ hostname: 'alpha.example.com', service: 'alpha' }],
  routes: [],
  changes: [],
  zones_unchecked: 0,
  truncated: false,
};
const SCRIPT_OK: Record<string, LiveScript> = {
  alpha: {
    crons: ['*/30 * * * *'],
    bindings: [
      { name: 'DB', type: 'd1' },
      { name: 'KEY', type: 'secret_text' },
      { name: 'OWNER', type: 'secret_text' },
    ],
    workers_dev: false,
    preview_urls: false,
  },
  beta: { crons: [], bindings: [], workers_dev: true, preview_urls: false },
};

describe('the bundled desired state', () => {
  it('names every production Worker, and the fake API built from it shows no drift', async () => {
    // The generated inventory's Workers (registry.test.ts holds them to the registry's).
    expect(Object.keys(DESIRED.workers).sort()).toEqual([...inventory.workers].sort());
    expect(DESIRED.workers.home?.crons).toEqual(['*/30 * * * *']);
    const { doc, run, calls } = await fullCheck();
    expect(
      calls
        .filter(({ url }) => url.includes('/workers/scripts/storage/'))
        .map(({ url }) => url.slice(url.lastIndexOf('/') + 1))
        .sort(),
    ).toEqual(['schedules', 'settings', 'subdomain']);
    expect(run.scripts.storage?.bindings).toContainEqual({ name: 'STORAGE', type: 'durable_object_namespace' });
    expect(doc.findings).toEqual([]);
    expect(driftView(doc, true, AT('03:00')).status).toBe('ok');
  });

  it('holds names only: no address, id or value', () => {
    const text = JSON.stringify(DESIRED);
    expect(text).not.toContain('@');
    expect(text).not.toMatch(/[0-9a-f]{32}/);
  });
});

describe('comparison', () => {
  it('finds nothing when the live state matches', () => {
    expect(compareDrift(SMALL, LIVE_OK, SCRIPT_OK)).toEqual([]);
  });

  it('reports each category by name only, and an optional value may be absent', () => {
    const findings = compareDrift(
      SMALL,
      {
        scripts: ['alpha', 'gamma'],
        domains: [
          { hostname: 'other.example.com', service: 'alpha' },
          { hostname: 'gamma.example.com', service: 'gamma' },
        ],
        routes: [{ pattern: 'example.com/*', script: '(none)' }],
        changes: [],
        zones_unchecked: 0,
        truncated: false,
      },
      {
        alpha: {
          crons: ['0 * * * *'],
          bindings: [
            { name: 'DB', type: 'r2_bucket' },
            { name: 'OWNER', type: 'plain_text' },
            { name: 'STRAY', type: 'kv_namespace' },
          ],
          workers_dev: true,
          preview_urls: false,
        },
      },
    );
    expect(findings).toEqual([
      { category: 'scripts', script: 'beta', name: 'beta', kind: 'missing' },
      { category: 'scripts', script: 'gamma', name: 'gamma', kind: 'extra' },
      { category: 'custom_domains', script: 'alpha', name: 'alpha.example.com', kind: 'missing' },
      { category: 'custom_domains', script: 'alpha', name: 'other.example.com', kind: 'extra' },
      { category: 'custom_domains', script: 'gamma', name: 'gamma.example.com', kind: 'extra' },
      { category: 'routes', script: '(none)', name: 'example.com/*', kind: 'extra' },
      { category: 'crons', script: 'alpha', name: '*/30 * * * *', kind: 'missing' },
      { category: 'crons', script: 'alpha', name: '0 * * * *', kind: 'extra' },
      { category: 'bindings', script: 'alpha', name: 'DB', kind: 'changed', expected: 'd1', actual: 'r2_bucket' },
      { category: 'bindings', script: 'alpha', name: 'KEY', kind: 'missing', expected: 'secret_text' },
      { category: 'bindings', script: 'alpha', name: 'STRAY', kind: 'extra', actual: 'kv_namespace' },
      {
        category: 'workers_dev',
        script: 'alpha',
        name: 'workers_dev',
        kind: 'changed',
        expected: 'false',
        actual: 'true',
      },
      {
        category: 'personal',
        script: 'alpha',
        name: 'OWNER',
        kind: 'changed',
        expected: 'secret_text',
        actual: 'plain_text',
      },
    ]);
    expect(countFindings(findings)).toEqual({
      scripts: 2,
      custom_domains: 3,
      routes: 1,
      crons: 2,
      bindings: 3,
      workers_dev: 1,
      personal: 1,
      account_changes: 0,
    });
  });

  it('wants every personal value as a deploy secret, so a live plain_text one is a bindings change', async () => {
    // Every wrapper writes its personal values with --secrets-file (Mail Hero's receive address, the owner
    // addresses), so no Worker lists a `personal` --var.
    expect(Object.values(DESIRED.workers).flatMap((worker) => worker.personal)).toEqual([]);
    const mailHero = new Map((DESIRED.workers['mail-hero']?.bindings ?? []).map((b) => [b.name, b]));
    for (const name of ['RECEIVE_ADDRESS', 'ACCESS_OWNER', 'ACCESS_OWNER_ALIASES']) {
      expect(mailHero.get(name)).toEqual({
        name,
        type: 'secret_text',
        source: 'deploy',
        ...(name === 'ACCESS_OWNER_ALIASES' ? { optional: true } : {}),
      });
    }
    // A personal value deployed as a plain var, and one not set.
    const { doc } = await fullCheck({
      bindings: { 'mail-hero': { RECEIVE_ADDRESS: 'plain_text', ACCESS_OWNER_ALIASES: null } },
    });
    expect(doc.findings).toEqual([
      {
        category: 'bindings',
        script: 'mail-hero',
        name: 'RECEIVE_ADDRESS',
        kind: 'changed',
        expected: 'secret_text',
        actual: 'plain_text',
      },
    ]);
    expect(driftView(doc, true, AT('03:00'))).toMatchObject({ status: 'drift', counts: { bindings: 1, personal: 0 } });
  });

  it('detects a toml change: a Custom Domain removed from the committed state is reported as extra', async () => {
    const changed: DesiredState = {
      ...DESIRED,
      workers: {
        ...DESIRED.workers,
        home: { ...(DESIRED.workers.home as NonNullable<typeof DESIRED.workers.home>), custom_domains: [] },
      },
    };
    const live = await fullCheck({}, DESIRED);
    const compared = compareDrift(changed, live.run.account as LiveAccount, live.run.scripts);
    expect(compared).toEqual([
      { category: 'custom_domains', script: 'home', name: 'home.ziyixi.science', kind: 'extra' },
    ]);
  });
});

describe('reading the API', () => {
  it('makes only GETs to fixed paths, with the token only in the authorization header', async () => {
    const { calls } = await fullCheck();
    expect(calls.length).toBe(accountStepCalls() + 3 * Object.keys(DESIRED.workers).length);
    for (const call of calls) {
      expect(call.url.startsWith(`${CF_API_BASE}/`)).toBe(true);
      expect(call.init.method).toBe('GET');
      expect(call.init.body).toBeUndefined();
      expect(call.init.redirect).toBe('manual');
      const headers = new Headers(call.init.headers);
      expect(headers.get('authorization')).toBe(`Bearer ${TOKEN}`);
      expect(call.url).not.toContain(TOKEN);
      expect([...headers].filter(([name]) => name !== 'authorization').some(([, value]) => value.includes(TOKEN))).toBe(
        false,
      );
    }
    const paths = new Set(
      calls.map((c) =>
        c.url
          .slice(CF_API.length)
          .replace(/\/scripts\/[a-z0-9_-]+\//, '/scripts/<s>/')
          .replace(/\?.*$/, '?<window>'),
      ),
    );
    expect([...paths].sort()).toEqual([
      `/accounts/${SYNTHETIC_ACCOUNT}/logs/audit?<window>`,
      `/accounts/${SYNTHETIC_ACCOUNT}/workers/domains`,
      `/accounts/${SYNTHETIC_ACCOUNT}/workers/scripts`,
      `/accounts/${SYNTHETIC_ACCOUNT}/workers/scripts/<s>/schedules`,
      `/accounts/${SYNTHETIC_ACCOUNT}/workers/scripts/<s>/settings`,
      `/accounts/${SYNTHETIC_ACCOUNT}/workers/scripts/<s>/subdomain`,
      `/zones/${'f'.repeat(32)}/workers/routes`,
    ]);
  });

  it('keeps binding names and types only, never a value', async () => {
    expect(
      parseSettings({
        bindings: [
          { name: 'X', type: 'plain_text', text: SENTINEL_VALUE },
          { name: 'J', type: 'json', json: { v: SENTINEL_VALUE } },
        ],
      }),
    ).toEqual([
      { name: 'J', type: 'json' },
      { name: 'X', type: 'plain_text' },
    ]);
    const { doc, run } = await fullCheck({ bindings: { 'mail-hero': { RECEIVE_ADDRESS: 'plain_text' } } });
    expect(JSON.stringify(run)).not.toContain(SENTINEL_VALUE);
    expect(JSON.stringify(doc)).not.toContain(SENTINEL_VALUE);
    expect(JSON.stringify(driftView(doc, true, AT('03:00')))).not.toContain(SENTINEL_VALUE);
    expect(JSON.stringify(run)).not.toMatch(/[0-9a-f]{32}/);
  });

  it('turns failures into codes, never remote text', async () => {
    const answer =
      (response: Response | Error): FetchLike =>
      () =>
        response instanceof Error ? Promise.reject(response) : Promise.resolve(response);
    expect(await cfGet(TOKEN, '/x', answer(new Response('denied: secret detail', { status: 403 })))).toEqual({
      ok: false,
      code: 'http_403',
      http_status: 403,
    });
    expect(
      await cfGet(TOKEN, '/x', answer(Response.json({ success: false, errors: [{ message: 'detail' }] }))),
    ).toEqual({ ok: false, code: 'api_error', http_status: 200 });
    expect(await cfGet(TOKEN, '/x', answer(new Response('not json')))).toEqual({
      ok: false,
      code: 'invalid_response',
      http_status: 200,
    });
    expect(await cfGet(TOKEN, '/x', answer(new Response('{}', { headers: { 'content-length': '2000000' } })))).toEqual({
      ok: false,
      code: 'invalid_response',
      http_status: 200,
    });
    expect(await cfGet(TOKEN, '/x', answer(new TypeError('network')))).toEqual({
      ok: false,
      code: 'network_error',
      http_status: null,
    });
    expect(await cfGet(TOKEN, '/x', answer(new DOMException('timed out', 'TimeoutError')))).toEqual({
      ok: false,
      code: 'timeout',
      http_status: null,
    });
    const denied = api({ fail: { path: /\/settings$/, status: 403 } });
    expect(await fetchScript(TOKEN, SYNTHETIC_ACCOUNT, 'home', denied.fetcher)).toEqual({
      ok: false,
      code: 'http_403',
      step: 'script',
      http_status: 403,
    });
    const noDomains = api({ fail: { path: /\/domains$/, status: 403 } });
    const window = { since: AT('00:00'), before: AT('02:00') };
    expect(await fetchAccount(TOKEN, SYNTHETIC_ACCOUNT, noDomains.fetcher, window)).toEqual({
      ok: false,
      code: 'http_403',
      step: 'account',
      http_status: 403,
    });
    expect(await fetchAccount(TOKEN, 'not-an-account', noDomains.fetcher, window)).toMatchObject({
      ok: false,
      code: 'bad_account',
    });
  });

  it('cannot check the routes of a zone no Custom Domain names, and says so', async () => {
    const { doc } = await fullCheck({
      dropDomains: Object.values(DESIRED.workers).flatMap((w) => [...w.custom_domains]),
    });
    expect(doc.zones_unchecked).toBe(1);
    expect(doc.counts.custom_domains).toBe(Object.values(DESIRED.workers).flatMap((w) => w.custom_domains).length);
  });
});

describe('a run across ticks', () => {
  it(`never makes more than DRIFT_CALLS_PER_TICK = ${String(DRIFT_CALLS_PER_TICK)} calls in one tick`, async () => {
    const { perTick } = await fullCheck();
    // The account step and the Workers that fit beside it, then full four-Worker batches and the rest.
    const batch = Math.floor(DRIFT_CALLS_PER_TICK / SCRIPT_STEP_CALLS) * SCRIPT_STEP_CALLS;
    expect(perTick[0]).toBe(
      accountStepCalls() +
        Math.floor((DRIFT_CALLS_PER_TICK - accountStepCalls()) / SCRIPT_STEP_CALLS) * SCRIPT_STEP_CALLS,
    );
    expect(perTick.slice(1, -1).every((calls) => calls === batch)).toBe(true);
    expect(perTick.reduce((sum, calls) => sum + calls, 0)).toBe(
      accountStepCalls() + Object.keys(DESIRED.workers).length * SCRIPT_STEP_CALLS,
    );
    expect(Math.max(...perTick)).toBeLessThanOrEqual(DRIFT_CALLS_PER_TICK);
    // The account step always leaves room for at least one Worker, so every tick makes progress.
    expect(accountStepCalls() + SCRIPT_STEP_CALLS).toBeLessThanOrEqual(DRIFT_CALLS_PER_TICK);
  });

  it('retries a failed step on the next tick, keeps what it read, and gives up after DRIFT_MAX_ATTEMPTS', async () => {
    // The first tick's Workers in name order (those that fit beside the account step): the first fails, the rest are kept.
    const fit = Math.floor((DRIFT_CALLS_PER_TICK - accountStepCalls()) / SCRIPT_STEP_CALLS);
    const [failing, ...kept] = Object.keys(DESIRED.workers).sort().slice(0, fit);
    const flaky = api({ fail: { path: new RegExp(`/${String(failing)}/settings$`), status: 500 } });
    let run = newDriftRun(AT('02:00'), NO_DRIFT);
    const first = await advanceRun(run, TOKEN, SYNTHETIC_ACCOUNT, flaky.fetcher);
    expect(first.error).toMatchObject({ code: 'http_500', step: 'script' });
    expect(first.run.account).not.toBeNull();
    expect(Object.keys(first.run.scripts).sort()).toEqual(kept);
    run = first.run;
    for (let attempt = 2; attempt <= DRIFT_MAX_ATTEMPTS; attempt++) {
      const next = await advanceRun(run, TOKEN, SYNTHETIC_ACCOUNT, flaky.fetcher);
      expect(next.calls).toBeLessThanOrEqual(DRIFT_CALLS_PER_TICK);
      run = next.run;
    }
    expect(attemptsExhausted(run)).toBe(true);
    const doc = failedDoc(NO_DRIFT, run, { code: 'http_500', step: 'script' }, AT('03:00'), true);
    expect(doc).toMatchObject({
      checked_at: null,
      last_run_day: DAY,
      running_day: null,
      consecutive_failed_days: 1,
      last_error: 'http_500',
    });
    expect(driftView(doc, true, AT('03:30')).status).toBe('failing');
  });

  it('plans one check per UTC day from DRIFT_UTC_HOUR, and records an unfinished earlier run as a failed day', () => {
    const hour = String(DRIFT_UTC_HOUR).padStart(2, '0');
    expect(driftPlan(AT('01:30'), null, NO_DRIFT, true)).toEqual({ kind: 'idle' });
    expect(driftPlan(AT(`${hour}:00`), null, NO_DRIFT, true)).toEqual({ kind: 'start' });
    expect(driftPlan(AT('12:00'), null, { ...NO_DRIFT, last_run_day: DAY }, true)).toEqual({ kind: 'idle' });
    expect(driftPlan(AT('12:00'), null, { ...NO_DRIFT, last_run_day: DAY }, true, true)).toEqual({ kind: 'start' });
    expect(driftPlan(AT('01:30'), null, NO_DRIFT, true, true)).toEqual({ kind: 'start' });
    expect(driftPlan(AT('12:00'), null, NO_DRIFT, false)).toEqual({ kind: 'idle' });
    const running = newDriftRun(AT(`${hour}:00`), NO_DRIFT);
    expect(driftPlan(AT(`${hour}:30`), running, NO_DRIFT, true)).toEqual({ kind: 'continue', run: running });
    expect(driftPlan(AT(`${hour}:30`), running, NO_DRIFT, true, true)).toEqual({ kind: 'continue', run: running });
    expect(driftPlan(AT(`${hour}:00`) + 86_400_000, running, NO_DRIFT, true)).toEqual({
      kind: 'abandon',
      run: running,
    });
    // Midnight does not end a run whose steps still follow each other.
    const late = newDriftRun(AT('23:59'), NO_DRIFT);
    expect(driftPlan(AT('00:01') + 86_400_000, late, NO_DRIFT, true)).toEqual({ kind: 'continue', run: late });
  });

  it('tells a result compared with an older desired state, until the next comparison ends or fails', () => {
    const run = { ...newDriftRun(AT('02:00'), NO_DRIFT, 'former'), account: LIVE_OK, pending: [] };
    const former = completedDoc(NO_DRIFT, run, AT('02:01'), SMALL);
    expect(former).toMatchObject({ desired_hash: 'former', compared_hash: 'former', continue_at: null });
    expect([outdated(former, 'former'), awaitsComparison(former, 'former')]).toEqual([false, false]);
    expect([outdated(former, 'released'), awaitsComparison(former, 'released')]).toEqual([true, true]);
    const failed = failedDoc(former, run, { code: 'http_500', step: 'account' }, AT('02:30'), false);
    expect([outdated(failed, 'released'), awaitsComparison(failed, 'released')]).toEqual([true, false]);
    // Before the first result there is nothing to wait for; an older release's document names its own desired state.
    expect(outdated(NO_DRIFT, 'released')).toBe(false);
    const { compared_hash: _none, ...older } = former;
    expect(storedDrift(older as DriftDoc).compared_hash).toBe('former');
    expect(driftView(former, true, AT('02:05'), SMALL, 'released').outdated).toBe(true);
    expect(driftView(former, true, AT('02:05'), SMALL, 'former')).not.toHaveProperty('outdated');
  });

  it('compares again while differences stand, but not on a day it gave up', () => {
    const counts = { ...NO_DRIFT.counts, bindings: 1 };
    expect(comparesAgain({ ...NO_DRIFT, counts })).toBe(true);
    expect(comparesAgain({ ...NO_DRIFT, counts, last_error: 'http_500' })).toBe(false);
    expect(comparesAgain({ ...NO_DRIFT, counts: { ...NO_DRIFT.counts, account_changes: 1 } })).toBe(false);
  });

  it('goes on in the Alarm only shortly after the step before', () => {
    const at = AT('02:00');
    const running = { ...NO_DRIFT, continue_at: at };
    expect(driftContinues(running, at + 1000)).toBe(at);
    expect(driftContinues(running, at + DRIFT_CONTINUE_WITHIN_MS + 1)).toBe(Infinity);
    expect([driftContinues(NO_DRIFT, at), driftContinues(null, at)]).toEqual([Infinity, Infinity]);
  });

  it('counts a day as failed at most once: a recheck given up or left unfinished adds no failed day', () => {
    const incomplete = { code: 'incomplete' as const, step: 'account' as const };
    const completed: DriftDoc = { ...NO_DRIFT, checked_at: AT('02:30'), audit_until: AT('02:00'), last_run_day: DAY };
    // A refresh rechecks the completed day late; the run is still open at midnight and the next day abandons it.
    const recheck = newDriftRun(AT('23:50'), completed);
    const nextDay = AT('00:30') + 86_400_000;
    expect(driftPlan(nextDay, recheck, completed, true)).toEqual({ kind: 'abandon', run: recheck });
    expect(failedDoc(completed, recheck, incomplete, nextDay, true)).toMatchObject({
      checked_at: AT('02:30'),
      last_run_day: DAY,
      running_day: null,
      consecutive_failed_days: 0,
    });
    // A day that already gave up is not counted again when its recheck gives up too.
    const gaveUp = failedDoc(
      NO_DRIFT,
      newDriftRun(AT('02:00'), NO_DRIFT),
      { code: 'http_500', step: 'script' },
      AT('03:00'),
      true,
    );
    expect(gaveUp.consecutive_failed_days).toBe(1);
    expect(
      failedDoc(gaveUp, newDriftRun(AT('12:00'), gaveUp), { code: 'http_500', step: 'script' }, AT('12:30'), true)
        .consecutive_failed_days,
    ).toBe(1);
    // The first check of a new day that never finishes still counts.
    const firstNextDay = newDriftRun(AT('02:00') + 86_400_000, completed);
    expect(
      failedDoc(completed, firstNextDay, incomplete, AT('00:30') + 2 * 86_400_000, true).consecutive_failed_days,
    ).toBe(1);
  });
});

describe('changes made outside CI (the audit log)', () => {
  it('asks for the writes of one window not made with an API token', () => {
    const query = new URL(`${CF_API_BASE}${auditPath(SYNTHETIC_ACCOUNT, AT('00:00'), AT('02:00'))}`).searchParams;
    expect(query.get('since')).toBe(`${DAY}T00:00:00.000Z`);
    expect(query.get('before')).toBe(`${DAY}T02:00:00.000Z`);
    expect(query.get('limit')).toBe(String(AUDIT_EVENTS_MAX));
    expect(query.getAll('action_type')).toEqual(['create', 'update', 'delete']);
    expect(query.getAll('actor_context')).not.toContain('api_token');
    expect(query.getAll('actor_context')).toContain('dash');
  });

  it('counts them by way in, resource and action, drops read queries, and keeps no actor or id', () => {
    const entries = [
      { context: 'dash', action: 'delete', product: 'dns_records' },
      { context: 'dash', action: 'delete', product: 'dns_records' },
      { context: 'dash', action: 'create', product: 'tokens' },
      { context: 'oauth', action: 'update', product: 'workers', type: 'scripts' },
      { context: 'dash', action: 'create', product: 'analytics', type: 'query.summary' },
      { context: 'dash', action: 'create', product: 'workers', type: 'observability.telemetry.query' },
      { context: 'dash', action: 'create', product: 'workers', type: 'durable_objects.namespaces.query' },
      { context: 'api', action: 'update', product: 'user' },
      { context: 'api_token', action: 'update', product: 'workers', type: 'scripts' },
      { context: 'dash', action: 'view', product: 'tokens' },
      { context: 'dash', action: 'update', product: 'Weird Name!' },
    ].map((entry, i) => auditEntry(entry, i));
    const parsed = parseAudit(entries);
    expect(parsed).toEqual({
      changes: [
        { via: 'api', resource: 'user', action: 'update', count: 1 },
        { via: 'dash', resource: '(other)', action: 'update', count: 1 },
        { via: 'dash', resource: 'dns_records', action: 'delete', count: 2 },
        { via: 'dash', resource: 'tokens', action: 'create', count: 1 },
        { via: 'oauth', resource: 'workers.scripts', action: 'update', count: 1 },
      ],
      truncated: false,
    });
    expect(JSON.stringify(parsed)).not.toContain(SENTINEL_VALUE);
    expect(
      parseAudit(
        Array.from({ length: AUDIT_EVENTS_MAX }, (_, i) =>
          auditEntry({ context: 'dash', action: 'update', product: 'dns_records' }, i),
        ),
      )?.truncated,
    ).toBe(true);
    expect(parseAudit({ not: 'a list' })).toBeNull();
    expect(parseAudit([{ actor: {} }])).toBeNull();
  });

  it('reports them once, as one finding per way in and resource, and the next check starts where this one ended', async () => {
    const audit = [
      { context: 'dash', action: 'delete', product: 'workers', type: 'scripts' },
      { context: 'dash', action: 'update', product: 'workers', type: 'scripts' },
      { context: 'oauth', action: 'update', product: 'workers', type: 'scripts' },
    ];
    const { doc, run } = await fullCheck({ audit });
    expect(run.audit_since).toBe(AT('02:00') - 86_400_000);
    expect(doc.findings).toEqual([
      {
        category: 'account_changes',
        script: 'dash',
        name: 'workers.scripts',
        kind: 'extra',
        actual: 'delete 1, update 1',
      },
      { category: 'account_changes', script: 'oauth', name: 'workers.scripts', kind: 'extra', actual: 'update 1' },
    ]);
    expect(doc).toMatchObject({ audit_until: AT('02:00'), audit_unchecked: false });
    expect(driftView(doc, true, AT('03:00')).status).toBe('ok');
    expect(JSON.stringify(doc)).not.toContain(SENTINEL_VALUE);
    expect(newDriftRun(AT('02:00') + 86_400_000, doc).audit_since).toBe(AT('02:00'));
  });

  it('reads at least the last day, so a refresh or recheck soon after a check keeps showing the writes of that day', () => {
    const checked: DriftDoc = { ...NO_DRIFT, checked_at: AT('02:30'), audit_until: AT('02:00'), last_run_day: DAY };
    expect(newDriftRun(AT('12:00'), checked).audit_since).toBe(AT('12:00') - 86_400_000);
    expect(newDriftRun(AT('02:00'), NO_DRIFT).audit_since).toBe(AT('02:00') - 86_400_000);
    // A window that ended more than a day ago still starts where it ended.
    expect(newDriftRun(AT('02:00') + 2 * 86_400_000, checked).audit_since).toBe(AT('02:00'));
  });

  it('reads at most a week back, however long ago the last check was', () => {
    const old: DriftDoc = { ...NO_DRIFT, audit_until: AT('02:00') - 30 * 86_400_000 };
    expect(newDriftRun(AT('02:00'), old).audit_since).toBe(AT('02:00') - AUDIT_LOOKBACK_MAX_MS);
  });

  it('a token without Account Settings Read leaves the changes unchecked and the window open; the rest of the check goes on', async () => {
    const previous: DriftDoc = { ...NO_DRIFT, audit_until: AT('02:00') - 2 * 86_400_000 };
    const { doc } = await fullCheck(
      {
        fail: { path: /\/logs\/audit/, status: 403 },
        audit: [{ context: 'dash', action: 'delete', product: 'tokens' }],
      },
      DESIRED,
      previous,
    );
    expect(doc).toMatchObject({ audit_unchecked: true, audit_until: previous.audit_until, checked_at: AT('02:30') });
    expect(doc.counts.account_changes).toBe(0);
    expect(driftView(doc, true, AT('03:00'))).toMatchObject({ status: 'ok', audit_unchecked: true });
  });

  it('any other audit log failure fails the account step, to be retried', async () => {
    const broken = api({ fail: { path: /\/logs\/audit/, status: 500 } });
    const result = await advanceRun(newDriftRun(AT('02:00'), NO_DRIFT), TOKEN, SYNTHETIC_ACCOUNT, broken.fetcher);
    expect(result.error).toMatchObject({ code: 'http_500', step: 'account' });
    expect(result.run.account).toBeNull();
  });

  it('reads documents an older version stored', () => {
    // As JSON, without the fields this version added.
    const older = JSON.parse(
      JSON.stringify({ ...NO_DRIFT, checked_at: AT('02:30') }).replace(
        /,"(audit_until|audit_unchecked|account_changes)":[^,}]+/g,
        '',
      ),
    ) as DriftDoc;
    expect(older).not.toHaveProperty('audit_until');
    const doc = storedDrift(older);
    expect(doc).toMatchObject({ audit_until: null, audit_unchecked: false, checked_at: AT('02:30') });
    expect(doc.counts.account_changes).toBe(0);
    expect(storedDrift(null)).toBe(NO_DRIFT);
    const olderRun = JSON.parse(
      JSON.stringify(newDriftRun(AT('02:00'), NO_DRIFT)).replace(/,"audit_since":\d+/, ''),
    ) as DriftRunDoc;
    expect(olderRun).not.toHaveProperty('audit_since');
    expect(storedRun(olderRun)?.audit_since).toBe(AT('02:00') - 86_400_000);
    expect(storedRun(null)).toBeNull();
  });

  it('filters old query findings on read, counting finding groups rather than their action totals', () => {
    const findings = [
      {
        category: 'bindings' as const,
        script: 'alpha',
        name: 'KEY',
        kind: 'missing' as const,
        expected: 'secret_text',
      },
      { category: 'account_changes' as const, script: 'api', name: 'user', kind: 'extra' as const, actual: 'update 1' },
      {
        category: 'account_changes' as const,
        script: 'dash',
        name: 'tokens',
        kind: 'extra' as const,
        actual: 'create 1, delete 1',
      },
      {
        category: 'account_changes' as const,
        script: 'dash',
        name: 'workers.durable_objects.namespaces.query',
        kind: 'extra' as const,
        actual: 'create 21',
      },
    ];
    const legacy: DriftDoc = { ...NO_DRIFT, checked_at: AT('02:30'), counts: countFindings(findings), findings };
    const doc = storedDrift(legacy);
    expect(doc.findings).toEqual(findings.slice(0, 3));
    expect(doc.counts).toEqual({ ...legacy.counts, account_changes: 2 });
    expect(driftView(doc, true, AT('03:00')).status).toBe('drift');
    expect(legacy.findings).toEqual(findings);
    expect(legacy.counts.account_changes).toBe(3);

    // Counts also include groups beyond the stored finding limit; do not discard those.
    const truncated = storedDrift({ ...legacy, counts: { ...legacy.counts, account_changes: 8 } });
    expect(truncated.counts.account_changes).toBe(7);
    expect(driftView(truncated, true, AT('03:00')).findings_omitted).toBe(5);
    const auditOnly = storedDrift({
      ...legacy,
      counts: { ...legacy.counts, bindings: 0 },
      findings: findings.slice(1),
    });
    expect(driftView(auditOnly, true, AT('03:00'))).toMatchObject({
      status: 'ok',
      counts: { account_changes: 2 },
      findings_omitted: 0,
    });
  });
});

describe('storage bound', () => {
  it('keeps a run of this account far under the state row limit, and flags one that would not fit', async () => {
    const { run } = await fullCheck();
    expect(new TextEncoder().encode(JSON.stringify(run)).byteLength).toBeLessThan(DRIFT_RUN_MAX_BYTES / 3);
    expect(runTooLarge(run)).toBe(false);
    const huge = Array.from({ length: 100 }, (_, i) => ({
      name: `A_VERY_LONG_SYNTHETIC_BINDING_NAME_NUMBER_${String(i).padStart(4, '0')}_XXXXXXXXXXXXXXX`,
      type: 'durable_object_namespace',
    }));
    const scripts = Object.fromEntries(
      Array.from({ length: 7 }, (_, i) => [
        `w${String(i)}`,
        { crons: [], bindings: huge, workers_dev: false, preview_urls: false },
      ]),
    );
    expect(runTooLarge({ ...run, scripts })).toBe(true);
  });
});

describe('the view', () => {
  it('says not_configured without the token, never_checked before the first check, and lists at most DRIFT_VIEW_FINDINGS_MAX', () => {
    expect(driftView(NO_DRIFT, false, AT('03:00')).status).toBe('not_configured');
    expect(driftView(NO_DRIFT, true, AT('03:00'))).toMatchObject({
      status: 'never_checked',
      in_progress: false,
      desired_workers: Object.keys(DESIRED.workers).length,
    });
    expect(driftView({ ...NO_DRIFT, running_day: DAY }, true, AT('03:00')).in_progress).toBe(true);
    const many = Array.from({ length: 40 }, (_, i) => ({
      category: 'bindings' as const,
      script: 'alpha',
      name: `B_${String(i)}`,
      kind: 'extra' as const,
      actual: 'plain_text',
    }));
    const view = driftView(
      { ...NO_DRIFT, checked_at: AT('02:30'), counts: countFindings(many), findings: many },
      true,
      AT('03:00'),
    );
    expect(view.findings).toHaveLength(DRIFT_VIEW_FINDINGS_MAX);
    expect(view.findings_omitted).toBe(40 - DRIFT_VIEW_FINDINGS_MAX);
    // account_changes, added after the first release, is left out at 0 (not REQUIRED on the wire).
    expect(Object.keys(view.counts)).toEqual(DRIFT_CATEGORIES.filter((category) => category !== 'account_changes'));
    expect(view).not.toHaveProperty('audit_unchecked');
  });
});
