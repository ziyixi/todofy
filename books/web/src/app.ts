/**
 * 书架: the shelf, the search over all books and the settings under one bar, and an open book in place of all of them.
 * The part of the address after `#` says which: nothing, `folder/<id>`, `search/<words>`, `settings` or `book/<id>`.
 */
import { el, emptyState, kitButton, textField, toast, toastRegion, typing } from '@ziyixi/ui-dom';
import { mountAppSwitcher } from '@ziyixi/ui-shell';
import type { Book } from '@ziyixi/proto/books/ui/v1/library_pb';
import { errorMessage } from './api.ts';
import { keep, kept } from './device.ts';
import { sign } from './icons.ts';
import { network, SHELF, type State } from './network.ts';
import { Outbox } from './outbox.ts';
import { placeOf } from './reading.ts';
import { openBook, type OpenBook } from './reader/open.ts';
import { SearchPage, type Found } from './search.ts';
import { SettingsPage } from './settings.ts';
import { addMenu } from './shelf/add.ts';
import { idOf, lastPlace, Library, readable } from './shelf/library.ts';
import { ShelfPage } from './shelf/page.ts';
import { forgetFiles, openText, type Text } from './text.ts';
import { upload } from './upload.ts';

const SEARCH_WAIT = 250;
/** An opening that takes longer than this (ms) is told. */
const OPENING_WAIT = 300;
const BOOK = /^book\/(b-[0-9a-z-]{1,64})$/;
const FOLDER = /^folder\/(f-[0-9a-z-]{1,64})$/;

type Page = 'shelf' | 'search' | 'settings';

const hash = (): string => location.hash.slice(1);
const SEARCH = 'search/';
const searchFor = (words: string): string => SEARCH + encodeURIComponent(words);
const pageOf = (at: string): Page => {
  if (at.startsWith(SEARCH)) return 'search';
  return at === 'settings' ? at : 'shelf';
};
/** The words an address searches for; none when it was cut off in the middle of a letter. */
function wordsIn(at: string): string {
  try {
    return decodeURIComponent(at.slice(SEARCH.length));
  } catch {
    return '';
  }
}
const fail = (error: unknown): void => {
  toast(errorMessage(error), { tone: 'danger' });
};
/** What the shelf says over its books while the service does not answer. */
const AWAY: Readonly<Record<State, string>> = {
  here: '',
  away: '连不上书架，这是上次的样子。存在这台设备上的书照样能读。',
  login: '登录过期了。存在这台设备上的书照样能读。',
};
/** Whether the owner's browser is told to load little. */
const thrifty = (): boolean =>
  (navigator as { readonly connection?: { readonly saveData?: boolean } }).connection?.saveData === true;
const isPdf = (file: File): boolean => file.type === 'application/pdf' || /\.pdf$/i.test(file.name);

export class App {
  private readonly root: HTMLElement;
  private readonly outbox = new Outbox();
  private readonly library = new Library(this.outbox);
  private readonly shelf: ShelfPage;
  private readonly search: SearchPage;
  private readonly settings: SettingsPage;
  private readonly notice = el('div', { class: 'notice', role: 'status', hidden: true });
  private readonly main = el('main');
  /** Says which book is being opened: its text can take seconds to come. */
  private readonly opening = el('p', { class: 'opening', role: 'status' });
  private readonly desk = el('div', { class: 'desk' });
  private readonly field = el('input', {
    type: 'search',
    placeholder: '搜书名或句子',
    'aria-label': '搜书名，或书里的一句话',
    autocomplete: 'off',
  });
  private readonly file = el('input', { type: 'file', accept: 'application/pdf,.pdf', multiple: true, hidden: true });
  private book: OpenBook | null = null;
  /** The book the address asks for, also while it still loads. */
  private wanted = '';
  private soon: ReturnType<typeof setTimeout> | undefined;
  /** The page a book was opened from, and leads back to. */
  private from = '';
  /** What a search result asked for, used once by the book it opens. */
  private lead: Found | null = null;
  private uploads: Promise<void> = Promise.resolve();
  /** How many files are still on their way to the shelf. */
  private bringing = 0;
  /** Goes over to a newer version of the page, once one waits. */
  private renewal: (() => void) | null = null;

