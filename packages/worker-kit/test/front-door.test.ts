/** The front door with synthetic owner checks, a recording object and recording assets (no network, no real JWT). */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { AccessFailure, OwnerAuthentication } from '@ziyixi/edge-auth';
import { Code, RpcError, statusBody } from '@ziyixi/proto/rpc-status';
import {
  IMMUTABLE,
  createFrontDoor,
  newRequestId,
  type FrontDoorOptions,
  type FrontDoorReason,
  type Routed,
} from '../src/index.ts';

interface Env {
  readonly login: OwnerAuthentication;
  readonly csrf: 'ok' | 'failed';
  readonly manualAlarms: boolean;
  readonly objectFails?: boolean;
  readonly assetsFail?: boolean;
}

const REASONS: Readonly<Record<FrontDoorReason, { code: Code; message: string }>> = {
  UNAUTHORIZED: { code: Code.UNAUTHENTICATED, message: 'no valid login' },
  ACCESS_NOT_CONFIGURED: { code: Code.UNAVAILABLE, message: 'access settings incomplete' },
  CSRF_FAILED: { code: Code.PERMISSION_DENIED, message: 'csrf failed' },
  BAD_REQUEST: { code: Code.INVALID_ARGUMENT, message: 'bad request' },
  NOT_FOUND: { code: Code.NOT_FOUND, message: 'no such resource' },
  METHOD_NOT_ALLOWED: { code: Code.UNIMPLEMENTED, message: 'method not allowed' },
  UNAVAILABLE: { code: Code.UNAVAILABLE, message: 'unavailable' },
};

const OWNER: OwnerAuthentication = { ok: true, owner: 'owner@example.com', bypassed: false };
const BYPASSED: OwnerAuthentication = { ok: true, owner: 'owner@example.com', bypassed: true };
const env = (overrides: Partial<Env> = {}): Env => ({ login: OWNER, csrf: 'ok', manualAlarms: false, ...overrides });

let forwarded: Request[];
let clock: { set: number[]; steps: number[] };
let logs: string[];

function frontDoor(
  extra: Partial<FrontDoorOptions<Env>> = {},
  mixins?: readonly string[],
): (request: Request, env: Env) => Promise<Response> {
  return createFrontDoor<Env>({
    service: 'synthetic',
    build: () => 'abc123',
    authenticate: (_request, e) => Promise.resolve(e.login),
    checkCsrf: (_request, e) => Promise.resolve(e.csrf),
    reasons: REASONS,
    errorResponse: (error, requestId, head) => {
      const body = statusBody(error, { domain: 'synthetic.example.com', requestId });
      const response = new Response(head ? null : JSON.stringify(body), {
        status: error.httpStatus,
        headers: { 'content-type': 'application/json' },
      });
      for (const [name, value] of Object.entries(error.headers)) response.headers.set(name, value);
      return response;
    },
    api: {
      prefix: '/api/v2/',
      maxBodyBytes: 16,
      requestIdHeader: 'x-synthetic-request-id',
      dropHeaders: ['x-synthetic-private'],
      ...(mixins === undefined ? {} : { mixins }),
      target: (e) => ({
        fetch: (request) => {
          if (e.objectFails === true) return Promise.reject(new Error('object down'));
          forwarded.push(request);
          return Promise.resolve(Response.json({ answered: true }));
        },
      }),
    },
    assets: (e) => ({
      fetch: (request: Request) => {
        if (e.assetsFail === true) return Promise.reject(new Error('assets down'));
        const path = new URL(request.url).pathname;
        const type = path.endsWith('.js') ? 'text/javascript' : 'text/html; charset=utf-8';
        return Promise.resolve(new Response('file', { headers: { 'content-type': type } }));
      },
    }),
    devClock: (e) =>
      e.manualAlarms
        ? {
            setClock: (now) => {
              clock.set.push(now);
              return Promise.resolve();
            },
            step: (now) => {
              clock.steps.push(now);
              return Promise.resolve({ stepped: now });
            },
          }
        : null,
    ...extra,
  });
}

async function reason(response: Response): Promise<string> {
  const body = await response.json<{ error: { details: { reason?: string }[] } }>();
  return body.error.details.find((detail) => detail.reason !== undefined)?.reason ?? '';
}

beforeEach(() => {
  forwarded = [];
  clock = { set: [], steps: [] };
  logs = [];
  vi.spyOn(console, 'log').mockImplementation((line: string) => {
    logs.push(line);
  });
});

afterEach(() => {
  vi.restoreAllMocks();
});

