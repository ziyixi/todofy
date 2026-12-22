/**
 * The owner's HTTP surface in Node (src/http.ts) without a login: a host without its Access application is unavailable,
 * the local development bypass reaches the page and the API's target, and a mutation needs the CSRF checks. Synthetic
 * values only; no network.
 */
import { describe, expect, it, vi } from 'vitest';
import type { Env } from '../src/env.ts';
import { handleRequest } from '../src/http.ts';

const forwarded: string[] = [];
const object = {
  idFromName: (name: string) => name,
  get: () => ({
    fetch: (request: Request) => {
      forwarded.push(new URL(request.url).pathname);
      return Promise.resolve(Response.json({}));
    },
  }),
};
const PAGE = '<!doctype html><head></head><div id="root"></div>';
/** The page at / and nothing else, as the assets binding answers it. */
const assets = {
  fetch: (request: Request) =>
    Promise.resolve(
      new URL(request.url).pathname === '/'
        ? new Response(PAGE, { headers: { 'content-type': 'text/html; charset=utf-8' } })
        : new Response('Not found', { status: 404 }),
    ),
};
const env = (change: Partial<Env> = {}): Env => ({
  MONEY: object as unknown as Env['MONEY'],
  ASSETS: assets as unknown as Env['ASSETS'],
  PUBLIC_HOST: 'money.example.test',
  ACCESS_ISSUER: 'https://synthetic.cloudflareaccess.com',
  ACCESS_OWNER: 'owner@example.com',
  ...change,
});
const local = env({ DEV_AUTH_BYPASS: 'true', ACCESS_AUDIENCE: 'a'.repeat(64) });

describe('the owner surface', () => {
  it('answers its build without a login', async () => {
    const response = await handleRequest(new Request('https://money.example.test/health'), env({ BUILD_SHA: 'test' }));
    expect(response.status).toBe(200);
    expect(await response.json()).toMatchObject({ service: 'money', build: 'test' });
  });

  it('is unavailable until the Access application exists, and forwards nothing', async () => {
    vi.spyOn(console, 'log').mockImplementation(() => undefined);
    for (const path of ['/', '/api/v1/ledger']) {
      const response = await handleRequest(new Request(`https://money.example.test${path}`), env());
      expect(response.status, path).toBe(503);
      expect(response.headers.get('cache-control')).toContain('no-store');
      expect(await response.text()).toContain('ACCESS_NOT_CONFIGURED');
    }
    expect(forwarded).toEqual([]);
  });

  it('serves the page to the local owner, and no other path', async () => {
    const page = await handleRequest(new Request('http://127.0.0.1:8800/'), local);
    expect(page.status).toBe(200);
    expect(page.headers.get('content-type')).toBe('text/html; charset=utf-8');
    expect(await page.text()).toContain('<div id="root">');
    expect((await handleRequest(new Request('http://127.0.0.1:8800/missing'), local)).status).toBe(404);
  });

  it('forwards the API to the object, a mutation only with the CSRF checks', async () => {
    vi.spyOn(console, 'log').mockImplementation(() => undefined);
    const read = await handleRequest(new Request('http://127.0.0.1:8800/api/v1/ledger'), local);
    expect(read.status).toBe(200);
    expect(forwarded.splice(0)).toEqual(['/api/v1/ledger']);
    const write = await handleRequest(
      new Request('http://127.0.0.1:8800/api/v1/ledger:import', { method: 'POST', body: '{}' }),
      local,
    );
    expect(write.status).toBe(403);
    expect(forwarded).toEqual([]);
  });
});
