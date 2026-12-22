// @vitest-environment jsdom
/* eslint-disable no-restricted-syntax -- these tests read the head a Worker wrote back into the document */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  SHELL_ROWS_MAX,
  SHELL_ROWS_TTL_MS,
  SHELL_ROWS_WAIT_MS,
  forgetShellApps,
  keptAnswer,
  privateShellApps,
  shellAssets,
  withPageMeta,
  withShellApps,
} from '../src/inject.ts';
import { pageApps } from '../src/page.ts';
import { SHELL_APPS_STORAGE_KEY } from '../src/rows.ts';

const ROW = {
  id: 'lab',
  name: '实验',
  group: 'money',
  icon: 'database',
  hue: 'teal',
  host: 'lab',
  path: '/',
  order: 1,
};
const PAGE = '<!doctype html><html><head><title>x</title></HEAD><body><div id="root"></div></body></html>';

function page(body: string | null = PAGE, init: ResponseInit = {}) {
  return new Response(body, {
    headers: { 'content-type': 'text/html; charset=utf-8', etag: '"a"', 'content-length': '99', 'x-kept': '1' },
    ...init,
  });
}

const source = (answer: unknown) => ({ privateApps: vi.fn(() => answer) });

beforeEach(() => forgetShellApps());
afterEach(() => {
  vi.useRealTimers();
  localStorage.clear();
  document.head.replaceChildren();
});

