/**
 * The page's half of an app that starts without a network: it registers the service worker the Vite plugin builds
 * (`@ziyixi/offline-shell/vite`), says when the page would start offline and when a newer version waits, and goes over
 * to that version when the app decides. Where a browser has no service workers (plain http, a private window, a test)
 * it does nothing and says nothing.
 */
import type { ToWorker } from './shapes.ts';

/** An address with this in its query is never answered from the cache (worker.ts), so a login can be renewed there. */
export const LOGIN_PARAMETER = 'login';
/** The least time between two looks for a newer version. */
export const LOOK_EVERY_MS = 60 * 60_000;
/** How long a newer version may take to take over before the page loads again anyway. */
export const TAKE_OVER_MS = 5_000;
/** How long the later files may take in one go. */
export const KEEP_LATER_MS = 5 * 60_000;
/** How long the worker may take to say which version the page is of. */
const ANSWER_MS = 5_000;

export interface OfflineOptions {
  /** The page and its first files are kept: it would start without a network from now on. Once a page load. */
  readonly onReady?: () => void;
  /** A version newer than the page is kept: offer it, then call `apply`. Once for each version. */
  readonly onUpdate?: () => void;
  /** In place of `location.reload()`. */
  readonly reload?: () => void;
  /** The page's path when it is not `/`: Vite's `base`. */
  readonly base?: string;
  /**
   * Look for a newer version as soon as the page is there; the browser itself takes a few seconds longer. `onUpdate` says
   * nothing of one whose page this is already: the network gave it, after a login for example.
   */
  readonly lookNow?: boolean;
  /** That look failed: there is no network, or the login has run out and the page would stay as it is. */
  readonly onLookFailed?: () => void;
}

export interface Offline {
  /** Goes over to the newer version: it takes over and the page loads again, once. */
  apply(): void;
  /** Keeps the later files too; true when all of them are. Files kept before are not read again. */
  keepLater(): Promise<boolean>;
}

/** Where to send the page (`location.assign`) when the API says the login has run out. */
export function loginAddress(from: string = location.href): string {
  const address = new URL(from);
  address.searchParams.set(LOGIN_PARAMETER, '1');
  return address.href;
}

/** Back from the login: without this, the next load would ask the network again. */
function dropLogin(): void {
  const address = new URL(location.href);
  if (!address.searchParams.has(LOGIN_PARAMETER)) return;
  address.searchParams.delete(LOGIN_PARAMETER);
  history.replaceState(history.state, '', address.href);
}

function tell(worker: ServiceWorker, type: ToWorker['type']): void {
  worker.postMessage({ type } satisfies ToWorker);
}

/** A worker's answer; false when none comes in time: the browser stopped it, or it does not know the question. */
function ask(worker: ServiceWorker, question: ToWorker, within: number): Promise<boolean> {
  return new Promise((resolve) => {
    const { port1, port2 } = new MessageChannel();
    const done = (answer: boolean): void => {
      clearTimeout(late);
      port1.close();
      resolve(answer);
    };
    const late = setTimeout(() => done(false), within);
    port1.onmessage = (event: MessageEvent<boolean>) => done(event.data);
    worker.postMessage(question, [port2]);
  });
}

/** Whether the page is that version's already. */
function isPageOf(worker: ServiceWorker): Promise<boolean> {
  const named = document.querySelectorAll('script[src], link[href]');
  const files = [...named].map((each) => each.getAttribute(each.tagName === 'LINK' ? 'href' : 'src') ?? '');
  return ask(worker, { type: 'offline-shell:is-page', files }, ANSWER_MS);
}

/** Calls `found` with every version that waits behind a running one. */
function watch(registration: ServiceWorkerRegistration, found: (worker: ServiceWorker) => void): void {
  const waits = (worker: ServiceWorker | null): void => {
    // The first version of all waits for nobody.
    if (worker !== null && registration.active !== null) found(worker);
  };
  const follow = (coming: ServiceWorker | null): void => {
    coming?.addEventListener('statechange', () => {
      if (coming.state === 'installed') waits(coming);
    });
  };
  waits(registration.waiting);
  follow(registration.installing);
  registration.addEventListener('updatefound', () => follow(registration.installing));
}

/** Looks for a newer version when the page is shown again: an installed app stays open for days. */
function lookAgain(registration: ServiceWorkerRegistration): void {
  let last = Date.now();
  document.addEventListener('visibilitychange', () => {
    if (document.visibilityState !== 'visible' || !navigator.onLine) return;
    if (Date.now() - last < LOOK_EVERY_MS) return;
    last = Date.now();
    // Without a network or a login this version simply stays.
    registration.update().catch(() => undefined);
  });
}

/** Registering waits for the page to be there: what it reads must not compete with what the owner waits for. */
async function loaded(): Promise<void> {
  if (document.readyState === 'complete') return;
  await new Promise((resolve) => {
    window.addEventListener('load', resolve, { once: true });
  });
}

export function startOffline(options: OfflineOptions = {}): Offline {
  dropLogin();
  const { base = '/', reload = () => location.reload() } = options;
  const workers = 'serviceWorker' in navigator ? navigator.serviceWorker : undefined;
  if (workers === undefined) return { apply: reload, keepLater: () => Promise.resolve(false) };

  let registration: ServiceWorkerRegistration | undefined;
  let told: ServiceWorker | undefined;
  let going = false;

  const start = async (): Promise<void> => {
    await loaded();
    // Not registered again: that would wait for a look for a newer version that is under way, on a network that hangs.
    // Undefined from a test browser that blocks workers.
    const own: ServiceWorkerRegistration | undefined =
      (await workers.getRegistration()) ??
      (await workers.register(`${base}sw.js`, { scope: base, updateViaCache: 'none' }));
    if (own === undefined) return;
    registration = own;
    const newer = async (worker: ServiceWorker): Promise<void> => {
      if (worker === told) return;
      told = worker;
      if (options.lookNow === true && (await isPageOf(worker))) return;
      options.onUpdate?.();
    };
    // Another window went over to a newer version, or this page was just loading as one took over.
    const compare = async (): Promise<void> => {
      const worker = own.active;
      if (worker === null || going) return;
      if (await ask(worker, { type: 'offline-shell:left-behind' }, ANSWER_MS)) await newer(worker);
    };
    watch(own, (worker) => void newer(worker));
    lookAgain(own);
    workers.addEventListener('controllerchange', () => void compare());
    await workers.ready;
    options.onReady?.();
    if (options.lookNow === true) own.update().catch(() => options.onLookFailed?.());
    await compare();
  };
  start().catch(() => undefined);

  return {
    apply: () => {
      if (going) return;
      going = true;
      const waiting = registration?.waiting ?? null;
      // Another window went over already: this page only has to load again.
      if (waiting === null) {
        reload();
        return;
      }
      const leave = (): void => {
        clearTimeout(late);
        workers.removeEventListener('controllerchange', leave);
        reload();
      };
      const late = setTimeout(leave, TAKE_OVER_MS);
      workers.addEventListener('controllerchange', leave);
      // While the running worker still reads files, no other can take over.
      if (registration?.active) tell(registration.active, 'offline-shell:make-way');
      tell(waiting, 'offline-shell:take-over');
    },
    keepLater: async () => {
      const worker = registration?.active ?? (await workers.getRegistration())?.active ?? null;
      if (worker === null) return false;
      return ask(worker, { type: 'offline-shell:keep-later' }, KEEP_LATER_MS);
    },
  };
}
