/**
 * A converted file that did not come is asked for again by the page itself: now and then the store behind the service
 * fails for some seconds, and the browser shows a picture that failed once as a broken one until the page is loaded anew.
 */
export const wait = (ms: number): Promise<void> => new Promise((resolve) => setTimeout(resolve, ms));

const PICTURE_WAITS_MS: readonly number[] = [2000, 8000, 30_000];
const FILE_WAITS_MS: readonly number[] = [1000, 4000];

/** Asks for each picture under `root` that fails again, a few times, for as long as it is shown. */
export function askPicturesAgain(root: Document | HTMLElement): void {
  const asked = new WeakMap<HTMLImageElement, { readonly src: string; readonly times: number }>();
  const again = ({ target }: Event): void => {
    if (!(target instanceof HTMLImageElement)) return;
    const { src } = target;
    const before = asked.get(target);
    const times = before?.src === src ? before.times : 0;
    const waits = PICTURE_WAITS_MS[times];
    if (waits === undefined) return;
    asked.set(target, { src, times: times + 1 });
    void wait(waits).then(() => {
      if (target.isConnected && target.src === src) target.src = src;
    });
  };
  // A picture's error does not bubble: it is heard on its way down.
  root.addEventListener('error', again, true);
}

/** A converted file; one the service failed to give is asked for again, but nothing waits for a network that is gone. */
export async function fetchFile(url: string, init: RequestInit = {}): Promise<Response> {
  const ask = (): Promise<Response> => fetch(url, { credentials: 'same-origin', redirect: 'error', ...init });
  for (const waits of FILE_WAITS_MS) {
    const response = await ask();
    if (response.status < 500) return response;
    await wait(waits);
  }
  return ask();
}
