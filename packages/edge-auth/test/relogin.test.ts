import { describe, expect, it } from 'vitest';
import {
  accessRelogin,
  isPageLoad,
  privateHeaders,
  RELOGIN_COOKIE,
  RELOGIN_WINDOW_SECONDS,
  type AccessRefusal,
} from '../src/index.ts';

const PAGE = { 'sec-fetch-mode': 'navigate', 'sec-fetch-dest': 'document' } as const;
const EXPIRED: AccessRefusal = { failure: 'invalid_token', detail: 'expired' };

function load(
  url = 'https://home.example.org/settings?tab=1',
  headers: Record<string, string> = PAGE,
  method = 'GET',
): Request {
  return new Request(url, { method, headers });
}

describe('isPageLoad', () => {
  it('is a GET the browser navigates a document to', () => {
    expect(isPageLoad(load())).toBe(true);
  });

  it('is not a fetch, an iframe, a prefetch or prerender, another method, or a client without Fetch Metadata', () => {
    expect(isPageLoad(load(undefined, { 'sec-fetch-mode': 'cors', 'sec-fetch-dest': 'empty' }))).toBe(false);
    expect(isPageLoad(load(undefined, { ...PAGE, 'sec-fetch-mode': 'cors' }))).toBe(false);
    expect(isPageLoad(load(undefined, { 'sec-fetch-mode': 'navigate', 'sec-fetch-dest': 'iframe' }))).toBe(false);
    expect(isPageLoad(load(undefined, { ...PAGE, 'sec-purpose': 'prefetch' }))).toBe(false);
    expect(isPageLoad(load(undefined, { ...PAGE, 'sec-purpose': 'prefetch;prerender' }))).toBe(false);
    expect(isPageLoad(load(undefined, PAGE, 'HEAD'))).toBe(false);
    expect(isPageLoad(load(undefined, PAGE, 'POST'))).toBe(false);
    expect(isPageLoad(load(undefined, {}))).toBe(false);
  });
});

describe('accessRelogin', () => {
  it('leaves every request but a refused page load to the app', () => {
    expect(accessRelogin(load(undefined, { 'sec-fetch-mode': 'cors', 'sec-fetch-dest': 'empty' }), EXPIRED)).toBeNull();
    expect(accessRelogin(load(undefined, {}), EXPIRED)).toBeNull();
    for (const failure of ['not_configured', 'dev_bypass_refused', 'keys_unavailable'] as const) {
      expect(accessRelogin(load(), { failure })).toBeNull();
    }
  });

  it('first sends the page back to itself without the Access cookie, marking the attempt', async () => {
    const response = accessRelogin(load(), EXPIRED, 'req-1');
    expect(response?.status).toBe(303);
    expect(response?.headers.get('location')).toBe('https://home.example.org/settings?tab=1');
    expect(response?.headers.getSetCookie()).toEqual([
      'CF_Authorization=; Max-Age=0; Path=/; Secure; HttpOnly; SameSite=None',
      'CF_Authorization=; Max-Age=0; Domain=home.example.org; Path=/; Secure; HttpOnly; SameSite=None',
      `${RELOGIN_COOKIE}=1; Max-Age=${RELOGIN_WINDOW_SECONDS}; Path=/; Secure; HttpOnly; SameSite=Lax`,
    ]);
    for (const [name, value] of Object.entries(privateHeaders())) expect(response?.headers.get(name)).toBe(value);
    expect(await response?.text()).toBe('');
  });

  it('does the same for a missing token', () => {
    expect(accessRelogin(load(), { failure: 'missing_token', detail: 'no_token' })?.status).toBe(303);
  });

  it('never redirects off the host, whatever the path', () => {
    const response = accessRelogin(load('https://home.example.org//evil.example/x'), EXPIRED);
    expect(response?.headers.get('location')).toBe('https://home.example.org//evil.example/x');
    expect(new URL(response?.headers.get('location') ?? '').host).toBe('home.example.org');
  });

  it('answers a page instead when the marked attempt came back refused again, and clears the mark', async () => {
    const request = load(undefined, { ...PAGE, cookie: `a=b; ${RELOGIN_COOKIE}=1` });
    const response = accessRelogin(request, EXPIRED, 'req-2');
    expect(response?.status).toBe(401);
    expect(response?.headers.get('content-type')).toBe('text/html; charset=utf-8');
    expect(response?.headers.get('location')).toBeNull();
    expect(response?.headers.getSetCookie()).toEqual([
      `${RELOGIN_COOKIE}=; Max-Age=0; Path=/; Secure; HttpOnly; SameSite=Lax`,
    ]);
    expect(response?.headers.get('cache-control')).toBe('no-store');
    const html = (await response?.text()) ?? '';
    expect(html).toContain('需要重新登录');
    expect(html).toContain('Access 登录凭据已过期（expired）');
    expect(html).toContain('href="https://home.example.org/settings?tab=1"');
    expect(html).toContain('href="/cdn-cgi/access/logout"');
    expect(html).toContain('请求编号 req-2');
    expect(html).not.toContain('<script');
  });

  it('says so when no detail is known, and escapes what it echoes', async () => {
    const request = load('https://home.example.org/a?first=1&q="><img>', { ...PAGE, cookie: `${RELOGIN_COOKIE}=1` });
    const html = (await accessRelogin(request, { failure: 'invalid_token' }, '<id>')?.text()) ?? '';
    expect(html).toContain('原因：未知原因');
    expect(html).toContain('first=1&#38;q=');
    expect(html).not.toContain('"><img>');
    expect(html).not.toContain('<id>');
    expect(html).toContain('&#60;id&#62;');
  });
});
