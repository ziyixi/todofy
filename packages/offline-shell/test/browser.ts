/** A stand-in for what a service worker sees: its global scope, the browser's caches and a site to read from. */
import { compileFunction } from 'node:vm';
import type { WorkerScope } from '../src/shapes.ts';

export const ORIGIN = 'https://app.test';

/** What the site answers for a path. A redirect is followed to `body`, as a login page is reached. */
export interface Answer {
  readonly body: string;
  readonly type?: string;
  readonly status?: number;
  readonly redirected?: boolean;
}

/** The app's server, which can be out of reach. `asked` has every request that came. */
export class Site {
  readonly files = new Map<string, Answer>();
  readonly asked: string[] = [];
  /** Paths the network never answers. */
  readonly hanging = new Set<string>();
  reachable = true;

  readonly fetch = (input: string | Request, init: RequestInit = {}): Promise<Response> => {
    const path = new URL(typeof input === 'string' ? input : input.url, ORIGIN).pathname;
    this.asked.push(path);
    if (!this.reachable) return Promise.reject(new TypeError('no network'));
    const { signal } = init;
    if (signal?.aborted === true) return Promise.reject(new Error('aborted'));
    if (this.hanging.has(path)) {
      return new Promise((_resolve, reject) => {
        signal?.addEventListener('abort', () => reject(new Error('aborted')));
      });
    }
    const answer = this.files.get(path) ?? { body: 'no such file', status: 404 };
    if (answer.redirected === true && init.redirect === 'error') return Promise.reject(new TypeError('redirected'));
    const response = new Response(answer.body, {
      status: answer.status ?? 200,
      headers: { 'content-type': answer.type ?? 'text/javascript' },
    });
    // What a page of the same origin gets; Node's own Response has no origin.
    Object.defineProperties(response, {
      type: { value: 'basic' },
      redirected: { value: answer.redirected ?? false },
    });
    return Promise.resolve(response);
  };
}

const pathOf = (key: string | { readonly url: string }): string =>
  new URL(typeof key === 'string' ? key : key.url, ORIGIN).pathname;

class Kept {
  readonly entries = new Map<string, Response>();
  match(key: string | Request): Promise<Response | undefined> {
    return Promise.resolve(this.entries.get(pathOf(key))?.clone());
  }
  put(key: string | Request, response: Response): Promise<void> {
    this.entries.set(pathOf(key), response);
    return Promise.resolve();
  }
  delete(key: string | Request): Promise<boolean> {
    return Promise.resolve(this.entries.delete(pathOf(key)));
  }
  keys(): Promise<{ url: string }[]> {
    return Promise.resolve([...this.entries.keys()].map((path) => ({ url: ORIGIN + path })));
  }
}

/** The browser of one owner: its caches, its open windows and the workers of the app. */
export class Browser {
  readonly caches = new Map<string, Kept>();
  readonly windows = new Set<string>();
  /** The windows that wait for their page: Chromium says nothing of one before it is there. */
  readonly loading = new Set<string>();
  /** The versions behind the one that runs. */
  readonly registration: { installing: object | null; waiting: object | null } = { installing: null, waiting: null };
  readonly site: Site;

  constructor(site: Site) {
    this.site = site;
  }

  /** The files a cache holds, sorted; undefined without that cache. */
  paths(name: string): string[] | undefined {
    const kept = this.caches.get(name);
    if (kept === undefined) return undefined;
    return [...kept.entries.keys()].filter((path) => !path.startsWith('/offline-shell/')).sort();
  }

  storage(): CacheStorage {
    const { caches } = this;
    const storage = {
      open: (name: string) => {
        const kept = caches.get(name) ?? new Kept();
        caches.set(name, kept);
        return Promise.resolve(kept);
      },
      keys: () => Promise.resolve([...caches.keys()]),
      delete: (name: string) => Promise.resolve(caches.delete(name)),
      match: async (key: string, { cacheName }: { cacheName?: string } = {}) => {
        for (const [name, kept] of caches) {
          const found = cacheName === undefined || cacheName === name ? await kept.match(key) : undefined;
          if (found !== undefined) return found;
        }
        return undefined;
      },
    };
    return storage as unknown as CacheStorage;
  }

  worker(code: string): Worker {
    return new Worker(this, code);
  }
}

type Listener = (event: object) => void;

/** One version of the service worker, running. */
export class Worker {
  private readonly browser: Browser;
  skipped = 0;
  claimed = 0;
  private readonly listeners = new Map<string, Listener>();

  constructor(browser: Browser, code: string) {
    this.browser = browser;
    const scope: WorkerScope = {
      location: { origin: ORIGIN },
      registration: browser.registration,
      clients: {
        claim: () => {
          this.claimed += 1;
          return Promise.resolve();
        },
        get: (id) =>
          browser.loading.has(id)
            ? new Promise(() => undefined)
            : Promise.resolve(browser.windows.has(id) ? { id } : undefined),
        matchAll: () => {
          const there = [...browser.windows].filter((id) => !browser.loading.has(id));
          return Promise.resolve(there.map((id) => ({ id })));
        },
      },
      skipWaiting: () => {
        this.skipped += 1;
        return Promise.resolve();
      },
      addEventListener: (type: string, listener: unknown) => {
        this.listeners.set(type, listener as Listener);
      },
    };
    const run = compileFunction(code, ['self', 'caches', 'fetch']) as (...globals: unknown[]) => void;
    run(scope, browser.storage(), browser.site.fetch);
  }

  /** Gives the worker an event and waits for all it promised. */
  private async give(type: string, fields: object = {}): Promise<void> {
    const work: Promise<unknown>[] = [];
    this.listeners.get(type)?.({ ...fields, waitUntil: (promise: Promise<unknown>) => work.push(promise) });
    // Work may bring more work.
    for (let done = 0; done < work.length; done += 1) await work[done];
  }

  async install(): Promise<void> {
    const { registration } = this.browser;
    registration.installing = this;
    try {
      await this.give('install');
      registration.waiting = this;
    } finally {
      registration.installing = null;
    }
  }

  activate(): Promise<void> {
    this.browser.registration.waiting = null;
    return this.give('activate');
  }

  push(): Promise<void> {
    return this.give('push');
  }

  /** A page's message; the answer on its port, when one came. */
  async say(type: string, from = '', files?: readonly string[]): Promise<unknown> {
    const answers: unknown[] = [];
    await this.give('message', {
      data: { type, files },
      source: { id: from },
      ports: [{ postMessage: (answer: unknown) => answers.push(answer) }],
    });
    return answers[0];
  }

  /** The body the worker answers a request with, or null when it leaves the request to the browser. */
  async ask(address: string, request: Partial<Request> = {}, resultingClientId = ''): Promise<string | null> {
    let answer: Promise<Response> | undefined;
    const work = this.give('fetch', {
      resultingClientId,
      request: {
        url: new URL(address, ORIGIN).href,
        method: 'GET',
        mode: 'no-cors',
        headers: new Headers(),
        ...request,
      },
      respondWith: (response: Promise<Response>) => {
        answer = response;
      },
    });
    const body = answer === undefined ? null : await (await answer).text();
    await work;
    return body;
  }

  /** What opening an address in a new window shows, as `ask`. */
  open(address: string, window = 'another'): Promise<string | null> {
    this.browser.windows.add(window);
    return this.ask(address, { mode: 'navigate' }, window);
  }
}