  constructor(root: HTMLElement) {
    this.root = root;
    const { library, outbox } = this;
    this.shelf = new ShelfPage(library, outbox, {
      book: (id) => this.go(`book/${id}`),
      folder: (id) => this.go(id === null ? '' : `folder/${id}`),
      lost: () => {
        this.from = '';
        history.replaceState(null, '', '#');
      },
      add: (anchor) => this.offer(anchor),
    });
    this.search = new SearchPage(library, (found) => this.follow(found));
    this.settings = new SettingsPage(library);
    library.onChange = () => this.draw();
    library.onError = fail;
    library.kept.onChange = () => this.draw();
    network.onChange = () => this.draw();
    network.onLate = (path) => {
      void (path === SHELF ? this.look() : this.library.loadDays()).catch(() => undefined);
    };
    outbox.onPlaces = (book, places) => {
      if (this.book?.reading.book === book) this.book.reading.heard(places.map(placeOf));
    };
    outbox.onRefused = fail;
  }

  async start(): Promise<void> {
    const brand = el('span', { class: 'pc-switcher' });
    const label = el('span', { class: 'add' }, sign('add'), el('span', {}, '添加书'));
    const adding = kitButton(label, () => this.offer(adding), {
      kind: 'primary',
      'aria-label': '添加书',
      'aria-haspopup': 'menu',
    });
    this.desk.append(
      el(
        'header',
        { class: 'pc-appbar top' },
        el(
          'div',
          { class: 'pc-appbar-inner' },
          brand,
          el('div', { class: 'find' }, textField(this.field, { icon: 'search' })),
          el(
            'div',
            { class: 'pc-appbar-end' },
            adding,
            kitButton(sign('sliders'), () => this.go('settings'), { kind: 'quiet', 'aria-label': '设置' }),
          ),
        ),
      ),
      this.notice,
      this.main,
      this.file,
    );
    this.root.replaceChildren(this.desk, this.opening, toastRegion());
    mountAppSwitcher(brand, { current: 'books' });
    this.main.append(el('p', { class: 'quiet', role: 'status' }, '正在打开书架…'));
    this.listen();
    try {
      await this.look();
    } catch (error) {
      this.main.replaceChildren(
        emptyState(
          '书架打不开',
          errorMessage(error),
          kitButton('再试一次', () => location.reload()),
        ),
      );
      return;
    }
    void this.library.loadDays().catch(fail);
    void this.outbox.flush();
    this.route();
  }

  /** Reads the shelf, and renews the login when only that stands in the way. */
  private async look(): Promise<void> {
    const { library } = this;
    try {
      await library.load();
    } finally {
      if (network.state === 'login' && this.wanted === '') network.login();
    }
    if (network.state !== 'here') return;
    void library.kept.tidy(new Map(library.shelved.map((book) => [idOf(book), book.revision]))).catch(() => undefined);
  }

  /** A newer version of the page waits: it takes over while nobody looks and nothing would be lost. */
  renew(apply: () => void): void {
    this.renewal = apply;
    this.settle();
  }

  private settle(): void {
    if (document.visibilityState === 'visible' || this.bringing > 0) return;
    const { activeElement } = document;
    if (activeElement instanceof HTMLInputElement || activeElement instanceof HTMLTextAreaElement) return;
    this.renewal?.();
  }

