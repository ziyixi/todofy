/**
 * The owner's HTTP surface in Node (src/http.ts) without a login: another host is not found, a host without its Access
 * application is unavailable, and the local development bypass reaches the page. Synthetic values only; no network.
 */
import { describe, expect, it, vi } from 'vitest';
import type { Env } from '../src/env.ts';
import { handleRequest } from '../src/http.ts';

const env = (change: Partial<Env> = {}): Env => ({
  PUBLIC_HOST: 'demo.example.test', ACCESS_ISSUER: 'https://synthetic.cloudflareaccess.com',
  ACCESS_OWNER: 'owner@example.com', ...change,
});

describe('the owner surface', () => {
  it('answers only its own host over https', async () => {
    for (const url of ['https://other.example.test/', 'http://demo.example.test/']) {
      expect((await handleRequest(new Request(url), env())).status, url).toBe(404);
    }
  });

  it('is unavailable until the Access application exists, and says only that', async () => {
    vi.spyOn(console, 'log').mockImplementation(() => undefined);
    const response = await handleRequest(new Request('https://demo.example.test/'), env());
    expect(response.status).toBe(503);
    expect(response.headers.get('cache-control')).toContain('no-store');
    expect(await response.text()).toBe('Unavailable');
  });

  it('serves the page to the local owner, and refuses other methods and paths', async () => {
    const local = env({ DEV_AUTH_BYPASS: 'true', ACCESS_AUDIENCE: 'a'.repeat(64) });
    const page = await handleRequest(new Request('http://127.0.0.1:8799/'), local);
    expect(page.status).toBe(200);
    expect(page.headers.get('content-type')).toBe('text/html; charset=utf-8');
    expect(await page.text()).toContain('<h1>');
    const post = await handleRequest(new Request('http://127.0.0.1:8799/', { method: 'POST' }), local);
    expect([post.status, post.headers.get('allow')]).toEqual([405, 'GET, HEAD']);
    expect((await handleRequest(new Request('http://127.0.0.1:8799/missing'), local)).status).toBe(404);
  });
});
