/** Every payment to one place as a dot: across is the day, up is the amount, the dashed line their average. */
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
import { scaleLinear } from 'd3-scale';
import { exact, shortDay, usd } from '../format.ts';
import type { Row } from '../model/book.ts';
import { firstDay, lastDay, monthNumber, monthsIn, within, type MonthRange } from '../model/months.ts';

export interface PaymentsOptions {
  readonly label: string;
  readonly rows: readonly Row[];
  /** The months across. */
  readonly window: MonthRange;
  readonly chosen: MonthRange;
  readonly colour: Colour;
}

const HEIGHT = 200;
const dayNumber = (day: string) => Date.parse(`${day}T00:00:00Z`);

export function payments({ label, rows, window, chosen, colour }: PaymentsOptions): Drawing {
  return {
    label,
    paint: (frame) => {
      const { width } = frame;
      const amounts = rows.map((row) => Math.abs(row.cents));
      const mean = amounts.reduce((sum, cents) => sum + cents, 0) / Math.max(1, rows.length);
      const y = scaleLinear([0, Math.max(100, ...amounts) * 1.08], [HEIGHT - LABEL_ROW, PLOT_TOP]).nice(4);
      const ticks = y.ticks(4);
      const left = Math.max(...ticks.map((tick) => textWidth(usd(tick), 11))) + 10;
      const words = `平均 ${usd(mean)}`;
      const right = width - textWidth(words, 11) - 8;
      const x = scaleLinear([dayNumber(firstDay(window.from)), dayNumber(lastDay(window.to))], [left + 8, right - 8]);
      const svg = frame.svg(HEIGHT);
      valueLines(svg, { ticks, y, left, right: width, format: usd });
      const months = monthsIn(window);
      const every = Math.ceil(((textWidth('12 月', 11) + 8) * months.length) / Math.max(1, right - left));
      months.forEach((month, index) => {
        if (index % every !== 0) return;
        const middle = x(dayNumber(`${firstDay(month).slice(0, 8)}15`));
        footLabel(svg, `${monthNumber(month)} 月`, middle, right, HEIGHT - 4);
      });
      draw(svg, 'line', { x1: left, x2: right, y1: y(mean), y2: y(mean), class: 'pc-chart-reference' });
      draw(svg, 'text', { x: width, y: y(mean) + 4, 'text-anchor': 'end' }, words);
      rows.forEach((row, index) => {
        const group = draw(svg, 'g', { class: 'payment' });
        if (!within(row.month, chosen)) group.dataset.dim = '';
        const at = { cx: x(dayNumber(row.day)), cy: y(Math.abs(row.cents)) };
        draw(group, 'circle', { ...at, r: 11, class: 'pc-chart-hit' });
        draw(group, 'circle', { ...at, r: 5, fill: ink(colour), class: 'pc-chart-end' });
        frame.marks.add(group, {
          tip: {
            title: `${shortDay(row.day)} ${row.merchant}`,
            rows: [{ name: row.account, value: exact(row.cents) }],
          },
          at: [index, 0],
        });
      });
    },
  };
}
