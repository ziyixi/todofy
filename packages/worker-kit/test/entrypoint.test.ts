/** An app's API behind a binding (src/entrypoint.ts): what each access opens, in Node. */
import { describe, expect, it, vi } from 'vitest';

vi.mock('cloudflare:workers', () => ({
  WorkerEntrypoint: class {
    readonly ctx: unknown;
    readonly env: unknown;
    constructor(ctx: unknown, env: unknown) {
      this.ctx = ctx;
      this.env = env;
    }
  },
}));

import { Code, RpcError } from '@ziyixi/proto/rpc-status';
import { apiEntrypoint, type ApiEntrypointOptions } from '../src/entrypoint.ts';
import type { FetchTarget, RouteContext } from '../src/front-door.ts';

const URL_OF_IT = 'https://demo.internal/api/v1/things';

/** The answer of an entrypoint bound with `access`, whose object is `target`; its status, reason and body. */
async function ask(
  access: unknown,
  request: Request,
  target: FetchTarget,
  options: Partial<ApiEntrypointOptions<FetchTarget>> = {},
): Promise<[number, unknown]> {
  const Api = apiEntrypoint<FetchTarget>({ domain: 'demo.example.com', object: (env) => env, ...options });
  const context = { props: { access } } as unknown as ExecutionContext;
  const response = await new Api(context, target).fetch(request);
  expect(response.headers.get('cache-control')).toContain('no-store');
  const body: { error?: { details: { reason?: string }[] } } = await response.json();
  return [response.status, body.error?.details.find(({ reason }) => reason !== undefined)?.reason ?? body];
}

/** An object that says what reached it. */
const object: FetchTarget = {
  fetch: async (request) =>
    Response.json({ method: request.method, id: request.headers.get('x-request-id'), body: await request.text() }),
};
const get = (url = URL_OF_IT): Request => new Request(url, { headers: { 'x-request-id': 'from outside' } });
const post = (): Request => new Request(URL_OF_IT, { method: 'POST', body: '{"a":1}' });

describe('an API behind a binding', () => {
  it('passes a read on with a request ID of its own', async () => {
    for (const access of ['read', 'read-write'])
      expect(await ask(access, get(), object)).toEqual([
        200,
        { method: 'GET', id: expect.stringMatching(/^[0-9a-f]{16}$/) as string, body: '' },
      ]);
  });

  it('passes a change on only where the binding opens changes', async () => {
    expect(await ask('read-write', post(), object)).toMatchObject([200, { method: 'POST', body: '{"a":1}' }]);
    expect((await ask('read', post(), object))[1]).toBe('METHOD_NOT_ALLOWED');
  });

  it('opens nothing to a binding that names no access, and only the API to any', async () => {
    for (const access of [undefined, 'admin', true])
      expect(await ask(access, get(), object)).toEqual([401, 'UNAUTHORIZED']);
    expect(await ask('read', get('https://demo.internal/files/one'), object)).toEqual([404, 'NOT_FOUND']);
  });

  it('opens a shared resource outside the prefix, and names the request as its object reads it', async () => {
    const options = { prefix: '/api/v2/', mixins: ['/api/v1/things'], requestIdHeader: 'x-demo-id' };
    const named: FetchTarget = { fetch: ({ headers }) => Promise.resolve(Response.json(headers.get('x-demo-id'))) };
    expect(await ask('read', get(), named, options)).toEqual([200, expect.stringMatching(/^[0-9a-f]{16}$/)]);
    expect((await ask('read', get(`${URL_OF_IT}:count`), named, options))[0]).toBe(200);
    expect((await ask('read', get(`${URL_OF_IT}/one`), named, options))[0]).toBe(404);
  });

  it("answers the page's files itself, without the proof a page has to bring", async () => {
    const owner = vi.fn(({ url, bound, request, fail, methodNotAllowed }: RouteContext<FetchTarget>) => {
      if (!url.pathname.startsWith('/files/')) return Promise.resolve(undefined);
      if (request.method !== 'GET') return Promise.resolve(methodNotAllowed('GET'));
      if (url.pathname.endsWith('/gone')) return Promise.resolve(fail(new RpcError(Code.NOT_FOUND, 'NOT_FOUND', '')));
      return Promise.resolve({ response: Response.json({ bound }) });
    });
    const file = 'https://demo.internal/files/one';
    expect(await ask('read', get(file), object, { owner })).toEqual([200, { bound: true }]);
    expect(await ask('read', get(`${file}/gone`), object, { owner })).toEqual([404, 'NOT_FOUND']);
    const sent = new Request(file, { method: 'PUT', body: 'x' });
    expect(await ask('read-write', sent, object, { owner })).toEqual([405, 'METHOD_NOT_ALLOWED']);
    expect((await ask('read', get(), object, { owner }))[0]).toBe(200);
    // What the binding does not open does not reach it.
    owner.mockClear();
    expect((await ask('read', new Request(file, { method: 'PUT', body: 'x' }), object, { owner }))[0]).toBe(405);
    expect((await ask(undefined, get(file), object, { owner }))[0]).toBe(401);
    expect(owner).not.toHaveBeenCalled();
  });

  it('is unavailable while the object does not answer', async () => {
    const gone: FetchTarget = { fetch: () => Promise.reject(new Error('the object was reset')) };
    expect(await ask('read', get(), gone)).toEqual([503, 'UNAVAILABLE']);
  });
});
