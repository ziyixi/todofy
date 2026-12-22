/**
 * The last answers of an app's own API, kept on this device so that its page opens with what it showed last: the first
 * read of an address in a page load is answered with the kept copy at once while the service is asked, and the page is
 * told to read again when what came is different. Every later read, and every read after a change, is the service's.
 *
 * What is kept is the answer as it came, never what the page made of it, and only this site's pages can read it. It goes
 * with the next change the page sends, after KEEP_MS, with the next release (another build may read other fields), and as
 * soon as the service refuses a read: the login has run out, the owner signed out, or it is somebody else's.
 *
 * Until that first refusal, a page may show what is kept to whoever opens it. So an app keeps only what may be seen so:
 * never a mail, money, a task, or what the owner read or watches (`never`, or askingAlways of quick.ts).
 */
import { loginAddress } from './index.ts';

/** The part of a call this file reads (`HttpCall` of @ziyixi/proto/http-client). */
interface Call {
  readonly httpMethod: string;
  readonly url: string;
}
type Send<C extends Call> = (call: C) => Promise<Response>;

export interface KeepOptions {
  /** Addresses whose answers are never kept: a mail's own text, the state of a login. */
  readonly never?: readonly RegExp[];
}

/** The cache the answers are in, whose name is not one of the service worker's (worker.ts PREFIX). */
export const ANSWERS = 'app-answers';
/** The longest an answer is shown after it came. */
export const KEEP_MS = 7 * 24 * 60 * 60_000;
/** An answer of another build is shown only when it came just now: the page loaded again into a new release. */
export const OTHER_BUILD_MS = 60_000;
/** At most this many answers, and none longer than this. */
export const KEEP_MOST = 80;
export const KEEP_LENGTH = 4_000_000;
/** How long after telling the page to read again its reads are given what just came. */
const HAND_OVER_MS = 1_000;
const JUST_CAME_MS = 5_000;
/** How soon after one login the page may go to the next by itself. */
export const LOGIN_AGAIN_MS = 60_000;
/** How long a read waits for the login to load the page again. */
const LEAVING_MS = 15_000;

const CAME = 'x-came-at';
const FOR_BUILD = 'x-for-build';
const ASKED = 'app-login-asked';

/** The page's storage: without one it forgets, and nothing else changes. */
function noted(name: string): number {
  try {
    return Number(localStorage.getItem(name) ?? 0);
  } catch {
    return 0;
  }
}

function note(name: string, at: number): void {
  try {
    if (at === 0) localStorage.removeItem(name);
    else localStorage.setItem(name, String(at));
  } catch {
    // As above.
  }
}

/** The build of the page: the name of its script, which changes with its code. */
function buildOfPage(): string {
  const scripts = document.querySelectorAll<HTMLScriptElement>('script[type="module"][src]');
  return [...scripts].map(({ src }) => new URL(src).pathname).join(' ');
}

/**
 * The name an answer is kept under: its address, but a time in the query counts by its distance from now, so that the
 * last 24 hours are the last 24 hours tomorrow too. A whole or half hour is where a day begins, and stays as it is.
 */
export function keyOf(url: string, now: number): string {
  const [path = '', query] = url.split('?', 2);
  if (query === undefined) return path;
  const parameters = new URLSearchParams(query);
  for (const [name, value] of [...parameters]) {
    if (!/^\d{4}-\d\d-\d\dT[\d:.]+Z$/.test(value) || /:[03]0:00(?:\.0+)?Z$/.test(value)) continue;
    parameters.set(name, `now${String(Math.round((Date.parse(value) - now) / 60_000))}`);
  }
  return `${path}?${parameters.toString()}`;
}

/** Whether the service would answer after a login: Access sends the page there, or the service refuses it itself. */
async function loginRanOut(url: string): Promise<boolean> {
  try {
    const answer = await fetch(url, { credentials: 'same-origin', cache: 'no-store', redirect: 'manual' });
    return answer.type === 'opaqueredirect' || answer.status === 401;
  } catch {
    return false;
  }
}

/** Whether loading the page again would cost the owner something: typed words, or an open window. */
function atWork(typed: boolean): boolean {
  return typed || document.visibilityState !== 'visible' || document.querySelector('dialog[open]') !== null;
}

export class Answers {
  /** The page reads again; `whole`: only once nothing is under way, for a page that draws itself anew. */
  onFresh: () => void = () => undefined;
  whole = false;
  leave: (address: string) => void = (address) => location.assign(address);

  private readonly asked = new Set<string>();
  private readonly coming = new Map<string, Promise<Response>>();
  private readonly came = new Map<string, { readonly at: number; readonly answer: Response }>();
  /** This page's own last read was refused for want of a login. */
  private refused = false;
  /** Goes up with every change: what was asked before it says nothing of what is true after it. */
  private changes = 0;
  private different = false;
  private handing = 0;
  private telling: ReturnType<typeof setTimeout> | undefined;
  private typed = false;
  private leaving = false;

  constructor() {
    // Read by a test without a page.
    if (typeof document === 'undefined') return;
    document.addEventListener('input', () => (this.typed = true), { capture: true, passive: true });
    // Refused while nobody looked.
    document.addEventListener('visibilitychange', () => {
      if (document.visibilityState === 'visible' && this.refused) this.login();
    });
  }

  /** `send`, with the kept answers in front of it. */
  keeping<C extends Call>(send: Send<C>, { never = [] }: KeepOptions = {}): Send<C> {
    return (call) => {
      if (call.httpMethod !== 'GET') return this.change(() => send(call));
      const ask = (): Promise<Response> => this.withLogin(call.url, () => send(call));
      return never.some((pattern) => pattern.test(call.url)) ? ask() : this.read(keyOf(call.url, Date.now()), ask);
    };
  }

