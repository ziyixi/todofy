/**
 * The service worker: it starts the page without a network. The Vite plugin (vite.mjs) writes this file out as
 * dist/sw.js with its types removed and BUILD in front, so nothing here may be imported at run time.
 *
 * - A version keeps the page and its files in a cache of its own while it installs. If one of them does not come as
 *   itself, the install fails and the version before stays.
 * - The page is answered from that cache at once and read again behind it, for the next start. Only an address with
 *   `login` in its query goes to the network, where Cloudflare Access can renew the login.
 * - The later files go into one cache that outlives versions, the first time each is read or when the page asks. A
 *   device that has some gets all of them with a new version, or not that version.
 * - What the page keeps by itself is answered from the page's own caches, else by the network; nothing is added to them.
 * - A new version waits until the page asks it to take over, unless the build says that it does not wait: then it takes
 *   over once it is whole, and the pages that are open go on with the files of theirs. Until the browser lets it, the
 *   page is the network's.
 * - What NETWORK_ONLY names, anything but a GET and other origins are left alone: never answered here, never kept.
 */
import type { Build, FetchEvent, MessageEventIn, ToWorker, WorkerScope } from './shapes.ts';

declare const self: WorkerScope;
declare const BUILD: Build;

const PREFIX = 'offline-shell-';
const MINE = PREFIX + BUILD.version;
const LATER = `${PREFIX}later`;
/** A version notes in its cache each window that shows its page, as this and the window's id. */
const WINDOW = '/offline-shell/window/';
/** Where the page is: the site's root, or the path under it that the app has. */
const PAGE = BUILD.base;
/** The API, uploads and the owner's files; the login's and the service's own pages. */
const NETWORK_ONLY = [...['api', 'upload', 'files', 'cdn-cgi', 'health'].map((name) => PAGE + name), ...BUILD.network];
const LANES = 6;

const first = new Set(BUILD.first);
const later = new Set(BUILD.later);
/** The window that asked for this version. It loads its page again by itself, so it no longer counts as showing one. */
let asker = '';
/** Ends what this worker does by itself when a newer one is to take over: until that work is done, it could not. */
const retired = new AbortController();
const leaving = new Promise<true>((resolve) => {
  retired.signal.addEventListener('abort', () => resolve(true));
});

/** Reads one file as this version needs it, or fails: a login page, a redirect or an error is never kept. */
async function take(path: string): Promise<Response> {
  // A path that changes with its content may come from the browser's own cache; any other must be today's.
  const lasting = later.has(path) || path.startsWith(`${PAGE}assets/`);
  const cache = lasting ? 'default' : 'reload';
  const response = await fetch(path, { redirect: 'error', cache, signal: retired.signal });
  if (!isFile(response, path === PAGE)) throw new Error(`${path} did not come as itself`);
  if (path === PAGE) {
    const page = await response.clone().text();
    if (!BUILD.marks.every((mark) => page.includes(mark))) throw new Error('the page is of another version');
  }
  return response;
}

/** A plain 200 of this origin. A server that does not know a path answers it with the page, so HTML is no file. */
function isFile(response: Response, page: boolean): boolean {
  const html = (response.headers.get('content-type') ?? '').startsWith('text/html');
  return response.status === 200 && response.type === 'basic' && !response.redirected && html === page;
}

async function install(): Promise<void> {
  await keepFirst();
  // An update must not take away what works here without a network.
  const some = (await (await caches.open(LATER)).keys()).length > 0;
  if (some && !(await keepLater())) throw new Error('a later file did not come');
  if (!BUILD.waits) await self.skipWaiting();
}

async function keepFirst(): Promise<void> {
  const cache = await caches.open(MINE);
  await Promise.all(
    BUILD.first.map(async (path) => {
      // There already after an install that broke off, or when an older version comes back.
      if ((await cache.match(path)) === undefined) await cache.put(path, await take(path));
    }),
  );
}

/**
 * Reads the page again for the next start: what the app's Worker writes into it, and its headers, change without a new
 * build. The files that are gone come back too: iPadOS may clear the caches and leave the worker.
 */
async function renew(): Promise<void> {
  const page = await take(PAGE);
  await (await caches.open(MINE)).put(PAGE, page);
  await keepFirst();
}

/** It does not wait for sweep(), which may wait for a window that is still loading: the next page load clears up. */
async function activate(): Promise<void> {
  const versions = await kept();
  const notes = await Promise.all(versions.map(windowsOf));
  const known = new Set(notes.flat());
  const windows = await self.clients.matchAll({ type: 'window', includeUncontrolled: true });
  const unknown = windows.filter(({ id }) => !known.has(id));
  // The network gave these their page. On the first visit it is this version's; later it was loaded past the worker,
  // and may be of any version that ran before. One whose install broke off never ran, and has no notes.
  const before = versions.filter((version, at) => version !== MINE && (notes[at] ?? []).length > 0);
  const theirs = before.length > 0 ? before : [MINE];
  await Promise.all(unknown.flatMap(({ id }) => theirs.map((version) => shownIn(id, version))));
  await self.clients.claim();
}

/** The names of the caches that hold a version, in the order they came. */
async function kept(): Promise<string[]> {
  return (await caches.keys()).filter((name) => name.startsWith(PREFIX) && name !== LATER);
}

async function shownIn(id: string, version = MINE): Promise<void> {
  await (await caches.open(version)).put(WINDOW + id, new Response());
}

async function windowsOf(version: string): Promise<string[]> {
  const paths = (await (await caches.open(version)).keys()).map(({ url }) => new URL(url).pathname);
  return paths.filter((path) => path.startsWith(WINDOW)).map((path) => path.slice(WINDOW.length));
}

