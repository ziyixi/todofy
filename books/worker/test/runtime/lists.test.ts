/** The lists of the owner API end to end in workerd, as the assistant's tools read them. Invented books only. */
import { Mark_Color as Color } from '@ziyixi/proto/books/ui/v1/reading_pb';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import {
  addBook,
  convertNext,
  FOUND,
  ready,
  reasonOf,
  rejection,
  startHarness,
  until,
  type Harness,
} from './harness.ts';

const A = 'invented-book-a';
const B = 'invented-book-b';
const TEXTS = FOUND.map((row) => row[3]);

let h: Harness;
beforeEach(async () => {
  h = await startHarness();
  await ready(h);
  await addBook(h, A);
  await convertNext(h, 'The Older Book', {
    'book.json': JSON.stringify({
      v: 1,
      toc: [
        [1, 'First', 0, 'b1', 1, 0],
        ['a heading that is none'],
        [2, 'Part of it', 0, 'b2', 1, 39],
        [1, '第三段', 1, 'b3', 2, 83],
      ],
    }),
  });
  await addBook(h, B);
  await convertNext(h, 'The Newer Book', {
    'book.json': JSON.stringify({ v: 1, toc: [], chapters: [{ t: 'All of it', p: 1, s: 0, b: 1 }] }),
  });
  await until('the texts', async () => (await passages('books/-')).length === 2 * TEXTS.length);
});
afterEach(async () => {
  await h.dispose();
});

const refusal = async (call: Promise<unknown>) => reasonOf(await rejection(call));
const passages = async (parent: string, more: Parameters<Harness['assistant']['listPassages']>[0] = {}) =>
  (await h.assistant.listPassages({ parent, ...more })).passages;
const mark = (book: string, id: string, quote: string, note = '') =>
  h.api.updateMark({
    mark: { name: `books/${book}/marks/${id}`, startBlock: 'b1', endBlock: 'b1', quote, note, color: Color.AMBER },
    allowMissing: true,
  });

/** Every page of a list, one item each. */
async function pages<T>(ask: (pageToken: string) => Promise<{ items: T[]; nextPageToken: string }>): Promise<T[]> {
  const all: T[] = [];
  for (let token = '', first = true; first || token !== ''; first = false) {
    const { items, nextPageToken } = await ask(token);
    expect(items.length).toBeLessThanOrEqual(1);
    all.push(...items);
    token = nextPageToken;
  }
  return all;
}

describe('the books', () => {
  it('come with the one read or added last first, by words of their title, and without the deleted ones', async () => {
    const names = async (filter = '') => (await h.assistant.listBooks({ filter })).books.map(({ name }) => name);
    expect(await names()).toEqual([`books/${B}`, `books/${A}`]);
    const place = { block: 'b1', letter: 4, page: 1, device: 'phone' };
    await h.api.recordReading({ name: `books/${A}/reading`, place, day: new Date().toISOString().slice(0, 10) });
    expect(await names()).toEqual([`books/${A}`, `books/${B}`]);
    expect(await names('older nobody')).toEqual([`books/${A}`]);
    const one = await pages(async (pageToken) => {
      const { books, nextPageToken } = await h.assistant.listBooks({ pageSize: 1, pageToken });
      return { items: books.map(({ title }) => title), nextPageToken };
    });
    expect(one).toEqual(['The Older Book', 'The Newer Book']);
    await h.api.deleteBook({ name: `books/${A}` });
    expect(await names()).toEqual([`books/${B}`]);
  });
});

