/** Waiting for a page to finish: what loads on scrolling, on a timer, or after a request of its own. */
import { textOf } from './text.ts';

const STEP_PX = 850;
const STEP_MS = 70;
const LOOK_MS = 500;
/** So many looks in a row at the same page mean it has settled. */
const SAME_LOOKS = 3;
const PLACEHOLDER = /^(?:loading|please wait|just a moment|加载中|正在加载|载入中|读取中|请稍候|请稍等)[\s.…。]*$/i;

export function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

/** Whether an element shows only that its content is still to come. */
export function isLoading(e: Element): boolean {
  const images = e instanceof HTMLImageElement ? [e] : [...e.querySelectorAll('img')];
  return PLACEHOLDER.test(textOf(e)) || images.some((image) => image.src !== '' && !image.complete);
}

/** Scrolls to the bottom (at most `maxHeight`) and back, so that lazy pictures and lists load. */
async function scrollThrough(maxHeight: number): Promise<void> {
  const end = () => Math.min(document.documentElement.scrollHeight, maxHeight) - innerHeight;
  for (let top = STEP_PX; top - STEP_PX < end(); top += STEP_PX) {
    scrollTo({ top, behavior: 'instant' });
    await sleep(STEP_MS);
  }
  scrollTo({ top: 0, behavior: 'instant' });
}

function look(): string {
  const loading = [...document.images].filter((image) => !image.complete).length;
  return `${String(loading)} ${String(document.documentElement.scrollHeight)} ${document.body.innerText}`;
}

/** Scrolls the page through and waits until it looks the same for a while, at most `settleMs`. */
export async function prepare(options: { readonly settleMs: number; readonly maxHeight: number }): Promise<void> {
  const end = performance.now() + options.settleMs;
  await scrollThrough(options.maxHeight);
  let last = look();
  for (let same = 1; same < SAME_LOOKS && performance.now() < end;) {
    await sleep(LOOK_MS);
    const now = look();
    same = now === last ? same + 1 : 1;
    last = now;
  }
}
