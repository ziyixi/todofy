/** An open piece: the score over the whole screen, the buttons when they are called, and practising a passage. */
import { button, el, kitButton, toast } from '@ziyixi/ui-dom';
import { stayAwake } from '../awake.ts';
import { barNear, barsOf, spotOf } from '../anchor.ts';
import {
  dayOf,
  newId,
  practiceOf,
  practised,
  WORTH,
  type Colour,
  type Hands,
  type Passage,
  type Piece,
} from '../piece.ts';
import { numberOf, movementOf, scoreOf, type Score } from '../score.ts';
import type { Source } from '../paper/source.ts';
import { choice, closePanel, panelAt, retool, setting, stepper, tool } from './bars.ts';
import { Metronome, tapped } from './beat.ts';
import { listen } from './hands.ts';
import { pieceMap } from './map.ts';
import { leftOut, named, placeOf } from './names.ts';
import { hasUpbeat, repeating, walkOrder } from './order.ts';
import { Pen, type Tool } from './pen.ts';
import { Stage } from './stage.ts';
import { Strips } from './strips.ts';
import { Whole } from './whole.ts';

export interface ReaderEvents {
  /** Changes the piece as it is kept now, and answers it: another device may have changed it since. */
  readonly change: (how: (piece: Piece) => Piece) => Piece;
  readonly close: () => void;
  /** True only the first time it is asked on this device. */
  readonly tellOnce: () => boolean;
  /** Whether a pencil ever touched a score on this device, and that one does now. */
  readonly pencil: () => boolean;
  readonly wrote: () => void;
}

/** A passage and the bars it covers. */
interface Stretch {
  readonly passage: Passage;
  readonly from: number;
  readonly to: number;
}

/** What is practised, from one turn to the next. */
interface Practice {
  /** The bars on the half that is being played. */
  readonly half: readonly number[];
  /** All that is played without a turn (Stage.still). */
  readonly still: readonly number[] | null;
}

/**
 * Time without a turn counts as practising for at most this many seconds: then nobody is there any more. What needs no
 * turn is played over and over, so nothing but the beat shows that somebody still is.
 */
const LONGEST = { half: 240, still: 1800 };
/** While the beat runs in a passage, its time is counted at a bar once this much has gathered, in milliseconds. */
const GATHERED = 30_000;
/** A passage whose page would be narrower than this share of the screen is hard to read from the stool. */
const SMALL = 0.7;
/** How long the buttons of the beat stay before they make room, and what is said once, in milliseconds. */
const LINGER = 4000;
const SAID = 7000;
const SPEED = { least: 20, most: 208, step: 2 };
const PARTS: readonly (readonly [number, string])[] = [
  [1, '一行'],
  [2, '拆两行'],
  [3, '拆三行'],
];
const LADDER: readonly (readonly [number, string])[] = [
  [0, '不加快'],
  [2, '每 2 遍'],
  [4, '每 4 遍'],
  [8, '每 8 遍'],
];
const TOOLS: readonly (readonly [Tool, string])[] = [
  ['red', '红'],
  ['blue', '蓝'],
  ['grey', '灰'],
  ['rubber', '橡皮'],
];
const HANDS: readonly (readonly [Hands, string])[] = [
  ['both', '双手'],
  ['right', '右手'],
  ['left', '左手'],
];

type Mode = 'play' | 'choose' | 'passage';

/** Whether a moment was on another day: whoever played a piece to its end begins it again then. */
const isPast = (at: number): boolean => dayOf(at) !== dayOf(Date.now());

export class Reader {
  readonly root = el('div', { class: 'reader', tabindex: '-1' });
  private piece: Piece;
  private readonly score: Score;
  private readonly strips: Strips;
  private readonly stage: Stage;
  private readonly pen: Pen;
  private readonly events: ReaderEvents;
  private readonly beat: Metronome;
  private readonly foot = el('div', { class: 'foot' });
  private readonly line = el('div', { class: 'line', 'aria-hidden': 'true' }, el('span'));
  private readonly count = el('div', { class: 'count', 'aria-live': 'polite', hidden: true });
  private mode: Mode = 'play';
  private hands: Hands = 'both';
  /** The hands shown of the whole piece, while a passage may show others. */
  private wholeHands: Hands = 'both';
  private passage: Stretch | null = null;
  /** The first bar of the passage being chosen, and whether a tap settled it: a finger may also run over all of them. */
  private chosen: { readonly from: number; readonly settled: boolean } | null = null;
  /**
   * The bars that a walk through the piece still passes, the one being played first. They stay when the beat stops, to
   * go on there, until the owner goes elsewhere.
   */
  private coming: readonly number[] = [];
  /** The pages as they are in the file, while they lie over the score. */
  private whole: Whole | null = null;
  private colour: Colour = 'red';
  /** The owner put the pencil's buttons away: a line does not bring them back. */
  private quiet = false;
  /** Every how many rounds the speed goes up by how much; 0 leaves it. */
  private ladder = { rounds: 0, by: 4 };
  private since = performance.now();
  private seen: Practice = { half: [], still: null };
  /** What was practised since the piece was opened, until it is long enough to count; empty from then on. */
  private visit: { readonly bars: readonly number[]; readonly seconds: number; readonly at: number }[] = [];
  private counts = false;
  /** The speed as the buttons show it. */
  private speed: { readonly set: (bpm: number) => void } | null = null;
  private lingering = 0;
  private readonly taps: number[] = [];
  private readonly endings: (() => void)[] = [];

