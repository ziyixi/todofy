/** The page and the converter as the fault tests play them, over an invented book. */
import { createHash } from 'node:crypto';
import { BooksConvertService } from '@ziyixi/proto/books/convert/v1/books_convert_service_pb';
import { BooksUiService } from '@ziyixi/proto/books/ui/v1/books_ui_service_pb';
import type { Book } from '@ziyixi/proto/books/ui/v1/library_pb';
import type { HttpClient } from '@ziyixi/proto/http-client';
import type { ShapeOf } from '@ziyixi/proto/http-transcoder';
import { expect, waitFor, type RunningService } from '@ziyixi/service-test';

const TOKEN = 'a-synthetic-token-of-the-converter';
const machine = { authorization: `Bearer ${TOKEN}` };
export const PDF = '%PDF-1.7 an invented file';
/** How many bytes the file has. */
export const SIZE = PDF.length;
export const BOOK = 'b-00000000000000000001';

export const FILES: Readonly<Record<string, string>> = {
  'c000.json': '["<p id=\\"b0\\">An invented paragraph.</p>"]',
  'find.json': '[[0, "b0", 1, "An invented paragraph."]]',
  'cover.webp': 'a picture',
  'book.json': '{"v":1}',
};

const sha256 = (text: string): string => createHash('sha256').update(text).digest('hex');

export const page = (service: RunningService): HttpClient<ShapeOf<typeof BooksUiService>> =>
  service.client(BooksUiService);
export const converter = (service: RunningService): HttpClient<ShapeOf<typeof BooksConvertService>> =>
  service.client(BooksConvertService, { headers: machine });

/** Sends the file's only part; the HTTP status. */
export async function sendFile(service: RunningService): Promise<number> {
  const { origin } = new URL((await service.fetch('/api/v1/none')).url);
  const own = { origin, 'x-csrf-token': '1', 'sec-fetch-site': 'same-origin' };
  const headers = { ...own, 'content-type': 'application/octet-stream', 'x-part-sha256': sha256(PDF) };
  return (await service.fetch(`/upload/${BOOK}/0`, { method: 'PUT', headers, body: PDF })).status;
}

/** Resolves once a new shelf knows that there is no backup of it to restore; with a silent Storage after an hour. */
export async function opened(service: RunningService): Promise<void> {
  const open = (): Promise<unknown> => waitFor(() => page(service).getShelf({ name: 'shelf' }), { timeout: 3000 });
  await open().catch(async () => {
    await service.advanceClock(61 * 60_000);
    await open();
  });
}

/** Puts the book on the shelf. */
export async function addBook(service: RunningService): Promise<void> {
  const shelf = page(service);
  await opened(service);
  await shelf.createBook({ bookId: BOOK, book: { title: 'An Invented Book', sizeBytes: SIZE } });
  expect(await sendFile(service)).toBe(200);
  await shelf.finishUpload({ name: `books/${BOOK}` });
}

export const bookOf = async (service: RunningService): Promise<Book | undefined> =>
  (await page(service).getShelf({ name: 'shelf' })).books[0];

/** Brings one converted file; the HTTP status. */
export async function bring(service: RunningService, lease: string, path: string): Promise<number> {
  const body = FILES[path] ?? '';
  const headers = { ...machine, 'x-lease': lease, 'x-part-sha256': sha256(body) };
  return (await service.fetch(`/api/convert/v1/books/${BOOK}/files/${path}`, { method: 'PUT', headers, body })).status;
}

/** Sends the picture of the book's only page to be read. */
export const sendPage = (service: RunningService, lease: string): Promise<Response> =>
  service.fetch(`/api/convert/v1/books/${BOOK}/pages/1:read`, {
    method: 'POST',
    headers: { ...machine, 'x-lease': lease, 'content-type': 'image/jpeg' },
    // A greyscale JPEG frame header for a page 500 pixels wide and 2000 high.
    body: new Uint8Array([0xff, 0xd8, 0xff, 0xc0, 0, 11, 8, 0x07, 0xd0, 0x01, 0xf4, 1, 1, 0x11, 0]),
  });

/** Brings every file of the book and says it is done. */
export async function finish(service: RunningService, lease: string): Promise<void> {
  for (const path of Object.keys(FILES)) expect(await bring(service, lease, path)).toBe(200);
  await converter(service).finishBook({
    lease,
    title: 'An Invented Book',
    author: 'Nobody',
    languageCode: 'en',
    pageCount: 1,
    letterCount: 22,
    coverWidth: 480,
    coverHeight: 640,
    fileCount: Object.keys(FILES).length,
  });
}
