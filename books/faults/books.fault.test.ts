/**
 * The shelf while the converter, R2, Storage, Home, Access or the machine fails: the production bundle and its Durable
 * Object, over days of the Worker's own clock. The book is invented.
 */
import { BooksUiService } from '@ziyixi/proto/books/ui/v1/books_ui_service_pb';
import { Book_Failure, Book_State } from '@ziyixi/proto/books/ui/v1/library_pb';
import { Mark_Color } from '@ziyixi/proto/books/ui/v1/reading_pb';
import {
  blackhole,
  callReal,
  expect,
  expectCall,
  fail,
  reply,
  serviceTest,
  untilUtc,
  waitFor,
} from '@ziyixi/service-test';
import { backupFaults } from '@ziyixi/service-test/backup';
import { loginFaults } from '@ziyixi/service-test/login';
import { programFilesFaults, programsFaults } from '@ziyixi/service-test/programs';
import { status, statusFaults } from '@ziyixi/service-test/status';
import { fakeBackupCopies } from '@ziyixi/service-test/storage';
import {
  addBook,
  BOOK,
  bookOf,
  bring,
  converter,
  FILES,
  finish,
  opened,
  page,
  PDF,
  sendFile,
  SIZE,
} from './support.ts';

const MINUTE = 60_000;

serviceTest('gives a book to the next converter when one falls silent, and keeps the silent one out', async (test) => {
  fakeBackupCopies(test.binding('BACKUP_COPIES'));
  const service = await test.start();
  await addBook(service);
  const lost = await converter(service).claimBook({});
  expect(lost.bookId).toBe(BOOK);
  expect((await converter(service).claimBook({})).bookId).toBe('');
  await service.advanceClock(11 * MINUTE);
  const next = await converter(service).claimBook({});
  expect(next.bookId).toBe(BOOK);
  expect(await bring(service, lost.lease, 'c000.json')).toBe(409);
  await finish(service, next.lease);
  expect(await bookOf(service)).toMatchObject({ state: Book_State.READY });
});

serviceTest('says a book cannot be converted after three converters died over it', async (test) => {
  fakeBackupCopies(test.binding('BACKUP_COPIES'));
  const service = await test.start();
  await addBook(service);
  for (const attempt of [1, 2, 3]) {
    expect((await converter(service).claimBook({})).bookId, `attempt ${String(attempt)}`).toBe(BOOK);
    await service.advanceClock(11 * MINUTE);
  }
  expect((await converter(service).claimBook({})).bookId).toBe('');
  expect(await bookOf(service)).toMatchObject({ state: Book_State.FAILED, failure: Book_Failure.CONVERTER });
});

serviceTest('tells Home when no converter asks for a waiting book', async (test) => {
  fakeBackupCopies(test.binding('BACKUP_COPIES'));
  const service = await test.start();
  await addBook(service);
  await service.advanceClock(121 * MINUTE);
  expect((await status(service)).signals.map(({ code }) => code)).toContain('conversion_stuck');
});

serviceTest('takes the same part and the same file again after R2 failed once', async ({ binding, start }) => {
  fakeBackupCopies(binding('BACKUP_COPIES'));
  expectCall(binding('BACKUPS'), { method: 'put', key: /originals/ }).willOnce(fail());
  expectCall(binding('FILES'), { method: 'put', key: /c000\.json$/ }).willOnce(fail());
  const service = await start();
  await opened(service);
  await page(service).createBook({ bookId: BOOK, book: { title: 'An Invented Book', sizeBytes: SIZE } });
  // Not the page's fault: a 4xx would keep it from sending the part again.
  expect(await sendFile(service)).toBe(503);
  expect(await sendFile(service)).toBe(200);
  await page(service).finishUpload({ name: `books/${BOOK}` });
  const { lease } = await converter(service).claimBook({});
  expect(await bring(service, lease, 'c000.json')).toBe(503);
  await finish(service, lease);
  expect((await bookOf(service))?.state).toBe(Book_State.READY);
});

serviceTest('keeps the books, the marks and a running conversion when the machine dies', async (test) => {
  fakeBackupCopies(test.binding('BACKUP_COPIES'));
  const service = await test.start();
  await addBook(service);
  await finish(service, (await converter(service).claimBook({})).lease);
  const at = { startBlock: 'b0', endBlock: 'b0', endOffset: 2, quote: 'An', color: Mark_Color.AMBER };
  await page(service).updateMark({ mark: { name: `books/${BOOK}/marks/m-00000001`, ...at }, allowMissing: true });
  await page(service).convertBook({ name: `books/${BOOK}` });
  const { lease } = await converter(service).claimBook({});
  await service.kill();
  await service.restart();
  await finish(service, lease);
  expect(await bookOf(service)).toMatchObject({ state: Book_State.READY, markCount: 1 });
});