  private async read(key: string, ask: () => Promise<Response>): Promise<Response> {
    const last = this.came.get(key);
    const now = Date.now();
    if (last !== undefined && now < this.handing && now - last.at < JUST_CAME_MS) return last.answer.clone();
    const underWay = this.coming.get(key);
    if (underWay !== undefined) return (await underWay).clone();
    const first = !this.asked.has(key) && this.changes === 0;
    this.asked.add(key);
    const coming = this.ask(key, ask);
    if (!first) return (await coming).clone();
    // The service is asked while the copy is looked up, and may be the faster one.
    const kept = await this.kept(key);
    if (kept === undefined || this.came.has(key)) return (await coming).clone();
    void this.compare(kept, coming);
    return new Response(kept, { headers: { 'content-type': 'application/json; charset=utf-8' } });
  }

  private ask(key: string, ask: () => Promise<Response>): Promise<Response> {
    const { changes } = this;
    const coming = ask().then((answer) => {
      if (answer.ok && changes === this.changes) {
        this.came.set(key, { at: Date.now(), answer: answer.clone() });
        void this.keep(key, answer.clone()).catch(() => undefined);
      }
      return answer;
    });
    this.coming.set(key, coming);
    const done = (): void => {
      if (this.coming.get(key) === coming) this.coming.delete(key);
      this.tell();
    };
    coming.then(done, done);
    return coming;
  }

  /** Has the page read again when what came is not what it shows. A failure counts: the page then asks, and says so. */
  private async compare(shown: string, coming: Promise<Response>): Promise<void> {
    const same = await coming.then(
      async (answer) => answer.ok && (await answer.clone().text()) === shown,
      () => false,
    );
    if (same) return;
    this.different = true;
    this.tell();
  }

  private tell(): void {
    if (!this.different || (this.whole && this.coming.size > 0)) return;
    clearTimeout(this.telling);
    // Answers come in groups.
    this.telling = setTimeout(() => {
      this.different = false;
      this.handing = Date.now() + HAND_OVER_MS;
      this.onFresh();
    }, 30);
  }

  private async change(send: () => Promise<Response>): Promise<Response> {
    void this.forget();
    try {
      return await send();
    } finally {
      void this.forget();
    }
  }

  private async forget(): Promise<void> {
    this.changes += 1;
    this.came.clear();
    // Nor does a read from now on join one that was asked before it.
    this.coming.clear();
    if ('caches' in globalThis) await caches.delete(ANSWERS).catch(() => undefined);
  }

  private async keep(key: string, answer: Response): Promise<void> {
    if (!('caches' in globalThis)) return;
    const { changes } = this;
    const text = await answer.text();
    if (text.length > KEEP_LENGTH) return;
    const cache = await caches.open(ANSWERS);
    if (changes !== this.changes) return;
    const headers = { [CAME]: String(Date.now()), [FOR_BUILD]: buildOfPage() };
    await cache.put(key, new Response(text, { headers }));
  }

  /** The text kept for an address, if it may still be shown. */
  private async kept(key: string): Promise<string | undefined> {
    if (!('caches' in globalThis)) return undefined;
    try {
      const answer = await caches.match(key, { cacheName: ANSWERS });
      return answer !== undefined && isCurrent(answer) ? await answer.text() : undefined;
    } catch {
      return undefined;
    }
  }

  /** Drops what is too old to be shown, and the oldest of too many. */
  async tidy(): Promise<void> {
    if (!('caches' in globalThis)) return;
    const cache = await caches.open(ANSWERS);
    const all: { readonly request: Request; readonly at: number }[] = [];
    for (const request of await cache.keys()) {
      const answer = await cache.match(request);
      if (answer !== undefined && isCurrent(answer)) all.push({ request, at: Number(answer.headers.get(CAME)) });
      else await cache.delete(request);
    }
    all.sort((a, b) => b.at - a.at);
    for (const { request } of all.slice(KEEP_MOST)) await cache.delete(request);
  }

  /** For a page that reads nothing by itself: goes to the login when only that stands in the way of `url`. */
  async renewLogin(url: string): Promise<void> {
    this.refused = await loginRanOut(url);
    if (this.refused) this.login();
  }

  /** `send`; when only the login stands in the way, the page goes to renew it, which needs no click while Access knows the owner. */
  private async withLogin(url: string, send: () => Promise<Response>): Promise<Response> {
    let answer: Response | undefined;
    let failure: unknown;
    try {
      answer = await send();
    } catch (error) {
      failure = error;
    }
    // A browser that keeps nothing cannot have opened the page without a login.
    if ('caches' in globalThis) {
      const refused = answer === undefined ? await loginRanOut(url) : answer.status === 401;
      this.refused = refused;
      // Before the page goes: whoever opens it next may be somebody else.
      if (refused || answer?.status === 403) await this.forget();
      if (refused && this.login()) await new Promise((resolve) => setTimeout(resolve, LEAVING_MS));
    }
    if (answer === undefined) throw failure;
    return answer;
  }

  /** False when the page stays: it was at the login just now, or the owner is at work on it. */
  private login(): boolean {
    if (atWork(this.typed)) return false;
    // Reads that fail together leave together.
    if (Date.now() - noted(ASKED) < LOGIN_AGAIN_MS) return this.leaving;
    note(ASKED, Date.now());
    this.leaving = true;
    this.leave(loginAddress());
    return true;
  }
}

function isCurrent(answer: Response): boolean {
  const age = Date.now() - Number(answer.headers.get(CAME));
  return age < (answer.headers.get(FOR_BUILD) === buildOfPage() ? KEEP_MS : OTHER_BUILD_MS);
}
