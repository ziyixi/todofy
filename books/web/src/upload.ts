/** Brings a PDF from this device to the shelf, in parts, each with its SHA-256; a broken upload goes on where it stopped. */
import { sendParts, sha256Hex } from '@ziyixi/owner-client/parts';
import { create } from '@ziyixi/proto/protobuf';
import { Book_State, BookSchema, type Book } from '@ziyixi/proto/books/ui/v1/library_pb';
import { api } from './api.ts';
import { bookId } from './text.ts';

const ENDS = 1024 * 1024;
const TITLE_MAX = 300;

/** The ID of a book that `what` tells from every other one. */
export async function nameFor(what: Blob): Promise<string> {
  return `b-${(await sha256Hex(what)).slice(0, 20)}`;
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

/** Uploads a file; `tell` hears of the book as soon as it has its place, and whenever a part arrived. */
export async function upload(file: File, tell: (book: Book, share: number) => void): Promise<Book> {
  const id = await idFor(file);
  const wanted = create(BookSchema, { title: titleOf(file.name), sizeBytes: file.size });
  const book = await api.createBook({ bookId: id, book: wanted });
  // The same file is on the shelf already.
  if (book.state !== Book_State.UPLOADING) return book;
  await sendParts({
    path: `/upload/${bookId(book.name)}`,
    file,
    partSize: book.partSizeBytes,
    there: book.uploadedParts,
    onShare: (share) => {
      tell(book, share);
    },
  });
  return api.finishUpload({ name: book.name });
}
