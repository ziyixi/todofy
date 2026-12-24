/**
 * Everything kept, and the part of it the page reads: columns of the chosen time over a strip of the whole time, whose
 * window is dragged the way a stock chart's is. Dragging an edge makes it longer or shorter, dragging its middle moves
 * it, dragging beside it chooses a new one, and a column of the chart above opens to that day alone.
 */
import { max, sum } from 'd3-array';
import { scaleLinear, scaleTime } from 'd3-scale';
import { clock, monthDay } from './axis.ts';
import type { Drawing, Frame } from './chart.ts';
import { columns, cutAt, type ColumnSeries, type ColumnsOptions } from './columns.ts';
import { DAY, dayWords, HOUR, spanWords, type Span } from './range.ts';
import { draw, textWidth } from './svg.ts';

export interface HistoryBins {
  /** Where each part of the time begins, in ms, in order and next to each other. */
  readonly at: readonly number[];
  /** Where the last part ends. */
  readonly to: number;
  readonly series: readonly ColumnSeries[];
}

export interface HistoryOptions extends HistoryBins, Pick<ColumnsOptions, 'cut' | 'figures'> {
  readonly label: string;
  /** The time the page reads now; null for all of it. */
  readonly window: Span | null;
  /** Called when another time is chosen: once, when the hand lets go. */
  readonly onWindow: (window: Span) => void;
  /** The chosen time in finer parts (the hours of a day), when the page has them. */
  readonly detail?: HistoryBins;
  /** The height of the columns; the strip adds its own. */
  readonly height?: number;
  readonly format?: (value: number) => string;
  /** Opens the detail of a column. Left out, a column narrows the time to itself. */
  readonly pick?: (span: Span) => void;
  /**
   * Called as the columns are painted with how many parts one of them holds: 1, or more when a long time puts days
   * together. Words beside the chart that say what a column is follow it.
   */
  readonly onGrain?: (parts: number) => void;
  /** The moment the page's detail is about (a day's start): its column stands out. */
  readonly selected?: number;
}

const STRIP = 34;
const MONTHS = 16;
const GAP = 10;
/** The room of an edge for a finger, half of it inside the window. */
const GRIP = 22;
/** A narrower window is dragged by its middle, its edges by what lies beside it. */
const NARROW = 2 * GRIP;
/** Narrower columns are put together: days into weeks, hours into parts of a day. */
const THINNEST = 5;
const TOGETHER = { days: [1, 7, 28, 91], hours: [1, 3, 6, 12, 24] } as const;

/** The parts that stand in `span`, put together until each is wide enough to be seen and hit. */
function inside(
  { at, to, series }: HistoryBins,
  [from, until]: Span,
  width: number,
): HistoryBins & { readonly together: number } {
  const first = at.findIndex((start) => start >= from);
  const kept = at.filter((start) => start >= from && start < until);
  if (first < 0 || kept.length === 0)
    return { at: [], to, series: series.map((each) => ({ ...each, values: [] })), together: 1 };
  const steps = (kept[1] ?? to) - (kept[0] ?? 0) >= 20 * HOUR ? TOGETHER.days : TOGETHER.hours;
  const together = steps.find((size) => (width * size) / kept.length >= THINNEST) ?? steps.at(-1) ?? 1;
  // Counted from the end, so the newest part is whole.
  const starts = kept.map((_, index) => index).filter((index) => (kept.length - index) % together === 0 || index === 0);
  const joined = (values: ColumnSeries['values']) =>
    starts.map((start, place) => {
      const part = values.slice(first + start, first + (starts[place + 1] ?? kept.length));
      return part.every((value) => value == null) ? null : sum(part, (value) => value ?? 0);
    });
  return {
    at: starts.map((index) => kept[index] ?? 0),
    to: Math.min(until, at[first + kept.length] ?? to),
    series: series.map((each) => ({ ...each, values: joined(each.values) })),
    together,
  };
}

