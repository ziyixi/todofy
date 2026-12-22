/** The search over the whole shelf: titles, and every sentence of every book, with where in the book each one lies. */
import { button, el, emptyState, kitLink } from '@ziyixi/ui-dom';
import { draw } from '@ziyixi/ui-charts';
import type { BookMatches, PassageMatch } from '@ziyixi/proto/books/ui/v1/reading_pb';
import type { Book } from '@ziyixi/proto/books/ui/v1/library_pb';
import { api, errorMessage } from './api.ts';
import { drawStrip } from './charts/strip.ts';
import { hitWords } from './reader/search-panel.ts';
import type { Spot } from './reader/position.ts';
import { idOf, readable, type Library } from './shelf/library.ts';
import { cover } from './shelf/tiles.ts';
import { bookId } from './text.ts';

/** Where a found line leads: the book, the place, and the words to show there. */
export interface Found {
  readonly book: string;
  readonly spot: Spot | null;
  readonly words: string;
  /** Opens the book's own search instead of one place. */
  readonly all: boolean;
}

const QUERY_MAX = 100;
/** One Latin letter finds everything; one Chinese one may be a word. */
const worth = (words: string): boolean => words.length > 1 || /[^\p{ASCII}]/u.test(words);

function passage(book: Book, match: PassageMatch, words: string, go: (found: Found) => void): HTMLElement {
  const { block, chapter, page, letter } = match;
  const spot: Spot = { block, chapter, page, letter, offset: 0 };
  const line = button(
    hitWords({ before: match.textBefore, match: match.text, after: match.textAfter }),
    () => go({ book: idOf(book), spot, words, all: false }),
    { class: 'hit' },
  );
  if (page > 0) line.append(el('small', {}, `PDF 第 ${String(page)} 页`));
  return line;
}

function bookResults(book: Book, found: BookMatches, words: string, go: (found: Found) => void): HTMLElement {
  const count = found.matchCount >= 500 ? '500 处以上' : `${String(found.matchCount)} 处`;
  const strip = el('div', { class: 'strip-box', 'data-thin': true });
  const svg = draw(strip, 'svg', { class: 'strip', role: 'img', 'aria-label': `${count}在书里的位置` });
  const rest = found.matchCount > found.matches.length;
  const box = el(
    'section',
    { class: 'pc-card found', 'aria-label': book.title },
    el('header', {}, cover(book, 'mini'), el('h2', {}, book.title), el('small', {}, count)),
    strip,
    ...found.matches.map((match) => passage(book, match, words, go)),
    rest ? kitLink(`在书里看全部 ${count}`, () => go({ book: idOf(book), spot: null, words, all: true })) : null,
  );
  const letters = Math.max(1, book.letterCount);
  requestAnimationFrame(() =>
    drawStrip(svg, { n: letters, chapters: [{ s: 0, n: letters }] }, { hits: found.letters }),
  );
  return box;
}

export class SearchPage {
  readonly root = el('div', { class: 'search-page' });
  private readonly library: Library;
  private readonly go: (found: Found) => void;
  private asked = 0;
  /** What is searched for; nothing while no results are on the page. */
  words = '';

  constructor(library: Library, go: (found: Found) => void) {
    this.library = library;
    this.go = go;
  }

  async search(typed: string): Promise<void> {
    const words = typed.trim().slice(0, QUERY_MAX);
    if (words === this.words) return;
    this.words = words;
    const mine = ++this.asked;
    const low = words.toLowerCase();
    const named = this.library.shelved.filter(({ title, author }) => `${title} ${author}`.toLowerCase().includes(low));
    const titles =
      named.length === 0
        ? null
        : el(
            'div',
            { class: 'named' },
            ...named.slice(0, 12).map((book) =>
              button(cover(book, 'mini'), () => this.go({ book: idOf(book), spot: null, words: '', all: false }), {
                class: 'named-book',
                disabled: !readable(book),
              }),
            ),
          );
    titles?.childNodes.forEach((each, k) => each.appendChild(el('span', {}, named[k]?.title ?? '')));
    const state = el(
      'p',
      { class: 'quiet', role: 'status' },
      worth(words) ? '正在翻书…' : '再多写一个字母，就搜书里的句子。',
    );
    this.root.replaceChildren(...(titles === null ? [] : [titles]), state);
    if (!worth(words)) return;
    let found: BookMatches[];
    try {
      found = (await api.searchPassages({ query: words })).books;
    } catch (error) {
      if (mine === this.asked) state.textContent = errorMessage(error);
      return;
    }
    if (mine !== this.asked) return;
    const boxes = found.flatMap((matches) => {
      const book = this.library.books.get(bookId(matches.book));
      return book === undefined ? [] : [bookResults(book, matches, words, this.go)];
    });
    const all = found.reduce((sum, { matchCount }) => sum + matchCount, 0);
    state.textContent = boxes.length === 0 ? '' : `${String(boxes.length)} 本书里有 ${String(all)} 处`;
    if (boxes.length > 0) this.root.append(el('div', { class: 'found-books' }, ...boxes));
    else if (titles === null) state.replaceWith(emptyState('没有找到', '换个词试试。'));
  }

  /** Forgets the words, so that the same ones are searched again next time. */
  clear(): void {
    this.words = '';
    this.asked++;
    this.root.replaceChildren();
  }
}
