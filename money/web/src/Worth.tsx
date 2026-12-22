/** How much of the net worth's change was saved, and how much is the rest, mostly the market. */
import { Chart, Legend, Panel } from '@ziyixi/ui-charts/react';
import { useMemo } from 'react';
import { balance } from './charts/balance.ts';
import { errorMessage } from './api.ts';
import { change, moreOrLess } from './format.ts';
import { SAVED } from './model/book.ts';
import { within } from './model/months.ts';
import type { Open } from './model/views.ts';
import { worthSum, type WorthMonth } from './model/worth.ts';
import type { Page } from './page.ts';

const OWN = '自己存下';
const REST = '其余，主要是市场';
/** Beside the two other small charts (charts/strip.ts, charts/bridge.ts), under a legend of one line. */
const HEIGHT = 190;

function titleOf(sum: WorthMonth | null): string {
  if (sum?.change == null) return '净资产变了多少';
  const [side, amount] = moreOrLess(sum.change).split(' ');
  return `净资产${side}了 ${amount}`;
}

/** Whether any month of the page has a known change: without one there is nothing to draw. */
export const hasWorth = ({ worth }: Page) => worth.some((each) => each.change !== null);

/** In the panel's place until the net worth is here, or when it could not be read. */
export function WorthWaits({ error, span }: { error: Error | null; span: number }) {
  return (
    <Panel title={titleOf(null)} span={span}>
      <p className="quiet">{error === null ? '正在读' : `净资产读不到：${errorMessage(error)}`}</p>
    </Panel>
  );
}

export function WorthPanel({ page, open, span }: { page: Page; open: Open; span: number }) {
  const { worth, chosen } = page;
  const drawing = useMemo(
    () =>
      balance({
        label: '每个月净资产变化，分成自己存下的和其余的',
        months: worth.map(({ month }) => month),
        series: [
          { name: OWN, colour: SAVED, values: worth.map((each) => (each.change === null ? null : each.saved)) },
          { name: REST, colour: 'neutral', values: worth.map((each) => each.rest) },
        ],
        chosen,
        sum: '净资产变化',
        height: HEIGHT,
        pick: (month) => open({ view: 'worth', month }),
      }),
    [worth, chosen, open],
  );
  const picked = worth.filter(({ month }) => within(month, chosen));
  const sum = worthSum(picked);
  const counted = picked.filter((each) => each.change !== null).length;
  const amount = (cents: number | null | undefined) => (cents == null ? '' : ` ${change(cents)}`);
  return (
    <Panel
      title={titleOf(sum)}
      span={span}
      aside={counted < picked.length ? <span className="note">数据齐全的只有 {counted} 个月</span> : undefined}
    >
      <Legend
        items={[
          { name: `${OWN}${amount(sum?.saved)}`, colour: SAVED },
          { name: `${REST}${amount(sum?.rest)}`, colour: 'neutral' },
        ]}
      />
      <Chart drawing={drawing} />
    </Panel>
  );
}
