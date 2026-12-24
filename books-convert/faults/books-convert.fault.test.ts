/** The converter while the shelf is silent, answers nonsense, drops a file half way, takes the book back or has nobody to read a scanned page, and while it is itself told to stop or killed. */
import { readdir, stat } from 'node:fs/promises';
import { join } from 'node:path';
import { BooksConvertService, FailBookRequest_Cause } from '@ziyixi/proto/books/convert/v1/books_convert_service_pb';
import {
  atLeast,
  blackhole,
  crash,
  cutAfter,
  delay,
  eventually,
  expect,
  expectCall,
  garbage,
  onCall,
  reply,
  replyError,
  serviceTest,
  trickle,
  type RawReply,
  type RunningService,
  type ServiceTestContext,
} from '@ziyixi/service-test';
import { fakeTraces, workOf } from '@ziyixi/service-test/traces';

const LINE = 'The lamp stood by the window and the river ran below it all night long.';

const TEXT = `BT /F1 10 Tf 13 TL 60 760 Td\n${Array.from({ length: 40 }, () => `(${LINE}) Tj T*`).join('\n')}\nET`;
/** A grey square: a page without a letter, as a scanner leaves one. */
const SCAN = '0.5 g 60 300 400 400 re f';

/** A PDF of one page, set by hand. */
function pdf(content: string): Buffer {
  const objects = [
    '<< /Type /Catalog /Pages 2 0 R >>',
    '<< /Type /Pages /Kids [3 0 R] /Count 1 >>',
    '<< /Type /Page /Parent 2 0 R /MediaBox [0 0 595 842] /Contents 4 0 R /Resources << /Font << /F1 5 0 R >> >> >>',
    `<< /Length ${String(content.length)} >>\nstream\n${content}\nendstream`,
    '<< /Type /Font /Subtype /Type1 /BaseFont /Times-Roman >>',
  ];
  let text = '%PDF-1.4\n';
  const places = objects.map((object, index) => {
    const at = text.length;
    text += `${String(index + 1)} 0 obj\n${object}\nendobj\n`;
    return `${String(at).padStart(10, '0')} 00000 n \n`;
  });
  const table = `xref\n0 6\n0000000000 65535 f \n${places.join('')}`;
  return Buffer.from(`${text}${table}trailer << /Size 6 /Root 1 0 R >>\nstartxref\n${String(text.length)}\n%%EOF\n`);
}

const file = pdf(TEXT);
const scanned = pdf(SCAN);
const said = (body: Buffer | string = '{}') => reply<unknown, RawReply>({ body });
const claimed = (lease: string, sizeBytes = file.length) =>
  reply({ bookId: 'b-0123456789', lease, partCount: 1, sizeBytes, pageAttempts: 2 });
const readings = JSON.stringify({ blocks: [{ kind: 'text', text: LINE.repeat(4) }] });

/** A shelf that gives out a scanned book, and the call that has its page read. */
function scanShelf(context: ServiceTestContext) {
  const all = shelf(context);
  onCall(all.part).willByDefault(said(scanned));
  const read = context.mockRoute('books', 'POST', '/api/convert/v1/books/b-0123456789/pages/1:read');
  return { ...all, read };
}

/** A shelf with nothing to convert that takes whatever it is given; a test changes what it says. */
function shelf({ mock, mockRoute }: ServiceTestContext) {
  const books = mock('books', BooksConvertService);
  const part = mockRoute('books', 'GET', '/api/convert/v1/books/b-0123456789/parts/0');
  const put = mockRoute('books', 'PUT', '/api/convert/v1/books/b-0123456789/files/*');
  onCall(books.claimBook).willByDefault(reply({}));
  onCall(books.reportProgress).willByDefault(reply({}));
  onCall(part).willByDefault(said(file));
  onCall(put).willByDefault(said());
  return { books, part, put, traces: fakeTraces(mockRoute) };
}

// The service's own waits, 30 s between two claims, end fifty times sooner.
const start = (context: ServiceTestContext) => context.start({ timeScale: 0.02 });
const health = async (service: RunningService) => (await (await service.fetch('/healthz')).json()) as unknown;

