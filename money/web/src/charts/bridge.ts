/** From what one range cost to what another did: a step for each category, the increases first. A step opens. */
import { draw, ink, rowName, textWidth, type Colour, type Drawing, type Frame } from '@ziyixi/ui-charts';
import { scaleLinear, type ScaleLinear } from 'd3-scale';
import { change, usd } from '../format.ts';

export interface BridgeStep {
  readonly name: string;
  readonly cents: number;
  readonly colour: Colour;
  readonly pick: () => void;
}

export interface BridgeOptions {
  readonly label: string;
  readonly from: { readonly name: string; readonly cents: number };
  readonly to: { readonly name: string; readonly cents: number };
  readonly steps: readonly BridgeStep[];
}

/** The rows share this height, but none is too low to read; under a finger they are as high as the finger needs. */
const HEIGHT = 190;
const [LOWEST, HIGHEST, TOUCHED] = [17, 26, 28];
const HALF = 5;
const NAMES = 92;

interface Placed extends BridgeStep {
  readonly start: number;
  readonly end: number;
}

function place(from: number, steps: readonly BridgeStep[]): Placed[] {
  let at = from;
  return steps.map((step) => {
    const start = at;
    at += step.cents;
    return { ...step, start, end: at };
  });
}

/** A bar with a point that says which way it goes. */
function arrow(from: number, to: number, middle: number): string {
  const side = Math.sign(to - from);
  const neck = to - side * Math.min(HALF, Math.abs(to - from));
  const [top, bottom] = [middle - HALF, middle + HALF];
  return `M${from},${top}H${neck}L${to},${middle}L${neck},${bottom}H${from}Z`;
}

function rowHeight(rows: number): number {
  if (typeof matchMedia === 'function' && matchMedia('(pointer: coarse)').matches) return TOUCHED;
  return Math.max(LOWEST, Math.min(HIGHEST, Math.floor(HEIGHT / rows)));
}

/** Where the rows of one painting stand. */
interface Rows {
  readonly frame: Frame;
  readonly svg: SVGSVGElement;
  readonly x: ScaleLinear<number, number>;
  readonly high: number;
  /** How wide the names are. */
  readonly names: number;
  readonly middle: (row: number) => number;
}

function endRow({ frame, svg, x, middle }: Rows, row: number, end: BridgeOptions['from']): void {
  const y = middle(row);
  const at = x(end.cents);
  draw(svg, 'text', { x: 0, y: y + 4, class: 'pc-chart-strong' }, end.name);
  draw(svg, 'line', { x1: at, x2: at, y1: y - HALF - 1, y2: y + HALF + 1, class: 'bridge-end' });
  draw(svg, 'text', { x: frame.width, y: y + 4, 'text-anchor': 'end', class: 'pc-chart-strong' }, usd(end.cents));
}

function stepRow({ frame, svg, x, high, names, middle }: Rows, row: number, step: Placed): void {
  const y = middle(row);
  const group = draw(svg, 'g', { class: 'bridge-step' });
  draw(group, 'rect', {
    class: 'pc-chart-hit',
    x: -6,
    y: y - high / 2,
    width: frame.width + 12,
    height: high,
    rx: 6,
  });
  rowName(group, step.name, y + 4, names - 8);
  draw(group, 'path', {
    d: arrow(x(step.start), x(step.end), y),
    fill: ink(step.colour),
    'stroke-linejoin': 'round',
  });
  const value = change(step.cents);
  draw(group, 'text', { x: frame.width, y: y + 4, 'text-anchor': 'end', class: 'bridge-value' }, value);
  frame.marks.add(group, {
    tip: { title: step.name, rows: [{ name: step.cents > 0 ? '多花' : '少花', value: usd(Math.abs(step.cents)) }] },
    // What the row shows, so that saying it finds it.
    label: `${step.name}，${value}`,
    at: [0, row],
    pick: step.pick,
  });
}

/** The thin line from the end of a row down to the start of the next one. */
function join({ svg, middle }: Rows, row: number, at: number): void {
  const [y1, y2] = [middle(row) + HALF + 1, middle(row + 1) - HALF - 1];
  draw(svg, 'line', { x1: at, x2: at, y1, y2, class: 'bridge-join' });
}

export function bridge({ label, from, to, steps }: BridgeOptions): Drawing {
  const placed = place(from.cents, steps);
  const ends = [from.cents, to.cents];
  return {
    label,
    paint: (frame) => {
      const all = [...ends, ...placed.map((step) => step.end)];
      const [least, most] = [Math.min(...all), Math.max(...all)];
      const air = (most - least) * 0.06 || 1;
      const values = Math.max(...ends.map((cents) => textWidth(usd(cents)))) + 14;
      const names = Math.min(NAMES, Math.max(...[from, to, ...steps].map(({ name }) => textWidth(name))) + 14);
      const count = steps.length + 2;
      const high = rowHeight(count);
      const rows: Rows = {
        frame,
        svg: frame.svg(count * high),
        x: scaleLinear([least - air, most + air], [names, frame.width - values]),
        high,
        names,
        middle: (row) => (row + 0.5) * high,
      };
      endRow(rows, 0, from);
      placed.forEach((step, index) => {
        join(rows, index, rows.x(step.start));
        stepRow(rows, index + 1, step);
      });
      join(rows, steps.length, rows.x(placed.at(-1)?.end ?? from.cents));
      endRow(rows, steps.length + 1, to);
    },
  };
}
