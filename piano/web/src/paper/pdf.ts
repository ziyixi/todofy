/**
 * PDFs, with Mozilla's pdf.js. Only its core is used, which draws a page at any size; its viewer never draws more than
 * five million points on an iPad and enlarges the result, which is why scores look soft in most web pages.
 */
import { GlobalWorkerOptions, getDocument, type PDFPageProxy } from 'pdfjs-dist/legacy/build/pdf.mjs';
import workerUrl from 'pdfjs-dist/legacy/build/pdf.worker.min.mjs?url';
import type { Word } from '../numbers.ts';
import { matrixOf, widthInFile, type Names, type Source } from './source.ts';

GlobalWorkerOptions.workerSrc = workerUrl;

/** Why a file cannot be opened, in the owner's words. */
export class PaperError extends Error {}

function words(error: unknown): string {
  const name = error instanceof Error ? error.name : '';
  if (name === 'PasswordException') return '这个 PDF 有密码，先去掉密码再放进来。';
  if (name === 'InvalidPDFException') return '这不是一个完整的 PDF，可能没有下载完。';
  return '打不开这个文件。';
}

/** What a program wrote into the file's title that is no title: a file's name, or its own. */
const NO_TITLE = /\.(?:pdf|mscz?|sib|musx?|ly|docx?)$|^untitled|^microsoft |^score$|^无标题/i;

/** The title and the composer a notation program put into the file. A scanner's file has none, or nonsense. */
export function namesIn(info: Readonly<Record<string, unknown>>): Names {
  const text = (key: string): string => {
    const value = info[key];
    return typeof value === 'string' ? value.replace(/\s+/g, ' ').trim() : '';
  };
  const title = text('Title');
  if (title === '' || title.length > 120 || NO_TITLE.test(title)) return { title: '', composer: '' };
  const composer = text('Author').replace(/\s*\([\d\s–-]+\)$/, '');
  return { title, composer: composer.length > 80 ? '' : composer };
}

/** The numbers of a page's text, with the page turned by some quarters; some programs write every digit on its own. */
async function wordsOf(page: PDFPageProxy, turn = 0): Promise<Word[]> {
  const { items } = await page.getTextContent();
  const { width, transform } = page.getViewport({ scale: 1, rotation: (page.rotate + 90 * turn) % 360 });
  const [a = 1, b = 0, c = 0, d = -1, e = 0, f = 0] = transform;
  const words: (Word & { readonly end: number; readonly size: number })[] = [];
  for (const item of items) {
    if (!('str' in item) || !/^\s*[[(]?\d{1,4}[\])]?\s*$/.test(item.str)) continue;
    const [, , , , x = 0, y = 0] = item.transform as number[];
    const at = { x: (a * x + c * y + e) / width, y: (b * x + d * y + f) / width };
    const word = { ...at, text: item.str.trim(), end: at.x + item.width / width, size: item.height / width };
    const before = words.at(-1);
    const joined =
      before !== undefined && Math.abs(before.y - at.y) < 1e-4 && Math.abs(at.x - before.end) < word.size / 5;
    if (joined) words.splice(-1, 1, { ...before, text: before.text + word.text, end: word.end });
    else words.push(word);
  }
  return words;
}

export async function pdf(file: ArrayBuffer): Promise<Source> {
  const files = new URL(import.meta.env.VITE_PDF_FILES, document.baseURI).href;
  const task = getDocument({
    // The file is handed over to pdf.js's worker, so it gets a copy.
    data: new Uint8Array(file.slice(0)),
    // The browser's own decoder of JPEGs ends WebKit's page (seen in 26.6). With pdf.js's every browser goes one way.
    isImageDecoderSupported: false,
    wasmUrl: `${files}wasm/`,
    standardFontDataUrl: `${files}fonts/`,
    cMapUrl: `${files}cmaps/`,
    cMapPacked: true,
  });
  const book = await task.promise.catch((error: unknown) => {
    throw new PaperError(words(error));
  });
  const pages = new Map<number, Promise<PDFPageProxy>>();
  let closed = false;
  /** Lets go of the pictures pdf.js decoded for the other pages: a scan's page takes up to 160 MB. */
  const keepOnly = (index: number): void => {
    for (const [other, page] of pages)
      if (other !== index) void page.then((one) => one.cleanup()).catch(() => undefined);
  };
  const pageAt = (index: number): Promise<PDFPageProxy> => {
    const known = pages.get(index) ?? book.getPage(index + 1);
    pages.set(index, known);
    return known;
  };
  const ratio = async (index: number): Promise<number> => {
    const { width, height } = (await pageAt(index)).getViewport({ scale: 1 });
    return height / width;
  };
  return {
    count: book.numPages,
    ratio,
    draw: async (index, drawing) => {
      const page = await pageAt(index);
      const { width } = page.getViewport({ scale: 1 });
      const high = await ratio(index);
      const transform = matrixOf(drawing, high);
      const viewport = page.getViewport({ scale: widthInFile(drawing, high) / width });
      await page
        .render({ canvas: null, canvasContext: drawing.context, viewport, transform })
        .promise.catch((error: unknown) => {
          // Closing breaks off what is still being drawn; nobody looks at it any more.
          if (!closed) throw error;
        });
      keepOnly(index);
    },
    words: async (index, turn) => wordsOf(await pageAt(index), turn),
    names: async () => namesIn((await book.getMetadata()).info as Record<string, unknown>),
    close: () => {
      closed = true;
      void task.destroy();
    },
  };
}
