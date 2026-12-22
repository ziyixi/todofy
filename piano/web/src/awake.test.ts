import { expect, it, vi } from 'vitest';
import { stayAwake } from './awake.ts';

/** The screen locks that are held, given out by the test. */
const held = new Set<EventTarget>();
let give: () => void = () => undefined;

Object.assign(navigator, {
  wakeLock: {
    request: (): Promise<EventTarget> =>
      new Promise((resolve) => {
        const lock = Object.assign(new EventTarget(), {
          release: async (): Promise<void> => {
            held.delete(lock);
            await Promise.resolve();
            lock.dispatchEvent(new Event('release'));
          },
        });
        give = () => {
          held.add(lock);
          resolve(lock);
        };
      }),
  },
});

const soon = (): Promise<unknown> => vi.waitFor(() => Promise.resolve());

it('holds one lock while a piece is open, and none afterwards', async () => {
  stayAwake(true);
  document.dispatchEvent(new Event('pointerup'));
  give();
  await soon();
  expect(held.size).toBe(1);
  // The next piece opens at once.
  stayAwake(false);
  stayAwake(true);
  give();
  await soon();
  document.dispatchEvent(new Event('pointerup'));
  await soon();
  expect(held.size).toBe(1);
  stayAwake(false);
  await soon();
  expect(held.size).toBe(0);
});

it('lets go of a lock that comes after the piece was closed', async () => {
  stayAwake(true);
  stayAwake(false);
  give();
  await soon();
  expect(held.size).toBe(0);
});
