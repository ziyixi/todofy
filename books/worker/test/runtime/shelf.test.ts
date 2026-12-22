/** The shelf end to end in workerd: a file comes in, is converted, read, marked and searched. Invented books only. */
import { Book_Failure as Failure, Book_State as State } from '@ziyixi/proto/books/ui/v1/library_pb';
import { Mark_Color as Color } from '@ziyixi/proto/books/ui/v1/reading_pb';
import { FailBookRequest_Cause as Cause } from '@ziyixi/proto/books/convert/v1/books_convert_service_pb';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import {
  addBook,
  convertNext,
  LETTERS,
  ready,
  reasonOf,
  rejection,
  sha256,
  startHarness,
  until,
  type Harness,
} from './harness.ts';

const A = 'invented-book-a';
const B = 'invented-book-b';
const DAY = 86_400_000;
const today = new Date().toISOString().slice(0, 10);

let h: Harness;
beforeEach(async () => {
  h = await startHarness();
  await ready(h);
});
afterEach(async () => {
  await h.dispose();
});

const shelf = () => h.api.getShelf({ name: 'shelf' });
const book = async (id: string) => (await shelf()).books.find(({ name }) => name === `books/${id}`);
const refusal = async (call: Promise<unknown>) => reasonOf(await rejection(call));
const place = { block: 'b2', offset: 3, chapter: 0, page: 1, letter: 43, device: 'phone' };

describe('a file', () => {
  it('goes on where a broken upload stopped, and waits for the converter once it is whole', async () => {
    const first = new Uint8Array(16 * 1024 * 1024).fill(1);
    const last = new Uint8Array(10).fill(2);
    const sizeBytes = first.length + last.length;
    const create = () => h.api.createBook({ bookId: A, book: { title: 'Two Parts', sizeBytes } });
    const put = (part: number, body: Uint8Array, digest = sha256(body)) =>
      h.fetch(`/upload/${A}/${String(part)}`, {
        method: 'PUT',
        headers: { 'content-type': 'application/octet-stream', 'x-part-sha256': digest },
        body: body as never,
      });
    await create();
    expect((await put(1, last)).status).toBe(200);
    expect(await create()).toMatchObject({ state: State.UPLOADING, uploadedParts: [1] });
    expect(await refusal(h.api.finishUpload({ name: `books/${A}` }))).toBe('PARTS_MISSING');
    expect(reasonOf(await (await put(0, last)).json())).toBe('BAD_REQUEST');
    expect(reasonOf(await (await put(0, first, sha256('something else'))).json())).toBe('BAD_REQUEST');
    expect(reasonOf(await (await put(2, last)).json())).toBe('WRONG_STATE');
    expect((await put(0, first)).status).toBe(200);
    expect(await h.api.finishUpload({ name: `books/${A}` })).toMatchObject({ state: State.WAITING });
    const back = new Uint8Array(await (await h.fetch(`/originals/${A}`)).arrayBuffer());
    expect(sha256(back)).toBe(sha256(new Uint8Array(await new Blob([first, last]).arrayBuffer())));
  });

  it('comes from the owner’s page only', async () => {
    await h.api.createBook({ bookId: A, book: { title: 'A', sizeBytes: 4 } });
    const put = (headers: Record<string, string>) =>
      h.fetch(`/upload/${A}/0`, {
        method: 'PUT',
        headers: { 'x-part-sha256': sha256('four'), ...headers },
        body: 'four',
      });
    expect((await put({ origin: 'https://elsewhere.example' })).status).toBe(403);
    expect((await put({ 'x-csrf-token': '' })).status).toBe(403);
    expect((await put({})).status).toBe(200);
  });

  it('is refused when it is empty, too large or another one under a name that is taken', async () => {
    const create = (sizeBytes: number) => refusal(h.api.createBook({ bookId: A, book: { title: 'A', sizeBytes } }));
    expect(await create(0)).toBe('FILE_TOO_LARGE');
    expect(await create(512 * 1024 * 1024 + 1)).toBe('FILE_TOO_LARGE');
    await addBook(h, A);
    expect(await create(7)).toBe('BAD_REQUEST');
  });
});

