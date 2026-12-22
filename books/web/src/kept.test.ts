import { beforeEach, describe, expect, it, vi } from 'vitest';
import { kept } from './device.ts';
import { KeptBooks } from './kept.ts';
import { withCaches, type Caches } from './test/caches.ts';
import { HILL, LAKE, manifest } from './test/library.ts';
import { serve, type Answer, type Asked } from './test/server.ts';

const file = (id: string, revision: number, path: string): string => `/files/${id}/${String(revision)}/${path}`;
const of = (id: string, revision: number, coverWidth = 300) => ({ name: `books/${id}`, revision, coverWidth });
/** A book of two chapters, a figure in each, one of them twice, and one that the converter left out. */
function book(id: string, revision: number, size = 10): Record<string, Answer> {
  const bytes = (): Response => new Response(new Uint8Array(size), { headers: { 'content-type': 'image/webp' } });
  const files: Record<string, Answer> = {
    'book.json': manifest,
    'find.json': [],
    'c/0.json': ['<p id="b0">One</p><img src="f/p1-1.webp"><img src="f/p1-1.webp">'],
    'c/1.json': ['<img src="f/p9-1.webp"><img src="f/p9-2.webp">'],
    'cover.webp': bytes,
    'f/p1-1.webp': bytes,
    'f/p9-1.webp': bytes,
    'f/p9-2.webp': () => new Response('', { status: 404 }),
  };
  return Object.fromEntries(Object.entries(files).map(([path, answer]) => [`GET ${file(id, revision, path)}`, answer]));
}
const whole = ['book.json', 'c/0.json', 'c/1.json', 'cover.webp', 'f/p1-1.webp', 'f/p9-1.webp', 'find.json'];

let caches: Caches;
let books: KeptBooks;
const paths = (name: string): string[] => [...(caches.all.get(name)?.keys() ?? [])].sort();
const known = (): string[] => books.all.map(({ id, revision }) => `${id}/${String(revision)}`);
const files = (asked: readonly Asked[]): string[] => asked.map(({ what }) => what);

beforeEach(() => {
  vi.setSystemTime(Date.UTC(2026, 11, 22, 18));
  caches = withCaches();
  books = new KeptBooks();
});

describe('a kept book', () => {
  it('has its chapters, its words and every figure they show, but no picture of a page', async () => {
    const asked = serve(book(LAKE, 2));
    expect(await books.keep(of(LAKE, 2))).toBe(true);
    expect(paths(`books-text-${LAKE}-2`)).toEqual(whole.map((path) => file(LAKE, 2, path)));
    expect(books.bytes).toBe(caches.bytes);
    expect(new Set(files(asked)).size).toBe(asked.length);
    expect(kept('files')).toEqual([{ id: LAKE, revision: 2, bytes: caches.bytes, used: Date.now() }]);
  });

  it('without a cover is not asked for one', async () => {
    const asked = serve(book(LAKE, 2));
    expect(await books.keep(of(LAKE, 2, 0))).toBe(true);
    expect(files(asked)).not.toContain(`GET ${file(LAKE, 2, 'cover.webp')}`);
  });

  it('is not read again when it is opened again, only counted as used', async () => {
    const asked = serve({ ...book(LAKE, 2), ...book(HILL, 1) });
    await books.keep(of(LAKE, 2));
    vi.setSystemTime(Date.now() + 1000);
    await books.keep(of(HILL, 1));
    expect(known()).toEqual([`${HILL}/1`, `${LAKE}/2`]);
    asked.length = 0;
    vi.setSystemTime(Date.now() + 1000);
    expect(await books.keep(of(LAKE, 2))).toBe(true);
    expect(asked).toEqual([]);
    expect(known()).toEqual([`${LAKE}/2`, `${HILL}/1`]);
  });

  it('goes on where the network broke off, and is not called kept before', async () => {
    const { [`GET ${file(LAKE, 2, 'c/1.json')}`]: chapter = [], ...rest } = book(LAKE, 2);
    serve(rest);
    expect(await books.keep(of(LAKE, 2))).toBe(false);
    expect(books.all).toEqual([]);
    await books.tidy(new Map([[LAKE, 2]]));
    const asked = serve({ ...rest, [`GET ${file(LAKE, 2, 'c/1.json')}`]: chapter });
    expect(await books.keep(of(LAKE, 2))).toBe(true);
    expect(files(asked)).not.toContain(`GET ${file(LAKE, 2, 'book.json')}`);
    expect(books.bytes).toBe(caches.bytes);
  });

  it('is whole although the service failed to give one of its files at first', async () => {
    const name = `GET ${file(LAKE, 2, 'f/p9-1.webp')}`;
    const files = book(LAKE, 2);
    let tries = 0;
    serve({ ...files, [name]: () => (++tries < 2 ? new Response('', { status: 503 }) : new Response('a picture')) });
    expect(await books.keep(of(LAKE, 2))).toBe(true);
    expect(tries).toBe(2);
    expect(paths(`books-text-${LAKE}-2`)).toEqual(whole.map((path) => file(LAKE, 2, path)));
  });

  it('gives way to a newer revision only when that one is here', async () => {
    serve(book(LAKE, 2));
    await books.keep(of(LAKE, 2));
    expect(await books.keep(of(LAKE, 3))).toBe(false);
    expect(known()).toEqual([`${LAKE}/2`]);
    serve(book(LAKE, 3));
    expect(await books.keep(of(LAKE, 3))).toBe(true);
    expect(known()).toEqual([`${LAKE}/3`]);
    expect([...caches.all.keys()]).toEqual([`books-text-${LAKE}-3`]);
  });
});

describe('the room', () => {
  it('goes to the newest book: the one opened longest ago leaves a full disk', async () => {
    serve({ ...book(LAKE, 2, 1000), ...book(HILL, 1, 1000) });
    await books.keep(of(LAKE, 2));
    caches.room = caches.bytes * 1.5;
    vi.setSystemTime(Date.now() + 1000);
    expect(await books.keep(of(HILL, 1))).toBe(true);
    expect(known()).toEqual([`${HILL}/1`]);
  });

  it('is left alone by a book that does not fit at all', async () => {
    serve(book(LAKE, 2, 1000));
    caches.room = 1500;
    expect(await books.keep(of(LAKE, 2))).toBe(false);
    expect(caches.all.size).toBe(0);
  });

  it('is given back by a book that leaves the shelf, or that the owner takes away', async () => {
    serve({ ...book(LAKE, 2), ...book(HILL, 1) });
    await books.keep(of(LAKE, 2));
    await books.keep(of(HILL, 1));
    await books.tidy(new Map([[LAKE, 2]]));
    expect(known()).toEqual([`${LAKE}/2`]);
    await books.drop(LAKE);
    expect(caches.all.size).toBe(0);
    expect(kept('files')).toBeNull();
  });

  it('was taken by the browser: the book is no longer called kept', async () => {
    serve(book(LAKE, 2));
    await books.keep(of(LAKE, 2));
    caches.all.clear();
    await books.tidy(new Map([[LAKE, 2]]));
    expect(books.all).toEqual([]);
  });
});

it('keeps nothing where the browser has no caches', async () => {
  vi.unstubAllGlobals();
  const asked = serve(book(LAKE, 2));
  expect(await new KeptBooks().keep(of(LAKE, 2))).toBe(false);
  expect(asked).toEqual([]);
});
