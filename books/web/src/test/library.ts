/** Two made-up books and their shelf, in the API's wire JSON and in the converter's files. */
import type { Text } from '../text.ts';

export const LAKE = 'b-00000000000000000001';
export const HILL = 'b-00000000000000000002';

const NOON = '2026-12-20T20:00:00Z';

export const lake = {
  name: `books/${LAKE}`,
  title: 'The Lake',
  author: 'A. Writer',
  state: 'ready',
  size_bytes: 3_000_000,
  converted_bytes: 200_000,
  page_count: 12,
  letter_count: 100,
  revision: 2,
  place: { block: 'b2', chapter: 1, page: 9, letter: 60, device: 'Mac·1111', read_time: NOON },
  mark_count: 1,
  create_time: '2026-12-01T20:00:00Z',
};

export const hill = {
  name: `books/${HILL}`,
  title: '小山',
  state: 'converting',
  progress_percent: 40,
  size_bytes: 1_000_000,
  create_time: '2026-12-02T20:00:00Z',
};

export const shelf = {
  name: 'shelf',
  items: [{ book: lake.name }, { book: hill.name }],
  books: [lake, hill],
  etag: 'v1',
};

export const manifest = {
  title: 'The Lake',
  author: 'A. Writer',
  lang: 'en',
  offset: 2,
  n: 100,
  pages: 12,
  chapters: [
    { f: 'c/0.json', t: 'One', p: 1, p1: 6, n: 40, s: 0, b: 0 },
    { f: 'c/1.json', t: 'Two', p: 7, p1: 12, n: 60, s: 40, b: 2 },
  ],
  toc: [
    [1, 'One', 0, 'b0', 1, 0],
    [1, 'Two', 1, 'b2', 7, 40],
  ],
};

export const lakeText = { ...manifest, id: LAKE, revision: 2 } as unknown as Text;
