/** Hands on the page: a press on its sides or a pull turns it, a press in the middle opens the bars, a link leads on. */
import { el, typing } from '@ziyixi/ui-dom';
import { hidePop, popAt, popBusy } from '../pop.ts';
import type { Marks } from './marks.ts';
import { blockIn } from './position.ts';
import type { Reader } from './reader.ts';

/** Press nearer than this share of the page to an edge to turn it. */
const EDGE = 0.3;
const PRESS_MS = 500;
const PRESS_PX = 9;
const WHEEL_REST_MS = 380;

interface Press {
  readonly x: number;
  readonly y: number;
  readonly at: number;
  /** It closed a card or a selection: it does nothing more. */
  readonly spent: boolean;
  /** It started in a table that scrolls by itself. */
  readonly own: boolean;
}

/** A picture on the whole window, as large as it is. */
function enlarge(image: HTMLImageElement): void {
  const close = (): void => dialog.close();
  const dialog = el(
    'dialog',
    { class: 'enlarged', 'aria-label': image.alt || '图' },
    el('img', { src: image.src, alt: '' }),
  );
  dialog.addEventListener('click', close);
  dialog.addEventListener('close', () => dialog.remove());
  document.body.append(dialog);
  dialog.showModal();
}

/** A press on a link of the book: a footnote opens on a card, another place of the book is gone to. */
function follow(link: HTMLAnchorElement, reader: Reader): void {
  const block = link.getAttribute('href')?.slice(1) ?? '';
  if (!/^b\d+$/.test(block)) return;
  const note = reader.leaf === null ? null : blockIn(reader.leaf.text, block);
  if (note?.classList.contains('fn') === true)
    popAt(link.getBoundingClientRect(), el('div', { class: 'footnote' }, ...note.cloneNode(true).childNodes), '脚注');
  else void reader.goBlock(block);
}

function press(reader: Reader, marks: Marks, event: PointerEvent, bars: () => void): void {
  const target = event.target instanceof Element ? event.target : null;
  const link = target?.closest('a[href]');
  if (link instanceof HTMLAnchorElement) {
    // The browser opens an address outside; a place in the book is ours.
    if (link.getAttribute('href')?.startsWith('#') === true) follow(link, reader);
    return;
  }
  const image = target?.closest('figure img');
  if (image instanceof HTMLImageElement) {
    enlarge(image);
    return;
  }
  const mark = marks.at(event.clientX, event.clientY);
  if (mark !== null) {
    marks.edit(mark.id);
    return;
  }
  const { left, width } = reader.frame.stage.getBoundingClientRect();
  const part = (event.clientX - left) / width;
  const on = reader.geo.upright ? -1 : 1;
  if (part < EDGE) reader.turn(on === 1 ? -1 : 1);
  else if (part > 1 - EDGE) reader.turn(on);
  else bars();
}

/** A finger pulls the page along and lets it go into the next one; a long press still selects words. */
function pulling(reader: Reader, marks: Marks, started: () => Press | null, signal: AbortSignal): () => boolean {
  const { stage } = reader.frame;
  let pulled = false;
  const release = (event: TouchEvent): void => {
    const start = started();
    marks.held = false;
    if (!pulled || start === null) return;
    const gone = (event.changedTouches[0]?.clientX ?? start.x) - start.x;
    const quick = Math.abs(gone) / Math.max(1, performance.now() - start.at) > 0.35;
    const enough = Math.abs(gone) > stage.clientWidth * 0.22 || (quick && Math.abs(gone) > 24);
    const by = gone < 0 === !reader.geo.upright ? 1 : -1;
    if (enough && reader.canTurn(by)) reader.turn(by);
    else reader.show(reader.page, true, reader.spot);
  };
  stage.addEventListener(
    'touchmove',
    (event) => {
      const start = started();
      const touch = event.touches[0];
      if (start === null || touch === undefined || start.own || event.touches.length > 1) return;
      if (marks.selected() !== null) return;
      const [dx, dy] = [touch.clientX - start.x, touch.clientY - start.y];
      if (!pulled && Math.abs(dx) > 10 && Math.abs(dx) > Math.abs(dy)) pulled = true;
      if (!pulled) return;
      event.preventDefault();
      reader.pull(dx);
    },
    { passive: false, signal },
  );
  stage.addEventListener('touchend', release, { signal });
  stage.addEventListener('touchcancel', release, { signal });
  stage.addEventListener('touchstart', () => (pulled = false), { passive: true, signal });
  return () => pulled;
}

export function hands(reader: Reader, marks: Marks, bars: () => void): void {
  const { stage, leaves } = reader.frame;
  const signal = reader.closed;
  let start: Press | null = null;
  const wasPulled = pulling(reader, marks, () => start, signal);

  stage.addEventListener(
    'pointerdown',
    (event) => {
      if (event.button !== 0 || !(event.target instanceof Element) || event.target.closest('button') !== null) return;
      marks.held = true;
      const box = event.target.closest('.slide');
      start = {
        x: event.clientX,
        y: event.clientY,
        at: performance.now(),
        spent: popBusy() || marks.selected() !== null,
        own: box !== null && box.scrollWidth > box.clientWidth,
      };
    },
    { signal },
  );
  addEventListener(
    'pointerup',
    (event) => {
      marks.held = false;
      const from = start;
      if (from === null || wasPulled()) return;
      start = null;
      const still = Math.hypot(event.clientX - from.x, event.clientY - from.y) < PRESS_PX;
      if (marks.selected() !== null) marks.offerSoon();
      else if (still && performance.now() - from.at < PRESS_MS && !from.spent) press(reader, marks, event, bars);
    },
    { signal },
  );
  // A place in the book is gone to by `press`; the address bar keeps the book's own.
  stage.addEventListener(
    'click',
    (event) => {
      if (event.target instanceof Element && event.target.closest('a[href^="#"]') !== null) event.preventDefault();
    },
    { signal },
  );
  // Focus, or the browser's own search, may scroll the sheet sideways: pages only turn.
  for (const node of [stage, leaves]) node.addEventListener('scroll', () => node.scrollTo(0, 0), { signal });

  let rested = 0;
  stage.addEventListener(
    'wheel',
    (event) => {
      const sideways = Math.abs(event.deltaX) > Math.abs(event.deltaY);
      if (sideways && event.target instanceof Element && event.target.closest('.slide') !== null) return;
      const by = sideways ? event.deltaX : event.deltaY;
      const now = performance.now();
      if (Math.abs(by) < 12 || now - rested < WHEEL_REST_MS) return;
      rested = now;
      reader.turn(by > 0 ? 1 : -1);
    },
    { passive: true, signal },
  );
  addEventListener(
    'keydown',
    (event) => {
      if (typing(event) || event.metaKey || event.ctrlKey || event.altKey) return;
      if (event.target instanceof Element && event.target.closest('button, a, dialog, .panel') !== null) return;
      const on = reader.geo.upright ? -1 : 1;
      const by = { ArrowRight: on, ArrowLeft: -on, PageDown: 1, PageUp: -1, ArrowDown: 1, ArrowUp: -1, ' ': 1 }[
        event.key
      ];
      if (by === undefined) return;
      event.preventDefault();
      hidePop();
      reader.turn(by > 0 ? 1 : -1);
    },
    { signal },
  );
}
