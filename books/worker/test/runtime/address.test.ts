/** A book whose file the shelf fetches from a web address, end to end in workerd; the site is invented. */
import { Book_Failure as Failure, Book_State as State } from '@ziyixi/proto/books/ui/v1/library_pb';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { addBook, convertNext, ready, reasonOf, rejection, startHarness, until, type Harness } from './harness.ts';
import { DAILY_REVISIONS } from '../../src/limits.ts';

const A = 'invented-book-a';
const AT = 'https://papers.example.net/one.pdf';
const DAY = 86_400_000;
const PDF = '%PDF-1.7 a file from an invented site';

let h: Harness;
let site: () => Response;
beforeEach(async () => {
  site = () => new Response(PDF);
  h = await startHarness((url) => (url === AT ? site() : undefined));
  await ready(h);
});
afterEach(async () => {
  await h.dispose();
});

const book = async (id = A) =>
  (await h.api.getShelf({ name: 'shelf' })).books.find(({ name }) => name === `books/${id}`);
const add = (sourceUri = AT, sizeBytes = 0) =>
  h.api.createBook({ bookId: A, book: { title: 'one', sourceUri, sizeBytes } });
const refusal = async (call: Promise<unknown>) => reasonOf(await rejection(call));
const reaches = (state: State) =>
  until(`state ${String(state)}`, async () => {
    // A site that failed is asked again after a minute.
    await h.state('shift', 60_000);
    return (await book())?.state === state;
  });

describe('a book from a web address', () => {
  it('is fetched, converted, and given back as it came', async () => {
    expect(await add()).toMatchObject({ state: State.UPLOADING, sourceUri: AT, sizeBytes: 0 });
    await reaches(State.WAITING);
    expect(await book()).toMatchObject({ sizeBytes: PDF.length, sourceUri: AT, title: 'one' });
    expect(await convertNext(h)).toBe(A);
    expect(await book()).toMatchObject({ state: State.READY, title: 'The Title in the File' });
    expect(await (await h.fetch(`/originals/${A}`)).text()).toBe(PDF);
    // The same address again is the same book.
    expect(await add()).toMatchObject({ state: State.READY });
    expect(h.logs.join('\n')).not.toContain('papers.example.net');
  });

  it('is one book for whoever gives the address, without a title or an ID', async () => {
    const given = () => h.api.createBook({ book: { sourceUri: ' papers.example.net/one.pdf#page=2 ' } });
    const { name } = await given();
    expect(name).toMatch(/^books\/b-[0-9a-f]{20}$/);
    expect(await given()).toMatchObject({ name, title: 'one', sourceUri: AT });
    expect((await h.api.getShelf({ name: 'shelf' })).books).toHaveLength(1);
    // A file of a device has no name but the one its page gives it.
    expect(await refusal(h.api.createBook({ book: { title: 'one', sizeBytes: 5 } }))).toBe('BAD_REQUEST');
  });

  it('can be waited for alone, and its text is there or said to be on its way', async () => {
    await add();
    await reaches(State.WAITING);
    await convertNext(h);
    const one = () => h.assistant.getBook({ name: `books/${A}` });
    expect(await one()).toMatchObject({ state: State.READY });
    const seen: string[] = [];
    await until('the text', async () => {
      const text = await h.assistant
        .listPassages({ parent: `books/${A}` })
        .catch((error: unknown) => reasonOf(error) ?? '');
      seen.push(typeof text === 'string' ? text : String(text.passages.length));
      return typeof text !== 'string';
    });
    expect(new Set(seen.slice(0, -1))).toEqual(new Set(seen.length > 1 ? ['UNAVAILABLE'] : []));
    expect(Number(seen.at(-1))).toBeGreaterThan(0);
    await h.api.deleteBook({ name: `books/${A}` });
    expect(await refusal(one())).toBe('NOT_FOUND');
  });

  it('takes no part from the page, and no end of an upload', async () => {
    site = () => new Response('', { status: 503 });
    await add();
    const sent = await h.fetch(`/upload/${A}/0`, {
      method: 'PUT',
      headers: { 'x-part-sha256': '0'.repeat(64) },
      body: 'x',
    });
    expect(reasonOf(await sent.json())).toBe('WRONG_STATE');
    expect(await refusal(h.api.finishUpload({ name: `books/${A}` }))).toBe('PARTS_MISSING');
    expect(await refusal(h.api.convertBook({ name: `books/${A}` }))).toBe('WRONG_STATE');
  });

  it('says when there is no file, and asks again when the owner wants it', async () => {
    site = () => new Response('<!doctype html>');
    await add();
    await reaches(State.FAILED);
    expect(await book()).toMatchObject({ failure: Failure.NOT_A_PDF, sizeBytes: 0 });
    expect((await h.fetch(`/originals/${A}`)).status).toBe(404);
    site = () => new Response(PDF);
    expect(await h.api.convertBook({ name: `books/${A}` })).toMatchObject({ state: State.UPLOADING, failure: 0 });
    await reaches(State.WAITING);
    expect(await (await h.fetch(`/originals/${A}`)).text()).toBe(PDF);
  });

  it('is asked for three times, and once more when its address is added again', async () => {
    let asked = 0;
    site = () => {
      asked += 1;
      return new Response('', { status: 503 });
    };
    await add();
    await reaches(State.FAILED);
    expect([asked, (await book())?.failure]).toEqual([3, Failure.NOT_FETCHED]);
    site = () => new Response(PDF);
    await add();
    await reaches(State.WAITING);
  });

  it('comes once the book is back on the shelf', async () => {
    site = () => new Response('', { status: 503 });
    await add();
    await h.api.deleteBook({ name: `books/${A}` });
    site = () => new Response(PDF);
    await h.state('shift', 60_000);
    expect(await h.api.undeleteBook({ name: `books/${A}` })).toMatchObject({ state: State.UPLOADING });
    await reaches(State.WAITING);
  });

  it('has a public address, no size yet, and an ID of its own', async () => {
    for (const address of ['https://10.0.0.1/a.pdf', 'file:///etc/passwd', 'one', `${AT}?${'a'.repeat(2000)}`])
      expect(await refusal(add(address)), address).toBe('ADDRESS_REFUSED');
    expect(await refusal(add(AT, 5))).toBe('BAD_REQUEST');
    await addBook(h, A);
    expect(await refusal(add())).toBe('BAD_REQUEST');
  });
});

it('keeps the file of a book that is added again after it was purged, and gives its text a new address', async () => {
  await addBook(h, A);
  await convertNext(h);
  await h.api.deleteBook({ name: `books/${A}` });
  await h.state('shift', 31 * DAY);
  await until('the purge', async () => (await book()) === undefined);
  await addBook(h, A);
  await h.state('shift', 36 * DAY);
  await until('the converter’s turn', async () => (await convertNext(h)) === A);
  // A device may still keep the old text under its address, for a year: a book counts on from the day it came, and the
  // one before it came a month ago or more.
  expect((await book())?.revision).toBeGreaterThan((Math.floor(Date.now() / DAY) - 1) * DAILY_REVISIONS);
  await h.state('shift', 36 * DAY);
  await until('the search', async () => (await h.api.searchPassages({ query: 'Threads' })).books.length === 1);
  expect((await h.fetch(`/originals/${A}`)).status).toBe(200);
  expect(await h.keys('BACKUPS', 'evidence/originals/')).toHaveLength(1);
});
