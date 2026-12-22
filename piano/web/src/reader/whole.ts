/** Whole pages as they are in the file, over the score: for one on which no staff was found, and to look a reading over. */
import { button, el } from '@ziyixi/ui-dom';
import { tool } from './bars.ts';
import type { Strips } from './strips.ts';

/** More points than an iPad holds in one picture are never asked for. */
const MOST = 14_000_000;

export class Whole {
  readonly root = el('div', { class: 'whole', role: 'dialog', tabindex: '-1' });
  private readonly paper = el('div', { class: 'whole-page' });
  private readonly where = el('b', { 'aria-live': 'polite' });
  private readonly back = tool('back', '往回', () => this.turn(-1));
  private readonly on = tool('back', '往后', () => this.turn(1));
  private readonly strips: Strips;
  /** Height over width of each page. */
  private readonly ratios: readonly number[];
  private at: number;

  constructor(strips: Strips, ratios: readonly number[], at: number, close: () => void) {
    this.strips = strips;
    this.ratios = ratios;
    this.at = at;
    this.on.classList.add('on');
    this.root.append(
      this.paper,
      el('div', { class: 'whole-foot' }, this.back, this.where, this.on, button('好了', close, { class: 'pc-btn' })),
    );
    this.root.addEventListener('keydown', (event) => {
      if (event.key === 'Escape') close();
    });
  }

  turn(by: 1 | -1): void {
    this.at = Math.max(0, Math.min(this.at + by, this.ratios.length - 1));
    this.show();
  }

  /** Draws the page as wide as the screen; what is higher than that is scrolled. */
  show(): void {
    const { at, paper } = this;
    const words = `第 ${String(at + 1)} 页，共 ${String(this.ratios.length)} 页`;
    this.where.textContent = words;
    this.root.setAttribute('aria-label', words);
    this.back.disabled = at === 0;
    this.on.disabled = at === this.ratios.length - 1;
    paper.scrollTop = 0;
    const width = paper.clientWidth * Math.max(1, window.devicePixelRatio);
    const most = Math.sqrt(MOST / (this.ratios[at] ?? 1));
    void this.strips.page(at, Math.min(width, most)).then((canvas) => {
      if (canvas !== null && this.at === at) paper.replaceChildren(canvas);
    });
  }
}
