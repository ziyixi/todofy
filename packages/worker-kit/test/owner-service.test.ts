/**
 * A whole owner app from its options (src/owner-service.ts): local development's bypass is the login, and an operation
 * service with synthetic answers is its API. The rules of the login itself are edge-auth's tests.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { OperationSchema, OperationsService } from '@ziyixi/proto/common/operations/v1/operations_pb';
import { ListSettingsResponseSchema, SettingsService } from '@ziyixi/proto/common/settings/v1/settings_pb';
import { create } from '@ziyixi/proto/protobuf';
import { Code, RpcError } from '@ziyixi/proto/rpc-status';
import { DependencyTimeout } from '../src/dependency.ts';
import { objectApi, ownerApi, ownerService, type OwnerCall, type OwnerServiceEnv } from '../src/owner-service.ts';

interface Env extends OwnerServiceEnv {
  readonly fails?: Error;
}

const HOST = 'synthetic.example.com';
const LOCAL = 'http://127.0.0.1:8799';
const env: Env = {
  PUBLIC_HOST: HOST,
  ACCESS_ISSUER: 'https://synthetic.cloudflareaccess.com',
  ACCESS_AUDIENCE: 'a'.repeat(64),
  ACCESS_OWNER: 'owner@example.com',
  BUILD_SHA: 'abc123',
};
const local: Env = { ...env, DEV_AUTH_BYPASS: 'true' };

let calls: OwnerCall<Env>[];
let logs: string[];

const service = ownerService<Env>({
  app: 'synthetic',
  domain: HOST,
  maxBodyBytes: 32,
  reasons: { SYNTHETIC_FULL: { code: Code.RESOURCE_EXHAUSTED, message: 'synthetic is full', zh: '满了' } },
  api: ownerApi(OperationsService, {
    getOperation: (request, call) => {
      calls.push(call);
      return call.env.fails === undefined
        ? Promise.resolve(create(OperationSchema, { name: request.name }))
        : Promise.reject(call.env.fails);
    },
    cancelOperation: (request) => Promise.resolve(create(OperationSchema, { name: request.name, kind: 'cancelled' })),
  }),
  pages: () => ({ fetch: () => Promise.resolve(new Response('page', { headers: { 'content-type': 'text/html' } })) }),
});

const ask = (path: string, init: RequestInit = {}, e: Env = local): Promise<Response> =>
  service.fetch(new Request(`${LOCAL}${path}`, init), e);
const reason = async (response: Response): Promise<unknown> => {
  const body: { error: { details: { reason?: string }[] } } = await response.json();
  return body.error.details.find((detail) => detail.reason !== undefined)?.reason;
};

beforeEach(() => {
  calls = [];
  logs = [];
  vi.spyOn(console, 'log').mockImplementation((line: string) => void logs.push(line));
});
afterEach(() => {
  vi.restoreAllMocks();
});

describe('an owner app from its proto', () => {
  it('answers its own host only, with /health before the login and nothing else', async () => {
    for (const url of ['https://other.example.com/health', `http://${HOST}/health`]) {
      expect((await service.fetch(new Request(url), env)).status, url).toBe(404);
    }
    const health = await service.fetch(new Request(`https://${HOST}/health`), env);
    expect(await health.json()).toEqual({ service: 'synthetic', status: 'ok', build: 'abc123' });
    const refused = await service.fetch(new Request(`https://${HOST}/api/v1/operations/one`), env);
    expect([refused.status, await reason(refused)]).toEqual([401, 'UNAUTHORIZED']);
    expect(calls).toEqual([]);
  });

  it('gives a handler the request, its ID and the env, and answers its message', async () => {
    const response = await ask('/api/v1/operations/one');
    expect([response.status, await response.json()]).toEqual([200, { name: 'operations/one' }]);
    expect(response.headers.get('cache-control')).toContain('no-store');
    expect(calls[0]?.env).toBe(local);
    expect(calls[0]?.requestId).toMatch(/^[0-9a-f]{16}$/);
  });

  it("answers the app's own reasons with their text, and an unknown path as not found", async () => {
    const fails = new RpcError(Code.RESOURCE_EXHAUSTED, 'SYNTHETIC_FULL', 'the developer text');
    const full = await ask('/api/v1/operations/one', {}, { ...local, fails });
    expect([full.status, await reason(full)]).toEqual([429, 'SYNTHETIC_FULL']);
    expect((await ask('/api/v1/nothing')).status).toBe(404);
  });

  it('asks for a repeat after a dependency was too slow, and never after a bug', async () => {
    for (const [fails, status, why] of [
      [new DependencyTimeout('database', 5000), 503, 'UNAVAILABLE'],
      [new TypeError('a bug'), 500, 'INTERNAL'],
    ] as const) {
      const response = await ask('/api/v1/operations/one', {}, { ...local, fails });
      expect([response.status, await reason(response)]).toEqual([status, why]);
    }
  });

  it('checks a mutation before the handler: Origin, CSRF and the size of its body', async () => {
    const post = (headers: Record<string, string>, body = '{}'): Promise<Response> =>
      ask('/api/v1/operations/one:cancel', { method: 'POST', headers, body });
    const refused = await post({ 'content-type': 'application/json' });
    expect([refused.status, await reason(refused)]).toEqual([403, 'CSRF_FAILED']);
    const headers = { origin: LOCAL, 'content-type': 'application/json', 'x-csrf-token': '1' };
    const large = await post({ ...headers, 'content-length': '33' }, JSON.stringify({ a: 'b'.repeat(25) }));
    expect(large.status).toBe(400);
    expect(await (await post(headers)).json()).toEqual({ name: 'operations/one', kind: 'cancelled' });
  });

  it('serves the pages for every other path, and an app without an API has none', async () => {
    expect(await (await ask('/anything')).text()).toBe('page');
    const pages = ownerService<Env>({ app: 'synthetic', domain: HOST, pages: () => ({ fetch: () => ask('/') }) });
    const none = await pages.fetch(new Request(`${LOCAL}/api/v1/operations/one`), local);
    expect([none.status, await reason(none)]).toEqual([404, 'NOT_FOUND']);
    expect((await pages.fetch(new Request(`${LOCAL}/`), local)).status).toBe(200);
  });

  it('lets a Durable Object answer the API, with what the object gives its handlers', async () => {
    const reasons = { CLOSED: { code: Code.UNAVAILABLE, message: 'closed', zh: '关了' } };
    const api = { domain: HOST, maxBodyBytes: 32, reasons };
    const seen: unknown[] = [];
    const answer = objectApi<{ readonly names: readonly string[] }>(
      api,
      ownerApi(
        OperationsService,
        {
          getOperation: ({ name }, call) => {
            seen.push([call.env.names, call.requestId]);
            return Promise.resolve(create(OperationSchema, { name }));
          },
          cancelOperation: ({ name }) => Promise.resolve(create(OperationSchema, { name })),
        },
        {
          ready: ({ env: { names } }) => {
            if (names.length === 0) throw new RpcError(Code.UNAVAILABLE, 'CLOSED', 'closed');
          },
        },
      ),
    );
    let names = ['one', 'two'];
    let reached = 0;
    const object = {
      fetch: (request: Request) => {
        reached += 1;
        return answer(request, { names });
      },
    };
    const app = ownerService<Env>({ ...api, app: 'synthetic', api: { object: () => object }, pages: () => object });
    const get = (path: string) => app.fetch(new Request(`${LOCAL}/api/v1/${path}`), local);
    expect(await (await get('operations/a')).json()).toEqual({ name: 'operations/a' });
    expect(seen).toEqual([[['one', 'two'], expect.stringMatching(/^[0-9a-f]{16}$/)]]);
    expect((await get('nothing')).status).toBe(404);
    // The Worker refuses a body whose length is over the app's limit, the object one that came without a length.
    const cancel = (length: object, body: string) => {
      const headers = { origin: LOCAL, 'content-type': 'application/json', 'x-csrf-token': '1', ...length };
      return app.fetch(new Request(`${LOCAL}/api/v1/operations/a:cancel`, { method: 'POST', headers, body }), local);
    };
    reached = 0;
    expect([(await cancel({ 'content-length': '33' }, '{}'.padEnd(33))).status, reached]).toEqual([400, 0]);
    expect([(await cancel({}, '{}'.padEnd(33))).status, reached]).toEqual([400, 1]);
    expect([(await cancel({}, '{}'.padEnd(32))).status, reached]).toEqual([200, 2]);
    names = [];
    const closed = await get('operations/a');
    expect([closed.status, await reason(closed)]).toEqual([503, 'CLOSED']);
  });

  it("answers another program's paths before the login, the app's own after it, and reads the app's errors", async () => {
    const full = new RpcError(Code.RESOURCE_EXHAUSTED, 'SYNTHETIC_FULL', 'full');
    const app = ownerService<Env>({
      app: 'synthetic',
      domain: HOST,
      csp: "default-src 'self'",
      api: ownerApi(
        OperationsService,
        {
          getOperation: () => Promise.reject(new Error('full')),
          cancelOperation: () => Promise.reject(new Error('?')),
        },
        { refusal: (error) => (error instanceof Error && error.message === 'full' ? full : undefined) },
      ),
      pages: () => ({ fetch: () => Promise.resolve(new Response('page')) }),
      machine: ({ url }) =>
        Promise.resolve(url.pathname === '/api/machine' ? { response: new Response('machine') } : undefined),
      owner: ({ url }) => Promise.resolve(url.pathname === '/file' ? { response: new Response('file') } : undefined),
    });
    const get = (path: string, e = local) =>
      app.fetch(new Request(`${e === local ? LOCAL : `https://${HOST}`}${path}`), e);
    const machine = await get('/api/machine', env);
    expect([await machine.text(), machine.headers.get('content-security-policy')]).toEqual([
      'machine',
      "default-src 'self'",
    ]);
    // On another host they are nobody's, and only the word `true` turns local development on.
    for (const DEV_AUTH_BYPASS of ['', 'false', '1'])
      expect(
        (await app.fetch(new Request('https://other.example.com/api/machine'), { ...env, DEV_AUTH_BYPASS })).status,
      ).toBe(404);
    expect((await get('/file', env)).status).toBe(401);
    expect(await (await get('/file')).text()).toBe('file');
    const refused = await get('/api/v1/operations/one');
    expect([refused.status, await reason(refused)]).toEqual([429, 'SYNTHETIC_FULL']);
    const other = await app.fetch(
      new Request(`${LOCAL}/api/v1/operations/one:cancel`, {
        method: 'POST',
        headers: { origin: LOCAL, 'content-type': 'application/json', 'x-csrf-token': '1' },
        body: '{}',
      }),
      local,
    );
    expect([other.status, await reason(other)]).toEqual([500, 'INTERNAL']);
  });

  it('answers several services, and checks a mutation where it knows the method and before it reads the body', async () => {
    const operations = ownerApi<typeof OperationsService.method, Env>(OperationsService, {
      getOperation: (request) => Promise.resolve(create(OperationSchema, { name: request.name })),
      cancelOperation: (request) => Promise.resolve(create(OperationSchema, { name: request.name })),
    });
    const settings = ownerApi<typeof SettingsService.method, Env>(SettingsService, {
      listSettings: () => Promise.resolve(create(ListSettingsResponseSchema, { nextPageToken: 'more' })),
    });
    const pages = () => ({ fetch: () => Promise.resolve(new Response('page')) });
    const app = ownerService<Env>({
      app: 'synthetic',
      domain: HOST,
      maxBodyBytes: 32,
      api: [operations, settings],
      pages,
    });
    const send = (path: string, init: RequestInit = {}) =>
      app.fetch(new Request(`${LOCAL}/api/v1/${path}`, init), local);
    expect(await (await send('operations/a')).json()).toEqual({ name: 'operations/a' });
    expect(await (await send('settings')).json()).toEqual({ next_page_token: 'more' });
    // None of these carries the CSRF header: a path or a method that is not there is refused before it is asked for.
    const refused = [];
    for (const path of ['nothing', 'operations/a', 'operations/a:cancel'])
      refused.push((await send(path, { method: 'POST', body: '{}' })).status);
    expect(refused).toEqual([404, 405, 403]);
    // A body without a length is read up to the limit only.
    const headers = { origin: LOCAL, 'content-type': 'application/json', 'x-csrf-token': '1' };
    let sent = 0;
    const body = new ReadableStream({
      pull: (controller) => {
        controller.enqueue(new Uint8Array(16).fill(32));
        if ((sent += 1) === 100) controller.close();
      },
    });
    const large = await send('operations/a:cancel', { method: 'POST', headers, body, duplex: 'half' } as RequestInit);
    expect([large.status, sent < 10]).toEqual([400, true]);
  });

  it('logs why a path or a login was refused', async () => {
    expect((await ask('/api/unknown')).status).toBe(404);
    await service.fetch(new Request(`https://${HOST}/api/v1/operations/one`), env);
    const [missing, refused] = logs.map((line): unknown => JSON.parse(line));
    expect(missing).toMatchObject({ status: 404, reason: 'NOT_FOUND' });
    expect(refused).toMatchObject({ status: 401, reason: 'UNAUTHORIZED' });
  });

  it('names the settings that keep an owner request from being verified', () => {
    expect(service.accessProblems(env)).toEqual([]);
    expect(service.accessProblems({ ...env, ACCESS_AUDIENCE: '' })).toEqual(['access_audience']);
    expect(logs).toEqual([]);
  });
});
