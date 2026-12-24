/**
 * The open book: one chapter at a time on a sheet, turned page by page. It knows where the reader is, takes them
 * elsewhere, and keeps what was read; what lies around the page (marks, panels, the original) listens to it.
 */
import { toast } from '@ziyixi/ui-dom';
import { wait } from '../again.ts';
import { deviceKind, deviceName, setting } from '../device.ts';
import type { Reading } from '../reading.ts';
import {
  chapterAt,
  chapterOfBlock,
  chapterOfPage,
  chapterRows,
  clamp,
  pageAt,
  pageWords,
  percent,
  printed,
  share,
  type Span,
  type Text,
} from '../text.ts';
import type { Frame } from './frame.ts';
import { geometry, type Geometry } from './geometry.ts';
import { blockIn, pageFor, pageStart, spotIn, spotNear, spotOn, type Leaf, type Spot } from './position.ts';
import { lay, sheetOf } from './sheet.ts';

const TURN = 'transform 230ms cubic-bezier(.22,.7,.25,1)';
const TURN_MS = 240;
/** A page open this long counts as read. */
const READ_MS = 1300;
/** A page nobody turns counts for no longer than this. */
const STILL_MS = 180_000;
/** Letters by which a place may miss the one it was kept as, before it is found by its letter instead. */
const DRIFT = 3000;
/** Letters another device must be ahead before it is worth saying. */
const FAR = 400;

/** Where to go in a chapter: a spot, a page of the file, a letter of the book and the page it was said to be on, or an end. */
type Aim = Spot | number | { readonly near: number; readonly said: number } | 'start' | 'end';

const calm = (): boolean => matchMedia('(prefers-reduced-motion: reduce)').matches;

export class Reader {
  readonly text: Text;
  readonly frame: Frame;
  readonly reading: Reading;
  leaf: Leaf | null = null;
  page = 0;
  spot: Spot | null = null;
  geo: Geometry;
  /** Where the words searched for are, for the strip. */
  hits: readonly number[] = [];
  /** Ends every listener of this reader. */
  readonly closed: AbortSignal;
  private readonly closing = new AbortController();
  private readonly watchers: (() => void)[] = [];
  private entering = 0;
  private way: Spot | null = null;
  /** Page turns the way back stays for. */
  private wayTurns = 0;
  /** Since when the page is open, in ms; 0 while nobody sees one. */
  private opened = 0;
  private readTimer: ReturnType<typeof setTimeout> | undefined;
  private fresh: Span[] = [];

  constructor(text: Text, frame: Frame, reading: Reading) {
    this.text = text;
    this.frame = frame;
    this.reading = reading;
    this.closed = this.closing.signal;
    this.geo = geometry(frame.stage, text.lang, setting());
    const { signal } = this.closing;
    frame.way.addEventListener('click', () => this.goBack(), { signal });
    document.addEventListener('visibilitychange', () => this.seen(), { signal });
    const observer = new ResizeObserver(() => this.relaySoon());
    observer.observe(frame.stage);
    signal.addEventListener('abort', () => observer.disconnect());
  }

  /** Runs `watcher` whenever another page is shown. */
  watch(watcher: () => void): void {
    this.watchers.push(watcher);
  }

  close(): void {
    this.leavePage();
    clearTimeout(this.readTimer);
    this.entering++;
    this.closing.abort();
  }

  // ---- showing ----------------------------------------------------------------------------------------------------

  private shift(leaf: Leaf, page: number, pull = 0): void {
    const gone = -page * this.geo.step;
    leaf.sheet.style.transform = this.geo.upright
      ? `translate3d(0,${String(gone)}px,0)`
      : `translate3d(${String(gone + pull)}px,0,0)`;
  }

  /** Moves the open page with the finger that pulls it. */
  pull(by: number): void {
    if (this.leaf === null || this.geo.upright) return;
    this.leaf.sheet.style.transition = 'none';
    this.shift(this.leaf, this.page, by);
  }

