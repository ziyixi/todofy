/**
 * What happened over a stretch of time: lines above (load), lanes below (who was running), on one axis. A reading line
 * follows the pointer through both, a run opens its detail, and the axis zooms (the buttons, a pinch, ctrl + wheel) and
 * drags once zoomed.
 */
import { bisectCenter, max, min } from 'd3-array';
import { scaleLinear, scaleTime, type ScaleLinear, type ScaleTime } from 'd3-scale';
import { select } from 'd3-selection';
import { area, line } from 'd3-shape';
import { zoom, zoomIdentity, type D3ZoomEvent, type ZoomTransform } from 'd3-zoom';
import { el } from '@ziyixi/ui-dom';
import { clock, count, moment, monthDay, PLOT_TOP, valueLines, valueTicks } from './axis.ts';
import type { Drawing, Frame } from './chart.ts';
import { rowTops } from './grid.ts';
import { legend } from './page.ts';
import { draw, ink, rowName, seriesColour, textWidth, type Colour } from './svg.ts';
import type { Tip } from './tip.ts';

export interface TimelineSeries {
  readonly name: string;
  /** One value per moment of `lines.at`; null leaves a gap. */
  readonly values: readonly (number | null)[];
  readonly colour?: Colour;
  /** Tints the ground under the line. */
  readonly area?: boolean;
}

export interface TimelineLines {
  readonly at: readonly number[];
  readonly series: readonly TimelineSeries[];
  readonly height?: number;
  readonly max?: number;
  readonly format?: (value: number) => string;
  /** Opens a moment. */
  readonly pick?: (index: number) => void;
  /** The page has a legend for the lines, so a narrow chart draws none of its own. */
  readonly named?: boolean;
}

/** One run in a lane: a bar from `from` to `to`, or a dot when it is one moment. */
export interface TimelineRun {
  readonly from: number;
  readonly to: number;
  readonly colour?: Colour;
  readonly tip: Tip;
  /** A dot's radius; bigger is more. */
  readonly size?: number;
  /** A diamond says "went wrong" by shape as well as colour. */
  readonly shape?: 'dot' | 'diamond';
  readonly pick?: () => void;
}

export interface TimelineLane {
  readonly name: string;
  /** What it belongs to; lanes of one group stand together, its name once beside the first and a gap after the last. */
  readonly group?: string;
  readonly runs: readonly TimelineRun[];
  /** A word at the right edge (11 次). */
  readonly note?: string;
  readonly pick?: () => void;
}

export interface TimelineOptions {
  readonly label: string;
  readonly from: number;
  readonly to: number;
  /** `time` (default): milliseconds, read in the browser's clock. `number`: any count, such as minutes. */
  readonly axis?: 'time' | 'number';
  readonly tick?: (value: number) => string;
  readonly lines?: TimelineLines;
  readonly lanes?: readonly TimelineLane[];
  readonly laneHeight?: number;
  readonly zoom?: boolean;
  readonly minWidth?: number;
}

type Axis = ScaleTime<number, number> | ScaleLinear<number, number>;

interface Layout {
  readonly left: number;
  readonly right: number;
  /** Where the lines end and the lanes begin. */
  readonly plotBottom: number;
  /** The middle of each lane, and the room the groups' names take before the lanes'. */
  readonly middles: readonly number[];
  readonly grouped: number;
  readonly bottom: number;
  readonly height: number;
}

const AXIS_ROW = 24;
const DAY = 86_400_000;
const DEEPEST = 24;
/** Narrower than this, the lines have their names over the chart instead of at their right ends. */
const WORDY = 560;

function layout(options: TimelineOptions, width: number): Layout {
  const { lines, lanes = [], laneHeight = 24 } = options;
  const names = lanes.map((lane) => textWidth(lane.name));
  const values = lines === undefined ? [] : [textWidth((lines.format ?? count)(lines.max ?? 100), 11)];
  // The zoom buttons stand under the lane names.
  const least = options.zoom === true ? 62 : 28;
  const grouped = Math.max(0, ...lanes.map(({ group }) => (group === undefined ? 0 : textWidth(group, 11) + 10)));
  const left = Math.min(
    width * (grouped > 0 ? 0.39 : 0.3),
    Math.max(least, grouped + Math.max(0, ...names), ...values) + 10,
  );
  const ends = lines?.series.map((each) => textWidth(`${endValue(each, lines)} ${each.name}`) + 14) ?? [];
  const notes = lanes.map((lane) => (lane.note === undefined ? 0 : textWidth(lane.note, 11) + 10));
  const right = width - Math.max(8, ...(width < WORDY ? [] : ends), ...notes);
  const plotBottom = lines === undefined ? 0 : (lines.height ?? 170);
  const laneTop = lines === undefined ? 2 : plotBottom + 8;
  const { tops, bottom } = rowTops(lanes, laneHeight);
  const middles = tops.map((top) => laneTop + top + laneHeight / 2);
  return { left, right, plotBottom, middles, grouped, bottom: laneTop + bottom, height: laneTop + bottom + AXIS_ROW };
}