serviceTest('takes a book, hands over its files and says that it is done', async (context) => {
  const { books, part, put } = shelf(context);
  expectCall(books.claimBook).willOnce(claimed('lease-1'));
  expectCall(books.finishBook, { lease: 'lease-1', pageCount: 1, languageCode: 'en' });
  const service = await start(context);
  const { input } = await books.finishBook.called();
  expect(input.letterCount).toBeGreaterThan(2000);
  await service.logged(/"lost":\s*\d+/u);
  expect(service.output).not.toContain(LINE);
  expect(input.fileCount).toBe(put.calls.length);
  expect(put.calls.map((call) => call.input.path.split('/').at(-1))).toContain('book.json');
  for (const call of [...part.calls, ...put.calls]) {
    expect(call.input.headers['authorization']).toMatch(/^Bearer bkc_/);
    expect(call.input.headers['x-lease']).toBe('lease-1');
  }
  expect(await health(service)).toMatchObject({ service: 'books-convert', status: 'ok' });
});

serviceTest('stays well while the shelf is silent or answers nonsense, and asks again', async (context) => {
  const { books } = shelf(context);
  expectCall(books.claimBook).willOnce(blackhole()).willOnce(garbage()).willOnce(replyError('UNAVAILABLE'));
  const service = await start(context);
  await books.claimBook.called();
  expect(await health(service)).toMatchObject({ status: 'ok' });
  await books.claimBook.called(5);
  expect(await health(service)).toMatchObject({ status: 'ok' });
  // The same trouble is logged once, not at every try.
  expect(service.output.match(/shelf_away/g)?.length).toBeLessThanOrEqual(3);
});

serviceTest('a book is one trace, and an empty shelf is none', async (context) => {
  const { books, part, put, traces } = shelf(context);
  expectCall(books.claimBook).willOnce(claimed('lease-1'));
  expectCall(books.finishBook, { lease: 'lease-1' });
  const service = await start(context);
  await books.finishBook.called();
  await books.claimBook.called(4);
  await service.stop();
  const steps = traces.spans.filter((span) => workOf(span).includes('b-0123456789')).map(({ name }) => name);
  expect(steps.toSorted()).toEqual(['book.convert', 'book.fetch', 'book.hand_over', 'book.turn']);
  expect(new Set(traces.spans.map(({ traceId }) => traceId)).size).toBe(1);
  // Several files are sent at once, each from a thread of its own.
  for (const call of [...part.calls, ...put.calls])
    expect(call.input.headers['traceparent']).toContain(traces.spans[0]?.traceId);
  expect(traces.bodies.join()).not.toMatch(/lamp|lease-1|bkc_/u);
});

serviceTest('a silent trace store holds up no book', async (context) => {
  const { books, traces } = shelf(context);
  expectCall(traces.exports).times(atLeast(1)).willRepeatedly(blackhole());
  expectCall(books.claimBook).willOnce(claimed('lease-1'));
  expectCall(books.finishBook, { lease: 'lease-1' });
  const service = await start(context);
  await books.finishBook.called();
  const { code, tookMs } = await service.stop();
  expect(code).toBe(0);
  expect(tookMs).toBeLessThan(10_000);
});

serviceTest('sends again what did not arrive', async (context) => {
  const { books, part, put } = shelf(context);
  expectCall(books.claimBook).willOnce(claimed('lease-1'));
  expectCall(part)
    .times(2)
    .willOnce(cutAfter(100, said(file)));
  expectCall(put).times(atLeast(3)).willOnce(replyError('UNAVAILABLE')).willOnce(blackhole());
  expectCall(books.finishBook).willOnce(replyError('UNAVAILABLE')).willOnce(reply({}));
  await start(context);
  const { input } = await books.finishBook.called(2);
  // Two of them twice.
  expect(put.calls.length).toBe(input.fileCount + 2);
});

serviceTest('asks anew for a part and a page whose answers trickle in without an end', async (context) => {
  const { books, part, read } = scanShelf(context);
  expectCall(books.claimBook).willOnce(claimed('lease-1', scanned.length));
  expectCall(part)
    .willOnce(trickle(said(scanned)))
    .willOnce(said(scanned));
  expectCall(read)
    .willOnce(trickle(said(readings)))
    .willOnce(said(readings));
  expectCall(books.finishBook, { lease: 'lease-1', pageCount: 1 });
  const service = await start(context);
  await books.finishBook.called();
  expect([await part.abandoned(), await read.abandoned()].every((ms) => ms > 1000)).toBe(true);
  expect(await health(service)).toMatchObject({ status: 'ok' });
});

