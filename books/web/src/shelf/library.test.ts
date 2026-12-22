import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { HILL, LAKE, lake, shelf } from '../test/library.ts';
import { refusal, serve, type Asked } from '../test/server.ts';
import { idOf, Library, progress } from './library.ts';

const GET = 'GET /api/v1/shelf';
const PATCH = 'PATCH /api/v1/shelf';

/** Answers a new order as the service does: under the next version, or refused when it was made on an old one. */
function ordering(): (asked: Asked) => Response {
  let version = 1;
  return ({ body, what }) => {
    const sent = body as { etag?: string; items?: unknown[] };
    if (!what.includes('update_mask')) return refusal(400, 'BAD_REQUEST');
    if (sent.etag !== `v${String(version)}`) return refusal(409, 'SHELF_CHANGED');
    version++;
    return Response.json({ ...shelf, items: sent.items ?? [], etag: `v${String(version)}` });
  };
}

beforeEach(() => vi.useFakeTimers({ now: Date.UTC(2026, 11, 22, 18) }));
afterEach(() => vi.useRealTimers());

describe('the shelf', () => {
  it('sends changes one after another, each on the version before it', async () => {
    const order = ordering();
    const asked = serve({ [GET]: shelf, [`${PATCH}?update_mask=items,etag`]: order });
    const library = new Library();
    library.onError = (error) => expect.unreachable(String(error));
    await library.load();
    const folder = { id: 'f-1', title: '水', books: [LAKE, HILL] };
    const first = library.arrange([HILL, LAKE]);
    void library.arrange([folder]);
    void library.arrange([{ ...folder, title: '山水' }]);
    expect(library.items).toEqual([{ ...folder, title: '山水' }]);
    await first;
    expect(asked.map(({ what }) => what.split(' ')[0])).toEqual(['GET', 'PATCH', 'PATCH']);
    expect(library.items).toEqual([{ ...folder, title: '山水' }]);
  });

  it("shows another device's order when it was changed there first", async () => {
    let etag = 'v1';
    serve({
      [GET]: () => ({ ...shelf, etag }),
      [`${PATCH}?update_mask=items,etag`]: () => {
        etag = 'v7';
        return refusal(409, 'SHELF_CHANGED');
      },
    });
    const library = new Library();
    const told = vi.fn();
    library.onError = told;
    await library.load();
    await library.arrange([HILL, LAKE]);
    expect(told).toHaveBeenCalledOnce();
    expect(library.items).toEqual([LAKE, HILL]);
  });

  it('looks again while a book is being converted, and stops when all are ready', async () => {
    let books: unknown[] = shelf.books;
    const asked = serve({ [GET]: () => ({ ...shelf, books }) });
    const library = new Library();
    await library.load();
    await vi.advanceTimersByTimeAsync(4100);
    expect(asked).toHaveLength(2);
    books = [lake];
    await vi.advanceTimersByTimeAsync(4100);
    await vi.advanceTimersByTimeAsync(20_000);
    expect(asked).toHaveLength(3);
  });

  it('goes on with the unfinished book read last, before a new one and a finished one', async () => {
    const done = {
      ...lake,
      name: 'books/b-3',
      place: { ...lake.place, finished: true, read_time: '2026-12-21T20:00:00Z' },
    };
    const fresh = { ...lake, name: 'books/b-4', place: undefined, create_time: '2026-12-22T01:00:00Z' };
    serve({ [GET]: { ...shelf, books: [done, fresh, lake] } });
    const library = new Library();
    await library.load();
    expect(library.current === null ? '' : idOf(library.current)).toBe(LAKE);
    expect([...library.books.values()].map(progress)).toEqual([1, 0, 0.6]);
  });
});
