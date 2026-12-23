/** Covers and folders as they stand on the shelf. */
import { el, kitIcon, kitIconButton, meter } from '@ziyixi/ui-dom';
import type { Book } from '@ziyixi/proto/books/ui/v1/library_pb';
import { button } from '@ziyixi/ui-dom';
import { sign } from '../icons.ts';
import { fileUrl } from '../text.ts';
import type { FolderItem } from './arrange.ts';
import { idOf, progress, readable } from './library.ts';
import { bookWords } from './words.ts';

/** A book's first page, or its title on plain paper while there is none: a drawing too, so its words are no text. */
export function cover(book: Book, kind: 'cover' | 'mini' = 'cover'): HTMLElement {
  if (book.coverWidth === 0) return el('span', { class: kind, 'data-blank': book.title });
  const image = el('img', {
    src: fileUrl(idOf(book), book.revision, 'cover.webp'),
    alt: '',
    draggable: 'false',
    loading: 'lazy',
    width: String(book.coverWidth),
    height: String(book.coverHeight),
  });
  return el('span', { class: kind }, image);
}

/** A tile that is drawn when `key` is not that of the one on the shelf: the shelf is read every few seconds. */
export interface Tile {
  readonly id: string;
  /** Everything the tile shows. */
  readonly key: string;
  readonly draw: () => HTMLElement;
}

const shown = new WeakMap<Element, string>();

/** Shows the tiles; one that shows the same stays, and with it the keyboard's place and an open menu's button. */
export function showTiles(grid: HTMLElement, tiles: readonly Tile[]): void {
  const { activeElement } = document;
  const focused = activeElement !== null && grid.contains(activeElement) ? activeElement : null;
  const focusId = focused?.closest<HTMLElement>('.tile')?.dataset['id'];
  const there = new Map(
    [...grid.children].map((node) => [node instanceof HTMLElement ? node.dataset['id'] : '', node]),
  );
  const nodes = tiles.map(({ id, key, draw }) => {
    const old = there.get(id);
    if (old !== undefined && shown.get(old) === key) return old;
    const node = draw();
    shown.set(node, key);
    return node;
  });
  for (const [at, node] of nodes.entries()) {
    const now = grid.children[at];
    if (now === node) continue;
    // The one drawn anew takes the place of the old one; a tile that moved is put before the one that stands there.
    if (now !== undefined && !nodes.includes(now)) now.replaceWith(node);
    else grid.insertBefore(node, now ?? null);
  }
  while (grid.children.length > nodes.length) grid.lastElementChild?.remove();
  if (focused === null || grid.contains(document.activeElement)) return;
  const again = nodes.find((node) => node instanceof HTMLElement && node.dataset['id'] === focusId);
  const same = [...(again?.querySelectorAll<HTMLElement>('button') ?? [])].find(
    ({ className }) => className === focused.className,
  );
  same?.focus({ preventScroll: true });
}

export interface TileActions {
  /** Whether a book can be opened now. */
  readonly opens: (book: Book) => boolean;
  /** Whether its file is still being uploaded. */
  readonly arrives: (book: Book) => boolean;
  readonly open: (id: string) => void;
  readonly menu: (id: string, anchor: HTMLElement) => void;
}

function more(id: string, title: string, { menu }: TileActions): HTMLButtonElement {
  const dots = kitIconButton(kitIcon('more'), `《${title}》还能做什么`, () => menu(id, dots), {
    size: 's',
    class: 'tile-more',
  });
  return dots;
}

/** What a cover shows. */
const coverKey = (book: Book): readonly unknown[] => [idOf(book), book.revision, book.coverWidth, book.title];

export function bookTile(book: Book, actions: TileActions): Tile {
  const id = idOf(book);
  const opens = actions.opens(book);
  const words = readable(book) && !opens ? '连上网才能打开' : bookWords(book, actions.arrives(book));
  const part = Math.round((readable(book) ? progress(book) : book.progressPercent / 100) * 100);
  const key = JSON.stringify([coverKey(book), opens, words, part]);
  return { id, key, draw: () => drawBook(book, { id, opens, words, part }, actions) };
}

interface BookLook {
  readonly id: string;
  readonly opens: boolean;
  readonly words: string;
  /** How much of it is read, or converted, in percent. */
  readonly part: number;
}

function drawBook(book: Book, { id, opens, words, part }: BookLook, actions: TileActions): HTMLElement {
  const open = button(cover(book), () => actions.open(id), {
    class: 'tile-open',
    'aria-label': `打开《${book.title}》`,
    disabled: !opens,
  });
  return el(
    'li',
    { class: 'tile', 'data-id': id, 'data-ready': opens },
    open,
    meter(part, 100, `${book.title}：${words}`),
    el(
      'div',
      { class: 'tile-words' },
      el('b', { title: book.title }, book.title),
      el('small', { title: words }, words),
    ),
    more(id, book.title, actions),
  );
}

export function folderTile(folder: FolderItem, books: readonly Book[], actions: TileActions): Tile {
  const key = JSON.stringify([folder.title, books.length, books.slice(0, 4).map(coverKey)]);
  return { id: folder.id, key, draw: () => drawFolder(folder, books, actions) };
}

function drawFolder(folder: FolderItem, books: readonly Book[], actions: TileActions): HTMLElement {
  const stack = el('span', { class: 'stack' }, ...books.slice(0, 4).map((book) => cover(book, 'mini')));
  return el(
    'li',
    { class: 'tile folder', 'data-id': folder.id },
    button(stack, () => actions.open(folder.id), { class: 'tile-open', 'aria-label': `打开文件夹“${folder.title}”` }),
    el(
      'div',
      { class: 'tile-words' },
      el('b', { title: folder.title }, sign('folder'), folder.title),
      el('small', {}, `${String(books.length)} 本`),
    ),
  );
}
