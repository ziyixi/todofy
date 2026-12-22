/**
 * One window at a time: each keeps the whole shelf in memory from its start and writes it back, so a second one would put
 * its older copy over what was written in the first. A later window can take over; the earlier one then stops.
 */
import { el, kitButton } from '@ziyixi/ui-dom';

const NAME = 'piano';
/** A window that is just being loaded again lets go of the lock a moment later. */
const PATIENCE = 1500;
const HERE = 'piano-here';

function elsewhere(root: HTMLElement): void {
  const here = (): void => {
    sessionStorage.setItem(HERE, '1');
    location.reload();
  };
  root.replaceChildren(
    el(
      'main',
      { class: 'elsewhere' },
      el('h1', {}, '练琴在另一个窗口里开着'),
      el('p', {}, '两个窗口一起开，写的批注会互相盖掉，所以一次只用一个。'),
      kitButton('在这里用', here, { kind: 'primary' }),
    ),
  );
  // Once the other window is closed this one goes on by itself.
  void navigator.locks.request(NAME, {}, () => location.reload()).catch(() => undefined);
}

/** Runs `start` in the only window, and what it answers when another window takes over; tells the owner in any other. */
export async function alone(root: HTMLElement, start: () => () => void): Promise<void> {
  // Old browsers, and a page that is not served over HTTPS.
  if (!('locks' in navigator)) {
    start();
    return;
  }
  const steal = sessionStorage.getItem(HERE) !== null;
  sessionStorage.removeItem(HERE);
  const options: LockOptions = steal ? { steal } : { signal: AbortSignal.timeout(PATIENCE) };
  const running: { stop?: () => void } = {};
  try {
    await navigator.locks.request(NAME, options, async () => {
      running.stop = start();
      // Held for as long as the page lives.
      await new Promise(() => undefined);
    });
  } catch {
    // Another window has it, or took it from this one.
    running.stop?.();
    elsewhere(root);
  }
}