function endValue(series: TimelineSeries, lines: TimelineLines): string {
  const last = series.values.findLast((value) => value !== null);
  return last == null ? '' : (lines.format ?? count)(last);
}

/** The value scale of the lines, and what they read in the tip. */
const valuesOf = (lines: TimelineLines) => lines.series.flatMap(({ values }) => values.filter((each) => each !== null));

function valueScale(lines: TimelineLines, plotBottom: number): ScaleLinear<number, number> {
  const values = valuesOf(lines);
  const low = Math.min(0, min(values) ?? 0);
  const top = lines.max ?? max(values) ?? 1;
  const scale = scaleLinear([low, top === low ? low + 1 : top], [plotBottom, PLOT_TOP]);
  return lines.max === undefined ? scale.nice(3) : scale;
}

function paintLines(body: SVGElement, lines: TimelineLines, x: Axis, y: ScaleLinear<number, number>): void {
  const [low = 0, high = 0] = y.domain();
  // The ground under a line reaches 0, or the edge of an axis that does not hold it.
  const ground0 = y(Math.min(Math.max(0, low), high));
  const at = (index: number) => x(lines.at[index] ?? 0);
  lines.series.forEach((series, place) => {
    const colour = ink(series.colour ?? seriesColour(place));
    const known = (value: number | null) => value !== null;
    if (series.area === true) {
      const ground = area<number | null>()
        .defined(known)
        .x((_, index) => at(index))
        .y0(ground0)
        .y1((value) => y(value ?? 0));
      draw(body, 'path', { d: ground(series.values) ?? '', fill: colour, class: 'pc-chart-ground' });
    }
    const curve = line<number | null>()
      .defined(known)
      .x((_, index) => at(index))
      .y((value) => y(value ?? 0));
    draw(body, 'path', { d: curve(series.values) ?? '', stroke: colour, class: 'pc-chart-line' });
  });
}

/** Each line's last value and name beside its end, nudged apart where they would touch. */
function endLabels(svg: SVGElement, lines: TimelineLines, x: Axis, y: (value: number) => number): void {
  const ends = lines.series
    .map((series, place) => ({ series, place, last: series.values.findLastIndex((value) => value !== null) }))
    .filter(({ last }) => last >= 0)
    .map(({ series, place, last }) => ({
      series,
      place,
      right: x(lines.at[last] ?? 0),
      at: y(series.values[last] ?? 0),
    }))
    .sort((a, b) => a.at - b.at);
  let floor = 0;
  for (const { series, place, right, at } of ends) {
    draw(svg, 'circle', {
      cx: right,
      cy: at,
      r: 4,
      fill: ink(series.colour ?? seriesColour(place)),
      class: 'pc-chart-end',
    });
    const line_ = Math.max(floor, at);
    floor = line_ + 15;
    const label = draw(svg, 'text', { x: right + 9, y: line_ + 4 });
    draw(label, 'tspan', { class: 'pc-chart-strong' }, endValue(series, lines));
    draw(label, 'tspan', { dx: 4 }, series.name);
  }
}

const DOT = 4.5;

/** The one-moment runs of a lane whose dots would touch their neighbour's at this zoom. */
function crowdedRuns(runs: readonly TimelineRun[], x: Axis): ReadonlySet<TimelineRun> {
  const dots = runs.filter((run) => run.to <= run.from).toSorted((a, b) => a.from - b.from);
  const crowded = new Set<TimelineRun>();
  dots.forEach((dot, index) => {
    const next = dots[index + 1];
    if (next !== undefined && x(next.from) - x(dot.from) < (dot.size ?? DOT) + (next.size ?? DOT)) {
      crowded.add(dot).add(next);
    }
  });
  return crowded;
}

/** Which of two runs lies on top: a quiet band under everything, what went wrong over the dots around it. */
const depth = (run: TimelineRun): number => (run.shape === 'diamond' ? 2 : run.colour === 'ok-soft' ? 0 : 1);

