/** The parts of a plot every chart shares: value lines, their labels, and dates in the owner's clock. */
import { draw, textWidth } from './svg.ts';

/** Room above a plot for the top label's cap height. */
export const PLOT_TOP = 10;
/** Room below a plot for one line of labels. */
export const LABEL_ROW = 20;
/** The gap between a label and the plot. */
const LABEL_GAP = 7;

export interface ValueAxis {
  readonly ticks: readonly number[];
  readonly y: (value: number) => number;
  readonly left: number;
  readonly right: number;
  readonly format: (value: number) => string;
}

/** Where the value lines stand: on whole numbers only when every value is one, so 1 letter has no line at half a letter. */
export function valueTicks(y: { ticks(count: number): number[] }, values: readonly number[]): readonly number[] {
  const ticks = y.ticks(3);
  return values.every(Number.isInteger) ? ticks.filter(Number.isInteger) : ticks;
}

/** Hairlines across the plot, each named on its left. */
export function valueLines(svg: SVGElement, { ticks, y, left, right, format }: ValueAxis): void {
  for (const tick of ticks) {
    const at = y(tick);
    draw(svg, 'line', { x1: left, x2: right, y1: at, y2: at, class: 'pc-chart-grid' });
    draw(svg, 'text', { x: left - LABEL_GAP, y: at + 4, 'text-anchor': 'end' }, format(tick));
  }
}

/** Labels in one line under a plot, each centred on its place but never past `right`. */
export function footLabel(svg: SVGElement, text: string, centre: number, right: number, y: number): void {
  const over = Math.max(0, centre + textWidth(text, 11) / 2 - right);
  draw(svg, 'text', { x: centre - over, y, 'text-anchor': 'middle' }, text);
}

const two = (value: number) => String(value).padStart(2, '0');

/** 14:05 */
export function clock(ms: number): string {
  const date = new Date(ms);
  return `${two(date.getHours())}:${two(date.getMinutes())}`;
}

/** 12/21 */
export function monthDay(ms: number): string {
  const date = new Date(ms);
  return `${date.getMonth() + 1}/${date.getDate()}`;
}

/** The time a tick stands for: the date at midnight, the hour otherwise. */
export function moment(ms: number): string {
  const date = new Date(ms);
  return date.getHours() === 0 && date.getMinutes() === 0 ? monthDay(ms) : clock(ms);
}

/** A number the way the overviews write it: thousands apart, one decimal under ten. */
export function count(value: number): string {
  const digits = Number.isInteger(value) || Math.abs(value) >= 10 ? 0 : 1;
  return value.toLocaleString('en-US', { maximumFractionDigits: digits });
}
