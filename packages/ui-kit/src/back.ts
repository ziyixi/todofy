/**
 * The browser's Back (the swipe from the edge on a phone) closes the window that is open, and only then leaves the page.
 * Each open window has an entry in the history, with the page's own address and state plus how many windows are open
 * there. A window with an address of its own (`#/flows/site`) has such an entry already and gets no second one.
 */
const MARK = 'pcWindows';
/** A press on a link closes a window before the browser follows the link: the entry is given back after that. */
const SETTLE_MS = 50;

interface Held {
  readonly close: () => void;
  /** The address it was opened at. */
  readonly href: string;
}

const held: Held[] = [];
/** The address, while the browser is on its way back over the entries of closed windows. */
let returning: string | null = null;
let settling: ReturnType<typeof setTimeout> | undefined;

/** The address at the last press or key. A window that opens at another address was opened by going to its own. */
let pressedAt: string | null = null;

function marked(): number {
  const state: unknown = window.history.state;
  if (typeof state !== 'object' || state === null || !(MARK in state)) return 0;
  return typeof state[MARK] === 'number' ? state[MARK] : 0;
}

/** Gives every open window its entry, and takes back the entries of those that have closed. */
function settle(): void {
  clearTimeout(settling);
  // The page can be gone by now, as a test's is.
  if (typeof window === 'undefined' || returning !== null) return;
  const over = marked() - held.length;
  if (over > 0) {
    returning = window.location.href;
    window.history.go(-over);
  }
  for (let count = marked() + 1; count <= held.length; count += 1)
    window.history.pushState({ ...(window.history.state as object | null), [MARK]: count }, '');
}

function settleSoon(): void {
  clearTimeout(settling);
  settling = setTimeout(settle, SETTLE_MS);
}

function moved(event: PopStateEvent): void {
  const back = returning;
  returning = null;
  if (back === window.location.href) {
    // The page stayed where it was: its router has nothing to do.
    event.stopImmediatePropagation();
    settle();
    return;
  }
  const leaving = held.slice(marked());
  if (leaving[0]?.href === window.location.href) event.stopImmediatePropagation();
  for (const { close } of leaving.reverse()) close();
  // A window that asks before it closes, or does not close, is still there and gets its entry again. An entry of a window
  // that closed when the page was left (a link in it) is passed over.
  settleSoon();
}

/** Lets Back call `close` of a window that opens now; answers what to call once it has closed, however that came. */
export function closeOnBack(close: () => void): () => void {
  if (pressedAt !== window.location.href) return () => {};
  const own: Held = { close, href: pressedAt };
  held.push(own);
  settle();
  return () => {
    const at = held.indexOf(own);
    if (at < 0) return;
    held.splice(at, 1);
    settleSoon();
  };
}

if (typeof window !== 'undefined') {
  const pressed = () => {
    pressedAt = window.location.href;
  };
  // Captured, to come before what the page does with a press, and before its router.
  window.addEventListener('click', pressed, true);
  window.addEventListener('keydown', pressed, true);
  window.addEventListener('popstate', moved, true);
}
