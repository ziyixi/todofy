/** The shelf: how it stands in a line, the open book and the last days in one row, and the books under them. */
import { board, facts, panel, type Fact } from '@ziyixi/ui-charts';
import { el, emptyState, kitButton, textField } from '@ziyixi/ui-dom';
import type { Book } from '@ziyixi/proto/books/ui/v1/library_pb';
import type { Outbox } from '../reading.ts';
import { dayOf } from '../reading.ts';
import { fold, FOLDER, isFolder, moveInto, putBefore, putInside, rename, type FolderItem } from './arrange.ts';
import { daysChart, secondsOf } from './days.ts';
import { dragging, type Drop } from './drag.ts';
import { hero } from './hero.ts';
import { idOf, lastPlace, type Library } from './library.ts';
import { bookMenu, newFolder } from './menu.ts';
import { bookTile, folderTile, type TileActions } from './tiles.ts';
import { timeWords } from './words.ts';

const FOLDER_TITLE_MAX = 60;

function factsOf(library: Library, now: number): readonly Fact[] {
  const books = library.shelved;
  const begun = books.filter((book) => lastPlace(book)?.finished === false).length;
  const done = books.filter((book) => lastPlace(book)?.finished === true).length;
  const today = secondsOf(library.days.filter(({ day }) => day === dayOf(now)));
  const marks = books.reduce((sum, { markCount }) => sum + markCount, 0);
  const all: (Fact | null)[] = [
    { name: '书', value: `${String(books.length)} 本` },
    begun > 0 ? { name: '在读', value: `${String(begun)} 本` } : null,
    done > 0 ? { name: '读完', value: `${String(done)} 本` } : null,
    today > 0 ? { name: '今天读了', value: timeWords(today) } : null,
    library.days.length > 0 ? { name: '近 30 天', value: timeWords(secondsOf(library.days)) } : null,
    marks > 0 ? { name: '划线', value: `${String(marks)} 处` } : null,
  ];
  return all.filter((fact) => fact !== null);
}

export class ShelfPage {
  readonly root = el('div', { class: 'shelf' });
  private readonly library: Library;
  private readonly outbox: Outbox;
  private readonly open: (id: string) => void;
  private readonly add: (anchor: HTMLElement) => void;
  private readonly top = el('div');
  private readonly head = el('div', { class: 'folder-head' });
  private readonly grid = el('ul', { class: 'grid', 'aria-label': '书架上的书' });
  /** The folder whose inside is shown. */
  private inside: string | null = null;
  /** The folder whose name waits to be written. */
  private naming: string | null = null;
  /** What the top was last drawn from: it is drawn again only when that changed. */
  private topKey = '';
  /** The folder and name the line over it was drawn from. */
  private headKey = '';

  constructor(library: Library, outbox: Outbox, open: (id: string) => void, add: (anchor: HTMLElement) => void) {
    this.library = library;
    this.outbox = outbox;
    this.open = open;
    this.add = add;
    this.root.append(this.top, this.head, this.grid);
    dragging(
      this.grid,
      () => this.inside !== null,
      (id, drop) => this.dropped(id, drop),
    );
  }

  private get folder(): FolderItem | null {
    return this.library.items.filter(isFolder).find(({ id }) => id === this.inside) ?? null;
  }

  /** Shows the whole shelf again. */
  leaveFolder(): void {
    this.inside = null;
    this.draw();
  }

  private showFolder(id: string, name = false): void {
    this.inside = id;
    this.naming = name ? id : null;
    this.draw();
  }

  private dropped(id: string, drop: Drop): void {
    const { library } = this;
    const { items } = library;
    if ('out' in drop) void library.arrange(moveInto(items, id, null));
    else if ('before' in drop) {
      const { folder } = this;
      const next = folder === null ? putBefore(items, id, drop.before) : putInside(items, folder.id, id, drop.before);
      void library.arrange(next);
    } else if (drop.on.startsWith(FOLDER)) void library.arrange(moveInto(items, id, drop.on));
    else {
      const folder = newFolder();
      void library.arrange(fold(items, id, drop.on, folder));
      this.showFolder(folder.id, true);
    }
  }

