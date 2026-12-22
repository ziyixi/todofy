/**
 * The months of the page: income on the left of each month, spending by category on the right, and the chosen
 * months on an accent ground. A click takes one month; the page's own drag (Strip.tsx) takes several.
 */
import { draw, footLabel, ink, LABEL_ROW, textWidth, valueLines, type Colour, type Drawing } from '@ziyixi/ui-charts';
import { scaleLinear } from 'd3-scale';
import { usd } from '../format.ts';
import { monthNumber, within, type MonthRange } from '../model/months.ts';

export interface StripMonth {
  readonly month: number;
  readonly income: number;
  /** What was spent, less refunds: what the page says about the month. */
  readonly total: number;
  /** What was spent, by category, in the order it is stacked from the bottom. */
  readonly spent: readonly { readonly name: string; readonly cents: number; readonly colour: Colour }[];
}

export interface StripOptions {
  readonly months: readonly StripMonth[];
  readonly chosen: MonthRange;
  readonly pick: (month: number) => void;
}

const HEIGHT = 190;
const LEFT = 54;
const TOP = 8;

/** The month under `x` in a strip `width` pixels wide that shows `count` months; the nearest one outside it. */
export function monthAt(x: number, width: number, count: number): number {
  const step = (width - LEFT) / count;
  return Math.max(0, Math.min(count - 1, Math.floor((x - LEFT) / step)));
}

/** How high the bar of the spending is; a category that got back more than it cost has no part in it. */
const stacked = (month: StripMonth) => month.spent.reduce((sum, part) => sum + Math.max(0, part.cents), 0);

export function strip({ months, chosen, pick }: StripOptions): Drawing {
  return {
    label: '每个月的收入和花费，点一个月或拖一段来换时间',
    paint: (frame) => {
      const svg = frame.svg(HEIGHT);
      const bottom = HEIGHT - LABEL_ROW;
      const most = Math.max(1, ...months.map((month) => Math.max(month.income, stacked(month))));
      const y = scaleLinear([0, most], [bottom, TOP]).nice(4);
      const step = (frame.width - LEFT) / Math.max(1, months.length);
      const thick = Math.min(18, step * 0.3);
      const first = months.findIndex((each) => each.month === chosen.from);
      draw(svg, 'rect', {
        class: 'strip-chosen',
        x: LEFT + first * step + 1,
        y: 2,
        width: Math.max(0, (chosen.to - chosen.from + 1) * step - 2),
        height: bottom,
        rx: 6,
      });
      valueLines(svg, { ticks: y.ticks(4), y, left: LEFT, right: frame.width, format: usd });
      months.forEach((each, index) => {
        const middle = LEFT + (index + 0.5) * step;
        const group = draw(svg, 'g', { class: 'pc-chart-column' });
        if (!within(each.month, chosen)) group.dataset.dim = '';
        draw(group, 'rect', {
          class: 'pc-chart-hit',
          x: LEFT + index * step,
          y: 2,
          width: step,
          height: bottom,
          rx: 6,
        });
        const bar = (from: number, to: number, x: number, colour: Colour) => {
          const top = Math.min(y(to), y(from) - 0.8);
          draw(group, 'path', { d: `M${x},${y(from)}V${top}H${x + thick}V${y(from)}Z`, fill: ink(colour) });
        };
        if (each.income > 0) bar(0, each.income, middle - thick - 1, 'neutral');
        let base = 0;
        for (const part of each.spent) {
          if (part.cents <= 0) continue;
          bar(base, base + part.cents, middle + 1, part.colour);
          base += part.cents;
        }
        const saved = each.income - each.total;
        frame.marks.add(group, {
          tip: {
            title: `${monthNumber(each.month)} 月`,
            rows: [
              { name: '收入', value: usd(each.income) },
              { name: '花掉', value: usd(each.total) },
              { name: saved >= 0 ? '存下' : '多花', value: usd(Math.abs(saved)) },
            ],
          },
          pick: () => pick(each.month),
        });
        const name = step < textWidth('12 月', 11) + 6 ? `${monthNumber(each.month)}` : `${monthNumber(each.month)} 月`;
        footLabel(svg, name, middle, frame.width, HEIGHT - 4);
      });
    },
  };
}