describe('the converter', () => {
  it('makes a book of it, which keeps the title the owner wrote', async () => {
    await addBook(h, A);
    await addBook(h, B);
    await h.api.updateBook({ book: { name: `books/${B}`, title: 'My Title' }, updateMask: { paths: ['title'] } });
    expect([await convertNext(h), await convertNext(h), await convertNext(h)]).toEqual([A, B, '']);
    expect(await book(A)).toMatchObject({
      title: 'The Title in the File',
      author: 'Nobody',
      state: State.READY,
      revision: 1,
      letterCount: LETTERS,
    });
    expect(await book(B)).toMatchObject({ title: 'My Title', author: '' });
    const file = await h.fetch(`/files/${A}/1/book.json`);
    expect([file.status, await file.text()]).toEqual([200, '{"v":1}']);
    expect(file.headers.get('cache-control')).toContain('immutable');
    expect((await h.fetch(`/files/${A}/1/nothing.json`)).status).toBe(404);
  });

  it('answers a figure with the slash of its name written either way', async () => {
    await addBook(h, A);
    await convertNext(h, undefined, { 'f/p1-1.webp': 'a figure' });
    const read = async (path: string) => (await h.fetch(`/files/${A}/1/${path}`)).text();
    expect([await read('f/p1-1.webp'), await read('f%2Fp1-1.webp')]).toEqual(['a figure', 'a figure']);
  });

  it('needs its token, and its token opens nothing else', async () => {
    await addBook(h, A);
    const claim = (token?: string) =>
      h.machine(
        '/api/convert/v1/books:claim',
        { method: 'POST', headers: { 'content-type': 'application/json' }, body: '{}' },
        token,
      );
    expect((await claim('another-synthetic-token')).status).toBe(401);
    expect((await h.fetch('/api/convert/v1/books:claim', { method: 'POST', body: '{}' })).status).toBe(401);
    expect((await claim()).status).toBe(200);
  });

  it('loses a book it was silent about, and gives up on one that fails three times', async () => {
    await addBook(h, A);
    const first = await h.converter.claimBook({});
    expect((await h.converter.claimBook({})).bookId).toBe('');
    await h.state('shift', 11 * 60_000);
    const second = await h.converter.claimBook({});
    expect(second.bookId).toBe(A);
    expect(await refusal(h.converter.reportProgress({ lease: first.lease }))).toBe('LEASE_LOST');
    const late = await h.machine(`/api/convert/v1/books/${A}/files/c000.json`, {
      method: 'PUT',
      headers: { 'x-lease': first.lease, 'x-part-sha256': sha256('late') },
      body: 'late',
    });
    expect(late.status).toBe(409);
    await h.converter.reportProgress({ lease: second.lease, progressPercent: 40 });
    expect(await book(A)).toMatchObject({ state: State.CONVERTING, progressPercent: 40 });
    await h.converter.failBook({ lease: second.lease, cause: Cause.CONVERTER });
    expect(await book(A)).toMatchObject({ state: State.WAITING });
    const third = await h.converter.claimBook({});
    await h.converter.failBook({ lease: third.lease, cause: Cause.CONVERTER });
    expect(await book(A)).toMatchObject({ state: State.FAILED, failure: Failure.CONVERTER });
    await h.api.convertBook({ name: `books/${A}` });
    const again = await h.converter.claimBook({});
    await h.converter.failBook({ lease: again.lease, cause: Cause.PICTURES_ONLY });
    expect(await book(A)).toMatchObject({ state: State.FAILED, failure: Failure.PICTURES_ONLY });
  });

  it('leaves the old text readable until the new one is there', async () => {
    await addBook(h, A);
    await convertNext(h);
    await h.api.convertBook({ name: `books/${A}` });
    expect(await book(A)).toMatchObject({ state: State.WAITING, revision: 1 });
    const { lease } = await h.converter.claimBook({});
    expect(
      await refusal(h.converter.finishBook({ lease, languageCode: 'en', pageCount: 1, letterCount: 1, fileCount: 4 })),
    ).toBe('FILES_MISSING');
    await h.state('shift', 11 * 60_000);
    await convertNext(h);
    expect(await book(A)).toMatchObject({ state: State.READY, revision: 3 });
    expect((await h.fetch(`/files/${A}/1/book.json`)).status).toBe(200);
    await h.state('shift', DAY);
    await until('the old files', async () => (await h.keys('FILES')).every((key) => key.startsWith(`${A}/3/`)));
  });
});

