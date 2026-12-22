/** How a page is set: the browser breaks a chapter into columns as wide as a page, and turning a page moves the sheet. */
import type { Setting } from '../device.ts';

export interface Geometry {
  readonly w: number;
  readonly h: number;
  /** Columns side by side on one screen. */
  readonly cols: 1 | 2;
  readonly side: number;
  readonly top: number;
  readonly upright: boolean;
  readonly columnW: number;
  readonly textH: number;
  /** How far the sheet moves for one page. */
  readonly step: number;
}

const NARROW = 640;
const TWO_COLUMNS = 980;

/** A width chosen by the letters: about 66 of them in a line, whatever the window. */
const MEASURES = [37, 32, 27] as const;
const SIDES = { narrow: [16, 24, 36], wide: [36, 56, 76] } as const;
const EDGES = { narrow: { top: 46, low: 46 }, wide: { top: 58, low: 54 } } as const;
/** A Chinese line holds wider letters, so it is a little shorter. */
const CHINESE = 0.92;

export const isChinese = (language: string): boolean => language.startsWith('zh');

export function geometry(stage: HTMLElement, language: string, set: Setting): Geometry {
  const w = stage.clientWidth;
  const h = stage.clientHeight;
  const upright = set.upright && isChinese(language);
  const screen = w < NARROW ? 'narrow' : 'wide';
  const measure = upright ? 62 * set.size : MEASURES[set.margin] * set.size * (isChinese(language) ? CHINESE : 1);
  const cols = !upright && w > TWO_COLUMNS && w / 2 - 56 > 22 * set.size ? 2 : 1;
  const side = Math.max(SIDES[screen][set.margin], (w / cols - measure) / 2);
  const { top, low } = EDGES[screen];
  const textH = h - top - low;
  return { w, h, cols, side, top, upright, columnW: w / cols - 2 * side, textH, step: upright ? h : w };
}

/** Which page of the sheet a rectangle starts on. */
export function pageOf(rect: DOMRect, text: HTMLElement, geo: Geometry): number {
  const origin = text.getBoundingClientRect();
  const gone = geo.upright ? rect.top - origin.top : rect.left - origin.left;
  return Math.floor((gone + 2) / geo.step);
}

export const firstRect = (node: Element): DOMRect => node.getClientRects()[0] ?? node.getBoundingClientRect();

export function dress(text: HTMLElement, language: string, set: Setting, geo: Geometry): void {
  const even = set.justify || isChinese(language);
  text.className = ['text', set.face, even ? 'even' : '', geo.upright ? 'upright' : ''].filter(Boolean).join(' ');
  if (language !== '') text.lang = language;
  Object.assign(text.style, {
    fontSize: `${String(set.size)}px`,
    lineHeight: String(set.line),
    width: `${String(geo.w - 2 * geo.side)}px`,
    height: `${String(geo.textH)}px`,
    left: `${String(geo.side)}px`,
    top: `${String(geo.top)}px`,
    columnWidth: `${String(geo.upright ? geo.textH : geo.columnW)}px`,
    columnGap: `${String(geo.upright ? geo.h - geo.textH : 2 * geo.side)}px`,
  });
  text.style.setProperty('--page', `${String(geo.textH)}px`);
}

/** Tables wider than the column are set smaller; past two thirds they get a sideways scroll of their own. */
export function fit(text: HTMLElement, geo: Geometry): void {
  const most = geo.upright ? geo.textH : geo.columnW;
  for (const box of text.querySelectorAll<HTMLElement>('.tw')) {
    const table = box.firstElementChild;
    box.style.fontSize = '';
    box.classList.remove('slide');
    if (table === null || table.scrollWidth <= most + 1) continue;
    const base = parseFloat(getComputedStyle(box).fontSize);
    const by = Math.max(0.66, (most / table.scrollWidth) * 0.98);
    box.style.fontSize = `${String(base * by)}px`;
    if (table.scrollWidth > most + 1) box.classList.add('slide');
  }
}
