/**
 * What the page, the service worker and the Vite plugin tell each other, and the part of a service worker's global scope
 * that TypeScript's page library lacks. Types only: worker.ts imports nothing at run time.
 */

/** What the plugin writes at the top of dist/sw.js. */
export interface Build {
  /** Made of every file's bytes and the worker's own code: another build is another version. */
  readonly version: string;
  /** The page's path, with its last slash: `/`, or the path under which the app has the page and all of its files. */
  readonly base: string;
  /** Whether a version waits until the page asks it to take over. */
  readonly waits: boolean;
  /** The files of this version under `<base>assets/` that the page names. Without them it is another's, or a login's. */
  readonly marks: readonly string[];
  /** The page and what it needs to start, kept when the version installs. */
  readonly first: readonly string[];
  /** Big files that change their path when they change, kept the first time each is read. */
  readonly later: readonly string[];
  /** Beginnings of paths whose files the page keeps by itself, in caches of its own. */
  readonly pageKeeps: readonly string[];
  /** Further paths of the service, which are never answered here. */
  readonly network: readonly string[];
}

/**
 * What a page asks of a worker. The two can be of different versions, so these names stay. `make-way` goes to the running
 * worker and `take-over` to the one that waits. The others are questions, answered with a boolean on the port that comes
 * with them: `keep-later` whether every later file is kept now, `left-behind` whether an earlier version gave the asking
 * window its page. `is-page` comes only from a page of a release before 2026-12-24, which loads itself again under the
 * owner's eyes unless it hears that it is the new version's.
 */
export interface ToWorker {
  readonly type: `offline-shell:${'make-way' | 'take-over' | 'keep-later' | 'left-behind' | 'is-page'}`;
}

interface Extendable {
  waitUntil(work: Promise<unknown>): void;
}

export interface FetchEvent extends Extendable {
  readonly request: Request;
  /** The window a navigation is for. */
  readonly resultingClientId: string;
  respondWith(answer: Promise<Response>): void;
}

export interface MessageEventIn extends Extendable {
  readonly data: unknown;
  readonly ports: readonly { postMessage(message: unknown): void }[];
  readonly source: { readonly id: string } | null;
}

export interface WorkerScope {
  readonly location: { readonly origin: string };
  readonly registration: { readonly installing: unknown; readonly waiting: unknown };
  readonly clients: {
    claim(): Promise<void>;
    get(id: string): Promise<unknown>;
    matchAll(options: { type: 'window'; includeUncontrolled: boolean }): Promise<readonly { readonly id: string }[]>;
  };
  skipWaiting(): Promise<void>;
  addEventListener(type: 'install' | 'activate', listener: (event: Extendable) => void): void;
  addEventListener(type: 'fetch', listener: (event: FetchEvent) => void): void;
  addEventListener(type: 'message', listener: (event: MessageEventIn) => void): void;
}
