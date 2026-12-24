/**
 * The last answers of an app's own API, kept on this device so that its page opens with what it showed last: the first
 * read of an address in a page load is answered with the kept copy at once while the service is asked, and the page is
 * told to read again when what came is different. Every later read, and every read after a change, is the service's.
 *
 * What is kept is the answer as it came, never what the page made of it, and only this site's pages can read it. It goes
 * with the next change the page sends, after KEEP_MS, with the next release (another build may read other fields), and as
 * soon as the service refuses a read: the login has run out, the owner signed out, or it is somebody else's. When it is
 * the login, the page takes along what was kept and has it again behind the login (trip.ts).
 *
 * Until that first refusal, a page may show what is kept to whoever opens it. So an app names the few reads that may be
 * seen so (`only`), and any other is asked for each time: a new read is not kept until somebody has thought about it.
 * Never a mail, money, a task, what the owner wrote, read or watches.
 */
import { backFromLogin, goToLogin, loginAddress, type Trip } from './trip.ts';

/** The part of a call this file reads (`HttpCall` of @ziyixi/proto/http-client). */
interface Call {
  readonly httpMethod: string;
  readonly url: string;
}
type Send<C extends Call> = (call: C) => Promise<Response>;

export interface KeepOptions {
  /** The addresses whose answers are kept, without their query: states, counts and public text. */
  readonly only: readonly RegExp[];
}

/** The cache the answers are in, whose name is not one of the service worker's (worker.ts PREFIX). */
export const ANSWERS = 'app-answers';
/** The longest an answer is shown after it came. */
export const KEEP_MS = 7 * 24 * 60 * 60_000;
/** At most this many answers, and none longer than this. */
export const KEEP_MOST = 80;
export const KEEP_LENGTH = 4_000_000;
/** What the page takes along to the login is no longer than this in all: some browsers have room for little more. */
export const PACK_LENGTH = 1_500_000;
/** How long after telling the page to read again its reads are given what just came. */
const HAND_OVER_MS = 1_000;
const JUST_CAME_MS = 5_000;
/** How long a read that failed is given before the page asks for it once more: most failures are over by then. */
export const FAILED_AGAIN_MS = 1_000;
/** Reads that differ only in their times belong together within this; later ones are the page's clock moving on. */
const TOGETHER_MS = 2_000;
/** How long a page may still be carrying out what its address asked for. */
const OPENING_MS = 30_000;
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
  return named(url, (time) => {
    if (/:[03]0:00(?:\.0+)?Z$/.test(time)) return time;
    return `now${String(Math.round((Date.parse(time) - now) / 60_000))}`;
  });
}

/** An address with another name for each time in its query. */
function named(url: string, nameOf: (time: string) => string): string {
  const [path = '', query] = url.split('?', 2);
  if (query === undefined) return path;
  const parameters = new URLSearchParams(query);
  for (const [name, value] of [...parameters])
    if (/^\d{4}-\d\d-\d\dT[\d:.]+Z$/.test(value)) parameters.set(name, nameOf(value));
  return `${path}?${parameters.toString()}`;
}