  constructor(piece: Piece, source: Source, events: ReaderEvents) {
    this.piece = piece;
    this.events = events;
    this.score = scoreOf(piece.pages);
    this.strips = new Strips(source, this.score);
    this.stage = new Stage(this.score, this.strips);
    this.pen = new Pen(this.stage, this.score, piece.strokes);
    this.beat = new Metronome({ bpm: piece.bpm, beats: piece.beats });
    const name = el('h1', { class: 'pc-visually-hidden' }, piece.title);
    this.root.append(name, this.stage.root, this.line, this.count, this.foot);
    this.stage.onTurn = () => this.turned();
    this.pen.onChange = (how, wrote) => {
      this.change((now) => ({ ...now, strokes: how(now.strokes) }));
      if (this.shown === 'pen' || (wrote && !this.quiet)) this.showPen();
    };
    // A pedal may say Space or Enter: a button that was clicked must not keep the focus and take it for a click.
    this.foot.addEventListener('click', ({ detail }) => {
      if (detail > 0) this.root.focus({ preventScroll: true });
    });
    this.foot.addEventListener('pointerdown', () => {
      if (this.beat.walking && this.shown === 'walk') this.linger();
    });
  }

  /** The piece was changed here, or by another device: what is on the screen of it follows. */
  heard(piece: Piece): void {
    this.piece = piece;
    this.pen.show(piece.strokes);
    const where = this.foot.querySelector('.where');
    if (where !== null) where.textContent = this.where();
    const { passage: open } = this;
    const known = piece.passages.find(({ id }) => id === open?.passage.id);
    if (open === null || known === undefined || known.rounds <= open.passage.rounds) return;
    // Another device played the same passage: the rounds go on from there.
    this.passage = { ...open, passage: { ...open.passage, rounds: known.rounds } };
    this.showRounds();
  }

  /** Called when it is on the page and has a size. */
  start(): void {
    const { root, stage } = this;
    const { place, parts } = this.piece;
    stage.lay(parts, null, place === null ? 0 : barNear(this.score, place), isPast(this.piece.opened));
    this.endings.push(
      listen(stage.root, {
        turn: (by) => this.turn(by),
        middle: () => this.toggleFoot(),
        hold: (x, y) => this.held(x, y),
        choose: (x, y, phase) => this.choosing(x, y, phase),
        pen: (event, phase) => {
          this.events.wrote();
          // The pencil is a finger too when bars are to be chosen.
          if (this.choosing(event.clientX, event.clientY, phase)) return;
          if (phase === 'down' && !this.quiet) this.makeRoom(event.clientY);
          // The last point is there already: given again it ends the line and adds nothing.
          this.pen.use(event, phase === 'cancel' ? 'up' : phase);
        },
        size: (by) => this.resizeRows(by),
      }),
    );
    const size = new ResizeObserver(() => {
      const { clientWidth, clientHeight } = stage.root;
      if (clientWidth !== width || clientHeight !== height) {
        // The bar a panel hangs on lies elsewhere then; a panel over a button goes with it.
        if (root.querySelector('.spot') !== null) closePanel();
        stage.resize();
        this.whole?.show();
      }
      width = clientWidth;
      height = clientHeight;
    });
    let width = stage.root.clientWidth;
    let height = stage.root.clientHeight;
    size.observe(stage.root);
    let away = Date.now();
    const left = (): void => {
      if (document.visibilityState !== 'hidden') {
        this.since = performance.now();
        // The iPad was locked with the piece open, and is taken up again on another day.
        if (isPast(away)) this.arrive();
        if (this.mode === 'play' && this.coming.length === 0 && isPast(away))
          stage.lay(this.piece.parts, null, stage.bar, true);
      } else {
        away = Date.now();
        this.settle();
        // Behind a locked screen the clicks would go on, and count rounds that nobody plays.
        if (this.beat.walking) this.halt();
      }
    };
    document.addEventListener('visibilitychange', left);
    this.endings.push(
      () => size.disconnect(),
      () => document.removeEventListener('visibilitychange', left),
    );
    stayAwake(true);
    this.showMain();
    root.focus({ preventScroll: true });
  }

