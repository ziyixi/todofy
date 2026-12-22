/** The service worker's script, as the plugin writes it out, in a stand-in of its global scope. */
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { loginAddress } from '../src/index.ts';
import type { Build } from '../src/shapes.ts';
import { workerScript } from '../src/vite.mjs';
import { Browser, ORIGIN, Site, type Worker } from './browser.ts';

const FONTS = ['/fonts-1/a.pfb', '/fonts-1/b.pfb'];
const page = (version: string, written = ''): string =>
  `${written}<script type="module" src="/assets/app-${version}.js"></script>`;
const build = (version: string, later: readonly string[] = FONTS): Build => ({
  version,
  base: '/',
  waits: true,
  marks: [`/assets/app-${version}.js`],
  first: ['/', `/assets/app-${version}.js`, '/icons/icon.svg'],
  later,
  pageKeeps: ['/files/'],
  network: ['/originals'],
});

let site: Site;
let browser: Browser;

/** The server has this version from now on, and only this one. */
function publish(version: string, later: readonly string[] = FONTS): void {
  site.files.clear();
  site.files.set('/', { body: page(version), type: 'text/html; charset=utf-8' });
  site.files.set(`/assets/app-${version}.js`, { body: `app ${version}` });
  site.files.set('/icons/icon.svg', { body: '<svg/>', type: 'image/svg+xml' });
  for (const path of later) site.files.set(path, { body: path, type: 'font/x' });
}

const worker = (version: string, later?: readonly string[]): Worker =>
  browser.worker(workerScript(build(version, later)));

/** The first version of all: window `one` had its page from the network. */
async function running(version: string): Promise<Worker> {
  publish(version);
  browser.windows.add('one');
  const first = worker(version);
  await first.install();
  await first.activate();
  site.asked.length = 0;
  return first;
}

/** The next version, installed and waiting. */
async function waiting(version: string, later?: readonly string[]): Promise<Worker> {
  publish(version, later);
  const next = worker(version, later);
  await next.install();
  site.asked.length = 0;
  return next;
}

beforeEach(() => {
  site = new Site();
  browser = new Browser(site);
});

describe('a version installs', () => {
  it('starts the page without a network, and does not wait for the network when there is one', async () => {
    const app = await running('1');
    expect(await app.open('/')).toBe(page('1'));
    expect(await app.open('/?piece=3#bar-4')).toBe(page('1'));
    expect(await app.ask('/assets/app-1.js')).toBe('app 1');
    // Each time the page alone, behind the answer.
    expect(site.asked).toEqual(['/', '/']);
    site.reachable = false;
    expect(await app.open('/')).toBe(page('1'));
    expect(await app.ask('/icons/icon.svg')).toBe('<svg/>');
  });

  it.each([
    ['a redirect to the login', '/', { body: page('2'), type: 'text/html', redirected: true }],
    ['a login page', '/', { body: '<h1>Sign in</h1>', type: 'text/html' }],
    ['the page of another version', '/', { body: page('1'), type: 'text/html' }],
    ['the page for a script', '/assets/app-2.js', { body: page('2'), type: 'text/html' }],
    ['an error', '/icons/icon.svg', { body: 'later', status: 503 }],
  ])('not with %s: the version before stays', async (_name, path, answer) => {
    const app = await running('1');
    publish('2');
    site.files.set(path, answer);
    await expect(worker('2').install()).rejects.toThrow();
    expect(browser.paths('offline-shell-2') ?? []).not.toContain(path);
    expect(await app.open('/')).toBe(page('1'));
    expect(await app.ask('/assets/app-1.js')).toBe('app 1');
  });

  it('goes on where an install broke off, also when the page was loaded in between', async () => {
    const app = await running('1');
    await app.say('offline-shell:keep-later');
    const fonts = ['/fonts-2/a.pfb', '/fonts-2/b.pfb'];
    publish('2', fonts);
    site.files.delete('/fonts-2/b.pfb');
    await expect(worker('2', fonts).install()).rejects.toThrow('a later file did not come');
    await app.open('/', 'two');
    publish('2', fonts);
    site.asked.length = 0;
    await worker('2', fonts).install();
    expect(site.asked).toEqual(['/fonts-2/b.pfb']);
  });
});

