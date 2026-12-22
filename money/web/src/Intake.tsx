/** How the ledger itself stands: handed over, checked, without gaps, sorted, backed up. */
import { BackupStatus_State as BackupState, type BackupStatus } from '@ziyixi/proto/common/backup/v1/backup_pb';
import { ErrorCode } from '@ziyixi/proto/money/feed/v1/ledger_feed_pb';
import type { Ledger } from '@ziyixi/proto/money/ui/v1/ledger_pb';
import { timestampDate } from '@ziyixi/proto/protobuf/wkt';
import type { Step } from '@ziyixi/ui-charts';
import { Steps } from '@ziyixi/ui-charts/react';
import { longDay, when } from './format.ts';
import type { Book } from './model/book.ts';

const REFUSALS: Readonly<Partial<Record<ErrorCode, string>>> = {
  [ErrorCode.INVALID_INPUT]: '格式不对',
  [ErrorCode.DAY_OUTSIDE_RANGE]: '日期超出范围',
  [ErrorCode.DUPLICATE_KEY]: '有重复的交易',
  [ErrorCode.COUNT_DIFFERS]: '笔数对不上',
  [ErrorCode.INCOME_DIFFERS]: '收入对不上',
  [ErrorCode.SPENDING_DIFFERS]: '花费对不上',
  [ErrorCode.TOO_FEW]: '突然少了一大半',
};

function handOver(ledger: Ledger, now: Date): Step {
  if (ledger.feedTime === undefined) return { name: '收账', text: '还没有收过', state: 'idle' };
  const time = when(timestampDate(ledger.feedTime), now);
  return ledger.stale ? { name: '收账', text: `停在${time}`, state: 'warn' } : { name: '收账', text: `${time} 收到` };
}

function check({ refusal, feedTime }: Ledger, now: Date): Step {
  if (refusal === undefined)
    return feedTime === undefined
      ? { name: '对账', text: '等第一次收账', state: 'idle' }
      : { name: '对账', text: '和来源的合计一致' };
  const time = refusal.refuseTime === undefined ? '' : when(timestampDate(refusal.refuseTime), now);
  return { name: '对账', text: `${REFUSALS[refusal.code] ?? '没有通过'}，${time}没收`, state: 'warn' };
}

function days({ startDay, missingRanges }: Ledger): Step {
  const last = missingRanges.at(-1);
  if (last === undefined) return { name: '日期', text: `从 ${longDay(startDay)} 起没有缺` };
  const more = missingRanges.length > 1 ? `等 ${missingRanges.length} 段` : '';
  return { name: '日期', text: `缺 ${longDay(last.startDay)} 到 ${longDay(last.endDay)}${more}`, state: 'warn' };
}

function sorted({ unsorted, excluded }: Book): Step {
  if (unsorted > 0) return { name: '归类', text: `${unsorted} 笔没有分类`, state: 'warn' };
  return { name: '归类', text: excluded === 0 ? '每一笔都有类别' : `都有类别，${excluded} 笔按来源不计入` };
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

export function Intake({ ledger, book, backups, now }: IntakeProps) {
  return (
    <Steps
      label="账是怎么进来的"
      items={[handOver(ledger, now), check(ledger, now), days(ledger), sorted(book), backup(backups, now)]}
    />
  );
}