  close(): void {
    this.beat.close();
    window.clearTimeout(this.lingering);
    this.settle();
    closePanel();
    stayAwake(false);
    for (const end of this.endings) end();
    this.strips.close();
  }

  private change(how: (piece: Piece) => Piece): void {
    this.heard(this.events.change(how));
  }

  private save(change: Partial<Piece>): void {
    this.change((piece) => ({ ...piece, ...change }));
  }

  // ---- What was practised -----------------------------------------------------------------------------------------

  /** Another visit begins: a look at a piece is not practice, so nothing counts before it is long enough. */
  private arrive(): void {
    this.visit = [];
    this.counts = false;
  }

  /** Counts the time since the last turn for the bars that were on the screen. */
  private settle(turned = false): void {
    const now = performance.now();
    const passed = (now - this.since) / 1000;
    this.since = now;
    const { half, still } = this.seen;
    // Whoever turns soon was on the half that is left now; without a turn, all that needs none was played.
    const bars = still === null || (turned && passed <= LONGEST.half) ? half : still;
    const seconds = Math.min(still === null ? LONGEST.half : LONGEST.still, passed);
    if (seconds < 2 || bars.length === 0) return;
    const at = Date.now();
    if (seconds >= WORTH) this.keep({ at });
    this.visit.push({ bars, seconds, at });
    this.counts ||= this.visit.reduce((sum, each) => sum + each.seconds, 0) >= WORTH;
    if (!this.counts) return;
    const visit = this.visit.splice(0);
    this.change((piece) => visit.reduce((now, each) => practised(now, each.bars, each.seconds, each.at), piece));
  }

  private turned(): void {
    this.settle(true);
    this.seen = { half: this.stage.bars, still: this.stage.still };
    if (this.mode === 'play') this.remember();
    this.keepClear();
    // Under a passage nothing turns but the iPad, and there they stay.
    if (this.shown === 'pen' && this.mode === 'play') this.hideFoot();
    const done = this.line.firstElementChild;
    if (done instanceof HTMLElement)
      done.style.width = `${String((100 * (this.stage.pane + 1)) / Math.max(1, this.stage.panes))}%`;
  }

  /** This is where the piece opens again. */
  private remember(): void {
    this.save({ place: spotOf(this.score, this.stage.bar), opened: Date.now() });
  }

  // ---- Turning ----------------------------------------------------------------------------------------------------

  private turn(by: 1 | -1): void {
    if (this.whole !== null) {
      this.whole.turn(by);
      return;
    }
    if (this.mode === 'passage') {
      // A pedal beside a passage starts and stops it.
      this.toggleWalk();
      return;
    }
    if (this.beat.walking) {
      // Turned by hand, the page would only jump back at the next bar: the owner wants it to stop.
      this.halt();
      return;
    }
    this.leaveWalk();
    this.stage.turn(by);
    const { shown } = this;
    if (shown === null || shown === 'choose') return;
    this.hideFoot();
    if (shown === 'main' && this.events.tellOnce()) this.tell();
  }

  /** Said once on a device, where the buttons went. */
  private tell(): void {
    this.setFoot(
      'hint',
      el('p', { class: 'say' }, '点中间叫出按钮，点左边缘往回翻，按住一小节能从那里练起。'),
      button('知道了', () => this.hideFoot(), { class: 'pc-btn' }),
    );
    this.linger(SAID);
  }

  /** Which buttons are on the screen. */
  private get shown(): string | null {
    return this.root.dataset['foot'] === 'shown' ? (this.foot.dataset['kind'] ?? null) : null;
  }

  /** A tap in the middle: the buttons go or come back. Those of the pencil only go to the other edge. */
  private toggleFoot(): void {
    const { shown } = this;
    if (shown === 'pen') this.foot.dataset['at'] = this.foot.dataset['at'] === 'top' ? 'bottom' : 'top';
    else if (shown === null || shown === 'hint') this.showBar();
    else this.hideFoot();
  }

  private hideFoot(): void {
    closePanel();
    window.clearTimeout(this.lingering);
    this.root.dataset['foot'] = 'hidden';
    // The rubber works only while the buttons show that it does.
    this.pen.tool = this.colour;
  }

  private setFoot(kind: string, ...children: HTMLElement[]): void {
    window.clearTimeout(this.lingering);
    // A panel must not stay without the button it hangs on.
    closePanel();
    this.foot.replaceChildren(...children);
    this.foot.dataset['kind'] = kind;
    this.root.dataset['foot'] = 'shown';
    // Those of the pencil go where the hand is not (makeRoom).
    if (kind !== 'pen' && kind !== 'choose') this.foot.dataset['at'] = 'bottom';
    this.keepClear();
    if (kind !== 'pen') this.pen.tool = this.colour;
  }