function within([from, to]: Span, ms: number | undefined): boolean {
  return ms !== undefined && ms >= from && ms < to;
}

/** What stands under a column: its day, or its hour within a day. */
function footWords(start: number, whole: Span): string {
  return whole[1] - whole[0] <= 2 * DAY ? clock(start) : monthDay(start);
}

function drawColumns(options: HistoryOptions, frame: Frame, box: HTMLElement, span: Span, settled: boolean): void {
  const { label, height = 150, format, detail, cut = false, figures = false } = options;
  const shown = inside(settled && detail !== undefined ? detail : options, span, frame.width);
  const ends = (index: number): Span => [shown.at[index] ?? 0, shown.at[index + 1] ?? shown.to];
  // The one part left cannot be opened further by narrowing to it.
  const narrows = shown.at.length > 1 ? options.onWindow : undefined;
  const pick = options.pick ?? narrows;
  const selected = shown.at.findIndex((_, index) => within(ends(index), options.selected));
  columns({
    ...{ label, height, cut, figures },
    at: shown.at.map((start) => footWords(start, span)),
    title: (index) => spanWords(ends(index)),
    series: shown.series,
    ...(format === undefined ? {} : { format }),
    ...(pick === undefined ? {} : { pick: (index) => pick(ends(index)) }),
    ...(selected < 0 ? {} : { selected }),
  }).paint({
    ...frame,
    root: box,
    svg: (tall) => draw(box, 'svg', { width: frame.width, height: tall, viewBox: `0 0 ${frame.width} ${tall}` }),
  });
  options.onGrain?.(shown.together);
}

interface Strip {
  /** Where the parts begin, and where the last one ends: a window's edges stand on these. */
  readonly edges: readonly number[];
  readonly x: (ms: number) => number;
  readonly nearest: (x: number) => number;
}

/** The whole time as a low skyline with the months under it. */
function drawStrip(svg: SVGSVGElement, options: HistoryOptions, strip: Strip, width: number): void {
  const { at, series } = options;
  const { edges, x } = strip;
  draw(svg, 'rect', { x: 0, y: 0, width, height: STRIP, rx: 4, class: 'pc-history-ground' });
  const totals = at.map((_, index) => sum(series, (each) => each.values[index] ?? 0));
  const cut = options.cut === true ? cutAt(totals) : undefined;
  const y = scaleLinear([0, cut ?? (max(totals) || 1)], [STRIP - 1, 5]).clamp(true);
  const skyline = totals
    .map((total, index) => `L${x(edges[index] ?? 0)},${y(total)}L${x(edges[index + 1] ?? 0)},${y(total)}`)
    .join('');
  draw(svg, 'path', { d: `M0,${STRIP - 1}${skyline}L${width},${STRIP - 1}Z`, class: 'pc-history-skyline' });
  const time = scaleTime([edges[0] ?? 0, edges.at(-1) ?? 1], [0, width]);
  let free = 0;
  for (const tick of time.ticks(Math.max(2, Math.floor(width / 110)))) {
    const text = tickWords(tick);
    const left = time(tick);
    if (left < free || left + textWidth(text, 11) > width) continue;
    draw(svg, 'line', { x1: left, x2: left, y1: STRIP, y2: STRIP + 4, class: 'pc-chart-rail' });
    draw(svg, 'text', { x: left + 4, y: STRIP + MONTHS - 3 }, text);
    free = left + textWidth(text, 11) + 14;
  }
}

/** A year at its start, a month at its, then the day, then the hour. */
function tickWords(tick: Date): string {
  if (tick.getHours() !== 0 || tick.getMinutes() !== 0) return clock(tick.getTime());
  if (tick.getDate() !== 1) return monthDay(tick.getTime());
  return tick.getMonth() === 0 ? `${tick.getFullYear()} 年` : `${tick.getMonth() + 1} 月`;
}

type Hold = 'start' | 'end' | 'move' | 'new';