  /** Shows a page of the open sheet; `at` is the reader's place on it when that is known, and stays it. */
  show(page: number, turning = true, at: Spot | null = null): void {
    const { leaf } = this;
    if (leaf === null) return;
    this.leavePage();
    this.page = clamp(page, 0, leaf.pages - 1);
    const moves = turning && !calm();
    leaf.sheet.style.transition = moves && !this.geo.upright ? TURN : 'none';
    this.shift(leaf, this.page);
    if (moves && this.geo.upright) leaf.sheet.animate([{ opacity: 0.2 }, { opacity: 1 }], 200);
    const first = spotOn(this.text, leaf, this.page, this.geo);
    this.spot = at ?? first;
    this.openPage(first);
    this.label();
    for (const watcher of this.watchers) watcher();
  }

  private async enter(chapter: number, aim: Aim, way: -1 | 0 | 1 = 0): Promise<void> {
    const mine = ++this.entering;
    let leaf: Leaf;
    try {
      leaf = await sheetOf(this.text, chapter);
    } catch {
      toast('这一章没有打开，检查一下网络再翻', { tone: 'danger' });
      // A finger may have pulled the open page aside.
      if (mine === this.entering) this.show(this.page, true, this.spot);
      return;
    }
    if (mine !== this.entering) return;
    const old = this.leaf;
    const oldPage = this.page;
    this.leavePage();
    this.geo = geometry(this.frame.stage, this.text.lang, setting());
    this.leaf = leaf;
    this.frame.leaves.append(leaf.sheet);
    lay(leaf, this.text.lang, setting(), this.geo);
    const { page, spot } = this.find(leaf, aim);
    if (old !== null && way !== 0 && !calm() && !this.geo.upright) {
      // The new sheet comes in from the side while the old one leaves.
      leaf.sheet.style.transition = 'none';
      this.shift(leaf, page, way * this.geo.w);
      leaf.sheet.getBoundingClientRect();
      old.sheet.style.transition = TURN;
      this.shift(old, oldPage, -way * this.geo.w);
      void wait(TURN_MS).then(() => old.sheet.remove());
      this.show(page);
    } else {
      old?.sheet.remove();
      this.show(page, false, spot);
    }
    // The next chapter is there before its first page is asked for.
    void chapterRows(this.text, chapter + 1).catch(() => undefined);
  }

  /** The page an aim is on, and the aim itself when it is a place whose letter is known. */
  private find(leaf: Leaf, aim: Aim): { readonly page: number; readonly spot: Spot | null } {
    if (aim === 'start') return { page: 0, spot: null };
    if (aim === 'end') return { page: leaf.pages - 1, spot: null };
    if (typeof aim === 'number') {
      const spot = pageStart(this.text, leaf, aim);
      return { page: (spot && pageFor(leaf, spot, this.geo)) ?? leaf.pages - 1, spot };
    }
    const chapter = this.text.chapters[leaf.chapter];
    if (chapter === undefined) return { page: 0, spot: null };
    if ('near' in aim) {
      const near = spotNear(this.text, leaf, aim.near);
      // Which page a letter is on was reckoned from the headings around it: the page that was said is the one to open.
      const spot = near?.page === aim.said ? near : (pageStart(this.text, leaf, aim.said) ?? near);
      const there = spot && pageFor(leaf, spot, this.geo);
      if (there !== null) return { page: there, spot };
      const part = share(aim.near - chapter.s, Math.max(1, chapter.n));
      return { page: Math.floor(part * 0.9999 * leaf.pages), spot: null };
    }
    const page = pageFor(leaf, aim, this.geo);
    if (page !== null) {
      if (aim.letter === 0) {
        const block = blockIn(leaf.text, aim.block);
        return { page, spot: block && spotIn(this.text, leaf, block, aim.offset) };
      }
      const there = spotOn(this.text, leaf, page, this.geo);
      if (Math.abs(there.letter - aim.letter) < DRIFT) return { page, spot: aim };
    }
    // The book was converted again since: its blocks have other names, its letters are about where they were.
    const part = aim.letter === 0 ? 0 : share(aim.letter - chapter.s, Math.max(1, chapter.n));
    return { page: clamp(Math.floor(part * leaf.pages), 0, leaf.pages - 1), spot: null };
  }