  draw(): void {
    const { library, folder } = this;
    if (folder === null) this.inside = null;
    if (library.shelved.length === 0) {
      const start = kitButton('添加书', () => this.add(start), { kind: 'primary' });
      this.top.replaceChildren(
        emptyState('书架还是空的', '把 PDF 拖进这个窗口，或者选文件、给一个网址。转成能翻页的书一般要几分钟。', start),
      );
      this.head.hidden = this.grid.hidden = true;
      this.topKey = '';
      return;
    }
    this.grid.hidden = false;
    this.top.hidden = folder !== null;
    if (folder === null) this.drawTop(Date.now());
    this.drawFolder(folder);
    const actions: TileActions = {
      opens: (book) => library.opens(book),
      open: (id) => (id.startsWith(FOLDER) ? this.showFolder(id) : this.open(id)),
      menu: (id, anchor) => {
        const book = library.books.get(id);
        if (book !== undefined) bookMenu(library, book, anchor, (made) => this.showFolder(made, true));
      },
    };
    const bookOf = (id: string): Book[] => {
      const book = library.books.get(id);
      return book === undefined || book.deleteTime !== undefined ? [] : [book];
    };
    const items = folder === null ? library.items : folder.books;
    this.grid.replaceChildren(
      ...items.flatMap((item) =>
        isFolder(item)
          ? [folderTile(item, item.books.flatMap(bookOf), actions)]
          : bookOf(item).map((book) => bookTile(book, actions)),
      ),
    );
  }

  private drawTop(now: number): void {
    const { library } = this;
    const { current } = library;
    const key = JSON.stringify([
      current === null
        ? ''
        : [idOf(current), current.revision, current.markCount, lastPlace(current)?.at, current.title],
      library.days.map(({ day, book, readSeconds }) => [day, book, readSeconds]),
      factsOf(library, now),
    ]);
    if (key === this.topKey) return;
    this.topKey = key;
    this.top.replaceChildren(
      facts(factsOf(library, now)),
      board(
        current === null
          ? null
          : panel(
              { title: lastPlace(current) === null ? '可以开始读' : '接着读', span: 7 },
              hero(current, this.outbox, this.open),
            ),
        panel({ title: '每天读了多久', span: current === null ? 12 : 5 }, daysChart(library, now)),
      ),
    );
  }

  /** The line over a folder's books: the way out, its name, and where to drop a book that leaves it. */
  private drawFolder(folder: FolderItem | null): void {
    this.head.hidden = folder === null;
    if (folder === null) {
      this.head.replaceChildren();
      this.headKey = '';
      return;
    }
    // The shelf is drawn again whenever the server answers: a name being written stays under the owner's hands.
    const key = `${folder.id} ${folder.title}`;
    const writing = this.headKey.startsWith(`${folder.id} `) && this.head.contains(document.activeElement);
    if (key === this.headKey || writing) return;
    this.headKey = key;
    const name = el('input', { type: 'text', maxlength: String(FOLDER_TITLE_MAX), 'aria-label': '文件夹的名字' });
    name.value = folder.title;
    name.addEventListener('change', () => {
      const title = name.value.trim();
      if (title !== '' && title !== folder.title)
        void this.library.arrange(rename(this.library.items, folder.id, title));
    });
    name.addEventListener('keydown', (event) => {
      if (event.key === 'Enter' && !event.isComposing) name.blur();
    });
    this.head.dataset['out'] = '';
    this.head.replaceChildren(
      kitButton('‹ 全部的书', () => this.leaveFolder(), { kind: 'quiet' }),
      textField(name),
      el('span', { class: 'quiet' }, '把书拖到这一行，就移出文件夹'),
    );
    if (this.naming === folder.id) {
      this.naming = null;
      name.select();
    }
  }
}
