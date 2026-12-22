/**
 * A chart on the page: `mountChart` paints a drawing at its host's width and paints it again when the width or the
 * drawing changes. A drawing is a plain value (`columns({...})`, `timeline({...})`), so the framework-free pages and
 * the React ones (`@ziyixi/ui-charts/react`) use the same charts.
 */
import { el } from '@ziyixi/ui-dom';
import { Marks } from './marks.ts';
import { draw } from './svg.ts';
import { hideTip } from './tip.ts';

/** What a drawing paints with. */
export interface Frame {
  /** The width to fill, in pixels. */
  readonly width: number;
  /** The chart's box; an HTML drawing adds its elements here. */
  readonly root: HTMLElement;
  readonly marks: Marks;
  /** The drawing's SVG, as wide as the frame. */
  svg: (height: number) => SVGSVGElement;
  /** A value that outlives repaints (the zoom). */
  keep: <T>(key: string, first: () => T) => { value: T };
  /** An element id no other chart on the page has (clip paths). */
  id: (name: string) => string;
}

export interface Drawing {
  /** What the chart shows, for a screen reader. */
  readonly label: string;
  /** Narrower than this, the chart scrolls sideways instead of squeezing. */
  readonly minWidth?: number;
  readonly paint: (frame: Frame) => void;
}

export interface ChartView {
  update: (drawing: Drawing) => void;
  destroy: () => void;
}

let mounted = 0;

/** Without a layout engine (jsdom), charts paint at this width. */
const UNMEASURED = 720;

function measure(host: HTMLElement): number {
  return typeof ResizeObserver === 'undefined' ? UNMEASURED : Math.floor(host.clientWidth);
}

export function mountChart(host: HTMLElement, first?: Drawing): ChartView {
  let drawing = first;
  let width = 0;
  const marks = new Marks();
  const serial = (mounted += 1);
  const kept = new Map<string, { value: unknown }>();
  host.classList.add('pc-chart');

  const paint = () => {
    if (drawing === undefined || width <= 0) return;
    const { label, minWidth = 0 } = drawing;
    const focused = marks.focused();
    hideTip();
    marks.clear();
    const root = el('div', { class: 'pc-chart-paper', role: 'group', 'aria-label': label });
    const wide = Math.max(width, minWidth);
    if (wide > width) root.style.width = `${wide}px`;
    host.replaceChildren(root);
    drawing.paint({
      width: wide,
      root,
      marks,
      svg: (height) => draw(root, 'svg', { width: wide, height, viewBox: `0 0 ${wide} ${height}` }),
      keep: <T>(key: string, make: () => T) => {
        let box = kept.get(key) as { value: T } | undefined;
        if (box === undefined) kept.set(key, (box = { value: make() }));
        return box;
      },
      id: (name) => `pc-chart-${serial}-${name}`,
    });
    marks.ready();
    if (focused >= 0) marks.focus(focused);
  };

  const resized = () => {
    const next = measure(host);
    // Hidden (a closed tab): keep the last painting and wait for a width.
    if (next <= 0 || next === width) return;
    width = next;
    paint();
  };
  const observer = typeof ResizeObserver === 'undefined' ? null : new ResizeObserver(resized);
  observer?.observe(host);
  resized();
  return {
    update: (next) => {
      if (next === drawing) return;
      drawing = next;
      paint();
    },
    destroy: () => {
      observer?.disconnect();
      hideTip();
      host.replaceChildren();
    },
  };
}
