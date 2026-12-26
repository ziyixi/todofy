/** How much of the net worth's change was saved, and how much is paper market gain/loss (账面涨跌, never income). */
import { Chart, Facts, Legend, Panel } from '@ziyixi/ui-charts/react';
import { Tag } from '@ziyixi/ui-kit';
import { useMemo } from 'react';
import { balance } from './charts/balance.ts';
import { errorMessage } from './api.ts';
import { change, moreOrLess } from './format.ts';
import { SAVED } from './model/book.ts';
import type { ThreePartSummary } from './model/income-summary.ts';
import { within } from './model/months.ts';
import type { Open } from './model/views.ts';
import { worthSum, type WorthMonth } from './model/worth.ts';
import { chosenName, type Page } from './page.ts';

const OWN = '自己存下';
const REST = '账面涨跌（不算收入）';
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
        label: '每个月净资产变化，分成自己存下的和账面涨跌',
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

/** Part 3 of the three-part money view: 账面涨跌 placed right beside 净资产, explicitly excluded from income. */
export function MarketPanel({
  page,
  summary,
  span,
}: {
  readonly page: Page;
  readonly summary: ThreePartSummary;
  readonly span: number;
}) {
  const { market } = summary;
  const cents = market.marketCents;
  // What was saved holds the estimated income, so the rest of the net worth's change is an estimate as well.
  const aside = (
    <>
      {cents !== null && summary.earned.hasEstimated ? <Tag tone="info">估算</Tag> : null}
      <Tag>不算收入</Tag>
    </>
  );
  const toneClass = cents === null || cents === 0 ? 'market-flat' : cents > 0 ? 'market-gain' : 'market-loss';
  return (
    <Panel title="账面涨跌" note={`${chosenName(page)} · 市场涨跌不算收入`} span={span} aside={aside}>
      <div className="market-card">
        <div className={`market-value ${toneClass}`}>{cents === null ? '暂无数据' : change(cents)}</div>
        {market.netWorthChangeCents === null ? null : (
          <Facts
            items={[
              { name: '自己存下', value: change(market.savedCents ?? 0) },
              { name: '净资产变化', value: change(market.netWorthChangeCents) },
            ]}
          />
        )}
        <p className="quiet market-note">
          净资产的变化减去自己存下的，主要是持仓的市价起伏；还车贷、不计入花销的大额购物，和没有连上的账户进出的钱也在里面。不计入上方「挣到的钱」，也不影响储蓄率。
          {market.knownMonths > 0 && market.knownMonths < market.totalMonths
            ? `（当前仅统计数据齐全的 ${String(market.knownMonths)} 个月）`
            : ''}
        </p>
      </div>
    </Panel>
  );
}
