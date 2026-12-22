/** The page's own files in workerd: what makes it an app that starts without a network. */
import { STRICT_CSP } from '@ziyixi/edge-auth';
import { expect, it } from 'vitest';
import { PAGE, withPiano } from './harness.ts';

it('serves each file as what it is, and never the page in place of one', () =>
  withPiano(async (piano) => {
    const get = async (url: string) => {
      const answer = await piano.fetch(url);
      const type = answer.headers.get('content-type');
      return [answer.status, type, answer.headers.get('cache-control'), await answer.text()];
    };
    expect(await get('/sw.js')).toEqual([200, 'text/javascript', 'no-cache', 'self.skipWaiting()']);
    const manifest = [200, 'application/manifest+json', 'no-store', '{"name":"piano"}'];
    expect(await get('/manifest.webmanifest')).toEqual(manifest);
    expect((await get('/icons/180.png')).slice(0, 3)).toEqual([200, 'image/png', 'no-store']);
    const [status, type, cached] = await get('/assets/index-abc123.js');
    expect([status, type]).toEqual([200, 'text/javascript']);
    expect(cached).toContain('immutable');
    for (const missing of ['/assets/index-old.js', '/icons/none.png', '/offline.json', '/sw.js.map'])
      expect((await get(missing))[0], missing).toBe(404);
    expect((await piano.fetch('/sw.js', { method: 'POST', body: '{}' })).status).toBe(405);
    for (const view of ['/', '/index.html', '/pieces/some-piece']) expect((await get(view))[3], view).toContain(PAGE);
    expect((await get('/api/v1/none.json'))[1]).toContain('application/json');
  }));

it('lets the page run pdf.js and show what it draws, and nothing else than the strict policy', () =>
  withPiano(async (piano) => {
    const policy = (await piano.fetch('/')).headers.get('content-security-policy') ?? '';
    const strict = new Set(STRICT_CSP.split('; '));
    expect(policy.split('; ').filter((directive) => !strict.has(directive))).toEqual([
      "script-src 'self' 'wasm-unsafe-eval'",
      "img-src 'self' data: blob:",
      "worker-src 'self'",
      "manifest-src 'self'",
    ]);
    expect(policy).toContain("connect-src 'self'");
  }));