/** The whole address of what is kept, as the browser's cache has it. */
function wholeOf(key: string): string {
  return new URL(key, location.href).href;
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

/** Whether a window is open over the page: a dialog, a menu, or a panel an app draws itself. */
export function windowOpen(): boolean {
  const drawn = ['dialog', 'alertdialog'].map((role) => `[role="${role}"]:not(dialog, [popover], [hidden])`);
  return document.querySelector(['dialog[open]', ':popover-open', ...drawn].join()) !== null;
}

export class Answers {
  /**
   * The page reads again, `failed` when a read that it answered with a kept copy failed: if it fails once more, that copy
   * must not stand as if it were current. That waits until nothing is under way; `whole`: so does every other time, for a
   * page that draws itself anew.
   */
  onFresh: (failed: boolean) => void = () => undefined;
  whole = false;
  leave: (trip: Omit<Trip, 'top'>) => void = goToLogin;
  /** What the page brought back from the login, until it is tidied up. */
  trip: Trip | undefined = backFromLogin();
  /** The owner has clicked, typed or scrolled. */
  touched = false;
  /** The owner has typed. */
  typed = false;

  private readonly opened = { address: globalThis.location?.href ?? '', at: Date.now() };
  private readonly asked = new Set<string>();
  /** When an address was first asked for, whatever the times in its query. */
  private readonly askedAt = new Map<string, number>();
  private readonly coming = new Map<string, Promise<Response>>();
  /** The same for the reads that are not kept, which nothing waits for. */
  private readonly passing = new Map<string, Promise<Response>>();
  private readonly came = new Map<string, { readonly at: number; readonly answer: Response }>();
  /** This page's own last read was refused for want of a login. */
  private refused = false;
  /** Goes up with every change: what was asked before it says nothing of what is true after it. */
  private changes = 0;
  private different = false;
  /** The addresses whose kept copy the page shows although the service failed to answer since. */
  private readonly failing = new Set<string>();
  private handing = 0;
  private telling: ReturnType<typeof setTimeout> | undefined;
  private leaving = false;
  /** Somebody has looked at the page since it was opened. */
  private seen = globalThis.document?.visibilityState === 'visible';
  /** The page comes from the login: going there again at once would help no more. */
  private readonly cameBack = this.trip !== undefined;
  private goingLater: ReturnType<typeof setTimeout> | undefined;
  /** What the page takes along to the login: the answers that were kept, by their whole addresses. */
  private packed: Record<string, string> = {};
  private packing = Promise.resolve();

  constructor() {
    // Read by a test without a page.
    if (typeof document === 'undefined') return;
    document.addEventListener('input', () => (this.typed = true), { capture: true, passive: true });
    for (const type of ['pointerdown', 'keydown', 'wheel', 'touchmove', 'input'])
      window.addEventListener(type, () => (this.touched = true), { capture: true, passive: true });
    document.addEventListener('visibilitychange', () => {
      if (document.visibilityState !== 'visible') return;
      this.seen = true;
      // Refused while nobody looked.
      if (this.refused) this.login();
    });
  }

  /** `send`, with the kept answers in front of it. */
  keeping<C extends Call>(send: Send<C>, { only }: KeepOptions): Send<C> {
    return (call) => {
      if (call.httpMethod !== 'GET') return this.change(() => send(call));
      const ask = (): Promise<Response> => this.withLogin(call.url, () => send(call));
      const [path = ''] = call.url.split('?', 1);
      if (only.some((pattern) => pattern.test(path))) return this.read(call.url, ask);
      // Only an app that keeps something is told to read again.
      return only.length === 0 ? ask() : this.pass(call.url, ask);
    };
  }

  /** Where the page is to be loaded again. An app may have taken a wish it carries out once from its address by then. */
  address(): string {
    return loginAddress(this.opening() ? this.opened.address : location.href);
  }

  private opening(): boolean {
    return !this.touched && Date.now() - this.opened.at < OPENING_MS;
  }

  /** Whether an answer may still be the first of its address: not for a time that has moved on since the page opened. */
  private isFirst(url: string, key: string): boolean {
    const now = Date.now();
    const timeless = named(url, () => 'time');
    const since = this.askedAt.get(timeless) ?? now;
    this.askedAt.set(timeless, since);
    const first = !this.asked.has(key) && this.changes === 0 && now - since < TOGETHER_MS;
    this.asked.add(key);
    return first;
  }

  /** What came just before the page was told to read again, for a read that it does because of that. */
  private justCame(key: string): Response | undefined {
    const last = this.came.get(key);
    const now = Date.now();
    return last !== undefined && now < this.handing && now - last.at < JUST_CAME_MS ? last.answer.clone() : undefined;
  }

  /**
   * A read that is not kept: always the service's. But a page that is told to read again, once for each kept answer that
   * is replaced, reads everything, and is given what this one brought or is about to bring.
   */
  private async pass(url: string, ask: () => Promise<Response>): Promise<Response> {
    const key = keyOf(url, Date.now());
    const just = this.justCame(key);
    if (just !== undefined) return just;
    const underWay = Date.now() < this.handing ? this.passing.get(key) : undefined;
    return (await (underWay ?? this.ask(key, ask, false))).clone();
  }

  private async read(url: string, ask: () => Promise<Response>): Promise<Response> {
    const key = keyOf(url, Date.now());
    const just = this.justCame(key);
    if (just !== undefined) return just;
    const underWay = this.coming.get(key);
    if (underWay !== undefined) return (await underWay).clone();
    const first = this.isFirst(url, key);
    const coming = this.ask(key, ask, true);
    if (!first) return (await coming).clone();
    // The service is asked while the copy is looked up, and may be the faster one.
    const kept = await this.kept(key);
    if (kept === undefined || this.came.has(key)) return (await coming).clone();
    void this.compare(key, kept, coming);
    return new Response(kept, { headers: { 'content-type': 'application/json; charset=utf-8' } });
  }

  private ask(key: string, ask: () => Promise<Response>, kept: boolean): Promise<Response> {
    const { changes } = this;
    const underWay = kept ? this.coming : this.passing;
    const coming = ask().then((answer) => {
      if (answer.ok && changes === this.changes) {
        const just = { at: Date.now(), answer: answer.clone() };
        this.came.set(key, just);
        this.failing.delete(key);
        // A long answer is not to stay in memory for as long as the page is open.
        setTimeout(() => this.came.get(key) === just && this.came.delete(key), JUST_CAME_MS);
        if (kept) void this.keep(key, answer.clone()).catch(() => undefined);
      }
      return answer;
    });
    underWay.set(key, coming);
    const done = (): void => {
      if (underWay.get(key) === coming) underWay.delete(key);
      if (kept) this.tell();
    };
    coming.then(done, done);
    return coming;
  }

  /** Has the page read again when what came is not what it shows. A failure counts: the page then asks, and says so. */
  private async compare(key: string, shown: string, coming: Promise<Response>): Promise<void> {
    const came = await coming.then(
      (answer) => (answer.ok ? answer.clone().text() : undefined),
      () => undefined,
    );
    if (came === shown) return;
    if (came === undefined) this.failing.add(key);
    else this.different = true;
    this.tell();
  }

  private tell(): void {
    clearTimeout(this.telling);
    const underWay = this.coming.size > 0;
    // Answers come in groups.
    if (this.different && !(this.whole && underWay)) this.telling = setTimeout(() => this.readAgain(false), 30);
    // One that has come since, as the page read again for another reason, is no failure any more.
    else if (this.failing.size > 0 && !underWay)
      this.telling = setTimeout(() => {
        if (this.failing.size > 0 && this.coming.size === 0) this.readAgain(true);
      }, FAILED_AGAIN_MS);
  }

  private readAgain(failed: boolean): void {
    this.different = false;
    if (failed) this.failing.clear();
    this.handing = Date.now() + HAND_OVER_MS;
    this.onFresh(failed);
    this.tell();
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
    this.trip = undefined;
    this.came.clear();
    // Nor does a read from now on join one that was asked before it.
    this.coming.clear();
    this.passing.clear();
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
    const brought = this.brought()[wholeOf(key)];
    if (brought !== undefined) return brought;
    if (!('caches' in globalThis)) return undefined;
    try {
      const answer = await caches.match(key, { cacheName: ANSWERS });
      return answer !== undefined && isCurrent(answer) ? await answer.text() : undefined;
    } catch {
      return undefined;
    }
  }

  /** The answers from before the login; none for another build, which may read other fields. */
  private brought(): Trip['answers'] {
    return this.trip?.build === buildOfPage() ? this.trip.answers : {};
  }

  /** When the login has run out, what is kept is packed before it goes; reads that are refused together wait for that. */
  private async noteRefused(refused: boolean): Promise<void> {
    if (refused && !this.refused) this.packing = this.pack().catch(() => undefined);
    this.refused = refused;
    if (refused) await this.packing;
  }

  /** Packs all that is kept, and what the page shows first: the rest of it may be asked for only behind the login. */
  private async pack(): Promise<void> {
    this.packed = { ...this.brought() };
    if (!('caches' in globalThis)) return;
    const cache = await caches.open(ANSWERS);
    const shown = new Set([...this.asked].map(wholeOf));
    const read = async (request: Request): Promise<{ readonly name: string; readonly text: string } | undefined> => {
      const answer = await cache.match(request);
      if (answer === undefined || !isCurrent(answer)) return undefined;
      return { name: wholeOf(request.url), text: await answer.text() };
    };
    const all = (await Promise.all((await cache.keys()).map(read))).filter((one) => one !== undefined);
    all.sort((a, b) => Number(shown.has(b.name)) - Number(shown.has(a.name)));
    let room = PACK_LENGTH;
    for (const { name, text } of all) {
      if (text.length > room) continue;
      room -= text.length;
      this.packed[name] = text;
    }
  }

  /** Drops what is too old to be shown, and the oldest of too many. */
  async tidy(): Promise<void> {
    this.trip = undefined;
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

  private loginIn(ms: number): void {
    clearTimeout(this.goingLater);
    this.goingLater = setTimeout(() => {
      if (this.refused) this.login();
    }, ms);
  }

  /** For a page that reads nothing by itself: goes to the login when only that stands in the way of `url`. */
  async renewLogin(url: string): Promise<void> {
    await this.noteRefused(await loginRanOut(url));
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
      await this.noteRefused(refused);
      // Before the page goes: whoever opens it next may be somebody else.
      if (refused || answer?.status === 403) await this.forget();
      if (refused && this.login()) await new Promise((resolve) => setTimeout(resolve, LEAVING_MS));
    }
    if (answer === undefined) throw failure;
    return answer;
  }

  /** Whether loading the page or its content anew would cost the owner something: typed words, or an open window. */
  atWork(): boolean {
    // A window that the address opened, and nobody has touched, comes back with the address.
    return this.typed || (this.touched && windowOpen());
  }

  /**
   * False when the page stays: it was at the login just now, the owner is at work on it, or it has long been open and
   * nobody looks. One opened out of sight that nobody has seen yet goes, as it would have come through the login without
   * a kept page. If it may not go yet, it does so by itself: a page out of sight does not read again (TanStack Query
   * waits for the window), and would be found as it was left, still loading.
   */
  private login(): boolean {
    const hidden = document.visibilityState !== 'visible';
    if ((hidden && this.seen && !this.opening()) || this.atWork()) return false;
    // Reads that fail together leave together.
    const since = Date.now() - noted(ASKED);
    if (since < LOGIN_AGAIN_MS) {
      if (hidden && !this.cameBack) this.loginIn(LOGIN_AGAIN_MS - since);
      return this.leaving;
    }
    note(ASKED, Date.now());
    this.leaving = true;
    this.leave({ address: this.address(), build: buildOfPage(), answers: this.packed });
    return true;
  }
}

function isCurrent(answer: Response): boolean {
  const age = Date.now() - Number(answer.headers.get(CAME));
  return age < KEEP_MS && answer.headers.get(FOR_BUILD) === buildOfPage();
}