  /** The chapter a spot is in; its own number may be that of an earlier conversion, which had other chapters. */
  private chapterOf({ chapter, block, letter }: Spot): number {
    return block !== '' && chapterOfBlock(this.text, block) === chapter ? chapter : chapterAt(this.text, letter);
  }

  /** Sets the sheet again: other letters, another window. The spot stays. */
  relay(): void {
    const { leaf, spot } = this;
    if (leaf === null || spot === null) return;
    this.geo = geometry(this.frame.stage, this.text.lang, setting());
    lay(leaf, this.text.lang, setting(), this.geo);
    this.show(pageFor(leaf, spot, this.geo) ?? this.find(leaf, spot).page, false, spot);
  }

  private relayTimer: ReturnType<typeof setTimeout> | undefined;
  private relaySoon(): void {
    clearTimeout(this.relayTimer);
    this.relayTimer = setTimeout(() => {
      const { clientWidth, clientHeight } = this.frame.stage;
      if (!this.closed.aborted && (clientWidth !== this.geo.w || clientHeight !== this.geo.h)) this.relay();
    }, 120);
  }

  /** The words around the page: the book, the chapter, how far. */
  private label(): void {
    const { frame, text, leaf, spot } = this;
    if (leaf === null || spot === null) return;
    const title = text.chapters[leaf.chapter]?.t ?? '';
    const part = percent(share(spot.letter, text.n));
    const last = this.atEnd;
    const where = pageWords(text, spot.page);
    frame.title.textContent = text.title;
    frame.chapter.textContent = title;
    frame.runningTitle.textContent = title;
    frame.progress.textContent = last ? '读完' : part;
    frame.quick.jump.textContent = where;
    frame.quick.jump.setAttribute('aria-label', `${where}，换一页`);
    frame.chapterCount.textContent = `本章第 ${String(this.page + 1)} 页，共 ${String(leaf.pages)} 页`;
    frame.bookCount.textContent = last ? '全书读完' : `全书 ${part}`;
  }

  private get atEnd(): boolean {
    const { leaf } = this;
    return leaf !== null && leaf.chapter === this.text.chapters.length - 1 && this.page === leaf.pages - 1;
  }

  // ---- what was read ----------------------------------------------------------------------------------------------

  /** The page is seen from now on; `first` is what it begins with. */
  private openPage(first: Spot): void {
    this.opened = Date.now();
    this.fresh = [];
    clearTimeout(this.readTimer);
    this.readTimer = setTimeout(() => {
      const { leaf } = this;
      if (leaf === null) return;
      const chapter = this.text.chapters[leaf.chapter];
      const next = this.page + 1 < leaf.pages ? spotOn(this.text, leaf, this.page + 1, this.geo).letter : undefined;
      const to = next ?? (chapter === undefined ? first.letter : chapter.s + chapter.n);
      this.fresh = [[first.letter, Math.max(to, first.letter + 1)]];
      // The place is known soon after the turn, not only at the next one.
      this.report(0);
    }, READ_MS);
  }

  /**
   * Hands over the reader's place and how long the page was open. The place is the one the page was opened at, not the
   * page's first words: on another screen those lie before it, and opening a book there would move the reader back.
   */
  private report(seconds: number): void {
    const { spot } = this;
    if (spot === null || this.opened === 0) return;
    const { block, offset, chapter, page, letter } = spot;
    const place = { block, offset, chapter, page, letter, finished: this.atEnd, device: deviceName(), at: Date.now() };
    if (block !== '') this.reading.turned(place, this.fresh, seconds);
    this.fresh = [];
  }

