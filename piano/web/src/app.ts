/**
 * 练琴: the shelf under the bar every app has, and an open piece in place of all of it. The address after `#` names
 * the piece that is open. Everything is read from this device; what the server knows comes behind it.
 */
import { openDetail } from '@ziyixi/ui-charts';
import { el, kitButton, toast, toastRegion } from '@ziyixi/ui-dom';
import { mountAppSwitcher } from '@ziyixi/ui-shell';
import { api, signedOut } from './api.ts';
import { stayAwake } from './awake.ts';
import { DiskError } from './disk.ts';
import { sign } from './icons.ts';
import { fits, parcels, READING, readScore, sourceOf, takeIn, type Parcel } from './intake.ts';
import { offline } from './offline.ts';
import { PaperError } from './paper/pdf.ts';
import type { Piece } from './piece.ts';
import { Reader } from './reader/reader.ts';
import { ShelfPage } from './shelf/page.ts';
import { Status } from './shelf/status.ts';
import { Store, type By } from './store.ts';
import { Sync } from './sync/sync.ts';

const whyOf = (error: unknown): string =>
  error instanceof PaperError || error instanceof DiskError ? error.message : '没有成功，再试一次。';
const fail = (error: unknown): void => toast(whyOf(error), { tone: 'danger' });

/** A file that did not come onto the shelf. */
interface Refused {
  readonly title: string;
  readonly why: string;
}

/** Says what was refused, all at once: of several messages after each other only the last would be read. */
function tellRefused(refused: readonly Refused[]): void {
  const [first, second] = refused;
  if (first === undefined) return;
  if (second === undefined) toast(`“${first.title}”没放进来：${first.why}`, { tone: 'danger' });
  else
    openDetail(
      `${String(refused.length)} 份没放进来`,
      el(
        'ul',
        { class: 'bin' },
        ...refused.map(({ title, why }) =>
          el('li', {}, el('span', { class: 'bin-name' }, title), el('span', { class: 'hint' }, why)),
        ),
      ),
    );
}

export class App {
  private readonly root: HTMLElement;
  private readonly store = new Store();
  private readonly sync = new Sync(this.store, {
    api,
    signedOut,
    reading: READING,
    read: ({ kind }, files, known, onPage) => readScore(kind, files, known, onPage),
  });
  private readonly status = new Status(this.store, this.sync);
  private readonly shelf = new ShelfPage(
    this.store,
    this.sync,
    (id) => this.ask(id),
    () => this.file.click(),
  );
  private readonly desk = el('div', { class: 'desk' });
  private readonly stand = el('div', { class: 'stand' });
  private readonly busy = el('div', { class: 'busy', role: 'status', hidden: true });
  private readonly file = el('input', {
    type: 'file',
    accept: 'application/pdf,.pdf,image/*',
    multiple: true,
    hidden: true,
    'aria-label': '选乐谱文件',
  });
  private reader: { readonly id: string; readonly view: Reader } | null = null;
  /** The piece the address asks for, also while it still loads. */
  private wanted = '';
  private drawing = false;

  constructor(root: HTMLElement) {
    this.root = root;
    this.store.onChange = (piece, by) => this.changed(piece, by);
    this.sync.onChange = () => this.draw();
    this.store.onFailing = () => {
      // What this device cannot keep is safe once the server has it.
      void this.sync.run();
      this.draw();
    };
  }

  async start(): Promise<void> {
    const brand = el('span', { class: 'pc-switcher' });
    const add = kitButton(
      el('span', { class: 'with-sign' }, sign('add'), el('span', {}, '添加乐谱')),
      () => this.file.click(),
      { kind: 'primary', 'aria-label': '添加乐谱' },
    );
    this.desk.append(
      el(
        'header',
        { class: 'pc-appbar top' },
        el('div', { class: 'pc-appbar-inner' }, brand, el('div', { class: 'pc-appbar-end' }, this.status.root, add)),
      ),
      el('main', {}, this.shelf.root),
      this.file,
    );
    this.stand.hidden = true;
    this.root.replaceChildren(this.desk, this.stand, this.busy, toastRegion());
    mountAppSwitcher(brand, { current: 'piano' });
    this.listen();
    await this.store.load();
    this.shelf.draw();
    this.sync.start();
    const shell = offline({ onUpdate: () => this.offerUpdate(() => shell.apply()) });
    await this.follow();
  }

  /** Another window goes on with the shelf: this one keeps nothing more. */
  stop(): void {
    this.store.close();
    this.sync.stop();
    this.reader?.view.close();
  }

  private listen(): void {
    this.file.addEventListener('change', () => {
      const chosen = [...(this.file.files ?? [])];
      this.file.value = '';
      void this.bring(chosen);
    });
    addEventListener('dragover', (event) => {
      if (event.dataTransfer?.types.includes('Files') === true) event.preventDefault();
    });
    addEventListener('drop', (event) => {
      const files = [...(event.dataTransfer?.files ?? [])];
      if (files.length === 0) return;
      event.preventDefault();
      void this.bring(files);
    });
    addEventListener('hashchange', () => void this.follow());
  }

  /** Goes over to a newer version when nobody looks and nothing is open: the page loads again for it. */
  private offerUpdate(apply: () => void): void {
    const away = (): void => {
      if (document.visibilityState !== 'hidden' || this.reader !== null || !this.busy.hidden) return;
      document.removeEventListener('visibilitychange', away);
      apply();
    };
    document.addEventListener('visibilitychange', away);
  }

