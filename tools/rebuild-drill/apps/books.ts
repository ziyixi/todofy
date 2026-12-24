/** The bookshelf: the owner's PDFs and what they did in them come back; the converter makes the readable books again. */
import { createHash } from 'node:crypto';
import {
  BooksConvertService,
  FailBookRequest_Cause as Cause,
} from '@ziyixi/proto/books/convert/v1/books_convert_service_pb';
import { BooksUiService } from '@ziyixi/proto/books/ui/v1/books_ui_service_pb';
import { Book_Failure as Failure, Book_State as State } from '@ziyixi/proto/books/ui/v1/library_pb';
import { Mark_Color as Color } from '@ziyixi/proto/books/ui/v1/reading_pb';
import { expect } from 'vitest';
import { sendPart, statusOf, taken, type AppRebuild } from '../src/account.ts';
import type { Cloud } from '../src/cloud.ts';

/** The token the converter has in the tests' own launch. */
const machine = { authorization: 'Bearer a-synthetic-token-of-the-converter' };
const page = (account: Cloud) => account.client('books', BooksUiService);
const converter = (account: Cloud) => account.client('books', BooksConvertService, machine);
const shelf = (account: Cloud) => page(account).getShelf({ name: 'shelf' });
const bytes = (text: string) => new TextEncoder().encode(text);

const PART = 16 * 1024 * 1024;
const LONG = 'invented-long-one';
const WAITING = 'invented-waiting';
const LOCKED = 'invented-locked';
const BINNED = 'invented-in-the-bin';
const AWAY = 'invented-from-afar';
const HALF = 'invented-half-here';
/** Two parts, the first one as large as a part gets. */
const LONG_FILE = [new Uint8Array(PART).fill(7), bytes('%%EOF')];
/** What the shelf says of each book at the end. */
const TITLES: Readonly<Record<string, string>> = {
  [LONG]: '三体之外 — An Invented Book',
  [WAITING]: 'Ce que l’on n’a pas lu',
  [LOCKED]: 'Locked',
  [BINNED]: 'A Mistake',
  [AWAY]: 'From Afar',
  [HALF]: 'Half of it',
};
const PARAGRAPH = 'An invented paragraph, 一段虚构的文字.';
const CONVERTED = {
  'c000.json': JSON.stringify([`<p id="b0">${PARAGRAPH}</p>`]),
  'find.json': JSON.stringify([[0, 'b0', 1, PARAGRAPH]]),
  'cover.webp': 'a picture',
  'book.json': '{"v":1}',
};

async function add(account: Cloud, id: string, file: readonly Uint8Array[]): Promise<void> {
  const sizeBytes = file.reduce((sum, part) => sum + part.length, 0);
  await page(account).createBook({ bookId: id, book: { title: TITLES[id] ?? '', sizeBytes } });
  for (const [part, body] of file.entries())
    expect(await sendPart(account, 'books', `/upload/${id}/${String(part)}`, body)).toBe(200);
  await page(account).finishUpload({ name: `books/${id}` });
}

/** The converter at home takes the next book, brings what it made of it and answers which one that was. */
async function convertNext(account: Cloud): Promise<string> {
  const { bookId, lease } = await converter(account).claimBook({});
  if (bookId === '') return '';
  if (bookId === LOCKED) {
    await converter(account).failBook({ lease, cause: Cause.LOCKED });
    return bookId;
  }
  for (const [path, text] of Object.entries(CONVERTED)) {
    const body = bytes(text);
    const headers = {
      ...machine,
      'x-lease': lease,
      'x-part-sha256': createHash('sha256').update(body).digest('hex'),
      'content-length': String(body.length),
    };
    const url = `/api/convert/v1/books/${bookId}/files/${path}`;
    expect((await account.fetch('books', url, { method: 'PUT', headers, body })).status).toBe(200);
  }
  const said = { title: 'The Title in the File', author: 'Nobody', languageCode: 'en', pageCount: 3, letterCount: 900 };
  await converter(account).finishBook({ lease, ...said, coverWidth: 480, coverHeight: 640, fileCount: 4 });
  return bookId;
}