function runShape(parent: SVGElement, run: TimelineRun, x: Axis, middle: number, crowded: boolean): SVGElement {
  const group = draw(parent, 'g', { class: 'pc-chart-run' });
  // A band ends where the lanes do; a dot may stand on the edge.
  const [start = 0, end = 0] = run.to > run.from ? x.range() : [-Infinity, Infinity];
  const from = Math.max(start, x(run.from));
  const to = Math.min(end, x(run.to));
  const fill = ink(run.colour ?? 1);
  if (run.to > run.from) {
    draw(group, 'rect', {
      class: 'pc-chart-hit',
      x: from - 2,
      y: middle - 11,
      width: Math.max(8, to - from + 4),
      height: 22,
    });
    draw(group, 'rect', { x: from, y: middle - 5.5, width: Math.max(4, to - from), height: 11, rx: 3, fill });
    return group;
  }
  const radius = run.size ?? DOT;
  draw(group, 'circle', { class: 'pc-chart-hit', cx: from, cy: middle, r: Math.max(11, radius + 3) });
  if (run.shape === 'diamond') {
    draw(group, 'path', { d: `M${from},${middle - 6}l6,6l-6,6l-6,-6Z`, fill, class: 'pc-chart-end' });
  } else {
    draw(group, 'circle', {
      cx: from,
      cy: middle,
      // As wide as a dot looks inside its ring.
      r: crowded ? radius - 1 : radius,
      fill,
      class: crowded ? 'pc-chart-crowded' : 'pc-chart-end',
    });
  }
  return group;
}

function paintLanes(options: TimelineOptions, frame: Frame, svg: SVGElement, place: Layout): void {
  const { lanes = [] } = options;
  lanes.forEach((lane, row) => {
    const middle = place.middles[row] ?? 0;
    draw(svg, 'line', { x1: place.left, x2: place.right, y1: middle, y2: middle, class: 'pc-chart-rail' });
    if (lane.group !== undefined && lane.group !== lanes[row - 1]?.group)
      draw(svg, 'text', { x: 0, y: middle + 4, class: 'pc-chart-group' }, lane.group);
    const name = rowName(svg, lane.name, middle + 4, place.left - place.grouped - 8, place.grouped);
    if (lane.pick !== undefined) {
      frame.marks.add(name, { tip: { title: lane.name }, at: [-1, row + 1], pick: lane.pick });
    }
    if (lane.note !== undefined) {
      draw(svg, 'text', { x: frame.width, y: middle + 4, 'text-anchor': 'end' }, lane.note);
    }
  });
}

function paintRuns(options: TimelineOptions, frame: Frame, body: SVGElement, x: Axis, place: Layout): void {
  (options.lanes ?? []).forEach((lane, row) => {
    const middle = place.middles[row] ?? 0;
    const crowded = crowdedRuns(lane.runs, x);
    const runs = lane.runs.toSorted((a, b) => depth(a) - depth(b));
    runs.forEach((run) => {
      if (run.to < (x.domain()[0] ?? 0).valueOf() || run.from > (x.domain()[1] ?? 0).valueOf()) return;
      const shape = runShape(body, run, x, middle, crowded.has(run));
      frame.marks.add(shape, {
        tip: run.tip,
        at: [run.from, row + 1],
        ...(run.pick === undefined ? {} : { pick: run.pick }),
      });
    });
  });
}

function tickText(options: TimelineOptions, x: Axis): (value: number) => string {
  if (options.tick !== undefined) return options.tick;
  if (options.axis === 'number') return count;
  const [from, to] = x.domain();
  return (to ?? 0).valueOf() - (from ?? 0).valueOf() > 3 * DAY ? monthDay : moment;
}

/** The moments the axis names: fewer when their labels would touch, since a time scale rounds the wanted number up. */
function timeTicks(x: Axis, text: (value: number) => string, width: number): number[] {
  for (let wanted = Math.min(12, Math.max(2, Math.floor(width / 72))); ; wanted -= 1) {
    const ticks = x.ticks(wanted).map((tick) => tick.valueOf());
    const widest = max(ticks, (tick) => textWidth(text(tick), 11)) ?? 0;
    if (wanted <= 1 || ticks.length * (widest + 12) <= width) return ticks;
  }
}

function timeLines(svg: SVGElement, options: TimelineOptions, x: Axis, place: Layout): void {
  const text = tickText(options, x);
  let last = '';
  for (const value of timeTicks(x, text, place.right - place.left)) {
    const label = text(value);
    if (label === last) continue;
    last = label;
    const at = x(value);
    draw(svg, 'line', { x1: at, x2: at, y1: PLOT_TOP, y2: place.bottom, class: 'pc-chart-grid' });
    const half = textWidth(label, 11) / 2;
    draw(svg, 'text', { x: Math.min(at, place.right - half + 6), y: place.height - 6, 'text-anchor': 'middle' }, label);
  }
}

