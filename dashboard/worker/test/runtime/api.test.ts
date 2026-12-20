/**
 * The owner API end to end in workerd: Access JWTs verified against a test JWKS served through the
 * outbound handler, the ops and cloudflare views before and after the first tick, the home refresh
 * and the status poll interval, v1's retired paths, the tick deduplication, and the bounded Durable
 * Object storage (60-day canary retention, 14 recent runs).
 */
import { resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { build } from 'esbuild';
import { Miniflare, convertV4MiniflareOptions } from 'miniflare';
import { afterEach, beforeAll, describe, expect, it } from 'vitest';
import { FREE_QUOTA_RESOURCES } from '../../src/limits.ts';
import { type HomeView, type OpsView } from '../../src/api-types.ts';
import { accessClaims, testIssuer, type TestIssuer } from '../../../../tools/worker-test/jwt.mts';
import { COMPATIBILITY_DATE } from '../../../../tools/worker-test/worker-test.mts';
import { expectValid, NOW, PATHS, startFlows, SYNTHETIC_BINDINGS, type FlowHarness } from './flows.ts';

const ISSUER = SYNTHETIC_BINDINGS.ACCESS_ISSUER ?? '';
const AUDIENCE = SYNTHETIC_BINDINGS.ACCESS_AUDIENCE ?? '';

let issuer: TestIssuer;
let h: FlowHarness | undefined;
beforeAll(async () => {
  issuer = await testIssuer();
});
afterEach(async () => {
  await h?.dispose();
  h = undefined;
});

describe('Access end to end', () => {
  it('verifies Access JWTs in workerd and serves the page only to the owner', async () => {
    h = await startFlows({ bindings: { DEV_AUTH_BYPASS: 'false', ACCESS_OWNER_ALIASES: 'second@example.org' } });
    let certs = 0;
    h.routes.set(`${ISSUER}/cdn-cgi/access/certs`, () => {
      certs++;
      return Response.json(issuer.jwks);
    });
    const as = async (email: string | null, path: string = PATHS.ops) =>
      h?.fetch(
        path,
        email === null
          ? {}
          : { headers: { 'cf-access-jwt-assertion': await issuer.sign(accessClaims(ISSUER, AUDIENCE, email)) } },
      );

    expect((await as(null))?.status).toBe(401);
    expect((await as('someone@example.com'))?.status).toBe(401);
    for (const email of ['owner@example.com', 'OWNER@example.com', 'second@example.org']) {
      const response = await as(email);
      expect(response?.status).toBe(200);
      await response?.arrayBuffer();
    }
    // The harness's DEV_NOW pins only requests the loopback bypass signed in: one Access verified reads the clock.
    const verified = (await (await as('owner@example.com'))?.json()) as OpsView;
    expect(verified.generated_at).not.toBe(new Date(NOW).toISOString());
    const page = await as('owner@example.com', '/');
    expect(page?.status).toBe(200);
    expect(page?.headers.get('content-security-policy')).toContain("default-src 'self'");
    await page?.arrayBuffer();
    expect(certs).toBe(1);

    const health = await h.fetch('/health');
    expect(await health.json()).toEqual({ service: 'home', status: 'ok', build: 'test' });

    // A mutation needs the https origin of PUBLIC_HOST and a nonempty CSRF header.
    const jwt = await issuer.sign(accessClaims(ISSUER, AUDIENCE, 'owner@example.com'));
    const post = (origin: string, csrfToken = '1') =>
      h?.fetch(PATHS.guard, {
        method: 'POST',
        headers: {
          'cf-access-jwt-assertion': jwt,
          origin,
          'x-csrf-token': csrfToken,
          'content-type': 'application/json',
        },
        body: '{"level":"shed","app":"mail-hero"}',
      });
    expect((await post('http://127.0.0.1'))?.status).toBe(403);
    expect((await post('https://home.example.com', ''))?.status).toBe(403);
    await h.tick(NOW); // Load the service capability before a guard mutation.
    const accepted = await post('https://home.example.com');
    expect(accepted?.status).toBe(200);
    await accepted?.arrayBuffer();
  });

  it('keeps verifying in workerd after an earlier request ends while fetching Access certs', async () => {
    const built = await build({
      stdin: {
        contents: `
          import { createAccessVerifier, ownerAppPolicy } from '@ziyixi/edge-auth';
          const verifier = createAccessVerifier();
          export default {
            async fetch(request, env) {
              const policy = ownerAppPolicy(env);
              if (new URL(request.url).pathname === '/abort') {
                void verifier.verify(request, policy);
                return new Response('aborted', { status: 499 });
              }
              return Response.json(await verifier.verify(request, policy));
            },
          };
        `,
        resolveDir: resolve(fileURLToPath(new URL('../..', import.meta.url))),
        loader: 'ts',
      },
      bundle: true,
      format: 'esm',
      platform: 'neutral',
      target: 'es2024',
      ...(process.env.TEST_SRCDIR ? { nodePaths: [`${process.cwd()}/node_modules`], preserveSymlinks: true } : {}),
      write: false,
      logLevel: 'silent',
    });
    let certs = 0;
    const mf = new Miniflare(
      convertV4MiniflareOptions({
        host: '127.0.0.1',
        port: 0,
        workers: [
          {
            name: 'access-probe',
            modules: true,
            script: built.outputFiles[0]?.text ?? '',
            compatibilityDate: COMPATIBILITY_DATE,
            bindings: { ...SYNTHETIC_BINDINGS, DEV_AUTH_BYPASS: 'false' },
            outboundService: async (request: Request) => {
              if (request.url !== `${ISSUER}/cdn-cgi/access/certs`) return new Response('unexpected', { status: 599 });
              certs++;
              await new Promise((done) => setTimeout(done, certs === 1 ? 150 : 10));
              return Response.json(issuer.jwks);
            },
          },
        ],
      }),
    );
    try {
      await mf.ready;
      const jwt = await issuer.sign(accessClaims(ISSUER, AUDIENCE, 'owner@example.com'));
      const headers = { 'cf-access-jwt-assertion': jwt };
      // Request 1 starts a cold JWKS fetch and ends before the certs response arrives.
      const aborted = await mf.dispatchFetch('http://127.0.0.1/abort', { headers });
      expect(aborted.status).toBe(499);
      await aborted.arrayBuffer();
      // Subsequent requests to the same isolate must verify cleanly instead of hitting a dead cross-request promise.
      const second = await mf.dispatchFetch('http://127.0.0.1/verify', { headers });
      expect(await second.json()).toEqual({ ok: true, owner: 'owner@example.com', bypassed: false });
      const fetchedBeforeWarm = certs;
      const third = await mf.dispatchFetch('http://127.0.0.1/verify', { headers });
      expect(await third.json()).toEqual({ ok: true, owner: 'owner@example.com', bypassed: false });
      expect(certs).toBe(fetchedBeforeWarm);
    } finally {
      await mf.dispose();
    }
  });
});

describe('the ops and cloudflare views', () => {
  it('are unknown before the first tick and complete after it', async () => {
    h = await startFlows();
    const before = await h.snapshot();
    expect(before.overall).toEqual({ level: 'unknown', items: [] });
    expect(before.apps['mail-hero']).toMatchObject({ entry: 'mail-hero', reachable: null, status: null });
    expect(before.usage).toMatchObject({ status: 'unavailable', rows: [] });
    expect(before.canary).toMatchObject({
      id: 'mail-todofy',
      hour_utc: 16,
      today: null,
      active: null,
      recent: [],
      manual_today: 0,
      manual_limit: 3,
    });
    expect(before.refresh).toMatchObject({ last_tick_at: null, refreshed: false });

    await h.tick(NOW - 60_000);
    const after = await h.snapshot();
    expect(after.ops.name).toBe('opsView');
    expect(after.ops.generated_at).toBe(new Date(NOW).toISOString());
    expect(after.ops.build).toBe('test');
    expect(after.overall.level).toBe('ok');
    expect(after.usage.status).toBe('ok');
    expect(after.usage.rows.map((row) => row.id)).toEqual(FREE_QUOTA_RESOURCES);
    // The fake GraphQL answers `ai: []` like the live account: no AI calls today reads 0, not 无数据.
    expect(after.usage.rows.find((row) => row.id === 'ai_neurons')).toMatchObject({
      used: 0,
      percent: 0,
      limit: 10_000,
      breakdown: [],
    });
    for (const row of after.usage.rows) expect(row.source).toMatch(/^https:\/\/developers\.cloudflare\.com\//);
    expectValid('OpsStatus', after.apps['mail-hero'].status);
    expectValid('OpsStatus', after.apps.todofy.status);
    expect(after.guard).toMatchObject({ thresholds: { shed_percent: 80, clear_percent: 70 }, override: null });
    expect(after.digest).toMatchObject({ enabled: false, items: [], last_sent_at: null, next_due_at: null });
    expect(after.refresh.last_tick_at).toBe(new Date(NOW - 60_000).toISOString());
    for (const item of after.digest.items) expectValid('OpsReportItem', item);
    // No token, owner or remote text anywhere in the answers.
    const text = JSON.stringify(after);
    expect(text).not.toContain('synthetic-analytics-token');
    expect(text).not.toContain('owner@example.com');
  });

  it('turns the strip to a warning when the cron ticks stopped, however clean the last items were', async () => {
    h = await startFlows({ bindings: { CANARY_UTC_HOUR: '23' } });
    await h.tick(NOW - 60_000);
    expect((await h.snapshot()).overall).toEqual({ level: 'ok', items: [] });
    // Three hours without a tick (cron removed or every tick failing): the stored items are still clean.
    await h.tick(NOW - 4 * 3_600_000);
    const stale = await h.snapshot();
    expect(stale.digest.items).toEqual([]);
    expect(stale.overall).toEqual({
      level: 'warning',
      items: [{ source: 'dashboard', code: 'tick_stale', severity: 'warning' }],
    });
  });

  it('keeps 10 minutes between status() polls across home refreshes and ticks', async () => {
    h = await startFlows({ bindings: { CANARY_UTC_HOUR: '23' } });
    const refreshed = await h.refresh<HomeView>('home');
    expect(refreshed.body?.refresh.refreshed).toBe(true);
    expect((await h.called()).sort()).toEqual(['mail-hero.status', 'todofy.status']);
    const polledAt = Date.parse((await h.snapshot()).apps.todofy.checked_at ?? '');
    // A tick 5 minutes after the refresh reuses those statuses.
    await h.tick(polledAt + 5 * 60_000);
    const calls = await h.called();
    expect(calls.filter((call) => call.endsWith('.status'))).toEqual([]);
    expect(Date.parse((await h.snapshot()).apps.todofy.checked_at ?? '')).toBe(polledAt);
    // The next tick, 35 minutes after the refresh, polls again.
    await h.tick(polledAt + 35 * 60_000);
    expect((await h.called()).filter((call) => call.endsWith('.status')).sort()).toEqual([
      'mail-hero.status',
      'todofy.status',
    ]);
  });

  it('polls stale statuses on a home refresh and says when analytics is not configured', async () => {
    h = await startFlows({ bindings: { CF_ANALYTICS_TOKEN: '' } });
    const refreshed = await h.refresh<HomeView>('home');
    expect(refreshed.body?.refresh.refreshed).toBe(true);
    expect((await h.called()).sort()).toEqual(['mail-hero.status', 'todofy.status']);
    const cloudflare = await h.refresh('cloudflare');
    expect(cloudflare.status).toBe(200);
    const snap = await h.snapshot();
    expect(snap.usage.status).toBe('not_configured');
    expect(snap.overall.items).toContainEqual({
      source: 'dashboard',
      code: 'usage_not_configured',
      severity: 'warning',
    });
    expect(h.analytics.requests).toEqual([]);
  });

  it('answers NOT_FOUND on the retired /api/v2 and v1 paths and the former static CSRF token', async () => {
    h = await startFlows();
    for (const path of ['/api/v2/guard', '/api/v2/canary']) {
      const response = await h.post(path, {});
      expect(response.status).toBe(404);
      await response.arrayBuffer();
    }
    for (const path of [
      '/api/v2/home',
      '/api/v2/csrf',
      '/api/csrf',
      '/api/v1/overview',
      '/api/v1/guard',
      '/api/v1/canary',
    ]) {
      const response = await h.fetch(path);
      expect(response.status).toBe(404);
      expect(await response.json()).toMatchObject({ error: { code: 404, status: 'NOT_FOUND' } });
    }
    expect(await h.called()).toEqual([]);
  });
});

describe('the VPS operations signing key', () => {
  it('is made with workerd’s WebCrypto on the first read, kept, and never rotated without a passkey proof', async () => {
    h = await startFlows();
    const read = async () => {
      const response = await h?.fetch('/api/v1/platformOpsKey');
      expect(response?.status).toBe(200);
      return (await response?.json()) as { name: string; key_id: string; public_key: string; created_at: string };
    };
    const first = await read();
    expect(first).toMatchObject({
      name: 'platformOpsKey',
      key_id: expect.stringMatching(/^home_[0-9a-f]{12}$/) as string,
      public_key: expect.stringMatching(/^[A-Za-z0-9_-]{43}$/) as string,
    });
    // The id is the public key's fingerprint, and the key is kept.
    const raw = Uint8Array.from(atob(first.public_key.replaceAll('-', '+').replaceAll('_', '/')), (char) =>
      char.charCodeAt(0),
    );
    const digest = Array.from(new Uint8Array(await crypto.subtle.digest('SHA-256', raw)).slice(0, 6), (byte) =>
      byte.toString(16).padStart(2, '0'),
    ).join('');
    expect(first.key_id).toBe(`home_${digest}`);
    expect(await read()).toEqual(first);
    const rotated = await h.post('/api/v1/platformOpsKey:rotate', {
      request_id: '0d8f7a9e-1c2b-4d3e-8f4a-5b6c7d8e9f0b',
    });
    expect(rotated.status).toBe(403);
    expect(JSON.stringify(await rotated.json())).toContain('PASSKEY_REQUIRED');
    expect(await read()).toEqual(first);
  });
});

describe('ticks and storage bounds', () => {
  it('skips a repeated cron event for the same slot', async () => {
    h = await startFlows({ bindings: { CANARY_UTC_HOUR: '23' } });
    await h.tick('2026-09-29T10:00:00Z');
    await h.called();
    await h.tick('2026-09-29T10:00:00Z');
    await h.tick('2026-09-29T10:05:00Z');
    expect(await h.called()).toEqual([]);
    expect(h.analytics.requests).toHaveLength(1);
  });

  it('keeps canary runs 60 days and shows the last 14', async () => {
    h = await startFlows();
    const day = (offset: number): string =>
      new Date(Date.parse('2026-07-01T00:00:00Z') + offset * 86_400_000).toISOString().slice(0, 10);
    for (let i = 0; i < 16; i++) {
      await h.tick(`${day(i)}T16:00:00Z`);
      await h.tick(`${day(i)}T16:30:00Z`);
    }
    const snap = await h.snapshot();
    expect(snap.canary.recent).toHaveLength(14);
    expect(snap.canary.recent[0]?.run_id).toBe(`canary-${day(15)}`);
    expect(snap.canary.recent.every((run) => run.outcome === 'ok')).toBe(true);

    // 61 days after the first run: the first one is gone, later ones stay.
    await h.tick(`${day(61)}T10:00:00Z`);
    await h.tick(`${day(61)}T10:30:00Z`);
    const later = await h.snapshot();
    const ids = later.canary.recent.map((run) => run.run_id);
    expect(ids).not.toContain(`canary-${day(0)}`);
    expect(ids).toContain(`canary-${day(2)}`);
  });
});
