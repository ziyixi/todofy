/** Reads pages away from the screen, so the interface stays quick while a new piece is taken in. */
import { analyse } from './analyse.ts';
import type { Grey } from './ink.ts';

export interface ReadAsk {
  readonly id: number;
  readonly grey: Grey;
  /** Where an earlier reading of the page found two pages parted. */
  readonly gutter?: number | undefined;
}

const post = (message: unknown): void => {
  (self as unknown as { postMessage: (message: unknown) => void }).postMessage(message);
};

self.addEventListener('message', (event: MessageEvent<ReadAsk>) => {
  const { id, grey, gutter } = event.data;
  try {
    post({ id, place: analyse(grey, gutter) });
  } catch {
    // A page that cannot be read is a page without systems; the rest of the piece is not lost with it.
    post({ id, place: { ratio: grey.h / grey.w, slope: 0, systems: [] } });
  }
});
