/**
 * Columns over days or hours, stacked by series, with an optional limit line. A column opens its day. What goes away can
 * hang under the same zero line, and a cursor can be dragged over the columns. A column far higher than the rest can be
 * cut, so that the rest can still be read.
 */
import { max, sum } from 'd3-array';
import { scaleBand, scaleLinear, type ScaleBand } from 'd3-scale';
import { count, footLabel, LABEL_ROW, PLOT_TOP, valueLines, valueTicks } from './axis.ts';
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
  /** The top of the scale when the data should not set it. A higher column is cut there. */
  readonly max?: number;
  /** Cuts the few columns far above the rest (`cutAt`): each ends in a break, its number over it. */
  readonly cut?: boolean;
  /** Writes each column's total over it, where the columns stand far enough apart. */
  readonly figures?: boolean;
  /** A dashed line at a limit or an average. */
  readonly reference?: { readonly value: number; readonly name: string };
  /** False draws the columns alone, for a small card. */
  readonly axis?: boolean;
  /** Label every n-th column, counted from the last. */
  readonly every?: number;
  readonly selected?: number;
  readonly pick?: (index: number) => void;
  /** Extra words for one column's tip (what happened that day); without a value they say why there is none. */
  readonly note?: (index: number) => string | undefined;
  /** A line dragged from column to column. The columns are then read through it and open nothing themselves. */
  readonly cursor?: Cursor;
}

const WIDEST = 24;
const ROUND = 3;
const SEAM = 1.5;
/** The room of one number over a column. */
const FIGURE = 13;
/** The room a name needs over the limit line. */
const NAME_ROOM = 15;
/** How far a cut column stands over the scale, its break halfway. */
const OVER = 18;
/** So many times higher than the next lower one is out of all proportion. */
const FAR = 10;

/**
 * Where to end the scale so that a few far higher values do not flatten the rest: the highest of the ordinary ones.
 * Nothing when no value is ten times the next lower one, or when half of them are: then that is how they are.
 */
export function cutAt(values: readonly (number | null)[]): number | undefined {
  const some = values.filter((value): value is number => value !== null && value > 0).sort((a, b) => a - b);
  const first = some.findIndex((value, at) => {
    const before = some[at - 1];
    return before !== undefined && value >= FAR * before && some.length - at < some.length / 2;
  });
  return some[first - 1];
}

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
  const note = options.note?.(index) ?? (recorded.length === 0 ? '没有记录' : undefined);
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
  /** What stands in each column. */
  readonly totals: readonly number[];
  /** A column over this value is cut, and ends here. */
  readonly highest: number;
  readonly peak: number;
  /** The numbers written over the columns. */
  readonly figures: ReadonlyMap<number, string>;
}

/** How high `value` stands in one column. The parts of a cut one keep their shares of it. */
function heights({ y, totals, highest, peak }: Plot, index: number): (value: number) => number {
  const total = totals[index] ?? 0;
  return total > highest ? (value) => y(0) - (value / total) * (y(0) - peak) : y;
}

