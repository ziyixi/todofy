/**
 * For an app that needs the network but should open at once: the page starts from the device (index.ts), shows the
 * answers it was given last (answers.ts) and reads again behind them. The app wraps its transport and calls startQuick
 * once; its plugin has `waits: false`.
 *
 * A page never loads itself again under the owner's eyes, except to renew the login. A new release is fetched behind it
 * and is there at the next open.
 */
import { Answers, windowOpen, type KeepOptions } from './answers.ts';
import { startOffline } from './index.ts';
import { forgetTexts } from './kept.ts';
import { scrollBack } from './trip.ts';

export type { KeepOptions } from './answers.ts';

/** The page is tidied up when it has long been there. */
const TIDY_AFTER_MS = 20_000;
/** How often a page that is to draw itself anew looks whether the owner has put down what they were at. */
const LOOK_MS = 500;

/** What this file asks of a page's TanStack Query client. */
interface Queries {
  invalidateQueries(): Promise<unknown>;
  getQueryCache(): { getAll(): readonly Query[] };
}

interface Query {
  readonly state: { readonly status: string; readonly fetchStatus: string };
  setState(state: { data: undefined; dataUpdatedAt: number }): void;
}

export interface QuickOptions {
  /**
   * What came is not what the page shows: its queries read again, answered from what just came and not by the service a
   * second time. A query that fails then as well loses what it shows, so that the page says there what is wrong as it does
   * without kept answers, and not only shows what may be days old. The others stay as they are.
   */
  readonly queries?: Queries;
  /**
   * The same for a page that draws itself anew: called once all of its reads are there. It shows the old content until
   * the new is there, and draws an open window anew in place.
   */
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

/** Whether the owner has a field in hand, or words of theirs in an open window, which drawing the page anew would take away. */
function inHand(): boolean {
  const { activeElement } = document;
  return (
    (answers.typed && windowOpen()) ||
    activeElement instanceof HTMLInputElement ||
    activeElement instanceof HTMLTextAreaElement ||
    activeElement instanceof HTMLSelectElement
  );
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
    draw(failed).catch(() => undefined);
  };
  return (failed) => {
    one ||= failed;
    if (!waiting) now();
  };
}

function reading(queries: Queries): (failed: boolean) => Promise<void> {
  const onceMore = (): void => void read(true).catch(() => undefined);
  const read = async (failed: boolean): Promise<void> => {
    // Until every query is through, with as many tries as the app gives each.
    await queries.invalidateQueries();
    if (!failed || answers.atWork()) return;
    const all = queries.getQueryCache().getAll();
    for (const query of all) if (query.state.status === 'error') query.setState({ data: undefined, dataUpdatedAt: 0 });
    // Without a network nothing was asked for yet: what the page shows is judged when it is back.
    if (all.some(({ state }) => state.fetchStatus === 'paused'))
      window.addEventListener('online', onceMore, { once: true });
  };
  return read;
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
 * the worker then, so the page takes it away, with all that is kept, and the next open is the network's.
 */
async function lookFailed(script: string): Promise<void> {
  await answers.renewLogin(script);
  if (!(await isGone(script))) return;
  await (await navigator.serviceWorker.getRegistration())?.unregister();
  const shells = (await caches.keys()).filter((name) => name.startsWith('offline-shell-'));
  await Promise.all([forgetTexts(), ...shells.map((name) => caches.delete(name))]);
}

export function startQuick({ queries, redraw, base = '/' }: QuickOptions = {}): void {
  if (redraw !== undefined) {
    answers.whole = true;
    answers.onFresh = redrawing(redraw);
  } else if (queries !== undefined) {
    const read = reading(queries);
    answers.onFresh = (failed) => void read(failed).catch(() => undefined);
  }
  scrollBack(answers.trip?.top ?? 0);
  startOffline({
    base,
    // So that a new release is there at the next open.
    lookNow: true,
    onLookFailed: () => void lookFailed(`${base}sw.js`).catch(() => undefined),
  });
  setTimeout(() => void answers.tidy().catch(() => undefined), TIDY_AFTER_MS);
}
