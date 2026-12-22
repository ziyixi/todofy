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

const ROW = 26;
const HALF = 6;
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

const middleOf = (row: number) => row * ROW + ROW / 2;

type Scale = ScaleLinear<number, number>;

function endRow(frame: Frame, svg: SVGSVGElement, x: Scale, row: number, end: BridgeOptions['from']): void {
  const middle = middleOf(row);
  draw(svg, 'text', { x: 0, y: middle + 4, class: 'pc-chart-strong' }, end.name);
  draw(svg, 'line', { x1: x(end.cents), x2: x(end.cents), y1: middle - 8, y2: middle + 8, class: 'bridge-end' });
  draw(svg, 'text', { x: frame.width, y: middle + 4, 'text-anchor': 'end', class: 'pc-chart-strong' }, usd(end.cents));
}

function stepRow(frame: Frame, svg: SVGSVGElement, x: Scale, row: number, step: Placed): void {
  const middle = middleOf(row);
  const group = draw(svg, 'g', { class: 'bridge-step' });
  draw(group, 'rect', {
    class: 'pc-chart-hit',
    x: -6,
    y: middle - ROW / 2 + 1,
    width: frame.width + 12,
    height: ROW - 2,
    rx: 6,
  });
  rowName(group, step.name, middle + 4, NAMES - 8);
  draw(group, 'path', {
    d: arrow(x(step.start), x(step.end), middle),
    fill: ink(step.colour),
    'stroke-linejoin': 'round',
  });
  draw(
    group,
    'text',
    { x: frame.width, y: middle + 4, 'text-anchor': 'end', class: 'bridge-value' },
    change(step.cents),
  );
  frame.marks.add(group, {
    tip: { title: step.name, rows: [{ name: step.cents > 0 ? '多花' : '少花', value: usd(Math.abs(step.cents)) }] },
    at: [0, row],
    pick: step.pick,
  });
}

export function bridge({ label, from, to, steps }: BridgeOptions): Drawing {
  const placed = place(from.cents, steps);
  return {
    label,
    paint: (frame) => {
      const all = [from.cents, to.cents, ...placed.map((step) => step.end)];
      const [least, most] = [Math.min(...all), Math.max(...all)];
      const air = (most - least) * 0.06 || 1;
      const values = Math.max(...[from.cents, to.cents].map((cents) => textWidth(usd(cents)))) + 14;
      const x = scaleLinear([least - air, most + air], [NAMES, frame.width - values]);
      const svg = frame.svg((steps.length + 2) * ROW);
      endRow(frame, svg, x, 0, from);
      placed.forEach((step, index) => {
        const at = x(step.start);
        draw(svg, 'line', {
          x1: at,
          x2: at,
          y1: middleOf(index) + 7,
          y2: middleOf(index + 1) - 7,
          class: 'bridge-join',
        });
        stepRow(frame, svg, x, index + 1, step);
      });
      const last = x(placed.at(-1)?.end ?? from.cents);
      const end = steps.length + 1;
      draw(svg, 'line', { x1: last, x2: last, y1: middleOf(end - 1) + 7, y2: middleOf(end) - 8, class: 'bridge-join' });
      endRow(frame, svg, x, end, to);
    },
  };
}
