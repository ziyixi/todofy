/** Brings a PDF from this device to the shelf, in parts, each with its SHA-256; a broken upload goes on where it stopped. */
import { create } from '@ziyixi/proto/protobuf';
import { Book_State, BookSchema, type Book } from '@ziyixi/proto/books/ui/v1/library_pb';
import { api, ApiError, CSRF_HEADER } from './api.ts';
import { bookId } from './text.ts';

const ENDS = 1024 * 1024;
const TITLE_MAX = 300;
const AGAIN_MS = 1500;
const TRIES = 3;

const hex = (bytes: ArrayBuffer): string =>
  [...new Uint8Array(bytes)].map((byte) => byte.toString(16).padStart(2, '0')).join('');

/** The ID of a book that `what` tells from every other one. */
export async function nameFor(what: Blob): Promise<string> {
  return `b-${hex(await crypto.subtle.digest('SHA-256', await what.arrayBuffer())).slice(0, 20)}`;
}

/** Names a file by its size and its two ends, so that adding it again finds the same book. */
const idFor = (file: File): Promise<string> =>
  nameFor(new Blob([String(file.size), file.slice(0, ENDS), file.slice(Math.max(0, file.size - ENDS))]));

/** A file's name as a title, until the converter reads a better one. */
export function titleOf(name: string): string {
  const title = name
    .replace(/\.pdf$/i, '')
    .replaceAll('_', ' ')
    .trim();
  return (title === '' ? '没有名字的书' : title).slice(0, TITLE_MAX);
}

async function sendPart(id: string, part: number, bytes: Blob): Promise<void> {
  const sha256 = hex(await crypto.subtle.digest('SHA-256', await bytes.arrayBuffer()));
  const response = await fetch(`/upload/${id}/${String(part)}`, {
    method: 'PUT',
    headers: { 'x-part-sha256': sha256, [CSRF_HEADER]: '1' },
    credentials: 'same-origin',
    redirect: 'error',
    body: bytes,
  });
  if (!response.ok) throw new ApiError(response.status, 'UPLOAD', '这一段没有传上去，再传一次会接着传。');
}

async function patiently(send: () => Promise<void>): Promise<void> {
  for (let tries = 1; ; tries++) {
    try {
      await send();
      return;
    } catch (error) {
      if (tries === TRIES || (error instanceof ApiError && error.status >= 400 && error.status < 500)) throw error;
      await new Promise((resolve) => setTimeout(resolve, AGAIN_MS * tries));
    }
  }
}

/** Uploads a file; `tell` hears of the book as soon as it has its place, and whenever a part arrived. */
export async function upload(file: File, tell: (book: Book, share: number) => void): Promise<Book> {
  const id = await idFor(file);
  const wanted = create(BookSchema, { title: titleOf(file.name), sizeBytes: file.size });
  const book = await api.createBook({ bookId: id, book: wanted });
  // The same file is on the shelf already.
  if (book.state !== Book_State.UPLOADING) return book;
  const size = book.partSizeBytes;
  const parts = Math.ceil(file.size / size);
  const there = new Set(book.uploadedParts);
  tell(book, there.size / parts);
  for (let part = 0; part < parts; part++) {
    if (!there.has(part))
      await patiently(() => sendPart(bookId(book.name), part, file.slice(part * size, (part + 1) * size)));
    there.add(part);
    tell(book, there.size / parts);
  }
  return api.finishUpload({ name: book.name });
}