  /** The buttons of a walk lie over the music that is not being played, also when the iPad was turned meanwhile. */
  private keepClear(): void {
    if (this.shown === 'walk' || this.shown === 'hint') this.foot.dataset['at'] = this.stage.low ? 'top' : 'bottom';
  }

  /** The buttons of what is going on. */
  private showBar(): void {
    if (this.mode === 'passage') this.showPassage();
    else if (this.coming.length > 0) this.showWalk();
    else this.showMain();
  }

  /** The buttons go to the other half of the screen than the hand; under a passage there is room for them. */
  private makeRoom(y: number): void {
    this.foot.dataset['at'] = this.mode !== 'passage' && y > this.root.clientHeight / 2 ? 'top' : 'bottom';
  }

  // ---- The main bar -----------------------------------------------------------------------------------------------

  private showMain(): void {
    const where = el('span', { class: 'where' }, this.where());
    const title = el('div', { class: 'title' }, el('b', {}, this.piece.title), where);
    this.setFoot(
      'main',
      tool('back', '谱架', () => this.events.close()),
      title,
      tool('size', '大小', (anchor) => this.askSize(anchor)),
      tool('walk', '跟着走', (anchor) => this.askWalk(anchor)),
      tool('loop', '练一段', (anchor) => this.askPassage(anchor)),
      tool('hand', '单手', (anchor) => this.askHands(anchor)),
      tool('pen', '写字', () => this.showPen()),
      tool('map', '地图', (anchor) => this.showMap(anchor)),
    );
  }

  private where(): string {
    return placeOf(this.score, this.piece, this.stage.bars);
  }

  private named(from: number, to = from): string {
    return named(this.score, this.piece, from, to);
  }

  private numberOf(bar: number): number {
    return numberOf(this.score, this.piece, bar);
  }

  private resizeRows(by: 1 | -1): void {
    if (this.mode !== 'play') return;
    const { rows } = this.stage;
    // Where one row more or fewer changes nothing (`arrange`), the fingers mean the next step that does.
    for (let parts = this.piece.parts + by; parts >= 1 && parts <= 3 && rows === this.stage.rows; parts += by)
      this.setParts(parts);
  }

  private setParts(parts: number): void {
    this.save({ parts });
    this.stage.lay(parts, null, this.stage.bar);
  }

  private askSize(anchor: HTMLElement): void {
    panelAt(anchor, '谱子的大小', [
      setting(
        '每一行谱',
        choice('每一行谱', PARTS, this.piece.parts, (parts) => this.setParts(parts)),
      ),
      el(
        'p',
        { class: 'hint' },
        '拆开的行只在小节线断开，每行前面都补上谱号和调号。颜色淡的是原谱这一行开头的，到这里可能已经变了。再拆也不会更大的地方，就不多拆。两根手指捏合也能改。',
      ),
    ]);
  }

  private askHands(anchor: HTMLElement): void {
    panelAt(anchor, '先练哪只手', [
      setting('先练', this.handsControl()),
      el('p', { class: 'hint' }, '另一只手的谱变淡，位置不动。'),
    ]);
  }

  private handsControl(after: () => void = () => undefined): HTMLElement {
    return choice('先练哪只手', HANDS, this.hands, (hands) => {
      this.showHands(hands);
      after();
    });
  }

  private showHands(hands: Hands): void {
    this.hands = hands;
    this.stage.shownHands = hands;
  }

  private showMap(anchor: HTMLElement): void {
    const missing = leftOut(this.score, this.piece);
    const minutes = Math.round(practiceOf(this.piece).bars.reduce((sum, seconds) => sum + seconds, 0) / 60);
    panelAt(anchor, '曲子地图', [
      el(
        'p',
        { class: 'hint' },
        minutes === 0
          ? `一格是${this.score.read ? '一小节' : '半页'}，练得越久颜色越深。`
          : `一共练了 ${String(minutes)} 分钟，颜色越深练得越久。`,
      ),
      pieceMap(this.piece, this.score, this.stage.bars, (bar) => {
        closePanel();
        this.stage.reach(bar);
      }),
      missing === '' ? null : el('p', { class: 'hint' }, `${missing}，在整页里能看到。`),
      button(
        '看原来的整页',
        () => {
          closePanel();
          this.showWhole();
        },
        { class: 'pc-btn wide' },
      ),
    ]);
    // In a long piece the bars on the screen are far down the map.
    document.querySelector('.map-bar[data-here]')?.scrollIntoView({ block: 'center' });
  }

