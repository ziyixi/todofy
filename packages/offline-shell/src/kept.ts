/**
 * The answers themselves, in the browser's cache, as they came. Every build has a cache of its own: another may read
 * other fields, and a tab that is still open on an earlier release goes on keeping its own beside those of the new one.
 */

/** What the names of these caches begin with; none of the service worker's does (worker.ts PREFIX). */
export const ANSWERS = 'app-answers';
/** The longest an answer is shown after it came. */
export const KEEP_MS = 7 * 24 * 60 * 60_000;
/** At most this many answers, and none longer than this. */
export const KEEP_MOST = 80;
export const KEEP_LENGTH = 4_000_000;

const CAME = 'x-came-at';

/**
 * The build of the page: the name of its script, which changes with its code. Only its own counts: Cloudflare writes one
 * of another site into every page that comes by the network, and not into the one on the device.
 */
export function buildOfPage(): string {
  const scripts = [...document.querySelectorAll<HTMLScriptElement>('script[type="module"][src]')];
  const own = scripts.map(({ src }) => new URL(src)).filter(({ origin }) => origin === location.origin);
  return own.map(({ pathname }) => pathname).join(' ');
}

const ofThisBuild = (): string => `${ANSWERS} ${buildOfPage()}`;
const cachesOfAll = async (): Promise<string[]> => (await caches.keys()).filter((name) => name.startsWith(ANSWERS));

/** The whole address of what is kept, as the browser's cache has it. */
export function wholeOf(key: string): string {
  return new URL(key, location.href).href;
}

/** When a kept answer came, or undefined when it is too old to be shown. */
function cameAt(answer: Response): number | undefined {
  const at = Number(answer.headers.get(CAME));
  return Date.now() - at < KEEP_MS ? at : undefined;
}

/** Keeps an answer that still `holds` once the cache is open. */
export async function keepText(key: string, text: string, holds: () => boolean): Promise<void> {
  if (!('caches' in globalThis) || text.length > KEEP_LENGTH) return;
  const cache = await caches.open(ofThisBuild());
  if (holds()) await cache.put(key, new Response(text, { headers: { [CAME]: String(Date.now()) } }));
}

/** The text kept for an address, if it may still be shown. */
export async function keptText(key: string): Promise<string | undefined> {
  if (!('caches' in globalThis)) return undefined;
  try {
    const answer = await caches.match(key, { cacheName: ofThisBuild() });
    return answer !== undefined && cameAt(answer) !== undefined ? await answer.text() : undefined;
  } catch {
    return undefined;
  }
}

/** All that may still be shown, by whole addresses. */
export async function allTexts(): Promise<{ readonly name: string; readonly text: string }[]> {
  if (!('caches' in globalThis)) return [];
  const cache = await caches.open(ofThisBuild());
  const all = (await cache.keys()).map(async (request) => {
    const answer = await cache.match(request);
    if (answer === undefined || cameAt(answer) === undefined) return undefined;
    return { name: wholeOf(request.url), text: await answer.text() };
  });
  return (await Promise.all(all)).filter((one) => one !== undefined);
}

/** Drops what every build has kept. */
export async function forgetTexts(): Promise<void> {
  if (!('caches' in globalThis)) return;
  await Promise.all((await cachesOfAll()).map((name) => caches.delete(name)));
}

/** When the last answer in a cache came. */
async function lastIn(name: string): Promise<number> {
  const cache = await caches.open(name);
  const all = await Promise.all((await cache.keys()).map((request) => cache.match(request)));
  return Math.max(0, ...all.map((answer) => Number(answer?.headers.get(CAME) ?? 0)));
}

/**
 * Drops what is too old to be shown, the oldest of too many, and what other builds have kept. But not of one whose page
 * has kept something since this one was `opened`: that may be the next release.
 */
export async function tidyTexts(opened: number): Promise<void> {
  if (!('caches' in globalThis)) return;
  for (const name of await cachesOfAll())
    if (name !== ofThisBuild() && (await lastIn(name)) < opened) await caches.delete(name);
  const cache = await caches.open(ofThisBuild());
  const all: { readonly request: Request; readonly at: number }[] = [];
  for (const request of await cache.keys()) {
    const answer = await cache.match(request);
    const at = answer === undefined ? undefined : cameAt(answer);
    if (at === undefined) await cache.delete(request);
    else all.push({ request, at });
  }
  all.sort((a, b) => b.at - a.at);
  for (const { request } of all.slice(KEEP_MOST)) await cache.delete(request);
}