serviceTest("drops a book that is another's by now and takes the next", async (context) => {
  const { books, put } = shelf(context);
  expectCall(books.claimBook).willOnce(claimed('lease-1')).willOnce(claimed('lease-2'));
  expectCall(put, ({ headers }) => headers['x-lease'] === 'lease-1')
    .times(atLeast(1))
    .willRepeatedly(replyError('ABORTED', 'LEASE_LOST'));
  expectCall(books.finishBook, { lease: 'lease-2' });
  await start(context);
  await books.finishBook.called();
  expect(books.failBook.calls).toHaveLength(0);
});

serviceTest('gives the book back when it is told to stop', async (context) => {
  const { books, part } = shelf(context);
  expectCall(books.claimBook).willOnce(claimed('lease-1'));
  expectCall(part).willOnce(delay(500, said(file)));
  expectCall(books.failBook, { lease: 'lease-1', cause: FailBookRequest_Cause.STOPPED });
  const service = await start(context);
  await part.called();
  const { code, tookMs } = await service.stop();
  expect(code).toBe(0);
  expect(tookMs).toBeLessThan(10_000);
});

serviceTest('removes abandoned downloads after three interrupted conversions', async (context) => {
  const { books, part } = shelf(context);
  const last = context.mockRoute('books', 'GET', '/api/convert/v1/books/b-0123456789/parts/1');
  const lease = (n: number) =>
    reply({ bookId: 'b-0123456789', lease: 'lease-' + String(n), partCount: 2, sizeBytes: 2_000_000, pageAttempts: 2 });
  expectCall(books.claimBook).willOnce(lease(1)).willOnce(lease(2)).willOnce(lease(3));
  expectCall(part)
    .times(3)
    .willRepeatedly(said(Buffer.alloc(1_000_000)));
  expectCall(last).times(3).willRepeatedly(blackhole());
  const service = await start(context);
  const pending = async () => (await readdir(service.dataDir)).filter((name) => name.startsWith('book-'));
  for (let run = 1; run <= 3; run++) {
    await last.called(run);
    await service.kill();
    const folders = await pending();
    expect(folders).toHaveLength(1);
    expect((await stat(join(service.dataDir, folders[0] ?? '', 'file.pdf'))).size).toBe(1_000_000);
    await service.restart({ timeScale: 0.02 });
  }
  await books.claimBook.called(4);
  expect(await pending()).toEqual([]);
});

serviceTest('begins anew after it was killed with a book in hand', async (context) => {
  const { books, put } = shelf(context);
  expectCall(books.claimBook).willOnce(claimed('lease-1')).willOnce(claimed('lease-2'));
  expectCall(put, ({ headers }) => headers['x-lease'] === 'lease-1')
    .times(atLeast(1))
    .willOnce(crash());
  expectCall(books.finishBook, { lease: 'lease-2' });
  const service = await start(context);
  await service.crashed();
  await service.restart({ timeScale: 0.02 });
  await books.finishBook.called();
  await eventually(async () => {
    expect(await health(service)).toMatchObject({ status: 'ok' });
  });
});

serviceTest('has the page of a scanned book read again after a wrong or a missing answer', async (context) => {
  const { books, read } = scanShelf(context);
  expectCall(books.claimBook).willOnce(claimed('lease-1', scanned.length));
  expectCall(read, ({ headers }) => headers['x-lease'] === 'lease-1' && headers['content-type'] === 'image/jpeg')
    .willOnce(replyError('UNAVAILABLE'))
    .willOnce(replyError('ABORTED', 'PAGE_UNREADABLE'))
    .willOnce(said(readings));
  expectCall(books.finishBook, { lease: 'lease-1', pageCount: 1 });
  await start(context);
  const { input } = await books.finishBook.called();
  expect(input.letterCount).toBeGreaterThan(200);
  expect(read.calls.every((call) => call.input.headers['traceparent'] !== undefined)).toBe(true);
});

serviceTest('gives a scanned book back to wait while there is nobody to read it', async (context) => {
  const { books, put, read } = scanShelf(context);
  expectCall(books.claimBook).willOnce(claimed('lease-1', scanned.length));
  expectCall(read).willRepeatedly(replyError('UNAVAILABLE', 'READER_AWAY'));
  expectCall(books.failBook, { lease: 'lease-1', cause: FailBookRequest_Cause.READER_AWAY });
  const service = await start(context);
  await books.failBook.called();
  expect(put.calls).toHaveLength(0);
  expect(await health(service)).toMatchObject({ status: 'ok' });
});