  private showWhole(): void {
    const { score, stage } = this;
    const at = score.systems[score.bars[stage.bar]?.system ?? 0]?.page ?? 0;
    const whole = new Whole(
      this.strips,
      score.pages.map(({ ratio }) => ratio),
      at,
      () => {
        whole.root.remove();
        this.whole = null;
        this.root.focus({ preventScroll: true });
      },
    );
    this.whole = whole;
    this.root.append(whole.root);
    whole.root.focus({ preventScroll: true });
    whole.show();
  }

  // ---- The beat ---------------------------------------------------------------------------------------------------

  private setSpeed(bpm: number): void {
    this.beat.beat.bpm = bpm;
    this.speed?.set(bpm);
    if (this.foot.dataset['kind'] === 'walk') this.linger();
    if (this.passage === null) this.save({ bpm });
    else this.keep({ bpm });
  }

  private speedControl(): HTMLElement {
    const speed = stepper('速度', this.beat.beat.bpm, SPEED, (bpm) => this.setSpeed(bpm));
    const tap = button(
      '拍一拍',
      () => {
        const now = performance.now();
        if (now - (this.taps.at(-1) ?? -Infinity) > 2500) this.taps.length = 0;
        this.taps.push(now);
        const bpm = tapped(this.taps);
        if (bpm === null) return;
        speed.set(bpm);
        this.setSpeed(bpm);
      },
      { class: 'pc-btn', 'aria-label': '跟着心里的速度拍几下' },
    );
    return el('div', { class: 'speed' }, speed.root, tap);
  }

  /** The speed among the buttons: it follows when it is changed in a panel or by practising. */
  private barSpeed(): HTMLElement {
    const speed = stepper('速度', this.beat.beat.bpm, SPEED, (bpm) => this.setSpeed(bpm));
    this.speed = speed;
    return speed.root;
  }

  private beatSettings(): HTMLElement[] {
    const beats = choice(
      '每小节几拍',
      [2, 3, 4, 6].map((n): readonly [number, string] => [n, `${String(n)} 拍`]),
      this.piece.beats,
      (value) => {
        this.beat.beat.beats = value;
        this.save({ beats: value });
      },
    );
    return [setting('速度', this.speedControl()), setting('每小节', beats)];
  }

  private askWalk(anchor: HTMLElement): void {
    if (!this.score.read) {
      toast('这份谱没找到小节线，只能半页半页翻。', { tone: 'info' });
      return;
    }
    const start = (word: string, from: number, kind?: string): HTMLElement =>
      button(
        word,
        () => {
          closePanel();
          this.walk(walkOrder(this.score, this.piece, from));
        },
        { class: 'pc-btn wide', 'data-kind': kind ?? false },
      );
    const repeats = choice(
      '反复',
      [
        [true, '照谱反复'],
        [false, '不反复'],
      ],
      this.piece.repeats,
      (value) => this.save({ repeats: value }),
    );
    const here = this.stage.bar;
    const [first] = movementOf(this.score, here);
    panelAt(anchor, '跟着走', [
      ...this.beatSettings(),
      repeating(this.score) ? setting('反复', repeats) : null,
      el('p', { class: 'hint' }, this.walkHint()),
      start('从这里开始', here, 'primary'),
      here > first ? start(first > 0 ? '从这一首的开头开始' : '从头开始', first) : null,
    ]);
  }

  private walkHint(): string {
    const walk = '先数一小节再开始，到地方自己换页，翻页就停下。';
    if (hasUpbeat(this.score, this.piece, this.stage.bar)) return `${walk}弱起在数拍的末尾弹，后面每小节都按满拍走。`;
    const [first] = movementOf(this.score, this.stage.bar);
    const upbeat = first === 0 && this.numberOf(0) === 1 ? '开头是弱起的话，按住第一小节，把小节号改成 0。' : '';
    return `${walk}每小节都按满拍走。${upbeat}`;
  }

  /** Walks through bars of the piece, turning by itself. */
  private walk(order: readonly number[]): void {
    this.pass(order);
    // The eyes begin where the hands do, while it still counts.
    const upbeat = (order[0] ?? 0) - 1;
    if (upbeat >= 0 && this.numberOf(upbeat) === 0) this.stage.light([upbeat]);
    this.beat.start({
      order,
      loops: false,
      onBar: (at) => this.pass(order.slice(at)),
      onRound: () => undefined,
      onEnd: () => {
        this.leaveWalk();
        // Begun again from here, it begins with the last half and not with its last bar, nor with a piece that ends there.
        const [first] = movementOf(this.score, order.at(-1) ?? 0);
        this.stage.reach(Math.max(first, this.stage.bars[0] ?? 0));
        // Whoever is writing goes on writing.
        if (this.shown !== 'pen') this.showMain();
      },
      onCount: (left) => this.countIn(left),
      onLost: () => this.halt(),
    });
    this.showWalk();
  }