  private listen(): void {
    let timer: ReturnType<typeof setTimeout> | undefined;
    this.field.addEventListener('input', (event) => {
      clearTimeout(timer);
      if (event instanceof InputEvent && event.isComposing) return;
      timer = setTimeout(() => this.typed(), SEARCH_WAIT);
    });
    this.field.addEventListener('compositionend', () => {
      timer = setTimeout(() => this.typed(), SEARCH_WAIT);
    });
    this.field.addEventListener('keydown', (event) => {
      if (event.key === 'Enter' && !typing(event)) this.typed();
    });
    this.file.addEventListener('change', () => {
      this.add([...(this.file.files ?? [])]);
      this.file.value = '';
    });
    addEventListener('hashchange', () => this.route());
    addEventListener('online', () => {
      void this.outbox.flush();
      void this.look().catch(() => undefined);
    });
    document.addEventListener('visibilitychange', () => {
      // Coming back, another device may have moved on. (What the reader hands over on leaving goes out by itself.)
      void this.outbox.flush();
      this.settle();
      if (document.visibilityState === 'visible' && this.wanted === '') void this.look().catch(() => undefined);
    });
    addEventListener('dragover', (event) => {
      if (event.dataTransfer?.types.includes('Files') !== true) return;
      event.preventDefault();
      this.root.dataset['drop'] = '';
    });
    addEventListener('dragleave', (event) => {
      if (event.relatedTarget === null) delete this.root.dataset['drop'];
    });
    addEventListener('drop', (event) => {
      delete this.root.dataset['drop'];
      const files = [...(event.dataTransfer?.files ?? [])];
      if (files.length === 0) return;
      event.preventDefault();
      this.add(files);
    });
  }

  private go(at: string): void {
    if (hash() === at) this.route();
    else location.hash = at;
  }

  /** Shows another page in place of one that did not open: a step back does not meet it again. */
  private instead(at: string): void {
    history.replaceState(null, '', `#${at}`);
    this.route();
  }

  private typed(): void {
    const words = this.field.value.trim();
    const searching = pageOf(hash()) === 'search';
    if (words === '') {
      if (searching) this.go('');
    } else if (searching) {
      // One step back leaves the search, however many times its words changed.
      this.instead(searchFor(words));
    } else this.go(searchFor(words));
  }

  /** Opens what a search result leads to. */
  private follow(found: Found): void {
    this.lead = found;
    this.go(`book/${found.book}`);
  }

  private route(): void {
    const id = BOOK.exec(hash())?.[1] ?? '';
    if (id !== '') {
      if (id !== this.wanted) void this.read(id);
      return;
    }
    this.leave();
    this.from = hash();
    const page = pageOf(hash());
    this.shelf.enter(FOLDER.exec(hash())?.[1] ?? null);
    if (page === 'search') {
      const words = wordsIn(hash());
      if (this.field.value.trim() !== words) this.field.value = words;
      void this.search.search(words);
    } else {
      this.field.value = '';
      this.search.clear();
    }
    if (page === 'settings') void this.settings.load();
    this.draw();
    scrollTo(0, 0);
  }

  private draw(): void {
    if (this.wanted !== '') return;
    this.drawNotice();
    const page = pageOf(hash());
    if (page === 'shelf') this.shelf.draw();
    if (page === 'settings') this.settings.draw();
    const { root } = { shelf: this.shelf, search: this.search, settings: this.settings }[page];
    if (this.main.firstElementChild !== root || this.main.childElementCount !== 1) this.main.replaceChildren(root);
  }

  private drawNotice(): void {
    const { state } = network;
    this.notice.hidden = state === 'here';
    if (this.notice.dataset['state'] === state) return;
    this.notice.dataset['state'] = state;
    const again = state === 'login' ? kitButton('重新登录', () => network.login(true), { size: 's' }) : '';
    this.notice.replaceChildren(AWAY[state], again);
  }

  /** The book's text; without the service, the one on this device, also when the shelf knows a newer one. */
  private async textOf(id: string, revision: number): Promise<Text> {
    try {
      return await openText(id, revision);
    } catch (error) {
      const here = this.library.kept.find(id);
      if (here === undefined || here.revision === revision) throw error;
      return openText(id, here.revision);
    }
  }

