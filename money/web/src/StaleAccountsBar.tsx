/**
 * Compact notice listing historically active accounts whose daily balance has stayed unchanged for >= 20 days.
 * Shown only on the owner's Money page (never in Home ops status) and omitted cleanly when all accounts are healthy.
 */
import type { StaleAccount } from '@ziyixi/proto/money/ui/v1/ledger_pb';
import { Detail } from '@ziyixi/ui-charts/react';
import { Button, Tag } from '@ziyixi/ui-kit';
import { useState } from 'react';
import { longDay } from './format.ts';
import { accountKindLabel } from './model/balance-import.ts';

const INLINE_LIMIT = 3;

function staleKey(item: StaleAccount): string {
  return `${item.account}\0${item.accountEnding}\0${String(item.kind)}`;
}

function accountName(item: StaleAccount): string {
  const base = item.account === '' ? '（无名称）' : item.account;
  return item.accountEnding === '' ? base : `${base} ··${item.accountEnding}`;
}

export function StaleAccountsBar({ accounts }: { readonly accounts: readonly StaleAccount[] }) {
  const [open, setOpen] = useState(false);
  if (accounts.length === 0) return null;
  const shown = accounts.slice(0, INLINE_LIMIT);
  const more = accounts.length - shown.length;
  return (
    <>
      <section className="stale-bar" aria-label="余额停更提醒">
        <div className="stale-bar-head">
          <div className="stale-bar-summary">
            <Tag tone="warn">余额停更</Tag>
            <span>
              <strong>{accounts.length} 个账户余额超过 20 天未变动</strong>，请去 Copilot 重新连接
            </span>
          </div>
          {more > 0 ? (
            <Button size="s" onClick={() => setOpen(true)}>
              查看全部 {accounts.length} 个
            </Button>
          ) : null}
        </div>
        <ul className="stale-bar-list">
          {shown.map((item) => (
            <li key={staleKey(item)} className="stale-bar-item">
              <span className="stale-bar-name">{accountName(item)}</span>
              <span className="stale-bar-meta">
                {accountKindLabel(item.kind)} · {item.unchangedDays} 天未变（自 {longDay(item.lastChangedDay)}）
              </span>
            </li>
          ))}
        </ul>
      </section>
      {open ? (
        <Detail title="余额长时间未变动的账户" onClose={() => setOpen(false)}>
          <p className="quiet">以下平时活跃变动的账户已连续 20 天以上余额未变，请去 Copilot 检查并重新连接。</p>
          <div className="balance-table-wrap">
            <table className="balance-table">
              <thead>
                <tr>
                  <th>账户</th>
                  <th>类型</th>
                  <th className="balance-num">未变天数</th>
                  <th>最后变动日</th>
                </tr>
              </thead>
              <tbody>
                {accounts.map((item) => (
                  <tr key={staleKey(item)}>
                    <td className={item.account === '' ? 'balance-unnamed' : undefined}>{accountName(item)}</td>
                    <td>{accountKindLabel(item.kind)}</td>
                    <td className="balance-num">{item.unchangedDays} 天</td>
                    <td className="balance-mono">{longDay(item.lastChangedDay)}</td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        </Detail>
      ) : null}
    </>
  );
}
