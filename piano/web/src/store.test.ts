import { IDBDatabase, IDBFactory } from 'fake-indexeddb';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { Store } from './store.ts';
import { fileOf, pieceOf, strokeOf } from './test/pieces.ts';

async function opened(): Promise<Store> {
  const store = new Store();
  await store.load();
  return store;
}

beforeEach(() => {
  vi.stubGlobal('navigator', { storage: { persist: () => Promise.resolve(true) } });
  vi.stubGlobal('indexedDB', new IDBFactory());
});

it('has everything again after the app was closed: pieces, files, what is not sent yet, and its own name', async () => {
  const store = await opened();
  await store.add(pieceOf('nocturne-1'), [fileOf(4)]);
  store.change('nocturne-1', (piece) => ({ ...piece, strokes: [strokeOf('stroke-0001')], bpm: 72 }));
  store.heardAll(5);
  store.meet('shelf-1');
  expect(store.pencil).toBe(false);
  store.wrote();
  const again = await opened();
  expect(again.pencil).toBe(true);
  expect(again.device).toBe(store.device);
  expect([again.synced, again.shelf]).toEqual([5, 'shelf-1']);
  expect(again.piece('nocturne-1')).toEqual(store.piece('nocturne-1'));
  expect(again.pending('nocturne-1')).toMatchObject({ create: true, fields: ['bpm'], strokes: ['stroke-0001'] });
  expect(again.hasFiles('nocturne-1')).toBe(true);
  expect((await again.files('nocturne-1'))?.[0]?.byteLength).toBe(4);
});

it('forgets a piece with its files, and one that lay in the bin for a month once the server knows', async () => {
  const store = await opened();
  await store.add(pieceOf('nocturne-1'), [fileOf()]);
  await store.add(pieceOf('waltz-001'), [fileOf()]);
  store.forget('nocturne-1');
  store.bring('waltz-001', 'in');
  expect((await opened()).every.map(({ id }) => id)).toEqual(['waltz-001']);
  vi.spyOn(Date, 'now').mockReturnValue(Date.now() + 31 * 86_400_000);
  const later = await opened();
  const waltz = later.piece('waltz-001') ?? expect.unreachable();
  later.settle(later.pending('waltz-001'), waltz);
  const last = await opened();
  expect(last.every).toEqual([]);
  expect(last.hasFiles('waltz-001')).toBe(false);
});

describe('a device that does not answer', () => {
  /** Every new step on the storage fails as `how` says, until it is taken back. */
  function broken(how: () => IDBTransaction): () => void {
    const spy = vi.spyOn(IDBDatabase.prototype, 'transaction').mockImplementation(how);
    return () => spy.mockRestore();
  }
  const dead = (): never => {
    throw new DOMException('The database connection is closing.', 'InvalidStateError');
  };

  it('is opened again when iPadOS closed it, and nothing is lost', async () => {
    const store = await opened();
    await store.add(pieceOf('nocturne-1'), [fileOf()]);
    const transaction = vi.spyOn(IDBDatabase.prototype, 'transaction').mockImplementationOnce(dead);
    store.change('nocturne-1', (piece) => ({ ...piece, bpm: 72 }));
    await vi.waitFor(() => expect(transaction).toHaveBeenCalledTimes(2));
    vi.restoreAllMocks();
    expect(store.failing).toBe(false);
    expect((await opened()).piece('nocturne-1')?.bpm).toBe(72);
  });

  it('keeps the change in the page, says so, and gets it with the next one', async () => {
    const store = await opened();
    await store.add(pieceOf('nocturne-1'), [fileOf()]);
    const said = vi.fn();
    const heard = vi.fn();
    store.onFailing = said;
    store.onChange = heard;
    const mend = broken(dead);
    store.change('nocturne-1', (piece) => ({ ...piece, bpm: 72 }));
    expect(store.piece('nocturne-1')?.bpm).toBe(72);
    expect(heard).toHaveBeenCalledOnce();
    await vi.waitFor(() => expect(store.failing).toBe(true));
    await expect(store.keepFiles('waltz-001', [fileOf()])).rejects.toThrow('存不下');
    expect(store.hasFiles('waltz-001')).toBe(false);
    mend();
    store.retry();
    await vi.waitFor(() => expect(store.failing).toBe(false));
    expect(said).toHaveBeenCalledTimes(2);
    expect((await opened()).piece('nocturne-1')?.bpm).toBe(72);
  });
});

it('keeps nothing more after another window took over', async () => {
  const store = await opened();
  await store.add(pieceOf('nocturne-1'), [fileOf()]);
  store.close();
  store.change('nocturne-1', (piece) => ({ ...piece, bpm: 72 }));
  expect((await opened()).piece('nocturne-1')?.bpm).toBe(60);
});

it('works for a visit in a window that keeps nothing', async () => {
  vi.stubGlobal('indexedDB', undefined);
  const store = await opened();
  expect(store.lasting).toBe(false);
  await store.add(pieceOf('nocturne-1'), [fileOf(3)]);
  expect((await store.files('nocturne-1'))?.[0]?.byteLength).toBe(3);
  expect(store.hasFiles('nocturne-1')).toBe(true);
});

it('shows the piece played last first', async () => {
  const store = await opened();
  await store.add(pieceOf('nocturne-1', { opened: 1 }), []);
  await store.add(pieceOf('waltz-001', { opened: 2 }), []);
  expect(store.all.map(({ id }) => id)).toEqual(['waltz-001', 'nocturne-1']);
});