  private async read(id: string): Promise<void> {
    this.close();
    this.wanted = id;
    const book = this.library.books.get(id);
    const lead = this.lead?.book === id ? this.lead : null;
    this.lead = null;
    if (book === undefined || !readable(book)) {
      toast(book === undefined ? '书架上没有这本书' : '这本书还没有转好', { tone: 'info' });
      this.instead(this.from);
      return;
    }
    const host = el('div', { class: 'open-book' });
    this.root.append(host);
    this.soon = setTimeout(() => (this.opening.textContent = `正在打开《${book.title}》…`), OPENING_WAIT);
    try {
      const text = await this.textOf(id, book.revision);
      const opening = { text, spot: lead?.spot ?? null, last: lastPlace(book) };
      const open = await openBook(host, opening, this.outbox, () => this.go(this.from));
      if (this.wanted !== id) {
        open.close();
        return;
      }
      this.opened();
      this.book = open;
      this.desk.hidden = true;
      document.title = book.title;
      if (lead?.all === true) open.search(lead.words);
      else if (lead?.spot != null) open.flash(lead.spot.block, lead.words);
      this.greet();
      // From now on it opens without a network.
      if (!thrifty() && text.revision === book.revision) void this.library.kept.keep(book).catch(() => undefined);
    } catch (error) {
      host.remove();
      // A book that was converted again has new files under a new number.
      await this.library.load().catch(() => undefined);
      if (this.wanted === id) {
        if (network.state === 'here') fail(error);
        else toast('现在连不上书架，这本书也没有存在这台设备上', { tone: 'danger' });
        this.instead(this.from);
      }
    }
  }

  /** Nothing is being opened any more. */
  private opened(): void {
    clearTimeout(this.soon);
    this.opening.textContent = '';
  }

  /** The first book on a device says once how pages turn. */
  private greet(): void {
    if (kept<boolean>('greeted') === true) return;
    keep('greeted', true);
    toast('点左右两边翻页，点中间出菜单');
  }

  private close(): void {
    this.opened();
    this.book?.close();
    this.book = null;
    this.desk.hidden = false;
    for (const host of this.root.querySelectorAll('.open-book')) host.remove();
  }

  private leave(): void {
    if (this.wanted === '') return;
    this.close();
    this.wanted = '';
    document.title = '书架';
    forgetFiles();
    const fresh = async (): Promise<void> => {
      await this.outbox.flush();
      await this.look();
      await this.library.loadDays();
    };
    void fresh().catch(() => undefined);
  }

  private offer(anchor: HTMLElement): void {
    addMenu(this.library, anchor, () => this.file.click());
  }

  /** Takes files to the shelf, one after the other. */
  private add(files: readonly File[]): void {
    const books = files.filter(isPdf);
    if (books.length < files.length) toast('只收 PDF，别的文件没有加进来', { tone: 'info' });
    if (books.length > 0 && hash() !== '') this.go('');
    for (const file of books) this.uploads = this.uploads.then(() => this.bring(file));
  }

  private async bring(file: File): Promise<void> {
    const { library } = this;
    this.bringing++;
    let id = '';
    try {
      const tell = (book: Book, share: number): void => {
        if (id === '') {
          id = idOf(book);
          library.bringing.set(id, true);
          void library.load().catch(() => undefined);
        }
        library.put({ ...(library.books.get(id) ?? book), progressPercent: Math.round(share * 100) });
      };
      const book = await upload(file, tell);
      library.bringing.delete(id);
      await library.load();
      if (id === '') toast(`《${book.title}》已经在书架上了`, { tone: 'info' });
    } catch (error) {
      if (library.bringing.has(id)) library.bringing.set(id, false);
      this.draw();
      fail(error);
    } finally {
      this.bringing--;
    }
  }
}