/** One column's parts, away from the zero line: up, or down for the series that hang under it. */
function stack(group: SVGElement, options: ColumnsOptions, index: number, plot: Plot, down: boolean): void {
  const { x } = plot;
  const y = down ? plot.y : heights(plot, index);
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

/** The break that says a column goes on: a slanted gap where it leaves the scale. */
function breakMark(group: SVGElement, index: number, { x, top, peak }: Plot): void {
  const width = Math.min(WIDEST, x.bandwidth());
  const left = (x(index) ?? 0) + (x.bandwidth() - width) / 2;
  const slant = Math.min(6, width / 2);
  const middle = (top + peak) / 2;
  const d = `M${left - 1},${middle + slant / 2}L${left + width + 1},${middle - slant / 2}`;
  draw(group, 'path', { d, class: 'pc-chart-break' });
}

/** The numbers that stand over the columns, each where it touches no other: a cut column's first, the highest of them. */
function figureTexts(
  options: ColumnsOptions,
  { x, totals, highest }: Omit<Plot, 'figures'>,
): ReadonlyMap<number, string> {
  const { series, format = count, figures = false } = options;
  const texts = new Map<number, string>();
  const room: [number, number][] = [];
  const falling = totals.map((_, index) => index).sort((a, b) => (totals[b] ?? 0) - (totals[a] ?? 0));
  for (const index of falling) {
    const total = totals[index] ?? 0;
    const cut = total > highest;
    if (!cut && (!figures || series.every((each) => each.values[index] == null))) continue;
    const text = format(total);
    const wide = textWidth(text, 11) + 4;
    const from = (x(index) ?? 0) + (x.bandwidth() - wide) / 2;
    const free = cut ? room.every(([left, right]) => from >= right || from + wide <= left) : wide <= x.step();
    if (!free) continue;
    if (cut) room.push([from, from + wide]);
    texts.set(index, text);
  }
  return texts;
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

/** What stands and hangs in each column, and the value the scale should end at: `cuts` when some go past it. */
function amounts({ at, series, reference, ...options }: ColumnsOptions) {
  const totals = (down: boolean) =>
    at.map((_, index) => sum(series, (each) => ((each.down ?? false) === down ? (each.values[index] ?? 0) : 0)));
  const [up, below] = [totals(false), totals(true)];
  const line = reference?.value ?? 0;
  const ordinary = options.cut === true ? cutAt(up) : undefined;
  const reach = options.max ?? Math.max(ordinary ?? max(up) ?? 0, line);
  return { up, below, reach, cuts: up.some((total) => total > reach) };
}

/** The scale, its zero line where the hanging series start, the marks on it, and the room over it for what is cut. */
function scale(options: ColumnsOptions, height: number) {
  const { axis = true, figures = false } = options;
  const { up, below, reach, cuts } = amounts(options);
  const peak = (axis ? PLOT_TOP : 2) + (cuts || figures ? FIGURE : 0);
  const top = peak + (cuts ? OVER : 0);
  const bottom = height - (axis ? LABEL_ROW : 0);
  const depth = max(below) ?? 0;
  const above = scaleLinear([0, reach || (depth === 0 ? 1 : 0)], [0, 1]);
  if (options.max === undefined && axis) above.nice(3);
  const highest = above.domain()[1] ?? reach;
  // Only what stands is rounded up: a few that ended do not get a whole step of empty room.
  const y = scaleLinear([-depth, highest], [bottom, top]);
  return { ticks: axis ? valueTicks(y, [...up, ...below]) : [], plot: { y, top, bottom, totals: up, highest, peak } };
}

/** One column with what lights up behind it while it is hovered. */
function column(svg: SVGElement, frame: Frame, options: ColumnsOptions, index: number, plot: Plot): void {
  const { series, selected, pick } = options;
  const { x, y, bottom, totals, highest, peak } = plot;
  const [total, figure] = [totals[index] ?? 0, plot.figures.get(index)];
  const group = draw(svg, 'g', { class: 'pc-chart-column' });
  if (selected !== undefined && selected !== index) group.dataset.dim = '';
  // As wide as a step, but never past the plot: with few columns half a gap would cover the axis or leave the drawing.
  const gap = (x.step() - x.bandwidth()) / 2;
  const [start, end] = x.range();
  const from = Math.max(start, (x(index) ?? 0) - gap);
  const to = Math.min(end, (x(index) ?? 0) + x.bandwidth() + gap);
  draw(group, 'rect', { class: 'pc-chart-hit', x: from, y: peak, width: to - from, height: bottom - peak });
  stack(group, options, index, plot, false);
  stack(group, options, index, plot, true);
  if (total > highest) breakMark(group, index, plot);
  if (figure !== undefined) {
    const centre = (x(index) ?? 0) + x.bandwidth() / 2;
    const end = (x.range()[1] ?? 0) - textWidth(figure, 11) / 2;
    const over = { x: Math.min(centre, end), y: heights(plot, index)(total) - 4, 'text-anchor': 'middle' };
    draw(group, 'text', { ...over, class: 'pc-chart-figure' }, figure);
  }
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
  const { ticks, plot: scaled } = scale(options, height);
  const { y, top, bottom } = scaled;
  // Under the zero line a value is counted too, without a sign.
  const written = (value: number) => format(Math.abs(value));
  const left = axis ? Math.max(24, ...ticks.map((tick) => textWidth(written(tick), 11) + 8)) : 0;
  const x = scaleBand(
    at.map((_, index) => index),
    [left, frame.width],
  ).paddingInner(0.3);
  const plot: Plot = { x, ...scaled, figures: figureTexts(options, { x, ...scaled }) };
  const svg = frame.svg(height);
  if (axis) valueLines(svg, { ticks, y, left, right: frame.width, format: written });
  at.forEach((_, index) => column(svg, frame, options, index, plot));
  if (reference !== undefined) {
    const line = y(reference.value);
    draw(svg, 'line', { x1: left, x2: frame.width, y1: line, y2: line, class: 'pc-chart-reference' });
    // Its name stands over it, or under it when the line is the top of the scale and there is no room above.
    const name = line < NAME_ROOM ? line + NAME_ROOM : line - 5;
    draw(svg, 'text', { x: frame.width, y: name, 'text-anchor': 'end', class: 'pc-chart-over' }, reference.name);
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
