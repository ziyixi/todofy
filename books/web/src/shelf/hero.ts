/** The book read last, open at its place: its cover, the whole of it as a strip, and one press to go on. */
import { button, el, kitButton } from '@ziyixi/ui-dom';
import { draw } from '@ziyixi/ui-charts';
import type { Book } from '@ziyixi/proto/books/ui/v1/library_pb';
import { drawStrip } from '../charts/strip.ts';
import type { Outbox } from '../outbox.ts';
import { Reading } from '../reading.ts';
import { chapterAt, openText, printed, type Text } from '../text.ts';
import { idOf, lastPlace } from './library.ts';
import { cover } from './tiles.ts';
import { placeWords } from './words.ts';

/** The strip and the words of a book whose text is known. */
function tell(book: Book, text: Text, reading: Reading, parts: { at: HTMLElement; svg: SVGSVGElement }): void {
  const place = lastPlace(book);
  const letter = place?.letter ?? 0;
  const page = place === null ? null : printed(text, place.page);
  const chapter = text.chapters[chapterAt(text, letter)]?.t ?? '';
  const where = [chapter, page === null ? '' : `第 ${String(page)} 页`].filter(Boolean).join('，');
  parts.at.textContent = place === null ? `第一章：${chapter}` : `读到 ${where}`;
  drawStrip(parts.svg, text, { marks: reading.marks.map((mark) => mark.letter), spans: reading.spans, letter });
}

export function hero(book: Book, outbox: Outbox, open: (id: string) => void): HTMLElement {
  const id = idOf(book);
  const at = el('p', { class: 'hero-at' });
  const strip = el('div', { class: 'strip-box' });
  const svg = draw(strip, 'svg', { class: 'strip', role: 'img', 'aria-label': '全书：读过的部分、划线和现在的位置' });
  const facts = [placeWords(book), book.markCount > 0 ? `${String(book.markCount)} 处划线` : ''].filter(Boolean);
  const read = kitButton(lastPlace(book) === null ? '开始读' : '继续读', () => open(id), { kind: 'primary' });
  const box = el(
    'div',
    { class: 'hero' },
    button(cover(book), () => open(id), { class: 'hero-cover', 'aria-label': `打开《${book.title}》` }),
    el(
      'div',
      { class: 'hero-words' },
      el('h3', { lang: book.languageCode || false }, book.title),
      book.author === '' ? null : el('p', { class: 'quiet' }, book.author),
      at,
      strip,
      el('div', { class: 'hero-foot' }, read, el('span', { class: 'quiet' }, facts.join('，'))),
    ),
  );
  const reading = new Reading(id, outbox);
  const show = async (): Promise<void> => {
    const text = await openText(id, book.revision);
    if (box.isConnected) tell(book, text, reading, { at, svg });
    await reading.refresh();
    if (box.isConnected) tell(book, text, reading, { at, svg });
  };
  // Without its strip the book still opens.
  void show().catch(() => undefined);
  return box;
}