describe('the kept page', () => {
  it('has at the next start what the server writes into it now', async () => {
    const app = await running('1');
    const written = page('1', '<meta name="rows" content="new">');
    site.files.set('/', { body: written, type: 'text/html' });
    expect(await app.open('/')).toBe(page('1'));
    site.reachable = false;
    expect(await app.open('/')).toBe(written);
  });

  it.each([
    ['a login page', { body: '<h1>Sign in</h1>', type: 'text/html' }],
    ['a redirect to the login', { body: page('1'), type: 'text/html', redirected: true }],
    ['the page of another version', { body: page('2'), type: 'text/html' }],
  ])('is not changed for %s', async (_name, answer) => {
    const app = await running('1');
    site.files.set('/', answer);
    await app.open('/');
    expect(await app.open('/')).toBe(page('1'));
  });

  it("is the network's when it was lost, not that of a version before", async () => {
    const app = await running('1');
    await app.open('/', 'two');
    const next = await waiting('2');
    await next.activate();
    browser.caches.delete('offline-shell-2');
    expect(await next.open('/')).toBe(page('2'));
  });

  it('and its files come back when the caches were cleared', async () => {
    const app = await running('1');
    browser.caches.clear();
    expect(await app.open('/')).toBe(page('1'));
    site.reachable = false;
    expect(await app.open('/')).toBe(page('1'));
    expect(await app.ask('/assets/app-1.js')).toBe('app 1');
  });
});

describe('the network', () => {
  it('keeps what is not the page', async () => {
    const app = await running('1');
    for (const path of [
      '/api',
      '/api/v1/notes',
      '/upload/x',
      '/files',
      '/originals/x',
      '/cdn-cgi/access/logout',
      '/health',
    ]) {
      expect(await app.open(path), path).toBeNull();
      expect(await app.ask(path), path).toBeNull();
    }
    expect(await app.ask('/assets/app-1.js', { method: 'POST' })).toBeNull();
    expect(await app.ask('/assets/app-1.js', { headers: new Headers({ range: 'bytes=0-9' }) })).toBeNull();
    expect(await app.ask('https://other.test/assets/app-1.js')).toBeNull();
    // The page's own look at its server, not a page load.
    expect(await app.ask('/')).toBeNull();
    expect(browser.paths('offline-shell-1')).toEqual(['/', '/assets/app-1.js', '/icons/icon.svg']);
  });

  it('renews a login at the address the page goes to for it', async () => {
    const app = await running('1');
    expect(await app.open(loginAddress(`${ORIGIN}/#piece`))).toBeNull();
    expect(await app.open('/apiary')).toBe(page('1'));
  });

  it('answers what the page asks for and no version keeps, and that is not kept', async () => {
    const app = await running('1');
    site.files.set('/new.json', { body: '{}' });
    await (await browser.storage().open('notes-of-the-app')).put('/new.json', new Response('old'));
    expect(await app.ask('/new.json')).toBe('{}');
    expect(browser.paths('offline-shell-1')).toEqual(['/', '/assets/app-1.js', '/icons/icon.svg']);
  });
});

describe('what the page keeps by itself', () => {
  it('is answered from the cache of the page, else by the network, and never added to', async () => {
    const app = await running('1');
    site.files.set('/files/b-1/2/c0.json', { body: 'a chapter' });
    expect(await app.ask('/files/b-1/2/c0.json')).toBe('a chapter');
    site.reachable = false;
    await expect(app.ask('/files/b-1/2/c0.json')).rejects.toThrow('no network');
    const own = await browser.storage().open('books-b-1');
    await own.put('/files/b-1/2/c0.json', new Response('a chapter, kept'));
    expect(await app.ask('/files/b-1/2/c0.json')).toBe('a chapter, kept');
    site.reachable = true;
    const next = await waiting('2');
    await next.activate();
    site.reachable = false;
    expect(await next.ask('/files/b-1/2/c0.json')).toBe('a chapter, kept');
  });
});