  /** The walk is at the first of these bars; what comes after it is on the screen early, also where a repeat goes back. */
  private pass(coming: readonly number[]): void {
    this.coming = coming;
    this.count.hidden = true;
    this.stage.reach(coming[0] ?? 0, coming);
    this.stage.light(coming.slice(0, 1));
  }

  /** There is no walk any more to go on with. */
  private leaveWalk(): void {
    if (this.coming.length === 0) return;
    this.coming = [];
    this.stage.light([]);
  }

  /** The buttons of the walk, and how to go on once it has stopped. */
  private showWalk(): void {
    const { walking } = this.beat;
    this.setFoot(
      'walk',
      walking ? tool('stop', '停', () => this.halt()) : tool('walk', '接着走', () => this.walk(this.coming)),
      this.barSpeed(),
      this.soundTool(),
      ...(walking
        ? []
        : [
            tool('close', '不走了', () => {
              this.leaveWalk();
              this.showMain();
            }),
          ]),
    );
    if (walking) this.linger();
  }

  /** The buttons lie over the score; they go when the hands are on the keys and come back with a tap in the middle. */
  private linger(time = LINGER): void {
    window.clearTimeout(this.lingering);
    this.lingering = window.setTimeout(() => (this.root.dataset['foot'] = 'hidden'), time);
  }

  /** The beat stops, and what it showed on the score goes: beside the half being played stands the one a turn brings. */
  private silence(): void {
    this.beat.stop();
    this.count.hidden = true;
    this.stage.reach(this.stage.bar);
    this.stage.light([]);
  }

  /** The beat stops where it is, by a pedal or a button, or because the iPad was locked: one tap goes on from there. */
  private halt(): void {
    this.silence();
    this.stage.light(this.coming.slice(0, 1));
    if (this.shown !== 'pen') this.showBar();
  }

  private countIn(left: number): void {
    this.count.hidden = false;
    this.count.dataset['at'] = this.stage.low ? 'top' : 'bottom';
    this.count.textContent = String(left);
  }

  private soundTool(): HTMLButtonElement {
    // As 停 does, it says what a tap will do.
    const word = (): readonly ['sound' | 'quiet', string] => (this.beat.loud ? ['quiet', '静音'] : ['sound', '出声']);
    const node = tool(...word(), () => {
      this.beat.loud = !this.beat.loud;
      retool(node, ...word());
    });
    return node;
  }

  // ---- A passage --------------------------------------------------------------------------------------------------

  private askPassage(anchor: HTMLElement): void {
    if (!this.score.read) {
      toast('这份谱没找到小节线，没法选一段。', { tone: 'info' });
      return;
    }
    const { passages } = this.piece;
    if (passages.length === 0) {
      this.choose();
      return;
    }
    const line = (passage: Passage): HTMLElement => {
      const stretch = this.stretch(passage);
      return button(
        el(
          'span',
          {},
          el('b', {}, this.named(stretch.from, stretch.to)),
          ` 练了 ${String(passage.rounds)} 遍，速度 ${String(passage.bpm)}`,
        ),
        () => {
          closePanel();
          this.openPassage(stretch);
        },
        { class: 'passage-line' },
      );
    };
    panelAt(anchor, '练一段', [
      el('div', { class: 'passages' }, ...[...passages].sort((a, b) => b.at - a.at).map(line)),
      button(
        '选新的一段',
        () => {
          closePanel();
          this.choose();
        },
        { class: 'pc-btn wide', 'data-kind': 'primary' },
      ),
    ]);
  }

  private stretch(passage: Passage): Stretch {
    const [from, to] = barsOf(this.score, passage);
    return { passage, from, to };
  }

  /** Waits for a finger to run over the bars, or to touch the first and then the last, perhaps some pages on. */
  private choose(from: number | null = null): void {
    this.leaveWalk();
    this.silence();
    this.mode = 'choose';
    this.chosen = from === null ? null : { from, settled: true };
    this.stage.light(from === null ? [] : [from]);
    const on = tool('back', '往后', () => this.stage.turn(1));
    on.classList.add('on');
    const say =
      from === null ? '划过要练的小节，或者先点第一小节，再点最后一小节' : '再点最后一小节，不在这一页就往后翻';
    this.setFoot(
      'choose',
      el('p', { class: 'say' }, say),
      tool('back', '往回', () => this.stage.turn(-1)),
      on,
      button('算了', () => this.leavePassage(), { class: 'pc-btn' }),
    );
  }

