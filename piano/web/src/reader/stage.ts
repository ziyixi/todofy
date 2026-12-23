/**
 * The screen of an open piece: an upper and a lower half. While one is played the other already shows what follows it,
 * so a turn may come early or late; it only ever changes the half the eyes have left.
 */
import { el } from '@ziyixi/ui-dom';
import { arrange, barAt, barIn, magnify, paneOf, type Layout, type Placed } from '../layout.ts';
import type { Hands } from '../piece.ts';
import { movementOf, type Score, type ScoreSystem } from '../score.ts';
import type { Strips } from './strips.ts';

/** The part of a system that a row shows, in shares of the page's width. */
export interface Part {
  readonly system: number;
  /** Left of this stand the clefs that are drawn again. */
  readonly from: number;
  readonly to: number;
  /** How much further right than in the print those clefs stand. */
  readonly again: number;
}

/** A row under the pencil. */
export interface Paper {
  readonly part: Part;
  /** The picture over it. */
  readonly over: SVGSVGElement;
  /** Where a point of the window lies on it, in shares of the page's width. */
  readonly at: (clientX: number, clientY: number) => readonly [number, number];
}

interface Shown {
  readonly place: Placed;
  readonly root: HTMLElement;
  readonly over: SVGSVGElement;
}

interface Half {
  readonly root: HTMLElement;
  readonly rows: readonly Shown[];
}

const rowWidth = ({ start, from, to, scale }: Placed): number => start + (to - from) * scale;

const SVG = 'http://www.w3.org/2000/svg';
/** What the buttons under a passage take of the height: they stay while it is practised. */
const FOOT = 78;

export class Stage {
  readonly root = el('div', { class: 'stage' });
  /** Draws what was written on a part of a system into the picture over its row. */
  onRow: (part: Part, over: SVGSVGElement) => void = () => undefined;
  onTurn: () => void = () => undefined;
  private readonly score: Score;
  private readonly strips: Strips;
  private readonly slots = [el('div', { class: 'half' }), el('div', { class: 'half' })] as const;
  private readonly halves = new Map<number, Half>();
  private layout: Layout = { panes: [], paneHeight: 0 };
  /** Left of every row, so that the widest one stands in the middle. */
  private left = 0;
  private parts = 1;
  private range: readonly [number, number] | null = null;
  private hands: Hands = 'both';
  /** The half that is being played. */
  private at = 0;
  /** The halves on the screen, the upper one first; -1 where there is none. */
  private shown: readonly number[] = [];
  /** The bar that was asked for last, or the first one after a turn: it stays the place when the screen changes. */
  private asked = 0;
  private lit: readonly number[] = [];

  constructor(score: Score, strips: Strips) {
    this.score = score;
    this.strips = strips;
    this.root.append(...this.slots);
  }

  get pane(): number {
    return this.at;
  }

  get panes(): number {
    return this.layout.panes.length;
  }

  /** How many rows there are in all: another number means that the notes have another size. */
  get rows(): number {
    return this.layout.panes.flat().length;
  }

  /** Whether the lower half is the one being played: what floats over the score goes to the other one then. */
  get low(): boolean {
    return this.shown[1] === this.at;
  }

  /** The bars on the half that is being played, or all of a passage. */
  get bars(): readonly number[] {
    return this.barsOn(this.at);
  }

  /**
   * The bars that are played without a turn: those of a passage, or of all pieces and movements the half being played
   * has bars of, when they are on the screen to their last bar. Null where somebody who plays has to turn.
   */
  get still(): readonly number[] | null {
    const { bars } = this;
    if (this.range !== null) return bars;
    const shown = new Set(this.shown.flatMap((pane) => this.barsOn(pane)));
    const [from] = movementOf(this.score, bars[0] ?? 0);
    const [, to] = movementOf(this.score, bars.at(-1) ?? 0);
    const all = Array.from({ length: to - from + 1 }, (_, k) => from + k);
    return all.every((bar) => shown.has(bar)) ? all : null;
  }

  private barsOn(pane: number): number[] {
    const rows = this.layout.panes[pane] ?? [];
    return rows.flatMap(({ first, last }) => Array.from({ length: last - first + 1 }, (_, k) => first + k));
  }

  /** Where the owner is: the first bar of the half that is being played, or a later one that was asked for. */
  get bar(): number {
    return this.asked;
  }