describe('the later files', () => {
  it('are kept the first time each is read, and outlive the version', async () => {
    const app = await running('1');
    expect(browser.paths('offline-shell-later')).toEqual([]);
    expect(await app.ask('/fonts-1/a.pfb')).toBe('/fonts-1/a.pfb');
    site.reachable = false;
    await expect(app.ask('/fonts-1/b.pfb')).rejects.toThrow('no network');
    site.reachable = true;
    const next = await waiting('2');
    await next.activate();
    site.reachable = false;
    expect(await next.ask('/fonts-1/a.pfb')).toBe('/fonts-1/a.pfb');
  });

  it('come with a new version on a device that has some, or it does not install', async () => {
    const app = await running('1');
    await app.say('offline-shell:keep-later');
    const fonts = ['/fonts-1/b.pfb', '/fonts-2/a.pfb'];
    publish('2', fonts);
    site.files.delete('/fonts-2/a.pfb');
    await expect(worker('2', fonts).install()).rejects.toThrow('a later file did not come');
    site.reachable = false;
    expect(await app.ask('/fonts-1/a.pfb')).toBe('/fonts-1/a.pfb');
    site.reachable = true;
    const next = await waiting('2', fonts);
    // The app was closed: nothing holds the version before any more.
    browser.windows.clear();
    await next.activate();
    site.reachable = false;
    expect(await next.open('/')).toBe(page('2'));
    expect(await next.ask('/fonts-2/a.pfb')).toBe('/fonts-2/a.pfb');
  });

  it('do not come with a new version on a device that has none', async () => {
    await running('1');
    await waiting('2', ['/fonts-2/a.pfb']);
    expect(browser.paths('offline-shell-later')).toEqual([]);
  });

  it('are not kept when something else came', async () => {
    const app = await running('1');
    site.files.set('/fonts-1/a.pfb', { body: page('1'), type: 'text/html' });
    site.files.set('/fonts-1/b.pfb', { body: 'busy', status: 503 });
    await app.ask('/fonts-1/a.pfb');
    await app.ask('/fonts-1/b.pfb');
    expect(browser.paths('offline-shell-later')).toEqual([]);
  });

  it('all come when the page asks, and only the missing ones the next time', async () => {
    const app = await running('1');
    await app.ask('/fonts-1/a.pfb');
    site.asked.length = 0;
    site.reachable = false;
    expect(await app.say('offline-shell:keep-later')).toBe(false);
    site.reachable = true;
    site.asked.length = 0;
    expect(await app.say('offline-shell:keep-later')).toBe(true);
    expect(site.asked).toEqual(['/fonts-1/b.pfb']);
    expect(browser.paths('offline-shell-later')).toEqual(['/fonts-1/a.pfb', '/fonts-1/b.pfb']);
  });

  it('go when a version no longer names them', async () => {
    const app = await running('1');
    await app.say('offline-shell:keep-later');
    const next = await waiting('2', ['/fonts-1/b.pfb', '/fonts-2/a.pfb']);
    await next.say('offline-shell:take-over', 'one');
    await next.activate();
    await next.open('/');
    expect(browser.paths('offline-shell-later')).toEqual(['/fonts-1/b.pfb', '/fonts-2/a.pfb']);
  });
});