/** Deletes each earlier version that no window shows any more: until then its page may still ask for its files. */
async function sweep(): Promise<void> {
  const versions = await kept();
  // A newer version may have begun to fill its cache: that one sweeps when its turn comes.
  if (self.registration.installing !== null || self.registration.waiting !== null) return;
  const shown = await Promise.all(versions.map(isShown));
  // One that came after this one broke off, and goes on from there at the next look.
  const gone = versions.filter((_, at) => at < versions.indexOf(MINE) && shown[at] === false);
  await Promise.all(gone.map((version) => caches.delete(version)));
  // Nothing but this version is left.
  if (gone.length > 0 && gone.length === versions.length - 1) await dropLater();
}

/** Whether a window still shows a version's page; the notes of the closed ones go. */
async function isShown(version: string): Promise<boolean> {
  const cache = await caches.open(version);
  let shown = false;
  for (const id of await windowsOf(version)) {
    // Chromium says nothing of a window that is still loading. A newer version does not wait for that: it counts as open.
    const open = (await Promise.race([self.clients.get(id), leaving])) !== undefined;
    if (id !== asker && open) shown = true;
    else await cache.delete(WINDOW + id);
  }
  return shown;
}

async function isLeftBehind(id: string): Promise<boolean> {
  const earlier = (await kept()).filter((version) => version !== MINE);
  return (await Promise.all(earlier.map(windowsOf))).flat().includes(id);
}

/** The later files this version does not name go with the last version that did. */
async function dropLater(): Promise<void> {
  const cache = await caches.open(LATER);
  for (const request of await cache.keys()) {
    if (!later.has(new URL(request.url).pathname)) await cache.delete(request);
  }
}

/** A kept file: this version's, else that of a version whose page is still open, else the network's. */
async function file(request: Request, path: string): Promise<Response> {
  // By name, since the app may have caches of its own. An earlier version's page would go without its files.
  const others = path === PAGE ? [] : [...(await kept()), LATER];
  for (const cacheName of [MINE, ...others]) {
    const there = await caches.match(path, { cacheName, ignoreVary: true });
    if (there !== undefined) return there;
  }
  return fetch(request);
}

async function laterFile(event: FetchEvent, path: string): Promise<Response> {
  const cache = await caches.open(LATER);
  const there = await cache.match(path, { ignoreVary: true });
  if (there !== undefined) return there;
  const response = await fetch(event.request);
  // A full disk is no reason to fail the page.
  if (isFile(response, false)) event.waitUntil(cache.put(path, response.clone()).catch(() => undefined));
  return response;
}

/** A file that the page put into a cache of its own, if it did. */
async function pageFile(request: Request, path: string): Promise<Response> {
  return (await caches.match(path, { ignoreVary: true })) ?? fetch(request);
}

/** Keeps every later file. Each lane stops at its first failure: without a network, no other would come either. */
async function keepLater(): Promise<boolean> {
  const cache = await caches.open(LATER);
  const wanted = [...BUILD.later];
  const lane = async (): Promise<boolean> => {
    for (let path = wanted.shift(); path !== undefined; path = wanted.shift()) {
      if ((await cache.match(path)) !== undefined) continue;
      try {
        await cache.put(path, await take(path));
      } catch {
        return false;
      }
    }
    return true;
  };
  const lanes = await Promise.all(Array.from({ length: LANES }, lane));
  return lanes.every((whole) => whole);
}

function onFetch(event: FetchEvent): void {
  const { request } = event;
  const url = new URL(request.url);
  const path = url.pathname;
  // A part of a file would need an answer cut to size.
  if (request.method !== 'GET' || request.headers.has('range')) return;
  if (url.origin !== self.location.origin) return;
  if (BUILD.pageKeeps.some((beginning) => path.startsWith(beginning))) {
    event.respondWith(pageFile(request, path));
    return;
  }
  if (NETWORK_ONLY.some((root) => path === root || path.startsWith(`${root}/`))) return;
  if (request.mode === 'navigate' && url.searchParams.has('login')) {
    event.waitUntil(shownIn(event.resultingClientId));
    return;
  }
  if (request.mode === 'navigate' && !BUILD.waits && self.registration.waiting !== null) {
    event.respondWith(fetch(request).catch(() => file(request, PAGE)));
    event.waitUntil(shownIn(event.resultingClientId));
    return;
  }
  if (later.has(path)) {
    event.respondWith(laterFile(event, path));
  } else if (path !== PAGE && (first.has(path) || request.mode !== 'navigate')) {
    // Whatever its path: a page of the version before may ask for a file that this one does not know.
    event.respondWith(file(request, path));
  } else if (request.mode === 'navigate') {
    event.respondWith(file(request, PAGE));
    event.waitUntil(sweep().then(() => shownIn(event.resultingClientId)));
    event.waitUntil(renew().catch(() => undefined));
  }
}

function onMessage(event: MessageEventIn): void {
  const { type } = (event.data ?? {}) as Partial<ToWorker>;
  const from = event.source?.id ?? '';
  const answer = (value: boolean): void => event.ports[0]?.postMessage(value);
  if (type === 'offline-shell:take-over') {
    asker = from;
    event.waitUntil(self.skipWaiting());
  }
  if (type === 'offline-shell:make-way') retired.abort();
  if (type === 'offline-shell:keep-later') event.waitUntil(keepLater().then(answer));
  // Said to every page that still asks, so that none loads itself again.
  if (type === 'offline-shell:is-page') answer(true);
  if (type === 'offline-shell:left-behind') event.waitUntil(isLeftBehind(from).then(answer));
}

self.addEventListener('install', (event) => event.waitUntil(install()));
self.addEventListener('activate', (event) => event.waitUntil(activate()));
self.addEventListener('fetch', onFetch);
self.addEventListener('message', onMessage);
