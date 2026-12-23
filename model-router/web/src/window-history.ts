/**
 * The one window of a page and the browser's history. What the window shows is in the address, so each thing in it is
 * an entry that Back leaves again. Closing goes back to the page under the window: no entry is added, and Back never
 * opens again what was closed.
 */

/** Kept in each entry: how many entries back the page lies, 0 where none is known (the window's own link was opened). */
interface Entry {
  readonly over?: number;
}

const overOf = (): number | undefined => (window.history.state as Entry | null)?.over;

/** The page of an address, and what its window shows: `#/requests/<id>?app=todofy` is requests and the id. */
function read(hash: string): { page: string; inside: string } {
  const [path = ''] = hash.split('?');
  const [, page = 'overview', ...inside] = path.split('/');
  return { page, inside: inside.join('/') };
}

let over = 0;
let closing = false;

/** Marks the entry the browser is at now, once; `from` is the address it came from, if this page was there. */
function mark(from?: string): void {
  closing = false;
  const known = overOf();
  if (known === undefined) {
    const [last, next] = [read(from ?? ''), read(window.location.hash)];
    if (from === undefined || !next.inside || last.page !== next.page) over = 0;
    else if (!last.inside) over = 1;
    else if (over > 0) over += 1;
    window.history.replaceState({ ...(window.history.state as object | null), over }, '');
  } else over = known;
}

mark();
window.addEventListener('hashchange', (event) => mark(new URL(event.oldURL).hash));

/** Leaves the window for `page`, the address of what is under it. */
export function closeWindow(page: string): void {
  // The way back takes a moment, and a second press must not go further.
  if (closing) return;
  closing = true;
  const steps = overOf() ?? 0;
  if (steps > 0) window.history.go(-steps);
  else window.location.replace(page);
}