describe('a newer version', () => {
  it('waits until the page asks, then takes over and clears up', async () => {
    const app = await running('1');
    await browser.storage().open('notes-of-the-app');
    const next = await waiting('2');
    expect(next.skipped).toBe(0);
    expect(await app.open('/', 'one')).toBe(page('1'));
    await next.say('something else', 'one');
    expect(next.skipped).toBe(0);
    await next.say('offline-shell:take-over', 'one');
    expect(next.skipped).toBe(1);
    await next.activate();
    expect(next.claimed).toBe(1);
    expect(await next.open('/')).toBe(page('2'));
    expect([...browser.caches.keys()].sort()).toEqual(['notes-of-the-app', 'offline-shell-2', 'offline-shell-later']);
  });

  it('does not have to wait for what the running one still reads', async () => {
    const app = await running('1');
    for (const path of ['/', '/fonts-1/b.pfb']) site.hanging.add(path);
    const opened = app.open('/', 'two');
    const kept = app.say('offline-shell:keep-later');
    await vi.waitFor(() => expect(site.asked).toContain('/fonts-1/b.pfb'));
    await app.say('offline-shell:make-way');
    expect(await opened).toBe(page('1'));
    expect(await kept).toBe(false);
    expect(await app.say('offline-shell:keep-later')).toBe(false);
    expect(browser.paths('offline-shell-later')).toEqual(['/fonts-1/a.pfb']);
  });

  it('takes over while another window is still loading', async () => {
    const app = await running('1');
    await app.open(loginAddress(`${ORIGIN}/`), 'two');
    browser.loading.add('two');
    const next = await waiting('2');
    await next.activate();
    expect(next.claimed).toBe(1);
  });

  it('does not have to wait for a window that is still loading either', async () => {
    const app = await running('1');
    await app.open(loginAddress(`${ORIGIN}/`), 'two');
    browser.loading.add('two');
    const opened = app.open('/', 'three');
    await vi.waitFor(() => expect(site.asked).toContain('/'));
    await app.say('offline-shell:make-way');
    expect(await opened).toBe(page('1'));
    // Both windows show this version. The newer one has it from this one's notes alone.
    browser.loading.add('three');
    const next = await waiting('2');
    await next.activate();
    for (const window of ['two', 'three']) expect(await next.say('offline-shell:left-behind', window)).toBe(true);
  });

  it('keeps the old files while another window shows the old page', async () => {
    const app = await running('1');
    await app.open('/', 'two');
    const next = await waiting('2');
    await next.say('offline-shell:take-over', 'two');
    await next.activate();
    browser.windows.delete('two');
    expect(await next.open('/', 'three')).toBe(page('2'));
    expect(await next.ask('/assets/app-1.js')).toBe('app 1');
    expect(await next.say('offline-shell:left-behind', 'one')).toBe(true);
    expect(await next.say('offline-shell:left-behind', 'three')).toBe(false);
    browser.windows.delete('one');
    await next.open('/', 'four');
    expect(browser.paths('offline-shell-1')).toBeUndefined();
    expect(browser.paths('offline-shell-2')).toEqual(['/', '/assets/app-2.js', '/icons/icon.svg']);
  });

  it('keeps the old files for a page that was just opening as it took over', async () => {
    const app = await running('1');
    const next = await waiting('2');
    // The owner loads the page again, and the page that goes asks for the newer version on its way out.
    expect(await app.open('/', 'two')).toBe(page('1'));
    await next.say('offline-shell:take-over', 'one');
    browser.windows.delete('one');
    await next.activate();
    expect(await next.ask('/assets/app-1.js')).toBe('app 1');
    expect(await next.say('offline-shell:left-behind', 'two')).toBe(true);
  });

  it('keeps every file of the old page, whatever its path', async () => {
    const app = await running('1');
    await app.say('offline-shell:keep-later');
    await app.open('/', 'two');
    await (await browser.storage().open('offline-shell-1')).put('/data-1.json', new Response('data 1'));
    const next = await waiting('2', ['/fonts-2/a.pfb']);
    await next.say('offline-shell:take-over', 'one');
    await next.activate();
    await next.open('/', 'three');
    expect(await next.ask('/fonts-1/a.pfb')).toBe('/fonts-1/a.pfb');
    expect(await next.ask('/data-1.json')).toBe('data 1');
  });

  it('counts a window that was loaded past the worker as one of the version before', async () => {
    await running('1');
    // Shift and reload: no worker sees it.
    browser.windows.add('two');
    const next = await waiting('2');
    await next.say('offline-shell:take-over', 'one');
    await next.activate();
    await next.open('/', 'three');
    expect(await next.say('offline-shell:left-behind', 'two')).toBe(true);
    expect(await next.ask('/assets/app-1.js')).toBe('app 1');
  });

  it('is not offered to the window that shows it when the first visit broke off before it came out', async () => {
    publish('1');
    site.files.delete('/icons/icon.svg');
    await expect(worker('1').install()).rejects.toThrow();
    const app = await running('2');
    expect(browser.paths('offline-shell-1')).toBeDefined();
    expect(await app.say('offline-shell:left-behind', 'one')).toBe(false);
  });

  it('counts the window that renewed its login as one of the version that ran then', async () => {
    const app = await running('1');
    await app.open(loginAddress(`${ORIGIN}/`), 'two');
    const next = await waiting('2');
    await next.say('offline-shell:take-over', 'one');
    await next.activate();
    expect(await next.say('offline-shell:left-behind', 'two')).toBe(true);
    expect(await next.ask('/assets/app-1.js')).toBe('app 1');
  });

  it('is not swept away by the one that runs', async () => {
    await running('1');
    const second = await waiting('2');
    await second.say('offline-shell:take-over', 'one');
    await second.activate();
    browser.windows.clear();
    await waiting('3');
    await second.open('/', 'two');
    expect(browser.paths('offline-shell-3')).toEqual(['/', '/assets/app-3.js', '/icons/icon.svg']);
  });
});

