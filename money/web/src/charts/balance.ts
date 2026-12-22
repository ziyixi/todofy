/** Months with a line at zero: what added stands above it, what took away hangs below. A month opens. */
import {
  draw,
  footLabel,
  ink,
  LABEL_ROW,
  PLOT_TOP,
  textWidth,
  valueLines,
  type Colour,
  type Drawing,
} from '@ziyixi/ui-charts';
import { scaleBand, scaleLinear } from 'd3-scale';
import { change, usd } from '../format.ts';
import { monthNumber, within, type MonthRange } from '../model/months.ts';

export interface BalanceSeries {
  readonly name: string;
  readonly colour: Colour;
  /** One value a month; null where it is not known. */
  readonly values: readonly (number | null)[];
}

export interface BalanceOptions {
  readonly label: string;
  readonly months: readonly number[];
  readonly series: readonly BalanceSeries[];
  readonly chosen: MonthRange;
  /** What the sum of a month is called in its tip. */
  readonly sum: string;
  readonly height?: number;
  readonly pick?: (month: number) => void;
}

const known = (value: number | null): value is number => value !== null;

/** Where each value of a month starts and ends: up from zero, or down from it. */
export function stacked(values: readonly (number | null)[]): ({ from: number; to: number } | null)[] {
  const reach = { up: 0, down: 0 };
  return values.map((value) => {
    if (value === null || value === 0) return null;
    const side = value > 0 ? 'up' : 'down';
    const from = reach[side];
    reach[side] = from + value;
    return { from, to: reach[side] };
  });
}

export function balance(options: BalanceOptions): Drawing {
  const { label, months, series, chosen, sum, height = 240, pick } = options;
  const of = (index: number) => series.map((each) => each.values[index] ?? null);
  const ends = months.flatMap((_, index) => stacked(of(index)).map((part) => part?.to ?? 0));
  return {
    label,
    paint: (frame) => {
      const y = scaleLinear([Math.min(0, ...ends), Math.max(1, ...ends)], [height - LABEL_ROW, PLOT_TOP]).nice(4);
      const ticks = y.ticks(4);
      const left = Math.max(...ticks.map((tick) => textWidth(usd(tick), 11))) + 10;
      const x = scaleBand(months, [left, frame.width]).padding(0.34);
      const svg = frame.svg(height);
      valueLines(svg, { ticks, y, left, right: frame.width, format: usd });
      draw(svg, 'line', { x1: left, x2: frame.width, y1: y(0), y2: y(0), class: 'balance-zero' });
      months.forEach((month, index) => {
        const at = x(month) ?? 0;
        const values = of(index);
        const group = draw(svg, 'g', { class: 'pc-chart-column' });
        if (!within(month, chosen)) group.dataset.dim = '';
        draw(group, 'rect', {
          class: 'pc-chart-hit',
          x: at - (x.step() - x.bandwidth()) / 2,
          y: 4,
          width: x.step(),
          height: height - LABEL_ROW - 4,
          rx: 4,
        });
        stacked(values).forEach((part, place) => {
          if (part === null) return;
          const [top, bottom] = [y(Math.max(part.from, part.to)), y(Math.min(part.from, part.to))];
          const seam = part.from === 0 ? 0 : 1.5;
          const [upper, lower] = part.to > 0 ? [top, bottom - seam] : [top + seam, bottom];
          const wide = Math.max(upper + 1, lower);
          draw(group, 'path', {
            d: `M${at},${upper}H${at + x.bandwidth()}V${wide}H${at}Z`,
            fill: ink(series[place]?.colour ?? 'neutral'),
          });
        });
        const all = values.every(known);
        const total = values.filter(known).reduce((into, value) => into + value, 0);
        frame.marks.add(group, {
          tip: {
            title: `${monthNumber(month)} 月`,
            rows: [
              ...series.flatMap(({ name, colour }, place) => {
                const value = values[place] ?? null;
                return value === null || series.length === 1 ? [] : [{ name, value: change(value), colour }];
              }),
              ...(all ? [{ name: sum, value: change(total) }] : []),
            ],
            ...(all ? {} : { note: '这个月的净资产还不全' }),
          },
          ...(pick === undefined ? {} : { pick: () => pick(month) }),
        });
        const short = x.step() < textWidth('12 月', 11) + 6;
        const name = short ? `${monthNumber(month)}` : `${monthNumber(month)} 月`;
        footLabel(svg, name, at + x.bandwidth() / 2, frame.width, height - 4);
      });
    },
  };
}