  private choosing(x: number, y: number, phase: 'down' | 'move' | 'up' | 'cancel'): boolean {
    if (this.mode !== 'choose') return false;
    if (phase === 'cancel') return true;
    const bar = this.stage.barUnder(x, y);
    if (bar === null) return true;
    if (phase === 'down') {
      this.makeRoom(y);
      if (this.chosen?.settled !== true) this.chosen = { from: bar, settled: false };
    }
    const { chosen } = this;
    if (chosen === null) return true;
    const [low, high] = [Math.min(chosen.from, bar), Math.max(chosen.from, bar)];
    this.stage.light(Array.from({ length: high - low + 1 }, (_, k) => low + k));
    if (phase !== 'up') return true;
    if (bar === chosen.from && !chosen.settled) this.choose(bar);
    else this.openChosen(low, high);
    return true;
  }

  private openChosen(from: number, to: number): void {
    const { score, stage } = this;
    const known = this.piece.passages
      .map((passage) => this.stretch(passage))
      .find((stretch) => stretch.from === from && stretch.to === to);
    const { bpm } = this.piece;
    const fresh = { id: newId(), from: spotOf(score, from), to: spotOf(score, to), bpm, rounds: 0, at: Date.now() };
    this.openPassage(known ?? { passage: fresh, from, to });
    if (stage.scaleOf(score.bars[from]?.system ?? 0) < SMALL * stage.root.clientWidth)
      toast('这一段很长，要放进一屏，音符就小了。选短一些会大很多。', { tone: 'info' });
  }

  private held(x: number, y: number): void {
    if (this.mode !== 'play' || !this.score.read) return;
    const bar = this.stage.barUnder(x, y);
    if (bar === null) return;
    this.stage.light([bar]);
    const { counted, begins } = this.score;
    const before = counted[bar] ?? bar;
    // No piece begins below 0.
    const least = before + Math.max(0, -(counted[0] ?? 0));
    const number = stepper('小节号', this.numberOf(bar), { least, most: before + 500, step: 1 }, (shown) =>
      this.save({ first: shown - before }),
    );
    // Moved are the bars up to where the print begins to count again; from there on they have its own numbers.
    const movable = bar < (begins[1] ?? Infinity);
    const spot = el('span', { class: 'spot', 'aria-hidden': 'true' });
    spot.style.left = `${String(x)}px`;
    spot.style.top = `${String(y)}px`;
    this.root.append(spot);
    const lines = [
      setting('这是谱上第几小节', movable ? number.root : el('span', { class: 'number' }, String(this.numberOf(bar)))),
      button(
        '从这里练一段',
        () => {
          closePanel();
          this.choose(bar);
          this.makeRoom(y);
        },
        { class: 'pc-btn wide' },
      ),
      button(
        '从这里跟着走',
        () => {
          closePanel();
          this.walk(walkOrder(this.score, this.piece, bar));
        },
        { class: 'pc-btn wide' },
      ),
    ];
    panelAt(spot, this.named(bar), lines, () => {
      spot.remove();
      this.stage.light(this.coming.slice(0, 1));
    });
  }

  private openPassage(stretch: Stretch): void {
    this.settle();
    this.wholeHands = this.hands;
    this.mode = 'passage';
    this.passage = stretch;
    this.beat.beat.bpm = stretch.passage.bpm;
    this.stage.light([]);
    this.stage.lay(this.piece.parts, [stretch.from, stretch.to], stretch.from);
    this.showPassage();
  }

  private keep(change: Partial<Passage>): void {
    if (this.passage === null) return;
    const passage = { ...this.passage.passage, ...change };
    this.passage = { ...this.passage, passage };
    this.change((piece) => ({
      ...piece,
      passages: [passage, ...piece.passages.filter(({ id }) => id !== passage.id)],
    }));
  }

  private forgetPassage(): void {
    this.settle();
    if (this.passage === null) return;
    const { passage, from, to } = this.passage;
    const others = (piece: Piece): Passage[] => piece.passages.filter(({ id }) => id !== passage.id);
    this.change((piece) => ({ ...piece, passages: others(piece) }));
    this.leavePassage();
    toast(`不再练${this.named(from, to)}了。`, {
      tone: 'info',
      action: {
        label: '撤销',
        run: () => this.change((piece) => ({ ...piece, passages: [passage, ...others(piece)] })),
      },
    });
  }

  private showRounds(): void {
    const shown = this.foot.querySelector('.rounds');
    const rounds = this.passage?.passage.rounds ?? 0;
    if (shown !== null) shown.textContent = rounds === 0 ? '还没练' : `练了 ${String(rounds)} 遍`;
  }

