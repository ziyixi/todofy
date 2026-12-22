/** A line over a plot that a pointer, a finger or the arrow keys drag from place to place; the page follows it. */
import type { Frame } from './chart.ts';
import { draw } from './svg.ts';
import { showTip, type Tip } from './tip.ts';

export interface Cursor {
  /** Where the line stands first. Another value moves it; while it is dragged the chart keeps its place itself. */
  readonly at: number;
  /** What dragging it changes, for a screen reader. */
  readonly label: string;
  /** Called for every place the line reaches, also in the middle of a drag. */
  readonly onMove: (index: number) => void;
}

export interface CursorPlot {
  readonly count: number;
  readonly left: number;
  readonly right: number;
  readonly top: number;
  readonly bottom: number;
  /** The middle of the place at `index`, and the place nearest to `x`. */
  readonly middle: (index: number) => number;
  readonly nearest: (x: number) => number;
  readonly tip: (index: number) => Tip;
}

interface Kept {
  given: number;
  at: number;
  /** Follows the pointer in the painting that is on the page now, so a repaint does not end a drag. */
  follow: (event: PointerEvent) => void;
}

const KNOB = 5;

export function drawCursor(svg: SVGSVGElement, frame: Frame, { at, label, onMove }: Cursor, plot: CursorPlot): void {
  const { count, left, right, top, bottom, middle, nearest, tip } = plot;
  const kept = frame.keep<Kept>('cursor', () => ({ given: at, at, follow: () => undefined }));
  if (kept.value.given !== at) kept.value = { ...kept.value, given: at, at };
  const line = draw(svg, 'g', { class: 'pc-chart-cursor' });
  draw(line, 'line', { x1: 0, x2: 0, y1: top, y2: bottom });
  draw(line, 'circle', { r: KNOB, cy: top });
  const stand = (index: number) => line.setAttribute('transform', `translate(${middle(index)},0)`);
  const start = Math.max(0, Math.min(count - 1, kept.value.at));
  stand(start);
  const hit = draw(svg, 'rect', {
    class: 'pc-chart-hit pc-chart-reader pc-chart-drag',
    x: left,
    y: 0,
    width: Math.max(0, right - left),
    height: bottom,
  });
  frame.marks.read(hit, {
    label,
    row: 0,
    count,
    start,
    leave: () => undefined,
    read: (index) => {
      stand(index);
      if (index !== kept.value.at) {
        kept.value.at = index;
        onMove(index);
      }
      const box = svg.getBoundingClientRect();
      return { tip: tip(index), at: { x: box.left + middle(index), y: box.top + top } };
    },
  });
  const under = (event: PointerEvent) => nearest(event.clientX - svg.getBoundingClientRect().left);
  kept.value.follow = (event) => frame.marks.point(hit, under(event), { x: event.clientX, y: event.clientY });
  hit.addEventListener('pointermove', (event) => {
    if (event.buttons === 0) showTip(tip(under(event)), { x: event.clientX, y: event.clientY });
  });
  hit.addEventListener('pointerdown', (event) => {
    if (event.button !== 0) return;
    const dragged = (next: PointerEvent) => kept.value.follow(next);
    // The hand may leave the chart while it drags: the text it crosses is not selected.
    const select = (start: Event) => start.preventDefault();
    const dropped = () => {
      window.removeEventListener('selectstart', select);
      window.removeEventListener('pointermove', dragged);
      window.removeEventListener('pointerup', dropped);
      window.removeEventListener('pointercancel', dropped);
    };
    window.addEventListener('selectstart', select);
    window.addEventListener('pointermove', dragged);
    window.addEventListener('pointerup', dropped);
    window.addEventListener('pointercancel', dropped);
    dragged(event);
  });
}
