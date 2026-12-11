/**
 * The Worker's HTTP surface with a stub HomeState (src/http.ts, src/api.ts): Access on every path but /health, CSRF
 * and Origin on every mutation, the owner API's routes, its google.rpc.Status errors, the views passed through with
 * their ETags, and the retired /api/v2 routes' reload answer. The workerd suite (test/runtime) runs the same routes
 * against the real HomeState.
 */
import { beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { BackupStatusSchema } from '@ziyixi/proto/common/backup/v1/backup_pb';
import type { BackupStatus } from '@ziyixi/proto/common/backup/v1/backup_wire';
import {
  BackupOverviewSchema,
  OverrideGuardResponseSchema,
  PlatformOpsKeySchema,
  RequestWebsiteSyncResponseSchema,
  RunCanaryResponseSchema,
} from '@ziyixi/proto/dashboard/ui/v1/dashboard_ui_service_pb';
import type { BackupOverview } from '@ziyixi/proto/dashboard/ui/v1/dashboard_ui_service_wire';
import { AttentionItemSchema } from '@ziyixi/proto/dashboard/ui/v1/attention_pb';
import { parseStatus } from '@ziyixi/proto/rpc-status';
import type {
  AttentionItem,
  CanaryRun,
  CsrfResponse,
  GuardView,
  HealthResponse,
  LegacyApiError,
  Registry,
} from '../src/api-types.ts';
import { runView, newRun } from '../src/canary.ts';
import type { Env } from '../src/env.ts';
import worker from '../src/index.ts';
import { handlers, REASONS } from '../src/api.ts';
import { API_DOMAIN, LEGACY_CODES, LEGACY_RELOAD_CODE, legacyCode, RELOAD_MESSAGE } from '../src/http.ts';
import { RESTORE_RUNNING } from '../src/restore.ts';
import { callWebsiteRequest, callWebsiteSyncStatus, unconfirmedWebsiteRequest } from '../src/website-sync.ts';
import { accessClaims, testIssuer, type TestIssuer } from './jwt.ts';
import { expectWire, VIEW_SCHEMAS } from './wire-conformance.ts';

const ISSUER = 'https://synthetic.cloudflareaccess.com';
const AUDIENCE = 'a'.repeat(64);
const OWNER = 'Owner@Example.com';
const HOST = 'home.example.com';
const ORIGIN = `https://${HOST}`;
const REQUEST_ID = '0d8f7a9e-1c2b-4d3e-8f4a-5b6c7d8e9f0a';

/** The owner API's paths (one place, so a route change touches only this table). */
const PATHS = {
  registry: '/api/v1/registry',
  home: '/api/v1/homeView',
  refreshHome: '/api/v1/homeView:refresh',
  flows: '/api/v1/flowsView',
  cloudflare: '/api/v1/cloudflareView',
  refreshCloudflare: '/api/v1/cloudflareView:refresh',
  ops: '/api/v1/opsView',
  guard: '/api/v1/guard:override',
  canary: '/api/v1/canaries/mail-todofy:run',
  websiteSync: '/api/v1/websiteSync:request',
  dismissAttention: '/api/v1/attentionItems/item-1:dismiss',
  restoreAttention: '/api/v1/attentionItems/item-1:restore',
  backupStatus: '/api/v1/backupStatus',
  restoreBackup: '/api/v1/backupStatus:restoreBackup',
  platformOpsKey: '/api/v1/platformOpsKey',
  rotatePlatformOpsKey: '/api/v1/platformOpsKey:rotate',
  backupOverview: '/api/v1/backupOverview',
  csrf: '/api/csrf',
} as const;

/** HomeState's backup status (a valid common.backup.v1 BackupStatus): a restore just started. */
const BACKUP_STATUS: BackupStatus = {
  name: 'backupStatus',
  state: 'never',
  restore: {
    backup: 'backups/2026-11-28T054700Z/',
    state: 'running',
    start_time: '2026-11-28T06:00:00Z',
    backup_time: '2026-11-28T05:47:01Z',
    part_count: 6,
  },
  second_copy: { state: 'not_configured' },
};

/** Every backup Home can see (a valid dashboard.ui.v1 BackupOverview): Home's own copied and verified, an app's failed copy. */
const BACKUP_OVERVIEW: BackupOverview = {
  name: 'backupOverview',
  apps: [
    {
      entry: 'mail-hero',
      status_at: '2026-11-28T06:00:00.000Z',
      backup: {
        name: 'backupStatus',
        last_backup_time: '2026-11-28T03:00:00Z',
        second_copy: { error_code: 'quota_exceeded' },
      },
    },
    {
      entry: 'home',
      status_at: null,
      backup: {
        name: 'backupStatus',
        state: 'succeeded',
        last_backup_time: '2026-11-28T05:47:01Z',
        last_backup: 'backups/2026-11-28T054700Z/',
        second_copy: { state: 'succeeded', copy_time: '2026-11-28T05:47:09Z', backup_time: '2026-11-28T05:47:01Z' },
        verification: { result: 'passed', end_time: '2026-11-28T06:10:00Z', backup_time: '2026-11-28T05:47:01Z' },
      },
    },
  ],
};

/** The public part of a synthetic signing key (a valid dashboard.ui.v1 PlatformOpsKey). */
const PLATFORM_OPS_KEY = {
  name: 'platformOpsKey',
  key_id: 'home_0123456789ab',
  public_key: 'A'.repeat(43),
  created_at: '2026-11-28T06:00:00.000Z',
};

const ATTENTION_ITEM: AttentionItem = {
  name: 'attentionItems/item-1',
  etag: 'a1-00000000-0000-4000-8000-000000000001',
  source: 'newsletter',
  code: 'delivery_failed',
  severity: 'warning',
  since: '2026-09-29T15:00:00Z',
  metrics: {},
  target: { view: 'ops', entry: 'newsletter' },
};

/** Worker handlers receive requests with incoming cf properties; tests have none. */
const incoming = (...args: ConstructorParameters<typeof Request>): Request<unknown, IncomingRequestCfProperties> =>
  new Request(...args) as unknown as Request<unknown, IncomingRequestCfProperties>;

/** A run as HomeState answers RunCanary (a valid dashboard.ui.v1 CanaryRun). */
const RUN: CanaryRun = runView(newRun('canary-manual-20260929T160000Z', 'manual', Date.parse('2026-09-29T16:00:00Z')));
/** A guard as HomeState answers OverrideGuard. */
function guardOf(level: 'normal' | 'shed'): GuardView {
  return {
    desired: { level, reason: level === 'shed' ? 'owner_shed' : 'owner_clear', until: null, source: 'owner' },
    override: null,
    thresholds: { shed_percent: 80, clear_percent: 70 },
    apps: {
      'mail-hero': {
        state: { level, reason: null, until: null, set_at: null, deferred: [] },
        last_call_at: null,
        last_error: null,
      },
    },
  };
}

let issuer: TestIssuer;
let certRequests: string[];

beforeAll(async () => {
  issuer = await testIssuer();
});

beforeEach(() => {
  certRequests = [];
  vi.stubGlobal('fetch', (url: string) => {
    certRequests.push(url);
    if (url === `${ISSUER}/cdn-cgi/access/certs`) return Promise.resolve(Response.json(issuer.jwks));
    return Promise.resolve(new Response('unexpected', { status: 599 }));
  });
});

interface HomeCalls {
  /** view calls as `<view>:<refresh>`. */
  views: string[];
  /** The request_id of every startCanary call. */
  startCanary: (string | null)[];
  /** `<app>:<level>:<request_id>` of every setGuardOverride call. */
  guard: string[];
  /** The request time (`at`) of every view, startCanary and setGuardOverride call, in order. */
  at: (number | null)[];
}

function makeEnv(
  overrides: Partial<Env> = {},
  answers: {
    startCanary?: unknown;
    guard?: unknown;
    websiteSync?: unknown;
    dismissAttention?: unknown;
    restoreAttention?: unknown;
    restoreBackup?: unknown;
    view?: () => unknown;
  } = {},
) {
  const calls: HomeCalls = { views: [], startCanary: [], guard: [], at: [] };
  const stub = {
    startCanary(at: number | null, requestId: string | null) {
      calls.startCanary.push(requestId);
      calls.at.push(at);
      return Promise.resolve(answers.startCanary ?? { ok: true, run: RUN });
    },
    setGuardOverride(app: string, level: 'normal' | 'shed', at: number | null, requestId: string | null) {
      calls.guard.push(`${app}:${level}:${String(requestId)}`);
      calls.at.push(at);
      return Promise.resolve(answers.guard ?? { ok: true, guard: guardOf(level) });
    },
    requestWebsiteSync: vi.fn((requestId: string, at: number | null) => {
      calls.at.push(at);
      if (typeof answers.websiteSync === 'function') return Promise.resolve((answers.websiteSync as () => unknown)());
      return Promise.resolve(
        answers.websiteSync ?? {
          ok: true,
          request: {
            request_id: requestId,
            state: 'accepted',
            run_id: '123',
            run_url: 'https://github.com/ziyixi/website/actions/runs/123',
          },
        },
      );
    }),
    dismissAttention: vi.fn((_name: string, _etag: string, _requestId: string, at: number | null) => {
      calls.at.push(at);
      if (typeof answers.dismissAttention === 'function')
        return Promise.resolve((answers.dismissAttention as () => unknown)());
      return Promise.resolve(
        answers.dismissAttention ?? { ok: true, item: { ...ATTENTION_ITEM, dismissed_at: '2026-09-29T16:00:00Z' } },
      );
    }),
    restoreAttention: vi.fn((_name: string, _etag: string, _requestId: string, at: number | null) => {
      calls.at.push(at);
      if (typeof answers.restoreAttention === 'function')
        return Promise.resolve((answers.restoreAttention as () => unknown)());
      return Promise.resolve(answers.restoreAttention ?? { ok: true, item: ATTENTION_ITEM });
    }),
    backupStatus: vi.fn((at: number | null) => {
      calls.at.push(at);
      return BACKUP_STATUS;
    }),
    backupOverview: vi.fn((at: number | null) => {
      calls.at.push(at);
      if (answers.view) answers.view();
      return BACKUP_OVERVIEW;
    }),
    restoreBackup: vi.fn(() => Promise.resolve(answers.restoreBackup ?? { ok: true, status: BACKUP_STATUS })),
    platformOpsKey: vi.fn(() => Promise.resolve(PLATFORM_OPS_KEY)),
    rotatePlatformOpsKey: vi.fn<(proof: string | undefined, requestId: string, at: number | null) => Promise<unknown>>(
      () => Promise.resolve({ ok: false, code: 'passkey_required' }),
    ),
    tick: vi.fn(() => Promise.resolve({ ran: true })),
    view: vi.fn((view: string, refresh: boolean, ifNoneMatch: string | null, at: number | null) => {
      calls.views.push(`${view}:${String(refresh)}`);
      calls.at.push(at);
      if (answers.view) return Promise.resolve(answers.view());
      return Promise.resolve(
        ifNoneMatch === '"7"' ? { etag: '"7"', body: null } : { etag: '"7"', body: JSON.stringify({ view, refresh }) },
      );
    }),
  };
  const assets: string[] = [];
  const env = {
    HOME: { idFromName: (name: string) => name, get: () => stub },
    ASSETS: {
      fetch: (request: Request) => {
        assets.push(new URL(request.url).pathname);
        const path = new URL(request.url).pathname;
        return Promise.resolve(
          path.startsWith('/assets/')
            ? new Response('console.log(1)', { headers: { 'content-type': 'text/javascript' } })
            : new Response('<!doctype html><title>家</title>', { headers: { 'content-type': 'text/html' } }),
        );
      },
    },
    MAIL_HERO: {},
    TODOFY: {},
    PUBLIC_HOST: HOST,
    ACCESS_ISSUER: ISSUER,
    ACCESS_AUDIENCE: AUDIENCE,
    ACCOUNT_ID: '0'.repeat(32),
    ACCESS_OWNER: OWNER,
    ACCESS_OWNER_ALIASES: 'second@example.org',
    BUILD_SHA: 'abc123',
    ...overrides,
  } as unknown as Env;
  return { env, calls, stub, assets };
}

async function token(email = 'owner@example.com', extra: Record<string, unknown> = {}): Promise<string> {
  return issuer.sign({ ...accessClaims(ISSUER, AUDIENCE, email), ...extra });
}

async function call(env: Env, path: string, init: RequestInit & { jwt?: string | null } = {}): Promise<Response> {
  const headers = new Headers(init.headers);
  const jwt = init.jwt === undefined ? await token() : init.jwt;
  if (jwt !== null) headers.set('cf-access-jwt-assertion', jwt);
  return worker.fetch(incoming(`https://${HOST}${path}`, { ...init, headers }), env);
}

/** The ErrorInfo reason of a google.rpc.Status answer, after checking its domain, request ID and copy. */
async function reasonOf(response: Response): Promise<string> {
  const status = parseStatus(response.status, await response.json());
  expect(status).not.toBeNull();
  expect(status?.domain).toBe(API_DOMAIN);
  expect(status?.requestId).toMatch(/^[0-9a-f]{16}$/);
  const reason = status?.reason ?? '';
  expect(status?.localizedMessage).toEqual({ locale: 'zh-CN', message: REASONS[reason as keyof typeof REASONS].zh });
  return reason;
}

function expectPrivate(response: Response, cache = 'no-store'): void {
  expect(response.headers.get('cache-control')).toBe(cache);
  expect(response.headers.get('x-content-type-options')).toBe('nosniff');
  expect(response.headers.get('x-frame-options')).toBe('DENY');
  expect(response.headers.get('referrer-policy')).toBe('no-referrer');
  expect(response.headers.get('content-security-policy')).toContain("default-src 'self'");
  expect(response.headers.get('content-security-policy')).toContain("connect-src 'self'");
}

async function csrf(env: Env): Promise<{ token: string; cookie: string }> {
  const response = await call(env, PATHS.csrf);
  expect(response.status).toBe(200);
  expectPrivate(response);
  expect(response.headers.get('set-cookie')).toBeNull();
  const body = await response.json<CsrfResponse>();
  expect(body.token).toBe('1');
  return { token: body.token, cookie: '' };
}

async function mutate(
  env: Env,
  path: string,
  body: unknown,
  options: { origin?: string; csrf?: { token: string; cookie: string } | null; headers?: Record<string, string> } = {},
): Promise<Response> {
  const pair = options.csrf === undefined ? { token: '1', cookie: '' } : options.csrf;
  const headers: Record<string, string> = {
    'content-type': 'application/json',
    origin: options.origin ?? ORIGIN,
    ...options.headers,
  };
  if (pair !== null) {
    headers['x-csrf-token'] = pair.token;
    headers.cookie = pair.cookie;
  }
  return call(env, path, { method: 'POST', headers, body: typeof body === 'string' ? body : JSON.stringify(body) });
}

describe('/health', () => {
  it('answers without an app login and without the Durable Object', async () => {
    const { env, calls } = makeEnv();
    const response = await call(env, '/health', { jwt: null });
    expect(response.status).toBe(200);
    expect(await response.json<HealthResponse>()).toEqual({ service: 'home', status: 'ok', build: 'abc123' });
    expectPrivate(response);
    expect(calls.views).toEqual([]);
    expect((await call(env, '/health', { method: 'POST', jwt: null })).status).toBe(405);
  });
});

describe('Access', () => {
  it('lets the owner, an alias and any ASCII case of them in', async () => {
    const { env } = makeEnv();
    for (const email of ['owner@example.com', 'OWNER@EXAMPLE.COM', 'Second@Example.org']) {
      const response = await call(env, PATHS.home, { jwt: await token(email) });
      expect(response.status).toBe(200);
    }
    // The key set was fetched once for all of them.
    expect(certRequests).toEqual([`${ISSUER}/cdn-cgi/access/certs`]);
  });

  it('refuses missing, invalid, expired, foreign and wrong-audience tokens on every path', async () => {
    const { env, calls } = makeEnv();
    const now = Math.floor(Date.now() / 1000);
    const cases = [
      null,
      'not-a-jwt',
      await token('someone@example.com'),
      await token('owner@example.com', { exp: now - 1 }),
      await token('owner@example.com', { aud: ['b'.repeat(64)] }),
      await token('owner@example.com', { iss: 'https://other.cloudflareaccess.com' }),
      await token('Kowner@example.com'),
      (await token()).slice(0, -4) + 'AAAA',
    ];
    for (const jwt of cases) {
      for (const path of [PATHS.home, PATHS.registry, PATHS.csrf, '/api/v1/nothing']) {
        const response = await call(env, path, { jwt });
        expect(response.status, path).toBe(401);
        expect(await reasonOf(response)).toBe('UNAUTHORIZED');
        expectPrivate(response);
      }
    }
    expect(calls.views).toEqual([]);
  });

  it('sends a refused page load back through Access instead of answering JSON, once', async () => {
    const { env, assets } = makeEnv();
    const page = { 'sec-fetch-mode': 'navigate', 'sec-fetch-dest': 'document' };
    const now = Math.floor(Date.now() / 1000);
    const expired = await token('owner@example.com', { exp: now - 1 });
    const first = await call(env, '/?tab=ops', { jwt: expired, headers: page });
    expect(first.status).toBe(303);
    expect(first.headers.get('location')).toBe(`https://${HOST}/?tab=ops`);
    const cookies = first.headers.getSetCookie();
    expect(cookies.filter((cookie) => cookie.startsWith('CF_Authorization=; Max-Age=0;'))).toHaveLength(2);
    expect(cookies.some((cookie) => cookie.startsWith('__Host-access-relogin=1;'))).toBe(true);
    expectPrivate(first);
    // The same refusal while the marker is set: a page that says why, not the JSON, and no third redirect.
    const again = await call(env, '/?tab=ops', {
      jwt: expired,
      headers: { ...page, cookie: '__Host-access-relogin=1' },
    });
    expect(again.status).toBe(401);
    expect(again.headers.get('content-type')).toBe('text/html; charset=utf-8');
    expect(await again.text()).toContain('Access 登录凭据已过期（expired）');
    expectPrivate(again);
    expect(assets).toEqual([]);
    // The UI's own API calls keep the JSON answer, and so does a client that sends no Fetch Metadata.
    const api = await call(env, PATHS.home, {
      jwt: expired,
      headers: { 'sec-fetch-mode': 'cors', 'sec-fetch-dest': 'empty' },
    });
    expect(api.status).toBe(401);
    expect(await reasonOf(api)).toBe('UNAUTHORIZED');
    expect((await call(env, '/', { jwt: null })).status).toBe(401);
  });

  it('guards the UI assets too', async () => {
    const { env, assets } = makeEnv();
    expect((await call(env, '/', { jwt: null })).status).toBe(401);
    expect(assets).toEqual([]);
    const page = await call(env, '/');
    expect(page.status).toBe(200);
    expectPrivate(page);
    const script = await call(env, '/assets/index-abc.js');
    expectPrivate(script, 'private, max-age=31536000, immutable');
    expect((await call(env, '/', { method: 'POST' })).status).toBe(405);
  });

  it('fails closed on bad configuration and unreachable keys', async () => {
    const bad = makeEnv({ ACCESS_AUDIENCE: '' });
    const response = await call(bad.env, PATHS.home);
    expect(response.status).toBe(503);
    expect(await reasonOf(response)).toBe('ACCESS_NOT_CONFIGURED');
    const noOwner = makeEnv({ ACCESS_OWNER: undefined } as unknown as Partial<Env>);
    expect(await reasonOf(await call(noOwner.env, '/'))).toBe('ACCESS_NOT_CONFIGURED');
    const other = makeEnv({ ACCESS_ISSUER: 'https://unreachable.cloudflareaccess.com' });
    const keys = await call(other.env, PATHS.home, {
      jwt: await issuer.sign(accessClaims('https://unreachable.cloudflareaccess.com', AUDIENCE, 'owner@example.com')),
    });
    expect(keys.status).toBe(503);
    expect(await reasonOf(keys)).toBe('UNAVAILABLE');
  });

  it('allows the dev bypass only on loopback http without cf-ray, and refuses it elsewhere', async () => {
    const { env } = makeEnv({ DEV_AUTH_BYPASS: 'true' });
    const local = await worker.fetch(incoming(`http://127.0.0.1:8787${PATHS.home}`), env);
    expect(local.status).toBe(200);
    const viaEdge = await worker.fetch(
      incoming(`http://127.0.0.1:8787${PATHS.home}`, { headers: { 'cf-ray': 'x' } }),
      env,
    );
    expect(viaEdge.status).toBe(503);
    const production = await call(env, PATHS.home);
    expect(production.status).toBe(503);
    expect(await reasonOf(production)).toBe('ACCESS_NOT_CONFIGURED');
  });

  it('pins the request time to DEV_NOW only for requests the loopback dev bypass signed in', async () => {
    const NOW = '2026-10-01T12:00:00Z';
    const local = async (env: Env, path: string, body?: unknown): Promise<Response> => {
      const url = `http://127.0.0.1:8787${path}`;
      if (body === undefined) return worker.fetch(incoming(url), env);
      const issued = await worker.fetch(incoming(`http://127.0.0.1:8787${PATHS.csrf}`), env);
      const { token: csrfToken } = await issued.json<CsrfResponse>();
      const cookie = (issued.headers.get('set-cookie') ?? '').split(';')[0] ?? '';
      const headers = {
        origin: 'http://127.0.0.1:8787',
        'x-csrf-token': csrfToken,
        cookie,
        'content-type': 'application/json',
      };
      return worker.fetch(incoming(url, { method: 'POST', headers, body: JSON.stringify(body) }), env);
    };

    // Bypassed: every request-driven call of the object takes DEV_NOW as now.
    const pinned = makeEnv({ DEV_AUTH_BYPASS: 'true', DEV_NOW: NOW });
    expect((await local(pinned.env, PATHS.refreshHome, {})).status).toBe(200);
    expect((await local(pinned.env, PATHS.canary, {})).status).toBe(200);
    expect((await local(pinned.env, PATHS.guard, { level: 'shed', app: 'mail-hero' })).status).toBe(200);
    expect(pinned.calls.at).toEqual([Date.parse(NOW), Date.parse(NOW), Date.parse(NOW)]);

    // Unset or not an RFC 3339 UTC instant: the object's own clock.
    for (const value of ['', ' ', '2026-10-01 12:00:00', '2026-10-01T12:00:00+02:00', '1759320000000', 'now']) {
      const { env, calls } = makeEnv({ DEV_AUTH_BYPASS: 'true', DEV_NOW: value });
      expect((await local(env, PATHS.ops)).status).toBe(200);
      expect(calls.at, value).toEqual([null]);
    }

    // A request Access verified never reads it, even where the Worker holds a DEV_NOW.
    const verified = makeEnv({ DEV_NOW: NOW });
    expect((await call(verified.env, PATHS.home)).status).toBe(200);
    expect((await mutate(verified.env, PATHS.canary, {})).status).toBe(200);
    expect((await mutate(verified.env, PATHS.guard, { level: 'normal', app: 'mail-hero' })).status).toBe(200);
    expect(verified.calls.at).toEqual([null, null, null]);
    // And with the bypass switched on as well, the edge's requests are refused before the object is called.
    const both = makeEnv({ DEV_AUTH_BYPASS: 'true', DEV_NOW: NOW });
    expect((await call(both.env, PATHS.home)).status).toBe(503);
    expect(both.calls.at).toEqual([]);
  });
});

describe('CSRF and mutations', () => {
  it('keeps the static compatibility token at /api/csrf without a cookie (GET only)', async () => {
    const { env } = makeEnv();
    const pair = await csrf(env);
    expect(pair).toEqual({ token: '1', cookie: '' });
    for (const method of ['POST', 'HEAD']) {
      const refused = await call(env, PATHS.csrf, { method });
      expect(refused.status, method).toBe(405);
      expect(refused.headers.get('allow')).toBe('GET');
      expect(refused.headers.get('set-cookie')).toBeNull();
    }
  });

  it('starts a canary with Origin + CSRF and answers its first run', async () => {
    const { env, calls } = makeEnv();
    const response = await mutate(env, PATHS.canary, { request_id: REQUEST_ID.toUpperCase() });
    expect(response.status).toBe(200);
    expectPrivate(response);
    expect(expectWire(RunCanaryResponseSchema, await response.json())).toEqual({ run: RUN });
    // The transcoder lower-cased the UUID4 request_id.
    expect(calls.startCanary).toEqual([REQUEST_ID]);
    expect((await mutate(env, PATHS.canary, {})).status).toBe(200);
    expect(calls.startCanary).toEqual([REQUEST_ID, null]);
  });

  it('refuses missing or foreign Origin, missing header and non-JSON before body parsing or object calls', async () => {
    const { env, calls } = makeEnv();
    const invalidHeaders = [
      { 'x-csrf-token': '1', 'content-type': 'application/json' },
      { origin: 'null', 'x-csrf-token': '1', 'content-type': 'application/json' },
      { origin: 'https://evil.example.com', 'x-csrf-token': '1', 'content-type': 'application/json' },
      { origin: 'http://home.example.com', 'x-csrf-token': '1', 'content-type': 'application/json' },
      { origin: ORIGIN, 'content-type': 'application/json' },
      { origin: ORIGIN, 'x-csrf-token': '1', 'content-type': 'text/plain' },
    ];
    for (const headers of invalidHeaders) {
      const response = await call(env, PATHS.canary, { method: 'POST', headers, body: 'malformed json' });
      expect(response.status).toBe(403);
      expect(await reasonOf(response)).toBe('CSRF_FAILED');
    }
    const unauthenticated = await call(env, PATHS.canary, { method: 'POST', jwt: null, body: 'malformed json' });
    expect(unauthenticated.status).toBe(401);
    expect(calls.startCanary).toEqual([]);
    expect(calls.guard).toEqual([]);
    expect(calls.views).toEqual([]);
  });

  it('accepts a cached opaque header without signing configuration or cookies', async () => {
    const { env, calls } = makeEnv();
    const response = await mutate(
      env,
      PATHS.guard,
      { level: 'normal', app: 'mail-hero' },
      { csrf: { token: 'cached.opaque', cookie: '' } },
    );
    expect(response.status).toBe(200);
    expect(calls.guard).toEqual(['mail-hero:normal:null']);
  });

  it('sets the guard override from {level, request_id}', async () => {
    const { env, calls } = makeEnv();
    const response = await mutate(env, PATHS.guard, { level: 'normal', app: 'mail-hero', request_id: REQUEST_ID });
    expect(response.status).toBe(200);
    const body = await response.json();
    expect(body).toEqual({ guard: guardOf('normal') });
    expectWire(OverrideGuardResponseSchema, body);
    expect(calls.guard).toEqual([`mail-hero:normal:${REQUEST_ID}`]);
  });

  it('refuses malformed bodies with BAD_REQUEST before calling the object', async () => {
    const { env, calls } = makeEnv();
    for (const body of [
      'not json',
      '[]',
      '{}',
      JSON.stringify({ level: 'panic' }),
      JSON.stringify({ level: null }),
      JSON.stringify({ level: 'shed', extra: 1 }),
      JSON.stringify({ level: 'shed', app: 'mail-hero', request_id: 'not-a-uuid' }),
      JSON.stringify({ level: 'shed', pad: 'x'.repeat(2000) }),
    ]) {
      const response = await mutate(env, PATHS.guard, body);
      expect(response.status, body).toBe(400);
      expect(await reasonOf(response)).toBe('BAD_REQUEST');
    }
    for (const body of ['', '[]', { run_id: 'mine' }, { canary_id: 'mail-todofy' }, { request_id: 7 }]) {
      expect(await reasonOf(await mutate(env, PATHS.canary, body))).toBe('BAD_REQUEST');
    }
    // A refresh takes nothing but its name.
    expect(await reasonOf(await mutate(env, PATHS.refreshHome, { refresh: true }))).toBe('BAD_REQUEST');
    expect(calls.guard).toEqual([]);
    expect(calls.startCanary).toEqual([]);
    expect(calls.views).toEqual([]);
  });

  it("maps the object's refusals to their reasons, another canary to NOT_FOUND and the object's failure to UNAVAILABLE", async () => {
    for (const [answer, status, reason] of [
      [{ ok: false, code: 'canary_disabled' }, 400, 'CANARY_DISABLED'],
      [{ ok: false, code: 'canary_active' }, 409, 'CANARY_ACTIVE'],
      [{ ok: false, code: 'canary_limit' }, 429, 'CANARY_LIMIT'],
      [{ ok: false, code: 'request_id_reused' }, 400, 'BAD_REQUEST'],
    ] as const) {
      const { env } = makeEnv({}, { startCanary: answer });
      const response = await mutate(env, PATHS.canary, {});
      expect(response.status).toBe(status);
      expect(await reasonOf(response)).toBe(reason);
    }
    const reused = await mutate(makeEnv({}, { guard: { ok: false, code: 'request_id_reused' } }).env, PATHS.guard, {
      level: 'shed',
      app: 'mail-hero',
      request_id: REQUEST_ID,
    });
    expect(await reasonOf(reused)).toBe('BAD_REQUEST');
    // The switch names the variable that turns it back on.
    const disabled = await mutate(
      makeEnv({}, { startCanary: { ok: false, code: 'canary_disabled' } }).env,
      PATHS.canary,
      {},
    );
    expect(parseStatus(400, await disabled.json())?.localizedMessage?.message).toBe(
      '金丝雀已关闭（DASHBOARD_CANARY_ENABLED=false）',
    );
    const { env, stub, calls } = makeEnv();
    const unknown = await mutate(env, '/api/v1/canaries/other:run', {});
    expect(unknown.status).toBe(404);
    expect(await reasonOf(unknown)).toBe('NOT_FOUND');
    expect(calls.startCanary).toEqual([]);
    stub.startCanary = () => Promise.reject(new Error('object reset'));
    stub.setGuardOverride = () => Promise.reject(new Error('object reset'));
    for (const [path, body] of [
      [PATHS.canary, {}],
      [PATHS.guard, { level: 'shed', app: 'mail-hero' }],
    ] as const) {
      const response = await mutate(env, path, body);
      expect(response.status).toBe(503);
      expect(await reasonOf(response)).toBe('UNAVAILABLE');
    }
  });

  it('answers INTERNAL, never the object’s answer, when HomeState answers what the IDL refuses', async () => {
    const { env } = makeEnv({}, { startCanary: { ok: true, run: { ...RUN, phase: 'exploded' } } });
    const response = await mutate(env, PATHS.canary, {});
    expect(response.status).toBe(500);
    const text = await response.text();
    expect(text).not.toContain('exploded');
    expect(parseStatus(500, JSON.parse(text))?.reason).toBe('INTERNAL');
  });

  it('reads at most 2 KiB of a chunked body (no Content-Length) and never buffers the rest', async () => {
    const { env, calls } = makeEnv();
    const pair = await csrf(env);
    let pulled = 0;
    let cancelled = false;
    // An endless upload: 64 KiB chunks until cancelled.
    const endless = new ReadableStream<Uint8Array>({
      pull(controller) {
        pulled++;
        controller.enqueue(new Uint8Array(65_536).fill(0x20));
      },
      cancel() {
        cancelled = true;
      },
    });
    const headers = {
      'cf-access-jwt-assertion': await token(),
      origin: ORIGIN,
      'x-csrf-token': pair.token,
      cookie: pair.cookie,
      'content-type': 'application/json',
    };
    const request = incoming(`https://${HOST}${PATHS.guard}`, {
      method: 'POST',
      headers,
      body: endless,
      duplex: 'half',
    } as RequestInit);
    expect(request.headers.get('content-length')).toBeNull();
    const response = await worker.fetch(request, env);
    expect(response.status).toBe(400);
    expect(await reasonOf(response)).toBe('BAD_REQUEST');
    expect(cancelled).toBe(true);
    expect(pulled).toBeLessThanOrEqual(3);
    expect(calls.guard).toEqual([]);

    // A small chunked body is read normally.
    const small = new ReadableStream<Uint8Array>({
      start(controller) {
        controller.enqueue(new TextEncoder().encode('{"level":'));
        controller.enqueue(new TextEncoder().encode('"shed","app":"mail-hero"}'));
        controller.close();
      },
    });
    const ok = await worker.fetch(
      incoming(`https://${HOST}${PATHS.guard}`, {
        method: 'POST',
        headers,
        body: small,
        duplex: 'half',
      } as RequestInit),
      env,
    );
    expect(ok.status).toBe(200);
    expect(calls.guard).toEqual(['mail-hero:shed:null']);
    // A declared length above the limit or a malformed one is refused before reading.
    for (const length of ['2049', 'abc', '-1']) {
      const refused = await mutate(
        env,
        PATHS.guard,
        { level: 'shed', app: 'mail-hero' },
        { csrf: pair, headers: { 'content-length': length } },
      );
      expect(refused.status, length).toBe(400);
    }
    expect(calls.guard).toEqual(['mail-hero:shed:null']);
  });
});

describe('routing', () => {
  it('refreshes only through the refresh methods, never through a GET', async () => {
    const { env, calls } = makeEnv();
    await call(env, PATHS.home);
    expect((await mutate(env, PATHS.refreshHome, {})).status).toBe(200);
    // The old query parameter is an unknown query parameter of GetHomeView now.
    const query = await call(env, `${PATHS.home}?refresh=1`);
    expect(query.status).toBe(400);
    expect(await reasonOf(query)).toBe('BAD_REQUEST');
    expect((await mutate(env, PATHS.refreshCloudflare, {})).status).toBe(200);
    expect(calls.views).toEqual(['home:false', 'home:true', 'cloudflare:true']);
  });

  it('answers unknown API paths NOT_FOUND and wrong methods METHOD_NOT_ALLOWED with Allow', async () => {
    const { env } = makeEnv();
    for (const path of [
      '/api/v1/nothing',
      '/api/v1/overview',
      '/api/v1',
      '/api/v1/canaries',
      '/api/v1/flowsView:refresh',
    ]) {
      const missing = await call(env, path);
      expect(missing.status, path).toBe(404);
      expect(await reasonOf(missing)).toBe('NOT_FOUND');
    }
    const wrong = await call(env, PATHS.canary);
    expect(wrong.status).toBe(405);
    expect(wrong.headers.get('allow')).toBe('POST, OPTIONS');
    expect(await reasonOf(wrong)).toBe('METHOD_NOT_ALLOWED');
    expect((await call(env, PATHS.home, { method: 'DELETE' })).headers.get('allow')).toBe('GET, HEAD, OPTIONS');
    const head = await call(env, PATHS.home, { method: 'HEAD' });
    expect(head.status).toBe(200);
    expect(await head.text()).toBe('');
  });

  it('turns a failing Durable Object into UNAVAILABLE without its message', async () => {
    const { env } = makeEnv(
      {},
      {
        view: () => {
          throw new Error('storage exploded with detail');
        },
      },
    );
    const response = await call(env, PATHS.home);
    expect(response.status).toBe(503);
    const text = await response.text();
    expect(text).not.toContain('exploded');
    expect(parseStatus(503, JSON.parse(text))?.reason).toBe('UNAVAILABLE');
  });

  it('logs only the request ID, status and reason of an error', async () => {
    const log = vi.spyOn(console, 'log');
    const { env } = makeEnv();
    const jwt = await token('someone@example.com');
    await call(env, PATHS.home, { jwt });
    const lines = log.mock.calls.map((args) => String(args[0]));
    expect(lines).toHaveLength(1);
    const line = JSON.parse(lines[0] ?? '{}') as Record<string, unknown>;
    // A refused token also names the Access check that refused it, as a fixed code.
    expect(Object.keys(line).sort()).toEqual(['detail', 'reason', 'request_id', 'status']);
    expect(line.detail).toBe('not_owner');
    expect(lines[0]).not.toContain('someone');
    expect(lines[0]).not.toContain(jwt.slice(0, 20));
    expect(lines[0]).not.toContain('homeView');
  });
});

/** The error codes of the UI before dashboard.ui.v1 (its ApiErrorCode at 327ad52), frozen: that client no longer changes. */
const OLD_UI_CODES = [
  'unauthorized',
  'access_not_configured',
  'not_configured',
  'csrf_failed',
  'bad_request',
  'not_found',
  'method_not_allowed',
  'canary_active',
  'canary_disabled',
  'canary_limit',
  'unavailable',
] as const;

/**
 * What a tab still running the old UI makes of an error answer: its readError (dashboard/web/src/api/client.ts at
 * 327ad52), step for step. The envelope's message is shown only for a code it knows; anything else is its generic
 * "unrecognized response" error.
 */
async function oldUiError(response: Response): Promise<{ status: number; code: string; message: string }> {
  try {
    const body = await response.json<{ error?: { code?: unknown; message?: unknown } }>();
    const error = body.error;
    if (error && typeof error.code === 'string' && (OLD_UI_CODES as readonly string[]).includes(error.code)) {
      const message = typeof error.message === 'string' && error.message ? error.message : `<copy of ${error.code}>`;
      return { status: response.status, code: error.code, message };
    }
  } catch {
    // An HTML answer, as from the Access edge.
  }
  return {
    status: response.status,
    code: 'bad_response',
    message: `服务返回了无法识别的响应（HTTP ${String(response.status)}）`,
  };
}

describe('the retired /api/v2 routes', () => {
  it('only use codes the old UI knows', () => {
    expect(LEGACY_CODES).toEqual(OLD_UI_CODES);
    expect(OLD_UI_CODES).toContain(LEGACY_RELOAD_CODE);
    // Every reason an authentication failure may carry, INTERNAL (a bug) as `unavailable`.
    for (const reason of Object.keys(REASONS)) expect(OLD_UI_CODES, reason).toContain(legacyCode(reason));
    expect(legacyCode('INTERNAL')).toBe('unavailable');
    expect(legacyCode('UNAUTHORIZED')).toBe('unauthorized');
  });

  it('answer 410 with the reload message, which the old UI shows, behind Access, without calling the object', async () => {
    const { env, calls } = makeEnv();
    for (const [path, method] of [
      ['/api/v2/home', 'GET'],
      ['/api/v2/home?refresh=1', 'GET'],
      ['/api/v2/registry', 'GET'],
      ['/api/v2/csrf', 'GET'],
      ['/api/v2/guard', 'POST'],
      ['/api/v2/canary', 'POST'],
      ['/api/v2/nothing', 'GET'],
      ['/api', 'GET'],
    ] as const) {
      const response = await call(env, path, { method });
      expect(response.status, path).toBe(410);
      expectPrivate(response);
      const body = await response.clone().json<LegacyApiError>();
      expect({ code: body.error.code, message: body.error.message }).toEqual({
        code: LEGACY_RELOAD_CODE,
        message: RELOAD_MESSAGE,
      });
      expect(body.error.request_id).toMatch(/^[0-9a-f]{16}$/);
      expect(await oldUiError(response), path).toEqual({ status: 410, code: 'not_found', message: RELOAD_MESSAGE });
    }
    expect(calls).toMatchObject({ views: [], startCanary: [], guard: [] });
  });

  it('answer an authentication failure in the old envelope with a code the old UI shows', async () => {
    const { env } = makeEnv();
    expect(await oldUiError(await call(env, '/api/v2/home', { jwt: null }))).toEqual({
      status: 401,
      code: 'unauthorized',
      message: REASONS.UNAUTHORIZED.zh,
    });
    const bad = makeEnv({ ACCESS_AUDIENCE: '' });
    expect(await oldUiError(await call(bad.env, '/api/v2/home'))).toEqual({
      status: 503,
      code: 'access_not_configured',
      message: REASONS.ACCESS_NOT_CONFIGURED.zh,
    });
    const unreachable = 'https://unreachable.cloudflareaccess.com';
    const other = makeEnv({ ACCESS_ISSUER: unreachable });
    const jwt = await issuer.sign(accessClaims(unreachable, AUDIENCE, 'owner@example.com'));
    expect(await oldUiError(await call(other.env, '/api/v2/home', { jwt }))).toEqual({
      status: 503,
      code: 'unavailable',
      message: REASONS.UNAVAILABLE.zh,
    });
  });
});

describe('DashboardUiService', () => {
  it('serves the registry from the Worker with the build as ETag, and 304 for it', async () => {
    const { env, stub } = makeEnv();
    const response = await call(env, PATHS.registry);
    expect(response.status).toBe(200);
    expect(response.headers.get('etag')).toBe('"abc123"');
    expectPrivate(response);
    const text = await response.text();
    expectWire(VIEW_SCHEMAS.registry, text);
    const body = JSON.parse(text) as Registry;
    expect(body).toMatchObject({ name: 'registry', build: 'abc123' });
    expect(body.entries.map((entry) => entry.id)).toContain('mail-hero');
    const again = await call(env, PATHS.registry, { headers: { 'if-none-match': '"abc123"' } });
    expect(again.status).toBe(304);
    expect(again.headers.get('etag')).toBe('"abc123"');
    expect(again.headers.get('content-type')).toBeNull();
    expect(await again.text()).toBe('');
    expect(stub.view).not.toHaveBeenCalled();
    expect((await call(env, PATHS.registry, { jwt: null })).status).toBe(401);
  });

  it('passes a view through with its ETag, and 304 for a matching If-None-Match', async () => {
    const { env, stub } = makeEnv();
    const home = await call(env, PATHS.home);
    expect(home.status).toBe(200);
    expect(home.headers.get('etag')).toBe('"7"');
    expect(home.headers.get('content-type')).toBe('application/json; charset=utf-8');
    expectPrivate(home);
    // The bytes HomeState serialized, untouched.
    expect(await home.text()).toBe('{"view":"home","refresh":false}');
    await call(env, PATHS.flows);
    await call(env, PATHS.cloudflare);
    await call(env, PATHS.ops);
    await mutate(env, PATHS.refreshCloudflare, {});
    expect(stub.view.mock.calls.map((args) => [args[0], args[1], args[2]])).toEqual([
      ['home', false, null],
      ['flows', false, null],
      ['cloudflare', false, null],
      ['ops', false, null],
      // A refresh always wants the fresh body: no If-None-Match is passed on.
      ['cloudflare', true, null],
    ]);
    const cached = await call(env, PATHS.ops, { headers: { 'if-none-match': '"7"' } });
    expect(cached.status).toBe(304);
    expect(cached.headers.get('etag')).toBe('"7"');
    expectPrivate(cached);
    expect(await cached.text()).toBe('');
    const refreshed = await mutate(env, PATHS.refreshHome, {}, { headers: { 'if-none-match': '"7"' } });
    expect(refreshed.status).toBe(200);
  });

  it('routes requestWebsiteSync, dismissAttention, and restoreAttention and maps their error outcomes', async () => {
    const { env, stub } = makeEnv();
    await expect(
      handlers.requestWebsiteSync({ name: 'other', requestId: REQUEST_ID } as never, {
        request: incoming(`https://${HOST}${PATHS.websiteSync}`),
        env,
        at: null,
      }),
    ).rejects.toMatchObject({ reason: 'NOT_FOUND' });

    const syncOk = await mutate(env, PATHS.websiteSync, { request_id: REQUEST_ID });
    expect(syncOk.status).toBe(200);
    expectWire(RequestWebsiteSyncResponseSchema, await syncOk.text());
    expect(stub.requestWebsiteSync).toHaveBeenCalledWith(REQUEST_ID, null);

    const syncReused = makeEnv({}, { websiteSync: { ok: false, code: 'request_id_reused' } });
    expect(await reasonOf(await mutate(syncReused.env, PATHS.websiteSync, { request_id: REQUEST_ID }))).toBe(
      'BAD_REQUEST',
    );

    const syncDown = makeEnv(
      {},
      {
        websiteSync: () => {
          throw new Error('do down');
        },
      },
    );
    expect(await reasonOf(await mutate(syncDown.env, PATHS.websiteSync, { request_id: REQUEST_ID }))).toBe(
      'UNAVAILABLE',
    );

    const body = { etag: ATTENTION_ITEM.etag, request_id: REQUEST_ID };
    const dismissed = await mutate(env, PATHS.dismissAttention, body);
    expect(dismissed.status).toBe(200);
    expectWire(AttentionItemSchema, await dismissed.text());
    const restored = await mutate(env, PATHS.restoreAttention, body);
    expect(restored.status).toBe(200);
    expectWire(AttentionItemSchema, await restored.text());

    for (const path of [PATHS.dismissAttention, PATHS.restoreAttention] as const) {
      const reused = makeEnv(
        {},
        {
          dismissAttention: { ok: false, code: 'request_id_reused' },
          restoreAttention: { ok: false, code: 'request_id_reused' },
        },
      );
      const r1 = await mutate(reused.env, path, body);
      expect(r1.status).toBe(400);
      expect(await reasonOf(r1)).toBe('BAD_REQUEST');

      const changed = makeEnv(
        {},
        {
          dismissAttention: { ok: false, code: 'attention_changed' },
          restoreAttention: { ok: false, code: 'attention_changed' },
        },
      );
      const r2 = await mutate(changed.env, path, body);
      expect(r2.status).toBe(409);
      expect(await reasonOf(r2)).toBe('ATTENTION_CHANGED');

      const down = makeEnv(
        {},
        {
          dismissAttention: () => {
            throw new Error('do down');
          },
          restoreAttention: () => {
            throw new Error('do down');
          },
        },
      );
      const r3 = await mutate(down.env, path, body);
      expect(r3.status).toBe(503);
      expect(await reasonOf(r3)).toBe('UNAVAILABLE');
    }
  });
});

describe('HomeState backup', () => {
  it('serves GetBackupStatus and RestoreBackup as writes, maps the refusals, and a running restore to RESTORE_RUNNING', async () => {
    const { env, stub } = makeEnv();
    const status = await call(env, PATHS.backupStatus);
    expect(status.status).toBe(200);
    expectPrivate(status);
    expect(JSON.parse(expectWire(BackupStatusSchema, await status.text()))).toEqual(BACKUP_STATUS);
    const started = await mutate(env, PATHS.restoreBackup, { backup: '' });
    expect(started.status).toBe(200);
    expect(JSON.parse(expectWire(BackupStatusSchema, await started.text()))).toEqual(BACKUP_STATUS);
    expect(stub.restoreBackup).toHaveBeenCalledWith('');
    // A write like every other: Origin and the custom header first.
    const forged = await mutate(env, PATHS.restoreBackup, { backup: '' }, { origin: 'https://elsewhere.example.com' });
    expect(await reasonOf(forged)).toBe('CSRF_FAILED');
    expect(stub.restoreBackup).toHaveBeenCalledTimes(1);
    for (const [code, httpStatus, reason] of [
      ['invalid_backup', 400, 'BAD_REQUEST'],
      ['backup_not_found', 404, 'BACKUP_NOT_FOUND'],
      ['backup_unsupported', 400, 'BACKUP_UNSUPPORTED'],
      ['store_not_empty', 400, 'STORE_NOT_EMPTY'],
      ['restore_running', 400, 'RESTORE_RUNNING'],
    ] as const) {
      const refused = await mutate(makeEnv({}, { restoreBackup: { ok: false, code } }).env, PATHS.restoreBackup, {
        backup: 'backups/2026-11-28T054700Z/',
      });
      expect(refused.status, code).toBe(httpStatus);
      expect(await reasonOf(refused)).toBe(reason);
    }
    // While a restore is unfinished HomeState refuses the views and the writes: RESTORE_RUNNING, never UNAVAILABLE.
    const restoring = makeEnv(
      {},
      {
        view: () => {
          throw new Error(RESTORE_RUNNING);
        },
      },
    );
    const view = await call(restoring.env, PATHS.home);
    expect(view.status).toBe(400);
    expect(await reasonOf(view)).toBe('RESTORE_RUNNING');
  });

  it('serves GetBackupOverview as a read, private and as dashboard.ui.v1 says; RESTORE_RUNNING while a restore is unfinished', async () => {
    const { env, stub } = makeEnv();
    const overview = await call(env, PATHS.backupOverview);
    expect(overview.status).toBe(200);
    expectPrivate(overview);
    expect(JSON.parse(expectWire(BackupOverviewSchema, await overview.text()))).toEqual(BACKUP_OVERVIEW);
    expect(stub.backupOverview).toHaveBeenCalledTimes(1);
    // Another name is not this singleton.
    expect((await call(env, '/api/v1/backupOverviews')).status).toBe(404);
    const restoring = makeEnv(
      {},
      {
        view: () => {
          throw new Error(RESTORE_RUNNING);
        },
      },
    );
    const refused = await call(restoring.env, PATHS.backupOverview);
    expect(refused.status).toBe(400);
    expect(await reasonOf(refused)).toBe('RESTORE_RUNNING');
  });
});

describe('the VPS operations signing key', () => {
  it('serves its public part, and rotates it as a write with a request id and the passkey proof HomeState checks', async () => {
    const { env, stub } = makeEnv();
    const key = await call(env, PATHS.platformOpsKey);
    expect(key.status).toBe(200);
    expectPrivate(key);
    expect(JSON.parse(expectWire(PlatformOpsKeySchema, await key.text()))).toEqual(PLATFORM_OPS_KEY);
    // A write like every other: Origin and the custom header first, then its request id, then HomeState.
    const forged = await mutate(
      env,
      PATHS.rotatePlatformOpsKey,
      { request_id: REQUEST_ID },
      { origin: 'https://elsewhere.example.com' },
    );
    expect(await reasonOf(forged)).toBe('CSRF_FAILED');
    expect(await reasonOf(await mutate(env, PATHS.rotatePlatformOpsKey, {}))).toBe('BAD_REQUEST');
    expect(stub.rotatePlatformOpsKey).not.toHaveBeenCalled();
    // HomeState's refusal of the proof, with its code.
    const refused = await mutate(env, PATHS.rotatePlatformOpsKey, { request_id: REQUEST_ID });
    expect(refused.status).toBe(403);
    expect(parseStatus(403, await refused.clone().json())?.metadata['code']).toBe('passkey_required');
    expect(await reasonOf(refused)).toBe('PASSKEY_REQUIRED');
    expect(stub.rotatePlatformOpsKey).toHaveBeenLastCalledWith(undefined, REQUEST_ID, null);
    // A new key, with the proof passed on as it came.
    const proof = 'B'.repeat(43);
    const next = { ...PLATFORM_OPS_KEY, key_id: 'home_ba9876543210', public_key: 'C'.repeat(43) };
    stub.rotatePlatformOpsKey.mockResolvedValueOnce({ ok: true, key: next });
    const rotated = await mutate(env, PATHS.rotatePlatformOpsKey, { proof, request_id: REQUEST_ID });
    expect(rotated.status).toBe(200);
    expect(JSON.parse(expectWire(PlatformOpsKeySchema, await rotated.text()))).toEqual(next);
    expect(stub.rotatePlatformOpsKey).toHaveBeenLastCalledWith(proof, REQUEST_ID, null);
  });
});

describe('website-sync client', () => {
  it('validates callWebsiteRequest, callWebsiteSyncStatus, and unconfirmedWebsiteRequest', async () => {
    const emptyEnv = {} as unknown as Env;
    expect(await callWebsiteRequest(emptyEnv, REQUEST_ID, false)).toEqual({ ok: false, code: 'unavailable' });
    expect(await callWebsiteSyncStatus(emptyEnv)).toEqual({ ok: false, code: 'unavailable' });
    expect(unconfirmedWebsiteRequest(REQUEST_ID)).toEqual({
      request_id: REQUEST_ID,
      state: 'unconfirmed',
      error_code: 'dispatch_unconfirmed',
    });
    expect(unconfirmedWebsiteRequest(REQUEST_ID, 'timeout')).toEqual({
      request_id: REQUEST_ID,
      state: 'unconfirmed',
      error_code: 'timeout',
    });

    const requestSync = vi.fn();
    const getSyncRequest = vi.fn();
    const getSyncStatus = vi.fn();
    const syncEnv = { WEBSITE_SYNC: { requestSync, getSyncRequest, getSyncStatus } } as unknown as Env;

    // Accepted with both run_id and run_url succeeds via requestSync (lookup=false).
    const accepted = {
      request_id: REQUEST_ID,
      state: 'accepted' as const,
      run_id: '42',
      run_url: 'https://github.com/ziyixi/website/actions/runs/42',
    };
    requestSync.mockResolvedValueOnce(accepted);
    expect(await callWebsiteRequest(syncEnv, REQUEST_ID, false)).toEqual({ ok: true, value: accepted });
    expect(requestSync).toHaveBeenCalledTimes(1);
    expect(getSyncRequest).not.toHaveBeenCalled();

    // Lookup=true calls getSyncRequest; failed state does not require run_id/run_url.
    const failed = { request_id: REQUEST_ID, state: 'failed' as const, error_code: 'cooldown' };
    getSyncRequest.mockResolvedValueOnce(failed);
    expect(await callWebsiteRequest(syncEnv, REQUEST_ID, true)).toEqual({ ok: true, value: failed });
    expect(getSyncRequest).toHaveBeenCalledTimes(1);

    // Accepted without run_id or run_url returns null from conform callback -> invalid_output.
    for (const invalidAccepted of [
      { request_id: REQUEST_ID, state: 'accepted' },
      { request_id: REQUEST_ID, state: 'accepted', run_id: '42' },
      { request_id: REQUEST_ID, state: 'accepted', run_url: 'https://github.com/ziyixi/website/actions/runs/42' },
      {
        request_id: '11111111-2222-4333-8444-555555555555',
        state: 'accepted',
        run_id: '42',
        run_url: 'https://github.com/ziyixi/website/actions/runs/42',
      },
    ]) {
      requestSync.mockResolvedValueOnce(invalidAccepted);
      expect(await callWebsiteRequest(syncEnv, REQUEST_ID, false)).toEqual({ ok: false, code: 'invalid_output' });
    }

    const status = {
      observed_at: '2026-09-29T16:00:00Z',
      next_check_at: '2026-09-30T10:00:00Z',
    };
    getSyncStatus.mockResolvedValueOnce(status);
    expect(await callWebsiteSyncStatus(syncEnv)).toEqual({ ok: true, value: status });
  });
});

describe('the cron handler', () => {
  it('awaits one tick of the HomeState object with the scheduled time', async () => {
    const { env, stub } = makeEnv();
    await worker.scheduled({ scheduledTime: 1_790_000_000_000, cron: '*/30 * * * *', noRetry: () => undefined }, env);
    expect(stub.tick).toHaveBeenCalledWith(1_790_000_000_000);
  });
});