  private showPassage(): void {
    if (this.passage === null) return;
    const { from, to } = this.passage;
    this.setFoot(
      'passage',
      tool('back', '回全曲', () => this.leavePassage()),
      el('div', { class: 'title' }, el('b', {}, this.named(from, to)), el('span', { class: 'rounds' })),
      this.beat.walking ? tool('stop', '停', () => this.toggleWalk()) : tool('walk', '开始', () => this.toggleWalk()),
      this.barSpeed(),
      this.handsControl(),
      tool('more', '更多', (anchor) => this.askMore(anchor)),
    );
    this.showRounds();
  }

  private askMore(anchor: HTMLElement): void {
    // A phone has no room for the hands among the buttons (reader.css shows one of the two).
    const hands = setting(
      '先练',
      this.handsControl(() => this.foot.querySelector('.pc-seg')?.replaceWith(this.handsControl())),
    );
    hands.classList.add('narrow');
    const faster = choice('越练越快', LADDER, this.ladder.rounds, (rounds) => {
      this.ladder = { ...this.ladder, rounds };
    });
    const sounds = [
      [true, '出声'],
      [false, '不出声'],
    ] as const;
    panelAt(anchor, '这一段怎么练', [
      hands,
      ...this.beatSettings(),
      setting(
        '节拍声',
        choice<boolean>('节拍声', sounds, this.beat.loud, (loud) => {
          this.beat.loud = loud;
        }),
      ),
      setting('越练越快', faster),
      el('p', { class: 'hint' }, `练够这么多遍，速度自己加 ${String(this.ladder.by)}。`),
      kitButton(
        '不再练这一段',
        () => {
          closePanel();
          this.forgetPassage();
        },
        { kind: 'danger-quiet', class: 'wide' },
      ),
    ]);
  }

  private toggleWalk(): void {
    const { passage } = this;
    if (passage === null) return;
    if (this.beat.walking) {
      this.halt();
      return;
    }
    const order = Array.from({ length: passage.to - passage.from + 1 }, (_, k) => passage.from + k);
    this.stage.light(order.slice(0, 1));
    this.beat.start({
      order,
      loops: true,
      onBar: (at) => {
        this.count.hidden = true;
        // Nothing turns in a passage: the beat shows that it is still being practised.
        if (performance.now() - this.since > GATHERED) this.settle();
        this.stage.light(order.slice(at, at + 1));
      },
      onRound: (rounds) => this.round(rounds),
      onEnd: () => undefined,
      onCount: (left) => this.countIn(left),
      onLost: () => this.halt(),
    });
    if (this.shown !== 'pen') this.showPassage();
  }

  /** One more time through the passage: counted, and faster when it is due. */
  private round(rounds: number): void {
    const { ladder } = this;
    if (this.passage === null) return;
    const { rounds: before } = this.passage.passage;
    const faster = ladder.rounds > 0 && rounds % ladder.rounds === 0;
    const bpm = faster ? Math.min(SPEED.most, this.beat.beat.bpm + ladder.by) : this.beat.beat.bpm;
    this.beat.beat.bpm = bpm;
    this.speed?.set(bpm);
    this.keep({ bpm, rounds: before + 1, at: Date.now() });
    this.showRounds();
  }

  private leavePassage(): void {
    const from = this.passage?.from ?? this.stage.bars[0] ?? 0;
    const laid = this.mode === 'passage';
    this.silence();
    this.settle();
    this.mode = 'play';
    this.passage = null;
    this.beat.beat.bpm = this.piece.bpm;
    if (laid) {
      this.showHands(this.wholeHands);
      this.stage.lay(this.piece.parts, null, from);
    } else this.remember();
    this.showMain();
  }

  // ---- The pencil -------------------------------------------------------------------------------------------------

  private showPen(): void {
    if (this.mode === 'choose') return;
    this.quiet = false;
    const undo = tool('undo', '撤销', () => this.pen.undo());
    undo.disabled = !this.pen.canUndo;
    this.setFoot(
      'pen',
      // Whoever has written here knows it, and the buttons take half the room without it. A line says nothing of that:
      // it may come from the iPad, and be looked at where nothing writes.
      ...(this.events.pencil()
        ? []
        : [el('p', { class: 'say' }, '只有 Apple Pencil 能写，手指和鼠标照样翻页，点中间按钮换一边')]),
      choice('笔', TOOLS, this.pen.tool, (next) => {
        this.pen.tool = next;
        if (next !== 'rubber') this.colour = next;
      }),
      undo,
      tool('close', '好了', () => {
        this.quiet = true;
        // Whoever is done writing wants to play: only what goes on needs its buttons.
        if (this.mode === 'passage' || this.coming.length > 0) this.showBar();
        else this.hideFoot();
      }),
    );
  }
}
