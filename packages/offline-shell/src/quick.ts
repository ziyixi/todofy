/**
 * For an app that needs the network but should open at once: the page starts from the device (index.ts), shows the
 * answers it was given last (answers.ts) and reads again behind them. The app wraps its transport and calls startQuick
 * once; its plugin has `waits: false`.
 */
import { ANSWERS, Answers, windowOpen, type KeepOptions } from './answers.ts';
import { startOffline } from './index.ts';

export type { KeepOptions } from './answers.ts';

/** When the page last loaded itself again into a new release, and how soon it may do so again. */
const RELOADED = 'app-reloaded';
const RELOAD_AGAIN_MS = 60_000;
/** The page is tidied up when it has long been there. */
const TIDY_AFTER_MS = 20_000;
/** How often a page that is to draw itself anew looks whether the owner has put down what they were at. */
const LOOK_MS = 500;

/** What this file asks of a page's TanStack Query client. */
interface Queries {
  invalidateQueries(): unknown;
  resetQueries(): unknown;
}

export interface QuickOptions {
  /**
   * What came is not what the page shows: its queries read again, answered from what just came and not by the service a
   * second time. After a failure they start from nothing, so that the page says what is wrong as it does without kept
   * answers, and not only shows what may be days old.
   */
  readonly queries?: Queries;
  /** The same for a page that draws itself anew: called once all of its reads are there, and resolves when it is drawn. */
  readonly redraw?: (failed: boolean) => Promise<void>;
  /** The page's path when it is not `/`: Vite's `base`. */
  readonly base?: string;
}

const answers = new Answers();

/** `send` with the kept answers in front of it, for `createHttpClient`: every client of the page through this one. */
export function keeping<C extends { readonly httpMethod: string; readonly url: string }>(
  send: (call: C) => Promise<Response>,
  options: KeepOptions,
): (call: C) => Promise<Response> {
  return answers.keeping(send, options);
}

/** The same for an app whose answers are the owner's own (answers.ts): none is kept, only the login is renewed. */
export function askingAlways<C extends { readonly httpMethod: string; readonly url: string }>(
  send: (call: C) => Promise<Response>,
): (call: C) => Promise<Response> {
  return answers.keeping(send, { only: [] });
}

/** Whether the owner has a window open or a field in hand, which drawing the page anew would take away. */
function inHand(): boolean {
  const { activeElement } = document;
  return (
    windowOpen() ||
    activeElement instanceof HTMLInputElement ||
    activeElement instanceof HTMLTextAreaElement ||
    activeElement instanceof HTMLSelectElement
  );
}

/** Draws the page anew without a blank moment in between, where the browser can hold the old picture meanwhile. */
async function drawAnew(draw: () => Promise<void>): Promise<void> {
  const { scrollX, scrollY } = window;
  const drawn = async (): Promise<void> => {
    await draw();
    window.scrollTo(scrollX, scrollY);
  };
  if (!('startViewTransition' in document)) {
    await drawn();
    return;
  }
  const change = document.startViewTransition(drawn);
  // Only the held picture is wanted, not the fade.
  change.ready.catch(() => undefined);
  await change.updateCallbackDone.finally(() => change.skipTransition());
}

function redrawing(draw: (failed: boolean) => Promise<void>): (failed: boolean) => void {
  let waiting = false;
  let one = false;
  const now = (): void => {
    waiting = inHand();
    if (waiting) {
      setTimeout(now, LOOK_MS);
      return;
    }
    const failed = one;
    one = false;
    drawAnew(() => draw(failed)).catch(() => undefined);
  };
  return (failed) => {
    one ||= failed;
    if (!waiting) now();
  };
}

function reading(queries: Queries): (failed: boolean) => void {
  return (failed) => void (failed && !answers.atWork() ? queries.resetQueries() : queries.invalidateQueries());
}

/** The page loads again into a new release by itself while the owner has not touched it, and else at its next open. */
function mayReload(): boolean {
  if (answers.touched) return false;
  try {
    if (Date.now() - Number(sessionStorage.getItem(RELOADED) ?? 0) < RELOAD_AGAIN_MS) return false;
    sessionStorage.setItem(RELOADED, String(Date.now()));
    return true;
  } catch {
    // Without a note of it, it could go on for ever.
    return false;
  }
}

/** Whether the service no longer has this script: it answers with its page, or says that there is none. */
async function isGone(script: string): Promise<boolean> {
  const asked = fetch(script, { credentials: 'same-origin', cache: 'no-store', redirect: 'manual' });
  const answer = await asked.catch(() => undefined);
  if (answer === undefined) return false;
  return answer.status === 404 || (answer.ok && (answer.headers.get('content-type') ?? '').startsWith('text/html'));
}

/**
 * The look for a new release failed. The login may have run out, which a page without a read of its own would not learn,
 * and stay on this release for good. Or the service went back to a release from before it had a worker: a browser keeps
 * the worker then, so the page takes it away, with all that is kept.
 */
async function lookFailed(script: string): Promise<void> {
  await answers.renewLogin(script);
  if (!(await isGone(script))) return;
  await (await navigator.serviceWorker.getRegistration())?.unregister();
  const ours = (await caches.keys()).filter((name) => name.startsWith('offline-shell-') || name === ANSWERS);
  await Promise.all(ours.map((name) => caches.delete(name)));
  if (mayReload()) answers.leave(answers.address());
}

export function startQuick({ queries, redraw, base = '/' }: QuickOptions = {}): void {
  if (redraw !== undefined) {
    answers.whole = true;
    answers.onFresh = redrawing(redraw);
  } else if (queries !== undefined) answers.onFresh = reading(queries);
  startOffline({
    base,
    lookNow: true,
    // The new version does not wait to be asked, but Chromium lets it take over only once the running one has been idle
    // for a while. Its page is the network's until then, and its files are kept already.
    onUpdate: () => {
      if (mayReload()) answers.leave(answers.address());
    },
    onLookFailed: () => void lookFailed(`${base}sw.js`).catch(() => undefined),
  });
  setTimeout(() => void answers.tidy().catch(() => undefined), TIDY_AFTER_MS);
}