  /**
   * Lays the piece out again: for another size of the screen, other rows a system, or only a passage of it. `anew` begins
   * the piece or movement again whose last half the bar stands on, unless another one begins there too.
   */
  lay(parts: number, range: readonly [number, number] | null, bar: number, anew = false): void {
    this.parts = parts;
    this.range = range;
    this.asked = bar;
    const view = { width: this.root.clientWidth, height: this.root.clientHeight };
    if (view.width === 0 || view.height === 0) return;
    this.layout =
      range === null
        ? arrange(this.score, view, parts)
        : magnify(this.score, { ...view, height: view.height - FOOT }, range);
    this.left = Math.max(0, (view.width - Math.max(0, ...this.layout.panes.flat().map(rowWidth))) / 2);
    this.root.dataset['whole'] = range === null ? 'no' : 'yes';
    this.halves.clear();
    this.at = -1;
    this.shown = [];
    const [first, last] = movementOf(this.score, bar);
    if (anew && this.layout.panes[paneOf(this.layout, bar)]?.at(-1)?.last === last) this.asked = first;
    this.show(range === null ? paneOf(this.layout, this.asked) : 0);
  }

  /** The screen has another size. */
  resize(): void {
    this.strips.forget();
    this.lay(this.parts, this.range, this.asked);
  }

  turn(by: 1 | -1): void {
    const pane = Math.max(0, Math.min(this.at + by, this.panes - 1));
    this.asked = this.layout.panes[pane]?.[0]?.first ?? 0;
    this.show(pane);
  }

  /** Brings the half with a bar up, if it is not there. `ahead` are the bars played after it, when that is known. */
  reach(bar: number, ahead: readonly number[] = []): void {
    this.asked = bar;
    this.show(paneOf(this.layout, bar), ahead);
  }

  /**
   * Shows a half and beside it the one that is played next: where a repeat goes back, the one it begins on. A half that
   * is on the screen stays where it is, so only the one the eyes have left changes; laid anew, a piece begins at the top.
   */
  private show(at: number, ahead: readonly number[] = []): void {
    const coming = ahead.find((bar) => paneOf(this.layout, bar) !== at);
    const next = coming === undefined ? at + 1 : paneOf(this.layout, coming);
    // Behind the last half nothing comes: the one before it stays, or stands over it as in the print.
    const ends = next >= this.panes;
    const beside = this.range === null ? (ends ? at - 1 : next) : -1;
    const [stays, other] = [this.shown.indexOf(at), this.shown.indexOf(beside)];
    let slot = ends && beside >= 0 ? 1 : 0;
    if (stays >= 0) slot = stays;
    else if (other >= 0) slot = 1 - other;
    const turned = at !== this.at;
    this.at = at;
    this.shown = slot === 0 ? [at, beside] : [beside, at];
    // The one to play is drawn first.
    this.half(at);
    this.slots.forEach((root, k) => this.fill(root, this.shown[k] ?? -1, ends));
    this.prepare(beside);
    this.light(this.lit);
    if (turned) this.onTurn();
  }

  private fill(slot: HTMLElement, index: number, ends: boolean): void {
    slot.hidden = index < 0;
    if (index < 0) return;
    const { root } = this.half(index);
    if (slot.firstChild !== root) slot.replaceChildren(root);
    slot.dataset['next'] = index === this.at ? 'no' : ends ? 'before' : 'yes';
  }

  /** The half before and the two after the next are drawn while the hands are busy; those far away are let go. */
  private prepare(beside: number): void {
    const { at } = this;
    if (this.range === null)
      for (const index of [at + 1, at + 2, at + 3, at - 1]) if (index >= 0 && index < this.panes) this.half(index);
    for (const index of [...this.halves.keys()])
      if (index !== beside && (index < at - 2 || index > at + 4)) this.halves.delete(index);
  }

  private half(index: number): Half {
    const known = this.halves.get(index);
    if (known !== undefined) return known;
    const ratio = Math.max(1, window.devicePixelRatio);
    const snap = (value: number): string => `${String(Math.round(value * ratio) / ratio)}px`;
    const rows = (this.layout.panes[index] ?? []).map((place) => {
      const over = document.createElementNS(SVG, 'svg');
      const root = el('div', { class: 'row' }, over);
      root.style.top = snap(place.top);
      root.style.height = snap(place.height);
      root.style.left = snap(this.left);
      root.style.width = snap(rowWidth(place));
      this.cover(root, place);
      void this.strips.row(place, ratio).then((canvas) => {
        root.prepend(canvas);
        root.dataset['drawn'] = 'yes';
      });
      this.write(place, over);
      return { place, root, over };
    });
    const half: Half = { root: el('div', { class: 'rows' }, ...rows.map(({ root }) => root)), rows };
    this.halves.set(index, half);
    return half;
  }