/** The reading line over the lines, driven by the pointer or by the left and right arrows. */
function paintReader(
  options: TimelineOptions,
  frame: Frame,
  { svg, content }: Pick<Picture, 'svg' | 'content'>,
  x: Axis,
  place: Layout,
): void {
  const { lines, lanes = [] } = options;
  if (lines === undefined || lines.at.length === 0) return;
  const format = lines.format ?? count;
  const hit = draw(content, 'rect', {
    class: 'pc-chart-hit pc-chart-reader',
    x: place.left,
    y: PLOT_TOP,
    width: Math.max(0, place.right - place.left),
    height: Math.max(0, place.plotBottom - PLOT_TOP),
  });
  const cross = draw(content, 'line', {
    y1: PLOT_TOP,
    y2: place.bottom,
    class: 'pc-chart-cross',
    visibility: 'hidden',
  });
  const title = options.axis === 'number' ? tickText(options, x) : (ms: number) => `${monthDay(ms)} ${clock(ms)}`;
  frame.marks.read(hit, {
    label: `${options.label}，左右键逐点读`,
    row: 0,
    count: lines.at.length,
    start: lines.at.length - 1,
    leave: () => cross.setAttribute('visibility', 'hidden'),
    ...(lines.pick === undefined ? {} : { pick: lines.pick }),
    read: (index) => {
      const moment_ = lines.at[index] ?? 0;
      const at = x(moment_);
      cross.setAttribute('x1', String(at));
      cross.setAttribute('x2', String(at));
      cross.setAttribute('visibility', 'visible');
      const box = svg.getBoundingClientRect();
      const running = lanes.flatMap((lane) =>
        lane.runs
          .filter((run) => run.to > run.from && run.from <= moment_ && run.to >= moment_)
          .map((run) => ({ name: '在跑', value: lane.name, colour: run.colour ?? (1 as const) })),
      );
      const rows = lines.series.map((series, place_) => {
        const value = series.values[index] ?? null;
        const colour = series.colour ?? seriesColour(place_);
        return { name: series.name, value: value === null ? '没有记录' : format(value), colour };
      });
      return { tip: { title: title(moment_), rows: [...rows, ...running] }, at: { x: box.left + at, y: box.top + 40 } };
    },
  });
  frame.marks.follow(hit, (event) =>
    bisectCenter(lines.at, x.invert(event.clientX - svg.getBoundingClientRect().left).valueOf()),
  );
}

/** The names of several lines, for a chart without room for them at the lines' ends. */
function lineNames(lines: TimelineLines | undefined, frame: Frame): void {
  if (lines === undefined || lines.named === true || lines.series.length < 2 || frame.width >= WORDY) return;
  const names = legend(
    lines.series.map(({ name, colour }, index) => ({ name, colour: colour ?? seriesColour(index) })),
  );
  frame.root.append(names);
}

function zoomButtons(frame: Frame, by: (factor: number) => void): void {
  const box = el('div', { class: 'pc-chart-zoom', role: 'group', 'aria-label': '缩放时间' });
  const add = (glyph: string, name: string, factor: number) => {
    const node = el('button', { type: 'button', class: 'pc-icon-btn', 'data-size': 's', 'aria-label': name }, glyph);
    node.addEventListener('click', () => by(factor));
    box.append(node);
  };
  add('−', '看更长一段', 1 / 1.8);
  add('+', '放大', 1.8);
  frame.root.append(box);
}

/** Everything that moves with the zoom, painted into `content`. */
function paintContent(options: TimelineOptions, frame: Frame, picture: Picture, x: Axis): void {
  const { svg, content, place, clip } = picture;
  const { lines } = options;
  const y = lines === undefined ? null : valueScale(lines, place.plotBottom);
  if (lines !== undefined && y !== null) {
    const { left, right } = place;
    const ticks = valueTicks(y, valuesOf(lines));
    valueLines(content, { ticks, y, left, right, format: lines.format ?? count });
  }
  timeLines(content, options, x, place);
  paintLanes(options, frame, content, place);
  if (lines !== undefined && y !== null) {
    paintLines(draw(content, 'g', { 'clip-path': `url(#${clip})` }), lines, x, y);
    if (frame.width >= WORDY && x(lines.at.at(-1) ?? 0) <= place.right + 1) endLabels(content, lines, x, y);
    paintReader(options, frame, { svg, content }, x, place);
  }
  paintRuns(options, frame, draw(content, 'g', { 'clip-path': `url(#${clip})` }), x, place);
}

