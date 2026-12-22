/**
 * Practising without a network: the page starts from the files kept on this device (@ziyixi/offline-shell), and so do
 * the files pdf.js reads only for some scores, such as a scanned one.
 */
import { startOffline, type Offline, type OfflineOptions } from '@ziyixi/offline-shell';

export { loginAddress } from '@ziyixi/offline-shell';

declare global {
  interface ImportMetaEnv {
    /** Where the files pdf.js reads by itself are, with a slash at its end (../vite.config.ts). */
    readonly VITE_PDF_FILES: string;
  }
}

export interface PianoOffline {
  /** Every score opens without a network from now on. */
  readonly onReady?: () => void;
  /** A newer version of the page waits; `apply()` loads it. */
  readonly onUpdate?: () => void;
}

/** Call it once, when the page has drawn itself. */
export function offline({ onReady, onUpdate }: PianoOffline): Pick<Offline, 'apply'> {
  const options: OfflineOptions = {
    onReady: () => {
      void shell.keepLater().then((whole) => {
        if (whole) onReady?.();
      });
    },
    ...(onUpdate === undefined ? {} : { onUpdate }),
  };
  const shell = startOffline(options);
  return shell;
}