describe('a build that does not wait', () => {
  const eager = (version: string): Worker => browser.worker(workerScript({ ...build(version, []), waits: false }));

  it('takes over once it is whole, and an open page goes on with its own files', async () => {
    publish('1');
    const app = eager('1');
    await app.install();
    await app.activate();
    await app.open('/', 'one');
    publish('2');
    site.files.delete('/icons/icon.svg');
    const broken = eager('2');
    await expect(broken.install()).rejects.toThrow();
    expect(broken.skipped).toBe(0);
    publish('2');
    const next = eager('2');
    await next.install();
    expect(next.skipped).toBe(1);
    await next.activate();
    expect(await next.say('offline-shell:left-behind', 'one')).toBe(true);
    expect(await next.ask('/assets/app-1.js')).toBe('app 1');
    expect(await next.open('/', 'one')).toBe(page('2'));
  });

  it('leaves the page to the network until the browser lets the next one take over, but for its own files', async () => {
    publish('1');
    const app = eager('1');
    await app.install();
    await app.activate();
    publish('2');
    await eager('2').install();
    expect(await app.open('/', 'one')).toBe(page('2'));
    site.asked.length = 0;
    expect(await app.ask('/assets/app-2.js')).toBe('app 2');
    expect(site.asked).toEqual([]);
    site.reachable = false;
    expect(await app.open('/', 'two')).toBe(page('1'));
  });

  it('knows its own page by the files it names', async () => {
    const app = eager('2');
    expect(await app.say('offline-shell:is-page', 'one', ['/icons/icon.svg', '/assets/app-2.js'])).toBe(true);
    expect(await app.say('offline-shell:is-page', 'one', ['/icons/icon.svg', '/assets/app-1.js'])).toBe(false);
    expect(await app.say('offline-shell:is-page', 'one')).toBe(false);
  });
});

describe('a page under a path', () => {
  const html = '<script type="module" src="/_/assets/app.js"></script>';

  it('is kept with its files, and leaves its own API and the rest of the site alone', async () => {
    site.files.set('/_/', { body: html, type: 'text/html' });
    site.files.set('/_/assets/app.js', { body: 'app' });
    const app = browser.worker(
      workerScript({
        ...build('1', []),
        base: '/_/',
        marks: ['/_/assets/app.js'],
        first: ['/_/', '/_/assets/app.js'],
        network: ['/_/k'],
      }),
    );
    await app.install();
    await app.activate();
    expect(await app.open('/_/api/v1/links')).toBeNull();
    expect(await app.open('/_/k/word')).toBeNull();
    site.reachable = false;
    expect(await app.open('/_/')).toBe(html);
    expect(await app.ask('/_/assets/app.js')).toBe('app');
  });
});

it('runs what the app adds, which may use the same names', async () => {
  publish('1');
  const app = browser.worker(
    workerScript(
      build('1'),
      "const PAGE = 'mine';\nself.addEventListener('push', (event) => event.waitUntil(fetch(`/${PAGE}`)));",
    ),
  );
  await app.install();
  site.asked.length = 0;
  await app.push();
  expect(site.asked).toEqual(['/mine']);
});