/** What a drag that began at `origin` with the window at `was` makes of it once the hand is at `x`. */
function dragged(
  strip: Strip,
  hold: Hold,
  was: readonly [number, number],
  origin: number,
  x: number,
): [number, number] {
  const last = strip.edges.length - 1;
  const [start, end] = was;
  const here = strip.nearest(x);
  if (hold === 'start') return [Math.min(here, end - 1), end];
  if (hold === 'end') return [start, Math.max(here, start + 1)];
  if (hold === 'move') {
    const by = Math.max(-start, Math.min(last - end, here - strip.nearest(origin)));
    return [start + by, end + by];
  }
  const from = strip.nearest(origin);
  if (here !== from) return [Math.min(from, here), Math.max(from, here)];
  return from === last ? [last - 1, last] : [from, from + 1];
}

/** The window over the strip: what is outside it is paler, and each edge has a grip. */
function drawWindow(svg: SVGSVGElement, width: number) {
  const before = draw(svg, 'rect', { x: 0, y: 0, height: STRIP, class: 'pc-history-outside' });
  const after = draw(svg, 'rect', { y: 0, height: STRIP, class: 'pc-history-outside' });
  const body = draw(svg, 'rect', { y: 0.5, height: STRIP - 1, rx: 3, class: 'pc-history-window' });
  const grip = () => {
    const group = draw(svg, 'g', { class: 'pc-history-grip' });
    draw(group, 'rect', { class: 'pc-chart-hit', y: 0, width: GRIP, height: STRIP });
    draw(group, 'rect', { class: 'pc-history-knob', y: STRIP / 2 - 9, width: 6, height: 18, rx: 3 });
    return group;
  };
  const [start, end] = [grip(), grip()];
  const place = (group: SVGGElement, hit: number, knob: number) => {
    group.firstElementChild?.setAttribute('x', String(hit));
    group.lastElementChild?.setAttribute('x', String(Math.max(0, Math.min(width - 6, knob - 3))));
  };
  const stand = (left: number, right: number) => {
    const wide = Math.max(2, right - left);
    before.setAttribute('width', String(Math.max(0, left)));
    after.setAttribute('x', String(right));
    after.setAttribute('width', String(Math.max(0, width - right)));
    body.setAttribute('x', String(left));
    body.setAttribute('width', String(wide));
    const within = wide < NARROW ? 0 : GRIP / 2;
    place(start, left - GRIP + within, left);
    place(end, right - within, right);
  };
  return { body, start, end, stand };
}

/** Follows the hand from a press on the strip until it lets go, also when it leaves the chart. */
function follow(press: PointerEvent, move: (event: PointerEvent) => void, done: (kept: boolean) => void): void {
  press.preventDefault();
  const moved = (event: PointerEvent) => {
    if (event.pointerId === press.pointerId) move(event);
  };
  const end = (event: PointerEvent) => {
    if (event.pointerId !== press.pointerId) return;
    window.removeEventListener('pointermove', moved);
    window.removeEventListener('pointerup', end);
    window.removeEventListener('pointercancel', end);
    done(event.type === 'pointerup');
  };
  window.addEventListener('pointermove', moved);
  window.addEventListener('pointerup', end);
  window.addEventListener('pointercancel', end);
}

