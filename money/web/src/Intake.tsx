/** How the ledger itself stands: handed over, checked, without gaps, sorted, backed up. */
import { BackupStatus_State as BackupState, type BackupStatus } from '@ziyixi/proto/common/backup/v1/backup_pb';
import { ErrorCode } from '@ziyixi/proto/money/feed/v1/ledger_feed_pb';
import type { Ledger } from '@ziyixi/proto/money/ui/v1/ledger_pb';
import { timestampDate } from '@ziyixi/proto/protobuf/wkt';
import type { Step } from '@ziyixi/ui-charts';
import { Detail, Steps } from '@ziyixi/ui-charts/react';
import { LinkButton } from '@ziyixi/ui-kit';
import { useState } from 'react';
import { longDay, when } from './format.ts';
import { inRange, spending, type Book } from './model/book.ts';
import { monthOf } from './model/months.ts';
import { Entries, latest, Section } from './parts.tsx';

const REFUSALS: Readonly<Partial<Record<ErrorCode, string>>> = {
  [ErrorCode.INVALID_INPUT]: '格式不对',
  [ErrorCode.DAY_OUTSIDE_RANGE]: '日期超出范围',
  [ErrorCode.DUPLICATE_KEY]: '有重复的交易',
  [ErrorCode.COUNT_DIFFERS]: '笔数对不上',
  [ErrorCode.INCOME_DIFFERS]: '收入对不上',
  [ErrorCode.SPENDING_DIFFERS]: '花费对不上',
  [ErrorCode.TOO_FEW]: '突然少了一大半',
  [ErrorCode.AMBIGUOUS_ACCOUNT]: '同名账户缺少尾号',
  [ErrorCode.UNPRICED_HOLDING]: '有持仓缺少单价',
  [ErrorCode.RANGE_WOULD_DROP_DAYS]: '持仓日期范围会删掉旧记录',
  [ErrorCode.UNIT_COUNT_ANOMALY]: '持仓数量异常',
};

function handOver(ledger: Ledger, now: Date): Step {
  if (ledger.feedTime === undefined) return { name: '收账', text: '还没有收过', state: 'idle' };
  const time = when(timestampDate(ledger.feedTime), now);
  return ledger.stale ? { name: '收账', text: `停在${time}`, state: 'warn' } : { name: '收账', text: `${time} 收到` };
}

export function check({ refusal, feedTime }: Ledger, now: Date): Step {
  if (refusal === undefined)
    return feedTime === undefined
      ? { name: '对账', text: '等第一次收账', state: 'idle' }
      : { name: '对账', text: '和来源一致' };
  const time = refusal.refuseTime === undefined ? '' : when(timestampDate(refusal.refuseTime), now);
  return { name: '对账', text: `${REFUSALS[refusal.code] ?? '没有通过'}，${time}没收`, state: 'warn' };
}

function days({ startDay, missingRanges }: Ledger): Step {
  const last = missingRanges.at(-1);
  if (last === undefined) return { name: '日期', text: `${longDay(startDay)} 起不缺` };
  const more = missingRanges.length > 1 ? `等 ${missingRanges.length} 段` : '';
  return { name: '日期', text: `缺 ${longDay(last.startDay)} 到 ${longDay(last.endDay)}${more}`, state: 'warn' };
}

/** Payments without a category are worth a warning from this share of the newest month's spending on. */
const UNSORTED_SHARE = 0.05;

function sorted({ rows, unsorted, excluded, end }: Book): Step {
  if (unsorted.length > 0) {
    const month = { from: monthOf(end), to: monthOf(end) };
    const nameless = inRange(unsorted, month).reduce((sum, { cents }) => sum + Math.abs(cents), 0);
    const many = nameless > spending(inRange(rows, month)) * UNSORTED_SHARE;
    return { name: '归类', text: `${unsorted.length} 笔没有分类`, state: many ? 'warn' : 'idle' };
  }
  return { name: '归类', text: excluded === 0 ? '都有类别' : `${excluded} 笔不计入` };
}

function backup(status: BackupStatus | undefined, now: Date): Step {
  const name = '备份';
  if (status === undefined) return { name, text: '还没读到', state: 'unknown' };
  if (status.state === BackupState.FAILED) return { name, text: '上一次失败了', state: 'warn' };
  if (status.lastBackupTime === undefined) return { name, text: '还没有备份过', state: 'idle' };
  return { name, text: when(timestampDate(status.lastBackupTime), now) };
}

export interface IntakeProps {
  readonly ledger: Ledger;
  readonly book: Book;
  readonly backups: BackupStatus | undefined;
  readonly now: Date;
}

const MOST_UNSORTED = 10;
const unsortedTitle = (count: number) =>
  `没有分类的 ${count} 笔${count > MOST_UNSORTED ? `（最近 ${MOST_UNSORTED} 笔）` : ''}，在 Copilot 里选类别`;

/** One line at the end of the page's facts: in order, or what is not; a click shows the way of the ledger. */
export function Intake({ ledger, book, backups, now }: IntakeProps) {
  const [open, setOpen] = useState(false);
  const came = handOver(ledger, now);
  const steps = [came, check(ledger, now), days(ledger), sorted(book), backup(backups, now)];
  const wrong = steps.filter((step) => step.state === 'warn');
  const first = wrong[0];
  const state = first?.state ?? came.state ?? 'ok';
  return (
    <>
      <LinkButton className="intake" onClick={() => setOpen(true)}>
        <i className="pc-state" data-state={state} />
        {first === undefined ? `${came.text}${state === 'ok' ? '，对上了' : ''}` : `${first.name}：${first.text}`}
      </LinkButton>
      {open ? (
        <Detail title="账是怎么进来的" onClose={() => setOpen(false)}>
          <Steps label="账是怎么进来的" items={steps} />
          {wrong.map(({ name, text }) => (
            <p key={name} className="problem">
              {name}：{text}
            </p>
          ))}
          {book.unsorted.length === 0 ? null : (
            <Section title={unsortedTitle(book.unsorted.length)}>
              <Entries rows={latest(book.unsorted, MOST_UNSORTED)} />
            </Section>
          )}
          <p className="quiet">
            助理每天读一次
            Copilot，把那几天的账和净资产交到这里。笔数、收入和花费都和来源的合计对上才收；对不上就整份不收，原来的账不动。来源里标成不计入的，这里也不算进总数。
          </p>
        </Detail>
      ) : null}
    </>
  );
}