  private changed(piece: Piece, by: By): void {
    if (by === 'owner') this.sync.soon();
    else if (this.reader?.id === piece.id) this.reader.view.heard(piece);
    this.draw();
  }

  /** Draws the shelf again, once for everything that changed in this turn of the page. */
  private draw(): void {
    if (this.drawing) return;
    this.drawing = true;
    queueMicrotask(() => {
      this.drawing = false;
      this.status.draw();
      if (this.reader === null) {
        this.shelf.draw();
        // A book takes minutes to read, and an iPad that falls asleep stops at that.
        stayAwake(this.sync.progress !== null);
      }
      this.openWanted();
    });
  }

  /** Puts what the owner chose on the shelf. */
  private async bring(chosen: readonly File[]): Promise<void> {
    const strange = chosen.filter((file) => !fits(file));
    try {
      const why = '这里只收 PDF 和图片，先导出成 PDF。';
      await this.take(
        parcels(chosen),
        strange.map(({ name }) => ({ title: name, why })),
      );
    } catch (error) {
      fail(error);
    }
  }

  /** Each score stands on the shelf at once and is read there; a single one opens when it is ready. */
  private async take(all: readonly Parcel[], strange: readonly Refused[]): Promise<void> {
    const taken: Piece[] = [];
    const refused = [...strange];
    for (const parcel of all) {
      this.say(`正在放进来：${parcel.title}`);
      try {
        // Read here and not with all the others: one that is gone from its cloud folder keeps nobody else away.
        const files = await Promise.all(parcel.files.map((file) => file.arrayBuffer()));
        const piece = await takeIn(parcel, files);
        await this.store.add(piece, files);
        taken.push(piece);
      } catch (error) {
        refused.push({ title: parcel.title, why: whyOf(error) });
      }
    }
    this.say('');
    const [first] = taken;
    // Never over the piece that is open: somebody plays it.
    if (first !== undefined && this.reader !== null) toast(`“${first.title}”放好了，在谱架上。`, { tone: 'info' });
    else if (first !== undefined && taken.length === 1 && refused.length === 0) this.sync.ask(first.id);
    else {
      // Nothing opens behind the list of what was refused.
      if (refused.length > 1) this.sync.wanted = '';
      void this.sync.fill();
    }
    tellRefused(refused);
  }

  private say(words: string): void {
    this.busy.textContent = words;
    // Not over the score somebody plays from.
    this.busy.hidden = words === '' || this.reader !== null;
  }

  /** Opens a piece, or the shelf when `id` is empty. */
  private go(id: string): void {
    const address = `#${id}`;
    if (id !== '' && location.hash === address) void this.follow();
    // An app on the home screen goes back when a finger comes in from the edge, as it does to turn back a page: there is
    // nothing to go back to then.
    else if (matchMedia('(display-mode: standalone)').matches) location.replace(address);
    else location.hash = id;
  }

  /** The owner wants to open a piece; one that is not ready here goes before all others and opens then. */
  private ask(id: string): void {
    const piece = this.store.piece(id);
    if (piece !== undefined && this.sync.ready(piece)) {
      this.go(id);
      return;
    }
    if (!navigator.onLine && !this.store.hasFiles(id))
      toast('这份谱还没放到这台设备上，连上网再打开。', { tone: 'info' });
    this.sync.ask(id);
    this.draw();
  }

  private openWanted(): void {
    const { wanted } = this.sync;
    const piece = this.store.piece(wanted);
    if (piece === undefined || !this.sync.ready(piece) || this.reader !== null) return;
    this.sync.wanted = '';
    this.go(wanted);
  }

  private async follow(): Promise<void> {
    const id = location.hash.slice(1);
    this.wanted = id;
    const piece = this.store.piece(id);
    if (piece === undefined || piece.gone !== null || !this.sync.ready(piece)) {
      this.close();
      // One that another device has may still come.
      if (id !== '' && (piece === undefined || piece.gone === null)) this.ask(id);
      return;
    }
    try {
      const source = await sourceOf(piece.kind, (await this.store.files(id)) ?? []);
      // Another piece was asked for while this one was loading.
      if (this.wanted !== id) source.close();
      else this.open(this.store.piece(id) ?? piece, source);
    } catch (error) {
      fail(error);
      this.go('');
    }
  }

  private open(piece: Piece, source: Awaited<ReturnType<typeof sourceOf>>): void {
    this.reader?.view.close();
    this.sync.hold(true);
    this.sync.wanted = '';
    this.shelf.leave();
    const view = new Reader(piece, source, {
      change: (how) => this.store.change(piece.id, how) ?? piece,
      close: () => this.go(''),
      tellOnce: () => this.store.tellOnce(),
      pencil: () => this.store.pencil,
      wrote: () => this.store.wrote(),
    });
    this.reader = { id: piece.id, view };
    this.desk.hidden = true;
    this.stand.hidden = false;
    this.stand.replaceChildren(view.root);
    document.title = piece.title;
    view.start();
  }

  private close(): void {
    if (this.reader === null) return;
    const { view } = this.reader;
    this.reader = null;
    view.close();
    this.stand.replaceChildren();
    this.stand.hidden = true;
    this.desk.hidden = false;
    document.title = '练琴';
    this.sync.hold(false);
    void this.sync.run();
    this.draw();
  }
}