const DAY_SECONDS = 86_400;
const mark = (book: string, id: string, note: string, color: Color) => ({
  name: `books/${book}/marks/${id}`,
  startBlock: 'b0',
  endBlock: 'b0',
  startOffset: 3,
  endOffset: 11,
  letter: 4,
  quote: 'invented',
  note,
  color,
});
const reading = (account: Cloud, device: string, daysAgo: number, letter: number) => ({
  name: `books/${LONG}/reading`,
  place: { block: 'b0', offset: 3, chapter: 0, page: 1, letter, device, finished: daysAgo === 0 },
  stretches: [{ startLetter: letter, endLetter: letter + 100 }],
  readSeconds: 60,
  ageSeconds: daysAgo * DAY_SECONDS,
  day: new Date(account.now - daysAgo * DAY_SECONDS * 1000).toISOString().slice(0, 10),
});

async function read(account: Cloud): Promise<void> {
  const owner = page(account);
  const marks = [
    mark(LONG, 'invented-mark-1', '第一条笔记 🙂', Color.AMBER),
    mark(LONG, 'invented-mark-2', '', Color.ROSE),
    mark(LONG, 'invented-mark-3', 'taken back', Color.BLUE),
  ];
  for (const made of marks) await owner.updateMark({ mark: made, allowMissing: true });
  await owner.updateMark({
    mark: { name: marks[1]?.name ?? '', note: 'Added later\nwith a second line' },
    updateMask: { paths: ['note'] },
  });
  await owner.deleteMark({ name: marks[2]?.name ?? '' });
  await owner.recordReading(reading(account, 'the-phone', 3, 0));
  await owner.recordReading(reading(account, 'the-tablet', 0, 500));
}

/** The books of this file; the automation puts one of its own beside them (flows.ts). */
const mine = (name: string): boolean => name.slice('books/'.length) in TITLES;
let others: string[] = [];

