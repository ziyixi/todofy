/** One small line without an axis, for a card that already prints the number. */
import { max } from 'd3-array';
import { scaleLinear } from 'd3-scale';
import { area, line } from 'd3-shape';
import { count } from './axis.ts';
import type { Drawing, Frame } from './chart.ts';
import { draw, ink, type Colour } from './svg.ts';

export interface SparkOptions {
  readonly label: string;
  readonly at: readonly string[];
  readonly values: readonly (number | null)[];
  readonly colour?: Colour;
  readonly height?: number;
  readonly max?: number;
  readonly format?: (value: number) => string;
  readonly pick?: (index: number) => void;
}

const DOT = 4;

function paint(options: SparkOptions, frame: Frame): void {
  const { at, values, height = 40, format = count, pick } = options;
  const svg = frame.svg(height);
  if (values.length === 0) return;
  const x = scaleLinear([0, Math.max(1, values.length - 1)], [DOT, frame.width - DOT]);
  const y = scaleLinear(
    [0, (options.max ?? (max(values, (value) => value ?? 0) ?? 0) * 1.12) || 1],
    [height - 2, DOT + 1],
  );
  const colour = ink(options.colour ?? 1);
  const known = (value: number | null) => value !== null;
  const ground = area<number | null>()
    .defined(known)
    .x((_, index) => x(index))
    .y0(height)
    .y1((value) => y(value ?? 0));
  const curve = line<number | null>()
    .defined(known)
    .x((_, index) => x(index))
    .y((value) => y(value ?? 0));
  draw(svg, 'path', { d: ground(values) ?? '', fill: colour, class: 'pc-chart-ground' });
  draw(svg, 'path', { d: curve(values) ?? '', stroke: colour, class: 'pc-chart-line' });
  const last = values.findLastIndex(known);
  if (last >= 0)
    draw(svg, 'circle', { cx: x(last), cy: y(values[last] ?? 0), r: DOT, fill: colour, class: 'pc-chart-end' });
  const cursor = draw(svg, 'circle', { r: DOT, fill: colour, class: 'pc-chart-end', visibility: 'hidden' });
  const hit = draw(svg, 'rect', { class: 'pc-chart-hit', x: 0, y: 0, width: frame.width, height });
  frame.marks.read(hit, {
    label: `${options.label}，左右键逐点读`,
    row: 0,
    count: values.length,
    start: Math.max(0, last),
    leave: () => cursor.setAttribute('visibility', 'hidden'),
    ...(pick === undefined ? {} : { pick }),
    read: (index) => {
      const value = values[index] ?? null;
      cursor.setAttribute('cx', String(x(index)));
      cursor.setAttribute('cy', String(y(value ?? 0)));
      cursor.setAttribute('visibility', value === null ? 'hidden' : 'visible');
      const box = svg.getBoundingClientRect();
      return {
        tip: { title: at[index] ?? '', rows: [{ name: '', value: value === null ? '没有记录' : format(value) }] },
        at: { x: box.left + x(index), y: box.top + y(value ?? 0) },
      };
    },
  });
  hit.addEventListener('pointermove', (event) => {
    const index = Math.round(x.invert(event.clientX - svg.getBoundingClientRect().left));
    frame.marks.point(hit, index, { x: event.clientX, y: event.clientY });
  });
}

export function spark(options: SparkOptions): Drawing {
  return { label: options.label, paint: (frame) => paint(options, frame) };
}
