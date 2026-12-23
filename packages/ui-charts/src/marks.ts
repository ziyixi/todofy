/**
 * What a pointer, a finger or the keyboard can do with a mark, the same in every chart: hovering names it, a click
 * opens its detail, and the chart is one tab stop whose marks the arrow keys walk.
 */
import { hideTip, showTip, tipText, type Point, type Tip } from './tip.ts';

export interface Mark {
  readonly tip: Tip;
  /** The accessible name; the tip in one line when left out. */
  readonly label?: string;
  /** Its place for the arrow keys, [column, row]; marks without one stand in a row. */
  readonly at?: readonly [column: number, row: number];
  /** Opens the detail. A mark without one only names itself. */
  readonly pick?: () => void;
  /** Lights up what belongs to the mark while it is hovered or focused. */
  readonly light?: (on: boolean) => void;
}

/** A mark that reads a value along an axis: left and right move the reading instead of the focus. */
export interface Reader {
  readonly label: string;
  readonly row: number;
  readonly count: number;
  readonly start: number;
  /** Shows the reading at `index` and says where it stands and what it reads. */
  readonly read: (index: number) => { readonly tip: Tip; readonly at: Point };
  readonly leave: () => void;
  readonly pick?: (index: number) => void;
}

interface Entry {
  readonly node: SVGElement | HTMLElement;
  readonly column: number;
  readonly row: number;
  /** Handles a horizontal arrow itself. */
  readonly step?: (delta: number) => void;
}

const ARROWS: Readonly<Record<string, readonly [number, number]>> = {
  ArrowLeft: [-1, 0],
  ArrowRight: [1, 0],
  ArrowUp: [0, -1],
  ArrowDown: [0, 1],
};

function middle(node: Element): Point {
  const box = node.getBoundingClientRect();
  return { x: box.left + box.width / 2, y: box.top };
}

/** Whether focus came from the keyboard; without that test (an old engine), it did. */
function byKeyboard(node: Element): boolean {
  try {
    return node.matches(':focus-visible');
  } catch {
    return true;
  }
}

// A repaint can replace a mark while its detail window owns the focus.
const refocus = new WeakMap<Element, () => void>();

export function returnFocus(opener: Element | null): void {
  if (!(opener instanceof SVGElement || opener instanceof HTMLElement)) return;
  if (opener.isConnected) opener.focus({ preventScroll: true });
  else refocus.get(opener)?.();
}

export class Marks {
  #entries: Entry[] = [];
  readonly #readings = new WeakMap<Element, (index: number, at?: Point) => void>();

  /** Forgets the marks before a repaint: all of them, or those after the first `kept`. */
  clear(kept = 0): void {
    this.#entries = this.#entries.slice(0, kept);
  }

  add(node: SVGElement | HTMLElement, mark: Mark): void {
    const [column, row] = mark.at ?? [this.#entries.length, 0];
    this.#entries.push({ node, column, row });
    const label = mark.label ?? tipText(mark.tip);
    if (!(node instanceof HTMLButtonElement)) node.setAttribute('role', mark.pick === undefined ? 'img' : 'button');
    node.setAttribute('aria-label', label);
    if (mark.pick !== undefined) node.classList.add('pc-chart-pick');
    this.#listen(node, () => showTip(mark.tip, middle(node)), mark.light);
    node.addEventListener('pointermove', (event) => {
      if ((event as PointerEvent).pointerType === 'touch') return;
      showTip(mark.tip, { x: (event as PointerEvent).clientX, y: (event as PointerEvent).clientY });
    });
    node.addEventListener('click', () => {
      if (mark.pick === undefined) {
        showTip(mark.tip, middle(node));
        return;
      }
      hideTip();
      mark.pick();
    });
  }

  read(node: SVGElement, reader: Reader): void {
    let index = reader.start;
    let spot: Point | undefined;
    const show = (next: number, at?: Point) => {
      spot = at;
      index = Math.max(0, Math.min(reader.count - 1, next));
      const { tip, at: place } = reader.read(index);
      node.setAttribute('aria-valuenow', String(index));
      node.setAttribute('aria-valuetext', tipText(tip));
      showTip(tip, at ?? place);
    };
    this.#entries.push({ node, column: 0, row: reader.row, step: (delta) => show(index + delta) });
    node.setAttribute('role', 'slider');
    node.setAttribute('aria-label', reader.label);
    node.setAttribute('aria-valuemin', '0');
    node.setAttribute('aria-valuemax', String(Math.max(0, reader.count - 1)));
    node.setAttribute('aria-valuenow', String(index));
    if (reader.pick !== undefined) node.classList.add('pc-chart-pick');
    this.#listen(
      node,
      () => show(index),
      (on) => {
        if (!on) reader.leave();
      },
    );
    node.addEventListener('click', () => {
      if (reader.pick === undefined) {
        // A finger has left by the time its tap is a click, which took the reading away.
        show(index, spot);
        return;
      }
      hideTip();
      reader.pick(index);
    });
    this.#readings.set(node, (next, at) => show(next, at));
  }

