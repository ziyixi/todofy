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

export interface TileActions {
  /** Whether a book can be opened now. */
  readonly opens: (book: Book) => boolean;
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

export function bookTile(book: Book, actions: TileActions): HTMLElement {
  const id = idOf(book);
  const opens = actions.opens(book);
  const words = readable(book) && !opens ? '连上网才能打开' : bookWords(book);
  const open = button(cover(book), () => actions.open(id), {
    class: 'tile-open',
    'aria-label': `打开《${book.title}》`,
    disabled: !opens,
  });
  const part = readable(book) ? progress(book) : book.progressPercent / 100;
  return el(
    'li',
    { class: 'tile', 'data-id': id, 'data-ready': opens },
    open,
    meter(Math.round(part * 100), 100, `${book.title}：${words}`),
    el(
      'div',
      { class: 'tile-words' },
      el('b', { title: book.title }, book.title),
      el('small', { title: words }, words),
    ),
    more(id, book.title, actions),
  );
}

export function folderTile(folder: FolderItem, books: readonly Book[], actions: TileActions): HTMLElement {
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