describe('the text', () => {
  it('runs on from a letter to a letter, a page at a time', async () => {
    const all = await passages(`books/${A}`);
    expect(all.map(({ text }) => text)).toEqual(TEXTS);
    expect(all[2]).toMatchObject({ name: `books/${A}/passages/b3`, chapter: 1, page: 2 });
    const [, second, third] = all;
    const between = { startLetter: second?.letter ?? 0, endLetter: third?.letter ?? 0 };
    expect((await passages(`books/${A}`, between)).map(({ text }) => text)).toEqual([TEXTS[1]]);
    const one = await pages(async (pageToken) => {
      const page = await h.assistant.listPassages({ parent: 'books/-', pageSize: 1, pageToken });
      return { items: page.passages.map(({ name }) => name), nextPageToken: page.nextPageToken };
    });
    expect(one).toEqual([B, A].flatMap((id) => FOUND.map((row) => `books/${id}/passages/${row[1]}`)));
  });

  it('is searched for every word of a filter, whatever its case', async () => {
    const found = async (parent: string, filter: string) =>
      (await passages(parent, { filter })).map(({ name }) => name);
    expect(await found(`books/${A}`, 'threads "second one"')).toEqual([`books/${A}/passages/b2`]);
    expect(await found('books/-', '线程')).toEqual([`books/${B}/passages/b3`, `books/${A}/passages/b3`]);
    expect(await found('books/-', 'threads 线程')).toEqual([]);
  });

  it('ends a page before it grows too long, and never leaves one empty', async () => {
    await h.api.convertBook({ name: `books/${A}` });
    const long = 'word '.repeat(3000);
    const rows = [0, 1, 2].map((n) => [0, `b${String(n)}`, 1, `${String(n)} ${long}${n === 1 ? long : ''}`]);
    const { nextPageToken: old } = await h.assistant.listPassages({ parent: `books/${A}`, pageSize: 1 });
    await convertNext(h, 'The Older Book', { 'find.json': JSON.stringify(rows) });
    await until('the new text', async () => (await passages(`books/${A}`, { filter: 'word' })).length > 0);
    const texts = await pages(async (pageToken) => {
      const page = await h.assistant.listPassages({ parent: `books/${A}`, pageToken });
      return { items: page.passages.map(({ text }) => text.slice(0, 1)), nextPageToken: page.nextPageToken };
    });
    expect(texts).toEqual(['0', '1', '2']);
    expect(await refusal(h.assistant.listPassages({ parent: `books/${A}`, pageSize: 1, pageToken: old }))).toBe(
      'BAD_REQUEST',
    );
  });

  it('has its headings, or its chapters where a book has none', async () => {
    const { sections } = await h.assistant.listSections({ parent: `books/${A}` });
    expect(sections.map(({ title, level, letter }) => [title, level, letter])).toEqual([
      ['First', 1, 0],
      ['Part of it', 2, 39],
      ['第三段', 1, 83],
    ]);
    expect((await h.assistant.listSections({ parent: `books/${B}` })).sections).toMatchObject([
      { name: `books/${B}/sections/b1`, title: 'All of it' },
    ]);
    const one = await pages(async (pageToken) => {
      const page = await h.assistant.listSections({ parent: `books/${A}`, pageSize: 1, pageToken });
      return { items: page.sections.map(({ page: at }) => at), nextPageToken: page.nextPageToken };
    });
    expect(one).toEqual([1, 1, 2]);
  });
});

describe('the marks', () => {
  it('come with the one made last first, in one book or all, by words of the quote or the note', async () => {
    await mark(A, 'mark-0001', 'warps', 'compare with the other book');
    await mark(B, 'mark-0002', 'threads');
    await mark(A, 'mark-0003', 'more Warps');
    const ids = async (parent: string, filter = '') =>
      (await h.assistant.listMarks({ parent, filter })).marks.map(({ name }) => name.slice(-1));
    expect(await ids('books/-')).toEqual(['3', '2', '1']);
    expect(await ids(`books/${A}`)).toEqual(['3', '1']);
    expect(await ids('books/-', 'warps')).toEqual(['3', '1']);
    expect(await ids('books/-', 'warps compare')).toEqual(['1']);
    const one = await pages(async (pageToken) => {
      const { marks, nextPageToken } = await h.assistant.listMarks({ parent: 'books/-', pageSize: 1, pageToken });
      return { items: marks.map(({ name }) => name.slice(-1)), nextPageToken };
    });
    expect(one).toEqual(['3', '2', '1']);
    await h.api.deleteBook({ name: `books/${A}` });
    expect(await ids('books/-')).toEqual(['2']);
    expect(await refusal(h.assistant.listMarks({ parent: `books/${A}` }))).toBe('NOT_FOUND');
  });
});

describe('the assistant', () => {
  it('changes nothing, and is told what is wrong with a request', async () => {
    expect(await refusal(h.assistant.deleteBook({ name: `books/${A}` }))).toBe('METHOD_NOT_ALLOWED');
    expect(await refusal(h.assistant.convertBook({ name: `books/${A}` }))).toBe('METHOD_NOT_ALLOWED');
    const bad = [
      () => h.assistant.listBooks({ filter: 'title:x' }),
      () => h.assistant.listBooks({ filter: 'a b c d e f' }),
      () => h.assistant.listBooks({ filter: 'a'.repeat(101) }),
      () => h.assistant.listBooks({ pageSize: -1 }),
      () => h.assistant.listBooks({ pageToken: 'none' }),
      () => h.assistant.listPassages({ parent: `books/${A}`, startLetter: -1 }),
    ];
    for (const ask of bad) expect(await refusal(ask())).toBe('BAD_REQUEST');
    expect(await refusal(h.assistant.listSections({ parent: 'books/-' }))).toBe('NOT_FOUND');
  });
});