  /** The open page is left: turned, closed or hidden. */
  private leavePage(): void {
    clearTimeout(this.readTimer);
    const open = Date.now() - this.opened;
    if (open >= READ_MS) this.report(Math.min(open, STILL_MS) / 1000);
    this.opened = 0;
  }

  private seen(): void {
    if (document.visibilityState === 'hidden') this.leavePage();
    else if (this.leaf !== null && this.opened === 0) this.openPage(spotOn(this.text, this.leaf, this.page, this.geo));
  }

  // ---- going somewhere --------------------------------------------------------------------------------------------

  /** One page on (1) or back (-1), into the next chapter when this one ends. */
  turn(by: -1 | 1): void {
    const { leaf } = this;
    if (leaf === null) return;
    getSelection()?.removeAllRanges();
    if (--this.wayTurns === 0) this.offer(null);
    const page = this.page + by;
    if (page >= 0 && page < leaf.pages) {
      this.show(page);
      return;
    }
    const chapter = leaf.chapter + by;
    if (this.text.chapters[chapter] === undefined) {
      this.show(this.page);
      toast(by > 0 ? '已经是最后一页' : '已经是第一页', { tone: 'info' });
    } else void this.enter(chapter, by > 0 ? 'start' : 'end', by);
  }

  /** Whether there is a page on that side. */
  canTurn(by: -1 | 1): boolean {
    const { leaf } = this;
    if (leaf === null) return false;
    const page = this.page + by;
    return (page >= 0 && page < leaf.pages) || this.text.chapters[leaf.chapter + by] !== undefined;
  }

  async open(spot: Spot): Promise<void> {
    await this.enter(this.chapterOf(spot), spot);
  }

  private async go(chapter: number, aim: Aim, remember = true): Promise<void> {
    if (remember && this.spot !== null) this.offer(this.spot);
    if (this.leaf?.chapter !== chapter) return this.enter(chapter, aim);
    // A chapter still on its way was asked for before this.
    this.entering++;
    const found = this.find(this.leaf, aim);
    this.show(found.page, false, found.spot);
  }

  goTo(spot: Spot, remember = true): Promise<void> {
    return this.go(this.chapterOf(spot), spot, remember);
  }

  goBlock(block: string): Promise<void> {
    return this.goTo({ chapter: chapterOfBlock(this.text, block), block, offset: 0, page: 0, letter: 0 });
  }

  /** To a letter of the book, as the strip names it. */
  goLetter(letter: number): Promise<void> {
    return this.go(chapterAt(this.text, letter), { near: letter, said: pageAt(this.text, letter) });
  }

  /** To where a page of the file begins. */
  goPage(page: number): Promise<void> {
    return this.go(chapterOfPage(this.text, page), page);
  }

  // ---- the way back -----------------------------------------------------------------------------------------------

  private offer(spot: Spot | null, label = ''): void {
    this.way = spot;
    this.wayTurns = 4;
    const number = spot === null ? null : printed(this.text, spot.page);
    this.frame.way.textContent = label || (number === null ? '回到刚才' : `回到第 ${String(number)} 页`);
    this.frame.way.hidden = spot === null;
  }

  private goBack(): void {
    const { way } = this;
    this.offer(null);
    if (way !== null) void this.goTo(way, false);
  }

  /** Another device read on: its place is offered, the page never jumps by itself. */
  offerElsewhere(): void {
    const place = this.reading.elsewhere();
    if (place === null || this.spot === null || Math.abs(place.letter - this.spot.letter) < FAR) return;
    const number = printed(this.text, place.page);
    const where = number === null ? '' : `第 ${String(number)} 页`;
    this.offer(place, `${deviceKind(place.device)} 上读到${where || '了别处'}，去那里`);
    this.wayTurns = 8;
  }
}
