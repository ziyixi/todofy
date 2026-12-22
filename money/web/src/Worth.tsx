/** How much of the net worth's change was saved, and how much is the rest, mostly the market. */
import { Chart, Legend, Panel } from '@ziyixi/ui-charts/react';
import { useMemo } from 'react';
import { balance } from './charts/balance.ts';
import { change, moreOrLess, usd } from './format.ts';
import { SAVED } from './model/book.ts';
import { within } from './model/months.ts';
import type { Open } from './model/views.ts';
import { worthSum, type WorthMonth } from './model/worth.ts';
import { chosenName, type Page } from './page.ts';

const OWN = '自己存下的';
const REST = '其余，主要是市场涨跌';

function titleOf(sum: WorthMonth | null): string {
  if (sum?.change == null) return '净资产变了多少，多少是自己存的';
  const own = sum.saved >= 0 ? `自己存的有 ${usd(sum.saved)}` : `花得比挣得多 ${usd(-sum.saved)}`;
  const [side, amount] = moreOrLess(sum.change).split(' ');
  return `净资产${side}了 ${amount}，${own}`;
}

function noteOf(page: Page, sum: WorthMonth | null, missing: number): string {
  if (sum?.rest == null) return '还没有这段时间的净资产，每天交账时会带上';
  const gap = missing === 0 ? '' : `有 ${missing} 个月缺净资产，没有算进来。`;
  return `${chosenName(page)}，其余的 ${change(sum.rest)} 主要是市场涨跌。${gap}公司直接存进养老账户的钱不经过银行，也算在其余里`;
}

export function WorthPanel({ page, open }: { page: Page; open: Open }) {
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
        pick: (month) => open({ view: 'worth', month }),
      }),
    [worth, chosen, open],
  );
  const picked = worth.filter(({ month }) => within(month, chosen));
  const sum = worthSum(picked);
  const missing = picked.filter((each) => each.change === null).length;
  return (
    <Panel title={titleOf(sum)} note={noteOf(page, sum, missing)} span={6}>
      <Legend
        items={[
          { name: OWN, colour: SAVED },
          { name: REST, colour: 'neutral' },
        ]}
      />
      <Chart drawing={drawing} />
    </Panel>
  );
}
