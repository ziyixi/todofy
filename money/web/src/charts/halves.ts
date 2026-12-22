/** Each category's change as two bars from one line: how often, and how much each time. Right is more, left is less. */
import { draw, ink, textWidth, type Colour, type Drawing } from '@ziyixi/ui-charts';
import { scaleLinear } from 'd3-scale';
import { change, exact, usd } from '../format.ts';
import type { Halves } from '../model/compare.ts';

export interface HalvesOptions {
  readonly label: string;
  readonly items: readonly Halves[];
  readonly colour: Colour;
  readonly pick?: (name: string) => void;
}

const ROW = 76;
const BAR = 11;

export function halves({ label, items, colour, pick }: HalvesOptions): Drawing {
  return {
    label,
    paint: (frame) => {
      const { width } = frame;
      const most = Math.max(1, ...items.flatMap((each) => [Math.abs(each.byCount), Math.abs(each.byPrice)]));
      const left = textWidth('每次价钱', 11) + 12;
      const right = Math.max(
        ...items.flatMap((each) => [each.byCount, each.byPrice]).map((v) => textWidth(change(v), 11)),
      );
      const x = scaleLinear([-most, most], [left, width - right - 12]);
      const svg = frame.svg(items.length * ROW);
      items.forEach((item, index) => {
        const top = index * ROW;
        const { then, now } = item;
        const group = draw(svg, 'g', { class: 'halves-row' });
        draw(group, 'rect', { class: 'pc-chart-hit', x: -6, y: top, width: width + 12, height: ROW - 8, rx: 6 });
        draw(group, 'text', { x: 0, y: top + 15, class: 'pc-chart-strong' }, item.name);
        const words = `${then.count} 次变 ${now.count} 次，每次 ${usd(then.each)} 变 ${usd(now.each)}`;
        draw(group, 'text', { x: width, y: top + 15, 'text-anchor': 'end' }, words);
        draw(group, 'line', { x1: x(0), x2: x(0), y1: top + 24, y2: top + 58, class: 'balance-zero' });
        const bar = (name: string, value: number, y: number, solid: boolean) => {
          draw(group, 'text', { x: 0, y: y + 9 }, name);
          draw(group, 'rect', {
            x: Math.min(x(0), x(value)),
            y,
            width: Math.max(1.5, Math.abs(x(value) - x(0))),
            height: BAR,
            rx: 3,
            fill: ink(colour),
            'fill-opacity': solid ? 1 : 0.5,
          });
          draw(group, 'text', { x: width, y: y + 9, 'text-anchor': 'end' }, change(value));
        };
        bar('次数', item.byCount, top + 26, true);
        bar('每次价钱', item.byPrice, top + 43, false);
        frame.marks.add(group, {
          tip: {
            title: item.name,
            rows: [
              { name: '次数', value: `${then.count} 变 ${now.count}` },
              { name: '平均每次', value: `${exact(then.each)} 变 ${exact(now.each)}` },
              { name: '一共', value: change(now.cents - then.cents) },
            ],
          },
          at: [0, index],
          ...(pick === undefined ? {} : { pick: () => pick(item.name) }),
        });
      });
    },
  };
}
