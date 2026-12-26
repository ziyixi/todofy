/** What the shelf says about a book, in few words. */
import { Book_Failure as Failure, Book_State, type Book } from '@ziyixi/proto/books/ui/v1/library_pb';
import { percent } from '../text.ts';
import { lastPlace, progress, readable } from './library.ts';

const FAILURES: Readonly<Record<Failure, string>> = {
  [Failure.UNSPECIFIED]: '没有转成',
  [Failure.NOT_A_PDF]: '这个文件不是 PDF，或者坏了',
  [Failure.LOCKED]: 'PDF 有密码，打不开',
  [Failure.PICTURES_ONLY]: '每一页都是图片，没有认出文字',
  [Failure.TOO_LARGE]: '太大了，转不了',
  [Failure.CONVERTER]: '试了三次都没有转成',
  [Failure.NOT_FETCHED]: '这个网址没有给出文件',
  [Failure.READING_LIMIT]: '这一期认字的额度用完了，下一期预算开始后再转，认过的页不会重认',
};

export const failureWords = (book: Book): string =>
  // Most often the address of a page about the file.
  book.failure === Failure.NOT_A_PDF && book.sourceUri !== ''
    ? '这个网址打开的不是 PDF'
    : (FAILURES[book.failure] ?? '没有转成');

/** Where a book is on its way to a text; empty once it can be read. `arrives`: its file is still being uploaded. */
export function stateWords(book: Book, arrives: boolean): string {
  switch (book.state) {
    case Book_State.UPLOADING:
      if (book.sourceUri === '')
        return arrives ? `正在上传 ${String(book.progressPercent)}%` : '没有传完，再选一次这个文件会接着传';
      return book.progressPercent === 0 ? '正在下载' : `正在下载 ${String(book.progressPercent)}%`;
    case Book_State.WAITING:
      return readable(book) ? '等着重新转' : '排队等着转';
    case Book_State.CONVERTING:
      return `正在转成书 ${String(book.progressPercent)}%`;
    case Book_State.FAILED:
      return readable(book) ? '' : failureWords(book);
    default:
      return '';
  }
}

/** How far the reader is. */
export function placeWords(book: Book): string {
  const place = lastPlace(book);
  if (place === null) return `${String(book.pageCount)} 页，还没开始`;
  return place.finished ? '读完了' : percent(progress(book));
}

export const bookWords = (book: Book, arrives: boolean): string => stateWords(book, arrives) || placeWords(book);

/** A size as a person says it. */
export function sizeWords(bytes: number): string {
  if (bytes < 1_000_000) return `${String(Math.max(1, Math.round(bytes / 1000)))} KB`;
  const million = bytes / 1_000_000;
  if (million < 1000) return `${million < 10 ? million.toFixed(1) : String(Math.round(million))} MB`;
  return `${(million / 1000).toFixed(1)} GB`;
}

/** Seconds as minutes or hours. */
export function timeWords(seconds: number): string {
  const minutes = Math.round(seconds / 60);
  if (minutes < 60) return `${String(minutes)} 分钟`;
  return `${(minutes / 60).toFixed(1)} 小时`;
}

/** What a model that read pictures of pages cost; one is about a tenth of a cent. */
export const costWords = (microusd: number): string =>
  microusd < 10_000 ? '不到 0.01 美元' : `${(microusd / 1_000_000).toFixed(2)} 美元`;
