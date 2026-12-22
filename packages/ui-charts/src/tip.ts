/**
 * The tip: one small dark label per page that names what the pointer or the keyboard is on. It sits in the browser's
 * top layer (a manual popover), so it also shows above an open dialog, and never takes the pointer.
 */
import { el } from '@ziyixi/ui-dom';
import { ink, type Colour } from './svg.ts';

export interface TipRow {
  readonly name: string;
  readonly value: string;
  /** The series the row belongs to. */
  readonly colour?: Colour;
}

export interface Tip {
  readonly title: string;
  readonly rows?: readonly TipRow[];
  /** What happened, in a sentence. */
  readonly note?: string;
}

export interface Point {
  readonly x: number;
  readonly y: number;
}

const EDGE = 8;
let shown: HTMLElement | null = null;

function tipElement(): HTMLElement {
  if (shown?.isConnected) return shown;
  shown = el('div', { class: 'pc-chart-tip', role: 'tooltip', popover: 'manual', hidden: true });
  document.body.append(shown);
  return shown;
}

/** The tip as one line, for a mark's accessible name. */
export function tipText(tip: Tip): string {
  const rows = (tip.rows ?? []).map((row) => (row.name === '' ? row.value : `${row.name} ${row.value}`));
  return [tip.title, ...rows, ...(tip.note === undefined ? [] : [tip.note])].filter((part) => part !== '').join('，');
}

/** Shows `tip` beside `at` (viewport pixels), above it when there is room, inside the window always. */
export function showTip(tip: Tip, at: Point): void {
  const box = tipElement();
  box.replaceChildren(
    el('b', {}, tip.title),
    ...(tip.rows ?? []).map((row) => {
      const name = el('span', {}, row.name);
      if (row.colour !== undefined) {
        const dot = el('i', { class: 'pc-chart-dot' });
        dot.style.setProperty('--pc-chart-ink', ink(row.colour));
        name.prepend(dot);
      }
      return el('p', {}, name, el('em', {}, row.value));
    }),
    ...(tip.note === undefined ? [] : [el('small', {}, tip.note)]),
  );
  if (box.hidden) {
    box.hidden = false;
    // Showing again moves it above a dialog opened since.
    if (typeof box.showPopover === 'function') box.showPopover();
  }
  const { width, height } = box.getBoundingClientRect();
  const left = Math.max(EDGE, Math.min(window.innerWidth - width - EDGE, at.x + 14));
  const above = at.y - height - 12;
  box.style.left = `${left}px`;
  box.style.top = `${above < EDGE ? at.y + 18 : above}px`;
}

export function hideTip(): void {
  if (shown === null || shown.hidden) return;
  if (typeof shown.hidePopover === 'function') shown.hidePopover();
  shown.hidden = true;
}