describe('createFrontDoor', () => {
  it('answers /health without the login and refuses other methods with Allow', async () => {
    const handle = frontDoor();
    const health = await handle(
      new Request('https://app.example.com/health'),
      env({ login: { ok: false, failure: 'missing_token' } }),
    );
    expect(health.status).toBe(200);
    expect(await health.json()).toEqual({ service: 'synthetic', status: 'ok', build: 'abc123' });
    expect(health.headers.get('cache-control')).toBe('no-store');
    expect(health.headers.get('content-security-policy')).toContain("frame-ancestors 'none'");
    expect((await handle(new Request('https://app.example.com/health', { method: 'HEAD' }), env())).status).toBe(200);
    const post = await handle(new Request('https://app.example.com/health', { method: 'POST' }), env());
    expect(post.status).toBe(405);
    expect(post.headers.get('allow')).toBe('GET, HEAD');
    expect(await reason(post)).toBe('METHOD_NOT_ALLOWED');
    expect(logs.map((line) => JSON.parse(line) as Record<string, unknown>)).toEqual([
      { request_id: expect.stringMatching(/^[0-9a-f]{16}$/) as unknown, status: 405, reason: 'METHOD_NOT_ALLOWED' },
    ]);
  });

  it('maps each login failure, and sends a refused page load to Access again', async () => {
    const handle = frontDoor();
    const api = new Request('https://app.example.com/api/v2/items');
    const missing = await handle(api, env({ login: { ok: false, failure: 'missing_token' } }));
    expect([missing.status, await reason(missing)]).toEqual([401, 'UNAUTHORIZED']);
    const keys = await handle(api, env({ login: { ok: false, failure: 'keys_unavailable' } }));
    expect([keys.status, await reason(keys)]).toEqual([503, 'UNAVAILABLE']);
    const config = await handle(api, env({ login: { ok: false, failure: 'not_configured' } }));
    expect([config.status, await reason(config)]).toEqual([503, 'ACCESS_NOT_CONFIGURED']);
    const page = new Request('https://app.example.com/settings', {
      headers: { 'sec-fetch-mode': 'navigate', 'sec-fetch-dest': 'document' },
    });
    const relogin = await handle(page, env({ login: { ok: false, failure: 'invalid_token' } }));
    expect([relogin.status, relogin.headers.get('location')]).toEqual([303, page.url]);
    expect(relogin.headers.get('content-security-policy')).toContain("default-src 'self'");
    expect(forwarded).toEqual([]);
  });

  it('answers nothing but /health before the login', async () => {
    const owned = vi.fn(() => Promise.resolve({ response: new Response('owned') }));
    const fetch = vi.fn(() => Promise.resolve(new Response('file')));
    const handle = frontDoor({ owner: owned, assets: () => ({ fetch }) }, ['/api/v1/backupStatus']);
    const failures: AccessFailure[] = ['invalid_token', 'keys_unavailable', 'not_configured', 'dev_bypass_refused'];
    for (const failure of failures)
      for (const path of [
        '/',
        '/assets/app-1a2b.js',
        '/healthz',
        '/health/',
        '/api/v2/items',
        '/api/v1/backupStatus',
      ]) {
        const response = await handle(
          new Request(`https://app.example.com${path}`),
          env({ login: { ok: false, failure }, manualAlarms: true }),
        );
        expect(response.status, `${failure} ${path}`).toBe(failure === 'invalid_token' ? 401 : 503);
      }
    expect(owned).not.toHaveBeenCalled();
    expect(fetch).not.toHaveBeenCalled();
    expect(forwarded).toEqual([]);
  });

  it('logs which check refused a login, and nothing of the request', async () => {
    const refused = { ok: false, failure: 'invalid_token', detail: 'expired' } as const;
    await frontDoor()(new Request('https://app.example.com/api/v2/items?private=1'), env({ login: refused }));
    expect(logs.map((line) => JSON.parse(line) as unknown)).toEqual([
      { request_id: expect.any(String) as unknown, status: 401, reason: 'UNAUTHORIZED', detail: 'expired' },
    ]);
  });

  it('forwards the API with the request ID and without the dropped headers', async () => {
    const handle = frontDoor();
    const response = await handle(
      new Request('https://app.example.com/api/v2/items?page=2', {
        headers: { 'x-synthetic-private': 'forged', 'x-synthetic-request-id': 'forged', 'x-other': 'kept' },
      }),
      env(),
    );
    expect(await response.json()).toEqual({ answered: true });
    expect(response.headers.get('x-content-type-options')).toBe('nosniff');
    const [request] = forwarded;
    expect(request?.url).toBe('https://app.example.com/api/v2/items?page=2');
    expect(request?.headers.get('x-synthetic-request-id')).toMatch(/^[0-9a-f]{16}$/);
    expect(request?.headers.get('x-synthetic-private')).toBeNull();
    expect(request?.headers.get('x-other')).toBe('kept');
    await handle(new Request('https://app.example.com/api/v2'), env());
    expect(forwarded).toHaveLength(2);
    const post = await handle(
      new Request('https://app.example.com/api/v2/items', { method: 'POST', body: '{"a":1}' }),
      env(),
    );
    expect(post.status).toBe(200);
    expect(await forwarded[2]?.text()).toBe('{"a":1}');
    expect(logs).toEqual([]);
  });

  it('checks CSRF and the body size before the body is read, and maps a failed object to UNAVAILABLE', async () => {
    const handle = frontDoor();
    const mutation = (body: string, method = 'POST'): Request =>
      new Request('https://app.example.com/api/v2/items', {
        method,
        body,
        headers: { 'content-length': String(body.length) },
      });
    for (const method of ['POST', 'PUT', 'PATCH', 'DELETE']) {
      const csrf = await handle(mutation('{}', method), env({ csrf: 'failed' }));
      expect([csrf.status, await reason(csrf)], method).toEqual([403, 'CSRF_FAILED']);
    }
    const large = await handle(mutation('x'.repeat(17)), env());
    const body = await large.json<{ error: { message: string } }>();
    expect([large.status, body.error.message]).toEqual([400, 'the request body is too large']);
    const down = await handle(mutation('{}'), env({ objectFails: true }));
    expect([down.status, await reason(down)]).toEqual([503, 'UNAVAILABLE']);
    expect(forwarded).toEqual([]);
    // A body of just the limit goes on, whatever the method.
    expect((await handle(mutation('x'.repeat(16), 'DELETE'), env())).status).toBe(200);
    expect(await forwarded[0]?.text()).toBe('x'.repeat(16));
  });

  it('answers NOT_FOUND for any other /api path', async () => {
    const handle = frontDoor();
    for (const path of ['/api', '/api/v1/items', '/api/v20']) {
      const response = await handle(new Request(`https://app.example.com${path}`), env());
      expect([response.status, await reason(response)]).toEqual([404, 'NOT_FOUND']);
    }
  });

  it("runs the app's own routes: before the login, then after it and before the API", async () => {
    const machine = async ({ url }: { url: URL }): Promise<Routed | undefined> =>
      Promise.resolve(
        url.pathname.startsWith('/api/machine/') ? { response: new Response('machine'), reason: 'MACHINE' } : undefined,
      );
    const retired = async ({
      url,
      fail,
    }: {
      url: URL;
      fail: (error: RpcError) => Routed;
    }): Promise<Routed | undefined> =>
      Promise.resolve(
        url.pathname.startsWith('/api/v1/')
          ? fail(new RpcError(Code.FAILED_PRECONDITION, 'RELOAD_REQUIRED', 'reload', { httpStatus: 410 }))
          : undefined,
      );
    const handle = frontDoor({ beforeLogin: machine, owner: retired });
    const refused = env({ login: { ok: false, failure: 'missing_token' } });
    expect(await (await handle(new Request('https://app.example.com/api/machine/feed'), refused)).text()).toBe(
      'machine',
    );
    const old = await handle(
      new Request('https://app.example.com/api/v1/items', { method: 'POST' }),
      env({ csrf: 'failed' }),
    );
    expect([old.status, await reason(old)]).toEqual([410, 'RELOAD_REQUIRED']);
    const unauthenticatedOld = await handle(new Request('https://app.example.com/api/v1/items'), refused);
    expect(await reason(unauthenticatedOld)).toBe('UNAUTHORIZED');
    expect(logs.map((line) => (JSON.parse(line) as { reason: string }).reason)).toEqual([
      'MACHINE',
      'RELOAD_REQUIRED',
      'UNAUTHORIZED',
    ]);
  });

  it("forwards a mixin's resource outside the prefix like the API, ahead of the app's own routes", async () => {
    const retired = async ({
      url,
      fail,
    }: {
      url: URL;
      fail: (error: RpcError) => Routed;
    }): Promise<Routed | undefined> =>
      Promise.resolve(
        url.pathname.startsWith('/api/v1/')
          ? fail(new RpcError(Code.FAILED_PRECONDITION, 'RELOAD_REQUIRED', 'reload', { httpStatus: 410 }))
          : undefined,
      );
    const handle = frontDoor({ owner: retired }, ['/api/v1/backupStatus']);
    expect(await (await handle(new Request('https://app.example.com/api/v1/backupStatus'), env())).json()).toEqual({
      answered: true,
    });
    const post = (path: string, e: Env) =>
      handle(
        new Request(`https://app.example.com${path}`, {
          method: 'POST',
          headers: { 'content-type': 'application/json' },
          body: '{}',
        }),
        e,
      );
    expect((await post('/api/v1/backupStatus:restoreBackup', env())).status).toBe(200);
    expect(await reason(await post('/api/v1/backupStatus:restoreBackup', env({ csrf: 'failed' })))).toBe('CSRF_FAILED');
    expect(forwarded.map((request) => new URL(request.url).pathname)).toEqual([
      '/api/v1/backupStatus',
      '/api/v1/backupStatus:restoreBackup',
    ]);
    // Only the resource and its methods: a longer name or a child is the retired version's.
    for (const path of ['/api/v1/backupStatuses', '/api/v1/backupStatus/x'])
      expect((await handle(new Request(`https://app.example.com${path}`), env())).status).toBe(410);
  });

  it('moves the development clock only for a bypassed request with manual alarms on', async () => {
    const handle = frontDoor();
    const step = new Request('http://127.0.0.1:8787/__dev/step?now=1000', { method: 'POST' });
    expect(await (await handle(step, env({ login: BYPASSED, manualAlarms: true }))).json()).toEqual({ stepped: 1000 });
    const set = await handle(
      new Request('http://127.0.0.1:8787/__dev/clock?now=2000', { method: 'POST' }),
      env({ login: BYPASSED, manualAlarms: true }),
    );
    expect(await set.json()).toEqual({ clock: 2000 });
    const bad = await handle(
      new Request('http://127.0.0.1:8787/__dev/clock?now=x', { method: 'POST' }),
      env({ login: BYPASSED, manualAlarms: true }),
    );
    expect(bad.status).toBe(400);
    expect(clock).toEqual({ set: [2000], steps: [1000] });
    // Without the bypass or the switch the path is the UI's: a POST is refused, a GET is a page.
    expect(
      (
        await handle(
          new Request('http://127.0.0.1:8787/__dev/step?now=1', { method: 'POST' }),
          env({ manualAlarms: true }),
        )
      ).status,
    ).toBe(405);
    expect((await handle(new Request('http://127.0.0.1:8787/__dev/step?now=1'), env({ login: BYPASSED }))).status).toBe(
      200,
    );
    expect(clock.steps).toEqual([1000]);
  });

  it('serves the UI: hashed assets cacheable, pages no-store, other methods refused, a failed binding unavailable', async () => {
    const handle = frontDoor();
    const script = await handle(new Request('https://app.example.com/assets/app-1a2b.js'), env());
    expect(script.headers.get('cache-control')).toBe(IMMUTABLE);
    const page = await handle(new Request('https://app.example.com/settings'), env());
    expect([page.status, page.headers.get('cache-control')]).toEqual([200, 'no-store']);
    const htmlUnderAssets = await handle(new Request('https://app.example.com/assets/index.html'), env());
    expect(htmlUnderAssets.headers.get('cache-control')).toBe('no-store');
    const gone = frontDoor({ assets: () => ({ fetch: () => Promise.resolve(new Response('gone', { status: 404 })) }) });
    const missing = await gone(new Request('https://app.example.com/assets/old-9f8e.js'), env());
    expect([missing.status, missing.headers.get('cache-control')]).toEqual([404, 'no-store']);
    const head = await handle(new Request('https://app.example.com/settings', { method: 'HEAD' }), env());
    expect(head.status).toBe(200);
    const put = await handle(new Request('https://app.example.com/settings', { method: 'PUT', body: 'x' }), env());
    expect([put.status, put.headers.get('allow')]).toEqual([405, 'GET, HEAD']);
    const down = await handle(new Request('https://app.example.com/settings'), env({ assetsFail: true }));
    expect([down.status, await reason(down)]).toEqual([503, 'UNAVAILABLE']);
  });

  it('lets an app route name the cache-control of a file that is no owner data', async () => {
    const kept = frontDoor({
      owner: ({ url }) =>
        Promise.resolve(
          url.pathname === '/sw.js' ? { response: new Response('worker'), cacheControl: 'no-cache' } : undefined,
        ),
    });
    const worker = await kept(new Request('https://app.example.com/sw.js'), env());
    expect(worker.headers.get('cache-control')).toBe('no-cache');
    expect(worker.headers.get('x-content-type-options')).toBe('nosniff');
    const page = await kept(new Request('https://app.example.com/'), env());
    expect(page.headers.get('cache-control')).toBe('no-store');
  });
});

describe('newRequestId', () => {
  it('is 16 lowercase hex characters and differs between calls', () => {
    expect(newRequestId()).toMatch(/^[0-9a-f]{16}$/);
    expect(newRequestId()).not.toBe(newRequestId());
  });
});
