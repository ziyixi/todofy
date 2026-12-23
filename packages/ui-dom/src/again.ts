/** A page left open: on a phone an app stays for days, and would go on showing yesterday's numbers as today's. */

/** A page read less long ago stays as it is: a glance at another app must not move what the owner was reading. */
export const OLD_AFTER_MS = 5 * 60_000;

const dayOf = (at: number): string => new Date(at).toDateString();

/**
 * Calls `read` when the page is shown again some minutes after it was last read, or on a new local day. Call it once
 * the page has been read; the function it answers ends it, for when the page is left.
 */
export function onShownAgain(read: () => void, now: () => number = () => Date.now()): () => void {
  let last = now();
  const look = () => {
    if (document.visibilityState !== 'visible') return;
    const at = now();
    if (at - last < OLD_AFTER_MS && dayOf(at) === dayOf(last)) return;
    last = at;
    read();
  };
  document.addEventListener('visibilitychange', look);
  return () => document.removeEventListener('visibilitychange', look);
}
