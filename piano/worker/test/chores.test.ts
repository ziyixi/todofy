/** When PianoState's chores are due, and what a step does (src/chores.ts), over a store of two rows. */
import { describe, expect, it, vi } from 'vitest';
import { Chores } from '../src/chores.ts';
import { DAY_MS } from '../src/limits.ts';
import type { Leftover, Store } from '../src/store.ts';

const NOW = Date.parse('2026-12-22T12:00:00Z');
const PIECE = 'piece-of-tests-a';

function chores(waitedDays: number | null, leftover?: Leftover, listing: { more?: boolean } = {}) {
  const store = {
    firstToGo: () => (waitedDays === null ? undefined : { id: PIECE, since: NOW - waitedDays * DAY_MS }),
    firstLeftover: () => leftover,
    purge: vi.fn(),
    leave: vi.fn(),
    dropLeftover: vi.fn(),
  };
  const list = () => Promise.resolve({ objects: [{ key: 'a-file' }], truncated: listing.more ?? false });
  const bucket = { list, delete: vi.fn(() => Promise.resolve()) };
  const made = new Chores(store as unknown as Store, bucket as unknown as R2Bucket, (fn) => {
    fn();
  });
  return { made, store, bucket };
}

describe('the chores', () => {
  it('are due when a piece waited 30 days to go or left files are due, whichever comes first', () => {
    expect(chores(null).made.due()).toBe(Infinity);
    expect(chores(10).made.due()).toBe(NOW + 20 * DAY_MS);
    expect(chores(10, { prefix: 'x/', due_at: NOW + DAY_MS }).made.due()).toBe(NOW + DAY_MS);
  });

  it('purge a piece and leave its files for 35 days more', async () => {
    const { made, store, bucket } = chores(30);
    await made.step(NOW);
    expect(store.purge).toHaveBeenCalledWith(PIECE);
    expect(store.leave).toHaveBeenCalledWith({ prefix: `evidence/scores/${PIECE}/`, due_at: NOW + 35 * DAY_MS });
    expect(bucket.delete).not.toHaveBeenCalled();
  });

  it('delete left files a page at a time, and forget them after the last', async () => {
    const leftover = { prefix: 'evidence/scores/x/', due_at: NOW };
    const more = chores(29, leftover, { more: true });
    await more.made.step(NOW);
    expect(more.bucket.delete).toHaveBeenCalledWith(['a-file']);
    expect([more.store.purge, more.store.dropLeftover].map(({ mock }) => mock.calls.length)).toEqual([0, 0]);
    const last = chores(null, leftover);
    await last.made.step(NOW);
    expect(last.store.dropLeftover).toHaveBeenCalledWith(leftover.prefix);
  });
});
