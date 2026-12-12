/**
 * The owner's HTTP surface in Node (src/http.ts) without a login: another host is not found, a host without its Access
 * application is unavailable, and the local development bypass reaches the built site. Synthetic values only; no
 * network.
 */
import { describe, expect, it, vi } from 'vitest';
import type { Env } from '../src/env.ts';
import { handleRequest } from '../src/http.ts';

/** The built site: every path answers the same page, like `not_found_handling = "single-page-application"`. */
const assets = {
  fetch: (request: Request) =>
    Promise.resolve(
      new Response(request.method === 'HEAD' ? null : '<!doctype html><title>组件库</title><div id="root"></div>', {
        headers: { 'content-type': 'text/html; charset=utf-8' },
      }),
    ),
} as unknown as Fetcher;

const env = (change: Partial<Env> = {}): Env => ({
  ASSETS: assets,
  PUBLIC_HOST: 'ui.example.test',
  ACCESS_ISSUER: 'https://synthetic.cloudflareaccess.com',
  ACCESS_OWNER: 'owner@example.com',
  ...change,
});

describe('the owner surface', () => {
  it('answers only its own host over https', async () => {
    for (const url of ['https://other.example.test/', 'http://ui.example.test/']) {
      expect((await handleRequest(new Request(url), env())).status, url).toBe(404);
    }
  });

  it('is unavailable until the Access application exists, and says only that', async () => {
    vi.spyOn(console, 'log').mockImplementation(() => undefined);
    const response = await handleRequest(new Request('https://ui.example.test/'), env());
    expect(response.status).toBe(503);
    expect(response.headers.get('cache-control')).toContain('no-store');
    expect(await response.text()).toBe('Unavailable');
  });

  it('serves the site to the local owner with the strict policy, and refuses writes', async () => {
    const local = env({ DEV_AUTH_BYPASS: 'true', ACCESS_AUDIENCE: 'a'.repeat(64) });
    for (const path of ['/', '/components/button']) {
      const page = await handleRequest(new Request(`http://127.0.0.1:8799${path}`), local);
      expect(page.status, path).toBe(200);
      expect(page.headers.get('content-type')).toBe('text/html; charset=utf-8');
      expect(page.headers.get('content-security-policy')).toContain("script-src 'self'");
      expect(page.headers.get('cache-control')).toContain('no-store');
      expect(await page.text()).toContain('id="root"');
    }
    const post = await handleRequest(new Request('http://127.0.0.1:8799/', { method: 'POST' }), local);
    expect([post.status, post.headers.get('allow')]).toEqual([405, 'GET, HEAD']);
  });
});