  /** What is written lies over the row in the page's own measure, so it stays on its note at any size. */
  private write(place: Placed, over: SVGSVGElement): void {
    const system = this.score.systems[place.system];
    if (system === undefined) return;
    const { top, bottom } = system.place.box;
    const left = place.from - place.start / place.scale;
    over.setAttribute('viewBox', [left, top, place.to - left, bottom - top].map((n) => n.toFixed(6)).join(' '));
    over.replaceChildren();
    this.onRow(this.partOf(place, system), over);
  }

  private partOf(row: Placed, { first, count, place }: ScoreSystem): Part {
    return {
      system: row.system,
      // Before the first note there is room for a mark, behind the clefs.
      from: row.headed ? row.from - (place.staves[0]?.gap ?? 0) : -Infinity,
      to: row.last === first + count - 1 ? Infinity : (this.score.bars[row.last]?.to ?? 1),
      again: row.from - row.start / row.scale - place.box.left,
    };
  }

  /** Draws the pencil's lines of a system again. */
  rewrite(system: number): void {
    for (const { rows } of this.halves.values())
      for (const { place, over } of rows) if (place.system === system) this.write(place, over);
  }

  /** Fades the hand that is not practised. */
  set shownHands(hands: Hands) {
    this.hands = hands;
    for (const { rows } of this.halves.values()) for (const { root, place } of rows) this.cover(root, place);
  }

  private cover(root: HTMLElement, place: Placed): void {
    root.querySelector('.veil')?.remove();
    const system = this.score.systems[place.system]?.place;
    const staves = system?.staves ?? [];
    // The left hand has the lowest staff: under two a voice may stand over the piano, but of four each hand has two.
    const cut = staves.length === 4 ? 2 : staves.length - 1;
    const [upper, lower] = [staves[cut - 1], staves[cut]];
    if (this.hands === 'both' || system === undefined || lower === undefined || upper === undefined) return;
    const middle = ((upper.y + 4 * upper.gap + lower.y) / 2 - system.box.top) * place.scale;
    const veil = el('div', { class: 'veil' });
    veil.style.top = this.hands === 'right' ? `${String(middle)}px` : '0';
    veil.style.height = `${String(this.hands === 'right' ? place.height - middle : middle)}px`;
    root.append(veil);
  }

  /** Tints bars: the one being played, or the passage being chosen. */
  light(bars: readonly number[]): void {
    this.lit = bars;
    for (const { rows } of this.halves.values())
      for (const { root, place } of rows) {
        for (const old of root.querySelectorAll('.lit')) old.remove();
        const here = bars.filter((bar) => bar >= place.first && bar <= place.last);
        if (here.length === 0) continue;
        const start = barIn(this.score, place, Math.min(...here));
        const end = barIn(this.score, place, Math.max(...here));
        const lit = el('div', { class: 'lit' });
        lit.style.left = `${String(start.left)}px`;
        lit.style.width = `${String(end.left + end.width - start.left)}px`;
        root.append(lit);
      }
  }

  /** The row at a height of the window, or the nearest one. */
  private near(clientY: number): (Shown & { readonly box: DOMRect }) | null {
    let best: (Shown & { readonly box: DOMRect }) | null = null;
    let least = Infinity;
    for (const { root, rows } of this.halves.values()) {
      if (!root.isConnected) continue;
      for (const row of rows) {
        const box = row.root.getBoundingClientRect();
        const away = Math.max(box.top - clientY, clientY - box.bottom, 0);
        if (away >= least) continue;
        least = away;
        best = { ...row, box };
      }
    }
    return best;
  }

  /** The bar under a point of the window, or the nearest one of its row. */
  barUnder(clientX: number, clientY: number): number | null {
    const row = this.near(clientY);
    return row === null ? null : barAt(this.score, row.place, clientX - row.box.left);
  }

  /** The row under the pencil: a line stays in it, also where it runs into the next one or the page turns meanwhile. */
  paper(clientY: number): Paper | null {
    const row = this.near(clientY);
    const system = this.score.systems[row?.place.system ?? -1];
    if (row === null || system === undefined) return null;
    const { place, over, box } = row;
    return {
      part: this.partOf(place, system),
      over,
      at: (x, y) => [
        place.from + (x - box.left - place.start) / place.scale,
        system.place.box.top + (y - box.top) / place.scale,
      ],
    };
  }

  /** The scale of the row a system stands in, for the width of the pencil's line. */
  scaleOf(system: number): number {
    for (const { rows } of this.halves.values())
      for (const { place } of rows) if (place.system === system) return place.scale;
    return 1000;
  }
}
