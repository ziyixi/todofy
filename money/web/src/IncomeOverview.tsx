/**
 * Parts 1 & 2 of the three-part money view:
 * - 挣到的钱 (EarnedPanel): 到手工资 (take-home only, pre-tax hidden), 归属股票, 利息与分红, 其他收入,
 *   plus a dedicated separated row for 退休存入 (单列). Every derived figure carries 「估算」.
 * - 转来转去的钱 (TransfersPanel): internal cross-account money moves (neither income nor spending).
 * Part 3 (账面涨跌) lives beside 净资产 in Worth.tsx (MarketPanel) and never counts as income.
 */
import { Panel } from '@ziyixi/ui-charts/react';
import { LinkButton, Tag } from '@ziyixi/ui-kit';
import { usd } from './format.ts';
import type { IncomeBucket, ThreePartSummary } from './model/income-summary.ts';
import type { Open } from './model/views.ts';
import { chosenName, type Page } from './page.ts';

/** In a sum's place when the ledger holds nothing that could show it: that is not the same as 0. */
function NoData() {
  return <div className="income-bucket-value income-no-data">没有数据</div>;
}

function BucketCard({
  bucket,
  badge,
  open,
}: {
  readonly bucket: IncomeBucket;
  readonly badge?: string;
  readonly open: Open;
}) {
  const clickable = bucket.cents > 0 && bucket.groups.length > 0;
  const openBucket = () => open({ view: 'source', name: bucket.label, of: bucket.groups });
  return (
    <div className="income-bucket">
      <div className="income-bucket-head">
        {clickable ? (
          <LinkButton onClick={openBucket}>{bucket.label}</LinkButton>
        ) : (
          <span className="income-bucket-label">{bucket.label}</span>
        )}
        <span className="income-bucket-tags">
          {badge === undefined ? null : <Tag>{badge}</Tag>}
          {bucket.estimated ? <Tag tone="info">估算</Tag> : null}
        </span>
      </div>
      {bucket.known ? <div className="income-bucket-value">{usd(bucket.cents)}</div> : <NoData />}
    </div>
  );
}

export function EarnedPanel({
  page,
  summary,
  open,
  span,
}: {
  readonly page: Page;
  readonly summary: ThreePartSummary;
  readonly open: Open;
  readonly span: number;
}) {
  const { earned } = summary;
  const { salary, equity, interest, other, retirement } = earned;
  const retirementParts = [
    ...(retirement.payrollCents > 0 ? [`工资直扣 ${usd(retirement.payrollCents)}`] : []),
    ...(retirement.transferCents > 0 ? [`另行转入 ${usd(retirement.transferCents)}`] : []),
  ];
  const openRetirement = () =>
    retirement.groups.length > 0
      ? open({ view: 'source', name: '退休存入', of: retirement.groups })
      : open({ view: 'saved' });

  return (
    <Panel
      title="挣到的钱"
      note={`${chosenName(page)} · 工资为到手口径（不含税前）· 推算项标「估算」`}
      span={span}
      aside={
        <div className="panel-summary-aside">
          {earned.hasEstimated ? <Tag tone="info">含估算</Tag> : null}
          <span className="panel-summary-total">{usd(earned.totalIncomeCents)}</span>
        </div>
      }
    >
      <div className="income-buckets">
        <BucketCard bucket={salary} badge="到手" open={open} />
        <BucketCard bucket={equity} open={open} />
        <BucketCard bucket={interest} open={open} />
        {other.cents > 0 ? <BucketCard bucket={other} open={open} /> : null}
      </div>
      <div className="retirement-block" aria-label="退休存入（单列）">
        <div className="retirement-head">
          <div className="retirement-title">
            {retirement.totalCents > 0 ? (
              <LinkButton onClick={openRetirement}>退休存入</LinkButton>
            ) : (
              <span className="income-bucket-label">退休存入</span>
            )}
            <Tag>单列</Tag>
            {retirement.estimated ? <Tag tone="info">估算</Tag> : null}
          </div>
          {retirement.known ? <div className="income-bucket-value">{usd(retirement.totalCents)}</div> : <NoData />}
        </div>
        <p className="quiet retirement-note">
          {retirementParts.length > 0
            ? `${retirementParts.join(' · ')}，不混入到手工资`
            : '401(k) 工资直扣与养老账户存入单独列示，不混入到手工资'}
        </p>
      </div>
    </Panel>
  );
}

export function TransfersPanel({
  page,
  summary,
  open,
  span,
}: {
  readonly page: Page;
  readonly summary: ThreePartSummary;
  readonly open: Open;
  readonly span: number;
}) {
  const { transfers } = summary;
  return (
    <Panel
      title="转来转去的钱"
      note={`${chosenName(page)} · 内部账户间搬家，不算收入也不算花销`}
      span={span}
      aside={
        transfers.totalCents > 0 ? <span className="panel-summary-total">{usd(transfers.totalCents)}</span> : undefined
      }
    >
      {transfers.routes.length === 0 ? (
        <p className="quiet">这段时间没有跨账户转账记录</p>
      ) : (
        <ul className="transfer-list">
          {transfers.routes.map((route) => (
            <li key={route.label} className="transfer-row">
              <span className="transfer-route">
                <LinkButton onClick={() => open({ view: 'place', name: route.place })}>{route.label}</LinkButton>
                {route.estimated ? <Tag tone="info">估算</Tag> : null}
              </span>
              <span className="transfer-amount">{usd(route.cents)}</span>
            </li>
          ))}
        </ul>
      )}
    </Panel>
  );
}