describe('the shelf', () => {
  it('keeps folders and the order, refuses a change made from an older one', async () => {
    await addBook(h, A);
    await addBook(h, B);
    const before = await shelf();
    expect(before.items.map((item) => item.book)).toEqual([`books/${B}`, `books/${A}`]);
    const items = [{ folder: { folderId: 'f1', title: 'Both', books: [`books/${A}`, `books/${B}`] } }];
    const update = (etag: string) =>
      h.api.updateShelf({ shelf: { name: 'shelf', items, etag }, updateMask: { paths: ['items', 'etag'] } });
    const after = await update(before.etag);
    expect(after.items).toMatchObject(items);
    expect(await refusal(update(before.etag))).toBe('SHELF_CHANGED');
  });

  it('keeps a deleted book for 30 days, and then nothing of it', async () => {
    await addBook(h, A);
    await convertNext(h);
    await h.api.deleteBook({ name: `books/${A}` });
    expect((await shelf()).items).toEqual([]);
    expect(await refusal(h.api.getReading({ name: `books/${A}/reading` }))).toBe('NOT_FOUND');
    expect(await h.api.undeleteBook({ name: `books/${A}` })).toMatchObject({ state: State.READY });
    expect((await shelf()).items).toMatchObject([{ book: `books/${A}` }]);
    await h.api.deleteBook({ name: `books/${A}` });
    await h.state('shift', 31 * DAY);
    await until('the purge', async () => (await shelf()).books.length === 0 && (await h.keys('FILES')).length === 0);
    // The backups of the last 30 days still name the owner's file.
    expect(await h.keys('BACKUPS', 'evidence/')).toHaveLength(1);
    await h.state('shift', 36 * DAY);
    await until('the file', async () => (await h.keys('BACKUPS', 'evidence/')).length === 0);
  });
});

describe('reading', () => {
  beforeEach(async () => {
    await addBook(h, A);
    await convertNext(h);
  });

  it('remembers each device’s place, the stretches read and the time', async () => {
    const record = (device: string, ageSeconds: number, stretches: { startLetter: number; endLetter: number }[]) =>
      h.api.recordReading({
        name: `books/${A}/reading`,
        place: { ...place, device },
        stretches,
        readSeconds: 60,
        ageSeconds,
        day: today,
      });
    await record('phone', 5, [{ startLetter: 0, endLetter: 30 }]);
    await record('laptop', 0, [
      { startLetter: 20, endLetter: 50 },
      { startLetter: 95, endLetter: 9999 },
    ]);
    const { places } = await record('phone', 600, []);
    expect(places.map(({ device }) => device)).toEqual(['laptop', 'phone']);
    const reading = await h.api.getReading({ name: `books/${A}/reading` });
    expect(reading.stretches).toMatchObject([
      { startLetter: 0, endLetter: 50 },
      { startLetter: 95, endLetter: LETTERS },
    ]);
    const days = await h.api.queryReadingDays({ name: 'shelf', startDay: today, endDay: today });
    expect(days.readingDays).toMatchObject([{ day: today, readSeconds: 180, letterCount: 30 + 30 + LETTERS - 95 }]);
    expect((await book(A))?.place?.device).toBe('laptop');
  });

  it('keeps marks and their notes', async () => {
    const name = `books/${A}/marks/a-mark-made-here`;
    const mark = {
      name,
      startBlock: 'b1',
      endBlock: 'b1',
      startOffset: 4,
      endOffset: 9,
      letter: 4,
      page: 1,
      quote: 'first',
      color: Color.AMBER,
    };
    expect(await refusal(h.api.updateMark({ mark }))).toBe('NOT_FOUND');
    await h.api.updateMark({ mark, allowMissing: true });
    const noted = { mark: { name, note: 'worth it' }, updateMask: { paths: ['note'] } };
    expect(await h.api.updateMark(noted)).toMatchObject({ note: 'worth it', color: Color.AMBER, quote: 'first' });
    expect((await book(A))?.markCount).toBe(1);
    await h.api.deleteMark({ name });
    expect((await h.api.getReading({ name: `books/${A}/reading` })).marks).toEqual([]);
  });

  it('finds words in every book, whatever their case or script', async () => {
    const search = async (query: string) => (await h.api.searchPassages({ query })).books;
    await until('the index', async () => (await search('threads')).length > 0);
    expect(await search('THREADS')).toMatchObject([
      {
        book: `books/${A}`,
        matchCount: 1,
        matches: [{ block: 'b2', text: 'Threads', textBefore: 'A second one speaks of ' }],
      },
    ]);
    expect((await search('线程'))[0]?.matches[0]).toMatchObject({ chapter: 1, page: 2, text: '线程' });
    expect(await search('nowhere')).toEqual([]);
  });
});

it('tells Home how it is, and no log line says what a book is', async () => {
  await addBook(h, A, 'A Private Title');
  expect((await h.opsStatus()).counters).toMatchObject({ books: 1, waiting_books: 1 });
  await h.state('shift', 3 * 60 * 60_000);
  expect((await h.opsStatus()).signals.map(({ code }) => code)).toContain('conversion_stuck');
  await convertNext(h);
  expect((await h.opsStatus()).signals.map(({ code }) => code)).not.toContain('conversion_stuck');
  await h.api.searchPassages({ query: 'warps' });
  expect(h.logs.join('\n')).not.toMatch(/Private Title|warps|invented-book/);
});