  /** Moves a reader to `index`, its tip beside the pointer. */
  point(node: SVGElement, index: number, at: Point): void {
    this.#readings.get(node)?.(index, at);
  }

  /** Lets the pointer move a reader: `indexAt` finds the reading under it. A finger that taps never moves, so its touch counts. */
  follow(node: SVGElement, indexAt: (event: PointerEvent) => number): void {
    const read = (event: PointerEvent) => this.point(node, indexAt(event), { x: event.clientX, y: event.clientY });
    node.addEventListener('pointerdown', read);
    node.addEventListener('pointermove', read);
  }

  /** Which mark holds the focus, or -1. */
  focused(): number {
    return this.#entries.findIndex((entry) => entry.node === document.activeElement);
  }

  /** Focuses the mark at `index` again after a repaint. */
  focus(index: number): void {
    this.#entries[index]?.node.focus({ preventScroll: true });
  }

  /** Makes the chart one tab stop: the mark that holds the focus, or the first one. */
  ready(): void {
    const stop = Math.max(0, this.focused());
    this.#entries.forEach((entry, index) => entry.node.setAttribute('tabindex', index === stop ? '0' : '-1'));
  }

  #listen(node: SVGElement | HTMLElement, name: () => void, light?: (on: boolean) => void): void {
    const index = this.#entries.length - 1;
    refocus.set(node, () => this.focus(index));
    node.addEventListener('pointerenter', () => light?.(true));
    node.addEventListener('pointerleave', () => {
      hideTip();
      light?.(false);
    });
    node.addEventListener('focus', () => {
      this.#entries.forEach((entry) => entry.node.setAttribute('tabindex', entry.node === node ? '0' : '-1'));
      if (!byKeyboard(node)) return;
      light?.(true);
      name();
    });
    node.addEventListener('blur', () => {
      hideTip();
      light?.(false);
    });
    node.addEventListener('keydown', (event) => this.#key(event as KeyboardEvent, node));
  }

  #key(event: KeyboardEvent, node: SVGElement | HTMLElement): void {
    if (event.altKey || event.ctrlKey || event.metaKey) return;
    if (event.key === 'Escape') {
      hideTip();
      return;
    }
    if ((event.key === 'Enter' || event.key === ' ') && !(node instanceof HTMLButtonElement)) {
      event.preventDefault();
      node.dispatchEvent(new MouseEvent('click', { bubbles: true }));
      return;
    }
    const arrow = ARROWS[event.key];
    const from = this.#entries.find((entry) => entry.node === node);
    if (arrow === undefined || from === undefined) return;
    event.preventDefault();
    const [across, down] = arrow;
    if (across !== 0 && from.step !== undefined) {
      from.step(across);
      return;
    }
    const to = across === 0 ? this.#row(from, down) : this.#beside(from, across);
    to?.node.focus();
  }

  /** The nearest mark on that side: in `from`'s row, or in the row closest to it when its own has none. */
  #beside(from: Entry, side: number): Entry | undefined {
    const there = this.#entries.filter((entry) => Math.sign(entry.column - from.column) === side);
    const row = there.filter((entry) => entry.row === from.row);
    return (row.length > 0 ? row : there).sort(
      (a, b) =>
        Math.abs(a.column - from.column) - Math.abs(b.column - from.column) ||
        Math.abs(a.row - from.row) - Math.abs(b.row - from.row),
    )[0];
  }

  /** The mark closest to `from`'s column in the next row that has one. */
  #row(from: Entry, side: number): Entry | undefined {
    return this.#entries
      .filter((entry) => Math.sign(entry.row - from.row) === side)
      .sort(
        (a, b) =>
          Math.abs(a.row - from.row) - Math.abs(b.row - from.row) ||
          Math.abs(a.column - from.column) - Math.abs(b.column - from.column),
      )[0];
  }
}
