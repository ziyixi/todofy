/**
 * The way to the login and back. Renewing a login loads the page anew, and it is to look as if nothing had happened: it
 * comes back scrolled to where it was, with the answers it showed (answers.ts) until the service has given new ones.
 *
 * What it takes along is in this tab's own storage, is read once by the next page load, and counts only when that load
 * was the login's: its page came by the network, so whoever sees it has passed the login.
 */

/** An address with this in its query is never answered from the cache (worker.ts), so a login can be renewed there. */
export const LOGIN_PARAMETER = 'login';
/** The longest way there and back: Access may ask for a click. */
export const TRIP_MS = 5 * 60_000;
/** How long the page may take to be long enough again to be scrolled to where it was. */
export const SCROLL_BACK_MS = 10_000;
const LUGGAGE = 'app-login-trip';

export interface Trip {
  /** Where the page is loaded again. */
  readonly address: string;
  /** How far down it was; 0 when it comes back to another address than it left. */
  readonly top: number;
  /** The build that showed the answers, and their texts by their addresses. */
  readonly build: string;
  readonly answers: Readonly<Record<string, string>>;
}

/** Where to send the page when the API says the login has run out. */
export function loginAddress(from: string = location.href): string {
  const address = new URL(from);
  address.searchParams.set(LOGIN_PARAMETER, '1');
  return address.href;
}

/** Goes to renew the login. */
export function goToLogin({
  address = loginAddress(),
  build = '',
  answers = {},
}: Partial<Omit<Trip, 'top'>> = {}): void {
  const same = address === loginAddress();
  const note = (): void => {
    const top = same ? Math.round(scrollY) : 0;
    // Without its answers if they are too much for the storage, and without anything if there is none.
    void (pack({ address, top, build, answers }) || pack({ address, top, build, answers: {} }));
  };
  note();
  // The page is still there, and may be scrolled, until the login answers.
  window.addEventListener('pagehide', note, { once: true });
  location.assign(address);
}

function pack(trip: Trip): boolean {
  try {
    sessionStorage.setItem(LUGGAGE, JSON.stringify({ ...trip, at: Date.now() }));
    return true;
  } catch {
    return false;
  }
}

/** What this page brought back from the login, or undefined when it does not come from there. The note of it goes. */
export function backFromLogin(): Trip | undefined {
  try {
    const packed = sessionStorage.getItem(LUGGAGE);
    sessionStorage.removeItem(LUGGAGE);
    if (packed === null || !new URL(location.href).searchParams.has(LOGIN_PARAMETER)) return undefined;
    const trip = JSON.parse(packed) as Trip & { readonly at: number };
    if (Date.now() - trip.at >= TRIP_MS) return undefined;
    return trip.address === location.href ? trip : { ...trip, top: 0 };
  } catch {
    return undefined;
  }
}

/** Scrolls to `top` as soon as the page is long enough, unless the owner does something first. */
export function scrollBack(top: number): void {
  if (top <= 0) return;
  const until = Date.now() + SCROLL_BACK_MS;
  const over = new AbortController();
  for (const type of ['pointerdown', 'keydown', 'wheel', 'touchmove'])
    window.addEventListener(type, () => over.abort(), { capture: true, passive: true, signal: over.signal });
  const look = (): void => {
    if (over.signal.aborted) return;
    const reached = document.documentElement.scrollHeight - innerHeight >= top;
    if (reached) scrollTo({ top, behavior: 'instant' });
    if (reached || Date.now() > until) over.abort();
    else requestAnimationFrame(look);
  };
  look();
}
