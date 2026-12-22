/** Columns over days or hours, stacked by series, with an optional limit line. A column opens its day. */
import { max, sum } from 'd3-array';
import { scaleBand, scaleLinear, type ScaleBand } from 'd3-scale';
import { count, footLabel, LABEL_ROW, PLOT_TOP, valueLines } from './axis.ts';
import type { Drawing, Frame } from './chart.ts';
import { draw, ink, seriesColour, textWidth, type Colour } from './svg.ts';
import type { Tip } from './tip.ts';

export interface ColumnSeries {
  readonly name: string;
  /** One value per column; null where nothing was recorded. */
  readonly values: readonly (number | null)[];
  readonly colour?: Colour;
}

export interface ColumnsOptions {
  readonly label: string;
  /** What stands under each column (12/21, 08). */
  readonly at: readonly string[];
  readonly series: readonly ColumnSeries[];
  readonly height?: number;
  readonly format?: (value: number) => string;
  /** The top of the scale when the data should not set it. */
  readonly max?: number;
  /** A dashed line at a limit or an average. */
  readonly reference?: { readonly value: number; readonly name: string };
  /** False draws the columns alone, for a small card. */
  readonly axis?: boolean;
  /** Label every n-th column, counted from the last. */
  readonly every?: number;
  readonly selected?: number;
  readonly pick?: (index: number) => void;
  /** Extra words for one column's tip (what happened that day). */
  readonly note?: (index: number) => string | undefined;
}

const WIDEST = 24;
const ROUND = 3;
const SEAM = 1.5;

/** A bar whose top corners are round. */
function cap(x: number, y: number, width: number, height: number): string {
  const r = Math.min(ROUND, height, width / 2);
  return `M${x},${y + height}V${y + r}Q${x},${y} ${x + r},${y}H${x + width - r}Q${x + width},${y} ${x + width},${y + r}V${y + height}Z`;
}

function columnTip(options: ColumnsOptions, index: number): Tip {
  const { series, format = count } = options;
  const recorded = series.filter((each) => each.values[index] != null);
  const rows = recorded.map((each) => ({
    name: series.length === 1 ? '' : each.name,
    value: format(each.values[index] ?? 0),
    ...(series.length === 1 ? {} : { colour: each.colour ?? seriesColour(series.indexOf(each)) }),
  }));
  const total = { name: '合计', value: format(sum(recorded, (each) => each.values[index] ?? 0)) };
  const note = recorded.length === 0 ? '没有记录' : options.note?.(index);
  return {
    title: options.at[index] ?? '',
    rows: rows.length > 1 ? [...rows, total] : rows,
    ...(note === undefined ? {} : { note }),
  };
}

interface Plot {
  readonly x: ScaleBand<number>;
  readonly y: (value: number) => number;
  readonly top: number;
  readonly bottom: number;
}

function stack(group: SVGElement, options: ColumnsOptions, index: number, { x, y, bottom }: Plot): void {
  const width = Math.min(WIDEST, x.bandwidth());
  const left = (x(index) ?? 0) + (x.bandwidth() - width) / 2;
  const parts = options.series
    .map((each, place) => ({ value: each.values[index] ?? 0, colour: each.colour ?? seriesColour(place) }))
    .filter((part) => part.value > 0);
  let base = 0;
  parts.forEach((part, place) => {
    const from = place === 0 ? bottom : y(base) - SEAM;
    base += part.value;
    const to = Math.min(y(base), from - 1);
    const shape =
      place === parts.length - 1 ? cap(left, to, width, from - to) : `M${left},${from}V${to}H${left + width}V${from}Z`;
    draw(group, 'path', { d: shape, fill: ink(part.colour) });
  });
}

/** Marks what sits under a column: every n-th, never so many that they touch, always the last one. */
function footLabels(svg: SVGElement, options: ColumnsOptions, { x }: Plot, baseline: number): void {
  const { at, every = 1 } = options;
  const widest = max(at, (text) => textWidth(text, 11)) ?? 0;
  // The last one moves left when half of it would pass the edge (footLabel): the one before it leaves that room too.
  const moved = Math.max(0, (widest - x.bandwidth()) / 2);
  const apart = Math.max(every, Math.ceil((widest + 10 + moved) / Math.max(1, x.step())));
  at.forEach((text, index) => {
    const fromLast = at.length - 1 - index;
    if (fromLast % apart !== 0) return;
    const centre = (x(index) ?? 0) + x.bandwidth() / 2;
    footLabel(svg, text, centre, x.range()[1] ?? 0, baseline);
  });
}

function paint(options: ColumnsOptions, frame: Frame): void {
  const { at, series, height = 160, format = count, axis = true, reference, pick, selected } = options;
  const totals = at.map((_, index) => sum(series, (each) => each.values[index] ?? 0));
  const top = axis ? PLOT_TOP : 2;
  const bottom = height - (axis ? LABEL_ROW : 0);
  const reach = options.max ?? Math.max(max(totals) ?? 0, reference?.value ?? 0);
  const y = scaleLinear([0, reach || 1], [bottom, top]);
  if (options.max === undefined && axis) y.nice(3);
  const whole = totals.every(Number.isInteger) && reach >= 2;
  const ticks = axis ? y.ticks(3).filter((tick) => !whole || Number.isInteger(tick)) : [];
  const left = axis ? Math.max(24, ...ticks.map((tick) => textWidth(format(tick), 11) + 8)) : 0;
  const x = scaleBand(
    at.map((_, index) => index),
    [left, frame.width],
  ).paddingInner(0.3);
  const plot: Plot = { x, y, top, bottom };
  const svg = frame.svg(height);
  if (axis) valueLines(svg, { ticks, y, left, right: frame.width, format });
  at.forEach((_, index) => {
    const group = draw(svg, 'g', { class: 'pc-chart-column' });
    if (selected !== undefined && selected !== index) group.dataset.dim = '';
    const step = x.step();
    draw(group, 'rect', {
      class: 'pc-chart-hit',
      x: (x(index) ?? 0) - (step - x.bandwidth()) / 2,
      y: top,
      width: step,
      height: bottom - top,
    });
    stack(group, options, index, plot);
    if (series.every((each) => each.values[index] == null)) {
      const centre = (x(index) ?? 0) + x.bandwidth() / 2;
      draw(group, 'line', { x1: centre - 2, x2: centre + 2, y1: bottom - 1, y2: bottom - 1, class: 'pc-chart-gap' });
    }
    frame.marks.add(group, {
      tip: columnTip(options, index),
      ...(pick === undefined ? {} : { pick: () => pick(index) }),
    });
  });
  if (reference !== undefined) {
    const line = y(reference.value);
    draw(svg, 'line', { x1: left, x2: frame.width, y1: line, y2: line, class: 'pc-chart-reference' });
    draw(svg, 'text', { x: frame.width, y: line - 5, 'text-anchor': 'end', class: 'pc-chart-over' }, reference.name);
  }
  if (axis) footLabels(svg, options, plot, height - 4);
}

export function columns(options: ColumnsOptions): Drawing {
  return { label: options.label, paint: (frame) => paint(options, frame) };
}