interface Picture {
  readonly svg: SVGSVGElement;
  readonly content: SVGElement;
  readonly place: Layout;
  readonly clip: string;
}

function paint(options: TimelineOptions, frame: Frame): void {
  const place = layout(options, frame.width);
  const { left, right, height } = place;
  const range: [number, number] = [left, right];
  const span: [number, number] = [options.from, options.to];
  lineNames(options.lines, frame);
  const whole: Axis = options.axis === 'number' ? scaleLinear(span, range) : scaleTime(span, range);
  const svg = frame.svg(height);
  const clip = frame.id('window');
  const window_ = draw(draw(svg, 'defs'), 'clipPath', { id: clip });
  draw(window_, 'rect', { x: left - 7, y: 0, width: Math.max(0, right - left + 14), height });
  if (options.zoom !== true) {
    paintContent(options, frame, { svg, content: draw(svg, 'g'), place, clip }, whole);
    return;
  }
  const kept = frame.keep<ZoomTransform>('zoom', () => zoomIdentity);
  const previous = frame.keep('zoom-range', () => range);
  const [start, end] = previous.value;
  if (kept.value.k > 1 && end > start && (left !== start || right !== end)) {
    // Keep the same fraction of the time axis at the left edge even when the margins change.
    const { k, y } = kept.value;
    const from = (kept.value.invertX(start) - start) / (end - start);
    const offset = Math.max(0, Math.min(1 - 1 / k, from)) * (right - left);
    kept.value = zoomIdentity.translate(left - k * (left + offset), y).scale(k);
  }
  previous.value = range;
  let content = draw(svg, 'g');
  /** The content a finger is resting on: its touch events stop if it leaves the page, so it is hidden instead. */
  let held: SVGElement | null = null;
  const render = () => {
    const old = content;
    const focused = frame.marks.focused();
    content = draw(svg, 'g');
    frame.marks.clear();
    paintContent(options, frame, { svg, content, place, clip }, kept.value.rescaleX(whole));
    if (old === held) old.setAttribute('display', 'none');
    else old.remove();
    svg.toggleAttribute('data-zoomed', kept.value.k > 1);
    frame.marks.ready();
    if (focused >= 0) frame.marks.focus(focused);
  };
  const by = zoomable(svg, place, kept, {
    start: () => (held = content),
    zoom: render,
    end: () => {
      if (held !== null && held !== content) held.remove();
      held = null;
    },
  });
  zoomButtons(frame, by);
  render();
}

interface ZoomSteps {
  readonly start: () => void;
  readonly zoom: () => void;
  readonly end: () => void;
}

/** Puts the zoom on the chart and hands back what the buttons call. */
function zoomable(
  svg: SVGSVGElement,
  place: Layout,
  kept: { value: ZoomTransform },
  steps: ZoomSteps,
): (factor: number) => void {
  const extent: [[number, number], [number, number]] = [
    [place.left, 0],
    [place.right, place.height],
  ];
  const behaviour = zoom<SVGSVGElement, unknown>()
    .scaleExtent([1, DEEPEST])
    .extent(extent)
    .translateExtent(extent)
    // A plain wheel scrolls the page and one finger moves it; a drag only pans a chart that is zoomed in.
    .filter((event: WheelEvent | MouseEvent | TouchEvent) => {
      if (event.type === 'wheel') return event.ctrlKey || event.metaKey;
      if ('touches' in event) return event.touches.length > 1 || kept.value.k > 1;
      return kept.value.k > 1 && event.button === 0;
    })
    .on('start', steps.start)
    .on('zoom', (event: D3ZoomEvent<SVGSVGElement, unknown>) => {
      // Back out all the way, rounding would leave what stands on an edge just outside it.
      kept.value = event.transform.k < 1.0001 ? zoomIdentity : event.transform;
      steps.zoom();
    })
    .on('end', steps.end);
  const chart = select(svg);
  chart.property('__zoom', kept.value);
  chart.call(behaviour).on('dblclick.zoom', null);
  return (factor) => behaviour.scaleBy(chart, factor);
}

export function timeline(options: TimelineOptions): Drawing {
  return {
    label: options.label,
    ...(options.minWidth === undefined ? {} : { minWidth: options.minWidth }),
    paint: (frame) => paint(options, frame),
  };
}
