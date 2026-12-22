/**
 * Columns over days or hours, stacked by series, with an optional limit line. A column opens its day. What goes away can
 * hang under the same zero line, and a cursor can be dragged over the columns.
 */
import { max, sum } from 'd3-array';
import { scaleBand, scaleLinear, type ScaleBand } from 'd3-scale';
import { count, footLabel, LABEL_ROW, PLOT_TOP, valueLines } from './axis.ts';
import type { Drawing, Frame } from './chart.ts';
import { drawCursor, type Cursor } from './cursor.ts';
import { draw, ink, seriesColour, textWidth, type Colour } from './svg.ts';
import type { Tip } from './tip.ts';

export interface ColumnSeries {
  readonly name: string;
  /** One value per column; null where nothing was recorded. */
  readonly values: readonly (number | null)[];
  readonly colour?: Colour;
  /** Hangs under the zero line: what ended, left or was sold beside what began. */
  readonly down?: boolean;
}

export interface ColumnsOptions {
  readonly label: string;
  /** What stands under each column (12/21, 08). */
  readonly at: readonly string[];
  /** What a column's tip calls it when that says more than what stands under it (12/21 周一). */
  readonly title?: (index: number) => string;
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
  /** A line dragged from column to column. The columns are then read through it and open nothing themselves. */
  readonly cursor?: Cursor;
}

const WIDEST = 24;
const ROUND = 3;
const SEAM = 1.5;

/** A bar from `from` to `to`, above or below it, whose far corners are round. */
function cap(x: number, width: number, from: number, to: number): string {
  const r = Math.min(ROUND, Math.abs(from - to), width / 2) * Math.sign(from - to);
  const [round, right] = [Math.abs(r), x + width];
  return `M${x},${from}V${to + r}Q${x},${to} ${x + round},${to}H${right - round}Q${right},${to} ${right},${to + r}V${from}Z`;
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
    title: options.title?.(index) ?? options.at[index] ?? '',
    // What began and what ended have no sum.
    rows: rows.length > 1 && !series.some((each) => each.down) ? [...rows, total] : rows,
    ...(note === undefined ? {} : { note }),
  };
}

interface Plot {
  readonly x: ScaleBand<number>;
  readonly y: (value: number) => number;
  readonly top: number;
  readonly bottom: number;
}

/** One column's parts, away from the zero line: up, or down for the series that hang under it. */
function stack(group: SVGElement, options: ColumnsOptions, index: number, { x, y }: Plot, down: boolean): void {
  const width = Math.min(WIDEST, x.bandwidth());
  const left = (x(index) ?? 0) + (x.bandwidth() - width) / 2;
  const side = down ? -1 : 1;
  const parts = options.series
    .map((each, place) => ({ ...each, value: each.values[index] ?? 0, colour: each.colour ?? seriesColour(place) }))
    .filter((part) => part.value > 0 && (part.down ?? false) === down);
  let base = 0;
  parts.forEach((part, place) => {
    const from = place === 0 ? y(0) : y(base * side) - SEAM * side;
    base += part.value;
    const to = down ? Math.max(y(-base), from + 1) : Math.min(y(base), from - 1);
    const shape =
      place === parts.length - 1 ? cap(left, width, from, to) : `M${left},${from}V${to}H${left + width}V${from}Z`;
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

/** The scale, its zero line where the hanging series start, and the marks on it. */
function scale(options: ColumnsOptions, top: number, bottom: number) {
  const { at, series, axis = true, reference } = options;
  const totals = (down: boolean) =>
    at.map((_, index) => sum(series, (each) => ((each.down ?? false) === down ? (each.values[index] ?? 0) : 0)));
  const [up, below] = [totals(false), totals(true)];
  const reach = options.max ?? Math.max(max(up) ?? 0, reference?.value ?? 0);
  const depth = max(below) ?? 0;
  const above = scaleLinear([0, reach || (depth === 0 ? 1 : 0)], [0, 1]);
  if (options.max === undefined && axis) above.nice(3);
  // Only what stands is rounded up: a few that ended do not get a whole step of empty room.
  const y = scaleLinear([-depth, above.domain()[1] ?? reach], [bottom, top]);
  const whole = [...up, ...below].every(Number.isInteger);
  return { y, ticks: axis ? y.ticks(3).filter((tick) => !whole || Number.isInteger(tick)) : [] };
}

/** One column with what lights up behind it while it is hovered. */
function column(svg: SVGElement, frame: Frame, options: ColumnsOptions, index: number, plot: Plot): void {
  const { series, selected, pick } = options;
  const { x, y, top, bottom } = plot;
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
  stack(group, options, index, plot, false);
  stack(group, options, index, plot, true);
  if (series.every((each) => each.values[index] == null)) {
    const centre = (x(index) ?? 0) + x.bandwidth() / 2;
    draw(group, 'line', { x1: centre - 2, x2: centre + 2, y1: y(0) - 1, y2: y(0) - 1, class: 'pc-chart-gap' });
  }
  if (options.cursor !== undefined) return;
  frame.marks.add(group, {
    tip: columnTip(options, index),
    ...(pick === undefined ? {} : { pick: () => pick(index) }),
  });
}

function paint(options: ColumnsOptions, frame: Frame): void {
  const { at, height = 160, format = count, axis = true, reference } = options;
  const top = axis ? PLOT_TOP : 2;
  const bottom = height - (axis ? LABEL_ROW : 0);
  const { y, ticks } = scale(options, top, bottom);
  // Under the zero line a value is counted too, without a sign.
  const written = (value: number) => format(Math.abs(value));
  const left = axis ? Math.max(24, ...ticks.map((tick) => textWidth(written(tick), 11) + 8)) : 0;
  const x = scaleBand(
    at.map((_, index) => index),
    [left, frame.width],
  ).paddingInner(0.3);
  const plot: Plot = { x, y, top, bottom };
  const svg = frame.svg(height);
  if (axis) valueLines(svg, { ticks, y, left, right: frame.width, format: written });
  at.forEach((_, index) => column(svg, frame, options, index, plot));
  if (reference !== undefined) {
    const line = y(reference.value);
    draw(svg, 'line', { x1: left, x2: frame.width, y1: line, y2: line, class: 'pc-chart-reference' });
    draw(svg, 'text', { x: frame.width, y: line - 5, 'text-anchor': 'end', class: 'pc-chart-over' }, reference.name);
  }
  if (axis) footLabels(svg, options, plot, height - 4);
  if (options.cursor === undefined || at.length === 0) return;
  drawCursor(svg, frame, options.cursor, {
    ...{ count: at.length, left, right: frame.width, top, bottom },
    middle: (index) => (x(index) ?? 0) + x.bandwidth() / 2,
    nearest: (place) => Math.max(0, Math.min(at.length - 1, Math.floor((place - left) / x.step()))),
    tip: (index) => columnTip(options, index),
  });
}

export function columns(options: ColumnsOptions): Drawing {
  return { label: options.label, paint: (frame) => paint(options, frame) };
}