export const books: AppRebuild = {
  name: 'books',
  namespace: 'books-copies',
  async fill(account) {
    await taken(account, () => shelf(account));
    const owner = page(account);
    await add(account, LONG, LONG_FILE);
    expect(await convertNext(account)).toBe(LONG);
    await owner.updateBook({
      book: { name: `books/${LONG}`, title: TITLES[LONG] ?? '' },
      updateMask: { paths: ['title'] },
    });
    await read(account);
    // Converted once more, so the files of the first time wait for their end.
    await owner.convertBook({ name: `books/${LONG}` });
    expect(await convertNext(account)).toBe(LONG);
    await add(account, LOCKED, [bytes('%PDF-1.7 with a password')]);
    expect(await convertNext(account)).toBe(LOCKED);
    await add(account, WAITING, [bytes('%PDF-1.7 not converted yet')]);
    await add(account, BINNED, [bytes('%PDF-1.7 a mistake')]);
    await owner.deleteBook({ name: `books/${BINNED}` });
    await owner.createBook({
      bookId: AWAY,
      book: { title: TITLES[AWAY] ?? '', sourceUri: 'https://books.example/afar.pdf' },
    });
    await owner.createBook({ bookId: HALF, book: { title: TITLES[HALF] ?? '', sizeBytes: PART + 4 } });
    expect(await sendPart(account, 'books', `/upload/${HALF}/1`, bytes('half'))).toBe(200);
    const items = [
      { folder: { folderId: 'a-folder-1', title: '书架 1', books: [WAITING, LOCKED].map((id) => `books/${id}`) } },
      ...[LONG, AWAY, HALF].map((id) => ({ book: `books/${id}` })),
    ];
    const { etag } = await shelf(account);
    await owner.updateShelf({ shelf: { name: 'shelf', items, etag }, updateMask: { paths: ['items', 'etag'] } });
  },
  async beforeSnapshot(account) {
    // Both obsolete conversions expire after a day. Moving the clock only schedules their cleanup.
    // A running alarm has no time yet. A step or a bucket retry is due within the next minute.
    const minute = 60_000;
    await account.until(
      'books: expired conversions',
      async () => {
        const at = await account.call({ worker: 'books', object: 'books-v1' }, 'serviceTestAlarm');
        return typeof at === 'number' && at > account.now + minute;
      },
      5 * minute,
    );
    const files = await account.files('books', 'FILES');
    expect(files.map(({ key }) => key.split('/').at(-1)).sort()).toEqual(Object.keys(CONVERTED).sort());
    others = (await shelf(account)).books.map(({ name }) => name).filter((name) => !mine(name));
  },
  restored: async (account) => {
    const { modes } = await statusOf(account, 'books');
    return modes['maintenance'] === false && (await shelf(account)).books.length > 0;
  },
  async works(account) {
    const { books: every, items: stands } = await shelf(account);
    expect(every.map(({ name }) => name).filter((name) => !mine(name))).toEqual(others);
    const all = every.filter(({ name }) => mine(name));
    const items = stands.filter((item) => item.book === '' || mine(item.book));
    const book = (id: string) => all.find(({ name }) => name === `books/${id}`);
    expect(Object.fromEntries(all.map(({ name, title }) => [name.slice('books/'.length), title]))).toEqual(TITLES);
    expect(items).toMatchObject([
      { folder: { title: '书架 1', books: [`books/${WAITING}`, `books/${LOCKED}`] } },
      ...[LONG, AWAY, HALF].map((id) => ({ book: `books/${id}` })),
    ]);
    expect(book(HALF)).toMatchObject({ state: State.UPLOADING, uploadedParts: [] });
    expect(book(AWAY)).toMatchObject({ state: State.FAILED, failure: Failure.NOT_FETCHED });
    expect(book(BINNED)?.deleteTime).toBeDefined();
    const original = new Uint8Array(await (await account.fetch('books', `/originals/${LONG}`)).arrayBuffer());
    expect(original.length).toBe(PART + (LONG_FILE[1]?.length ?? 0));
    // The converter finds every book in its queue that had its file, and nothing else, without anybody's help.
    const converted = [];
    for (let id = await convertNext(account); id !== ''; id = await convertNext(account)) converted.push(id);
    expect(converted.sort()).toEqual([LOCKED, LONG, WAITING].sort());
    const again = (await shelf(account)).books.find(({ name }) => name === `books/${LONG}`);
    expect(again).toMatchObject({ title: TITLES[LONG], state: State.READY, markCount: 2 });
    const file = await account.fetch('books', `/files/${LONG}/${String(again?.revision)}/c000.json`);
    expect(await file.text()).toBe(CONVERTED['c000.json']);
    await taken(account, async () =>
      expect((await page(account).searchPassages({ query: '虚构' })).books).toHaveLength(2),
    );
    const { places, marks, stretches } = await page(account).getReading({ name: `books/${LONG}/reading` });
    expect([places.length, marks.length, stretches.length]).toEqual([2, 2, 2]);
    await page(account).updateMark({
      mark: mark(WAITING, 'invented-mark-4', 'nach dem Umzug', Color.GREEN),
      allowMissing: true,
    });
  },
  lost: {
    'BooksState books': 'each book is converted again: its state, its revisions and when it changed are new',
    'BooksState meta': 'when the converter last asked: it asks again; the arrangement beside it is checked above',
    'BooksState jobs': 'what waits for the converter: after a restore every book does',
    'BooksState parts': 'a file that was on its way: its page sends it again from the first part',
    BACKUPS: 'the part of that file: no backup names it',
    FILES: 'the converter makes the readable books again, under a new revision',
  },
};
