/** Keeps the screen on while a piece is open: both hands are on the keys, nobody touches the iPad. */
let wanted = false;
let lock: WakeLockSentinel | null = null;
/** One is asked for at a time: nobody would let go of the other, and the screen would never sleep again. */
let asking = false;

async function ask(): Promise<void> {
  if (!wanted || asking || lock !== null || document.visibilityState !== 'visible') return;
  asking = true;
  try {
    const got = await navigator.wakeLock.request('screen');
    lock = got;
    got.addEventListener('release', () => {
      if (lock === got) lock = null;
    });
  } catch {
    // Not allowed (low power mode, an embedded page): the screen sleeps as the device is set.
  }
  asking = false;
  // The piece may have been closed meanwhile.
  if (!wanted) stayAwake(false);
}

export function stayAwake(on: boolean): void {
  wanted = on;
  if (on) {
    void ask();
    return;
  }
  void lock?.release();
  // At once: the next piece may open before the release is told.
  lock = null;
}

// An iPad gives the first one only while a finger touches the page, and takes it back whenever the page is left.
for (const moment of ['visibilitychange', 'pointerup', 'keydown']) document.addEventListener(moment, () => void ask());