describe('a Worker writing the rows into its page', () => {
  it('adds one meta before </head>, keeps the headers but the length and tag', async () => {
    const response = await withShellApps(page(), source(Promise.resolve([ROW])));
    const html = await response.text();
    expect(html.indexOf('<meta name="pc-shell-apps"')).toBeLessThan(html.indexOf('</HEAD>'));
    expect(html.match(/pc-shell-apps/g)).toHaveLength(1);
    expect(response.headers.get('x-kept')).toBe('1');
    expect(response.headers.get('content-type')).toBe('text/html; charset=utf-8');
    expect(response.headers.has('content-length')).toBe(false);
    expect(response.headers.has('etag')).toBe(false);
    document.head.innerHTML = /<head>([\s\S]*)<\/HEAD>/.exec(html)?.[1] ?? '';
    expect(pageApps()).toEqual([ROW]);
  });

  it('writes an empty list too, so a page knows there is no private app', async () => {
    const html = await (await withShellApps(page(), source([]))).text();
    expect(html).toContain('content="[]"');
  });

  it('leaves anything but a 200 HTML page with a body as it was, and asks nobody for it', async () => {
    const asked = source([ROW]);
    for (const response of [
      page(PAGE, { status: 404 }),
      new Response('{}', { headers: { 'content-type': 'application/json' } }),
      new Response('x', { headers: { 'content-type': 'text/javascript' } }),
      page(null),
    ]) {
      expect(await withShellApps(response, asked)).toBe(response);
    }
    expect(asked.privateApps).not.toHaveBeenCalled();
    const response = page();
    expect(await withShellApps(response, undefined)).toBe(response);
  });

  it('leaves the page as it was when Home fails, answers nonsense or is late', async () => {
    for (const answer of [Promise.reject(new Error('down')), Promise.resolve('x'), Promise.resolve({ rows: [] })]) {
      forgetShellApps();
      const response = page();
      expect(await withShellApps(response, source(answer))).toBe(response);
    }
    forgetShellApps();
    vi.useFakeTimers();
    const late = withShellApps(page(), source(new Promise(() => undefined)));
    await vi.advanceTimersByTimeAsync(SHELL_ROWS_WAIT_MS);
    expect(await (await late).text()).toBe(PAGE);
  });

  it('passes the rows on for the page to check, but not a list past the bound or of non-objects', async () => {
    const odd = { ...ROW, id: 'Bad' };
    const html = await (await withShellApps(page(), source([ROW, odd]))).text();
    expect(html).toContain('&#34;Bad&#34;');
    for (const answer of [Array.from({ length: SHELL_ROWS_MAX + 1 }, () => ROW), [ROW, 'x'], [[ROW]], [null]]) {
      forgetShellApps();
      const response = page();
      expect(await withShellApps(response, source(answer))).toBe(response);
    }
  });

  it("writes another of Home's answers the same way", async () => {
    const names = keptAnswer(
      (home: { names(): unknown }) => home.names(),
      (answer) => (typeof answer === 'string' ? answer : undefined),
    );
    const home = { names: vi.fn(() => Promise.resolve('"a" & <b>')) };
    const html = await (await withPageMeta(page(), 'demo-names', () => names.read(home))).text();
    expect(html).toContain('<meta name="demo-names" content="&#34;\\&#34;a\\&#34; &#38; &#60;b&#62;&#34;"></HEAD>');
    await names.read(home);
    expect(home.names).toHaveBeenCalledTimes(1);
    names.forget();
    await names.read(home);
    expect(home.names).toHaveBeenCalledTimes(2);
  });

  it('keeps the rows a few minutes per source, and the last ones when Home stops answering', async () => {
    const home = source(Promise.resolve([ROW]));
    expect(await privateShellApps(home, 0)).toEqual([ROW]);
    expect(await privateShellApps(home, SHELL_ROWS_TTL_MS - 1)).toEqual([ROW]);
    expect(home.privateApps).toHaveBeenCalledTimes(1);
    home.privateApps.mockImplementation(() => Promise.reject(new Error('down')));
    expect(await privateShellApps(home, SHELL_ROWS_TTL_MS)).toEqual([ROW]);
    expect(home.privateApps).toHaveBeenCalledTimes(2);
    expect(await privateShellApps(source(Promise.reject(new Error('down'))), 0)).toBeUndefined();
    expect(await privateShellApps(undefined)).toBeUndefined();
  });

  it('serves every page of an assets binding with the rows, and its other files as they were', async () => {
    const script = new Response('x', { headers: { 'content-type': 'text/javascript' } });
    const assets = {
      fetch: vi.fn((request: Request) => Promise.resolve(request.url.endsWith('.js') ? script : page())),
    };
    const served = shellAssets(assets, source([ROW]));
    expect(await (await served.fetch(new Request('https://app.example/'))).text()).toContain('pc-shell-apps');
    expect(await served.fetch(new Request('https://app.example/assets/a.js'))).toBe(script);
    expect(assets.fetch).toHaveBeenCalledTimes(2);
  });

  it('answers 404 for a built file that is not there, never the page, and asks Home nothing for it', async () => {
    const assets = { fetch: () => Promise.resolve(page()) };
    const home = source([ROW]);
    const get = (path: string, init?: RequestInit) =>
      shellAssets(assets, home).fetch(new Request(`https://app.example${path}`, init));
    for (const path of ['/assets/index-old.js', '/_/assets/index-old.css']) {
      const missing = await get(path);
      expect([missing.status, missing.headers.get('cache-control'), await missing.text()], path).toEqual([
        404,
        'no-store',
        'Not Found',
      ]);
      expect(missing.headers.get('content-type'), path).toBe('text/plain; charset=utf-8');
    }
    const head = await get('/assets/index-old.js', { method: 'HEAD' });
    expect([head.status, head.body]).toEqual([404, null]);
    expect(home.privateApps).not.toHaveBeenCalled();
    // A view is still the page, whatever it is called.
    for (const path of ['/', '/assets', '/report/2026.12.22', '/assets/a/b'])
      expect((await get(path)).status, path).toBe(200);
  });

  it('asks for the rows while the page is read when a browser opens one, once', async () => {
    const asked: string[] = [];
    const rows = { privateApps: () => Promise.resolve(asked.push('rows') && [ROW]) };
    const assets = {
      fetch: async () => {
        await Promise.resolve();
        asked.push('page');
        return page();
      },
    };
    const opened = new Request('https://app.example/', { headers: { 'sec-fetch-mode': 'navigate' } });
    expect(await (await shellAssets(assets, rows).fetch(opened)).text()).toContain('pc-shell-apps');
    expect(asked).toEqual(['rows', 'page']);
    expect(await (await shellAssets(assets, undefined).fetch(opened)).text()).toBe(PAGE);
  });
});

describe('a page reading its rows', () => {
  function meta(content: string) {
    const element = document.createElement('meta');
    element.name = 'pc-shell-apps';
    element.content = content;
    document.head.append(element);
  }

  it('keeps the rows it was given for a load without them', () => {
    meta(JSON.stringify([ROW]));
    expect(pageApps()).toEqual([ROW]);
    document.head.replaceChildren();
    expect(pageApps()).toEqual([ROW]);
    meta('[]');
    expect(pageApps()).toEqual([]);
    document.head.replaceChildren();
    expect(pageApps()).toEqual([]);
  });

  it('lists no private row from a broken meta or a broken copy', () => {
    meta('not json');
    expect(pageApps()).toEqual([]);
    document.head.replaceChildren();
    localStorage.setItem(SHELL_APPS_STORAGE_KEY, JSON.stringify([{ ...ROW, host: 'x.evil.example' }]));
    expect(pageApps()).toEqual([]);
  });
});