function paint(options: HistoryOptions, frame: Frame): void {
  const { width, marks } = frame;
  const edges = [...options.at, options.to];
  const last = edges.length - 1;
  if (last < 1) return;
  const scale = scaleLinear([edges[0] ?? 0, edges[last] ?? 1], [0, width]);
  const nearest = (x: number) => nearestEdge(edges, scale.invert(x));
  const strip: Strip = { edges, x: scale, nearest };
  const given: [number, number] =
    options.window === null
      ? [0, last]
      : [nearestEdge(edges, options.window[0]), nearestEdge(edges, options.window[1])];
  if (given[0] >= given[1]) given[1] = Math.min(last, given[0] + 1);
  let chosen = given;
  const spanOf = ([start, end]: readonly [number, number]): Span => [edges[start] ?? 0, edges[end] ?? 0];

  const box = document.createElement('div');
  box.className = 'pc-history';
  frame.root.append(box);
  const svg = draw(frame.root, 'svg', { width, height: STRIP + MONTHS, class: 'pc-history-strip' });
  svg.style.marginTop = `${GAP}px`;
  drawStrip(svg, options, strip, width);
  const pane = drawWindow(svg, width);

  const show = (next: [number, number], settled: boolean) => {
    chosen = next;
    // A given time may begin within a day: the window stands where it is until a hand moves it from day to day.
    const span = options.window !== null && settled ? options.window : spanOf(next);
    pane.stand(Math.max(0, scale(span[0])), Math.min(width, scale(span[1])));
    box.replaceChildren();
    marks.clear(2);
    drawColumns(options, frame, box, span, settled);
    marks.ready();
  };
  const commit = () => {
    if (chosen[0] !== given[0] || chosen[1] !== given[1]) options.onWindow(spanOf(chosen));
    else if (chosen !== given) show(given, true);
  };

  const edge = (node: SVGGElement, which: 0 | 1) => {
    marks.read(node, {
      label: which === 0 ? '从哪天起' : '到哪天为止',
      row: 1 + which,
      count: last + 1,
      start: given[which],
      leave: () => undefined,
      read: (index) => {
        const next: [number, number] =
          which === 0 ? [Math.min(index, chosen[1] - 1), chosen[1]] : [chosen[0], Math.max(index, chosen[0] + 1)];
        if (next[which] !== chosen[which]) show(next, false);
        const at = svg.getBoundingClientRect();
        // The last day read is the one before the window's end.
        const day = which === 0 ? (edges[next[0]] ?? 0) : (edges[next[1]] ?? 0) - 1;
        return {
          tip: { title: which === 0 ? `从 ${dayWords(day)}` : `到 ${dayWords(day)}`, note: spanWords(spanOf(next)) },
          at: { x: at.left + scale(edges[next[which]] ?? 0), y: at.top },
        };
      },
    });
    node.addEventListener('keyup', commit);
  };
  edge(pane.start, 0);
  edge(pane.end, 1);

  /** What a press on `target` takes hold of. A window over everything cannot move: dragging in it chooses. */
  const holds = (target: EventTarget | null): Hold => {
    if (target instanceof Node && pane.start.contains(target)) return 'start';
    if (target instanceof Node && pane.end.contains(target)) return 'end';
    return target === pane.body && (chosen[0] > 0 || chosen[1] < last) ? 'move' : 'new';
  };
  svg.addEventListener('pointerdown', (press) => {
    if (press.button !== 0) return;
    const { left } = svg.getBoundingClientRect();
    const [hold, was, origin] = [holds(press.target), chosen, press.clientX - left];
    let moved = false;
    const drag = (event: PointerEvent) => {
      const x = event.clientX - left;
      moved ||= Math.abs(x - origin) > 3;
      if (!moved) return;
      const next = dragged(strip, hold, was, origin, x);
      if (next[0] !== chosen[0] || next[1] !== chosen[1]) show(next, false);
    };
    follow(press, drag, (kept) => {
      if (!kept) show(given, true);
      // A press beside the window, without a drag, brings the window there.
      else if (!moved && hold === 'new') {
        const middle = Math.floor((was[0] + was[1]) / 2);
        show(dragged(strip, 'move', was, scale(edges[middle] ?? 0), origin), false);
      }
      commit();
    });
  });
  show(given, true);
}

/** The edge nearest to `ms`. */
function nearestEdge(edges: readonly number[], ms: number): number {
  let best = 0;
  edges.forEach((at, index) => {
    if (Math.abs(at - ms) < Math.abs((edges[best] ?? 0) - ms)) best = index;
  });
  return best;
}

export function history(options: HistoryOptions): Drawing {
  return { label: options.label, paint: (frame) => paint(options, frame) };
}