serviceTest('says that the contents of a book cannot be read while R2 is silent, and reads its text', async (test) => {
  fakeBackupCopies(test.binding('BACKUP_COPIES'));
  const files = test.binding('FILES');
  expectCall(files, { method: 'get', key: /book\.json$/ }).willRepeatedly(blackhole());
  const service = await test.start({ timeScale: 0.1 });
  await addBook(service);
  await finish(service, (await converter(service).claimBook({})).lease);
  const parent = `books/${BOOK}`;
  await expect(page(service).listSections({ parent })).rejects.toMatchObject({ status: { reason: 'UNAVAILABLE' } });
  const { passages } = await waitFor(async () => {
    const answer = await page(service).listPassages({ parent });
    expect(answer.passages).toHaveLength(1);
    return answer;
  });
  expect(passages[0]?.text).toBe('An invented paragraph.');
});

serviceTest('gives the page a file of the book although R2 failed once, or said nothing once', async (test) => {
  fakeBackupCopies(test.binding('BACKUP_COPIES'));
  expectCall(test.binding('FILES'), { method: 'get', key: /cover\.webp$/ })
    .willOnce(fail())
    .willOnce(callReal())
    .willOnce(blackhole())
    .willRepeatedly(callReal());
  const service = await test.start({ timeScale: 0.1 });
  await addBook(service);
  await finish(service, (await converter(service).claimBook({})).lease);
  for (const after of ['a failure', 'silence']) {
    const { revision } = (await bookOf(service)) ?? {};
    const answer = await service.fetch(`/files/${BOOK}/${String(revision)}/cover.webp`);
    expect(answer.status, after).toBe(200);
    expect(await answer.text()).toBe('a picture');
  }
});

serviceTest('asks a silent site again, and has the file although the machine died meanwhile', async (test) => {
  fakeBackupCopies(test.binding('BACKUP_COPIES'));
  const file = '%PDF-1.7 from an invented site';
  const site = test.mockHost('https://papers.example.net', 'GET', '/one.pdf');
  expectCall(site)
    .times(2)
    .willOnce(blackhole())
    .willRepeatedly(reply({ body: file }));
  const service = await test.start({ timeScale: 0.05 });
  await opened(service);
  await page(service).createBook({
    bookId: BOOK,
    book: { title: 'one', sourceUri: 'https://papers.example.net/one.pdf' },
  });
  await site.called(1);
  await service.kill();
  await service.restart();
  await service.advanceClock(2 * MINUTE);
  await waitFor(async () => {
    expect(await bookOf(service)).toMatchObject({ state: Book_State.WAITING, sizeBytes: file.length });
  });
});

serviceTest('opens the page while Home does not say which private apps there are', async ({ binding, start }) => {
  expectCall(binding('SHELL')).willRepeatedly(blackhole());
  const service = await start({ timeScale: 0.1 });
  const answer = await service.fetch('/', { signal: AbortSignal.timeout(5000) });
  expect(await answer.text()).toContain('<title>书架</title>');
});

serviceTest(
  'refuses a change that does not come from its own page, and a converter without its token',
  async (test) => {
    const service = await test.start();
    const init = { method: 'POST', body: '{}', headers: { 'content-type': 'application/json' } };
    expect((await service.fetch(`/api/v1/books?book_id=${BOOK}`, { ...init })).status).toBe(403);
    expect((await service.fetch('/api/convert/v1/books:claim', init)).status).toBe(401);
  },
);

backupFaults({
  fill: async (service) => {
    // The suite advances a day after filling, then retries twice a minute apart. At noon the 07:29 UTC
    // backup is due but well inside its 24-hour window for both retries.
    await service.advanceClock(untilUtc('12:00'));
    await addBook(service);
  },
});
loginFaults('https://books.ziyixi.science/', ({ binding }) => {
  expectCall(binding('SHELL')).willRepeatedly(reply([]));
});
programsFaults(
  'BooksApi',
  BooksUiService,
  {
    ready: opened,
    read: (api) => api.getShelf({ name: 'shelf' }),
    change: (api) => api.createBook({ bookId: BOOK, book: { title: 'An Invented Book', sizeBytes: SIZE } }),
  },
  ({ binding }) => {
    fakeBackupCopies(binding('BACKUP_COPIES'));
  },
);
programFilesFaults('BooksApi', async (test) => {
  fakeBackupCopies(test.binding('BACKUP_COPIES'));
  const service = await test.start();
  await opened(service);
  await page(service).createBook({ bookId: BOOK, book: { title: 'An Invented Book', sizeBytes: SIZE } });
  const files = async () => {
    await page(service).finishUpload({ name: `books/${BOOK}` });
    await finish(service, (await converter(service).claimBook({})).lease);
    const { revision } = (await bookOf(service)) ?? {};
    return { [`/originals/${BOOK}`]: PDF, [`/files/${BOOK}/${String(revision)}/c000.json`]: FILES['c000.json'] ?? '' };
  };
  return { service, part: { path: `/upload/${BOOK}/0`, content: PDF }, files };
});
statusFaults('books', [], ({ binding }) => {
  fakeBackupCopies(binding('BACKUP_COPIES'));
});
